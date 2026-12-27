// JTTY bar: the keyboard mode of WSJT-X 3.2+ (4-GFSK, 31.25 baud, frames of
// 1.888 s that start at any time), one copy for both builds.
//
// Opens from the MODE grid (window.toggleJttyBar) and docks at the bottom of
// the scope area like the CW and RTTY bars; the scope stays above. JTTY is
// not a rig mode: the bar puts the rig on USB, takes the mic level to
// DIGI_MOD_LEVEL like FT8, and its close button puts frequency, mode and
// level back (saveVfoSnapshot / restoreVfoSnapshot). A mode the operator
// leaves USB for closes the bar and puts nothing back.
//
//   - Receive: jtty-worker.js (the OpenX6100 modem as wasm) gets the rig's
//     RX PCM from handleAudioData (JttyPanel.feedRx) and decodes every
//     station in the passband at once; nothing is tuned. One row a message,
//     growing a frame at a time, dim until it is closed.
//   - Strip: the passband 200-2900 Hz, frequency across, time down, with the
//     RX and TX markers (a signal is 125 Hz wide) and the calls heard over
//     their signals. A click puts RX and TX on the signal clicked; HOLD TX
//     leaves TX where it is. Rows on the RX marker are bright, and QSO shows
//     only those.
//   - Transmit: audio through the FT8 path (openDigiStream, setPTT {digital:
//     true}, enableMic around the over), an open channel as JTTY is
//     operated: what is typed goes out a word at a time (JttyOver in
//     jtty.mjs has the rules), "<<<<<" filler frames while there is nothing
//     to say, the key dropping by itself after 60 s of them. The frame's
//     atom is chosen when its sync symbols are nearly out, so typing has
//     until then. Macro keys F1-F10 are laid out and edited like the RTTY
//     bar's ([CALL] [QSO] [RST] [NR], [HOLD] at the end leaves the channel
//     open); "CQ K1ABC CQ" is one frame, "K1ABC 599 001" two (the call, then
//     the report and serial as one).
//
// Settings (localStorage): wfJttyOpen, wfJttyRxHz, wfJttyTxHz, wfJttyHoldTx,
// wfJttyFilter, wfJttyNr, wfJttyMacros, wfJttyMacroLabels.
import { jttyInit, JttySynth, JttyOver, renderOver, JTTY_BANDS, RATE, RAMP, NSYNC,
         FRAME_SAMPLES, FILLER_LIMIT_FRAMES, IDLE_FLUSH_MS } from "./jtty.mjs";

const STRIP_LO = 200, STRIP_HI = 2900, STRIP_BINS = 540;   // 5 Hz a bin
const F0_MIN = 200, F0_MAX = 2800;      // where a signal's lowest tone may be
const SIG_HZ = 93.75;                   // lowest to highest tone
const MARK_HZ = 125;                    // what a signal takes with its skirts
const NEAR_HZ = 35;                     // a row this close to the RX marker is "ours"
const LABEL_MS = 60000;                 // how long a call stays over its signal
const MAX_LINES = 200;
const AHEAD = 0.3 * RATE;               // audio kept pushed ahead of the rig
const TX_AMPLITUDE = 0.8;
const MACRO_SLOTS = 10;
const DEFAULT_MACROS = {
    1: 'CQ [CALL] CQ',
    2: '[QSO] [RST] [NR]',
    3: '[QSO] TU CQ [CALL] CQ',
    4: '[CALL]',
    5: '[QSO]',
    6: '[QSO] AGN?',
    7: '[RST] [NR]',
    8: '[QSO] DE [CALL] [HOLD]',
    9: 'BTU [QSO] DE [CALL] K',
    10: '[QSO] 73 TU DE [CALL] SK',
};
const DEFAULT_LABELS = { 1: 'CQ', 2: 'EXCH', 3: 'TU', 4: 'MYCALL', 5: 'HISCALL', 6: 'AGN?', 7: 'NR', 8: 'DE', 9: 'BTU', 10: '73' };
const MACRO_HINT = 'Label,message. The label is optional: with no comma the line is the message alone (write ,message when the message has a comma of its own). [CALL], [QSO], [RST] and [NR] are filled in; end a message with [HOLD] to leave the transmitter on and keep typing.';

const S = {
    visible: false, suspended: false,
    ready: false,                       // the decoder worker is up
    codec: null,                        // the modem on this thread, for transmit
    rxHz: 1500, txHz: 1500, holdTx: false, filter: 'all',
    lines: [], byId: new Map(),         // rows: {kind: 'rx' | 'tx' | 'sys', ...}
    sigs: [],                           // calls over the strip: {id, freq, call, until}
    txBusy: false, tx: null,
    macros: null, macroLabels: {}, editingMacros: false,
    savedModLevel: -1, snapshot: false, modePending: 0,
    nr: 1, dial: 0, inputRate: 0, micWasOn: false, owner: false,
};
let bar = null, strip = null, stripCtx = null, row = null, lut = null, worker = null, tick = null;

const $ = (id) => document.getElementById(id);
const host = (name) => window[name];
const hostSend = (msg) => { const s = host('send'); return typeof s === 'function' ? s(msg) : undefined; };
const mode = () => String(host('currentMode') || '').toUpperCase();
const myCall = () => String((window.App && window.App.callsign && window.App.callsign.get()) || '').toUpperCase();
const isOpen = () => S.visible || S.suspended;
const refused = (cmd) => !!(typeof window.sendRefused === 'function' && window.sendRefused(cmd));
const pad3 = (n) => String(Math.max(0, n | 0)).padStart(3, '0');
function escapeHtml(s) {
    return String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}
function utcNow() { return new Date().toISOString().substr(11, 8); }
function store(key, value) { try { localStorage.setItem(key, value); } catch (e) { /* no storage */ } }
function stored(key) { try { return localStorage.getItem(key); } catch (e) { return null; } }

// ----------------------------------------------------------------------
// Markup
// ----------------------------------------------------------------------
function build() {
    const cwBar = $('cwBar');
    if (!cwBar || $('jttyBar')) return;
    const el = document.createElement('div');
    el.id = 'jttyBar';
    el.className = 'jtty-bar mode-jtty wf-panel hidden';
    el.innerHTML =
        '<div class="jtty-bar-header wf-panel-header">' +
          '<span class="jtty-label wf-badge">JTTY</span>' +
          '<select id="jttyBandSel" class="wf-field jtty-band-sel" title="The JTTY frequencies WSJT-X lists, USB dial"></select>' +
          '<button id="jttyFilterBtn" class="wf-btn toggle" title="Show only the station on the RX marker and what we send">QSO</button>' +
          '<button id="jttyHoldBtn" class="wf-btn toggle" title="Hold TX: a click on the strip or on a row moves only the RX marker">HOLD<span class="jtty-wide"> TX</span></button>' +
          '<span id="jttyState" class="jtty-state"></span>' +
          '<button id="jttyLogBtn" class="wf-btn">LOG<span class="jtty-wide"> QSO</span></button>' +
          '<button id="jttyClearBtn" class="wf-btn" title="Clear the text">CLR</button>' +
          '<button id="jttyStopBtn" class="wf-btn danger" title="Cut the transmission now: what has not gone out is dropped">STOP</button>' +
          '<button id="jttyCloseBtn" class="wf-btn sq" title="Close JTTY and put the rig back where it was">✕</button>' +
        '</div>' +
        '<div class="jtty-strip-row">' +
          '<canvas id="jttyStrip" title="Click a signal to put the RX and TX markers on it"></canvas>' +
          '<div id="jttySigs" class="jtty-sigs"></div>' +
          '<div id="jttyRxMark" class="jtty-mark rx"><span>RX</span></div>' +
          '<div id="jttyTxMark" class="jtty-mark tx"><span>TX</span></div>' +
          '<div class="jtty-scale"><span class="jtty-scale-lo"></span><span class="jtty-scale-hi"></span></div>' +
        '</div>' +
        '<div id="jttyText" class="jtty-text"></div>' +
        '<div class="jtty-call-row">' +
          '<span class="jtty-call-label">CALL:</span>' +
          '<input type="text" id="jttyCallInput" class="jtty-call-input wf-field" maxlength="10" autocomplete="off">' +
          '<span class="jtty-call-label">QSO:</span>' +
          '<input type="text" id="jttyQsoInput" class="jtty-call-input wf-field" maxlength="10" autocomplete="off">' +
          '<span class="jtty-call-label">RST:</span>' +
          '<input type="text" id="jttyRstSent" class="jtty-rst-input wf-field" maxlength="3" value="599" title="RST sent" autocomplete="off">' +
          '<input type="text" id="jttyRstRcvd" class="jtty-rst-input wf-field" maxlength="3" value="599" title="RST received" autocomplete="off">' +
          '<span class="jtty-call-label">NR:</span>' +
          '<input type="text" id="jttyNr" class="jtty-nr-input wf-field" maxlength="6" inputmode="numeric" title="Serial number sent ([NR]); LOG QSO moves it on" autocomplete="off">' +
          '<button id="jttyMacroEditBtn" class="jtty-macro-edit-btn wf-btn" title="Edit a macro key: press EDIT, then the key (or right-click the key, or hold it)">EDIT</button>' +
        '</div>' +
        '<div class="jtty-macro-grid" id="jttyMacroGrid"></div>' +
        '<div class="jtty-compose-row">' +
          '<textarea id="jttyInput" class="jtty-input wf-field" rows="1" autocomplete="off" autocapitalize="characters" spellcheck="false"></textarea>' +
          '<button id="jttyTxBtn" class="wf-btn toggle">TX</button>' +
          '<button id="jttySendBtn" class="wf-btn" title="Send the line as one over">SEND</button>' +
        '</div>';
    cwBar.parentNode.insertBefore(el, cwBar.nextSibling);
    bar = el;
    strip = $('jttyStrip');
    stripCtx = strip.getContext('2d');
    lut = buildLut();
    loadPrefs();

    $('jttyBandSel').addEventListener('change', () => {
        const b = JTTY_BANDS.filter((x) => x.label === $('jttyBandSel').value)[0];
        if (b) tuneBand(b);
    });
    $('jttyFilterBtn').addEventListener('click', () => { S.filter = S.filter === 'qso' ? 'all' : 'qso'; store('wfJttyFilter', S.filter); updateButtons(); renderText(); });
    $('jttyHoldBtn').addEventListener('click', () => { S.holdTx = !S.holdTx; store('wfJttyHoldTx', S.holdTx ? '1' : '0'); updateButtons(); });
    $('jttyLogBtn').addEventListener('click', logQso);
    $('jttyClearBtn').addEventListener('click', clearText);
    $('jttyStopBtn').addEventListener('click', stopTx);
    $('jttyCloseBtn').addEventListener('click', () => hide());
    $('jttyMacroEditBtn').addEventListener('click', () => setMacroEditMode(!S.editingMacros));
    $('jttySendBtn').addEventListener('click', sendCompose);
    $('jttyTxBtn').addEventListener('click', () => {
        if (S.tx) { endChannel(); return; }
        if (startChannel()) $('jttyInput').focus();
    });
    const inp = $('jttyInput');
    inp.addEventListener('keydown', (e) => {
        e.stopPropagation();               // the page's shortcuts must not see typing
        if (e.key === 'Escape') { if (S.txBusy) { e.preventDefault(); stopTx(); } return; }
        if (e.key === 'Enter' && e.shiftKey) return;
        if (!typing()) { if (e.key === 'Enter') { e.preventDefault(); sendCompose(); } return; }
        // The channel is open: the line is the air. Enter closes the
        // message, Backspace takes back a character that has not gone out.
        if (e.key === 'Enter') { e.preventDefault(); typeText('\n'); }
        else if (e.key === 'Backspace' && !inp.value) { e.preventDefault(); if (!untype()) flashHint('Already on the air'); }
    });
    inp.addEventListener('input', () => {
        if (typing()) {
            const t = inp.value;
            inp.value = '';
            if (t) typeText(t);
        }
        fitInput();
    });
    const callEl = $('jttyCallInput');
    callEl.value = myCall();
    callEl.addEventListener('input', () => {
        if (window.App && window.App.callsign) window.App.callsign.set(callEl.value);
        renderMacros();
    });
    window.addEventListener('appCallsignChanged', (e) => {
        if (callEl.value !== e.detail) { callEl.value = e.detail; renderMacros(); }
    });
    ['jttyQsoInput', 'jttyRstSent'].forEach((id) => $(id).addEventListener('input', renderMacros));
    $('jttyNr').value = pad3(S.nr);
    $('jttyNr').addEventListener('input', () => {
        const n = parseInt($('jttyNr').value, 10);
        if (n >= 0) { S.nr = n; store('wfJttyNr', String(n)); }
        renderMacros();
    });
    bar.querySelectorAll('.jtty-call-row input').forEach((i) => i.addEventListener('keydown', (e) => e.stopPropagation()));
    // A row pressed puts the markers on its station; a call pressed is the
    // station to work as well. On pointerdown: the rows are redrawn as they
    // decode and a click can lose its element between press and release.
    $('jttyText').addEventListener('pointerdown', (e) => {
        const r = e.target.closest('.jtty-row[data-freq]');
        if (!r) return;
        const call = e.target.closest('.jtty-callsign');
        if (call) { e.preventDefault(); $('jttyQsoInput').value = call.dataset.call; renderMacros(); }
        setMarkers(parseFloat(r.dataset.freq));
    });
    strip.addEventListener('click', stripClick);
    if (window.ResizeObserver) {
        new ResizeObserver(() => {
            sizeStrip();
            if (typeof window.resizeCanvases === 'function') window.resizeCanvases();
        }).observe(el);
    }
    renderMacros();
    updateButtons();
    if (stored('wfJttyOpen') === '1') {
        // Reopen once the page knows the rig: the snapshot and the band
        // select both read the frequency.
        let tries = 0;
        const t = setInterval(() => {
            if ((host('currentFreq') > 0 && host('currentMode')) || ++tries > 50) { clearInterval(t); if (tries <= 50 && !isOpen()) show(); }
        }, 200);
    }
}

function loadPrefs() {
    const num = (key, lo, hi, dflt) => { const v = parseFloat(stored(key)); return v >= lo && v <= hi ? v : dflt; };
    S.rxHz = num('wfJttyRxHz', F0_MIN, F0_MAX, 1500);
    S.txHz = num('wfJttyTxHz', F0_MIN, F0_MAX, 1500);
    S.holdTx = stored('wfJttyHoldTx') === '1';
    S.filter = stored('wfJttyFilter') === 'qso' ? 'qso' : 'all';
    S.nr = num('wfJttyNr', 0, 999999, 1) | 0;
    try {
        const mac = JSON.parse(stored('wfJttyMacros') || 'null');
        if (mac && typeof mac === 'object' && !Array.isArray(mac)) S.macros = mac;
        const lab = JSON.parse(stored('wfJttyMacroLabels') || 'null');
        if (lab && typeof lab === 'object' && !Array.isArray(lab)) S.macroLabels = lab;
    } catch (e) { /* a bad value: the stock set */ }
    if (!S.macros) { S.macros = Object.assign({}, DEFAULT_MACROS); S.macroLabels = Object.assign({}, DEFAULT_LABELS); }
}
function saveMacros() {
    store('wfJttyMacros', JSON.stringify(S.macros));
    store('wfJttyMacroLabels', JSON.stringify(S.macroLabels));
}

// ----------------------------------------------------------------------
// Open / close
// ----------------------------------------------------------------------
function show() {
    if (!bar) build();
    if (!bar || S.visible) return;
    if (S.suspended) { resume(); return; }
    if (typeof window.closeOtherModes === 'function') window.closeOtherModes('jtty');
    S.visible = true;
    bar.classList.remove('hidden');
    store('wfJttyOpen', '1');
    // Frequency, mode and mic level are the operator's to set: somebody only
    // watching a shared station gets the decoder and nothing is touched.
    S.owner = !refused('setMode');
    if (S.owner) {
        if (typeof window.saveVfoSnapshot === 'function') { window.saveVfoSnapshot(); S.snapshot = true; }
        if (mode() !== 'USB' && typeof window.setMode === 'function') {
            S.modePending = Date.now() + 3000;      // our own switch: the old mode is still reported for a moment
            window.setMode('USB');
        }
        const slider = $('micGainSlider');
        S.savedModLevel = slider ? parseInt(slider.value, 10) : -1;
        if (typeof window.throttledSend === 'function' && typeof window.DIGI_MOD_LEVEL === 'number') {
            window.throttledSend('micGain', 'setMicGain', window.DIGI_MOD_LEVEL);
            if (typeof window.updateSlider === 'function') window.updateSlider('micGain', window.DIGI_MOD_LEVEL);
        }
    }
    populateBands();
    startWorker();
    loadCodec();
    S.dial = host('currentFreq') || 0;
    if (!tick) tick = setInterval(onTick, 500);
    sizeStrip();
    clearStrip();
    updateButtons();
    renderText();
    pageChanged();
}

// opts.restore false: the operator went elsewhere (another mode, another
// panel), so nothing is put back.
function hide(opts) {
    const restore = !opts || opts.restore !== false;
    const was = isOpen();
    S.visible = false; S.suspended = false;
    if (bar) bar.classList.add('hidden');
    setMacroEditMode(false);
    if (!was) return;
    store('wfJttyOpen', '0');
    stopTx();
    stopWorker();
    if (tick) { clearInterval(tick); tick = null; }
    if (S.savedModLevel >= 0 && !refused('setMicGain') && typeof window.throttledSend === 'function') {
        window.throttledSend('micGain', 'setMicGain', S.savedModLevel);
        if (typeof window.updateSlider === 'function') window.updateSlider('micGain', S.savedModLevel);
    }
    S.savedModLevel = -1;
    S.modePending = 0;
    if (S.snapshot) {
        S.snapshot = false;
        if (restore) { if (typeof window.restoreVfoSnapshot === 'function') window.restoreVfoSnapshot(); }
        else if (typeof window.dropVfoSnapshot === 'function') window.dropVfoSnapshot();
    }
    pageChanged();
}
function toggle() { if (isOpen()) hide(); else show(); }
function pageChanged() {
    ['updateModeBtnLabel', 'renderBottomBar', 'resizeCanvases'].forEach((f) => { if (typeof window[f] === 'function') window[f](); });
}
// The page's setPanel hides the bars while an overlay is up; the decoder
// and an over on the air go on underneath.
function suspend() {
    if (!S.visible) return;
    S.visible = false; S.suspended = true;
    bar.classList.add('hidden');
}
function resume() {
    if (!S.suspended) return;
    S.suspended = false; S.visible = true;
    bar.classList.remove('hidden');
    sizeStrip();
    renderText();
    if (typeof window.resizeCanvases === 'function') window.resizeCanvases();
}
// The rig's mode as reported (updateMode): JTTY lives on USB.
function onModeChange(m) {
    if (!isOpen() || !S.owner) return;      // a bar that never claimed the rig does not follow its mode
    if (String(m || '').toUpperCase() === 'USB') { S.modePending = 0; updateButtons(); return; }
    if (S.modePending && Date.now() < S.modePending) return;
    hide({ restore: false });
}

function populateBands() {
    const sel = $('jttyBandSel');
    if (!sel) return;
    const labelOf = host('bandLabelOf');
    sel.innerHTML = '<option value="">BAND</option>';
    JTTY_BANDS.forEach((b) => {
        if (typeof labelOf === 'function' && labelOf(b.hz) === null) return;
        const o = document.createElement('option');
        o.value = b.label;
        o.textContent = b.label + ' ' + (b.hz / 1e6).toFixed(3);
        sel.appendChild(o);
    });
    syncBand();
}
function syncBand() {
    const sel = $('jttyBandSel');
    if (!sel || document.activeElement === sel) return;
    const f = host('currentFreq') || 0;
    const b = JTTY_BANDS.filter((x) => x.hz === f)[0];
    const want = b && sel.querySelector('option[value="' + b.label + '"]') ? b.label : '';
    if (sel.value !== want) sel.value = want;
}
function tuneBand(b) {
    hostSend({ cmd: 'setFrequency', value: b.hz });
    if (mode() !== 'USB' && typeof window.setMode === 'function') { S.modePending = Date.now() + 3000; window.setMode('USB'); }
    $('jttyBandSel').blur();
}
// Twice a second while open: a dial that moved makes everything heard so
// far another frequency's, and the calls over the strip expire.
function onTick() {
    const f = host('currentFreq') || 0;
    if (f > 0 && S.dial > 0 && Math.abs(f - S.dial) > 5) {
        if (worker) worker.postMessage({ type: 'reset' });
        closeRows();
        S.sigs = [];
        renderText();
    }
    if (f > 0) S.dial = f;
    syncBand();
    const now = Date.now();
    if (S.sigs.some((s) => s.until <= now)) S.sigs = S.sigs.filter((s) => s.until > now);
    renderSigs();
}

// ----------------------------------------------------------------------
// Decoder
// ----------------------------------------------------------------------
function startWorker() {
    if (worker) return;
    S.ready = false;
    try {
        worker = new Worker('jtty-worker.js' + (window.__WFWEB_V__ ? '?v=' + window.__WFWEB_V__ : ''), { type: 'module' });
    } catch (e) {
        console.error('[JTTY] cannot start the decoder worker: ' + (e.message || e));
        return;
    }
    worker.onmessage = onWorkerMessage;
    worker.onerror = (e) => console.error('[JTTY worker] ' + (e.message || e));
    configureWorker();
}
function configureWorker() {
    if (!worker) return;
    S.inputRate = host('audioSampleRate') || 48000;
    worker.postMessage({ type: 'config', rate: S.inputRate, band: [F0_MIN, F0_MAX],
                         strip: { lowHz: STRIP_LO, highHz: STRIP_HI, bins: STRIP_BINS } });
}
function stopWorker() {
    if (worker) { worker.terminate(); worker = null; }
    S.ready = false;
    closeRows();
    S.byId.clear();                     // a new worker numbers its messages from 1 again
}
function loadCodec() {
    if (S.codec || S.codecLoading) return;
    S.codecLoading = true;
    jttyInit().then((c) => { S.codec = c; S.codecLoading = false; updateButtons(); },
                    (e) => { S.codecLoading = false; console.error('[JTTY] modem failed to load: ' + (e && e.message || e)); });
}
function onWorkerMessage(e) {
    const m = e.data;
    if (m.type === 'ready') { S.ready = true; updateButtons(); }
    else if (m.type === 'msg') onMessage(m);
    else if (m.type === 'spectrum') drawLine(m.line);
    else if (m.type === 'error') { console.error('[JTTY worker] ' + m.message); appendSys('DECODER: ' + String(m.message).toUpperCase()); }
}
// RX PCM from handleAudioData (Int16 at audioSampleRate). Our own over is
// not for the decoder: it gets a gap instead (the rig's monitor would feed
// the tones back).
function feedRx(int16) {
    if (!worker || !isOpen()) return;
    if ((host('audioSampleRate') || 48000) !== S.inputRate) configureWorker();
    if (S.txBusy) { worker.postMessage({ type: 'gap', samples: int16.length }); return; }
    const copy = int16.slice();
    worker.postMessage({ type: 'pcm', samples: copy }, [copy.buffer]);
}

// One message from the decoder, again each time it grows.
function onMessage(m) {
    let ln = S.byId.get(m.id);
    if (!ln) {
        ln = { kind: 'rx', id: m.id, t: utcNow(), freq: m.freq, snr: m.snr, text: '', done: false, gap: false };
        S.byId.set(m.id, ln);
        pushLine(ln);
    }
    // A row we closed ourselves (the dial moved, we transmitted) that the
    // decoder now closes too: its last word, but no longer a signal here.
    const stale = ln.done && !!m.done;
    ln.freq = m.freq; ln.snr = m.snr; ln.text = m.text; ln.done = !!m.done; ln.gap = !!m.gap;
    if (stale) { scheduleRender(); return; }
    ln.seenAt = Date.now();
    // The call over the signal, from this message as it stands now: a first
    // frame "K1ABC" that grows into "K1ABC 599 001" was not the sender.
    const call = senderOf(ln.text);
    const had = S.sigs.length;
    S.sigs = S.sigs.filter((s) => s.id !== ln.id);
    if (call && call !== myCall()) {
        S.sigs = S.sigs.filter((s) => Math.abs(s.freq - ln.freq) > 40 && s.call !== call);
        S.sigs.push({ id: ln.id, freq: ln.freq, call, until: Date.now() + LABEL_MS });
    }
    if (call || had !== S.sigs.length) renderSigs();
    scheduleRender();
}
function pushLine(ln) {
    S.lines.push(ln);
    while (S.lines.length > MAX_LINES) {
        const old = S.lines.shift();
        if (old.kind === 'rx' && S.byId.get(old.id) === old) S.byId.delete(old.id);
    }
}
// Nothing more will come for the rows still open (we transmit, the dial
// moved, the decoder stopped).
function closeRows() {
    S.lines.forEach((ln) => { if (ln.kind === 'rx') ln.done = true; });
}
function appendSys(text) { pushLine({ kind: 'sys', text }); renderText(); }
function clearText() {
    S.lines = S.tx ? [S.tx.line] : [];
    S.byId.clear();
    S.sigs = [];
    renderSigs();
    renderText();
}

// A callsign, with a prefix or suffix stroke.
function isCallsign(w) {
    return w.length >= 3 && w.length <= 12 && /^(?:[A-Z0-9]{1,4}\/)?[A-Z0-9]{1,3}[0-9][A-Z]{1,4}(?:\/[A-Z0-9]{1,4})?$/.test(w);
}
// Whose signal a line is, where the text says: "CQ K1ABC", "... DE K1ABC",
// a call on its own. "K1ABC 599 001" does not: that call is the other station's.
function senderOf(text) {
    let m = /(?:^| )DE ([A-Z0-9/]+)/.exec(text);
    if (m && isCallsign(m[1])) return m[1];
    m = /(?:^| )CQ(?: [A-Z]{2,4})? ([A-Z0-9/]+)/.exec(text);
    if (m && isCallsign(m[1])) return m[1];
    const t = text.trim();
    return isCallsign(t) ? t : '';
}
function renderRx(text) {
    const mine = myCall();
    return text.split(/([A-Z0-9/]+)/).map((part) => {
        if (part !== mine && isCallsign(part)) return '<span class="jtty-callsign" data-call="' + part + '">' + part + '</span>';
        return escapeHtml(part);
    }).join('');
}
// The over going out, a character by its state; a message's end is marked.
function overHtml(tx) {
    let html = '';
    for (const c of tx.over.chars) {
        html += '<span class="jtty-ch ' + c.state + '">' + escapeHtml(c.ch) + '</span>';
        if (c.eol) html += '<span class="jtty-ch eol ' + c.state + '">↵ </span>';
    }
    return html + '<span class="jtty-ch cursor' + (tx.ending ? ' ending' : '') + '">' + (tx.ending ? '⌀' : '█') + '</span>';
}
function overText(over) {
    return over.chars.filter((c) => c.state !== 'typed').map((c) => c.ch + (c.eol ? ' ↵ ' : '')).join('').replace(/ ↵ $/, '');
}
function near(ln) { return Math.abs(ln.freq - S.rxHz) <= NEAR_HZ; }
function renderText() {
    const el = $('jttyText');
    if (!el) return;
    const stick = el.scrollTop + el.clientHeight >= el.scrollHeight - 8;
    let html = '';
    for (const ln of S.lines) {
        if (ln.kind === 'sys') { html += '<div class="jtty-row jtty-sys">' + escapeHtml(ln.text) + '</div>'; continue; }
        if (ln.kind === 'tx') {
            html += '<div class="jtty-row jtty-tx' + (ln.live ? ' jtty-live' : '') + '" data-freq="' + ln.freq + '">' +
                '<span class="jtty-t">' + ln.t + '</span><span class="jtty-f">' + Math.round(ln.freq) + '</span><span class="jtty-s">TX</span>' +
                '<span class="jtty-m">' + (ln.live && S.tx ? overHtml(S.tx) : escapeHtml(ln.text)) + '</span></div>';
            continue;
        }
        if (!ln.text) continue;                     // only filler so far
        const mine = near(ln);
        if (S.filter === 'qso' && !mine) continue;
        const snr = Math.round(ln.snr);
        html += '<div class="jtty-row jtty-rx' + (ln.done ? '' : ' jtty-open') + (mine ? ' jtty-near' : '') + '" data-freq="' + ln.freq + '">' +
            '<span class="jtty-t">' + ln.t + '</span><span class="jtty-f">' + Math.round(ln.freq) + '</span>' +
            '<span class="jtty-s">' + (snr < 0 ? '−' : '+') + String(Math.abs(snr)).padStart(2, '0') + '</span>' +
            '<span class="jtty-m">' + renderRx(ln.text) + (ln.done ? '' : '<span class="jtty-more">…</span>') + '</span></div>';
    }
    el.innerHTML = html;
    if (stick) el.scrollTop = el.scrollHeight;
}
let renderTimer = null;
function scheduleRender() {
    if (renderTimer) return;
    renderTimer = requestAnimationFrame(() => { renderTimer = null; renderText(); updateState(); });
}

// ----------------------------------------------------------------------
// Strip
// ----------------------------------------------------------------------
// Black, deep blue, the accent's coral, near white.
function buildLut() {
    const stops = [[0, [0, 0, 0]], [0.25, [0, 22, 72]], [0.6, [232, 112, 72]], [1, [255, 246, 224]]];
    const out = new Array(256);
    for (let v = 0; v < 256; v++) {
        const t = v / 255;
        let k = 1;
        while (k < stops.length - 1 && t > stops[k][0]) k++;
        const a = stops[k - 1], b = stops[k], u = (t - a[0]) / (b[0] - a[0]);
        out[v] = [0, 1, 2].map((c) => Math.round(a[1][c] + (b[1][c] - a[1][c]) * u));
    }
    return out;
}
const xOf = (f) => (f - STRIP_LO) / (STRIP_HI - STRIP_LO);
function sizeStrip() {
    if (!strip || !S.visible) return;
    const rect = strip.getBoundingClientRect();
    const dpr = window.devicePixelRatio || 1;
    const w = Math.round((rect.width || 300) * dpr), h = Math.round((rect.height || 56) * dpr);
    if (strip.width !== w || strip.height !== h) { strip.width = w; strip.height = h; row = null; clearStrip(); }
    placeMarkers();
    const lo = bar.querySelector('.jtty-scale-lo'), hi = bar.querySelector('.jtty-scale-hi');
    if (lo) lo.textContent = STRIP_LO + ' Hz';
    if (hi) hi.textContent = STRIP_HI + ' Hz';
    renderSigs();
}
function clearStrip() {
    if (strip && stripCtx && strip.width) { stripCtx.fillStyle = '#000'; stripCtx.fillRect(0, 0, strip.width, strip.height); }
}
// One line of the worker's spectrum (dB above the line's median, 5 Hz a
// bin): the picture moves down, the new line goes on top.
function drawLine(line) {
    if (!strip || !stripCtx || !S.visible) return;
    const w = strip.width, h = strip.height;
    if (!w || !h) return;
    const step = (window.devicePixelRatio || 1) >= 2 ? 2 : 1;
    stripCtx.drawImage(strip, 0, 0, w, h - step, 0, step, w, h - step);
    if (!row || row.width !== w) row = stripCtx.createImageData(w, 1);
    const buf = row.data, n = line.length;
    for (let x = 0; x < w; x++) {
        const pos = x / Math.max(1, w - 1) * (n - 1);
        const i = Math.floor(pos), t = pos - i;
        const db = line[i] * (1 - t) + (i + 1 < n ? line[i + 1] : line[i]) * t;
        const c = lut[Math.max(0, Math.min(255, Math.round((db + 3) / 33 * 255)))], p = x * 4;
        buf[p] = c[0]; buf[p + 1] = c[1]; buf[p + 2] = c[2]; buf[p + 3] = 255;
    }
    for (let y = 0; y < step; y++) stripCtx.putImageData(row, 0, y);
}
function placeMarkers() {
    const put = (id, f0) => {
        const el = $(id);
        if (!el) return;
        const c = f0 + SIG_HZ / 2;
        el.style.left = (xOf(c - MARK_HZ / 2) * 100) + '%';
        el.style.width = (MARK_HZ / (STRIP_HI - STRIP_LO) * 100) + '%';
    };
    put('jttyRxMark', S.rxHz);
    put('jttyTxMark', S.txHz);
    if (bar) bar.classList.toggle('jtty-split', Math.abs(S.rxHz - S.txHz) > 1);
}
// RX on a signal's lowest tone, and TX with it unless held.
function setMarkers(f0) {
    f0 = Math.max(F0_MIN, Math.min(F0_MAX, Math.round(f0)));
    S.rxHz = f0; store('wfJttyRxHz', String(f0));
    if (!S.holdTx) { S.txHz = f0; store('wfJttyTxHz', String(f0)); }
    placeMarkers();
    renderText();
}
function stripClick(e) {
    const rect = strip.getBoundingClientRect();
    const f = STRIP_LO + (e.clientX - rect.left) / rect.width * (STRIP_HI - STRIP_LO);
    // A station heard there: its own frequency, exact. Otherwise the click
    // is the middle of the signal.
    let best = null, dist = 70;
    const since = Date.now() - 30000;
    S.lines.forEach((ln) => {
        if (ln.kind !== 'rx' || (ln.done && ln.seenAt < since)) return;
        const d = Math.abs(ln.freq + SIG_HZ / 2 - f);
        if (d < dist) { dist = d; best = ln; }
    });
    setMarkers(best ? best.freq : f - SIG_HZ / 2);
}
function renderSigs() {
    const el = $('jttySigs');
    if (!el) return;
    el.innerHTML = S.sigs.map((s) => '<span style="left:' + (xOf(s.freq + SIG_HZ / 2) * 100).toFixed(2) + '%">' + escapeHtml(s.call) + '</span>').join('');
}

// ----------------------------------------------------------------------
// Transmit
// ----------------------------------------------------------------------
function splitHold(t) {
    t = String(t || '');
    return { text: t.replace(/\s*\[HOLD\]\s*$/, '').trim(), hold: /\[HOLD\]\s*$/.test(t) };
}
function substitute(t) {
    const qso = ($('jttyQsoInput').value || '').trim().toUpperCase();
    const rst = ($('jttyRstSent').value || '599').trim();
    return t.replace(/\[CALL\]/g, myCall()).replace(/\[QSO\]/g, qso).replace(/\[RST\]/g, rst).replace(/\[NR\]/g, pad3(S.nr))
        .replace(/\s+/g, ' ').trim();
}
function renderMacros() {
    const grid = $('jttyMacroGrid');
    if (!grid) return;
    grid.innerHTML = '';
    for (let i = 1; i <= MACRO_SLOTS; i++) {
        const b = document.createElement('button');
        b.id = 'jttyMacro' + i;
        b.dataset.fkey = 'F' + i;
        const template = S.macros[i] || '';
        const m = splitHold(template);
        b.className = 'jtty-macro-btn wf-btn' + (template ? '' : ' empty') + (m.hold ? ' hold' : '');
        b.textContent = template ? (S.macroLabels[i] || substitute(m.text)) + (m.hold ? ' …' : '') : '';
        b.title = template ? 'F' + i + ': ' + substitute(m.text) + (m.hold ? '  (leaves the transmitter on)' : '') : 'F' + i + ' is empty: EDIT to set it';
        b.addEventListener('click', () => {
            if (window.macroKeyLongPressed && window.macroKeyLongPressed(b)) return;
            if (S.editingMacros || !S.macros[i]) { editMacro(i); return; }
            const mm = splitHold(S.macros[i]);
            const text = substitute(mm.text);
            if (text) sendText(text, { hold: mm.hold });
        });
        if (window.bindMacroKeyEdit) window.bindMacroKeyEdit(b, () => editMacro(i));
        grid.appendChild(b);
    }
}
function setMacroEditMode(on) {
    S.editingMacros = !!on;
    if (bar) bar.classList.toggle('macro-editing', S.editingMacros);
    const b = $('jttyMacroEditBtn');
    if (b) b.classList.toggle('active', S.editingMacros);
}
// One key, label,message, in the page's one message editor (the CW bar's,
// the RTTY bar's and the contest keys'). The bar fades out under it.
function editMacro(slot) {
    if (typeof window.openMacroEditor !== 'function' || typeof window.splitMacroLine !== 'function') return;
    const put = (label, text) => {
        if (text) S.macros[slot] = text; else delete S.macros[slot];
        if (text && label) S.macroLabels[slot] = label; else delete S.macroLabels[slot];
        saveMacros(); renderMacros();
    };
    bar.style.opacity = '0'; bar.style.pointerEvents = 'none';
    window.openMacroEditor({
        title: 'F' + slot + ' · JTTY macro',
        hint: MACRO_HINT,
        text: window.formatMacroLine(S.macroLabels[slot], S.macros[slot]),
        defaultText: DEFAULT_MACROS[slot] ? window.formatMacroLine(DEFAULT_LABELS[slot], DEFAULT_MACROS[slot]) : undefined,
        onSave: (text) => {
            const m = window.splitMacroLine(String(text || '').replace(/[\r\n]+/g, ' ').toUpperCase());
            put(m.label, m.text);
        },
        onClear: () => put('', ''),
        onClose: () => { bar.style.opacity = '1'; bar.style.pointerEvents = 'auto'; },
    });
}
function sendCompose() {
    const inp = $('jttyInput');
    const text = (inp.value || '').trim();
    if (!text) return;
    if (sendText(text)) { inp.value = ''; fitInput(); }
}
function fitInput() {
    const inp = $('jttyInput');
    if (!inp) return;
    inp.style.height = 'auto';
    const line = parseFloat(getComputedStyle(inp).lineHeight) || 18;
    inp.style.height = Math.min(inp.scrollHeight + 2, 4 * line + 14) + 'px';
}
const typing = () => !!(S.tx && !S.tx.ending);

// Why an over cannot start now, said where the operator looks; '' = it can.
function txBlocked() {
    if (mode() !== 'USB') return 'JTTY is sent on USB';
    if (S.txBusy) return 'TX busy — STOP first';
    if (!S.codec) return 'The modem is still loading';
    if (refused('setPTT')) return 'No transmit for this account';
    return '';
}

// ---- the open channel --------------------------------------------------
// An over is a stream of frames, 13 sync symbols and 46 of data. The
// synthesizer renders a symbol at a time and is kept AHEAD of the rig; the
// frame's sync symbols are pushed first and its atom is chosen only when the
// synthesizer runs out of them, so a word typed during the sync still makes
// that frame.
function startChannel() {
    const why = txBlocked();
    if (why) { flashHint(why); return false; }
    return openChannel();
}
// The TX AudioContext, made and woken from the key press that transmits: one
// made outside a gesture (or by another panel at page load) stays suspended,
// and a stream opened on it never plays, never keys and never ends.
function armTxCtx() {
    if (typeof window.initDigiTxCtx === 'function') window.initDigiTxCtx();
    const c = host('digiTxCtx');
    if (c && c.state === 'suspended' && typeof c.resume === 'function') c.resume().catch(() => {});
}
function openChannel() {
    if (S.tx) return true;
    if (typeof window.openDigiStream !== 'function') return false;
    armTxCtx();
    const tx = {
        stream: null,
        synth: new JttySynth({ f0: S.txHz, amplitude: TX_AMPLITUDE }),
        over: new JttyOver(S.codec),
        rendered: 0, consumed: 0, marked: 0,
        inSync: false, closed: false, ending: false, idleTimer: null,
        line: { kind: 'tx', t: utcNow(), freq: S.txHz, text: '', live: true },
    };
    tx.stream = window.openDigiStream(
        (consumed) => {
            if (S.tx !== tx) return;
            // the rig is keyed on what this pushes: a fault here must not leave it so
            try { tx.consumed = consumed; markProgress(tx); topUp(tx); scheduleRender(); }
            catch (e) { console.error('JTTY: TX stopped,', e); stopTx(); }
        },
        (aborted) => { if (S.tx === tx) channelDone(tx, aborted); },
        () => hostSend({ cmd: 'setPTT', value: true, digital: true }));
    if (!tx.stream) return false;
    S.tx = tx;
    S.txBusy = true;
    closeRows();
    // Like FT8 and the RTTY bar: enableMic sets up the TX audio path and the
    // rig's MOD input; without it the rig keys with nothing on the modulator.
    S.micWasOn = !!host('micEnabled');
    hostSend({ cmd: 'enableMic', value: true });
    pushLine(tx.line);
    topUp(tx);
    updateButtons();
    renderText();
    return true;
}
function topUp(tx) {
    while (tx.stream.active && !tx.closed && tx.rendered - tx.consumed < AHEAD) {
        if (tx.synth.available > 0) {
            const a = tx.synth.pull(Math.max(256, Math.ceil(AHEAD - (tx.rendered - tx.consumed))));
            tx.rendered += a.length;
            tx.stream.push(a);
        } else if (tx.synth.done) {
            tx.closed = true;
            tx.stream.end();
        } else if (tx.inSync) {
            tx.synth.push(Array.from(tx.over.nextFrame().tones).slice(NSYNC));
            tx.inSync = false;
        } else if (tx.over.finished) {
            tx.synth.end();
        } else if (tx.over.idle && tx.over.fillerRun >= FILLER_LIMIT_FRAMES) {
            // A minute of filler and nothing typed: nobody is at the key.
            tx.ending = true;
            tx.over.end();
            tx.synth.end();
            appendSys('TX ENDED: NOTHING TYPED FOR A MINUTE');
            updateButtons();
        } else {
            tx.synth.push(S.codec.sync);
            tx.inSync = true;
        }
    }
}
// Frame n is on the air from RAMP + n frames; sent once its last sample went.
function markProgress(tx) {
    while (tx.marked < tx.over.frames.length && tx.consumed >= RAMP + (tx.marked + 1) * FRAME_SAMPLES) tx.over.frameState(tx.marked++, 'sent');
}
function armIdle(tx) {
    if (tx.idleTimer) clearTimeout(tx.idleTimer);
    // A pause in the typing: the word in hand goes as it is.
    tx.idleTimer = setTimeout(() => { tx.idleTimer = null; if (S.tx === tx && !tx.ending) { tx.over.settle(); scheduleRender(); } }, IDLE_FLUSH_MS);
}
function typeText(text) {
    const tx = S.tx;
    if (!tx || tx.ending) return false;
    tx.over.type(text);
    armIdle(tx);
    topUp(tx);
    scheduleRender();
    return true;
}
function untype() {
    const tx = S.tx;
    if (!tx || tx.ending || !tx.over.backspace()) return false;
    armIdle(tx);
    scheduleRender();
    return true;
}
function endChannel() {
    const tx = S.tx;
    if (!tx || tx.ending) return;
    tx.ending = true;
    if (tx.idleTimer) { clearTimeout(tx.idleTimer); tx.idleTimer = null; }
    tx.over.end();
    topUp(tx);
    updateButtons();
    scheduleRender();
}
function channelDone(tx, aborted) {
    if (tx.idleTimer) { clearTimeout(tx.idleTimer); tx.idleTimer = null; }
    if (aborted) tx.over.cut();
    else for (let n = tx.marked; n < tx.over.frames.length; n++) tx.over.frameState(n, 'sent');
    tx.line.text = overText(tx.over);
    tx.line.live = false;
    S.lastOver = { frames: tx.over.frames.length, filler: tx.over.frames.filter((f) => f.filler).length, aborted: !!aborted };
    if (!tx.line.text) { const k = S.lines.indexOf(tx.line); if (k >= 0) S.lines.splice(k, 1); }
    S.tx = null;
    unkey();
    renderText();
}

// Text to the air: on the open channel, or an over of its own. opts.hold
// leaves the channel open with the text as the start of what is typed next.
function sendText(text, opts) {
    const hold = !!(opts && opts.hold);
    text = String(text || '').toUpperCase().trim();
    if (!text) return false;
    if (S.tx) {
        if (S.tx.ending) { flashHint('TX ending — wait'); return false; }
    } else {
        const why = txBlocked();
        if (why) { flashHint(why); return false; }
        if (!openChannel()) return sendOneShot(text);
    }
    const tx = S.tx;
    if (hold) { tx.over.settle(); tx.over.type(text + ' '); armIdle(tx); $('jttyInput').focus(); }
    else tx.over.line(text);
    topUp(tx);
    if (!hold) endChannel();
    scheduleRender();
    return true;
}
// Without the AudioWorklet (an insecure origin) the over goes out as one
// buffer through streamDigiAudio.
function sendOneShot(text) {
    if (typeof window.streamDigiAudio !== 'function') return false;
    armTxCtx();
    const over = renderOver(S.codec, text, S.txHz, TX_AMPLITUDE);
    S.txBusy = true;
    closeRows();
    pushLine({ kind: 'tx', t: utcNow(), freq: S.txHz, text: over.norm, live: false });
    updateButtons();
    renderText();
    S.micWasOn = !!host('micEnabled');
    hostSend({ cmd: 'enableMic', value: true });
    let done = false;
    const finish = () => { if (done) return; done = true; unkey(); };
    try {
        window.streamDigiAudio(over.audio, finish, () => hostSend({ cmd: 'setPTT', value: true, digital: true }));
    } catch (e) {
        // no AudioWorklet at all: the page's sender throws before it starts
        console.error('JTTY: no TX audio,', e);
        finish();
        flashHint('NO TX AUDIO IN THIS BROWSER');
        return false;
    }
    return true;
}
function unkey() {
    hostSend({ cmd: 'setPTT', value: false });
    if (!S.micWasOn) hostSend({ cmd: 'enableMic', value: false });
    S.txBusy = false;
    updateButtons();
}
// STOP / Escape / the bar closing: cut now, drop what has not gone out.
function stopTx() {
    if (!S.txBusy) return;
    if (S.tx) {
        // Unkey now, not when the stream reports back a task later: the bar
        // closing goes on to retune the rig, and that must follow the unkey.
        const tx = S.tx, live = tx.stream.active !== false;
        tx.stream.abort();
        channelDone(tx, live);
        return;
    }
    if (typeof window.haltDigiTx === 'function') window.haltDigiTx();
    unkey();
}

let hintTimer = null;
function flashHint(text) {
    const inp = $('jttyInput');
    if (!inp) return;
    inp.placeholder = text;
    inp.classList.add('jtty-hint');
    if (hintTimer) clearTimeout(hintTimer);
    hintTimer = setTimeout(() => { inp.classList.remove('jtty-hint'); hintTimer = null; updateButtons(); }, 2500);
}

// ----------------------------------------------------------------------
// Log
// ----------------------------------------------------------------------
function logQso() {
    const el = $('jttyQsoInput');
    const call = (el.value || '').trim().toUpperCase();
    if (!call) { el.focus(); flashHint('Whom? Fill in QSO, or press a call in the text'); return; }
    if (typeof window.addQsoLogEntry !== 'function') return;
    window.addQsoLogEntry({
        call, mode: 'JTTY',
        rstSent: ($('jttyRstSent').value || '599').trim(),
        rstRcvd: ($('jttyRstRcvd').value || '599').trim(),
        stx: S.nr,
    });
    S.nr++;
    store('wfJttyNr', String(S.nr));
    $('jttyNr').value = pad3(S.nr);
    renderMacros();
    if (typeof window.openLogModal === 'function') window.openLogModal();
}

// ----------------------------------------------------------------------
// Buttons
// ----------------------------------------------------------------------
function updateState() {
    const el = $('jttyState');
    if (!el) return;
    const tx = S.tx;
    if (tx) {
        const sent = tx.marked, total = tx.over.frames.length, wait = tx.over.pending;
        el.textContent = 'TX ' + sent + '/' + total + (wait ? ' +' + wait : '');
        el.title = sent + ' of ' + total + ' frames sent' + (wait ? ', ' + wait + ' characters waiting' : '');
    } else {
        el.textContent = S.txBusy ? 'TX' : S.ready ? '' : 'LOADING';
        el.title = '';
    }
}
function updateButtons() {
    if (!bar) return;
    $('jttyFilterBtn').classList.toggle('active', S.filter === 'qso');
    $('jttyHoldBtn').classList.toggle('active', S.holdTx);
    $('jttyStopBtn').style.display = S.txBusy ? '' : 'none';
    bar.classList.toggle('jtty-on-air', S.txBusy);
    bar.classList.toggle('jtty-typing', typing());
    const can = mode() === 'USB' && !!S.codec;
    bar.classList.toggle('jtty-no-tx', !can);
    const sendBtn = $('jttySendBtn');
    sendBtn.disabled = !can;
    sendBtn.style.display = S.tx ? 'none' : '';
    const txBtn = $('jttyTxBtn');
    txBtn.disabled = !can || (S.txBusy && !S.tx) || !!(S.tx && S.tx.ending);
    txBtn.classList.toggle('active', !!S.tx);
    txBtn.textContent = S.tx ? (S.tx.ending ? 'ENDING' : 'END') : 'TX';
    txBtn.title = S.tx ? 'End the over once everything typed has gone out (STOP cuts it now)'
        : 'Key the transmitter and send what you type, a word at a time; press again to end the over';
    if (!hintTimer) {
        // one row of a phone's width holds about twenty characters
        const narrow = window.matchMedia && window.matchMedia('(max-width: 600px)').matches;
        $('jttyInput').placeholder = typing() ? (narrow ? 'ON AIR: TYPE, ESC = STOP' : 'ON THE AIR: TYPE, ENTER = END OF MESSAGE, ESC = STOP')
            : S.tx ? 'ENDING...' : (narrow ? 'TYPE, ENTER = SEND' : 'TYPE AND PRESS ENTER TO SEND...');
    }
    updateState();
    placeMarkers();
}

window.JttyPanel = {
    show, hide, toggle, suspend, resume, onModeChange, feedRx,
    visible: () => S.visible,
    open: isOpen,
    send: sendText, stop: stopTx,
    setMarkers,
    bands: JTTY_BANDS,
    stripRange: [STRIP_LO, STRIP_HI],
    get state() { return S; },
};
window.toggleJttyBar = toggle;

if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', build);
else build();
