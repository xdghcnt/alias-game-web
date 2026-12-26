const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

/* Часы и таймеры свои: раунды проматываем, а не ждём */
let now = 1e12;
let ticks = new Map(), tickId = 0;
class FakeDate extends Date {
    constructor(...args) { args.length ? super(...args) : super(now); }
    static now() { return now; }
}
const pass = (seconds) => {
    for (let i = 0; i < seconds * 10; i++) {
        now += 100;
        [...ticks.values()].forEach((tick) => tick());
    }
};

const modulePath = path.resolve(__dirname, '../module.js');
let GameState, answer, asked = [], written = [], imageOk = true;
const words = (n) => Array.from({length: n}, (_, i) => `слово${i}`);
const fakeFs = {
    readFileSync: (p) => JSON.stringify(/fallback-words\.json$/.test(p)
        ? {1: words(300), 2: words(300), 3: ['ёлка-то да'], 5: words(300)} : {}),
    readFile: (p, options, cb) => queueMicrotask(() => cb(null, '')),
    writeFile() {}, appendFile() {},
    promises: {mkdir: async () => {}, writeFile: async (file, data) => { written.push([file, String(data)]); }},
};
const sandbox = {
    Buffer, module: {exports: {}}, __dirname: path.dirname(modulePath), console, Date: FakeDate, AbortSignal,
    require: (name) => name === 'fs' ? fakeFs : require(name),
    setTimeout: () => 1, clearTimeout() {},
    setInterval: (fn) => { ticks.set(++tickId, fn); return tickId; },
    clearInterval: (id) => ticks.delete(id),
    fetch: async (url) => {
        asked.push(url);
        if (answer instanceof Error) throw answer;
        if (url.includes('/api/images/'))
            return {ok: imageOk, status: 404, arrayBuffer: async () => new TextEncoder().encode('jpg').buffer};
        return {ok: true, json: async () => answer};
    },
};
vm.runInNewContext(fs.readFileSync(modulePath, 'utf8'), sandbox, {filename: modulePath});
const registry = {
    config: {appDir: '/x', turikUrl: 'http://turik'}, games: {alias: {id: 'alias'}}, log() {},
    handleAppPage() {}, createRoomManager: (p, C) => { GameState = C; },
    authUsers: {getByDiscordId: async () => null, getUserId: (id) => id},
    RoomState: class {
        constructor(id, data, users) {
            this.send = (...args) => users.send(...args);
            this.room = {roomId: data.roomId, authUsers: {}, voiceEnabled: false};
            this.eventHandlers = {};
        }
        async loadWordPack(id) { return {id, name: 'Нг', items: ['а', 'б', 'в']}; }
        reportPackPlayers() {}
        authUserId(user) { return this.room.authUsers[user]?._id; }
    },
};
/* words-manager: слова уровней не отдаёт (enabled), паки — да */
const wordsApi = {
    enabled: false,
    packs: async () => ({packs: [{id: 'rnd', name: 'Случайный', lines: 80, plays: 5}, {id: 'мал', name: 'Мал', lines: 3, plays: 99}]}),
    packItems: async (id) => {
        if (id === 'чужой') throw Object.assign(new Error('нет'), {status: 404});
        return {id, name: `Пак ${id}`, items: [`${id}1`, `${id}2`]};
    },
};
sandbox.module.exports({app: {get() {}, use() {}}, users: registry, wordsApi, static: () => () => {}}, '/bg/alias', '', null);

const flush = async () => { for (let i = 0; i < 5; i++) await new Promise(setImmediate); };
const open = async (settings, players = [['a1', 'a2', 'a3'], ['b1', 'b2', 'b3']], roomId = 'turik-custom-abcde-1%D0%90') => {
    answer = settings instanceof Error ? settings
        : {found: true, title: 'Т', mode: 'classic', kind: 'team', size: 3, length: 6, turnTime: 60, words: 'normal', ...settings};
    ticks = new Map();
    const sent = {}, events = [];
    const state = new GameState('a1', {roomId}, {
        send: (target, event, data) => {
            events.push([target, event, data]);
            if (event === 'active-word')
                for (const id of typeof target === 'string' ? [target] : target) sent[id] = data && data.word;
        },
    }, registry);
    await flush();
    const room = state.room;
    const emit = (event, user, ...args) => state.eventHandlers[event](user, ...args);
    players.flat().forEach((id) => state.userJoin({userId: id, userName: id}));
    if (room.turikSettings === 'ready') {
        for (const team of players) {
            emit('team-join', team[0], 'new');
            const id = Object.keys(room.teams).at(-1);
            team.slice(1).forEach((user) => emit('team-join', user, id));
        }
        emit('action', 'a1');
    }
    const team = (i) => room.teams[Object.keys(room.teams)[i]];
    const begin = () => {
        const all = ['shared-timer', 'two-timers'].includes(room.turikMode) ? players.flat()
            : room.soloMode ? [room.currentPlayer, room.currentAssistant] : [...room.teams[room.currentTeam].players];
        const lead = room.currentPlayer;
        all.forEach((id) => emit('action', id));
        emit('action', lead);
        now += 1500;
        assert.equal(room.phase, 2);
    };
    return {state, room, emit, sent, team, begin, events};
};

test('Настройки применяются, без них игру не начать', async () => {
    asked = [];
    const {room} = await open({mode: 'classic', kind: 'solo', length: 2, turnTime: 30, words: 'pack', pack: {id: 'p'}}, [['a1', 'a2', 'a3']]);
    assert.equal(asked[0], `http://turik/api/room-settings?room=${encodeURIComponent('turik-custom-abcde-1А')}`);
    assert.deepEqual([room.soloMode, room.mode, room.soloModeGoal, room.roundTime, room.packName, room.level], [true, 'solo', 2, 30, 'Нг', 0]);

    const bad = await open(new Error('нет связи'));
    bad.emit('team-join', 'a1', 'new');
    bad.emit('action', 'a1');
    assert.deepEqual([bad.room.turikSettings, bad.room.turikError, bad.room.phase], ['error', 'нет связи', 0]);
    assert.equal(Object.keys(bad.room.teams).length, 0);
    answer = {found: true, mode: 'crowd', kind: 'team', length: 8, turnTime: 60, words: 'normal'};
    bad.emit('turik-retry', 'a2');
    assert.equal(bad.room.turikSettings, 'error');
    bad.emit('turik-retry', 'a1');
    await flush();
    assert.deepEqual([bad.room.turikSettings, bad.room.turikMode], ['ready', 'crowd']);
});

test('Снимок после перезапуска не перетирается настройками', async () => {
    const {state} = await open({mode: 'letters', length: 6});
    state.room.teamRound = 3;
    const snapshot = JSON.parse(JSON.stringify(state.getSnapshot()));
    answer = new Error('менеджер лежит');
    const next = new GameState('a1', {roomId: 'turik-custom-abcde-1%D0%90'}, {send() {}}, registry);
    next.setSnapshot(snapshot);
    await flush();
    assert.deepEqual([next.room.turikSettings, next.room.turikMode, next.room.teamRound], ['ready', 'letters', 3]);
});

test('Все объясняют одному: слово у остальных, «Дальше» жмёт любой из них', async () => {
    const {room, emit, sent, begin, team} = await open({mode: 'crowd', length: 6});
    begin();
    const first = sent.a2;
    assert.ok(first && sent.a3 === first);
    assert.ok(!sent.a1 && !sent.b1);
    emit('action', 'a1');
    emit('action', 'b1');
    assert.equal(room.currentWords.length, 0);
    emit('action', 'a2', 0);
    emit('action', 'a3', 0); // второй нажал на то же слово
    assert.equal(room.currentWords.length, 1);
    emit('action', 'a3', 1); // следующее — сразу, без паузы
    assert.equal(room.currentWords.length, 2);
    pass(61);
    assert.deepEqual([room.phase, team(0).wordPoints, team(0).currentPlayer, room.currentPlayer], [1, 3, 'a2', 'b1']);
});

test('+3 секунды: за угаданное, но не за пропуск; потолка нет', async () => {
    const {room, emit, begin, state} = await open({mode: 'bonus-time', kind: 'solo', length: 1, turnTime: 30}, [['a1', 'a2', 'a3', 'a4']]);
    begin();
    assert.equal(room.timer, 30000);
    emit('action', 'a1');
    assert.equal(room.timer, 33000);
    emit('skip-word', 'a1');
    emit('skip-word', 'a2');
    assert.equal(room.timer, 33000);
    assert.deepEqual([...room.currentWords.map((it) => it.points)], [1, 0]);
    for (let i = 0; i < 150; i++) emit('action', 'a1');
    assert.equal(room.phase, 2);
    pass(33 + 450 + 1);
    assert.equal(room.phase, 1);
    // 151 «Дальше», последнее слово и пропуск без очка
    assert.deepEqual([room.playerWordPoints.a1, room.playerWordPoints.a2], [152, 152]);
    assert.ok(state);
});

test('Платные буквы: открывают угадывающие, каждая стоит 0.1', async () => {
    const {room, emit, begin, team} = await open({mode: 'letters', words: 'hard'});
    begin();
    emit('open-letter', 'a1');
    emit('open-letter', 'b1');
    assert.equal(room.letters, null);
    const press = (id) => emit('open-letter', id); // подряд, без пауз
    press('a2');
    assert.deepEqual({...room.letters}, {count: 1, text: 'ё'});
    for (let i = 0; i < 4; i++) press('a3');
    assert.deepEqual({...room.letters}, {count: 5, text: 'ёлка-т'});
    for (let i = 0; i < 9; i++) press('a2');
    assert.deepEqual({...room.letters}, {count: 8, text: 'ёлка-то да'});
    emit('action', 'a1');
    assert.equal(room.letters, null);
    press('a2');
    pass(61);
    assert.equal(team(0).wordPoints, 1.1);
});

test('Общий таймер: ход переходит, очки — секунды, начинают по очереди', async () => {
    const {room, emit, begin, team, sent} = await open({mode: 'shared-timer', turnTime: 120, words: 'pack', pack: {id: 'p'}});
    begin();
    assert.ok(sent.a1 && !sent.b1);
    pass(16.5); // полторы секунды уже прошли на старте
    emit('action', 'a1');
    assert.ok(!sent.a1 && sent.b1);
    assert.equal(room.currentPlayer, 'b1');
    emit('action', 'a1');
    pass(5);
    emit('skip-word', 'b1'); // пропуск: ход остаётся у команды
    assert.equal(room.currentPlayer, 'b1');
    pass(3);
    emit('action', 'b1');
    assert.equal(room.currentPlayer, 'a1'); // весь ход от команды объясняет один
    pass(4);
    emit('action', 'a1'); // пак из трёх слов пошёл по второму кругу
    assert.equal(room.currentPlayer, 'b1');
    assert.deepEqual([...room.currentWords.map((it) => it.points)], [18, 20, 3, 4]); // пропуск — 20
    assert.deepEqual([team(0).wordPoints, team(1).wordPoints], [22, 23]);
    pass(25);
    emit('skip-word', 'b1'); // думали дольше двадцати — столько и стоит
    assert.equal(room.currentWords.at(-1).points, 25);
    pass(66);
    assert.deepEqual([room.phase, room.teamRound], [1, 1]);
    assert.equal(team(1).wordPoints, 113); // недоугаданное — тому, на ком кончилось время
    assert.equal(room.currentPlayer, 'b2'); // начинает другая команда, следующий по очереди
    assert.equal(team(0).currentPlayer, 'a2');
    // правка руками идёт своей команде
    const words = room.currentWords.map((it) => ({...it}));
    words[1].points = 0;
    emit('set-word-points', 'a1', words);
    assert.deepEqual([team(0).wordPoints, team(1).wordPoints], [22, 93]);
    begin();
    assert.deepEqual([team(0).score, team(1).score], [22, 93]);
    pass(121);
    assert.equal(room.currentPlayer, 'a3');
    begin();
    pass(121);
    // три хода — каждый объяснял по разу, очередь вернулась к началу
    assert.deepEqual([team(0).currentPlayer, team(1).currentPlayer, room.teamRound], ['a1', 'b1', 3]);
});

test('Хост меняет число ходов: после последнего можно добавить ещё один', async () => {
    const {room, emit} = await open({length: 1});
    const play = () => {
        const all = [...room.teams[room.currentTeam].players], lead = room.currentPlayer;
        all.forEach((id) => emit('action', id));
        emit('action', lead);
        assert.equal(room.phase, 2);
        emit('stop-game', 'a1');
    };
    play();
    assert.deepEqual([room.teamRound, room.turikStageRounds, room.goal], [1, 1, 999]);
    emit('set-goal', 'b1', 5); // не хост
    emit('set-goal', 'a1', null); // поле стёрли
    assert.equal(room.turikStageRounds, 1);
    emit('set-goal', 'a1', 2);
    assert.deepEqual([room.teamRound, room.turikStageRounds, room.goal], [1, 2, 999]);
    emit('action', 'a1');
    play();
    assert.equal(room.teamRound, 2);

    const solo = await open({kind: 'solo', length: 2}, [['a1', 'a2', 'a3']]);
    solo.emit('set-goal', 'a1', 3);
    assert.equal(solo.room.soloModeGoal, 3);
});

test('Свой пак: выбранный на чек-ине, а кто не выбрал — случайный', async () => {
    const {room, emit, begin, state} = await open({mode: 'own-packs', packs: {A1: 'x', B1: 'x', A2: 'y', A3: 'z', B2: 'чужой'}});
    await flush();
    assert.ok(room.ownPacks.a1.random); // «Начать» нажали, а на сайт никто не вошёл
    Object.assign(room.authUsers, Object.fromEntries(['a1', 'a2', 'a3', 'b1', 'b2'].map((id) => [id, {_id: id.toUpperCase()}])));
    state.onUserAuth('a1');
    await flush();
    assert.deepEqual(['a1', 'a2', 'a3', 'b1', 'b3'].map((id) => room.ownPacks[id].name), ['Пак x', 'Пак y', 'Пак z', 'Пак x', 'Пак rnd']);
    assert.ok(room.ownPacks.b2.random); // пак удалили — остался случайный
    emit('setup-words-preset', 'a1', 'y'); // в комнате пак не меняют
    begin();
    const first = state.state.activeWord;
    emit('action', 'a1');
    assert.deepEqual([first, state.state.activeWord].sort(), ['x1', 'x2']);
    emit('action', 'a1');
    assert.match(state.state.activeWord, /^x/); // пак кончился — по кругу
    pass(61);
    const snapshot = JSON.parse(JSON.stringify(state.getSnapshot()));
    assert.equal(snapshot.state.packDecks.x.items.length, 2);
    begin();
    assert.match(state.state.activeWord, /^x/); // b1 — тоже x
    pass(61);
    begin();
    assert.match(state.state.activeWord, /^y/); // a2
    assert.ok(!JSON.stringify(room).includes('y1')); // слова пака в комнату не уходят
});

test('Обычный режим в кастом-турике и чужие комнаты — как раньше', async () => {
    const {room, emit, begin, team, sent} = await open({});
    begin();
    assert.ok(sent.a1 && !sent.a2);
    emit('action', 'a2');
    emit('skip-word', 'a1');
    emit('open-letter', 'a2');
    emit('action', 'a1');
    pass(61);
    assert.deepEqual([room.currentWords.length, team(0).wordPoints, room.currentPlayer], [2, 2, 'b1']);
    emit('set-mode', 'a1', 'deaf');
    assert.equal(room.mode, 'team');
});

test('Два таймера: идут часы той команды, у которой слово; вышло время — проиграл партию', async () => {
    const {room, emit, begin, team, sent} = await open({mode: 'two-timers', turnTime: 60});
    begin();
    pass(18.5); // с полутора секундами старта — 20
    emit('action', 'a1');
    assert.ok(!sent.a1 && sent.b1);
    const [a, b] = Object.keys(room.teams);
    assert.deepEqual([room.clocks[a], room.timer], [40000, 60000]);
    pass(10);
    emit('skip-word', 'b1'); // пропуск: слово новое, ход тот же, минус 3 секунды
    assert.deepEqual([room.currentPlayer, room.timer], ['b1', 47000]);
    now += 600;
    emit('action', 'b1');
    assert.equal(room.currentPlayer, 'a2');
    assert.equal(room.timer, 40000);
    pass(41);
    assert.deepEqual([room.phase, room.teamRound, room.clockLoser, room.clocks[a]], [1, 1, a, 0]);
    assert.deepEqual([team(0).wordPoints, team(1).wordPoints], [0, 1]);
    assert.equal(room.currentTeam, b); // следующую партию начинают другие
    begin();
    assert.deepEqual([team(0).score, team(1).score, room.clockLoser], [0, 1, null]);
    pass(61);
    assert.deepEqual([team(0).wordPoints, team(1).wordPoints], [1, 0]);
});

test('Два таймера: пропуск на последних секундах проигрывает партию', async () => {
    const {room, emit, begin, team} = await open({mode: 'two-timers', turnTime: 60});
    begin();
    pass(56); // осталось 2.5 секунды
    emit('skip-word', 'a1');
    assert.deepEqual([room.phase, room.teamRound, team(0).wordPoints, team(1).wordPoints], [1, 1, 0, 1]);
    assert.equal(room.currentWords.length, 1);
});

test('Два таймера: остановка хостом очка не даёт', async () => {
    const {emit, begin, team} = await open({mode: 'two-timers', turnTime: 60});
    begin();
    emit('stop-game', 'a1');
    assert.deepEqual([team(0).score + (team(0).wordPoints || 0), team(1).score + (team(1).wordPoints || 0)], [0, 0]);
});

test('Фон от менеджера ложится под именем комнаты, а без него игра всё равно идёт', async () => {
    written = [];
    const {room} = await open({image: 'a.jpg'});
    assert.ok(asked.includes('http://turik/api/images/a.jpg'));
    assert.deepEqual(written, [['/x/public/user-data/rooms/turik-custom-abcde-1%D0%90.png', 'jpg']]);
    assert.ok(room.roomImage);
    imageOk = false;
    const broken = await open({image: 'a.jpg'});
    imageOk = true;
    assert.equal(broken.room.turikSettings, 'ready');
    assert.ok(!broken.room.roomImage);
});

test('Салюты: запас общий на все комнаты, счёт идёт объясняющему, запустившего не видно', async () => {
    const accounts = {a1: {_id: 'A1'}, a2: {_id: 'A2'}, a3: {_id: 'A3'}, b1: {_id: 'B1'}};
    const {room, emit, begin, state, events} = await open({});
    Object.assign(room.authUsers, accounts);
    events.length = 0;
    const launched = () => events.filter(([, event]) => event === 'salute').length;
    begin();
    emit('salute', 'b1');
    emit('salute', 'b1'); // двойной клик
    assert.equal(launched(), 1);
    pass(3);
    emit('salute', 'stranger'); // не сидит в командах
    assert.equal(launched(), 1);
    emit('salute', 'b1');
    pass(3);
    assert.deepEqual({...state.state.salutes}, {A1: 2});
    assert.deepEqual(events.filter(([, event]) => event === 'salute').map((it) => it[2]), [undefined, undefined]);
    assert.deepEqual(events.filter(([, event]) => event === 'salutes-left').map(([to, , left]) => [to, left]),
        [['b1', 2], ['b1', 1]]);
    assert.ok(!JSON.stringify(room).includes('salute'));
    assert.deepEqual({...state.getSnapshot().state.salutes}, {A1: 2});

    /* другая комната того же турика: остался один. В толпе прилетает всем, кто объясняет */
    const next = await open({mode: 'crowd'});
    Object.assign(next.room.authUsers, accounts);
    next.begin();
    next.emit('salute', 'b1');
    pass(3);
    next.emit('salute', 'b1');
    assert.equal(next.events.filter(([, event]) => event === 'salute').length, 1);
    assert.deepEqual({...next.state.state.salutes}, {A2: 1, A3: 1});
});

test('Салюты: с каждым раундом возвращается один, больше трёх не копится', async () => {
    const at = async (round) => {
        const game = await open({}, undefined, `turik-custom-vozvrat-${round}%D0%90`);
        Object.assign(game.room.authUsers, {b1: {_id: 'B1'}});
        const left = () => {
            game.state.onUserAuth('b1');
            return game.events.filter(([to, event]) => to === 'b1' && event === 'salutes-left').at(-1)[2];
        };
        const launch = (times) => {
            for (let i = 0; i < times; i++) {
                game.emit('salute', 'b1');
                now += 4000;
            }
            return left();
        };
        return {left, launch};
    };
    const first = await at(1);
    assert.equal(first.left(), 3);
    assert.equal(first.launch(4), 0);
    const second = await at(2);
    assert.equal(second.left(), 1);
    assert.equal(second.launch(1), 0);
    /* вернулся в старую комнату — оттуда лишнего не получить */
    assert.equal(first.launch(1), 0);
    assert.equal(second.left(), 0);
    assert.equal((await at(4)).left(), 2);
    const tenth = await at(10);
    assert.equal(tenth.left(), 3);
    assert.equal(tenth.launch(1), 2);
});

test('Салюты: между ходами можно, но в счёт не идут; чужим нельзя', async () => {
    const {room, emit, begin, state, events} = await open({participants: ['A1', 'C2']});
    Object.assign(room.authUsers, {a1: {_id: 'A1'}, a2: {_id: 'C2'}, b1: {_id: 'чужой'}});
    events.length = 0;
    const launched = () => events.filter(([, event]) => event === 'salute').length;
    emit('salute', 'b1'); // сел в команду, но не участник
    emit('salute', 'b2'); // без аккаунта
    assert.equal(launched(), 0);
    emit('salute', 'a2');
    assert.equal(launched(), 1);
    assert.deepEqual({...state.state.salutes}, {});
    state.onUserAuth('b1');
    assert.deepEqual(events.filter(([to, event]) => to === 'b1' && event === 'salutes-left').at(-1)[2], null);
    begin();
    pass(3);
    emit('salute', 'a2');
    assert.deepEqual({...state.state.salutes}, {A1: 1});
});
