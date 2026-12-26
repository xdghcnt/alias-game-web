const fs = require("fs");

/* turikAdmins — дискорд-айди организаторов турика (можно через запятую). Они
   назначают хоста в любой комнате, не будучи хостом: турик ведут снаружи, и
   ждать, пока действующий хост сам передаст управление, некогда. */
function init(wsServer, path, moderKey, turikAdmins) {
    const
        fs = require('fs'),
        crypto = require('crypto'),
        app = wsServer.app,
        registry = wsServer.users;


    const appDir = registry.config.appDir || __dirname;

    /* Приходят дискорд-айди, а игра знает людей по _id на сайте — переводим одно
       в другое один раз при старте. Кого не нашли, тот просто не организатор */
    const turikAdminIds = new Set();
    (async () => {
        for (const discordId of String(turikAdmins || "").split(",").map((it) => it.trim()).filter(Boolean)) {
            const userId = await registry.authUsers.getByDiscordId(discordId);
            if (userId) turikAdminIds.add(userId);
        }
    })();
    let rankedGames = [];

    const rankedUsers = JSON.parse(fs.readFileSync(`${appDir}/auth-users.json`));

    /* Слова приходят из words-manager (words-manager/DOMAIN.md, «API для игр»):
       комната держит запас в руке и докладывает его пачкой, сыгранные — по id
       в exclude. Не настроен или не отвечает — играем вшитый словарь,
       замороженный в день миграции: так Alias и поднимается без words-manager */
    const
        /* старый движок без клиента — просто вшитый словарь */
        wordsApi = wsServer.wordsApi || {enabled: false},
        fallbackWords = JSON.parse(fs.readFileSync(`${__dirname}/fallback-words.json`)),
        /* Перед раундом в руке не меньше 20 — за раунд почти никогда не уходит
           больше; догружаем пачкой, когда остаётся половина */
        HAND_MIN = 20,
        HAND_BATCH = 40,
        /* Не ответил — следующая попытка не раньше чем через полминуты, чтобы
           не стучаться на каждом слове */
        API_RETRY_DELAY = 30 * 1000,
        /* Уровень комнаты → словарь и доли категорий по sortOrder:
           Easy · Normal · Hard · Insane у ALIAS, единственная у NOMETA */
        wordSource = (level) => level === 5
            ? {dictionary: "NOMETA", ratio: [1]}
            : {dictionary: "ALIAS", ratio: [1, 2, 3, 4].map((it) => it === level ? 1 : 0)};
    let wordsApiRetryAt = 0;

    /* Кастом-турик: настройки комнаты (режим, время, словарь) отдаёт
       турик-менеджер по её имени, см. applyTurikSettings */
    const
        turikUrl = registry.config.turikUrl || "http://127.0.0.1:3010/turik",
        turikLevels = {easy: 1, normal: 2, hard: 3, nometa: 5},
        turikModes = ["classic", "crowd", "bonus-time", "letters", "shared-timer", "two-timers", "own-packs"],
        BONUS_TIME = 3000,
        LETTER_PRICE = 0.1,
        /* two-timers: пропуск стоит времени, как в Contest */
        SKIP_PRICE = 3000,
        /* shared-timer: очки — секунды, и пропуск стоит не меньше двадцати */
        SKIP_POINTS = 20,
        /* Салюты: сколько на человека за турик и пауза между ними в комнате */
        SALUTES = 3,
        SALUTE_PAUSE = 3000,
        /* очки бывают дробными: без округления 0.1 + 0.2 вылезает хвостом */
        roundScore = (value) => Math.round(value * 10) / 10,
        parseScore = (value) => roundScore(parseFloat(String(value).replace(",", ".")));


    fs.readFile(`${appDir}/ranked-games.txt`, {encoding: "utf-8"}, (err, data) => {
        if (data)
            data.split("\n").forEach((row) => row && rankedGames.push(JSON.parse(row)));
    });

    /* Запас салютов: {метка турика: {человек: {left, round}}} — сколько осталось и в
       каком раунде потрачен последний. С каждым новым раундом возвращается один, но не
       больше SALUTES. Комнат в турике много, поэтому счёт общий и переживает рестарт.
       Салют анонимный: наружу это не отдаём никому */
    const salutesFile = `${appDir}/turik-salutes.json`;
    let salutesSpent = {};
    try {
        salutesSpent = JSON.parse(fs.readFileSync(salutesFile)) || {};
    } catch (e) {
        /* файла ещё нет */
    }
    const countSalutes = (tag, person, round) => {
        const last = salutesSpent[tag]?.[person];
        return last?.left === undefined ? SALUTES : Math.min(SALUTES, last.left + Math.max(0, round - last.round));
    };
    const spendSalute = (tag, person, round) => {
        const spent = salutesSpent[tag] || {}, left = countSalutes(tag, person, round);
        /* прошлые турики не копим; текущий — всегда последний */
        delete salutesSpent[tag];
        salutesSpent = Object.fromEntries([...Object.entries(salutesSpent).slice(-4), [tag, spent]]);
        /* из комнаты прошлого раунда номер назад не откатываем — вернулось бы лишнее */
        spent[person] = {left: left - 1, round: Math.max(round, spent[person]?.round || 0)};
        fs.writeFile(salutesFile, JSON.stringify(salutesSpent), (error) => {
            if (error) registry.log(`alias салюты: ${error.message}`);
        });
    };

    registry.handleAppPage(path, `${__dirname}/public/app.html`);
    registry.handleAppPage(`${path}/ranked`, `${__dirname}/public/ranked.html`);

    /* Счёт комнаты наружу: турик-менеджер тянет его сюда, чтобы организатору не
       вносить баллы руками. Отдаём только «id пользователя на сайте → очки»,
       поэтому ключа не спрашиваем: ничего закрытого тут нет.

       Отдаём оба режима, но по-разному: в соло у каждого свои очки, в команде
       личных очков не существует вовсе — есть счёт команды, и снаружи его
       раскладывают по её участникам. Что именно пришло, говорит gameMode.

       К набранному прибавляем очки текущего раунда (playerWordPoints,
       team.wordPoints): так же считает сама игра, когда сохраняет результаты. */
    app.get(`${path}/room-scores`, (req, res) => {
        const roomManager = registry.roomManagers.get(path);
        const roomState = roomManager && roomManager.rooms.get(req.query.room);
        if (!roomState) return res.send({found: false});

        const room = roomState.room;
        /* id пользователя на сайте; гостей без аккаунта пропускаем — сопоставить
           их с участником турика всё равно нечем */
        const authIdOf = (user) => room.authUsers[user] && room.authUsers[user]._id;

        const common = {
            found: true,
            gameMode: room.soloMode ? 'solo' : 'team',
            /* 1 — раунд кончился и очки за слова ещё правят, 2 — идёт раунд.
               Снаружи по этому видно, что счёт прямо сейчас может поехать */
            phase: room.phase,
            online: room.onlinePlayers ? room.onlinePlayers.size : 0,
            /* кастом-турик: сколько салютов пришлось на объяснения каждого */
            salutes: roomState.state.salutes,
        };

        if (!room.soloMode) {
            const teams = Object.keys(room.teams).map((teamId) => ({
                id: teamId,
                players: [...room.teams[teamId].players].map(authIdOf).filter(Boolean),
                /* живой счёт: он решает, кто выиграл матч, в том числе после
                   добавочных раундов на тайбрейк */
                score: roundScore(room.teams[teamId].score + (room.teams[teamId].wordPoints || 0)),
                /* счёт на момент, когда четвёртый раунд закрыт. Пока его нет,
                   живой счёт и есть счёт этапа */
                stageScore: room.teamStageScores?.[teamId] ?? null,
            }));
            return res.send({...common, round: room.teamRound, teams});
        }

        const scores = {};
        const players = new Set([
            ...Object.keys(room.playerScores || {}),
            ...(room.onlinePlayers || []),
        ]);
        players.forEach((user) => {
            const authId = authIdOf(user);
            if (authId)
                scores[authId] =
                    roundScore((room.playerScores?.[user] || 0) + (room.playerWordPoints?.[user] || 0));
        });

        res.send({
            ...common,
            /* Сколько кругов доиграли и сколько заказано: по ним снаружи видно, что
               игра закончилась, — счёт сам по себе об этом не говорит */
            round: room.soloModeRound,
            soloModeRound: room.soloModeRound,
            soloModeGoal: room.soloModeGoal,
            scores,
        });
    });

    app.get("/alias/ranked/data", async (req, res) => {
        const profiles = await registry.authUsers.getUsersMiniProfiles(Object.keys(rankedUsers));
        Object.keys(rankedUsers).map((userId) => {
            if (profiles[userId])
                rankedUsers[userId].name = profiles[userId].name;
        });
        res.send({
            rankedGames,
            rankedUsers,
        });
    });

    app.get("/alias/ranked/toggle-moderator", (req, res) => {
        if (req.query.key === moderKey) {
            if (rankedUsers[req.query.user]) {
                if (rankedUsers[req.query.user].moderator)
                    delete rankedUsers[req.query.user].moderator;
                else {
                    rankedUsers[req.query.user].moderator = true;
                    rankedUsers[req.query.user].discord = req.query.discord;
                }
                fs.writeFile(`${appDir}/auth-users.json`, JSON.stringify(rankedUsers, null, 4), (error) => {
                    if (error)
                        res.send({
                            message: error.message
                        });
                    else
                        res.send({});
                });
            } else res.send({message: 'Что-то пошло не так'});
        } else res.send({message: 'Неверный ключ'});
    });

    app.get("/alias/ranked/edit-score", (req, res) => {
        if (req.query.key === moderKey && !isNaN(req.query.score)) {
            if (rankedUsers[req.query.user]) {
                const scoreKey = req.query.rankedMode === 'nometa' ? 'scoreNoMeta' : req.query.rankedMode === 'easy' ? 'scoreEasy' : 'score';
                rankedUsers[req.query.user][scoreKey] = parseInt(req.query.score);
                fs.writeFile(`${appDir}/auth-users.json`, JSON.stringify(rankedUsers, null, 4), (error) => {
                    if (error)
                        res.send({
                            message: error.message
                        });
                    else
                        res.send({});
                });
            } else res.send({message: 'Что-то пошло не так'});
        } else res.send({message: 'Неверный ключ'});
    });

    app.get("/alias/ranked/remove-game", (req, res) => {
        if (req.query.key === moderKey) {
            const rankedGame = rankedGames.find((game) => game.datetime === req.query.datetime)
            if (rankedGame) {
                rankedGame.deleted = true;
                const scoreKey = rankedGame.rankedMode === 'nometa' ? 'scoreNoMeta' : rankedGame.rankedMode === 'easy' ? 'scoreEasy' : (rankedGame.noMeta ? 'scoreNoMeta' : 'score');
                Object.keys(rankedGame.rankedScoreDiffs).forEach((player) => {
                    if (rankedUsers[player])
                        rankedUsers[player][scoreKey] = (rankedUsers[player][scoreKey] || 1000) - rankedGame.rankedScoreDiffs[player];
                })
                fs.writeFile(
                    `${appDir}/ranked-games.txt`,
                    `${rankedGames.map((rankedGame) => JSON.stringify(rankedGame)).join("\n")}\n`,
                    (error) => {
                        if (error)
                            res.send({
                                message: error.message
                            });
                        else {
                            fs.writeFile(`${appDir}/auth-users.json`, JSON.stringify(rankedUsers, null, 4), (error) => {
                                if (error)
                                    res.send({
                                        message: error.message
                                    });
                                else
                                    res.send({});
                            })
                        }
                    });
            } else res.send({message: 'Что-то пошло не так'});
        } else res.send({message: 'Неверный ключ'});
    });

    app.use("/alias", wsServer.static(`${__dirname}/public`));

    class GameState extends wsServer.users.RoomState {
        constructor(hostId, hostData, userRegistry, registry) {
            super(hostId, hostData, userRegistry, registry.games.alias.id, path);
            const room = {
                ...this.room,
                inited: true,
                hostId: hostId,
                phase: 0,
                spectators: new JSONSet(),
                playerNames: {},
                playerScores: {},
                playerWordPoints: {},
                readyPlayers: new JSONSet(),
                onlinePlayers: new JSONSet(),
                roundTime: 60,
                currentBet: Infinity,
                goal: 20,
                currentWords: [],
                teams: {},
                wordIndex: 0,
                wordsEnded: false,
                level: 2,
                drawMode: false,
                drawCommitOnly: false,
                soloMode: false,
                soloModeRound: 0,
                soloModeGoal: 1,
                /* Счётчик раундов командного режима: один раунд — один заход
                   загадывающего. Нужен турик-менеджеру: формат «цепочка» играет
                   четыре, а биатлон восемь — по два на каждого из четверых */
                teamRound: 0,
                /* Снимок командного счёта после четырёх ходов в цепочке
                   или восьми в биатлоне. Дальше в комнате могут играть добавочные раунды на
                   тайбрейк, и живой счёт поедет, а этот — нет: в турике он и
                   есть счёт этапа. Снимается один раз за игру, рестарт его
                   сбрасывает вместе со счётом */
                teamStageScores: null,
                /* Швейцарка: счётом этапа служит живой счёт, снимок не снимаем */
                turikLiveScore: false,
                turikStageRounds: 4,
                packName: null,
                /* id пака words-manager */
                packId: null,
                managedVoice: true,
                rankedUsers: {},
                ranked: false,
                rankedResultsSaved: false,
                rankedScoreDiffs: {},
                deafMode: false,
                /* комната турика: имя начинается на turik-. Клиенту это нужно,
                   чтобы убирать то, что мешает организатору вести игру */
                turik: false,
                /* Кастом-турик. turikSettings: loading — ждём менеджера, error —
                   не ответил, ready — применены. Пока не ready, игру не начать:
                   молча сыграть обычный алиас хуже, чем подождать */
                turikSettings: null,
                turikError: null,
                turikTitle: null,
                turikMode: null,
                /* режим letters: открытые буквы текущего слова */
                letters: null,
                /* режим two-timers: остаток времени команд и у кого он вышел */
                clocks: null,
                clockLoser: null,
                mode: 'team'
            };
            this.room = room;
            this.state = {
                activeWord: null,
                activeWordId: null,
                /* Слово пака: список целиком в памяти комнаты */
                roomWordsList: null,
                /* Слова словаря: запас из words-manager и id сыгранных по
                   уровням. Сыгранное — показанное: остаток руки свободен */
                hand: [],
                played: {},
                wordSourceSet: false,
                drawList: [],
                drawTempList: [],
                winProcessed: false,
                round: null,
                gameEntryIndex: 0,
            };
            /* Комнаты турика заводятся сразу в нужном режиме и словаре: всё это
               задаёт само имя комнаты — turik-<solo|team-chain>-<easy|normal|hard|nometa>-<игра>.
               Форматов турнира два: в сольном каждый играет за себя, в командном
               («цепочка») матчи идут два на два, — а словарь орг выбирает при
               создании турика, поэтому зашивать изи, как раньше, больше нельзя.

               Имя без этих частей (turik-1А) значит соло на изи: так турик работал
               до второго формата, и ссылки прошлых туриков должны открываться.

               Список слов заряжаем тут же — иначе первый вошедший получил бы словарь
               по умолчанию, и уровень сбросился бы на второй (см. userJoin) */
            /* Регистр частей режима нам не важен — сверяем без учёта регистра */
            const турик = /^turik-(?:(solo|team-chain|swiss|biathlon)-(easy|normal|hard|nometa)-([^-]+)(?:-(.+))?)?/i
                .exec(String(room.roomId || ""));
            this.turikCustom = /^turik-custom-/i.test(String(room.roomId || ""));
            /* метка турика из имени комнаты: turik-custom-<метка>-<игра> */
            this.turikTag = this.turikCustom ? String(room.roomId).split("-")[2] : null;
            /* игра начинается с номера раунда: 4А — четвёртый */
            this.turikRound = this.turikCustom ? parseInt(String(room.roomId).split("-")[3]) || 1 : null;
            if (this.turikCustom) {
                room.turik = true;
                room.goal = 999;
                room.turikLiveScore = true;
                room.turikSettings = "loading";
                this.state.wordSourceSet = true;
            } else if (турик) {
                const формат = (турик[1] || "").toLowerCase();
                const командный = формат === "team-chain" || формат === "swiss" || формат === "biathlon";
                room.turik = true;
                room.soloMode = !командный;
                room.mode = командный ? 'team' : 'solo';
                room.level = {easy: 1, normal: 2, hard: 3, nometa: 5}[(турик[2] || "easy").toLowerCase()];
                this.state.wordSourceSet = true;
                this.fillHand();
                /* Швейцарка считает счёт этапа живым счётом комнаты: тайбрейков
                   в ней нет вовсе, поэтому и снимок после четвёртого раунда ей
                   не нужен — переигранный из-за лагов раунд просто учитывается */
                room.turikLiveScore = формат === "swiss";
                room.turikStageRounds = формат === "biathlon" ? 8 : 4;
                /* Командный этап турика играется на количество раундов, а не до
                   набранных очков, и при ничьей доигрывается добавочными. Цель по
                   очкам тут только мешает: набрав её, команда выигрывает игру, всех
                   выбрасывает на экран победы, и кто-нибудь жмёт рестарт вместо
                   тайбрейка. Ставим заведомо недостижимую */
                if (командный)
                    room.goal = 999;
                /* Пак приезжает последней частью имени, своим id в words-manager:
                   передать его иначе нечем — комнату создаёт первый вошедший, и
                   поставить пак успел бы только он. Старые ссылки с названием
                   пака (архив туриков) играют на словаре уровня */
                if (турик[4] && /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(турик[4]))
                    this.loadWordPack(турик[4]).then((pack) => {
                        this.setPack(pack);
                        /* пак грузится асинхронно, и первый игрок может успеть
                           войти раньше: разошлём состояние ещё раз */
                        update();
                    }, () => {
                        /* пак недоступен — играем на словаре уровня */
                    });
            }
            this.lastInteraction = new Date();
            this.wordSkippedCoolDown = false;
            let timer;
            const
                send = (target, event, data) => userRegistry.send(target, event, data),
                isTurikAdmin = (user) =>
                    turikAdminIds.has(room.authUsers[user] && room.authUsers[user]._id),
                update = () => {
                    if (room.voiceEnabled)
                        processUserVoice();
                    /* Кто в этой комнате организатор — считаем перед отправкой, а не
                       ловим по событиям входа: список короткий, а промахнуться мимо
                       события авторизации легко */
                    room.turikAdmins = [...room.onlinePlayers].filter(isTurikAdmin);
                    send(room.onlinePlayers, "state", room);
                },
                rotatePlayers = (teamId) => {
                    if (room.currentTeam) {
                        const currentTeam = room.teams[teamId || room.currentTeam],
                            currentPlayer = currentTeam.currentPlayer,
                            currentPlayerKeys = [...currentTeam.players],
                            indexOfCurrentPlayer = currentPlayerKeys.indexOf(currentTeam.currentPlayer);
                        if (room.soloMode) {
                            const indexOfCurrentAssistant = currentPlayerKeys.indexOf(room.currentAssistant);
                            if (indexOfCurrentAssistant === currentTeam.players.size - 1)
                                room.currentAssistant = currentPlayerKeys[0];
                            else
                                room.currentAssistant = currentPlayerKeys[indexOfCurrentAssistant + 1];
                        }
                        if (!room.soloMode || room.currentAssistant === room.currentPlayer) {
                            if (indexOfCurrentPlayer === currentTeam.players.size - 1) {
                                currentTeam.currentPlayer = currentPlayerKeys[0];
                                if (room.soloMode) {
                                    room.soloModeRound++;
                                    room.currentAssistant = currentPlayerKeys[1];
                                }
                            } else {
                                currentTeam.currentPlayer = currentPlayerKeys[indexOfCurrentPlayer + 1];
                                if (room.soloMode) {
                                    if (indexOfCurrentPlayer + 1 === currentTeam.players.size - 1)
                                        room.currentAssistant = currentPlayerKeys[0];
                                    else
                                        room.currentAssistant = currentPlayerKeys[indexOfCurrentPlayer + 2];
                                }
                            }
                            if (room.currentPlayer === currentPlayer)
                                room.currentPlayer = currentTeam.currentPlayer;
                        }
                    }
                },
                processUserVoice = () => {
                    room.userVoice = {};
                    room.onlinePlayers.forEach((user) => {
                        if (!room.managedVoice || room.phase === 0 || room.phase === 1)
                            room.userVoice[user] = true;
                        else {
                            if (!room.soloMode && room.currentTeam && roundPlayers().has(user))
                                room.userVoice[user] = true;
                            else if (room.soloMode && (room.currentPlayer === user || room.currentAssistant === user))
                                room.userVoice[user] = true;
                        }
                    });
                },
                rotateTeams = () => {
                    if (room.currentTeam && !room.soloMode) {
                        const
                            teamKeys = Object.keys(room.teams),
                            indexOfCurrentTeam = teamKeys.indexOf(room.currentTeam);
                        if (indexOfCurrentTeam === teamKeys.length - 1)
                            room.currentTeam = teamKeys[0];
                        else
                            room.currentTeam = teamKeys[indexOfCurrentTeam + 1];
                        if (!room.teams[room.currentTeam].currentPlayer)
                            room.teams[room.currentTeam].currentPlayer = [...room.teams[room.currentTeam].players][0];
                        room.currentPlayer = room.teams[room.currentTeam].currentPlayer;
                    }
                    room.readyPlayers.clear();
                },
                leaveTeams = (user, exceptId) => {
                    if (room.currentPlayer === user)
                        rotatePlayers();
                    if (room.currentTeam && room.teams[room.currentTeam] && room.teams[room.currentTeam].players.size === 1)
                        rotateTeams();
                    Object.keys(room.teams).forEach(teamId => {
                        if (teamId !== exceptId && room.teams[teamId].players.delete(user) && room.teams[teamId].players.size === 0)
                            delete room.teams[teamId];
                    });
                    if (room.currentPlayer === user)
                        room.currentPlayer = null;
                    if (!room.teams[room.currentTeam])
                        room.currentTeam = null;
                    room.readyPlayers.delete(user);
                    if (room.currentAssistant === user)
                        room.currentAssistant = null;
                },
                isMode = (mode) => room.turikMode === mode,
                /* За столом сразу обе команды, слово ходит между ними */
                isSharedRound = () => isMode("shared-timer") || isMode("two-timers"),
                /* Кто сейчас видит слово */
                wordViewers = () => isMode("crowd")
                    ? [...room.teams[room.currentTeam].players].filter((id) => id !== room.currentPlayer)
                    : [room.currentPlayer],
                saluteKey = (user) => room.authUsers[user]?._id || `guest-${user}`,
                /* Салюты — только участникам турика. Списка нет (никто не узнан) — всем */
                salutesLeft = (user) => {
                    const participants = this.state.participants || [];
                    if (!this.turikCustom || room.turikSettings !== "ready"
                        || participants.length && !participants.includes(room.authUsers[user]?._id))
                        return null;
                    return countSalutes(this.turikTag, saluteKey(user), this.turikRound);
                },
                sendSalutesLeft = (user) => {
                    if (this.turikCustom)
                        send(user, "salutes-left", salutesLeft(user));
                },
                /* Чья готовность нужна для старта: с общим таймером играют обе команды */
                roundPlayers = () => isSharedRound()
                    ? new Set(Object.values(room.teams).flatMap((team) => [...team.players]))
                    : room.teams[room.currentTeam].players,
                /* Может ли человек сказать, что слово угадано */
                canPressNext = (user) => {
                    if (isMode("crowd"))
                        return wordViewers().includes(user);
                    if (isSharedRound())
                        return room.currentPlayer === user && Date.now() >= (this.pressLockUntil || 0);
                    return !room.deafMode
                        ? room.currentPlayer === user
                        : (room.teams[room.currentTeam].players.has(user) && room.currentPlayer !== user)
                            && !this.wordSkippedCoolDown;
                },
                /* Текущее слово уходит в список раунда */
                pushActiveWord = (extra) => {
                    const word = {
                        points: 1,
                        word: this.state.activeWord,
                        id: this.state.activeWordId,
                        /* из вшитого словаря: words-manager не ответил — фронт
                           показывает серую ссылку с объяснением */
                        fallback: this.state.activeWordFallback || undefined,
                        ...extra
                    };
                    if (isMode("letters") && room.letters)
                        word.letters = room.letters.count;
                    if (isMode("shared-timer")) {
                        /* Очки — секунды, ушедшие на слово. Считаем по целым
                           секундам таймера: сумма за раунд сходится с его длиной */
                        const now = Math.round(Math.max(room.timer || 0, 0) / 1000);
                        word.points = word.seconds = Math.max(this.state.wordStart - now, 0);
                        if (word.skipped) word.points = Math.max(word.points, SKIP_POINTS);
                        word.team = room.currentTeam;
                        this.state.wordStart = now;
                    } else if (isMode("two-timers")) {
                        /* очко дают за партию, а не за слово */
                        word.points = 0;
                        word.team = room.currentTeam;
                    } else if (word.skipped)
                        word.points = 0;
                    room.currentWords.push(word);
                    recordWordTime();
                    room.letters = null;
                },
                /* Слово ушло к другой команде: её часы пошли, прежние встали */
                switchClock = (from) => {
                    if (!isMode("two-timers") || !room.clocks || from === room.currentTeam) return;
                    room.clocks[from] = room.timer;
                    room.timer = room.clocks[room.currentTeam];
                },
                /* Слово угадано — оно у другой команды. С двумя таймерами в этой дальше
                   объясняет следующий, а с общим весь ход объясняет один */
                passSharedTurn = () => {
                    const from = room.currentTeam, team = room.teams[from], players = [...team.players];
                    if (isMode("two-timers"))
                        team.currentPlayer = players[(players.indexOf(team.currentPlayer) + 1) % players.length];
                    rotateTeams();
                    switchClock(from);
                    send(room.onlinePlayers, "active-word", null);
                },
                /* Следующее слово раунда. skip — слово пропустили, не угадав */
                nextWord = (skip) => {
                    /* с добавкой времени потолка нет: ход идёт, пока угадывают */
                    if (room.currentWords.length > 99 && !isMode("bonus-time") && !isMode("two-timers"))
                        return endRound();
                    if (room.currentBet <= room.currentWords.length + 1)
                        return endRound();
                    if (skip && isMode("two-timers")) {
                        room.timer = Math.max(room.timer - SKIP_PRICE, 0);
                        if (!room.timer) {
                            endRound();
                            send(room.onlinePlayers, "timer-end");
                            return;
                        }
                    }
                    const next = this.drawWord();
                    if (!next) {
                        endRound();
                        room.wordsEnded = true;
                        return;
                    }
                    if (this.state.activeWord) {
                        pushActiveWord(skip ? {skipped: true} : {});
                        if (isSharedRound()) {
                            calcWordPoints();
                            if (!skip)
                                passSharedTurn();
                        }
                        if (isMode("bonus-time") && !skip)
                            room.timer += BONUS_TIME;
                    }
                    this.state.activeWord = next.text;
                    this.state.activeWordId = next.id;
                    this.state.activeWordFallback = !!next.fallback;
                    if (this.state.round && this.state.round.lastWordTime == null)
                        this.state.round.lastWordTime = Date.now();
                    send(wordViewers(), "active-word", {word: this.state.activeWord});
                    if (room.deafMode) {
                        this.wordSkippedCoolDown = true;
                        setTimeout(() => {
                            this.wordSkippedCoolDown = false;
                        }, 1000);
                    }
                    /* с общим таймером кнопка сразу появляется у соперника */
                    if (isSharedRound())
                        this.pressLockUntil = Date.now() + 500;
                },
                calcWordPoints = () => {
                    if (isMode("two-timers")) {
                        /* Очко за партию — тем, у кого время осталось. Хост остановил
                           игру раньше — очка нет ни у кого */
                        Object.keys(room.teams).forEach((teamId) => {
                            if (room.teams[teamId].wordPoints !== undefined)
                                room.teams[teamId].wordPoints =
                                    room.clockLoser && room.clockLoser !== teamId ? 1 : 0;
                        });
                        return;
                    }
                    if (isMode("shared-timer")) {
                        Object.keys(room.teams).forEach((teamId) => {
                            if (room.teams[teamId].wordPoints !== undefined)
                                room.teams[teamId].wordPoints = room.currentWords
                                    .filter((word) => word.team === teamId)
                                    .reduce((sum, word) => sum + word.points, 0);
                        });
                        return;
                    }
                    let wordPoints = 0;
                    room.currentWords.forEach(word =>
                        wordPoints += word.points - (word.letters || 0) * LETTER_PRICE);
                    wordPoints = roundScore(wordPoints);
                    if (!room.soloMode)
                        Object.keys(room.teams).forEach(teamId => {
                            if (room.teams[teamId].wordPoints !== undefined)
                                room.teams[teamId].wordPoints = wordPoints < 0 ? 0 : wordPoints;
                        });
                    else {
                        Object.keys(room.playerWordPoints).forEach(playerId => {
                            if (room.playerWordPoints[playerId] !== undefined)
                                room.playerWordPoints[playerId] = wordPoints < 0 ? 0 : wordPoints;
                        });
                    }
                },
                snapshotStageScores = () => {
                    /* Нужное число ходов (4 в цепочке, 8 в биатлоне) закрыто — фиксируем
                       счёт этапа. Событие «раунд доигран» в игре размазано: от
                       конца таймера до старта следующего раунда очки за слова
                       ещё правятся, поэтому цепляемся не за таймер, а за момент,
                       когда они уже ушли в счёт команды */
                    if (room.soloMode || room.teamStageScores || room.teamRound < (room.turikStageRounds || 4)
                        || room.turikLiveScore)
                        return;
                    room.teamStageScores = {};
                    Object.keys(room.teams).forEach(teamId => {
                        room.teamStageScores[teamId] = room.teams[teamId].score;
                    });
                },
                addWordPoints = () => {
                    if (!room.soloMode)
                        Object.keys(room.teams).forEach(teamId => {
                            const team = room.teams[teamId];
                            if (team.wordPoints !== undefined) {
                                team.score = roundScore(team.score + team.wordPoints);
                                delete team.wordPoints;
                            }
                        });
                    else Object.keys(room.playerWordPoints).forEach(playerId => {
                        if (room.playerWordPoints[playerId] != null) {
                            room.playerScores[playerId] = room.playerScores[playerId] || 0;
                            room.playerScores[playerId] = roundScore(
                                room.playerScores[playerId] + room.playerWordPoints[playerId]);
                            delete room.playerWordPoints[playerId];
                        }
                    });
                    snapshotStageScores();
                },
                stopTimer = () => {
                    room.timer = null;
                    clearInterval(timer);
                },
                recordWordTime = () => {
                    const round = this.state.round;
                    if (!round || round.lastWordTime == null) return;
                    const now = Date.now();
                    round.wordGuessTimes.push(now - round.lastWordTime);
                    round.lastWordTime = now;
                },
                isGameFinished = () => {
                    if (room.soloMode)
                        return room.soloModeRound >= room.soloModeGoal;
                    if (Object.keys(room.teams).indexOf(room.currentTeam) !== 0)
                        return false;
                    let mostPoints = 0;
                    const teamsReachedGoal = Object.keys(room.teams).filter(teamId => {
                        const points = room.teams[teamId].score + (room.teams[teamId].wordPoints || 0);
                        if (points > mostPoints)
                            mostPoints = points;
                        return points >= room.goal;
                    });
                    const reachedScores = teamsReachedGoal
                        .map(teamId => room.teams[teamId].score + (room.teams[teamId].wordPoints || 0))
                        .sort((a, b) => b - a);
                    return teamsReachedGoal.length > 0
                        && (teamsReachedGoal.length === 1 || reachedScores[0] !== reachedScores[1]);
                },
                writeRoundLog = () => {
                    const round = this.state.round;
                    if (!round) return;
                    /* объясняющих тут несколько, а очки — секунды: статистику слов это испортит */
                    if (isMode("crowd") || isSharedRound()) return;
                    try {
                        const ownPack = isMode("own-packs") && room.ownPacks[round.player];
                        const dictionary = ownPack ? "custom" : room.level === 5 ? "nometa"
                            : (room.level === 0 || room.packName) ? "custom"
                                : String(room.level);
                        const logItem = {
                            _id: round.id,
                            datetime: new Date().toISOString(),
                            goal: room.soloMode ? room.soloModeGoal : room.goal,
                            teamTime: room.roundTime,
                            gameType: room.mode,
                            dictionary,
                            customPackName: ownPack?.name || room.packName || undefined,
                            isRanked: !!room.ranked,
                            explainerId: round.explainerId,
                            guesserIds: round.guesserIds,
                            words: room.currentWords.map(w => w.word),
                            wordIds: null,
                            wordGuessTimes: round.wordGuessTimes,
                            wordScores: room.currentWords.map(w => w.points),
                            roomId: room.roomId,
                            teamIndex: round.teamIndex,
                            teamCount: round.teamCount,
                            gameEntryIndex: round.gameEntryIndex,
                            isFinished: isGameFinished(),
                        };
                        fs.appendFile(`${appDir}/alias-stats.db`, JSON.stringify(logItem) + '\n', () => {});
                    } catch (error) {
                        registry.log(`alias round log error: ${error.message}`);
                    }
                },
                endRound = () => {
                    if (this.state.activeWord)
                        pushActiveWord();
                    if (isMode("two-timers") && room.phase === 2) {
                        room.clocks[room.currentTeam] = Math.max(room.timer, 0);
                        if (room.timer <= 0)
                            room.clockLoser = room.currentTeam;
                    }
                    room.letters = null;
                    send(room.onlinePlayers, "active-word", null);
                    this.state.activeWord = undefined;
                    this.state.activeWordId = null;
                    this.state.activeWordFallback = false;
                    /* запас к следующему раунду — пока идёт подсчёт */
                    this.fillHand();
                    calcWordPoints();
                    if (room.phase !== 1) {
                        if (!room.soloMode)
                            room.teamRound++;
                        if (isMode("shared-timer"))
                            Object.keys(room.teams).forEach((teamId) => rotatePlayers(teamId));
                        else
                            rotatePlayers();
                        /* Время могло кончиться на любой команде, а начинают они по очереди */
                        if (isSharedRound() && room.teams[this.state.sharedFirst])
                            room.currentTeam = this.state.sharedFirst;
                        rotateTeams();
                    }
                    stopTimer();
                    room.phase = 1;
                    writeRoundLog();
                },
                startTimer = () => {
                    room.timer = room.roundTime * 1000;
                    let time = new Date();
                    timer = setInterval(() => {
                        room.timer -= new Date() - time;
                        time = new Date();
                        if (room.timer <= 0) {
                            endRound();
                            send(room.onlinePlayers, "timer-end");
                            update();
                        }
                    }, 100);
                },
                resetOrder = () => {
                    Object.keys(room.teams).forEach(teamId => {
                        const team = room.teams[teamId];
                        team.currentPlayer = [...team.players][0];
                    });
                    room.currentTeam = Object.keys(room.teams)[0];
                    room.currentPlayer = room.teams[room.currentTeam] && room.teams[room.currentTeam].currentPlayer;
                    if (room.soloMode && room.teams[room.currentTeam])
                        setAssistant([...room.teams[room.currentTeam].players][1]);
                },
                restartGame = () => {
                    checkWin();
                    this.state.gameEntryIndex = (this.state.gameEntryIndex || 0) + 1;
                    this.state.round = null;
                    this.state.winProcessed = false;
                    addWordPoints();
                    room.phase = 0;
                    room.currentWords = [];
                    room.readyPlayers.clear();
                    //room.wordIndex = 0;
                    room.wordsEnded = false;
                    room.soloModeRound = 0;
                    room.teamRound = 0;
                    room.teamStageScores = null;
                    room.rankedResultsSaved = false;
                    room.rankedScoreDiffs = {};
                    Object.keys(room.teams).forEach(teamId => {
                        const team = room.teams[teamId];
                        delete team.wordPoints;
                        team.score = 0;
                    });
                    Object.keys(room.playerScores).forEach(playerId => {
                        delete room.playerScores[playerId];
                        delete room.playerWordPoints[playerId];
                    });
                    resetOrder();
                },
                selectWordSet = (wordSet, user) => {
                    if (!isNaN(parseFloat(wordSet))) {
                        room.currentWords = [];
                        room.packName = null;
                        room.packId = null;
                        const difficulty = parseFloat(wordSet);
                        if (!~[1, 2, 3, 4, 5].indexOf(difficulty) > 0) {
                            if (user)
                                send(user, "message", "Что-то пошло не так");
                        } else {
                            room.level = difficulty;
                            this.resetWordSource();
                            this.state.wordSourceSet = true;
                            room.wordIndex = 0;
                            room.wordsEnded = false;
                            this.fillHand();
                        }
                        update();
                    }
                },
                removePlayer = playerId => {
                    Object.keys(room.teams).forEach(teamId => {
                        const team = room.teams[teamId];
                        if (team.players.delete(playerId)) {
                            if (team.players.size === 0) {
                                if (room.currentTeam === teamId)
                                    rotateTeams();
                                delete room.teams[teamId];
                            } else if (team.currentPlayer === playerId)
                                rotatePlayers(teamId);
                        }
                    });
                    room.readyPlayers.delete(playerId);
                    if (room.spectators.has(playerId) || !room.onlinePlayers.has(playerId)) {
                        room.spectators.delete(playerId);
                        delete room.playerNames[playerId];
                        delete room.rankedUsers[playerId];
                        this.emit("user-kicked", playerId);
                    } else
                        room.spectators.add(playerId);
                },
                setTurn = playerId => {
                    Object.keys(room.teams).forEach(teamId => {
                        const team = room.teams[teamId];
                        [...team.players].forEach(teamPlayerId => {
                            if (teamPlayerId === playerId) {
                                team.currentPlayer = playerId;
                                room.currentPlayer = playerId;
                                room.currentTeam = teamId;
                                room.readyPlayers.clear();
                            }
                        })
                    });
                },
                setAssistant = playerId => {
                    room.currentAssistant = playerId;
                    room.readyPlayers.clear();
                },
                checkDrawData = (data) => data && data.dots
                    && data.dots.length > 0
                    && data.thickness > 0
                    && data.thickness < 10,
                registerRankedUser = (user, authUser) => {
                    rankedUsers[authUser._id] = {
                        score: 1000,
                        scoreNoMeta: 1000,
                        scoreEasy: 1000,
                        name: authUser.name,
                        id: authUser._id,
                        registerTime: new Date()
                    };
                    fs.writeFile(`${appDir}/auth-users.json`, JSON.stringify(rankedUsers, null, 4),
                        (err) => {
                            if (!err) {
                                loginUserRanked(user, authUser._id);
                            } else {
                                delete rankedUsers[authUser._id];
                                registry.log(`- auth-users.json saving error ${err.message}`);
                                send(user, "message", `Ошибка регистрации: ${err.message}`);
                            }
                        })
                },
                loginUserRanked = (user, rankedUserId) => {
                    room.rankedUsers[user] = rankedUsers[rankedUserId];
                },
                toggleRanked = (state, mode) => {
                    room.ranked = state;
                    room.rankedMode = mode || 'normal';
                    room.rankedNoMeta = room.rankedMode === 'nometa';
                    selectWordSet(room.rankedMode === 'nometa' ? 5 : room.rankedMode === 'easy' ? 1 : 2);
                    if (room.ranked) {
                        room.soloModeGoal = 1;
                        room.roundTime = 60;
                        room.mode = 'solo';
                        room.deafMode = false;
                        toggleSoloMode(true);
                        for (const player of [...room.onlinePlayers]) {
                            authRanked(player, true);
                        }
                        const firstTeam = Object.keys(room.teams)[0];
                        if (firstTeam)
                            room.teams[firstTeam].players.forEach((playerId) => {
                                if (!room.rankedUsers[playerId]) {
                                    leaveTeams(playerId);
                                    room.spectators.add(playerId);
                                }
                            });
                        update();
                    }
                },
                authRanked = (user, register) => {
                    if (room.authUsers[user]) {
                        const authUser = room.authUsers[user];
                        if (rankedUsers[authUser._id])
                            loginUserRanked(user, authUser._id);
                        else if (register)
                            registerRankedUser(user, authUser);
                    }
                },
                onUserAuth = (user) => {
                    authRanked(user, room.ranked);
                    sendSalutesLeft(user);
                    update();
                    void this.fillOwnPacks();
                },
                toggleSoloMode = (state) => {
                    room.soloMode = state;
                    if (room.soloMode) {
                        const firstTeam = Object.keys(room.teams)[0];
                        Object.keys(room.teams).forEach((teamId) => {
                            if (firstTeam !== teamId && firstTeam) {
                                room.teams[teamId].players.forEach((playerId) =>
                                    room.teams[firstTeam].players.add(playerId));
                                delete room.teams[teamId];
                            }
                        });
                    } else room.currentAssistant = null;
                    restartGame();
                },
                saveRankedResults = (user, leaverId) => {
                    if (room.ranked && (room.phase === 1 || leaverId) && room.hostId === user
                        && room.rankedUsers[user]?.moderator) {
                        const scoreKey = room.rankedMode === 'nometa' ? 'scoreNoMeta' : room.rankedMode === 'easy' ? 'scoreEasy' : 'score';
                        const users = [...room.teams[Object.keys(room.teams)[0]].players];
                        const players = users.map((player) => room.rankedUsers[player].id);
                        const playerScores = {};
                        const rankedScoreDiffs = {};
                        let totalPoints = 0;
                        for (const user of users) {
                            const player = room.rankedUsers[user].id;
                            playerScores[player] = (room.playerScores[user] || 0) + (room.playerWordPoints[user] || 0);
                        }
                        const scores = [...new Set(Object.keys(playerScores).map((user) => playerScores[user]))]
                            .sort((a, b) => a - b).reverse();
                        const scoreRanks = {};
                        let leaverPlayer;
                        for (const user of users) {
                            const player = room.rankedUsers[user].id;
                            if (user === leaverId)
                                leaverPlayer = player;
                            totalPoints += (playerScores[player] || 0);
                            scoreRanks[player] = !leaverId ? (scores.indexOf(playerScores[player]) + 1) : (
                                player === leaverPlayer ? 2 : 1
                            );
                            rankedScoreDiffs[player] = 0;
                        }
                        totalPoints = totalPoints / users.length;
                        const rankedBaseMultiplier = 20;
                        const rankedScoreMultiplier = 400;
                        const skillGroupMultipliers = [
                            [1.5, 0.5],
                            [1.25, 0.75],
                            [1, 1],
                            [0.75, 1.25],
                        ];
                        const leaverLoseCount = 5;
                        const skillGroupCondition = [35, 25, 15, 0];
                        const skillGroup = skillGroupCondition.findIndex((condition) => totalPoints >= condition);
                        const skillGroupMultiplier = skillGroupMultipliers[skillGroup];
                        for (const player of players) {
                            const playersYouWon = Object.keys(scoreRanks)
                                .filter((scorePlayer) => scorePlayer !== player && scoreRanks[scorePlayer] > scoreRanks[player]).length;
                            const playersYouLose = leaverPlayer !== player ? Object.keys(scoreRanks)
                                    .filter((scorePlayer) => scorePlayer !== player && scoreRanks[scorePlayer] < scoreRanks[player]).length
                                : leaverLoseCount;
                            const playersYouDraw = Object.keys(scoreRanks)
                                .filter((scorePlayer) => scorePlayer !== player && scoreRanks[scorePlayer] === scoreRanks[player]).length;
                            const otherPlayers = players.filter((otherPlayer) => otherPlayer !== player);
                            const avgRankScore = otherPlayers.reduce((acc, otherPlayer) =>
                                (rankedUsers[otherPlayer][scoreKey] || 1000) + acc, 0) / otherPlayers.length;
                            const expectedVictory = 1 / (1 + 10 ** ((avgRankScore - (rankedUsers[player][scoreKey] || 1000)) / rankedScoreMultiplier));
                            const rankedScoreDiff = rankedBaseMultiplier
                                * (((1 - expectedVictory) * playersYouWon)
                                    + ((0.5 - expectedVictory) * playersYouDraw)
                                    + ((0 - expectedVictory) * playersYouLose));
                            if (leaverPlayer === player || !leaverPlayer)
                                rankedScoreDiffs[player] = Math.round(rankedScoreDiff * skillGroupMultiplier[rankedScoreDiff > 0 ? 0 : 1]);
                            else if (leaverPlayer)
                                rankedScoreDiffs[player] = 0;
                        }
                        const prevScores = {};
                        Object.keys(rankedScoreDiffs).forEach((player) => prevScores[player] = rankedUsers[player][scoreKey] || 1000);
                        const gameResult = {
                            playerScores,
                            playerRanks: scoreRanks,
                            rankedScoreDiffs,
                            datetime: new Date().toISOString(),
                            moderator: room.rankedUsers[user].id,
                            noMeta: room.rankedNoMeta,
                            easy: room.rankedMode === 'easy',
                            rankedMode: room.rankedMode,
                            prevScores,
                            skillGroup: ['Very High', 'High', 'Normal', 'Low'][skillGroup]
                        };
                        if (Object.keys(rankedScoreDiffs).some((player) => isNaN(rankedScoreDiffs[player])))
                            send(user, 'message', `Ошибка сохранения результата: ${JSON.stringify(rankedScoreDiffs)}`)
                        else
                            fs.appendFile(`${appDir}/ranked-games.txt`, `${JSON.stringify(gameResult)}\n`, (error) => {
                                if (error)
                                    send(user, 'message', `Ошибка сохранения результата: ${error.message}`)
                                else {
                                    rankedGames.push(gameResult);
                                    for (const [index, player] of players.entries()) {
                                        rankedUsers[player][scoreKey] = (rankedUsers[player][scoreKey] || 1000) + rankedScoreDiffs[player];
                                        room.rankedScoreDiffs[users[index]] = rankedScoreDiffs[player];
                                    }
                                    checkWin();
                                    room.rankedResultsSaved = true;
                                    room.currentWords = [];
                                    room.phase = 0;
                                    fs.writeFile(`${appDir}/auth-users.json`, JSON.stringify(rankedUsers, null, 4),
                                        () => {
                                        });
                                    addWordPoints();
                                    if (leaverId)
                                        removePlayer(leaverId);
                                    update();
                                }
                            })
                    }
                },
                checkWin = () => {
                    let winners = [];
                    if (!room.soloMode) {
                        if (Object.keys(room.teams).indexOf(room.currentTeam) === 0) {
                            let mostPoints = 0,
                                mostPointsTeam,
                                teamsReachedGoal = Object.keys(room.teams).filter(teamId => {
                                    const
                                        team = room.teams[teamId],
                                        points = team.score + (team.wordPoints || 0);
                                    if (points > mostPoints) {
                                        mostPoints = points;
                                        mostPointsTeam = teamId;
                                    }
                                    return points >= room.goal;
                                }),
                                teamsReachedGoalScores = teamsReachedGoal.map((teamId) => room.teams[teamId].score + (room.teams[teamId].wordPoints || 0)).sort((a, b) => b - a);
                            if (teamsReachedGoal.length > 0 && (teamsReachedGoal.length === 1 || teamsReachedGoalScores[0] !== teamsReachedGoalScores[1])) {
                                winners = [...room.teams[mostPointsTeam].players];
                            }
                        }
                    } else if (room.soloModeRound >= room.soloModeGoal) {
                        const playerWin = Object.keys(room.playerScores).sort((idA, idB) =>
                            (room.playerScores[idB] + (room.playerWordPoints[idB] || 0)) - (room.playerScores[idA] + (room.playerWordPoints[idA] || 0)))[0];
                        winners = [playerWin];
                    }
                    if (!this.state.winProcessed && winners.length > 0 && (room.soloMode ? room.onlinePlayers.size >= 3 : room.onlinePlayers.size >= 4)) {
                        this.state.winProcessed = true;
                        for (const user of winners) {
                            const userData = {user, room};
                            registry.authUsers.processAchievement(userData, registry.achievements.win100Alias.id);
                            registry.authUsers.processAchievement(userData, registry.achievements.win1000Alias.id);
                            registry.authUsers.processAchievement(userData, registry.achievements.win10000Alias.id);
                            registry.authUsers.processAchievement(userData, registry.achievements.winGames.id, {game: registry.games.alias.id});
                            if (room.goal >= 100)
                                registry.authUsers.processAchievement(userData, registry.achievements.aliasMarathon.id);
                            if (room.ranked)
                                registry.authUsers.processAchievement(userData, registry.achievements.rankedAliasWin.id);                        }
                    }
                },
                userJoin = (data) => {
                    const user = data.userId;
                    if (!room.playerNames[user])
                        room.spectators.add(user);
                    room.onlinePlayers.add(user);
                    room.playerNames[user] = data.userName.substr && data.userName.substr(0, 60);

                    if (!this.state.wordSourceSet)
                        selectWordSet(room.rankedMode === 'nometa' ? 5 : room.rankedMode === 'easy' ? 1 : 2);
                    if (this.state.activeWord && room.phase === 2 && room.teams[room.currentTeam]
                        && wordViewers().includes(user))
                        send(user, "active-word", {
                            word: this.state.activeWord
                        });
                    sendSalutesLeft(user);
                    update();
                    if (room.drawMode && this.state.drawList.length)
                        send(user, "draw-commit", this.state.drawList);
                },
                userLeft = (user) => {
                    room.onlinePlayers.delete(user);
                    if (room.spectators.has(user)) {
                        delete room.playerNames[user];
                        delete room.rankedUsers[user];
                    }
                    room.spectators.delete(user);
                    room.readyPlayers.delete(user);
                    if (room.onlinePlayers.size === 0)
                        stopTimer();
                    update();
                },
                userEvent = (user, event, data) => {
                    this.lastInteraction = new Date();
                    try {
                        if (this.eventHandlers[event])
                            this.eventHandlers[event](user, data[0], data[1], data[2], data[3]);
                    } catch (error) {
                        console.error(error);
                        registry.log(error.message);
                    }
                };
            this.updatePublicState = update;
            this.registryLog = (text) => registry.log(text);
            this.sendSalutesLeft = sendSalutesLeft;
            this.userJoin = userJoin;
            this.userLeft = userLeft;
            this.userEvent = userEvent;
            this.onUserAuth = onUserAuth;
            this.eventHandlers = {
                ...this.eventHandlers,
                "team-join": (user, id) => {
                    /* соло или команды — станет известно вместе с настройками */
                    if (this.turikCustom && room.turikSettings !== "ready") return;
                    if (!room.ranked || ((id === "new" || room.teams[id]) && room.rankedUsers[user]
                        && (!room.teams[id] || room.teams[id].players.size < 4))) {
                        if (id === "new" && (!room.soloMode || !Object.keys(room.teams).length)) {
                            id = makeId();
                            room.teams[id] = {score: 0, players: new JSONSet()};
                        }
                        if (room.teams[id] && !room.teams[id].players.has(user)) {
                            leaveTeams(user, id);
                            room.spectators.delete(user);
                            room.teams[id].players.add(user);
                            update();
                            void this.fillOwnPacks();
                        }
                    }
                },
                "spectators-join": (user) => {
                    leaveTeams(user);
                    room.spectators.add(user);
                    update();
                },
                /* seen — сколько слов видел нажавший: в толпе жмут несколько человек, и
                   одновременные нажатия на одно слово считаем за одно, без пауз */
                "action": (user, seen) => {
                    if (isMode("crowd") && room.phase === 2 && Number.isInteger(seen)
                        && seen !== room.currentWords.length)
                        return;
                    if (this.turikCustom && room.turikSettings !== "ready")
                        return;
                    let started = false;
                    if (!room.rankedResultsSaved && room.ranked && room.phase === 1 && room.soloModeRound === room.soloModeGoal)
                        saveRankedResults(user);
                    else if (room.phase === 0 && room.hostId === user && Object.keys(room.teams).length > 0
                        && (!room.soloMode || room.teams[Object.keys(room.teams)[0]].players.size > 1)
                        && (!room.ranked || room.teams[room.currentTeam].players.size === 4)) {
                        room.phase = 1;
                        room.currentTeam = room.currentTeam || Object.keys(room.teams)[0];
                        const currentTeam = room.teams[room.currentTeam];
                        currentTeam.currentPlayer = currentTeam.currentPlayer || [...currentTeam.players][0];
                        room.currentPlayer = currentTeam.currentPlayer;
                        if (room.soloMode)
                            room.currentAssistant = room.currentAssistant || [...currentTeam.players][1];
                    } else if (room.phase === 1
                        && (!room.soloMode
                            ? roundPlayers().has(user)
                            : (room.currentPlayer === user || room.currentAssistant === user))) {
                        if (room.currentPlayer !== user || (!room.soloMode
                            ? room.readyPlayers.size !== roundPlayers().size
                            : room.readyPlayers.size !== 2))
                            if (room.readyPlayers.has(user))
                                room.readyPlayers.delete(user);
                            else
                                room.readyPlayers.add(user);
                        else {
                            room.phase = 2;
                            this.state.drawList = [];
                            this.state.drawTempList = [];
                            send(room.onlinePlayers, "draw-clear");
                            room.readyPlayers.clear();
                            addWordPoints();
                            room.currentWords = [];
                            if (isSharedRound()) {
                                room.clockLoser = null;
                                room.clocks = isMode("two-timers") ? Object.fromEntries(
                                    Object.keys(room.teams).map((teamId) => [teamId, room.roundTime * 1000])) : null;
                                Object.values(room.teams).forEach((team) => {
                                    team.wordPoints = 0;
                                });
                                this.state.sharedFirst = room.currentTeam;
                                this.state.wordStart = room.roundTime;
                            } else if (!room.soloMode)
                                room.teams[room.currentTeam].wordPoints = 0;
                            else {
                                room.playerWordPoints[room.currentPlayer] = 0;
                                room.playerWordPoints[room.currentAssistant] = 0;
                            }
                            const roundTeam = room.teams[room.currentTeam];
                            const roundGuessers = room.soloMode
                                ? [room.currentAssistant]
                                : [...roundTeam.players].filter(p => p !== room.currentPlayer);
                            this.state.round = {
                                id: crypto.randomUUID(),
                                player: room.currentPlayer,
                                explainerId: registry.authUsers.getUserId(room.currentPlayer, room),
                                guesserIds: roundGuessers.map(p => registry.authUsers.getUserId(p, room)),
                                wordGuessTimes: [],
                                lastWordTime: null,
                                teamIndex: Object.keys(room.teams).indexOf(room.currentTeam),
                                teamCount: Object.keys(room.teams).length,
                                gameEntryIndex: this.state.gameEntryIndex || 0,
                            };
                            this.fillHand();
                            this.reportPackPlayers(Object.values(room.teams).flatMap((team) => [...team.players]));
                            startTimer();
                            started = true;
                        }
                    }
                    /* В толпе раунд начинает угадывающий, а слово сразу нужно остальным */
                    if (isMode("own-packs") && room.phase === 1)
                        void this.fillOwnPacks(true);
                    if (room.phase === 2 && ((started && isMode("crowd")) || canPressNext(user)))
                        nextWord(false);
                    update();
                },
                /* Пропуск без очка: обычный «Дальше» в этих режимах даёт время или ход */
                "skip-word": (user) => {
                    if (room.phase === 2 && this.state.activeWord && canPressNext(user)
                        && (isMode("bonus-time") || isSharedRound())) {
                        nextWord(true);
                        update();
                    }
                },
                /* Салют на всю комнату. Кто запустил, никому не говорим */
                "salute": (user) => {
                    const now = Date.now();
                    if (!this.turikCustom || now < (this.saluteLockUntil || 0)
                        || !Object.values(room.teams).some((team) => team.players.has(user))
                        || !(salutesLeft(user) > 0))
                        return;
                    this.saluteLockUntil = now + SALUTE_PAUSE;
                    spendSalute(this.turikTag, saluteKey(user), this.turikRound);
                    /* считаем тому, кто сейчас объясняет; в толпе — всем объясняющим.
                       Между ходами не объясняет никто — и в счёт не идёт */
                    const hit = this.state.salutes = this.state.salutes || {};
                    if (room.phase === 2) wordViewers().forEach((id) => {
                        const authId = room.authUsers[id]?._id;
                        if (authId) hit[authId] = (hit[authId] || 0) + 1;
                    });
                    sendSalutesLeft(user);
                    send(room.onlinePlayers, "salute");
                },
                "open-letter": (user) => {
                    const word = this.state.activeWord;
                    const guesser = room.soloMode
                        ? room.currentAssistant === user
                        : room.currentPlayer !== user && room.teams[room.currentTeam]?.players.has(user);
                    if (!isMode("letters") || room.phase !== 2 || !word || !guesser)
                        return;
                    /* пробел и дефис буквами не считаем: открываем их вместе с соседней */
                    const symbols = [...word], count = room.letters?.count || 0;
                    let length = 0, opened = 0;
                    while (length < symbols.length && opened <= count)
                        if (/[\p{L}\p{N}]/u.test(symbols[length++])) opened++;
                    if (opened <= count) return;
                    room.letters = {count: opened, text: symbols.slice(0, length).join("")};
                    update();
                },
                "turik-retry": (user) => {
                    if (room.hostId === user && room.turikSettings === "error")
                        this.loadTurikSettings();
                },
                "set-score": (user, data) => {
                    if (room.hostId === user && room.teams[data.teamId]) {
                        const team = room.teams[data.teamId];
                        if (team && !isNaN(parseScore(data.score)))
                            team.score = parseScore(data.score);
                        update();
                    }
                },
                "set-player-score": (user, data) => {
                    if (room.hostId === user && room.playerNames[data.playerId] && !isNaN(parseScore(data.score))) {
                        room.playerScores[data.playerId] = parseScore(data.score);
                        update();
                    }
                },
                "stop-game": (user) => {
                    if (room.hostId === user) {
                        endRound();
                        room.phase = 0;
                        checkWin();
                        update();
                    }
                },
                "set-word-points": (user, value) => {
                    if (room.hostId === user || Object.keys(room.teams).some((teamId) => room.teams[teamId].players.has(user))) {
                        room.currentWords = value;
                        room.readyPlayers.delete(room.currentPlayer);
                        calcWordPoints();
                        writeRoundLog();
                        update();
                        send(room.onlinePlayers, "highlight-user", user);
                    }
                },
                "remove-player": (user, playerId) => {
                    if (room.hostId === user && playerId && (!room.ranked || room.phase === 0)) {
                        removePlayer(playerId);
                    }
                    update();
                },
                "remove-player-ranked": (user, playerId) => {
                    if (room.hostId === user && playerId && room.ranked && room.phase === 1) {
                        saveRankedResults(user, playerId);
                    }
                    update();
                },
                "shuffle-players": (user) => {
                    if (room.hostId === user) {
                        let currentPlayers = [];
                        Object.keys(room.teams).forEach(teamId => {
                            const team = room.teams[teamId];
                            currentPlayers = currentPlayers.concat([...team.players]);
                            team.players = new JSONSet();
                        });
                        shuffleArray(currentPlayers);
                        while (currentPlayers.length > 0) {
                            Object.keys(room.teams).forEach(teamId => {
                                if (currentPlayers.length > 0)
                                    room.teams[teamId].players.add(currentPlayers.pop());
                            });
                        }
                        resetOrder();
                        update();
                    }
                },
                "restart-game": (user) => {
                    if (room.hostId === user)
                        restartGame();
                    update();
                },
                "set-round-time": (user, time) => {
                    if (!room.ranked && room.hostId === user && !isNaN(time))
                        room.roundTime = time || 0;
                    update();
                },
                "set-goal": (user, goal) => {
                    if (!room.ranked && room.hostId === user && !isNaN(goal) && goal > 0) {
                        /* в кастом-турике команды играют не до очков, а заданное число ходов */
                        if (!room.soloMode && room.turikSettings)
                            room.turikStageRounds = Math.round(goal) || 1;
                        else if (!room.soloMode)
                            room.goal = goal;
                        else
                            room.soloModeGoal = goal;
                    }
                    update();
                },
                "select-word-set": (user, wordSet) => {
                    if (!this.turikCustom && !room.ranked && room.phase === 0 && room.hostId === user)
                        selectWordSet(wordSet, user);
                },
                "give-host": (user, playerId) => {
                    // организатор турика передаёт хост в любой комнате, даже не будучи хостом
                    if ((room.hostId === user || isTurikAdmin(user)) && playerId) {
                        room.hostId = playerId;
                        this.emit("host-changed", user, playerId);
                    }
                    update();
                },
                "set-turn": (user, playerId) => {
                    if (room.hostId === user && playerId) {
                        const from = room.currentTeam;
                        setTurn(playerId);
                        if (room.phase === 2) switchClock(from);
                    }
                    update();
                },
                "set-assistant": (user, playerId) => {
                    if (room.hostId === user && playerId)
                        setAssistant(playerId);
                    update();
                },
                "set-mode": (user, mode) => {
                    if (!this.turikCustom && !room.ranked && room.phase === 0 && room.hostId === user
                        && ['team', 'solo', 'deaf'].includes(mode) && mode !== room.mode) {
                        room.mode = mode;
                        room.deafMode = false;
                        if (mode === 'team')
                            toggleSoloMode(false);
                        else if (mode === 'solo')
                            toggleSoloMode(true);
                        else if (mode === 'deaf') {
                            room.deafMode = true;
                            toggleSoloMode(false);
                        }
                    }
                    update();
                },
                "toggle-draw-mode": (user, state) => {
                    if (room.phase === 0 && room.hostId === user)
                        room.drawMode = state;
                    update();
                },
                "draw-add": (user, data) => {
                    if (!room.drawCommitOnly && room.drawMode && room.currentPlayer === user && checkDrawData(data)) {
                        this.state.drawTempList.push(data);
                        send([...room.onlinePlayers].filter((id) => id !== user), "draw-add", data);
                    }
                },
                "draw-commit": (user, data) => {
                    if (room.drawMode && room.currentPlayer === user && checkDrawData(data)) {
                        this.state.drawTempList = [];
                        this.state.drawList.push(data);
                        send([...room.onlinePlayers].filter((id) => id !== user), "draw-commit", [data]);
                    }
                },
                "draw-clear": (user) => {
                    if (room.drawMode && room.currentPlayer === user) {
                        this.state.drawTempList = [];
                        this.state.drawList = [];
                        send(room.onlinePlayers, "draw-clear");
                    }
                },
                /* Пак из words-manager по id (WordPackSelector в движке);
                   ручного списка в комнате больше нет — веха 11 words-manager */
                "setup-words-preset": async (user, packId) => {
                    if (room.hostId !== user || this.turikCustom) return;
                    let pack;
                    try {
                        pack = await this.loadWordPack(packId);
                    } catch (e) {
                        return;
                    }
                    this.setPack(pack);
                    update();
                },
                "toggle-ranked": (user, rankedMode) => {
                    if (!this.turikCustom && room.phase === 0 && room.hostId === user && room.rankedUsers[user]?.moderator)
                        toggleRanked(!room.ranked, rankedMode);
                    update();
                },
                "check-ranked-account": (user) => {
                    authRanked(user, true);
                    update();
                },
                "toggle-theme": (user) => {
                    registry.authUsers.processAchievement({user, room}, registry.achievements.aliasDarkTheme.id);
                }
            };
            if (this.turikCustom)
                this.loadTurikSettings();
        }

        /* Настройки кастом-турика по имени комнаты. Берём один раз: после
           раздачи ссылок в менеджере они уже не меняются */
        async loadTurikSettings() {
            const room = this.room;
            room.turikSettings = "loading";
            room.turikError = null;
            this.updatePublicState();
            let error = null;
            try {
                let name = String(room.roomId);
                try {
                    /* в адресе кириллица закодирована, менеджер знает «1А» */
                    name = decodeURIComponent(name);
                } catch (e) {
                }
                const response = await fetch(
                    `${turikUrl}/api/room-settings?room=${encodeURIComponent(name)}`,
                    {signal: AbortSignal.timeout(8000)});
                if (!response.ok) throw new Error(`менеджер турика ответил ${response.status}`);
                const settings = await response.json();
                if (!settings.found) throw new Error("такой комнаты в турике нет");
                if (!turikModes.includes(settings.mode)) throw new Error("этот режим игра пока не умеет");
                const pack = settings.words === "pack" ? await this.loadWordPack(settings.pack.id) : null;
                /* пока ждали ответа, комнату подняли из снимка */
                if (room.turikSettings === "ready") return;
                this.applyTurikSettings(settings, pack);
                if (settings.image) void this.loadTurikImage(settings.image);
            } catch (e) {
                if (room.turikSettings === "ready") return;
                error = e.message || String(e);
                this.registryLog(`alias турик ${room.roomId}: ${error}`);
                room.turikSettings = "error";
                room.turikError = error;
            }
            this.updatePublicState();
        }

        /* Фон, который комнате выбрал менеджер: кладём туда же, куда ложится
           загруженный игроками. Не приехал — играем без него */
        async loadTurikImage(name) {
            const room = this.room;
            try {
                const response = await fetch(`${turikUrl}/api/images/${encodeURIComponent(name)}`,
                    {signal: AbortSignal.timeout(15000)});
                if (!response.ok) throw new Error(`менеджер турика ответил ${response.status}`);
                const dir = `${registry.config.appDir}/public/user-data/rooms`;
                await fs.promises.mkdir(dir, {recursive: true});
                await fs.promises.writeFile(`${dir}/${room.roomId}.png`, Buffer.from(await response.arrayBuffer()));
                room.roomImage = +new Date();
                this.updatePublicState();
            } catch (e) {
                this.registryLog(`alias турик ${room.roomId}, фон: ${e.message}`);
            }
        }

        applyTurikSettings(settings, pack) {
            const room = this.room;
            room.turikMode = settings.mode;
            room.turikTitle = settings.title || null;
            if (settings.mode === "own-packs") room.ownPacks = room.ownPacks || {};
            room.soloMode = settings.kind === "solo";
            room.mode = room.soloMode ? "solo" : "team";
            room.roundTime = settings.turnTime;
            if (room.soloMode)
                room.soloModeGoal = settings.length;
            else
                room.turikStageRounds = settings.length;
            if (pack)
                this.setPack(pack);
            else {
                room.level = turikLevels[settings.words];
                this.resetWordSource();
                this.fillHand();
            }
            this.state.participants = settings.participants;
            this.state.participantPacks = settings.packs;
            room.turikSettings = "ready";
            void this.fillOwnPacks();
            room.onlinePlayers.forEach(this.sendSalutesLeft);
        }

        /* own-packs: каждый объясняет слова из своего пака. Колода одна на пак: если
           его взяли двое, слова у них не повторятся */
        setOwnPack(user, pack, random) {
            const decks = this.state.packDecks = this.state.packDecks || {};
            if (!pack.items || !pack.items.length) throw new Error("пак пустой");
            decks[pack.id] = decks[pack.id] || {items: shuffleArray([...pack.items]), index: 0};
            this.room.ownPacks[user] = {id: pack.id, name: pack.name, random: random || undefined};
        }
        /* Паки игроки выбрали на чек-ине, менеджер прислал их вместе с настройками:
           {id на сайте: id пака}. Кто не выбрал, после «Начать» (random) получает
           случайный из популярных. Не вышло — объясняет обычные слова раунда */
        async fillOwnPacks(random) {
            const room = this.room;
            if (room.turikMode !== "own-packs" || room.turikSettings !== "ready") return;
            if (this.ownPacksLoading) {
                this.ownPacksQueued = {random: random || this.ownPacksQueued?.random};
                return;
            }
            const wantedBy = (user) => this.state.participantPacks?.[room.authUsers[user]?._id];
            const needs = (user) => {
                const current = room.ownPacks[user], wanted = wantedBy(user);
                if (room.phase === 2 && room.currentPlayer === user) return false;
                /* вошёл на сайт позже, чем сел, — случайный меняем на выбранный */
                return current ? !!(current.random && wanted) : !!(wanted || random);
            };
            const users = Object.values(room.teams).flatMap((team) => [...team.players]).filter(needs);
            if (!users.length) return;
            this.ownPacksLoading = true;
            const fail = (e) => this.registryLog(`alias турик ${room.roomId}, свои паки: ${e.message}`);
            let choice = [];
            if (users.some((user) => !wantedBy(user))) try {
                const {packs} = await wordsApi.packs();
                const good = packs.filter((it) => it.lines >= 50).sort((a, b) => b.plays - a.plays).slice(0, 60);
                choice = shuffleArray(good.length ? good : [...packs]);
            } catch (e) {
                fail(e);
            }
            await Promise.all(users.map(async (user, i) => {
                const wanted = wantedBy(user), id = wanted || choice[i % choice.length]?.id;
                if (id) try {
                    const pack = await wordsApi.packItems(id);
                    if (needs(user)) this.setOwnPack(user, pack, !wanted);
                } catch (e) {
                    fail(e);
                }
            }));
            this.ownPacksLoading = false;
            this.updatePublicState();
            const queued = this.ownPacksQueued;
            this.ownPacksQueued = null;
            if (queued) await this.fillOwnPacks(queued.random);
        }

        /* Поставить пак: played — строки, уже сыгранные до рестарта */
        setPack(pack, played) {
            const room = this.room;
            this.resetWordSource();
            this.state.wordSourceSet = true;
            const skip = new Set(played || []);
            this.state.roomWordsList = shuffleArray(pack.items.filter((it) => !skip.has(it)));
            room.wordIndex = 0;
            room.wordsEnded = false;
            room.level = 0;
            room.packId = pack.id;
            room.packName = pack.name;
        }

        /* Сменился источник слов (уровень, пак): рука и вшитый список
           прежнего больше не годятся, ответ запроса в полёте — тоже */
        resetWordSource() {
            this.state.hand = [];
            this.state.played = this.state.played || {};
            this.state.fallbackList = null;
            this.state.fallbackIndex = 0;
            this.handLoad = null;
            this.handToken = (this.handToken || 0) + 1;
        }

        /* Догрузить руку до пачки, если в ней меньше HAND_MIN. Один запрос
           за раз; ответ для уже сменённого уровня выбрасываем */
        fillHand() {
            const room = this.room, state = this.state;
            if (room.level === 0 || !wordsApi.enabled || Date.now() < wordsApiRetryAt)
                return Promise.resolve();
            if (this.handLoad)
                return this.handLoad;
            if (state.hand.length >= HAND_MIN)
                return Promise.resolve();
            const
                level = room.level,
                token = this.handToken,
                played = state.played[level] = state.played[level] || [],
                {dictionary, ratio} = wordSource(level);
            this.handLoad = wordsApi.words({
                dictionary,
                ratio,
                count: HAND_BATCH - state.hand.length,
                exclude: played.concat(state.hand.map((it) => it.id)),
            }).then(({words, reset}) => {
                if (token !== this.handToken) return;
                /* словарь кончился: сыгранные начинаем заново с этой выдачи */
                if (reset)
                    state.played[level] = [];
                state.hand.push(...words);
            }).catch((error) => {
                wordsApiRetryAt = Date.now() + API_RETRY_DELAY;
                registry.log(`alias words-manager: ${error.message}`);
            }).finally(() => {
                if (token === this.handToken)
                    this.handLoad = null;
            });
            return this.handLoad;
        }

        /* Следующее слово раунда: {id, text}; у пака и вшитого словаря id нет.
           null — кончился пак */
        drawWord() {
            const room = this.room, state = this.state;
            const deck = room.turikMode === "own-packs" && state.packDecks?.[room.ownPacks[room.currentPlayer]?.id];
            if (deck) {
                if (deck.index >= deck.items.length) {
                    shuffleArray(deck.items);
                    deck.index = 0;
                }
                return {id: null, text: deck.items[deck.index++]};
            }
            if (room.level === 0) {
                if (state.roomWordsList && room.wordIndex < state.roomWordsList.length)
                    return {id: null, text: state.roomWordsList[room.wordIndex++]};
                /* в кастом-турике пак идёт по второму кругу: раунд не обрывать */
                if (this.turikCustom && state.roomWordsList?.length) {
                    shuffleArray(state.roomWordsList);
                    room.wordIndex = 1;
                    return {id: null, text: state.roomWordsList[0]};
                }
                return null;
            }
            let word = state.hand.shift();
            if (word)
                (state.played[room.level] = state.played[room.level] || []).push(word.id);
            else {
                /* words-manager молчит или рука ещё не приехала — вшитый словарь,
                   по кругу, как раньше колода */
                if (!state.fallbackList || state.fallbackIndex >= state.fallbackList.length) {
                    state.fallbackList = shuffleArray([...fallbackWords[room.level]]);
                    state.fallbackIndex = 0;
                }
                word = {id: null, text: state.fallbackList[state.fallbackIndex++], fallback: true};
            }
            if (state.hand.length < HAND_MIN / 2)
                this.fillHand();
            return word;
        }

        getPlayerCount() {
            return Object.keys(this.room.playerNames).length;
        }

        getActivePlayerCount() {
            return this.room.onlinePlayers.size;
        }

        getLastInteraction() {
            return this.lastInteraction;
        }

        getSnapshot() {
            return {
                room: this.room,
                state: {
                    activeWord: this.state.activeWord,
                    activeWordId: this.state.activeWordId,
                    activeWordFallback: this.state.activeWordFallback,
                    /* id сыгранных — чтобы после рестарта не пошли по
                       второму кругу; руку и вшитый список собираем заново */
                    played: this.state.played,
                    salutes: this.state.salutes,
                    participants: this.state.participants,
                    participantPacks: this.state.participantPacks,
                    /* целиком: личный пак после рестарта заново могут и не дать */
                    packDecks: this.state.packDecks,
                    /* строки пака, которые уже были, — сам пак после
                       рестарта грузим заново по room.packId */
                    packPlayed: this.room.packId && this.state.roomWordsList
                        ? this.state.roomWordsList.slice(0, this.room.wordIndex) : undefined
                }
            };
        }

        setSnapshot(snapshot) {
            Object.assign(this.room, snapshot.room);
            this.state = Object.assign({hand: [], played: {}}, snapshot.state, {
                hand: [],
                roomWordsList: null,
                wordSourceSet: true,
            });
            const packPlayed = this.state.packPlayed;
            delete this.state.packPlayed;
            if (this.room.level === 0) {
                if (this.room.packId) {
                    /* пока пак едет, раунд не начнётся: слов нет — комната
                       ждёт так же, как ждала бы пустой пак */
                    const packId = this.room.packId;
                    this.loadWordPack(packId).then((pack) => {
                        if (this.room.packId !== packId) return;
                        this.setPack(pack, packPlayed);
                        this.updatePublicState();
                    }).catch(() => {
                        if (this.room.packId !== packId) return;
                        this.room.packId = null;
                        this.room.packName = null;
                        this.room.level = 2;
                        this.resetWordSource();
                        this.fillHand();
                        this.updatePublicState();
                    });
                } else {
                    this.room.level = 2;
                    this.room.packName = null;
                }
            }
            this.resetWordSource();
            this.fillHand();
            this.room.phase = 0;
            this.room.currentBet = Infinity;
            this.room.timer = null;
            this.room.onlinePlayers = new JSONSet();
            this.room.spectators = new JSONSet();
            this.room.readyPlayers = new JSONSet(this.room.readyPlayers);
            Object.keys(this.room.teams).forEach((teamId) => {
                this.room.teams[teamId].players = new JSONSet(this.room.teams[teamId].players);
            });
            this.room.onlinePlayers.clear();
            this.room.letters = null;
            /* сервер перезапустили, пока ждали менеджера */
            if (this.turikCustom && this.room.turikSettings !== "ready")
                this.loadTurikSettings();
        }
    }

    function makeId() {
        let text = "";
        const possible = "abcdefghijklmnopqrstuvwxyz0123456789";

        for (let i = 0; i < 5; i++)
            text += possible.charAt(Math.floor(Math.random() * possible.length));
        return text;
    }

    function shuffleArray(array) {
        let currentIndex = array.length, temporaryValue, randomIndex;
        while (0 !== currentIndex) {
            randomIndex = Math.floor(Math.random() * currentIndex);
            currentIndex -= 1;
            temporaryValue = array[currentIndex];
            array[currentIndex] = array[randomIndex];
            array[randomIndex] = temporaryValue;
        }
        return array;
    }

    class JSONSet extends Set {
        constructor(iterable) {
            super(iterable)
        }

        toJSON() {
            return [...this]
        }
    }

    registry.createRoomManager(path, GameState);
}

module.exports = init;
