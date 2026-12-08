// Clip bench — the recorder of the contest keyer's clip library (both builds).
//
// One place where a clip is recorded, looked at, trimmed and saved: the
// selected word, the waveform of the take with a start and an end handle,
// REC / PLAY / SAVE.  contest-panel.mjs builds one in the CLIPS tab of the
// SETUP window and hands it the selected key; the bench hands back the
// finished clip (onSave).
//
// The first version recorded straight from the tiles: every ● asked for the
// microphone again, built an AudioContext with a ScriptProcessor on the
// speakers and closed both three seconds later, every ▶ built and closed one
// more, and the receiver kept playing into the microphone.  Each open and
// close of the sound device was a bump, the cut was automatic only and
// wrong whenever the room was not silent (2026-12-06).  So here:
//
//   - ONE audio session for the whole sitting.  The AudioContext is made on
//     the first REC or PLAY and the microphone opened on the first REC (the
//     page's own stream when its mic is already on, else acquireMic(), the
//     input the TX uses); both stay until close().  Nothing opens or closes
//     between two letters.
//   - RX playback is held silent for that time (host.setRxHold, a ramp both
//     ways); the RX MUTED tag says so and gives it back.
//   - A take starts at once -- the mic is live, and the last 120 ms before
//     the press are kept, so a first syllable is never lost -- and ends on a
//     second press, 0.7 s of silence after speech, or at 6 s.
//   - The cut is proposed (autoTrim) and the operator's to move: two
//     handles, by pointer or by key, and what PLAY plays is what SAVE stores.
//
// No timing or audio lives in the panel; no confirm() / prompt() here (a
// modal stalls the page's audio).

import { CLIP_RATE, autoTrim, cutClip, resample, decodeWav } from '/contest-clips.mjs';

const MAX_TAKE_MS = 6000;       // a take ends here whatever happens
const SILENCE_END_MS = 700;     // ... or after this much silence once speech was heard
const NO_SPEECH_MS = 4000;      // ... or when nothing was said at all
const PRE_ROLL_MS = 120;        // audio from before the press that a take keeps
const MIN_SEL_MS = 30;          // the handles never come closer than this
const SPEECH_DB = 15;           // speech = this far above the idle level of the microphone
const EDGE_MS = 450;            // what releasing a handle plays: the edge it moved

// Capture: 1024-sample blocks of the first channel.  Stringified into a Blob
// URL (the recorder.js pattern), so it stands alone.
function captureWorklet() {
    class WfClipCapture extends AudioWorkletProcessor {
        constructor() { super(); this.buf = new Float32Array(1024); this.n = 0; }
        process(inputs) {
            const ch = inputs[0] && inputs[0][0];
            if (!ch) return true;
            for (let i = 0; i < ch.length; i++) {
                this.buf[this.n++] = ch[i];
                if (this.n === this.buf.length) { this.port.postMessage(this.buf.slice(0)); this.n = 0; }
            }
            return true;
        }
    }
    registerProcessor('wf-clip-capture', WfClipCapture);
}

const MARKUP = `
    <div class="clip-bench-head">
        <span class="clip-bench-key"></span>
        <span class="clip-bench-word">Pick a word below</span>
        <span class="clip-bench-info"></span>
        <button type="button" class="wf-btn clip-bench-rx hidden" title="The receiver is silent while clips are recorded and played. Press to hear it again.">RX MUTED</button>
    </div>
    <div class="clip-bench-wave">
        <canvas></canvas>
        <div class="clip-bench-handle start" role="slider" tabindex="0" aria-label="Start of the clip" title="Start (S, then the arrow keys)"></div>
        <div class="clip-bench-handle end" role="slider" tabindex="0" aria-label="End of the clip" title="End (E, then the arrow keys)"></div>
        <div class="clip-bench-empty"></div>
    </div>
    <div class="clip-bench-meter" title="Microphone level"><i></i></div>
    <div class="clip-bench-btns">
        <button type="button" class="wf-btn" data-act="rec" title="Record (R). Again to stop; it also stops by itself after the word.">● REC</button>
        <button type="button" class="wf-btn" data-act="play" title="Play what SAVE would store (Space)">▶ PLAY</button>
        <button type="button" class="wf-btn active" data-act="save" title="Store the part between the handles (Enter)">SAVE</button>
        <button type="button" class="wf-btn" data-act="auto" title="Put the handles back where the word was found">AUTO TRIM</button>
        <button type="button" class="wf-btn" data-act="import" title="Load an audio file (WAV, MP3...) in place of a take">IMPORT</button>
        <label class="clip-bench-next" title="After SAVE, go to the next word: record, listen, Enter, next"><input type="checkbox"> SAVE goes to the next word</label>
        <input type="file" accept="audio/*,.wav,.mp3,.ogg,.m4a,.flac" class="hidden">
    </div>
    <div class="clip-bench-hint">Drag the two handles, or S / E and ← → (Shift: bigger steps). Space plays, Enter saves, R records.</div>
    <div class="clip-bench-status" role="status"></div>`;

// opts: { root, host: { micStream(), acquireMic(), setRxHold(on) },
//         onSave(key, pcm) → Promise, onNext(key), onChange() }
export function createClipBench(opts) {
    const root = opts.root, host = opts.host || {};
    root.classList.add('clip-bench');
    root.tabIndex = 0;
    root.innerHTML = MARKUP;
    const q = (sel) => root.querySelector(sel);
    const el = {
        key: q('.clip-bench-key'), word: q('.clip-bench-word'), info: q('.clip-bench-info'), rx: q('.clip-bench-rx'),
        wave: q('.clip-bench-wave'), canvas: q('canvas'), hs: q('.clip-bench-handle.start'), he: q('.clip-bench-handle.end'),
        empty: q('.clip-bench-empty'), meter: q('.clip-bench-meter i'), status: q('.clip-bench-status'),
        rec: q('[data-act="rec"]'), play: q('[data-act="play"]'), save: q('[data-act="save"]'), auto: q('[data-act="auto"]'),
        imp: q('[data-act="import"]'), next: q('.clip-bench-next input'), file: q('input[type=file]')
    };
    const S = {
        key: null, word: '', info: '',
        take: null, start: 0, end: 0, auto: null, dirty: false, active: 'start',
        ctx: null, stream: null, owned: false, src: null, node: null, sink: null, micOpens: 0, opening: null,
        rxWanted: true, recording: false, chunks: [], recLen: 0, pre: [], preLen: 0,
        idleDb: -55, heardMs: 0, quietMs: 0, levelDb: -100, meterRaf: 0,
        playing: null, saving: false
    };
    const ms = (n) => Math.round(n * CLIP_RATE / 1000);
    const toMs = (n) => Math.round(n * 1000 / CLIP_RATE);
    const status = (text, kind) => { el.status.textContent = text || ''; el.status.className = 'clip-bench-status' + (kind ? ' ' + kind : ''); };
    const changed = () => { try { opts.onChange && opts.onChange(); } catch (e) { /* the panel's problem */ } };

    // ---- the audio session ----------------------------------------------------
    function holdRx() {
        const on = !!S.ctx && S.rxWanted;
        try { host.setRxHold && host.setRxHold(on); } catch (e) { /* a page without the hook */ }
        el.rx.classList.toggle('hidden', !S.ctx);
        el.rx.textContent = on ? 'RX MUTED' : 'RX ON';
        el.rx.classList.toggle('active', on);
    }
    async function ensureCtx() {
        if (!S.ctx) {
            S.ctx = new (window.AudioContext || window.webkitAudioContext)({ latencyHint: 'interactive' });
            holdRx();
        }
        if (S.ctx.state === 'suspended') { try { await S.ctx.resume(); } catch (e) { /* plays on the next gesture */ } }
        return S.ctx;
    }
    function ensureMic() {
        if (S.src && S.stream && S.stream.active) return Promise.resolve();
        if (S.opening) return S.opening;
        S.opening = (async () => {
            const ctx = await ensureCtx();
            dropMic();
            if (!window.isSecureContext || !navigator.mediaDevices || !navigator.mediaDevices.getUserMedia)
                throw new Error('the browser gives no microphone on this address (it needs https, or localhost)');
            // the page's own stream when its mic is on: no second open of the device
            let stream = null;
            try { stream = host.micStream && host.micStream(); } catch (e) { stream = null; }
            if (stream && stream.active && stream.getAudioTracks().some(t => t.readyState === 'live')) S.owned = false;
            else {
                status('asking for the microphone…');
                stream = host.acquireMic ? await host.acquireMic()
                    : await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false } });
                S.owned = true; S.micOpens++;
            }
            S.stream = stream;
            S.src = ctx.createMediaStreamSource(stream);
            S.sink = ctx.createGain(); S.sink.gain.value = 0;        // the graph has to end at the output to run; nothing is heard
            try {
                const url = URL.createObjectURL(new Blob(['(' + captureWorklet.toString() + ')();'], { type: 'application/javascript' }));
                await ctx.audioWorklet.addModule(url);
                URL.revokeObjectURL(url);
                S.node = new AudioWorkletNode(ctx, 'wf-clip-capture', { numberOfInputs: 1, numberOfOutputs: 1, channelCount: 1 });
                S.node.port.onmessage = (e) => onChunk(e.data);
            } catch (e) {                                            // no AudioWorklet (an insecure origin never gets this far, an old browser may)
                S.node = ctx.createScriptProcessor(1024, 1, 1);
                S.node.onaudioprocess = (ev) => onChunk(new Float32Array(ev.inputBuffer.getChannelData(0)));
            }
            S.src.connect(S.node); S.node.connect(S.sink); S.sink.connect(ctx.destination);
            S.pre = []; S.preLen = 0; S.idleDb = -55;
        })().finally(() => { S.opening = null; });
        return S.opening;
    }
    function dropMic() {
        try { if (S.node) { if (S.node.port) S.node.port.onmessage = null; S.node.onaudioprocess = null; S.node.disconnect(); } } catch (e) { /* */ }
        try { if (S.src) S.src.disconnect(); if (S.sink) S.sink.disconnect(); } catch (e) { /* */ }
        if (S.stream && S.owned) S.stream.getTracks().forEach(t => t.stop());
        S.stream = null; S.src = null; S.node = null; S.sink = null; S.owned = false;
    }

    // ---- capture ----------------------------------------------------------------
    function onChunk(buf) {
        const rate = S.ctx ? S.ctx.sampleRate : 48000;
        let acc = 0;
        for (let i = 0; i < buf.length; i++) acc += buf[i] * buf[i];
        const db = 10 * Math.log10(acc / buf.length + 1e-10);
        const dur = buf.length * 1000 / rate;
        S.levelDb = db;
        if (!S.meterRaf) S.meterRaf = requestAnimationFrame(drawMeter);
        if (!S.recording) {
            // what the microphone gives with nobody talking: down fast, up slowly
            S.idleDb += (db < S.idleDb ? 0.3 : 0.02) * (db - S.idleDb);
            S.pre.push(buf); S.preLen += buf.length;
            while (S.pre.length > 1 && (S.preLen - S.pre[0].length) * 1000 / rate >= PRE_ROLL_MS) S.preLen -= S.pre.shift().length;
            return;
        }
        if (db < S.idleDb) S.idleDb = db;                             // a quieter room than we thought, never a louder one mid-take
        S.chunks.push(buf); S.recLen += buf.length;
        if (db > S.idleDb + SPEECH_DB) { S.heardMs += dur; S.quietMs = 0; }
        else if (S.heardMs >= 80) S.quietMs += dur;
        const took = S.recLen * 1000 / rate;
        if (S.quietMs >= SILENCE_END_MS || took >= MAX_TAKE_MS || (S.heardMs < 80 && took >= NO_SPEECH_MS)) stop();
    }
    function drawMeter() {
        S.meterRaf = 0;
        const pct = Math.max(0, Math.min(100, (S.levelDb + 60) / 60 * 100));
        el.meter.style.width = pct.toFixed(0) + '%';
        el.meter.classList.toggle('hot', S.levelDb > -3);
    }

    async function record() {
        if (S.recording) { stop(); return; }
        if (!S.key) { status('pick a word first', 'warn'); return; }
        stopPlay();
        try { await ensureMic(); }
        catch (e) { status('microphone: ' + (e && (e.message || e.name) || e), 'warn'); render(); return; }
        S.chunks = S.pre.slice(); S.recLen = S.preLen;
        S.heardMs = 0; S.quietMs = 0;
        S.recording = true;
        status('recording "' + S.word + '" — say it; it stops by itself, or press REC again');
        render();
    }
    function stop() {
        if (!S.recording) return;
        S.recording = false;
        const rate = S.ctx.sampleRate;
        const raw = new Float32Array(S.recLen);
        let pos = 0; for (const c of S.chunks) { raw.set(c, pos); pos += c.length; }
        S.chunks = []; S.recLen = 0; S.pre = []; S.preLen = 0;
        const pcm = resample(raw, rate, CLIP_RATE);
        setTake(pcm, { fresh: true });
        if (S.auto && S.auto.found) { status('"' + S.word + '": ' + toMs(S.end - S.start) + ' ms between the handles. Enter saves, R records again.'); play(); }
        else status('nothing heard for "' + S.word + '" — check the level bar and record again', 'warn');
    }

    // ---- the take and its cut ----------------------------------------------------
    // fresh: a new take or file (propose a cut, unsaved); otherwise a stored clip, whole.
    function setTake(pcm, o) {
        o = o || {};
        S.take = pcm && pcm.length ? pcm : null;
        S.auto = null;
        if (S.take && o.fresh) {
            S.auto = autoTrim(S.take, CLIP_RATE);
            S.start = S.auto.start; S.end = S.auto.end;
        } else { S.start = 0; S.end = S.take ? S.take.length : 0; }
        S.dirty = !!(S.take && o.fresh);
        render();
    }
    function moveHandle(which, sample, quiet) {
        if (!S.take) return;
        const min = ms(MIN_SEL_MS);
        if (which === 'start') S.start = Math.max(0, Math.min(S.end - min, Math.round(sample)));
        else S.end = Math.min(S.take.length, Math.max(S.start + min, Math.round(sample)));
        S.active = which; S.dirty = true;
        render();
        if (!quiet) status(toMs(S.end - S.start) + ' ms between the handles');
    }
    function selection() { return S.take ? cutClip(S.take, S.start, S.end, CLIP_RATE) : null; }

    // ---- playback (the same context: no device opens for a ▶) ----------------------
    function stopPlay() {
        if (!S.playing) return;
        try { S.playing.onended = null; S.playing.stop(); } catch (e) { /* already ended */ }
        S.playing = null; render();
    }
    async function playPcm(pcm) {
        if (!pcm || !pcm.length) return;
        const ctx = await ensureCtx();
        stopPlay();
        const buf = ctx.createBuffer(1, pcm.length, CLIP_RATE);
        buf.copyToChannel(pcm, 0);
        const src = ctx.createBufferSource();
        src.buffer = buf; src.connect(ctx.destination);
        src.onended = () => { if (S.playing === src) { S.playing = null; render(); } };
        S.playing = src; src.start();
        render();
    }
    function play() { const pcm = selection(); if (pcm) return playPcm(pcm); status('nothing to play yet', 'warn'); }
    // The edge a handle was moved to: its first or last moments, as stored.
    function playEdge(which) {
        const pcm = selection(); if (!pcm) return;
        const n = ms(EDGE_MS);
        playPcm(pcm.length <= n ? pcm : which === 'start' ? pcm.slice(0, n) : pcm.slice(pcm.length - n));
    }

    async function save() {
        if (S.saving) return;
        if (S.recording) stop();
        const pcm = selection();
        if (!S.key || !pcm) { status('nothing to save yet', 'warn'); return; }
        if (pcm.length < ms(50)) { status('too short to be a word', 'warn'); return; }
        S.saving = true; render();
        try {
            await opts.onSave(S.key, pcm);
            S.info = 'mic · ' + toMs(pcm.length) + ' ms';
            setTake(pcm, {});
            status('"' + S.word + '" saved, ' + toMs(pcm.length) + ' ms');
            if (el.next.checked && opts.onNext) opts.onNext(S.key);
        } catch (e) { status('not saved: ' + (e && e.message || e), 'warn'); }
        finally { S.saving = false; render(); }
    }

    async function importFile(file) {
        if (!file) return;
        if (!S.key) { status('pick a word first', 'warn'); return; }
        try {
            const bytes = await file.arrayBuffer();
            let pcm = null, rate = 0;
            try { const w = decodeWav(bytes); pcm = w.pcm; rate = w.rate; }
            catch (e) {                                              // not 16-bit PCM WAV: the browser's decoders
                const ctx = await ensureCtx();
                const ab = await ctx.decodeAudioData(bytes.slice(0));
                rate = ab.sampleRate;
                pcm = new Float32Array(ab.length);
                for (let c = 0; c < ab.numberOfChannels; c++) { const d = ab.getChannelData(c); for (let i = 0; i < d.length; i++) pcm[i] += d[i] / ab.numberOfChannels; }
            }
            if (pcm.length > rate * 30) throw new Error('longer than 30 s');
            setTake(resample(pcm, rate, CLIP_RATE), { fresh: true });
            status('"' + file.name + '" loaded: ' + toMs(S.end - S.start) + ' ms between the handles');
        } catch (e) { status('cannot read "' + file.name + '": ' + (e && e.message || e), 'warn'); }
    }

    // ---- drawing --------------------------------------------------------------------
    function css(name, fallback) { const v = getComputedStyle(root).getPropertyValue(name).trim(); return v || fallback; }
    function draw() {
        const c = el.canvas, dpr = window.devicePixelRatio || 1;
        const w = Math.max(50, Math.round(el.wave.clientWidth * dpr)), h = Math.max(30, Math.round(el.wave.clientHeight * dpr));
        if (c.width !== w || c.height !== h) { c.width = w; c.height = h; }
        const g = c.getContext('2d');
        g.clearRect(0, 0, w, h);
        if (!S.take) return;
        const n = S.take.length, mid = h / 2;
        const x0 = Math.round(S.start / n * w), x1 = Math.round(S.end / n * w);
        g.fillStyle = css('--bg-raised', '#181818');
        g.fillRect(x0, 0, Math.max(1, x1 - x0), h);
        const inCol = css('--mode-accent', '#4fc3f7'), outCol = css('--text-faint', '#556');
        let peak = 0; for (let i = 0; i < n; i++) { const a = Math.abs(S.take[i]); if (a > peak) peak = a; }
        const gain = peak ? 0.95 / peak : 1;
        for (let x = 0; x < w; x++) {
            const a = Math.floor(x * n / w), b = Math.max(a + 1, Math.floor((x + 1) * n / w));
            let lo = 1, hi = -1;
            for (let i = a; i < b && i < n; i++) { const v = S.take[i]; if (v < lo) lo = v; if (v > hi) hi = v; }
            g.fillStyle = x >= x0 && x < x1 ? inCol : outCol;
            const y0 = mid - hi * gain * mid, y1 = mid - lo * gain * mid;
            g.fillRect(x, y0, 1, Math.max(1, y1 - y0));
        }
    }
    function render() {
        el.key.textContent = S.key && S.key !== S.word.toUpperCase() ? S.key : '';
        el.word.textContent = S.key ? S.word : 'Pick a word below';
        const sel = S.take ? toMs(S.end - S.start) + ' ms' + (S.dirty ? ' · not saved' : '') : '';
        el.info.textContent = S.take ? (S.dirty ? sel : (S.info || sel)) : (S.key ? S.info || 'no clip yet' : '');
        const has = !!S.take;
        el.hs.classList.toggle('hidden', !has); el.he.classList.toggle('hidden', !has);
        el.empty.textContent = has ? '' : S.recording ? 'recording…' : S.key ? 'Press REC and say "' + S.word + '"' : '';
        if (has) {
            el.hs.style.left = (S.start / S.take.length * 100) + '%';
            el.he.style.left = (S.end / S.take.length * 100) + '%';
            el.hs.setAttribute('aria-valuenow', toMs(S.start)); el.he.setAttribute('aria-valuenow', toMs(S.end));
        }
        el.hs.classList.toggle('active', S.active === 'start'); el.he.classList.toggle('active', S.active === 'end');
        el.rec.textContent = S.recording ? '■ STOP' : '● REC';
        el.rec.classList.toggle('danger', S.recording);
        el.play.textContent = S.playing ? '■ PLAYING' : '▶ PLAY';
        el.play.disabled = !has; el.auto.disabled = !has || !S.auto || !S.auto.found;
        el.save.disabled = !has || !S.dirty || S.saving;
        el.rec.disabled = !S.key; el.imp.disabled = !S.key;
        root.classList.toggle('recording', S.recording);
        draw();
        changed();
    }

    // ---- handles: pointer and keys ----------------------------------------------------
    function sampleAt(clientX) {
        const r = el.wave.getBoundingClientRect();
        return Math.max(0, Math.min(1, (clientX - r.left) / Math.max(1, r.width))) * S.take.length;
    }
    for (const [node, which] of [[el.hs, 'start'], [el.he, 'end']]) {
        node.addEventListener('pointerdown', (e) => {
            if (!S.take) return;
            e.preventDefault(); node.setPointerCapture(e.pointerId);
            S.active = which; stopPlay();
            const move = (ev) => moveHandle(which, sampleAt(ev.clientX));
            const up = () => { node.removeEventListener('pointermove', move); node.removeEventListener('pointerup', up); node.removeEventListener('pointercancel', up); playEdge(which); };
            node.addEventListener('pointermove', move); node.addEventListener('pointerup', up); node.addEventListener('pointercancel', up);
            render();
        });
        node.addEventListener('focus', () => { S.active = which; render(); });
    }
    // a press on the waveform moves the nearer handle there
    el.canvas.addEventListener('pointerdown', (e) => {
        if (!S.take) return;
        const s = sampleAt(e.clientX);
        const which = Math.abs(s - S.start) <= Math.abs(s - S.end) ? 'start' : 'end';
        moveHandle(which, s); playEdge(which);
    });
    let nudgeTimer = 0;
    root.addEventListener('keydown', (e) => {
        const t = e.target;
        if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT')) return;
        if (e.ctrlKey || e.metaKey || e.altKey) return;
        const k = e.key;
        let done = true;
        if (k === ' ') { if (S.playing) stopPlay(); else play(); }
        else if (k === 'Enter') save();
        else if (k === 'r' || k === 'R') record();
        else if (k === 's' || k === 'S') { S.active = 'start'; render(); }
        else if (k === 'e' || k === 'E') { S.active = 'end'; render(); }
        else if ((k === 'ArrowLeft' || k === 'ArrowRight') && S.take) {
            const step = ms(e.shiftKey ? 25 : 5) * (k === 'ArrowLeft' ? -1 : 1);
            moveHandle(S.active, (S.active === 'start' ? S.start : S.end) + step);
            clearTimeout(nudgeTimer); const which = S.active;
            nudgeTimer = setTimeout(() => playEdge(which), 350);       // hear the edge once the keys rest
        } else done = false;
        // a handled key goes no further: Space is the page's PTT
        if (done) { e.preventDefault(); e.stopPropagation(); }
    });
    root.addEventListener('click', (e) => {
        const b = e.target.closest('[data-act]'); if (!b || b.disabled) return;
        const act = b.dataset.act;
        if (act === 'rec') record();
        else if (act === 'play') { if (S.playing) stopPlay(); else play(); }
        else if (act === 'save') save();
        else if (act === 'auto' && S.auto) { S.start = S.auto.start; S.end = S.auto.end; S.dirty = true; render(); play(); }
        else if (act === 'import') el.file.click();
        if (act !== 'import') root.focus({ preventScroll: true });   // the keys stay with the bench
    });
    el.file.addEventListener('change', () => { const f = el.file.files && el.file.files[0]; el.file.value = ''; importFile(f); });
    el.rx.addEventListener('click', () => { S.rxWanted = !S.rxWanted; holdRx(); });
    if (typeof ResizeObserver !== 'undefined') new ResizeObserver(() => draw()).observe(el.wave);

    render();
    return {
        // Put a word on the bench: its stored clip (or null), and a line about it.
        select(key, word, pcm, info) {
            if (S.recording) { S.recording = false; S.chunks = []; S.recLen = 0; }
            stopPlay();
            S.key = key || null; S.word = word || key || ''; S.info = info || '';
            S.active = 'start';
            setTake(pcm || null, {});
            status('');
        },
        selected: () => S.key,
        record, stop, play, playPcm, save, importFile, moveHandle,
        focus() { root.focus({ preventScroll: true }); },
        setNext(on) { el.next.checked = !!on; },
        // End of the sitting: the microphone goes back, the receiver comes back.
        async close() {
            if (S.recording) { S.recording = false; S.chunks = []; S.recLen = 0; }
            stopPlay();
            dropMic();
            const ctx = S.ctx; S.ctx = null;
            holdRx();
            if (ctx) { try { await ctx.close(); } catch (e) { /* */ } }
            el.meter.style.width = '0%';
            render();
        },
        state() {
            return { key: S.key, takeMs: S.take ? toMs(S.take.length) : 0, startMs: toMs(S.start), endMs: toMs(S.end), found: !!(S.auto && S.auto.found),
                dirty: S.dirty, recording: S.recording, playing: !!S.playing, session: !!S.ctx, mic: !!S.src, micOpens: S.micOpens,
                owned: S.owned, rxHeld: !!S.ctx && S.rxWanted, levelDb: S.levelDb, idleDb: S.idleDb, active: S.active };
        }
    };
}
