/* Салют кастом-турика: четыре залпа поверх игры, каждый со своей ракетой, вспышкой
   и хлопком. Кто запустил — не знает даже эта страница. Клики проходят насквозь.
   Вспышки идут не чаще раза в 0.65 секунды, и сервер не пускает новый салют, пока
   они не кончились: мигание чаще трёх раз в секунду опасно при фоточувствительной
   эпилепсии. Ускорять нельзя */
(() => {
    const RISE = 550, GAP = 650, LAST = 3000;
    const DURATION = RISE + GAP * 3 + LAST;
    /* искры и цвет, в который залп красит экран */
    const palettes = [
        {glow: "255, 214, 120", sparks: ["#ffd76a", "#fff3c4", "#ff9f43"]},
        {glow: "255, 130, 150", sparks: ["#ff6b81", "#ffd1d8", "#ff3f5e"]},
        {glow: "130, 215, 255", sparks: ["#7bdcff", "#e3f8ff", "#3fa9ff"]},
        {glow: "150, 255, 170", sparks: ["#9dffa8", "#e8ffe9", "#3fdc6a"]},
        {glow: "215, 160, 255", sparks: ["#d59bff", "#f4e4ff", "#a24dff"]},
    ];
    const gold = {glow: "255, 205, 110", sparks: ["#ffcf6b", "#ffe9b8", "#ffb03a"]};
    const between = (from, to) => from + Math.random() * (to - from);
    const shuffle = (list) => list.map((it) => [Math.random(), it]).sort((a, b) => a[0] - b[0]).map((it) => it[1]);

    const VOLUME = 0.55;
    let audio, output, echo, noise;

    /** Общая часть: эхо от «домов вокруг», чтобы хлопок раскатывался, и ограничитель,
     *  чтобы залпы внахлёст не хрипели */
    function prepare() {
        audio = new (window.AudioContext || window.webkitAudioContext)();
        const rate = audio.sampleRate;
        output = audio.createDynamicsCompressor();
        output.threshold.value = -14;
        output.ratio.value = 6;
        output.attack.value = 0.002;
        output.release.value = 0.2;
        /* пики мягко скругляем, а не режем */
        const soft = audio.createWaveShaper(), volume = audio.createGain();
        soft.curve = Float32Array.from({length: 1025}, (_, i) => Math.tanh((i / 512 - 1) * 1.6));
        volume.gain.value = VOLUME;
        output.connect(soft).connect(volume).connect(audio.destination);

        noise = audio.createBuffer(1, rate * 2, rate);
        const white = noise.getChannelData(0);
        for (let i = 0; i < white.length; i++) white[i] = Math.random() * 2 - 1;

        const impulse = audio.createBuffer(2, rate * 2.6, rate);
        for (const channel of [0, 1]) {
            const data = impulse.getChannelData(channel);
            let dull = 0;
            for (let i = 0; i < data.length; i++) {
                const t = i / rate;
                /* чем позже отзвук, тем он глуше */
                dull += (Math.random() * 2 - 1 - dull) * Math.max(0.04, 0.35 * Math.exp(-t * 2.2));
                data[i] = t < 0.03 ? 0 : dull * Math.exp(-t * 2.4);
            }
            /* пара отчётливых отражений — то самое «ба-бах» */
            for (const [delay, power] of [[0.11, 0.5], [0.23, 0.35], [0.41, 0.2]])
                for (let k = 0; k < rate * 0.004; k++)
                    data[Math.floor((delay + channel * 0.013) * rate) + k] += power * (Math.random() * 2 - 1);
        }
        echo = audio.createConvolver();
        echo.buffer = impulse;
        const wet = audio.createGain();
        wet.gain.value = 0.4;
        echo.connect(wet).connect(output);
    }

    /** Громкость: мгновенный подъём и спад до тишины за length секунд */
    function envelope(at, peak, length, attack = 0.002) {
        const gain = audio.createGain();
        gain.gain.setValueAtTime(0.0001, at);
        gain.gain.exponentialRampToValueAtTime(peak, at + attack);
        gain.gain.exponentialRampToValueAtTime(0.0001, at + attack + length);
        return gain;
    }

    function hiss(at, length, type, from, to, peak, attack) {
        const source = audio.createBufferSource(), filter = audio.createBiquadFilter();
        source.buffer = noise;
        source.loop = true;
        filter.type = type;
        filter.frequency.setValueAtTime(from, at);
        filter.frequency.exponentialRampToValueAtTime(to, at + length);
        const gain = envelope(at, peak, length, attack);
        source.connect(filter).connect(gain);
        source.start(at, Math.random());
        source.stop(at + length + 0.1);
        return gain;
    }

    /** Хлопки звёзд одного залпа, время — от его взрыва */
    function popsOf({x, sparks}) {
        const stars = sparks.filter((spark) => spark.pop), rate = audio.sampleRate;
        const buffer = audio.createBuffer(2, rate * (Math.max(...stars.map((star) => star.pop)) / 1000 + 0.4), rate);
        const left = buffer.getChannelData(0), right = buffer.getChannelData(1);
        /* сухой хлопок: шум, который гаснет за length секунд, и тон под ним, чтобы был «бах», а не щелчок */
        const pop = (at, side, loud, length, tone) => {
            const from = Math.floor(at * rate), fade = length * rate;
            for (let k = 0; k < fade * 6; k++) {
                const body = tone ? Math.sin(k / rate * Math.PI * 2 * tone * Math.exp(-k / fade / 4)) : 0;
                const value = ((Math.random() * 2 - 1) + body) * loud * Math.exp(-k / fade);
                left[from + k] += value * (1 - side * 0.8);
                right[from + k] += value * (0.2 + side * 0.8);
            }
        };
        for (const star of stars) {
            const at = star.pop / 1000, side = Math.min(1, Math.max(0, (x + star.vx / star.drag) / window.innerWidth));
            const loud = between(0.3, 0.8);
            pop(at, side, loud, between(0.006, 0.014), between(280, 620));
            /* и её осколки: мелкий хруст сразу следом */
            for (let i = 0; i < 4; i++)
                pop(at + between(0.02, 0.16), side, loud * between(0.1, 0.4), between(0.0008, 0.003));
        }
        return buffer;
    }

    /** Залп на слух: ракета с шипением уходит вверх, потом щелчок разрыва, низкий удар,
     *  раскат с эхом, а следом — хлопки звёзд, каждая рвётся сама. Время хлопков берём
     *  у самих звёзд, поэтому звук совпадает с картинкой */
    function shot(start, {x, flash}, buffer) {
        const boom = start + RISE / 1000, pitch = between(0.85, 1.15), power = 0.45 + flash * 0.65;
        const pan = audio.createStereoPanner ? audio.createStereoPanner() : audio.createGain();
        if (pan.pan) pan.pan.value = (x / window.innerWidth - 0.5) * 1.2;
        pan.connect(output);
        pan.connect(echo);

        /* выстрел из мортиры и шипение */
        hiss(start, 0.12, "lowpass", 400, 120, 0.35 * power).connect(pan);
        const rocket = hiss(start + 0.03, RISE / 1000 - 0.03, "bandpass", 700 * pitch, 2600 * pitch, 0.3 * power, 0.2);
        rocket.connect(pan);

        /* щелчок разрыва */
        hiss(boom, 0.06, "highpass", 1800, 900, 1.1 * power, 0.001).connect(pan);
        /* тело взрыва */
        hiss(boom, 0.5, "lowpass", 3400 * pitch, 260, 1.7 * power, 0.002).connect(pan);
        /* раскат */
        hiss(boom + 0.03, 1.1, "lowpass", 600 * pitch, 110, 0.9 * power, 0.03).connect(pan);
        /* удар, который чувствуется животом */
        const thump = audio.createOscillator(), thumpGain = envelope(boom, 0.75 * power, 0.45);
        thump.frequency.setValueAtTime(170 * pitch, boom);
        thump.frequency.exponentialRampToValueAtTime(48, boom + 0.25);
        thump.connect(thumpGain).connect(pan);
        thump.start(boom);
        thump.stop(boom + 0.7);

        const pops = audio.createBufferSource(), low = audio.createBiquadFilter();
        const gain = audio.createGain(), far = audio.createGain();
        pops.buffer = buffer;
        low.type = "highpass";
        low.frequency.value = 220;
        gain.gain.value = 0.9 * power;
        /* эха чуть-чуть: в полном хлопки сливаются в кашу */
        far.gain.value = 0.3;
        pops.connect(low).connect(gain).connect(output);
        gain.connect(far).connect(echo);
        pops.start(boom);
    }

    function sound(bursts) {
        try {
            if (!audio) prepare();
            if (audio.state === "suspended") audio.resume();
            /* считаются десятки миллисекунд, поэтому до отсчёта: иначе звук обгонит картинку */
            const buffers = bursts.map(popsOf), start = audio.currentTime + 0.02;
            bursts.forEach((burst, i) => shot(start + (burst.at - RISE) / 1000, burst, buffers[i]));
        } catch (e) {
            /* браузер не дал звук — салют и без него салют */
        }
    }

    /* Залпы. Искры летят оболочкой шара, а не как попало: у настоящего салюта заряды
       вылетают с одной скоростью, и край шара выходит чётким.
       flat — кольцо, повёрнутое к нам под углом; tail — длина хвоста в мс */
    const shapes = {
        /* пион: шар и второй, другого цвета, внутри */
        peony: (i, count) => i < count * 0.7
            ? {speed: between(0.9, 1), life: between(1300, 1900), drag: 3, fall: 0.09, tail: 260}
            : {speed: between(0.42, 0.5), life: between(1000, 1500), drag: 3, fall: 0.09, tail: 200, other: true},
        /* хризантема: лучи тянутся от самого центра */
        chrysanthemum: () => ({speed: between(0.86, 1), life: between(1500, 2300), drag: 3.2, fall: 0.11, tail: 520}),
        /* шар, опоясанный кольцом */
        saturn: (i, count) => i < count * 0.65
            ? {speed: between(0.6, 0.68), life: between(1200, 1800), drag: 3, fall: 0.09, tail: 260}
            : {speed: between(1.12, 1.16), life: between(1200, 1700), drag: 3, fall: 0.07, tail: 200, other: true, flat: true},
        /* ива: золото, которое долго стекает вниз */
        willow: () => ({speed: 0.95 * Math.sqrt(Math.random()), life: between(2000, 2900), drag: 2.9, fall: 0.17, tail: 560}),
    };

    /* Хвост отрезками: докуда тянется, толщина, яркость. Меньше шести — на дуге видны изломы */
    const tailParts = [[0.1, 1, 0.95], [0.22, 0.88, 0.75], [0.36, 0.75, 0.55], [0.54, 0.62, 0.38], [0.76, 0.5, 0.24], [1, 0.4, 0.12]];

    /* Светящаяся точка: рисуем один раз на цвет, дальше только ставим */
    const glows = {};
    const glowOf = (color) => {
        if (glows[color]) return glows[color];
        const sprite = document.createElement("canvas"), ctx = sprite.getContext("2d");
        sprite.width = sprite.height = 32;
        const light = ctx.createRadialGradient(16, 16, 0, 16, 16, 16);
        light.addColorStop(0, "#ffffff");
        light.addColorStop(0.18, color);
        light.addColorStop(0.45, `${color}44`);
        light.addColorStop(1, `${color}00`);
        ctx.fillStyle = light;
        ctx.fillRect(0, 0, 32, 32);
        return glows[color] = sprite;
    };

    window.launchSalute = () => {
        const calm = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
        const canvas = document.createElement("canvas"), ctx = canvas.getContext("2d");
        /* резче не нужно: искры яркие и размытые, а кадры на больших экранах дороже */
        const width = window.innerWidth, height = window.innerHeight, scale = Math.min(window.devicePixelRatio || 1, 1.5);
        canvas.width = width * scale;
        canvas.height = height * scale;
        canvas.className = "salute-canvas";
        ctx.scale(scale, scale);
        document.body.append(canvas);

        const size = Math.min(width, height), side = Math.random() < 0.5 ? 0 : 1;
        const colors = shuffle(palettes), kinds = shuffle(["peony", "chrysanthemum", "saturn"]);
        const bursts = [
            {x: between(0.42, 0.58), y: between(0.36, 0.5), power: 1.45, count: 300, flash: 0.85, kind: kinds[0]},
            {x: side ? between(0.15, 0.32) : between(0.68, 0.85), y: between(0.22, 0.45), power: 1.1, count: 220, flash: 0.5, kind: kinds[1]},
            {x: side ? between(0.68, 0.85) : between(0.15, 0.32), y: between(0.25, 0.5), power: 1.1, count: 220, flash: 0.5, kind: kinds[2]},
            {x: between(0.35, 0.65), y: between(0.24, 0.36), power: 1.5, count: 280, flash: 0.65, kind: "willow"},
        ].map((it, i) => ({
            ...it, x: it.x * width, y: it.y * height, at: RISE + GAP * i, from: it.x * width + between(-0.08, 0.08) * width,
            palette: it.kind === "willow" ? gold : colors[i], accent: colors[(i + 1) % colors.length],
        }));
        for (const burst of bursts) {
            const tilt = between(0.2, 0.45), turn = between(-0.6, 0.6);
            burst.sparks = Array.from({length: burst.count}, (_, i) => {
                const shape = shapes[burst.kind](i, burst.count), angle = Math.random() * Math.PI * 2;
                const {sparks} = shape.other ? burst.accent : burst.palette, speed = size * burst.power * shape.speed;
                /* точка на шаре, видимая спереди; кольцо — наклонный круг */
                const depth = shape.flat ? 0 : between(-1, 1), radius = Math.sqrt(1 - depth * depth);
                let x = Math.cos(angle) * radius, y = Math.sin(angle) * radius * (shape.flat ? tilt : 1);
                if (shape.flat) [x, y] = [x * Math.cos(turn) - y * Math.sin(turn), x * Math.sin(turn) + y * Math.cos(turn)];
                /* каждая пятая — разрывная звезда: разлетелась со всеми, а потом рвётся сама */
                const willow = burst.kind === "willow";
                const pop = i % 5 ? 0 : willow ? between(600, 2100) : between(450, 1150);
                return {
                    ...shape, pop, life: pop ? pop / 0.55 : shape.life,
                    bits: pop && Array.from({length: 9}, () => [Math.random() * Math.PI * 2, between(0.4, 1)]),
                    color: sparks[i % sparks.length], vx: x * speed, vy: y * speed,
                    size: between(1.2, 2.6) * (size / 800 + 0.5),
                };
            });
        }
        sound(bursts);

        /* торможение о воздух: путь растёт всё медленнее, а вниз тянет всё сильнее */
        const place = (burst, spark, age) => {
            const t = Math.max(age, 0) / 1000, way = (1 - Math.exp(-spark.drag * t)) / spark.drag;
            return [burst.x + spark.vx * way, burst.y + spark.vy * way + size * spark.fall * t * t];
        };
        const drawRocket = (burst, time) => {
            const part = (time - burst.at + RISE) / RISE, way = 1 - (1 - part) ** 2;
            const x = burst.from + (burst.x - burst.from) * way, y = height + (burst.y - height) * way;
            const tail = size * 0.2 * (1 - part * 0.6);
            const fire = ctx.createLinearGradient(0, y, 0, y + tail);
            fire.addColorStop(0, "#fff6d8");
            fire.addColorStop(1, "rgba(255, 170, 60, 0)");
            ctx.globalAlpha = 1;
            ctx.fillStyle = fire;
            ctx.fillRect(x - 2, y, 4, tail);
            ctx.fillStyle = "#ffd27a";
            for (let i = 0; i < 6; i++)
                ctx.fillRect(x + between(-7, 7), y + between(0.2, 1.3) * tail, 2, 2);
        };
        /* Звезда рвётся: искорка света и осколки во все стороны */
        const POP = 380;
        const drawPop = (burst, spark, age) => {
            const part = age / POP, [x, y] = place(burst, spark, spark.pop);
            const reach = size * 0.07 * (1 - (1 - part) ** 3), drop = size * 0.02 * part * part;
            if (age < 130) {
                const light = size * 0.06 * (1 - age / 130 * 0.5);
                ctx.globalAlpha = 1 - age / 130;
                ctx.drawImage(glowOf(spark.color), x - light, y - light, light * 2, light * 2);
            }
            ctx.globalAlpha = 1 - part;
            ctx.strokeStyle = part < 0.35 ? "#fffbe8" : spark.color;
            ctx.lineWidth = spark.size * 0.8;
            ctx.beginPath();
            for (const [angle, speed] of spark.bits) {
                const dx = Math.cos(angle) * reach * speed, dy = Math.sin(angle) * reach * speed;
                ctx.moveTo(x + dx * (0.45 + part * 0.35), y + dy * (0.45 + part * 0.35) + drop);
                ctx.lineTo(x + dx, y + dy + drop);
            }
            ctx.stroke();
        };
        /* Вспышка: белее всего у самого залпа, к краям — его цвета и прозрачнее */
        const drawFlash = (burst, age) => {
            const power = burst.flash * (age < 90 ? 1 : Math.exp(-(age - 90) / 260));
            if (power < 0.01) return 0;
            const {glow} = burst.palette;
            const light = ctx.createRadialGradient(burst.x, burst.y, 0, burst.x, burst.y, Math.hypot(width, height) * 0.75);
            light.addColorStop(0, "rgba(255, 255, 250, 1)");
            light.addColorStop(0.3, `rgba(255, 253, 244, ${0.75 + burst.flash * 0.25})`);
            light.addColorStop(1, `rgba(${glow}, 0.6)`);
            ctx.globalAlpha = power;
            ctx.fillStyle = light;
            ctx.fillRect(0, 0, width, height);
            return power;
        };

        const start = performance.now();
        const frame = (now) => {
            const time = now - start;
            if (time > DURATION) return canvas.remove();
            ctx.globalCompositeOperation = "source-over";
            ctx.clearRect(0, 0, width, height);
            let white = 0;
            for (const burst of bursts)
                if (!calm && time >= burst.at) white = Math.max(white, drawFlash(burst, time - burst.at));
            /* на белом сложение цветов дало бы белые искры */
            ctx.globalCompositeOperation = white > 0.25 ? "source-over" : "lighter";
            ctx.lineCap = "butt";
            for (const burst of bursts) {
                const age = time - burst.at;
                if (age < 0) {
                    if (age > -RISE) drawRocket(burst, time);
                    continue;
                }
                /* сам взрыв: раскалённый шар света, который гаснет, пока искры разлетаются */
                if (age < 450) {
                    const heat = 1 - age / 450, core = size * (0.16 + 0.3 * (1 - heat ** 2));
                    ctx.globalAlpha = heat ** 1.5;
                    ctx.drawImage(glowOf(burst.palette.sparks[0]), burst.x - core, burst.y - core, core * 2, core * 2);
                }
                for (const spark of burst.sparks) {
                    if (spark.pop && age >= spark.pop) {
                        if (age < spark.pop + POP) drawPop(burst, spark, age - spark.pop);
                        continue;
                    }
                    if (age > spark.life) continue;
                    const rest = 1 - age / spark.life;
                    /* догорая, искры мерцают */
                    const bright = Math.min(1, rest * 1.8) * (rest < 0.4 ? between(0.35, 1) : 1);
                    /* только вылетели — белые от жара, потом остывают в свой цвет */
                    ctx.strokeStyle = age < 160 ? "#fffbe8" : spark.color;
                    const [x, y] = place(burst, spark, age);
                    let toX = x, toY = y;
                    /* хвост сужается и бледнеет к концу */
                    for (const [part, width, alpha] of tailParts) {
                        const [fromX, fromY] = place(burst, spark, age - spark.tail * part);
                        ctx.globalAlpha = bright * alpha;
                        ctx.lineWidth = spark.size * width;
                        ctx.beginPath();
                        ctx.moveTo(fromX, fromY);
                        ctx.lineTo(toX, toY + 0.1);
                        ctx.stroke();
                        toX = fromX;
                        toY = fromY;
                    }
                    const head = spark.size * (2.6 + 2 * rest);
                    ctx.globalAlpha = bright;
                    ctx.drawImage(glowOf(spark.color), x - head, y - head, head * 2, head * 2);
                }
            }
            ctx.globalAlpha = 1;
            requestAnimationFrame(frame);
        };
        requestAnimationFrame(frame);
        /* во вкладке на фоне кадры не идут — убираем холст и без них */
        setTimeout(() => canvas.remove(), DURATION + 1000);
    };
})();
