//import React from "react";
//import ReactDOM from "react-dom"
//import io from "socket.io"
function makeId() {
    let text = "";
    const possible = "abcdefghijklmnopqrstuvwxyz0123456789";

    for (let i = 0; i < 5; i++)
        text += possible.charAt(Math.floor(Math.random() * possible.length));
    return text;
}


/* Кастом-турик: правила раунда приходят от турик-менеджера вместе с названием */
const turikHints = {
    "crowd": "Один угадывает, остальные объясняют",
    "bonus-time": "+3 секунды за слово",
    "letters": "Буква стоит 0.1 балла",
    "shared-timer": "Меньше очков — лучше",
    "two-timers": "У кого вышло время, тот проиграл",
    "own-packs": "Каждый объясняет свой пак"
};
/* Очки бывают дробными: без округления 0.1 + 0.2 вылезает хвостом */
const roundScore = (value) => Math.round(value * 10) / 10;
/* Слово ходит между командами, играют обе сразу */
const isSharedRound = (mode) => mode === "shared-timer" || mode === "two-timers";
/* Общий таймер: стрелки у слова переключают секунды → 0 (снять) → 20 (штраф) */
const cycleSeconds = (word, step) => {
    const values = [...new Set([word.seconds, 0, 20])];
    const index = Math.max(values.indexOf(word.points), 0);
    return values[(index + step + values.length) % values.length];
};

class TurikRound extends React.Component {
    render() {
        const data = this.props.data;
        if (data.turikSettings !== "ready") return "";
        const
            total = data.soloMode ? data.soloModeGoal : data.turikStageRounds,
            ownPack = data.turikMode === "own-packs" && data.phase !== 0 && data.ownPacks[data.currentPlayer],
            hint = ownPack ? `Пак: ${ownPack.name}` : turikHints[data.turikMode],
            current = Math.min((data.soloMode ? data.soloModeRound : data.teamRound) + 1, total);
        return (
            <div className="turik-round">
                <div className="turik-round-title">
                    {data.turikTitle ? `${data.turikTitle} · ` : ""}{data.soloMode ? "круг" : data.turikMode === "two-timers" ? "партия" : "ход"} {current} из {total}
                </div>
                {hint ? <div className="turik-round-hint">{hint}</div> : ""}
            </div>
        );
    }
}

/* Салют: запас из трёх, с каждым раундом возвращается один. Общая пауза после любого запуска — и чтобы двойной
   клик не съел два, и чтобы вспышки не частили */
class SaluteButton extends React.Component {
    render() {
        const {data, game} = this.props, {salutesLeft: left, salutePaused: paused} = data;
        const seated = Object.values(data.teams || {}).some((team) => [...team.players].includes(data.userId));
        if (data.turikSettings !== "ready" || left == null || !seated) return "";
        const active = left > 0 && !paused;
        return (
            <div className={cs("salute-button", {active})}
                 title={left > 0 ? "Запустить салют. Кто запустил, никто не узнает" : "Салюты кончились. В следующем раунде вернётся один"}
                 onClick={() => active && game.socket.emit("salute")}>
                <span className="salute-icon">🎆</span>
                <span className="salute-left">
                    {[0, 1, 2].map((i) => <i key={i} className={cs({spent: i >= left})}/>)}
                </span>
            </div>
        );
    }
}

class Teams extends React.Component {
    render() {
        const
            data = this.props.data,
            game = this.props.game;
        if (data.phase === 0 && (!data.soloMode || Object.keys(data.teams).length === 0))
            data.teams["new"] = {
                players: [],
                score: 0
            };
        return (
            <div
                className={cs("team-list", {started: data.phase !== 0, "not-started": data.phase === 0})}>
                {data.teams && Object.keys(data.teams).map((teamId, index) => {
                        let score = data.teams[teamId].score;
                        if (data.gameIsOver && data.teams[teamId].wordPoints > 0)
                            score += data.teams[teamId].wordPoints;
                        score = roundScore(score);
                        return (<div onClick={() => game.handleTeamClick(teamId)} className={cs("team", {
                            join: !(teamId !== "new" || data.phase !== 0),
                            current: data.currentTeam === teamId,
                            "goal-reached": data.teams[teamId].score + (data.teams[teamId].wordPoints || 0) >= data.goal,
                            winner: data.teams[teamId].winner
                        })} key={index}>
                            {data.soloMode ? "" : (<div className="score" onTouchStart={(e) => e.target.focus()}>
                                {data.hostId === data.userId ?
                                    (<i className="material-icons host-button change-score"
                                        title="Изменить"
                                        onClick={(evt) => game.handleSetScore(teamId, evt)}>
                                        edit
                                    </i>) : ""}
                                {isSharedRound(data.turikMode) ?
                                    <span className="team-number">Команда {index + 1}</span> : ""}
                                Score: {score}
                                {!data.gameIsOver ? <span className={cs("word-points", {
                                    active: data.teams[teamId].wordPoints,
                                    positive: data.teams[teamId].wordPoints > 0,
                                    negative: data.teams[teamId].wordPoints < 0
                                })}>{Math.abs(data.teams[teamId].wordPoints)}</span> : ""}
                            </div>)}
                            <div className="players-container">
                                {
                                    data.teams[teamId].players && data.teams[teamId].players.map(
                                        (player, index) => (<Player key={index} data={data} id={player} game={game}/>)
                                    )
                                }
                            </div>
                        </div>);
                    }
                )}
            </div>
        );
    }
}

class Spectators extends React.Component {
    render() {
        const
            data = this.props.data,
            game = this.props.game;
        return (
            <div
                onClick={() => game.handleSpectatorsClick()}
                className={cs("spectators", data.phase !== 0 ? " started" : " not-started")}>
                {
                    data.spectators && data.spectators.map(
                        (player, index) => (<Player key={index} data={data} id={player} spectator={true} game={game}/>)
                    )
                }
            </div>
        );
    }
}

const formatTimer = (ms) => new Date(Math.max(ms, 0)).toUTCString().match(/(\d\d:\d\d )/)[0].trim();

/* Таймер команды сбоку от пульта: над словами его утаскивало бы вверх вместе со списком */
class TeamClock extends React.Component {
    render() {
        const
            {data, index} = this.props,
            teamId = Object.keys(data.teams)[index];
        if (data.turikMode !== "two-timers" || data.phase === 0 || !teamId)
            return "";
        const active = data.phase === 2 && data.currentTeam === teamId;
        return (
            <div className={cs("team-clock", {active, lost: data.clockLoser === teamId})}>
                <div className="team-clock-name">Команда {index + 1}</div>
                {formatTimer(active ? data.timer : data.clocks?.[teamId] ?? data.roundTime * 1000)}
            </div>
        );
    }
}

class Timer extends React.Component {
    render() {
        const data = this.props.data;
        return (
            <div className="timer">
                {this.props.data.timer && (new Date(this.props.data.timer)).toUTCString().match(/(\d\d:\d\d )/)[0].trim()}
            </div>
        );
    }
}

/* Тёмная тема по умолчанию: светлая — только если её выбрали («0») */
const isDarkTheme = () => localStorage.darkThemeAlias !== "0";

class Words extends React.Component {
    render() {
        const
            data = this.props.data,
            game = this.props.game,
            sharedTimer = data.turikMode === "shared-timer",
            teamIds = Object.keys(data.teams);
        return (
            <div className={cs("words", data.phase === 1 && data.turikMode !== "two-timers" ? " counting" : "")}>
                {data.currentWords && ((!(data.activeWord && data.phase === 2) ? data.currentWords : data.currentWords.concat([{
                    points: 1,
                    word: data.activeWord
                }])).map((word, index) => (
                    <div className={cs("word", {skipped: word.skipped})}
                         onTouchStart={(e) => e.target.focus()}
                    >
                        {game.isMobile ? <div className="points-button remove-points" onClick={() =>
                            game.handleRemoveWordPoints(index)}>−</div> : ""}
                        {word.team ? <span className="word-team" title={`Команда ${teamIds.indexOf(word.team) + 1}`}>
                            {teamIds.indexOf(word.team) + 1}</span> : ""}
                        &nbsp;<span className="word-text">{hyphenate(hyphenateEn(word.word))}</span>&nbsp;
                        {word.letters ? <span className="word-letters" title={`Открыто букв: ${word.letters}`}>
                            −{roundScore(word.letters * 0.1)}</span> : ""}
                        <input
                            className={cs({positive: word.points > 0, negative: word.points < 0})}
                            type="number" value={word.points}
                            min={sharedTimer ? undefined : "-1"} max={sharedTimer ? undefined : "1"}
                            onChange={evt => game.handleChangeWordPoints(index, evt.target.valueAsNumber)}
                        />

                        {word.id || word.fallback ? <WordPageLink data={data} wordId={word.id}
                                                                  fallback={word.fallback} section="alias"
                                                                  className="word-page-menu"/> : ""}
                        {game.isMobile ? <div className="points-button add-points" onClick={() =>
                            game.handleAddWordPoints(index)}>+</div> : ""}
                    </div>
                )))}
            </div>
        );
    }
}

class Player extends React.Component {
    render() {
        const
            data = this.props.data,
            game = this.props.game,
            id = this.props.id,
            isHost = data.hostId === data.userId,
            /* Организатор турика передаёт хост, не будучи хостом: турик ведут
               снаружи, и ждать, пока действующий хост сам отдаст управление, некогда */
            canGiveHost = isHost || (data.turikAdmins || []).includes(data.userId);
        let score = data.playerScores[id] || 0;
        if (data.gameIsOver && data.playerWordPoints[id])
            score = roundScore(score + data.playerWordPoints[id]);
        const scoreKey = data.rankedMode === 'nometa' ? 'scoreNoMeta' : data.rankedMode === 'easy' ? 'scoreEasy' : 'score';
        return (
            <div className={cs("player", {
                ready: ~data.readyPlayers.indexOf(id),
                offline: !~data.onlinePlayers.indexOf(id),
                self: id === data.userId,
                current: id === data.currentPlayer,
                assistant: id === data.currentAssistant
            })} data-userId={id} onTouchStart={(e) => e.target.focus()}>
                <UserAudioMarker user={id} data={data}/>
                {((data.phase === 0 || data.rankedResultsSaved) && data.rankedUsers[id] && data.ranked) ? (
                    <span className="ranked-score">[{!data.rankedResultsSaved
                        ? (data.rankedUsers[id][scoreKey] || 1000) : (data.rankedUsers[id][scoreKey] || 1000) - (data.rankedScoreDiffs[id] || 0)}
                        {(data.rankedResultsSaved && !data.spectators.includes(id)) ? (
                            <span
                                className={cs("word-points", {
                                    active: true,
                                    positive: data.rankedScoreDiffs[id] > 0,
                                    negative: data.rankedScoreDiffs[id] < 0,
                                    equal: data.rankedScoreDiffs[id] === 0
                                })}>{Math.abs(data.rankedScoreDiffs[id])}</span>) : ""}]&nbsp;&nbsp;</span>) : ''}
                <PlayerName data={data} id={id}/>
                {data.soloMode && !this.props.spectator ? (
                    <span className="player-score">&nbsp;({score}{!data.gameIsOver ? (<span
                        className={cs("word-points", {
                            active: data.playerWordPoints[id],
                            positive: data.playerWordPoints[id] > 0,
                            negative: data.playerWordPoints[id] < 0
                        })}>{Math.abs(data.playerWordPoints[id])}</span>) : ""}{data.hostId === data.userId ?
                        (<i className="material-icons host-button change-player-score"
                            title="Изменить"
                            onClick={(evt) => game.handleSetPlayerScore(id, evt)}>
                            edit
                        </i>) : ""})</span>) : ""}
                {(isHost || canGiveHost || data.hostId === id) ? (
                    <div className="player-host-controls">
                        {isHost && !this.props.spectator && id !== data.currentPlayer && id !== data.currentAssistant ?
                            (<i className="material-icons host-button"
                                title="Передать ход"
                                onClick={(evt) => game.handleSetTurn(id, evt)}>
                                reply
                            </i>) : ""}
                        {isHost && !this.props.spectator && data.soloMode && id !== data.currentPlayer && id !== data.currentAssistant ?
                            (<i className="material-icons host-button"
                                title="Сделать угадывающим"
                                onClick={(evt) => game.handleSetAssistant(id, evt)}>
                                reply_all
                            </i>) : ""}
                        {canGiveHost && data.hostId !== id ?
                            (<i className="material-icons host-button"
                                title="Передать хоста"
                                onClick={(evt) => game.handleGiveHost(id, evt)}>
                                vpn_key
                            </i>) : ""}
                        {isHost && data.userId !== id ?
                            (<i className="material-icons host-button"
                                title="Удалить"
                                onClick={(evt) => game.handleRemovePlayer(id, evt, this.props.spectator)}>
                                delete_forever
                            </i>) : ""}
                        {(data.hostId === id) ? (
                            <i className="material-icons host-button inactive"
                               title="Хост">
                                stars
                            </i>
                        ) : ""}
                    </div>
                ) : ""}
                {data.turikMode === "own-packs" && data.ownPacks && !this.props.spectator
                    ? <div className="own-pack" title={data.ownPacks[id]?.name}>
                        {data.ownPacks[id]?.name || "случайный пак"}</div> : ""}
            </div>
        );
    }

}

class Game extends React.Component {
    componentDidMount() {
        this.gameName = "alias";
        CommonRoom.roomInit(this);
        const initArgs = CommonRoom.roomInit(this);
        /* класс ставит ещё app.html, до загрузки — без белой вспышки */
        if (isDarkTheme())
            document.body.classList.add("dark-theme");
        this.socket.on("state", (state) => {
            let initDrawMode, needScroll;
            if (this.state.inited && this.state.currentWords.length < state.currentWords.length)
                needScroll = true;
            if (!this.state.drawMode && state.drawMode)
                initDrawMode = true;
            CommonRoom.processCommonRoom(state, this.state, {
                maxPlayers: "∞",
                largeImageKey: "alias",
                details: "Alias/Шляпа"
            }, this);

            if (state.voiceEnabled) {
                if (state.deafMode) {
                    if (state.phase === 2 && state.currentPlayer === this.userId)
                        window.dispatchEvent(new Event('self-deafen'));
                    else
                        window.dispatchEvent(new Event('self-undeafen'));
                } else if (this.state.deafMode && !state.deafMode)
                    window.dispatchEvent(new Event('self-undeafen'));
            }

            this.setState(Object.assign({
                userId: this.userId,
                activeWord: this.state.activeWord,
                wordPacks: this.state.wordPacks || {},
                media: this.state.media || {
                    audioTracks: {}
                }
            }, state), () => {
                if (initDrawMode) this.initDrawMode();
                if (needScroll)
                    window.scrollTo(0, document.body.scrollHeight);
            });
            if (!state.drawMode && this.sketcher)
                this.sketcher = null;
            if (this.sketcher) {
                this.sketcher.setActive(this.state.currentPlayer === this.state.userId);
                this.sketcher.updateState(state);
            }
        });
        this.socket.on("active-word", (data) => {
            this.setState(Object.assign({}, this.state, {
                activeWord: data && data.word
            }));
        });
        this.socket.on("salutes-left", (salutesLeft) => this.setState({salutesLeft}));
        this.socket.on("salute", () => {
            window.launchSalute();
            this.setState({salutePaused: true});
            clearTimeout(this.saluteTimeout);
            this.saluteTimeout = setTimeout(() => this.setState({salutePaused: false}), 3000);
        });
        this.socket.on("timer-end", () => {
            this.timerSound.play();
        });
        this.socket.on("message", text => {
            popup.alert({content: text});
        });
        window.socket.on("disconnect", (event) => {
            this.setState({
                inited: false,
                disconnected: true,
                disconnectReason: event.reason
            });
        });
        ;
        this.socket.on("prompt-delete-prev-room", (roomList) => {
            if (localStorage.acceptDelete =
                prompt(`С одного IP открыто слишком много комнат: ${roomList.join(", ")}. Удалить одну из них?`, roomList[0]))
                location.reload();
        });
        this.socket.on("reload", () => {
            setTimeout(() => window.location.reload(), 3000);
        });
        this.socket.on("ping", (id) => {
            this.socket.emit("pong", id);
        });
        this.socket.on("highlight-user", (userId) => {
            const playerNode = document.querySelector(`[data-userId='${userId}']`);
            if (playerNode) {
                playerNode.classList.add("highlight-anim");
                setTimeout(() => playerNode && playerNode.classList.remove("highlight-anim"), 100);
            }
        });
        document.title = `Alias - ${initArgs.roomId}`;
        this.socket.emit("init", initArgs);
        this.timerSound = new Audio("/alias/beep.mp3");
        window.addEventListener("resize", () => {
            if (this.sketcher)
                this.sketcher.reallign_width_parent_div();
        });
        window.hyphenate = createHyphenator(hyphenationPatternsRu);
        window.hyphenateEn = createHyphenator(hyphenationPatternsEnUs);
        if (/iPad|iPhone|iPod/.test(navigator.userAgent)) {
            const fixUserScale = (evt) => {
                if (evt && evt.originalEvent && evt.originalEvent.scale !== 1) {
                    evt.originalEvent.preventDefault();
                    document.body.style.transform = "scale(1)";
                }
            };
            document.addEventListener("gesturestart", fixUserScale);
            document.addEventListener("touchmove", fixUserScale);
        }
        let keyDownSubscriber = true;
        const subscribeKeydown = () => {
            document.body.addEventListener("keydown", (evt) => {
                if (evt.code === "Space") {
                    this.handleAction();
                    keyDownSubscriber = false;
                }
            }, {once: true});
        };
        subscribeKeydown();
        document.body.addEventListener("keyup", (evt) => {
            if (evt.code === "Space" && !keyDownSubscriber)
                subscribeKeydown();
        });
        if (/(android|bb\d+|meego).+mobile|avantgo|bada\/|blackberry|blazer|compal|elaine|fennec|hiptop|iemobile|ip(hone|od)|ipad|iris|kindle|Android|Silk|lge |maemo|midp|mmp|netfront|opera m(ob|in)i|palm( os)?|phone|p(ixi|re)\/|plucker|pocket|psp|series(4|6)0|symbian|treo|up\.(browser|link)|vodafone|wap|windows (ce|phone)|xda|xiino/i.test(navigator.userAgent)
            || /1207|6310|6590|3gso|4thp|50[1-6]i|770s|802s|a wa|abac|ac(er|oo|s\-)|ai(ko|rn)|al(av|ca|co)|amoi|an(ex|ny|yw)|aptu|ar(ch|go)|as(te|us)|attw|au(di|\-m|r |s )|avan|be(ck|ll|nq)|bi(lb|rd)|bl(ac|az)|br(e|v)w|bumb|bw\-(n|u)|c55\/|capi|ccwa|cdm\-|cell|chtm|cldc|cmd\-|co(mp|nd)|craw|da(it|ll|ng)|dbte|dc\-s|devi|dica|dmob|do(c|p)o|ds(12|\-d)|el(49|ai)|em(l2|ul)|er(ic|k0)|esl8|ez([4-7]0|os|wa|ze)|fetc|fly(\-|_)|g1 u|g560|gene|gf\-5|g\-mo|go(\.w|od)|gr(ad|un)|haie|hcit|hd\-(m|p|t)|hei\-|hi(pt|ta)|hp( i|ip)|hs\-c|ht(c(\-| |_|a|g|p|s|t)|tp)|hu(aw|tc)|i\-(20|go|ma)|i230|iac( |\-|\/)|ibro|idea|ig01|ikom|im1k|inno|ipaq|iris|ja(t|v)a|jbro|jemu|jigs|kddi|keji|kgt( |\/)|klon|kpt |kwc\-|kyo(c|k)|le(no|xi)|lg( g|\/(k|l|u)|50|54|\-[a-w])|libw|lynx|m1\-w|m3ga|m50\/|ma(te|ui|xo)|mc(01|21|ca)|m\-cr|me(rc|ri)|mi(o8|oa|ts)|mmef|mo(01|02|bi|de|do|t(\-| |o|v)|zz)|mt(50|p1|v )|mwbp|mywa|n10[0-2]|n20[2-3]|n30(0|2)|n50(0|2|5)|n7(0(0|1)|10)|ne((c|m)\-|on|tf|wf|wg|wt)|nok(6|i)|nzph|o2im|op(ti|wv)|oran|owg1|p800|pan(a|d|t)|pdxg|pg(13|\-([1-8]|c))|phil|pire|pl(ay|uc)|pn\-2|po(ck|rt|se)|prox|psio|pt\-g|qa\-a|qc(07|12|21|32|60|\-[2-7]|i\-)|qtek|r380|r600|raks|rim9|ro(ve|zo)|s55\/|sa(ge|ma|mm|ms|ny|va)|sc(01|h\-|oo|p\-)|sdk\/|se(c(\-|0|1)|47|mc|nd|ri)|sgh\-|shar|sie(\-|m)|sk\-0|sl(45|id)|sm(al|ar|b3|it|t5)|so(ft|ny)|sp(01|h\-|v\-|v )|sy(01|mb)|t2(18|50)|t6(00|10|18)|ta(gt|lk)|tcl\-|tdg\-|tel(i|m)|tim\-|t\-mo|to(pl|sh)|ts(70|m\-|m3|m5)|tx\-9|up(\.b|g1|si)|utst|v400|v750|veri|vi(rg|te)|vk(40|5[0-3]|\-v)|vm40|voda|vulc|vx(52|53|60|61|70|80|81|83|85|98)|w3c(\-| )|webc|whit|wi(g |nc|nw)|wmlb|wonu|x700|yas\-|your|zeto|zte\-/i.test(navigator.userAgent.substr(0, 4))) {
            document.body.classList.add("is-mobile");
            this.isMobile = true;
        }
    }

    updateState() {
        this.setState(Object.assign({}, this.state));
    }

    initDrawMode() {
        this.sketcher = new Sketcher(document.getElementById("draw-pane"), this.socket, this.state);
        this.sketcher.setInvert(isDarkTheme());
        if (this.state.currentPlayer === this.state.userId)
            this.sketcher.setActive(true);
    }

    debouncedEmit(event, data) {
        clearTimeout(this.debouncedEmitTimer);
        this.debouncedEmitTimer = setTimeout(() => {
            this.socket.emit(event, data);
        }, 100);
    }

    constructor() {
        super();
        this.state = {
            inited: false
        };
    }

    handleSpectatorsClick() {
        if (this.state.phase === 0)
            this.socket.emit("spectators-join");
    }

    handleTeamClick(id) {
        if (this.state.phase === 0) {
            if (this.state.ranked && !this.state.authUsers[this.userId])
                window.commonRoom.toggleShowProfile(this.userId);
            else if (this.state.ranked && !this.state.rankedUsers[this.userId]) {
                this.socket.emit("check-ranked-account");
                setTimeout(() => {
                    this.socket.emit("team-join", id);
                }, 1000);
            } else {
                this.socket.emit("team-join", id);
            }
        }
    }

    handleAction() {
        if (this.unsavedRankedResults) {
            popup.confirm({content: "Сохранить результат Ranked-игры?"}, (evt) => evt.proceed && this.socket.emit("action"));
        } else if (this.state.turikMode === "crowd" && this.state.phase === 2)
            this.socket.emit("action", this.state.currentWords.length);
        else this.socket.emit("action");
    }

    setWordSeconds(id, value) {
        this.state.currentWords[id].points = value;
        this.socket.emit("set-word-points", this.state.currentWords);
    }

    handleChangeWordPoints(id, value) {
        const word = this.state.currentWords[id];
        if (word && word.seconds !== undefined) {
            /* на единицу поле меняют стрелки, остальное набрано руками */
            if (Math.abs(value - word.points) === 1)
                this.setWordSeconds(id, cycleSeconds(word, word.points - value));
            else if (value >= 0 && value <= this.state.roundTime)
                this.setWordSeconds(id, Math.round(value));
            return;
        }
        if (value > -2 && value < 2) {
            this.state.currentWords[id].points = value;
            this.socket.emit("set-word-points", this.state.currentWords);
        }
    }

    handleAddWordPoints(id) {
        const word = this.state.currentWords[id];
        if (word && word.seconds !== undefined)
            return this.setWordSeconds(id, cycleSeconds(word, -1));
        const value = this.state.currentWords[id].points + 1;
        if (value < 2) {
            this.state.currentWords[id].points = value;
            this.socket.emit("set-word-points", this.state.currentWords);
        }
    }

    handleRemoveWordPoints(id) {
        const word = this.state.currentWords[id];
        if (word && word.seconds !== undefined)
            return this.setWordSeconds(id, cycleSeconds(word, 1));
        const value = this.state.currentWords[id].points - 1;
        if (value > -2) {
            this.state.currentWords[id].points = value;
            this.socket.emit("set-word-points", this.state.currentWords);
        }
    }

    handleChangeBet(value) {
        this.socket.emit("set-words-bet", value);
    }

    handleClickChangeName() {
        popup.prompt({content: "Новое имя", value: window.commonRoom.getPlayerName(this.state.userId) || ""}, (evt) => {
            if (evt.proceed && evt.input_value.trim()) {
                this.socket.emit("change-name", evt.input_value.trim());
                localStorage.userName = evt.input_value.trim();
            }
        });
    }

    handleClickShuffle() {
        this.socket.emit("shuffle-players");
    }

    handleClickLevel(level) {
        this.socket.emit("select-word-set", level);
    }

    handleClickRestart() {
        if (!this.gameIsOver)
            popup.confirm({content: "Начать заново? Точно?"}, (evt) => evt.proceed && this.socket.emit("restart-game"));
        else if (this.unsavedRankedResults)
            popup.confirm({content: "Результаты рейтинговой игры будут потеряны. Вы уверены?"}, (evt) => evt.proceed && this.socket.emit("restart-game"))
        else
            this.socket.emit("restart-game")
    }

    handleClickToggleRankedMode(rankedMode) {
        this.socket.emit('toggle-ranked', rankedMode);
    }

    handleToggleTheme() {
        localStorage.darkThemeAlias = isDarkTheme() ? 0 : 1;
        if (isDarkTheme() && !this.toggleThemeSent && this.state.authUsers[this.state.userId]) {
            this.socket.emit('toggle-theme');
            this.toggleThemeSent = true;
        }
        document.body.classList.toggle("dark-theme");
        this.setState(Object.assign({}, this.state));
        if (this.sketcher)
            this.sketcher.setInvert(isDarkTheme());
    }

    handleClickStop() {
        if (this.unsavedRankedResults) {
            popup.confirm({content: `Результаты игры не будут сохранены. Вы уверены?`},
                (evt) => evt.proceed && this.socket.emit("stop-game"));
        } else this.socket.emit("stop-game");
    }

    handleClickResume() {
        this.socket.emit("action");
    }

    handleRemovePlayer(id, evt, isSpectator) {
        evt.stopPropagation();
        const name = window.commonRoom.getPlayerName(id);
        if (!this.state.ranked || this.state.phase === 0 || isSpectator) {
            if (this.state.phase !== 0 && !isSpectator)
                popup.confirm({content: `Удалить ${name}?`}, (evt) => evt.proceed && this.socket.emit("remove-player", id));
            else
                this.socket.emit("remove-player", id);
        } else
            popup.confirm({content: `При удалении игрока игра будет завершена, а он получит штраф. Удалить ${name}?`}, (evt) => evt.proceed && this.socket.emit("remove-player-ranked", id));
    }

    handleGiveHost(id, evt) {
        evt.stopPropagation();
        popup.confirm({content: `Передать хоста ${window.commonRoom.getPlayerName(id)}?`}, (evt) => evt.proceed && this.socket.emit("give-host", id));
    }

    handleSetTurn(id, evt) {
        evt.stopPropagation();
        this.socket.emit("set-turn", id);
    }

    handleSetAssistant(id, evt) {
        evt.stopPropagation();
        this.socket.emit("set-assistant", id);
    }

    handleSetScore(id, evt) {
        evt.stopPropagation();
        popup.prompt({
            content: "Очки",
            value: this.state.teams[id].score
        }, (evt) => evt.proceed && this.socket.emit("set-score", {
            teamId: id,
            score: evt.input_value
        }));
    }

    handleSetPlayerScore(id, evt) {
        evt.stopPropagation();
        popup.prompt({
            content: "Очки",
            value: this.state.playerScores[id] && this.state.playerScores[id].score || "0"
        }, (evt) => evt.proceed && this.socket.emit("set-player-score", {
            playerId: id,
            score: evt.input_value
        }));
    }

    handleChangeGoal(value) {
        this.debouncedEmit("set-goal", value);
    }

    handleChangeRoundTime(value) {
        this.debouncedEmit("set-round-time", value);
    }

    handleClickDrawClear(evt) {
        evt.stopPropagation();
        this.socket.emit("draw-clear");
    }

    handleClickToggleDrawMode(state) {
        this.socket.emit("toggle-draw-mode", state);
    }

    handleClickSetMode(mode) {
        this.socket.emit("set-mode", mode);
    }

    handleClickCloseRanked() {
        this.setState(Object.assign({}, this.state, {
            rankedModalActive: false,
        }));
    }

    handleClickOpenCustom() {
        this.setState({customModalActive: true});
    }

    handleClickOpenRanked() {

        if (!this.state.authUsers[this.userId]) {
            window.commonRoom.toggleShowProfile(this.userId);
        } else {
            this.socket.emit("check-ranked-account");
            setTimeout(() => {
                this.setState(Object.assign({}, this.state, {
                    rankedModalActive: true,
                }));
            }, 1000);
        }
    }

    render() {
        try {
            clearTimeout(this.timeOut);
            if (this.state.disconnected)
                return (<div
                    className="kicked">Disconnected{this.state.disconnectReason ? ` (${this.state.disconnectReason})` : ""}</div>);
            else if (this.state.inited) {
                document.body.classList.add("captcha-solved");
                const
                    data = this.state,
                    isHost = data.hostId === data.userId,
                    isTurn = data.currentPlayer === data.userId,
                    isTeamTurn = !data.soloMode
                        ? data.currentTeam && data.teams[data.currentTeam] && !!~data.teams[data.currentTeam].players.indexOf(data.userId)
                        : data.currentPlayer === data.userId || data.currentAssistant === data.userId,
                    turikMode = data.turikMode,
                    /* с общим таймером готовятся и играют обе команды сразу */
                    roundPlayers = isSharedRound(turikMode)
                        ? Object.values(data.teams).flatMap((team) => team.players)
                        : (data.teams[data.currentTeam] || {players: []}).players,
                    isRoundPlayer = data.soloMode ? isTeamTurn : roundPlayers.includes(data.userId),
                    /* в толпе «со стрелкой» тот, кто угадывает */
                    isExplainer = turikMode === "crowd" ? isTeamTurn && !isTurn : isTurn,
                    currentTeam = data.teams[data.currentTeam],
                    settingsMode = isHost && this.state.phase === 0 && !this.state.ranked,
                    /* режим и словарь кастом-турика заданы в менеджере */
                    rulesMode = settingsMode && !data.turikSettings;
                let actionText, statusText, extraAction,
                    showWordsBet = false,
                    gameIsOver,
                    hasPlayers = data.phase !== 0;
                data.showWatermark = false;
                data.gameIsOver = false;
                this.unsavedRankedResults = false;
                if (data.phase === 0 && data.turikSettings === "loading")
                    statusText = "Загружаем настройки турика…";
                else if (data.phase === 0 && data.turikSettings === "error") {
                    statusText = `Настройки турика не загрузились: ${data.turikError}`;
                    if (isHost)
                        extraAction = {text: "Повторить", event: "turik-retry"};
                } else if (data.phase === 0) {
                    const firstTeam = data.teams[Object.keys(data.teams)[0]];
                    hasPlayers = firstTeam && (!data.soloMode ? firstTeam.players.length > 0 : firstTeam.players.length > 1);
                    if (hasPlayers && (!data.ranked || firstTeam.players.length === 4)) {
                        if (isHost) {
                            statusText = "Можно начинать";
                            actionText = "Начать";
                        } else
                            statusText = "Начать может хост";
                    } else {
                        if (!data.ranked)
                            statusText = "Ждём игроков";
                        else
                            statusText = "Нужно хотя бы 4 игрока";
                    }
                } else if (data.phase === 1) {
                    if (data.soloModeRound >= data.soloModeGoal) {
                        gameIsOver = true;
                        data.gameIsOver = true;
                        const playerWin = Object.keys(data.playerScores).sort((idA, idB) =>
                            (data.playerScores[idB] + (data.playerWordPoints[idB] || 0)) - (data.playerScores[idA] + (data.playerWordPoints[idA] || 0)))[0];
                        /* в турике ничья законна, места расставит менеджер */
                        statusText = data.turikSettings ? "Все круги сыграны"
                            : `Победил ${window.commonRoom?.getPlayerName(playerWin)}!`;
                        data.showWatermark = true;
                        if (data.ranked && !data.rankedResultsSaved && data.hostId === data.userId) {
                            this.unsavedRankedResults = true;
                            actionText = "Сохранить";
                        }
                    }
                    if (data.turikSettings && !data.soloMode && data.teamRound >= data.turikStageRounds) {
                        gameIsOver = true;
                        data.gameIsOver = true;
                        statusText = turikMode === "two-timers" ? "Все партии сыграны" : "Все ходы сыграны";
                    }
                    if (!data.turikSettings && Object.keys(data.teams).indexOf(data.currentTeam) === 0) {
                        let mostPoints = 0,
                            mostPointsTeam,
                            teamsReachedGoal = Object.keys(data.teams).filter(teamId => {
                                const
                                    team = data.teams[teamId],
                                    points = team.score + (team.wordPoints || 0);
                                if (points > mostPoints) {
                                    mostPoints = points;
                                    mostPointsTeam = teamId;
                                }
                                return points >= data.goal;
                            }),
                            teamsReachedGoalScores = teamsReachedGoal.map((teamId) => data.teams[teamId].score + (data.teams[teamId].wordPoints || 0)).sort((a, b) => b - a);
                        if (teamsReachedGoal.length > 0 && (teamsReachedGoal.length === 1 || teamsReachedGoalScores[0] !== teamsReachedGoalScores[1])) {
                            gameIsOver = true;
                            data.teams[mostPointsTeam].winner = true;
                            statusText = `Team ${Object.keys(data.teams).indexOf(mostPointsTeam) + 1} wins!`;
                            data.gameIsOver = true;
                            data.showWatermark = true;
                        }
                    }
                    //showWordsBet = true;
                    if (!gameIsOver) {
                        if (isTurn && (!data.soloMode ? data.readyPlayers.length === roundPlayers.length : data.readyPlayers.length === 2)) {
                            actionText = "Начать!";
                            statusText = turikMode === "crowd" ? "Приготовься угадывать" : "Приготовься объяснять";
                        } else if (isRoundPlayer) {
                            actionText = "Готов";
                            statusText = isSharedRound(turikMode) ? "Ждём всех" : "Ждём команду.";
                        } else
                            statusText = "Ждём другую команду.";
                    }
                    this.gameIsOver = gameIsOver;
                } else if (data.phase === 2) {
                    if (isTeamTurn && (!data.deafMode ? isExplainer : !isTurn)) {
                        statusText = !data.deafMode ? "Объясняй!" : "Угадывай!";
                        actionText = "Дальше";
                        if (turikMode === "bonus-time" || isSharedRound(turikMode))
                            extraAction = {
                                text: turikMode === "two-timers" ? "Пропустить −3 сек"
                                    : turikMode === "shared-timer" ? "Пропустить +20" : "Пропустить",
                                event: "skip-word"
                            };
                    } else if (isTeamTurn) {
                        statusText = data.deafMode ? "Объясняй!" : "Угадывай!";
                        if (turikMode === "letters")
                            extraAction = {text: "Открыть букву −0.1", event: "open-letter"};
                    } else if (isSharedRound(turikMode) && isRoundPlayer)
                        statusText = "Угадывает другая команда";
                    else
                        statusText = "Играет другая команда — молчим.";
                    const timerSecondDiff = ((this.state.timer % 100) || 100);
                    if (this.state.timer - timerSecondDiff > 0) {
                        let timeStart = new Date();
                        this.timeOut = setTimeout(() => {
                            //console.log(`timer: ${this.state.timer} diff: ${timerSecondDiff}`);
                            if (data.phase === 2 && this.state.timer)
                                this.setState(Object.assign({}, this.state, {timer: this.state.timer - (new Date() - timeStart)}));
                        }, timerSecondDiff);
                    }
                }
                if (!gameIsOver) {
                    if (this.state.dictMode && this.state.dictLength === 0) {
                        actionText = null;
                        statusText = "Слова кончились, GG"
                    } else if (data.wordsEnded) {
                        actionText = null;
                        statusText = `Слова кончились`;
                    }
                }
                showWordsBet = false;
                /* Ход переходит каждые несколько секунд, и пульт не должен прыгать: в нём
                   одна строка постоянной высоты — либо кнопки, либо надпись */
                const compact = isSharedRound(turikMode) && data.phase !== 0;
                return (
                    <div className="game">
                        <CommonRoom state={this.state} app={this}/>
                        <div className={cs("game-board", {
                            active: this.state.inited,
                            "game-over": gameIsOver,
                            "solo-mode": this.state.soloMode,
                            ranked: this.state.ranked,
                            isMobile: this.isMobile,
                        })}>
                            <div className="teams-pane">
                                <div
                                    title={`${this.state.dictInitLength - this.state.dictLength} из ${this.state.dictInitLength} пройдено`}
                                    className={cs("dict-progress", {active: this.state.dictMode})}
                                >
                                    <div className="dict-progress-bar"
                                         style={{width: `${this.state.dictMode && (100 - Math.round((this.state.dictLength / this.state.dictInitLength) * 100))}%`}}/>
                                </div>
                                {data.drawMode ? (<div id="draw-pane">
                                    <i className={cs("material-icons", "button-clear-draw", {active: data.currentPlayer === data.userId})}
                                       onClick={(evt) => this.handleClickDrawClear(evt)}>delete_forever</i></div>) : ""}
                                {data.soloMode ? (data.ranked ? "Игроки Ranked" : "Игроки") : "Команды"}:
                                <Teams data={this.state} game={this}/>
                                <br/>
                                {/* В турике блок зрителей на залоченной комнате скрыт целиком:
                                    зрители заходят и выходят посреди игры, и список под
                                    командами дёргал бы вёрстку прямо во время раунда */}
                                <div className={cs("spectators-section", {
                                    active: this.state.phase === 0
                                        || (!data.turik && this.state.spectators && this.state.spectators.length)
                                })}>
                                    Зрители:
                                    <br/>
                                    <Spectators data={this.state} game={this}/>
                                </div>
                            </div>
                            <div className="control-pane">
                                <TurikRound data={this.state}/>
                                {isSharedRound(turikMode) ? "" : <Timer data={this.state}/>}
                                <Words data={this.state}
                                       game={this}/>
                                <br/>
                                <div className={cs("action-row", {
                                    compact,
                                    "turik-loading": data.turikSettings && data.turikSettings !== "ready"
                                })}>
                                <TeamClock data={this.state} index={0}/>
                                <div className="action-pane">
                                    {/* слов за раунд много: над списком таймер уезжал бы вверх */}
                                    {turikMode === "shared-timer" && compact
                                        ? <div className="timer">
                                            {formatTimer(data.phase === 2 ? data.timer : data.roundTime * 1000)}</div> : ""}
                                    {data.phase === 2 && turikMode === "letters"
                                        ? <div className="open-letters">{data.letters?.text || ""}…</div> : ""}
                                    <div className="action-buttons">
                                    <div className={cs("status-text", {hidden: compact && actionText})}>
                                        {statusText}
                                        <span className={cs("words-bet-label", {active: showWordsBet})}> Слов: </span>
                                        <input
                                            className={cs("words-bet-input", {active: showWordsBet})}
                                            disabled={!(isTurn && this.state.phase === 1)}
                                            type="number" min="1" max="99" value={data.currentBet}
                                            onChange={(evt) => !isNaN(evt.target.valueAsNumber)
                                                && this.handleChangeBet(evt.target.valueAsNumber)}/>
                                    </div>
                                    <div onClick={() => this.handleAction()}
                                         className={cs(
                                             "button-action", {
                                                 pressed: data.readyPlayers && ~data.readyPlayers.indexOf(data.userId),
                                                 active: !!actionText,
                                             })
                                         }>{actionText}</div>
                                    {extraAction ? <div className="button-extra"
                                                        onClick={() => this.socket.emit(extraAction.event)}>
                                        {extraAction.text}</div> : ""}
                                    </div>
                                </div>
                                <TeamClock data={this.state} index={1}/>
                                </div>
                            </div>
                            <SaluteButton data={this.state} game={this}/>
                            <div className="host-controls" onTouchStart={(e) => e.target.focus()}>
                                <div className="host-controls-menu">
                                    <div>
                                        <div className="little-controls">
                                            <div className="game-settings">
                                                <div className="set-goal"><i title={data.turikSettings ? "Сыграно и всего" : "Очки до победы"}
                                                                             className="material-icons">flag</i>
                                                    {settingsMode && this.state.soloMode ? `${this.state.soloModeRound}/`
                                                        : settingsMode && data.turikSettings ? `${data.teamRound}/` : ""}
                                                    {settingsMode ? (<input id="goal"
                                                                            type="number"
                                                                            min="1"
                                                                            value={!this.state.soloMode
                                                                                ? (data.turikSettings ? data.turikStageRounds : this.state.goal)
                                                                                : this.state.soloModeGoal}
                                                                            onChange={evt => this.handleChangeGoal(evt.target.valueAsNumber)}
                                                    />) : (<span
                                                        className="value">{this.state.soloMode
                                                        ? `${this.state.soloModeRound}/${this.state.soloModeGoal}`
                                                        : data.turikSettings
                                                            ? `${data.teamRound}/${data.turikStageRounds}`
                                                            : this.state.goal}</span>)}
                                                </div>
                                                <div className="set-round-time"><i title="Время раунда"
                                                                                   className="material-icons">timer</i>
                                                    {(settingsMode) ? (<input id="round-time"
                                                                              type="number"
                                                                              value={this.state.roundTime}
                                                                              min="0"
                                                                              onChange={evt => this.handleChangeRoundTime(evt.target.valueAsNumber)}
                                                    />) : (<span className="value">{this.state.roundTime}</span>)}
                                                </div>
                                            </div>
                                            {
                                                !data.ranked ? (<div className={cs("team-mode", {
                                                    "settings-button": rulesMode,
                                                    "level-selected": this.state.mode === 'team'
                                                })} onClick={() => this.handleClickSetMode('team')}>team
                                                </div>) : ''
                                            }
                                            <div className={cs("team-mode", {
                                                "settings-button": rulesMode,
                                                "level-selected": this.state.mode === 'solo'
                                            })}
                                                 onClick={() => this.handleClickSetMode('solo')}>solo
                                            </div>
                                            <div className={cs("team-mode", {
                                                "settings-button": rulesMode,
                                                "level-selected": this.state.mode === 'deaf'
                                            })}
                                                 onClick={() => this.handleClickSetMode('deaf')}>deaf
                                            </div>
                                            {/* Ranked — режим игры, не словарь: рядом с team / solo / deaf */}
                                            <div className={cs("team-mode", "ranked-mode", "settings-button", {
                                                "level-selected": this.state.ranked || this.state.rankedNoMeta
                                            })}
                                                 title="Ranked"
                                                 onClick={() => this.handleClickOpenRanked()}>
                                                <i className="material-icons">emoji_events</i>ranked{data.rankedNoMeta ? " · no meta" : ""}
                                            </div>
                                            {(settingsMode || (isHost && data.ranked && data.phase === 0)) ? (
                                                <>
                                                    <div className="spacer"/>
                                                    <div className="shuffle-players settings-button"
                                                         onClick={() => this.handleClickShuffle()}
                                                         title="Перемешать игроков">
                                                        <i
                                                            className="material-icons">casino</i>
                                                    </div>
                                                </>) : ""}
                                        </div>
                                        <div className="draw-mode-buttons">
                                            <div
                                                className={cs({
                                                    "settings-button": settingsMode,
                                                    "level-selected": !data.drawMode
                                                })}
                                                onClick={() => this.handleClickToggleDrawMode(false)}><i
                                                className="material-icons">record_voice_over</i>Объяснять
                                            </div>
                                            <div
                                                className={cs({
                                                    "settings-button": settingsMode,
                                                    "level-selected": data.drawMode
                                                })}
                                                onClick={() => this.handleClickToggleDrawMode(true)}><i
                                                className="material-icons">gesture</i>Рисовать
                                            </div>
                                        </div>
                                        <div className="start-game-buttons">
                                            <div
                                                className={cs({
                                                    "settings-button": rulesMode,
                                                    "level-selected": data.level === 1
                                                })}
                                                onClick={() => this.handleClickLevel(1)}><i
                                                className="material-icons">pets</i>Easy
                                            </div>
                                            <div
                                                className={cs({
                                                    "settings-button": rulesMode,
                                                    "level-selected": this.state.level === 2
                                                })}
                                                onClick={() => this.handleClickLevel(2)}><i
                                                className="material-icons">child_friendly</i>Normal
                                            </div>
                                            <div
                                                className={cs({
                                                    "settings-button": rulesMode,
                                                    "level-selected": this.state.level === 3
                                                })}
                                                onClick={() => this.handleClickLevel(3)}><i
                                                className="material-icons">school</i>Hard
                                            </div>
                                            <div
                                                className={cs({
                                                    "settings-button": rulesMode,
                                                    "level-selected": this.state.level === 4
                                                })}
                                                onClick={() => this.handleClickLevel(4)}><i
                                                className="material-icons">whatshot</i>Insane
                                            </div>
                                        </div>
                                        <div className="start-game-buttons row-2">
                                            <div
                                                className={cs("meta-game-button", {
                                                    "settings-button": rulesMode,
                                                    "level-selected": this.state.level === 5
                                                })}
                                                onClick={() => this.handleClickLevel(5)}><i
                                                className="material-icons">psychology</i>No meta<span
                                                className="level-hint"
                                                data-hint="Специальный словарь, адаптированный для объяснений по смыслу"><i
                                                className="material-icons">help_outline</i></span>
                                            </div>
                                            <div
                                                className={cs("custom-game-button", {
                                                    "settings-button": true,
                                                    "level-selected": this.state.level === 0,
                                                    "has-pack-name": this.state.packName
                                                })}
                                                title={this.state.packName || "Тематические паки"}
                                                onClick={() => this.handleClickOpenCustom()}>
                                                <i
                                                    className="material-icons">style</i>Тематический{this.state.packName
                                                ? `: ${this.state.packName}` : ""}
                                            </div>
                                        </div>
                                    </div>
                                </div>
                                <div className="side-buttons">
                                    {this.state.userId === this.state.hostId ?
                                        <i onClick={() => this.socket.emit("set-room-mode", false)}
                                           className="material-icons exit settings-button">store</i> : ""}
                                    {/* вместо модерации в игре — words-manager на сайте */}
                                    <WordsSiteLink data={data} section="alias"/>
                                    {(isHost && hasPlayers && (data.phase === 0 || this.gameIsOver)) ?
                                        (<i onClick={() => this.handleClickRestart()}
                                            className="material-icons start-game settings-button">sync</i>) : ""}
                                    {(isHost && hasPlayers) ? (data.phase === 0
                                        ? (<i onClick={() => this.handleClickResume()}
                                              className="material-icons start-game settings-button">lock_open</i>)
                                        : (<i onClick={() => this.handleClickStop()}
                                              className="material-icons start-game settings-button">{
                                            this.state.phase === 2 ? "pause" : "lock_outline"
                                        }</i>)) : ""}
                                    <i onClick={() => this.handleClickChangeName()}
                                       className="toggle-theme material-icons settings-button">edit</i>
                                    {!isDarkTheme()
                                        ? (<i onClick={() => this.handleToggleTheme()}
                                              className="toggle-theme material-icons settings-button">brightness_2</i>)
                                        : (<i onClick={() => this.handleToggleTheme()}
                                              className="toggle-theme material-icons settings-button">wb_sunny</i>)}
                                </div>
                                <i className="material-icons">settings</i>
                            </div>
                            {data.rankedModalActive ? (<div className="ranked-modal">
                                <div className="ranked-modal-content">
                                    <div className="ranked-title">
                                        Ranked-режим
                                        <div className="ranked-modal-close"
                                             onClick={() => this.handleClickCloseRanked()}>✕
                                        </div>
                                    </div>
                                    <div className="ranked-content">
                                        <div className="ranked-status-user">
                                            Ranked-таблица:&nbsp;<span
                                            className="ranked-status">
                                        <a target="_blank"
                                           href="./alias/ranked#moderators">Открыть</a></span>
                                        </div>
                                        <div className="ranked-desc">
                                            В Ranked-таблице можно увидеть список участников и результаты игр
                                        </div>
                                        <br/>
                                        <div className="ranked-status-room">
                                            Ranked-режим:&nbsp;<span
                                            className="ranked-status">{data.ranked ? `Активен${data.rankedMode === 'nometa' ? ' (no meta)' : data.rankedMode === 'easy' ? ' (easy)' : ''}` : 'Неактивен'}</span>
                                        </div>
                                        <div className="ranked-desc">
                                            Активировать Ranked-режим могут только <a target="_blank"
                                                                                      href="./alias/ranked#moderators">Ranked-модераторы</a>
                                        </div>
                                        {data.rankedUsers?.[data.userId]?.moderator ?
                                            <span className="ranked-auth-buttons">
                                            <span className={cs("ranked-auth-button", "button", {
                                                inactive: !data.rankedUsers?.[data.userId]?.moderator
                                            })}
                                                  onClick={() => this.handleClickToggleRankedMode('normal')}>{!data.ranked
                                                ? 'Активировать normal' : 'Деактивировать'}
                                            </span>
                                                {!data.ranked ?
                                                    <span className={cs("ranked-auth-button", "button", {
                                                        inactive: !data.rankedUsers?.[data.userId]?.moderator
                                                    })}
                                                          onClick={() => this.handleClickToggleRankedMode('nometa')}>
                                                        Активировать no meta<i
                                                        className="material-icons">fiber_new</i>
                                                    </span>
                                                    : ''}
                                                {!data.ranked ?
                                                    <span className={cs("ranked-auth-button", "button", {
                                                        inactive: !data.rankedUsers?.[data.userId]?.moderator
                                                    })}
                                                          onClick={() => this.handleClickToggleRankedMode('easy')}>
                                                        Активировать easy<i
                                                        className="material-icons">pets</i>
                                                    </span>
                                                    : ''}
                                        </span> : ''}
                                    </div>
                                </div>
                            </div>) : ""}
                            <WordPackSelector data={data} app={this} available={rulesMode}/>
                        </div>
                    </div>
                );
            } else return (
                <div/>
            );
        } catch (error) {
            console.error(error);
            debugger
        }
    }
}

ReactDOM.render(
    <Game/>
    ,
    document.getElementById('root')
);
