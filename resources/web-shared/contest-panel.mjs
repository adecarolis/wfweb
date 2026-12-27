// Contest keyer panel — shared by the server build (resources/web/index.html
// via web.qrc) and the standalone build (resources/web-standalone/index.html
// via tools/build-static.sh).
//
// The N1MM Logger+ Entry window: twelve message keys in Run and S&P sets,
// the CALL / SNT / RCVD / EXCH boxes, Enter Sends Message, stacking, repeat
// CQ, the Ctrl+K ad-lib box, PgUp/PgDn speed.  The rig's mode picks the
// keyer behind it: CW / CW-R → the page's CW keyer model (cwKeyer, the one
// the CW bar uses: Icom dot table, 20-byte frames, sidetone), LSB / USB /
// AM / FM → the Piper voice (voice-tts.mjs).  The behaviour lives in
// contest-keyer.mjs (pure, tested under node); this module is the markup,
// the keys, the persistence, the two senders.
//
// Where it shows.  In CW it is not a panel of its own: while a contest is on
// its rows are DOCKED in the CW bar (#cwBar.contest-state), in place of the
// macro grid, the CALL / QSO row and the type-to-send box, so the decoder,
// the tuning strip, WPM, BK-IN, TONE, PADDLE and the transcript stay.  The
// CW bar then opens straight in that layout.  RTTY is the same in the RTTY
// bar (#rttyBar.contest-state): decoder, strip, AFSK and the text stay, the
// keyer sends through the bar's open channel (RttyPanel.contest).  On phone there is no CW bar and
// the same element stands alone at the bottom of the scope (the CONTEST tag
// opens it).  sync() moves it as the mode and the session change.
//
// Editing.  EDIT then a key (or a right click / long press on one) opens the
// page's one message editor (openMacroEditor, the CW bar's) on that key of
// the set on screen; SETUP is the window for what has no key: the voice, the
// clips, the options, a whole message set as text.
//
// What the panel reads off the host page (both index.html provide them):
//   send(cmd)                 command channel (setPTT, enableMic, setCWSpeed, setContestKeyer)
//   cwKeyer, cwSpeed, clampCwSpeed()   the CW keyer model and the rig's keyer speed
//   initDigiTxCtx(), digiTxCtx, digiTxSeq, txAudioReady(), sendTxAudio(frame)
//                             the tagged 0x03 TX audio path FT8/JS8 use
//   activeDigiTxHalt          the host's "abort the TX in flight" slot (Esc,
//                             padlock, panel switches call haltDigiTx())
//   micEnabled, currentMode, currentFreq, vfoAFreq
//   freqToBand(), defaultLogMode(), openLogModal()
//   App.callsign.get(), getMyGrid()
// The contest being worked (its exchange, its callsign, its own log) is the
// active SESSION of contest-log.mjs: the window opens only while there is
// one, keys its callsign and logs into its log, never the station log.
//   closeOtherModes('contest'), resizeCanvases(), tuneUp()/tuneDown()
//   contestKeyerPersist(cfg)  server build only: store the configuration on
//                             the server; without it localStorage is used
// and exposes:
//   window.toggleContestBar(), window.contestKeyerVisible(), window.contestKeyerAdopt(cfg)
import { ContestKeyer, VOICE_KEYS, CUT_STYLES, splitMcLine, joinMcLine, parseMc, formatMc, plainSpoken, clipWord } from '/contest-keyer.mjs';
import { sessions, openSessionForm, setEntryWindow, formListeners } from '/contest-log.mjs';
import { CLIP_KEYS, CLIP_RATE, parseSpoken, assemble, conditionClip, normalize, createServerStore, createIdbStore, isStale, isWordKey, wordKey, clipFileName, decodeWav, phrasePlan, spokenMissing, timeStretch, GAPS } from '/contest-clips.mjs';
import { createClipBench } from '/clip-bench.mjs';

const MARKUP = `
        <div id="contestBar" class="contest-bar mode-contest wf-panel hidden">
            <div class="contest-header wf-panel-header">
                <span class="wf-badge">CONTEST</span>
                <button id="contestTitle" class="contest-pill contest-title" title="The contest being worked and the callsign it is worked under: click to change them"></button>
                <span id="contestKeyerPill" class="contest-pill" title="The keyer follows the rig's mode: CW keyer in CW, voice on phone"></span>
                <button id="contestRunBtn" class="wf-btn" title="Run / Search &amp; Pounce (Alt+U)">RUN</button>
                <button id="contestEsmBtn" class="wf-btn" title="Enter Sends Message (Ctrl+M)">ESM</button>
                <button id="contestRepeatBtn" class="wf-btn" title="Repeat CQ (Alt+R); interval Ctrl+R">RPT</button>
                <div class="contest-rate" title="Speed (PgUp / PgDn, Shift for fine steps): voice rate, or the rig's keyer WPM in CW">
                    <button id="contestRateDown" class="wf-btn sq">−</button>
                    <span class="contest-rate-val" id="contestRateVal">100%</span>
                    <button id="contestRateUp" class="wf-btn sq">+</button>
                </div>
                <span id="contestSerial" class="contest-pill" title="Next serial number (#)">NR 001</span>
                <span id="contestStatus" class="contest-pill">IDLE</span>
                <span class="spacer"></span>
                <button id="contestKbBtn" class="wf-btn" title="Type to send (Ctrl+K)">KBD</button>
                <button id="contestEditBtn" class="wf-btn" title="Edit a message: press EDIT, then the key (or right-click the key)">EDIT</button>
                <button id="contestSetupBtn" class="wf-btn" title="Voice, clips, options, a whole message set as text (Alt+K)">SETUP</button>
                <button id="contestStopBtn" class="wf-btn danger" title="Stop (Esc)">STOP</button>
                <button id="contestCloseBtn" class="wf-btn sq">✕</button>
            </div>
            <div class="contest-keys" id="contestKeys"></div>
            <div class="contest-entry">
                <label>CALL <input id="contestCall" class="wf-field" data-field="call" maxlength="14" autocomplete="off" autocapitalize="characters" spellcheck="false"></label>
                <label>SNT <input id="contestSnt" class="wf-field" data-field="snt" maxlength="3" autocomplete="off"></label>
                <label>RCVD <input id="contestRcvd" class="wf-field" data-field="rcvd" maxlength="3" autocomplete="off"></label>
                <label>EXCH <input id="contestExch" class="wf-field" data-field="exch" maxlength="32" autocomplete="off" autocapitalize="characters" spellcheck="false"></label>
                <span id="contestDupe" class="contest-dupe hidden">DUPE</span>
                <button id="contestLogBtn" class="wf-btn contest-log-btn" title="Log It (Alt+Enter: log without sending)">LOG</button>
                <button id="contestWipeBtn" class="wf-btn" title="Wipe (Alt+W; again to undo)">WIPE</button>
            </div>
            <div class="contest-kb hidden" id="contestRpt">
                <label>REPEAT CQ, seconds after it ends <input id="contestRptInput" class="wf-field" type="number" min="0.5" max="60" step="0.5"></label>
            </div>
            <div class="contest-kb hidden" id="contestKb">
                <input id="contestKbInput" class="wf-field" placeholder="" autocomplete="off" spellcheck="false">
            </div>
            <div class="contest-hint" id="contestHint"></div>
        </div>`;

const EDITOR_MARKUP = `
        <div id="contestEditor" class="contest-editor mode-contest">
            <div class="editor-dialog">
                <div class="editor-title">Contest keyer setup</div>
                <div class="editor-row">
                    <span class="editor-progress" id="contestEdSession"></span>
                    <button id="contestEdSessionBtn" class="wf-btn" type="button" title="Contest, callsign, sent exchange, next serial, Cabrillo header">EDIT CONTEST</button>
                </div>
                <div class="editor-row contest-set-tabs">
                    <button id="contestEdTabCw" class="wf-btn" type="button">CW MESSAGES</button>
                    <button id="contestEdTabVoice" class="wf-btn" type="button">VOICE MESSAGES</button>
                    <button id="contestEdTabRtty" class="wf-btn" type="button">RTTY MESSAGES</button>
                    <button id="contestEdTabClips" class="wf-btn" type="button">CLIPS</button>
                    <span class="editor-progress" id="contestEdSetHint"></span>
                </div>
                <div id="contestEdClipsPane" class="contest-clips-pane hidden">
                    <div class="editor-hint">Calls, reports and serials are spelled from one short clip per word, spliced with fixed gaps, like N1MM's letters files. A default set comes with wfweb and you can record any of them yourself: pick a word, REC, move the two handles if the cut is not right, SAVE. A WORD is a whole word in one clip (your call, 59, CQ): wherever a message says that word, the clip is played instead of spelling it. Stored on the server (standalone: in this browser).</div>
                    <div class="editor-row">
                        <label title="On: one voice, the shipped clips and your recordings; a word without a clip is refused. Off: the Piper voice says everything, calls included."><input id="contestEdClipsOn" type="checkbox"> Speak from clips (one voice)</label>
                        <button id="contestEdRegen" class="wf-btn" type="button" title="Put the default clips back (recorded clips are kept)">RESTORE DEFAULT CLIPS</button>
                        <span class="editor-progress" id="contestEdClipsStatus"></span>
                    </div>
                    <div id="contestClipBench"></div>
                    <div class="editor-row contest-word-row">
                        <span class="contest-clip-head">WORDS</span>
                        <input id="contestWordNew" class="wf-field" maxlength="16" placeholder="K1FM, 59, CQ…" autocomplete="off" autocapitalize="characters" spellcheck="false">
                        <button id="contestWordAdd" class="wf-btn" type="button" title="Put this word on the bench, ready to record">ADD WORD</button>
                    </div>
                    <div class="contest-clip-grid words" id="contestWordGrid"></div>
                    <div class="contest-clip-head">LETTERS AND DIGITS</div>
                    <div class="contest-clip-grid" id="contestClipGrid"></div>
                </div>
                <div class="editor-hint">A whole message set as text (one key at a time: EDIT in the window, then the key). One message per line, <code>Label,text</code>: twelve Run keys, then twelve S&amp;P keys (N1MM .mc format — paste yours, one file per mode).
                    Macros: <code>*</code>/<code>{MYCALL}</code> my call · <code>!</code> his call · <code>#</code> serial · <code>{EXCH}</code> sent exchange ·
                    <code>{SENTRST}</code> <code>{SENTRSTCUT}</code> · <code>{GRID}</code> · <code>{LOG}</code> <code>{WIPE}</code> <code>{RUN}</code> <code>{S&amp;P}</code> <code>{F1}</code>…<code>{F12}</code> <code>{TX}</code>.
                    Voice: callsigns in phonetics, digit groups digit by digit, <code>[brackets]</code> spell a word, CW abbreviations (<code>cq tu agn? nr?</code>) spoken as phone operators say them.
                    Keys: F1–F11 (on a Mac hold Fn, or make them standard function keys), Shift+F for the other set, Alt+U Run/S&amp;P, Ctrl+M ESM, Alt+R / Ctrl+R repeat CQ, PgUp/PgDn speed, Ctrl+G cut numbers, Ctrl+K type to send, Alt+W wipe (Alt+Shift+W hard), Esc stop.</div>
                <textarea id="contestEdMc" spellcheck="false"></textarea>
                <div class="editor-warn" id="contestEdWarn"></div>
                <div class="editor-row">
                    <label>CUT NUMBERS <select id="contestEdCut" class="wf-field"><option value="none">off</option><option value="T">0 → T</option><option value="TN">0 → T, 9 → N</option><option value="ATN">0 → T, 9 → N, 1 → A</option></select></label>
                    <label>REPEAT <input id="contestEdRepeat" class="wf-field" type="number" min="0.5" max="60" step="0.5"> s</label>
                    <label>NUMBERS (voice) <select id="contestEdNumbers" class="wf-field"><option value="digits">digit by digit</option><option value="natural">natural</option></select></label>
                </div>
                <div class="editor-row">
                    <label><input id="contestEdEsm" type="checkbox"> Enter sends message</label>
                    <label><input id="contestEdBigGun" type="checkbox"> Big Gun S&amp;P (my call once, then exchange)</label>
                    <label><input id="contestEdWorkDupes" type="checkbox"> Work dupes when running</label>
                </div>
                <div class="editor-row">
                    <label>VOICE <select id="contestEdVoice" class="wf-field"></select></label>
                    <button id="contestEdVoiceList" class="wf-btn" title="Fetch the Piper voice catalog">LIST VOICES</button>
                    <button id="contestEdVoiceTest" class="wf-btn" title="Speak a test phrase in the browser only">TEST</button>
                    <label>TX LEVEL <input id="contestEdLevel" type="range" min="5" max="100" step="5"></label>
                    <span class="editor-progress" id="contestEdProgress"></span>
                </div>
                <div class="editor-row">
                    <label style="flex:1">VOICE URL <input id="contestEdVoiceUrl" class="wf-field" placeholder="default: huggingface.co/rhasspy/piper-voices"></label>
                </div>
                <div class="editor-buttons">
                    <button id="contestEdSave" class="wf-btn active">SAVE</button>
                    <button id="contestEdDefaults" class="wf-btn">DEFAULT MESSAGES</button>
                    <button id="contestEdCancel" class="wf-btn">CANCEL</button>
                </div>
            </div>
        </div>`;

const VOICE_MODE_RE = /^(LSB|USB|AM|FM|WFM|SSB)(-D)?$/;
const CW_MODE_RE = /^CW(-R)?$/;
const RTTY_MODE_RE = /^RTTY(-R)?$/;
const LEAD_SILENCE_MS = 200;      // before the first word: PTT keys, the rig's TX settles
const PTT_AFTER_CHUNKS = 9;       // ≈ 100 ms of audio buffered before PTT, like FT8
const DRAIN_MS = 300;             // PTT off this long after the last sample was sent
const MONITOR_GAIN = 0.08;        // local playback of what goes out
const CHUNK = 512;
const TX_WATCHDOG_MS = 1500;      // first pacer chunk must arrive within this

const host = (name) => (typeof window[name] === 'function' ? window[name] : null);
const $ = (id) => document.getElementById(id);

// Which keyer the rig's mode calls for.
// The RTTY bar open (AFSK puts the rig on LSB) or hidden under an overlay
// (it comes back) is RTTY, whatever the rig's mode says.
function rttyBarOn() { const r = window.RttyPanel; return !!(r && (r.visible() || (r.state && r.state.suspended))); }
function keyerForMode(mode) {
    const m = String(mode || '');
    // The JTTY bar has the rig on USB and sends its own text: the voice
    // keyer must not answer there (a JTTY keyer is not written yet).
    if (window.JttyPanel && window.JttyPanel.open()) return null;
    if (CW_MODE_RE.test(m)) return 'cw';
    if (RTTY_MODE_RE.test(m) || rttyBarOn()) return 'rtty';
    if (VOICE_MODE_RE.test(m)) return 'voice';
    return null;
}

// The TX AudioContext must be created (and resumed) inside a user gesture:
// a context made later, after the asynchronous synthesis, stays suspended
// under the browser's autoplay policy and the pacer never runs — the server
// then sees the mod input switch but not one audio frame.  Called from every
// key press and click on the panel, like FT8 does from its buttons.
function armTxCtx() {
    const init = host('initDigiTxCtx'); if (init) init();
    const ctx = window.digiTxCtx;
    if (ctx && ctx.state === 'suspended') ctx.resume().catch(() => {});
}

// ---------------------------------------------------------------------------
// Voice TX streamer: one PTT across a whole stack of messages
// ---------------------------------------------------------------------------
// A persistent AudioWorklet pacer in the host's TX AudioContext.  Each
// buffer posted to it comes back as 512-sample int16 chunks at the hardware
// clock rate, tagged 0x01 (modem audio) so the server's and the standalone
// transport's single-writer rule mutes the live mic while the keyer speaks.
// While a transmission is open and nothing is queued the pacer keeps posting
// silence, so the tagged stream never pauses between stacked messages.
const PACER_CODE = `
class ContestPacer extends AudioWorkletProcessor {
  constructor() {
    super();
    this.buf = null; this.pos = 0; this.acc = 0; this.keep = false; this.pending = [];
    this.port.onmessage = (e) => {
      if (e.data === 'keep-on') { this.keep = true; return; }
      if (e.data === 'keep-off') { this.keep = false; return; }
      if (e.data === 'flush') { this.buf = null; this.pending = []; return; }
      this.pending.push(new Float32Array(e.data));
    };
  }
  emit(f32) {
    const i16 = new Int16Array(f32.length);
    for (let k = 0; k < f32.length; k++) { const v = f32[k] < -1 ? -1 : f32[k] > 1 ? 1 : f32[k]; i16[k] = (v < 0 ? v * 32768 : v * 32767) | 0; }
    this.port.postMessage(i16.buffer, [i16.buffer]);
  }
  process(inputs, outputs) {
    const out = outputs[0] && outputs[0][0];
    const Q = out ? out.length : 128;
    if (out) for (let z = 0; z < Q; z++) out[z] = 0;
    if (!this.buf && this.pending.length) { this.buf = this.pending.shift(); this.pos = 0; this.acc = 0; }
    if (!this.buf) {
      if (this.keep) { this.idle = (this.idle || 0) + Q; if (this.idle >= ${CHUNK}) { this.emit(new Float32Array(this.idle)); this.idle = 0; } }
      return true;
    }
    this.idle = 0;
    const end = Math.min(this.pos + Q, this.buf.length);
    if (out) for (let i = 0, j = this.pos; j < end; i++, j++) out[i] = this.buf[j];
    this.pos = end;
    const done = this.pos >= this.buf.length;
    if ((this.pos - this.acc) >= ${CHUNK} || done) { this.emit(this.buf.subarray(this.acc, this.pos)); this.acc = this.pos; }
    if (done) { this.buf = null; this.port.postMessage('done'); }
    return true;
  }
}
registerProcessor('contest-pacer', ContestPacer);`;

const pacerReady = new WeakSet();   // AudioContexts with 'contest-pacer' registered

class VoiceTx {
    constructor(panel) {
        this.panel = panel;
        this.node = null; this.sink = null; this.ctx = null;
        this.open = false; this.pttOn = false; this.chunks = 0; this.seq = 0;
        this.micWasOn = false; this.resolve = null; this.endTimer = null;
        this.monitor = null; this.start = null; this.gain = 0.5; this.watchdog = null;
        this.haltFn = () => this.panel.keyer.stop();
    }
    _ctx() {
        const init = host('initDigiTxCtx'); if (init) init();
        this.ctx = window.digiTxCtx || null;
        return !!(this.ctx && this.ctx.state !== 'closed');
    }
    async _ensureNode() {
        if (!pacerReady.has(this.ctx)) {
            const url = URL.createObjectURL(new Blob([PACER_CODE], { type: 'application/javascript' }));
            try { await this.ctx.audioWorklet.addModule(url); } finally { URL.revokeObjectURL(url); }
            pacerReady.add(this.ctx);
        }
        if (this.node) return;
        this.node = new AudioWorkletNode(this.ctx, 'contest-pacer', { outputChannelCount: [1] });
        this.sink = this.ctx.createAnalyser();        // keeps the graph running without speakers
        this.node.connect(this.sink);
        this.node.port.onmessage = (e) => {
            if (e.data === 'done') { const r = this.resolve; this.resolve = null; if (r) r(); return; }
            this._chunk(e.data);
        };
        this.node.port.postMessage('keep-on');
    }
    _fail(status, why) {
        this.panel.setStatus(status, 'warn');
        if (why) this.panel.warn(why);
        setTimeout(() => this.panel.keyer.stop(), 0);
    }
    begin() {
        const ready = host('txAudioReady');
        if (ready && !ready()) { this._fail('NO TX'); return; }
        if (!VOICE_MODE_RE.test(String(window.currentMode || ''))) { this._fail('VOICE MODES ONLY'); return; }
        if (!this._ctx()) { this._fail('NO AUDIO CTX'); return; }
        if (this.ctx.state !== 'running') {
            // Not armed by a gesture (see armTxCtx): a suspended context would
            // key nothing.  Say so instead of switching the mod input for nothing.
            this.ctx.resume().catch(() => {});
            if (this.ctx.state !== 'running') { this._fail('TAP TO ARM AUDIO', 'TX AudioContext is ' + this.ctx.state + ' — press a key or tap the panel first'); return; }
        }
        // Mod input → USB / LAN, like TUNE and FT8.  Not a `digital` key: this
        // is speech, and the rig's COMP and TX filter are meant for it.
        // Shared Station: send() answers false when this role, or the seat,
        // does not allow it (and says why): nothing is streamed then.
        const send = host('send');
        if (send && send({ cmd: 'enableMic', value: true }) === false) { this._fail('TX REFUSED'); return; }
        if (this.endTimer) { clearTimeout(this.endTimer); this.endTimer = null; }   // back to back: PTT never dropped
        else { this.micWasOn = !!window.micEnabled; this.chunks = 0; this.pttOn = false; }
        this.open = true;
        this.seq = (window.digiTxSeq | 0);
        window.activeDigiTxHalt = this.haltFn;
        this.start = this._ensureNode().then(() => this._post(new Float32Array(Math.round(this.ctx.sampleRate * LEAD_SILENCE_MS / 1000))));
        this.start.catch((e) => { this.panel.warn('TX audio: ' + (e && e.message || e)); this.panel.keyer.stop(); });
        // Watchdog: the pacer must deliver its first chunk within a moment.  A
        // context the browser suspended (autoplay policy, backgrounded tab,
        // Safari interruption) never does; stop and say so rather than hold
        // the mod input on USB with nothing going out.
        const chunksAtStart = this.chunks;
        if (this.watchdog) clearTimeout(this.watchdog);
        this.watchdog = setTimeout(() => {
            this.watchdog = null;
            if (!this.open || this.chunks > chunksAtStart) return;
            const st = this.ctx ? this.ctx.state : 'none';
            this.panel.warn('no TX audio produced in ' + TX_WATCHDOG_MS + ' ms (AudioContext ' + st + ', worklet ' + (this.node ? 'up' : 'missing') + ')');
            this.panel.setStatus(st === 'running' ? 'NO TX AUDIO' : 'AUDIO ' + st.toUpperCase(), 'warn');
            this.panel.keyer.stop();
        }, TX_WATCHDOG_MS);
        clientLog('begin: ctx ' + this.ctx.state + ' @' + this.ctx.sampleRate + ', mic ' + (this.micWasOn ? 'on' : 'off') + ', mode ' + window.currentMode);
        this.panel.setStatus('TX', 'tx');
    }
    _post(f32) {
        return new Promise((resolve) => {
            if (!this.node || !this.open) { resolve(); return; }
            this.resolve = resolve;
            this.node.port.postMessage(f32.buffer, [f32.buffer]);
        });
    }
    _upsample(pcm12k) {
        const rate = this.ctx.sampleRate, ratio = rate / 12000;
        const out = new Float32Array(Math.floor(pcm12k.length * ratio));
        for (let i = 0; i < out.length; i++) {
            const p = i / ratio, k = Math.floor(p), f = p - k;
            const a = pcm12k[k] || 0, b = pcm12k[Math.min(k + 1, pcm12k.length - 1)] || 0;
            out[i] = a + f * (b - a);
        }
        return out;
    }
    play(pcm12k) {
        return this.start.then(() => {
            if (!this.open) return;
            const f32 = this._upsample(pcm12k);
            this._monitor(f32);
            return this._post(f32);
        });
    }
    gap(ms) {
        return this.start.then(() => this.open ? this._post(new Float32Array(Math.round(this.ctx.sampleRate * ms / 1000))) : undefined);
    }
    _monitor(f32) {
        try {
            if (this.ctx.state !== 'running') return;
            const buf = this.ctx.createBuffer(1, f32.length, this.ctx.sampleRate);
            buf.copyToChannel(f32, 0);
            const src = this.ctx.createBufferSource(); src.buffer = buf;
            const g = this.ctx.createGain(); g.gain.value = MONITOR_GAIN;
            src.connect(g); g.connect(this.ctx.destination);
            src.onended = () => { if (this.monitor === src) this.monitor = null; };
            if (this.monitor) { try { this.monitor.stop(); } catch (e) {} }
            this.monitor = src; src.start();
        } catch (e) { /* monitor only */ }
    }
    _chunk(i16buf) {
        if (!this.open && !this.pttOn) return;
        const sendTx = host('sendTxAudio'); if (!sendTx) return;
        const samples = new Int16Array(i16buf);
        if (this.gain !== 1) for (let g = 0; g < samples.length; g++) samples[g] = (samples[g] * this.gain) | 0;
        const frame = new ArrayBuffer(6 + samples.byteLength);
        const dv = new DataView(frame);
        dv.setUint8(0, 0x03); dv.setUint8(1, 0x01);            // modem-tagged TX audio
        dv.setUint16(2, (this.seq++) & 0xFFFF, true);
        dv.setUint16(4, 0, true);
        new Uint8Array(frame, 6).set(new Uint8Array(samples.buffer));
        sendTx(frame);
        window.digiTxSeq = this.seq;
        this.chunks++;
        if (this.chunks === 1 && this.watchdog) { clearTimeout(this.watchdog); this.watchdog = null; }
        if (this.chunks === PTT_AFTER_CHUNKS && !this.pttOn) this._ptt(true);
    }
    _ptt(on) {
        if (this.pttOn === on) return;
        this.pttOn = on;
        const send = host('send'); if (send) send({ cmd: 'setPTT', value: on });
    }
    end() {
        this.open = false;
        this.endTimer = setTimeout(() => { this.endTimer = null; this._teardown(); }, DRAIN_MS);
        this.panel.setStatus('IDLE');
    }
    hold() { this.panel.setStatus('TX HOLD', 'tx'); }
    stop() {
        this.open = false;
        if (this.endTimer) { clearTimeout(this.endTimer); this.endTimer = null; }
        if (this.monitor) { try { this.monitor.stop(); } catch (e) {} this.monitor = null; }
        if (this.node) { try { this.node.port.postMessage('flush'); } catch (e) {} }
        const r = this.resolve; this.resolve = null; if (r) r();
        this._teardown();
        this.panel.setStatus('IDLE');
    }
    _teardown() {
        if (this.watchdog) { clearTimeout(this.watchdog); this.watchdog = null; }
        if (this.pttOn) this._ptt(false);
        clientLog('end: ' + this.chunks + ' chunks sent');
        if (this.node) { try { this.node.port.postMessage('keep-off'); this.node.port.onmessage = null; this.node.disconnect(); } catch (e) {} this.node = null; this.sink = null; }
        const send = host('send');
        if (send && !this.micWasOn && !window.micEnabled) send({ cmd: 'enableMic', value: false });
        if (window.activeDigiTxHalt === this.haltFn) window.activeDigiTxHalt = null;
        this.chunks = 0;
    }
}

// ---------------------------------------------------------------------------
// CW sender: the page's cwKeyer (WfCwKeyer), the same instance the CW bar
// drives, so its timing model, sidetone, transcript and the rig's keyer
// buffer pacing are all reused.  The rig keys itself (break-in).
// ---------------------------------------------------------------------------
class CwSender {
    constructor(panel) { this.panel = panel; this.timer = null; this.resolve = null; this.held = false; }
    _keyer() { return window.cwKeyer || null; }
    send(text) {
        return new Promise((resolve) => {
            const k = this._keyer();
            if (!k) { this.panel.setStatus('NO CW KEYER', 'warn'); resolve(); return; }
            if (txRefused('sendCW')) { this.panel.setStatus('TX REFUSED', 'warn'); setTimeout(() => this.panel.keyer.stop(), 0); resolve(); return; }
            const n = k.sendText(text + ' ');
            if (!n) { resolve(); return; }
            // Done when the model's clock reaches the end of what was queued.
            const endWall = k.base + k.nextTime;
            const wait = Math.max(0, endWall - Date.now()) + 20;
            this.resolve = resolve;
            this.panel.setStatus('CW', 'tx');
            this.timer = setTimeout(() => { this.timer = null; const r = this.resolve; this.resolve = null; if (r) r(); if (!this.held) this.panel.setStatus('IDLE'); }, wait);
        });
    }
    stop() {
        if (this.timer) { clearTimeout(this.timer); this.timer = null; }
        const r = this.resolve; this.resolve = null; if (r) r();
        const k = this._keyer(); if (k) k.cut();
        if (this.held) { this.held = false; const send = host('send'); if (send) send({ cmd: 'setPTT', value: false }); }
        this.panel.setStatus('IDLE');
    }
    hold() {
        const send = host('send');
        if (send && send({ cmd: 'setPTT', value: true }) === false) { this.panel.setStatus('TX REFUSED', 'warn'); return; }
        this.held = true;
        this.panel.setStatus('TX HOLD', 'tx');
    }
    wpm() { return Number(window.cwSpeed) || 20; }
    setWpm(n) {
        const clamp = host('clampCwSpeed');
        const wpm = clamp ? clamp(Math.round(n)) : Math.max(6, Math.min(48, Math.round(n)));
        window.cwSpeed = wpm;
        const inp = $('cwSpeedInput'); if (inp) inp.value = wpm;
        const send = host('send'); if (send) send({ cmd: 'setCWSpeed', wpm });
    }
    // Ctrl+K in CW: characters go to the rig as typed (the CW bar's CHR mode).
    typed(chars) { const k = this._keyer(); if (k && chars && !txRefused('sendCW')) k.sendText(chars); }
    backspace() { const k = this._keyer(); return !!(k && k.backspace()); }
}

// RTTY: the RTTY bar's open channel (rtty-panel.js, RttyPanel.contest).  A
// message is done when its last character is in the audio, so a stack goes
// out as one over; the bar ends the over a moment after the last one.
class RttySender {
    constructor(panel) { this.panel = panel; this.held = false; }
    _api() { return (window.RttyPanel && window.RttyPanel.contest) || null; }
    async send(text) {
        const r = this._api();
        if (!r) { this.panel.setStatus('NO RTTY BAR', 'warn'); return; }
        if (txRefused('setPTT')) { this.panel.setStatus('TX REFUSED', 'warn'); setTimeout(() => this.panel.keyer.stop(), 0); return; }
        this.panel.setStatus('RTTY', 'tx');
        const ok = await r.send(text);
        if (!ok) { this.panel.setStatus('NOT SENT', 'warn'); setTimeout(() => this.panel.keyer.stop(), 0); return; }
        if (!this.held) this.panel.setStatus('IDLE');
    }
    stop() {
        this.held = false; this.typing = false;
        const r = this._api(); if (r) r.stop();
        this.panel.setStatus('IDLE');
    }
    // The Ctrl+K box: typed characters straight into the channel (CW's CHR).
    typed(chars) { const r = this._api(); if (r && chars && !txRefused('setPTT') && r.type(chars)) { this.typing = true; this.panel.setStatus('RTTY', 'tx'); } }
    backspace() { const r = this._api(); return !!(r && r.backspace()); }
    release() { const r = this._api(); this.held = false; if (r && this.typing) r.release(); this.typing = false; }
    hold() {
        const r = this._api();
        if (!r || txRefused('setPTT') || !r.hold()) { this.panel.setStatus('TX REFUSED', 'warn'); return; }
        this.held = true;
        this.panel.setStatus('TX HOLD', 'tx');
    }
}

// ---------------------------------------------------------------------------
// Panel
// ---------------------------------------------------------------------------
const P = {
    visible: false, docked: null, dockShown: false, editMode: false, keyer: null, tx: null, cw: null, bar: null,
    tts: null, ttsMod: null, loadedVoice: null, loading: null, voiceList: null, cachedList: null,
    shift: false, status: 'IDLE', statusKind: '', longPress: null, lastState: null, serverStore: false,
    kind: null, modeTimer: null, kbLast: '', edTab: 'voice', edStash: {},
    store: null, genBusy: new Map(), genAll: null, bench: null, newWords: null, clipCache: new Map()
};

// Shared Station (server build): would the page refuse this command for the
// role or the seat?  Asked before the CW keyer model is started, which would
// otherwise sound and show a message the rig never keys; the empty command
// handed to send() is refused there and puts the reason on screen.
function txRefused(cmd) {
    const refused = host('sendRefused');
    if (!refused || !refused(cmd)) return false;
    const send = host('send'); if (send) send({ cmd, text: '' });
    return true;
}

function warn(msg) { console.warn('[CONTEST] ' + msg); clientLog('warn: ' + msg); }
// Breadcrumbs into the server log (server build only): the operator's
// browser is often a phone or a Mac on the LAN whose console nobody sees.
function clientLog(text) {
    if (!P.serverStore) return;
    const send = host('sendQuiet') || host('send'); if (send) send({ cmd: 'clientLog', text: 'contest: ' + text });
}

function setStatus(text, kind) {
    P.status = text; P.statusKind = kind || '';
    const el = $('contestStatus'); if (!el) return;
    el.textContent = text;
    el.className = 'contest-pill' + (kind ? ' ' + kind : '');
}

// ---- persistence ------------------------------------------------------------
function loadLocal() {
    try { const s = localStorage.getItem('wfContestKeyer'); return s ? JSON.parse(s) : null; } catch (e) { return null; }
}
// `auto`: not the operator's doing (a server with no set adopting this page's
// defaults), so a page that may not store it stays silent about it.
function persist(cfg, auto) {
    const f = host('contestKeyerPersist');
    if (f) { f(cfg, auto === true); return; }
    try { localStorage.setItem('wfContestKeyer', JSON.stringify(cfg)); } catch (e) {}
}
function loadLevel() { const v = parseFloat(localStorage.getItem('wfContestTxLevel')); return isFinite(v) ? v : 0.5; }

// ---- Piper bridge ------------------------------------------------------------
async function ttsModule() {
    if (!P.ttsMod) P.ttsMod = await import('/voice-tts.mjs');
    return P.ttsMod;
}
async function ensureTts() {
    const cfg = P.keyer.getConfig();
    if (!P.tts) {
        const m = await ttsModule();
        P.tts = m.createVoiceTts({ baseUrl: cfg.voiceUrl || undefined });
    } else if (P.tts.setBaseUrl) P.tts.setBaseUrl(cfg.voiceUrl || undefined);
    if (P.loadedVoice !== cfg.voiceName) {
        if (!P.loading || P.loading.voice !== cfg.voiceName) {
            const voice = cfg.voiceName;
            const p = P.tts.loadVoice(voice, (pr) => {
                const pct = pr && pr.total ? Math.round(100 * pr.loaded / pr.total) : null;
                setStatus(pct === null ? 'LOADING VOICE' : 'VOICE ' + pct + '%', 'busy');
                const ep = $('contestEdProgress'); if (ep) ep.textContent = pct === null ? 'loading…' : pct + '%';
            }).then(() => { P.loadedVoice = voice; P.loading = null; setStatus('IDLE'); const ep = $('contestEdProgress'); if (ep) ep.textContent = 'ready'; })
              .catch((e) => { P.loading = null; setStatus('NO VOICE', 'warn'); throw e; });
            P.loading = { voice, p };
        }
        await P.loading.p;
    }
    return P.tts;
}
// The keyer hands over the marked voice form: free text goes to Piper, the
// clip groups (calls, reports, serials) are spliced from the library; with
// clips off, or for a text without groups, the plain words go to Piper as
// one utterance.  The rate applies to the TTS pieces; a clip plays as
// recorded.
// The keyer prefetches at enqueue and asks again at send time; one
// in-flight synthesis per phrase serves both (the engine's own cache only
// holds finished results).
const inflight = new Map();
function synth(marked, ratePct) {
    const cfg = P.keyer.getConfig();
    const key = (cfg.voiceName || '') + '|' + ratePct + '|' + (cfg.clips === false ? 'plain|' : 'clips|') + marked;
    if (inflight.has(key)) return inflight.get(key);
    const job = synthOnce(marked, ratePct).finally(() => inflight.delete(key));
    inflight.set(key, job);
    return job;
}
async function synthOnce(marked, ratePct) {
    const cfg = P.keyer.getConfig();
    const rate = ratePct / 100;
    if (P.statusKind !== 'tx') setStatus('SYNTH', 'busy');
    try {
        const segs = parseSpoken(marked);
        if (cfg.clips === false) return await (await ensureTts()).synth(plainSpoken(marked, P.keyer.lang), { rate });
        const cacheKey = cfg.voiceName + '|' + rate + '|' + marked;
        const hit = P.clipCache.get(cacheKey);
        if (hit) return hit;
        // The voice is asked for only by the pieces that need it: a message
        // made of recorded words and letters goes out with no voice model
        // loaded at all.  The text pieces are brought to the clips' level, so
        // a spelled call does not jump out of the sentence.
        // The speed control on clips: stretched in time, the pitch kept
        // (timeStretch).  The one voice is all clips, so the whole message is
        // stretched, gaps included; next to a Piper voice, which takes the
        // rate itself, the clips and the gaps between them are.
        const whole = strict();
        const fit = (p) => (whole || !p || !p.length) ? p : timeStretch(p, rate);
        const gaps = {}; for (const g in GAPS) gaps[g] = whole ? GAPS[g] : Math.round(GAPS[g] / rate);
        let pcm = await assemble(segs, {
            gaps,
            tts: async (t) => {
                const pcm = await stockPhrase(t);
                if (pcm) return pcm;
                if (strict()) throw noClip(spokenMissing(t, await loadPhrases()));     // never half one voice, half the other
                return normalize(await (await ensureTts()).synth(t, { rate }));
            },
            clip: async (k) => fit(await clipFor(k)),
            word: async (k) => fit(await P.store.get(k).catch(() => null))      // a word recorded whole; without it the splicer says seg.tts
        });
        if (whole) pcm = timeStretch(pcm, rate);
        if (P.clipCache.size > 48) P.clipCache.delete(P.clipCache.keys().next().value);
        P.clipCache.set(cacheKey, pcm);
        return pcm;
    } catch (e) {
        if (e && e.noClip) setStatus('NO CLIP: ' + e.noClip.join(' '), 'warn');
        throw e;
    } finally { if (P.statusKind === 'busy') setStatus(P.tx && (P.tx.open || P.tx.pttOn) ? 'TX' : 'IDLE', P.tx && (P.tx.open || P.tx.pttOn) ? 'tx' : ''); }
}
// One voice per station.  With clips on and the shipped English set, the
// station speaks in that voice alone: letters, digits, the shipped phrases
// and vocabulary, and the words the operator recorded.  A message with a
// word that has no clip is not handed to the Piper voice (two voices in one
// contest confuse the other end): the editor names the word and refuses
// the message, the key is marked, and pressed anyway it is not sent (NO
// CLIP in the status).  With clips off the Piper voice says everything,
// calls included, as one sentence.  Another language has no shipped set and
// is the Piper voice's throughout.
function strict() { return P.keyer.getConfig().clips !== false && stockLetters(); }
function loadPhrases() {
    if (!P.phrases) P.phrases = fetch('/contest-letters/phrases.json').then(r => r.ok ? r.json() : null).catch(() => null).then(t => { P.phraseTable = t; if (P.keyer && P.lastState) render(P.lastState); return t; });
    return P.phrases;
}
function noClip(words) { const e = new Error('no clip for ' + words.join(', ')); e.noClip = words; return e; }
// The words of a marked message the strict voice cannot say ([] = none, or
// not strict, or the table is not in yet: the send path checks again).
function unsayable(marked) { return strict() && P.phraseTable ? spokenMissing(marked, P.phraseTable) : []; }
const NO_CLIP_HELP = 'This voice only says words it has a clip for: change the wording, record the word (SETUP > CLIPS > ADD WORD), or untick "Speak from clips" there to let the Piper voice say everything.';
// Get the voice ready: the strict one needs no model at all.
function warmVoice() {
    if (strict()) { loadPhrases().then(() => generateAll()).catch(() => {}); return; }
    ensureTts().then(prewarm).catch(() => {});
}
function prewarm() {
    if (P.kind !== 'voice' || !P.tts || P.loadedVoice !== P.keyer.getConfig().voiceName) return;
    const texts = [];
    const clipsOn = P.keyer.getConfig().clips !== false;
    for (let n = 1; n <= 4; n++) {
        const m = P.keyer.keyMarked(n, false, 'voice'); if (!m) continue;
        if (clipsOn) parseSpoken(m).forEach(sg => { if (sg.tts && !sg.word) texts.push(sg.tts); });
        else texts.push(plainSpoken(m, P.keyer.lang));
    }
    const rate = P.keyer.getConfig().rate / 100;
    if (P.tts.warm) P.tts.warm(texts, { rate }); else texts.forEach(t => P.tts.synth(t, { rate }).catch(() => {}));
    if (clipsOn) generateAll();
}

// ---- clip library -------------------------------------------------------------------
// One clip per word.  A missing clip, or a voice-generated one from another
// voice, is made on the spot: the word alone through Piper, trimmed and
// normalised, stored for everyone.  A recorded clip (source mic) is never
// replaced by generation.
// A generated clip is stamped with the voice and the way it was made, so a
// better recipe replaces the library by itself (isStale).
const CLIP_GEN = '#4', STOCK_LETTERS = 'letters-2';
function stockLetters() { return (P.keyer.lang || 'en') === 'en'; }
function voiceTag() { return stockLetters() ? STOCK_LETTERS : (P.keyer.getConfig().voiceName || '') + CLIP_GEN; }
function clipIndex() { return P.store && P.store._lastIndex ? P.store._lastIndex : {}; }
async function clipFor(key) {
    const ix = await P.store.index();
    if (ix[key] && !isStale(ix[key], voiceTag())) { const pcm = await P.store.get(key); if (pcm && pcm.length) return pcm; }
    return generateClip(key);
}
// Free text in the voice of the letters: the wording of the default
// messages ("CQ contest", "thanks", "again?") is shipped as whole phrases,
// and other text is spliced from a shipped vocabulary of contest words
// when every word of it is there (phrasePlan); only text with a word
// outside it is the Piper voice's.
function stockPhrase(text) {
    if (!stockLetters()) return Promise.resolve(null);
    if (!P.phrasePcm) P.phrasePcm = new Map();
    const load = async (file) => {
        if (!P.phrasePcm.has(file)) {
            const r = await fetch('/contest-letters/' + file);
            if (!r.ok) throw new Error('HTTP ' + r.status);
            P.phrasePcm.set(file, conditionClip(decodeWav(await r.arrayBuffer()).pcm, CLIP_RATE));
        }
        return P.phrasePcm.get(file);
    };
    return loadPhrases().then(async (table) => {
        const plan = phrasePlan(text, table);
        if (!plan) return null;
        const parts = await Promise.all(plan.map(p => load(p.file)));
        let n = 0;
        parts.forEach((pcm, i) => { n += pcm.length + Math.round(plan[i].gapMs * CLIP_RATE / 1000); });
        const out = new Float32Array(n);
        let at = 0;
        parts.forEach((pcm, i) => { out.set(pcm, at); at += pcm.length + Math.round(plan[i].gapMs * CLIP_RATE / 1000); });
        return out;
    }).catch(() => null);
}
// The default clip of a word.  English: the letters set shipped with wfweb
// (contest-letters/, made once by tools/build-contest-letters.py with a
// model that can say a word on its own).  The Piper voice cannot: "Mike."
// came out in 170 to 335 ms and was heard as "Life", stretched or cut out of
// a sentence it was no better (a local Whisper read 30 of the 52 words
// back, 2026-12-06).  Other languages have no shipped set and still get the
// voice's own word.
function generateClip(key) {
    if (P.genBusy.has(key)) return P.genBusy.get(key);
    const voice = voiceTag();
    const job = (async () => {
        let raw;
        if (stockLetters()) {
            const r = await fetch('/contest-letters/' + clipFileName(key) + '.wav');
            if (!r.ok) throw new Error('default clip ' + key + ': HTTP ' + r.status);
            raw = decodeWav(await r.arrayBuffer()).pcm;
        } else {
            raw = await (await ensureTts()).synth(clipWord(key, P.keyer.lang) + '.', { rate: 1 });
        }
        const pcm = conditionClip(raw, CLIP_RATE);
        if (!pcm.length) throw new Error('empty clip for ' + key);
        await P.store.put(key, pcm, { source: 'tts', voice });
        P.clipCache.clear();
        return pcm;
    })().finally(() => P.genBusy.delete(key));
    P.genBusy.set(key, job);
    return job;
}
// Fill the whole library in the background, one word at a time, yielding
// to the keyer whenever it is sending.
function generateAll(force) {
    if (P.genAll) return P.genAll;
    P.genAll = (async () => {
        try {
            const voice = voiceTag();
            let made = 0, todo = [];
            const ix = await P.store.index();
            for (const k of CLIP_KEYS) if (force ? (!ix[k] || ix[k].source === 'tts') : (!ix[k] || isStale(ix[k], voice))) todo.push(k);
            for (let i = 0; i < todo.length; i++) {
                if (!P.visible && !$('contestEditor').classList.contains('visible')) break;
                while (P.lastState && P.lastState.sending) await new Promise(r => setTimeout(r, 200));
                try { await generateClip(todo[i]); made++; } catch (e) { warn('clip ' + todo[i] + ': ' + (e && e.message || e)); }
                clipsStatus('default clips ' + (i + 1) + '/' + todo.length);
                renderClipGrid();
            }
            if (todo.length) clipsStatus(made + ' default clips');
        } finally { P.genAll = null; }
    })();
    return P.genAll;
}
function clipsStatus(text) { const el = $('contestEdClipsStatus'); if (el) el.textContent = text; }

// Local playback of a clip or an assembled phrase (not on the air): through
// the bench's audio session when the CLIPS tab has one, so a ▶ opens no
// sound device of its own.
function playLocal(pcm) {
    if (P.bench && $('contestEditor').classList.contains('visible') && P.edTab === 'clips') { P.bench.playPcm(pcm); return; }
    try {
        const ctx = new (window.AudioContext || window.webkitAudioContext)();
        const buf = ctx.createBuffer(1, pcm.length, CLIP_RATE); buf.copyToChannel(pcm, 0);
        const src = ctx.createBufferSource(); src.buffer = buf; src.connect(ctx.destination);
        src.onended = () => ctx.close(); src.start();
    } catch (e) { warn('playback: ' + (e && e.message || e)); }
}

// ---- the clip bench: record, trim, save (clip-bench.mjs) --------------------------------
// A tile puts its word on the bench; the bench hands the finished clip back.
// The words on screen: every recorded word clip, plus the ones added with
// ADD WORD and not recorded yet.
function wordKeys() {
    const set = new Set(P.newWords || []);
    for (const k of Object.keys(clipIndex())) if (isWordKey(k)) set.add(k);
    return Array.from(set).sort();
}
function clipLabel(key) { return isWordKey(key) ? key : clipWord(key, P.keyer.lang); }
function clipInfo(meta) { return meta ? (meta.source === 'mic' ? 'mic' : 'default') + ' \u00b7 ' + (meta.ms || 0) + ' ms' : 'no clip yet'; }
function ensureBench() {
    if (P.bench) return P.bench;
    P.bench = createClipBench({
        root: $('contestClipBench'),
        host: {
            micStream: () => window.micStream || null,
            acquireMic: typeof window.acquireMic === 'function' ? () => window.acquireMic() : null,
            setRxHold: (on) => { if (typeof window.setRxHold === 'function') window.setRxHold(on); }
        },
        onSave: async (key, pcm) => {
            await P.store.put(key, pcm, { source: 'mic', voice: '' });
            if (P.newWords) P.newWords.delete(key);
            P.clipCache.clear();
            syncWordClips();
            renderClipGrid();
        },
        // SAVE goes to the next word, and straight into its take
        onNext: (key) => {
            const order = wordKeys().concat(CLIP_KEYS);
            const i = order.indexOf(key);
            if (i >= 0 && i < order.length - 1) selectClip(order[i + 1], true);
        }
    });
    return P.bench;
}
async function selectClip(key, thenRecord) {
    const bench = ensureBench();
    const meta = clipIndex()[key];
    let pcm = null;
    if (meta) { try { pcm = await P.store.get(key); } catch (e) { clipsStatus('clip ' + key + ': ' + e.message); } }
    bench.select(key, clipLabel(key), pcm, clipInfo(meta));
    renderClipGrid();
    bench.focus();
    if (thenRecord) bench.record();
}
function closeBench() { if (P.bench) P.bench.close(); }
// The keyer speaks a word from its clip only when it knows there is one.
function syncWordClips() {
    if (P.keyer) P.keyer.setWordClips(Object.keys(clipIndex()).filter(isWordKey));
}
function addWord() {
    const input = $('contestWordNew');
    const key = wordKey(input.value);
    if (!key) { clipsStatus('a word is 2 to 16 letters, digits or /'); input.focus(); return; }
    if (!P.newWords) P.newWords = new Set();
    P.newWords.add(key);
    input.value = '';
    clipsStatus('');
    selectClip(key);
}

function clipTile(key, voice) {
    const meta = clipIndex()[key];
    const word = isWordKey(key);
    const tile = document.createElement('div');
    const state = !meta ? 'missing' : meta.source === 'mic' ? 'mic' : isStale(meta, voice) ? 'stale' : 'voice';
    tile.className = 'contest-clip ' + state + (word ? ' word' : '') + (P.bench && P.bench.selected() === key ? ' selected' : '');
    tile.dataset.key = key;
    tile.innerHTML = '<span class="contest-clip-key">' + escapeHtml(key) + '</span>' +
        (word ? '' : '<span class="contest-clip-word">' + escapeHtml(clipLabel(key)) + '</span>') +
        '<span class="contest-clip-meta">' + (meta ? (meta.source === 'mic' ? 'mic' : 'default') + ' \u00b7 ' + (meta.ms || 0) + ' ms' : word ? 'not recorded' : 'missing') + '</span>' +
        '<span class="contest-clip-btns">' +
        '<button type="button" class="wf-btn sq" data-act="play" title="Play">\u25b6</button>' +
        '<button type="button" class="wf-btn sq" data-act="rec" title="Put it on the bench and record">\u25cf</button>' +
        (word ? '<button type="button" class="wf-btn sq" data-act="del" title="Remove this word: it is spelled again">\u2715</button>'
            : meta && meta.source === 'mic' ? '<button type="button" class="wf-btn sq" data-act="del" title="Back to the voice clip">\u2715</button>' : '') +
        '</span>';
    tile.addEventListener('click', async (e) => {
        const b = e.target.closest('[data-act]');
        const act = b && b.dataset.act;
        if (act === 'play') {
            try { const pcm = word ? await P.store.get(key) : await clipFor(key); if (pcm) { ensureBench(); playLocal(pcm); } else clipsStatus('"' + key + '" is not recorded yet'); }
            catch (err) { clipsStatus('play: ' + err.message); }
        } else if (act === 'del') {
            try {
                if (clipIndex()[key]) await P.store.remove(key);
                if (P.newWords) P.newWords.delete(key);
                P.clipCache.clear(); syncWordClips();
                if (P.bench && P.bench.selected() === key) P.bench.select(null);
                renderClipGrid();
                if (!word) generateClip(key).then(renderClipGrid).catch(() => {});
            } catch (err) { clipsStatus('remove: ' + err.message); }
        } else selectClip(key, act === 'rec');
    });
    return tile;
}
function renderClipGrid() {
    const grid = $('contestClipGrid'), wgrid = $('contestWordGrid'); if (!grid || !wgrid) return;
    const voice = voiceTag();
    grid.innerHTML = ''; wgrid.innerHTML = '';
    for (const key of wordKeys()) wgrid.appendChild(clipTile(key, voice));
    if (!wgrid.children.length) wgrid.innerHTML = '<span class="contest-clip-none">none yet: type a word and ADD WORD</span>';
    for (const key of CLIP_KEYS) grid.appendChild(clipTile(key, voice));
}

// ---- host glue ----------------------------------------------------------------
function myCall() { try { return (window.App && window.App.callsign && window.App.callsign.get()) || ''; } catch (e) { return ''; } }
function myGrid() { const f = host('getMyGrid'); return f ? f() : ''; }
function currentBand() { const f = host('freqToBand'); const hz = window.vfoAFreq || window.currentFreq || 0; return f ? f(hz) : ''; }
// Dupes are the contest's: its own log, by its own rule (contest-store.mjs).
function isDupe(call) { return sessions.isDupe(call, currentBand(), window.currentMode); }
// A QSO goes into the active session's log and nowhere else.
function logEntry(e) {
    const dm = host('defaultLogMode');
    const iso = new Date().toISOString();
    const hz = window.vfoAFreq || window.currentFreq || 0;
    const q = { date: iso.slice(0, 10).replace(/-/g, ''), time: iso.slice(11, 19).replace(/:/g, ''), call: String(e.call).toUpperCase(),
                freq: hz, band: currentBand(), mode: dm ? dm() : 'SSB', rstSent: e.rstSent || '', rstRcvd: e.rstRcvd || '',
                sentExch: e.sentExch || '', exch: e.exch || '' };
    if (e.stx !== undefined) q.stx = String(e.stx);
    if (e.srx !== undefined) q.srx = String(e.srx);
    if (sessions.addQso(q)) flashStatus('LOGGED ' + q.call);
    else { setStatus('NOT LOGGED', 'warn'); warn('QSO not logged (no contest open, or refused): ' + JSON.stringify(q)); }
}
// The store says the session changed (another browser, the form, a QSO).
function adoptSession(opts) {
    const s = sessions.active();
    const was = P.sessionId || '';
    P.sessionId = s ? s.id : '';
    P.keyer.setSession(s, opts);
    sync();                                           // in or out of the CW bar
    if (!s && P.visible) close();                     // the contest was closed elsewhere
    if (s && (was !== s.id || P.sessionCall !== s.callsign)) { P.clipCache.clear(); if (P.visible && P.kind === 'voice') warmVoice(); }
    P.sessionCall = s ? s.callsign : '';
}
let flashTimer = null;
function flashStatus(text) {
    const was = { t: P.status, k: P.statusKind };
    setStatus(text, 'busy');
    if (flashTimer) clearTimeout(flashTimer);
    flashTimer = setTimeout(() => { flashTimer = null; if (P.status === text) setStatus(was.k === 'busy' ? 'IDLE' : was.t, was.k === 'busy' ? '' : was.k); }, 1500);
}

// ---- rig mode → keyer -----------------------------------------------------------
function checkMode() {
    const kind = keyerForMode(window.currentMode);
    if (kind !== P.kind) {
        const was = P.kind;
        P.kind = kind;
        // A change of mode mid-stack: whatever was queued belonged to the other
        // keyer.  Stop; the core swaps the 59 / 599 defaults itself.
        if (was !== null && P.keyer && P.lastState && P.lastState.sending) P.keyer.stop();
        if (P.keyer) render(P.keyer.getState());
        if (kind === 'voice' && P.visible) warmVoice();
    }
    sync();
    // What the operator had in front of him one tick ago: a mode change hides
    // the CW bar before this tick sees the new mode.
    P.dockShown = !!P.docked && P.visible;
}

// ---- in the CW bar, or standing alone ----------------------------------------------
// CW + a contest on: the rows live in the CW bar, which is then in its
// contest layout.  Anything else: the element is back in #scopeArea, shown
// only when opened (phone).  Called on every mode tick, session change and
// change of the CW bar's visibility.
// The bar the rows go into for the keyer in use: the CW bar or the RTTY bar.
function dockHost() { return P.kind === 'cw' ? $('cwBar') : P.kind === 'rtty' ? $('rttyBar') : null; }
function sync() {
    if (!P.bar) return;
    const s = sessions.active();
    const want = s ? dockHost() : null;
    if (P.docked && P.docked !== want) {
        const shown = P.dockShown, was = P.docked;
        dockVisible(false);
        (document.getElementById('scopeArea') || document.body).appendChild(P.bar);
        if (was.id === 'cwBar') { const paddle = $('cwPaddleBtn'), row = was.querySelector('.cw-callsign-row'); if (paddle && row) row.appendChild(paddle); }
        P.bar.classList.remove('docked'); P.bar.classList.add('hidden');
        was.classList.remove('contest-state');
        P.docked = null;
        const rc = host('resizeCanvases'); if (rc) rc();
        // CW or RTTY to phone in mid-contest: the entry line follows the operator.
        if (s && P.kind === 'voice' && shown) open();
    }
    if (want && !P.docked) {
        if (P.visible) { P.visible = false; document.body.classList.remove('contest-open'); }
        if (want.id === 'cwBar') {
            want.insertBefore(P.bar, $('cwMacroGrid1') || null);
            const paddle = $('cwPaddleBtn'); if (paddle) $('contestKbBtn').insertAdjacentElement('beforebegin', paddle);
        } else want.insertBefore(P.bar, want.querySelector('.rtty-callsign-row'));
        P.bar.classList.add('docked'); P.bar.classList.remove('hidden');
        want.classList.add('contest-state');
        P.docked = want;
    }
    if (P.docked) dockVisible(!P.docked.classList.contains('hidden'));
}
// The host bar hidden under FUNC / GAIN, coming back: the keyer goes on.
function dockSuspended() {
    if (!P.docked) return false;
    if (P.docked.id === 'rttyBar') return !!(window.RttyPanel && window.RttyPanel.state && window.RttyPanel.state.suspended);
    return !!window.cwBarSuspended;
}
// The contest form or the LOG window is up: the keyboard is theirs.
function modalUp() {
    const form = $('contestSessionForm'), logWin = $('digiLogModal');
    return !!((form && form.classList.contains('visible')) || (logWin && logWin.classList.contains('visible')));
}
// Docked, the rows are visible when the CW bar is.
function dockVisible(v) {
    if (!P.docked || v === P.visible) return;
    P.visible = v;
    if (v) {
        render(P.keyer.getState());
        const up = host('startScreenUp');
        if (!(up && up()) && !modalUp()) focusField('call');
        const rc = host('resizeCanvases'); if (rc) rc();
    } else {
        setEditMode(false);
        // Hidden under FUNC / GAIN and coming back (cwBarSuspended): the keyer
        // goes on, as the CW bar's own does.  Closed: it stops.
        if (!dockSuspended()) { P.keyer.stop(); P.keyer.kbClose(); $('contestRpt').classList.add('hidden'); }
    }
}

// ---- rendering -----------------------------------------------------------------
function buildKeys() {
    const grid = $('contestKeys');
    grid.innerHTML = '';
    for (let n = 1; n <= VOICE_KEYS; n++) {
        const b = document.createElement('button');
        b.className = 'wf-btn contest-key'; b.dataset.n = String(n); b.type = 'button'; b.tabIndex = -1;
        b.innerHTML = '<span class="contest-key-f">F' + n + '</span><span class="contest-key-label"></span>';
        b.addEventListener('click', (e) => {
            if (P.longPress === 'fired') { P.longPress = null; return; }
            if (P.editMode) { editKey(n, e.shiftKey || P.shift); return; }
            P.keyer.sendKey(n, { otherSet: e.shiftKey || P.shift }); focusField();
        });
        b.addEventListener('contextmenu', (e) => { e.preventDefault(); editKey(n, e.shiftKey || P.shift); });
        b.addEventListener('pointerdown', (e) => {
            if (e.pointerType !== 'touch') return;
            P.longPress = setTimeout(() => { P.longPress = 'fired'; editKey(n, P.shift); }, 600);
        });
        const cancel = () => { if (P.longPress && P.longPress !== 'fired') { clearTimeout(P.longPress); P.longPress = null; } };
        b.addEventListener('pointerup', cancel); b.addEventListener('pointerleave', cancel); b.addEventListener('pointercancel', cancel);
        grid.appendChild(b);
    }
}

function render(st) {
    P.lastState = st;
    const other = P.shift;
    P.bar.classList.toggle('other-set', other);
    const labels = other ? (st.running ? st.labels.sp : st.labels.run) : (st.running ? st.labels.run : st.labels.sp);
    const btns = $('contestKeys').children;
    for (let n = 1; n <= VOICE_KEYS; n++) {
        const b = btns[n - 1];
        const label = (labels[n - 1] || '').replace(/^F\d+\s*/i, '') || ('F' + n);
        const text = P.keyer.keyText(n, other);
        b.querySelector('.contest-key-label').textContent = label;
        b.classList.toggle('empty', !text);
        b.classList.toggle('next', !other && st.highlight === n);
        b.disabled = !st.keyer && !P.editMode;
        const miss = text && st.keyer === 'voice' ? unsayable(P.keyer.keyMarked(n, other)) : [];
        b.classList.toggle('nosay', miss.length > 0);
        b.title = miss.length ? 'No clip for ' + miss.join(', ') + ': this key is not sent. ' + NO_CLIP_HELP
            : text ? (P.keyer.keyPreview(n, other) || text) : 'empty — EDIT then this key, or right-click';
    }
    // keyer pill: which keyer the rig's mode gives us
    const pill = $('contestKeyerPill');
    if (st.keyer === 'cw') { pill.textContent = 'CW KEYER'; pill.className = 'contest-pill'; }
    else if (st.keyer === 'rtty') { pill.textContent = 'RTTY'; pill.className = 'contest-pill'; }
    else if (st.keyer === 'voice') { pill.textContent = 'VOICE'; pill.className = 'contest-pill'; }
    else { pill.textContent = 'NO KEYER FOR ' + (window.currentMode || '---'); pill.className = 'contest-pill warn'; }
    $('contestRunBtn').textContent = st.running ? 'RUN' : 'S&P';
    $('contestRunBtn').classList.toggle('active', st.running);
    $('contestEsmBtn').classList.toggle('active', st.esm);
    const rpt = $('contestRepeatBtn');
    rpt.classList.toggle('active', st.repeat);
    rpt.textContent = 'RPT ' + (P.keyer.getConfig().repeatMs / 1000).toFixed(1).replace(/\.0$/, '') + 's';
    $('contestRateVal').textContent = st.kind === 'cw' ? st.wpm + ' WPM' : st.kind === 'rtty' ? '45.45 Bd' : st.rate + '%';
    $('contestSerial').textContent = 'NR ' + String(st.serialNext).padStart(st.kind === 'voice' ? 2 : 3, '0') + (st.kind === 'cw' && st.cutNumbers !== 'none' ? ' ' + st.cutNumbers : '');
    $('contestSerial').classList.toggle('busy', st.serialReserved);
    $('contestSerial').hidden = !st.usesSerial && !st.serialReserved;
    $('contestTitle').textContent = st.contestName + (st.myCall ? ' \u00b7 ' + st.myCall : '');
    // A contest without a report has no SNT / RCVD boxes.
    $('contestSnt').parentNode.hidden = !st.rst; $('contestRcvd').parentNode.hidden = !st.rst;
    $('contestDupe').classList.toggle('hidden', !st.dupe);
    $('contestLogBtn').classList.toggle('next', !!st.willLog);
    for (const name of ['call', 'snt', 'rcvd', 'exch']) {
        const el = fieldEl(name); if (!el) continue;
        // The keyer normalises the call (upper case, no spaces); only a change
        // of its own (wipe, log) rewrites a box the operator is typing in.
        const norm = (name === 'call') ? el.value.toUpperCase().replace(/\s+/g, '') : (name === 'exch' ? el.value.toUpperCase() : el.value);
        if (norm !== st.fields[name]) el.value = st.fields[name];
    }
    $('contestExch').placeholder = st.contest === 'generic' ? '' : st.exchHint;
    $('contestExch').title = 'Received exchange: ' + st.exchHint;
    $('contestKb').classList.toggle('hidden', !st.kbOpen);
    $('contestKbBtn').classList.toggle('active', st.kbOpen);
    $('contestKbInput').placeholder = st.kind === 'cw'
        ? 'TYPE TO SEND CW — each character is keyed as you type it; Backspace cuts, Esc stops'
        : st.kind === 'rtty' ? 'TYPE TO SEND RTTY — each character goes out as you type it; Enter ends the over, Esc stops'
        : 'TYPE TO SPEAK — each word goes out as you finish it; Enter speaks the rest, Esc stops';
    // hint: what Enter does next
    let hint = '';
    if (st.esm && st.highlight) {
        const lbl = (labels[st.highlight - 1] || ('F' + st.highlight)).replace(/^F\d+\s*/i, '');
        hint = 'ENTER → F' + st.highlight + ' ' + lbl + (st.willLog ? ' + LOG' : '') + ': <b>' + escapeHtml(P.keyer.keyPreview(st.highlight) || '') + '</b>';
    } else if (st.esm) hint = st.running ? '' : 'ENTER → nothing (type a call first)';
    else hint = 'ENTER → LOG IT (ESM off)';
    $('contestHint').innerHTML = hint;
    if (!st.sending && P.statusKind === 'tx') setStatus('IDLE');
    // keep the keyboard focus where the keyer put it
    const want = fieldEl(st.focus);
    const active = document.activeElement;
    const splash = host('startScreenUp');             // nothing may take the focus under the start screen
    if (P.visible && want && active !== want && !(splash && splash()) && !modalUp() && (!active || active === document.body || (active.dataset && active.dataset.field))) {
        if (!st.kbOpen) want.focus();
    }
}
function escapeHtml(s) { return String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c])); }
function fieldEl(name) { return { call: $('contestCall'), snt: $('contestSnt'), rcvd: $('contestRcvd'), exch: $('contestExch') }[name] || null; }
function focusField(name) { const el = fieldEl(name || (P.lastState ? P.lastState.focus : 'call')); if (el) el.focus(); }

// ---- one key at a time: the page's message editor -------------------------------------
function setEditMode(on) {
    P.editMode = !!on;
    if (P.bar) P.bar.classList.toggle('editing', P.editMode);
    const b = $('contestEditBtn'); if (b) b.classList.toggle('active', P.editMode);
    if (P.keyer && P.lastState) render(P.lastState);
}
// Key n of the set on screen (the other one with Shift), for the keyer the
// rig's mode gives: one line, Label,text, as in the whole-set text.
function editKey(n, other) {
    const kind = P.kind || P.keyer.kind();
    const running = P.keyer.getState().running !== !!other;
    const openIt = host('openMacroEditor');
    if (!openIt) { openEditor(); return; }
    const put = (line) => {
        const r = parseMc(P.keyer.getMessagesMc(kind));
        (running ? r.run : r.sp)[n - 1] = line;
        const warnings = P.keyer.setMessagesMc(formatMc(r.run, r.sp), kind);
        const mine = warnings.filter(w => w.indexOf((running ? 'Run' : 'S&P') + ' F' + n + ':') === 0);
        if (mine.length) { setStatus('CHECK F' + n, 'warn'); warn(mine.join('; ')); }
        P.clipCache.clear();
        if (kind === 'voice') prewarm();
        focusField();
    };
    const m = splitMcLine(P.keyer.activeSet(other, kind)[n - 1]);
    // DEFAULT puts the key's stock message back in the box
    const d = parseMc(P.keyer.defaultMessagesMc(kind));
    const dm = splitMcLine((running ? d.run : d.sp)[n - 1]);
    const defaultLine = dm.text ? joinMcLine(dm.label, dm.text) : '';
    openIt({
        title: (running ? 'Run' : 'S&P') + ' F' + n + ' \u00b7 ' + (kind === 'cw' ? 'CW' : kind === 'rtty' ? 'RTTY' : 'voice') + ' message',
        hint: 'Label,text.  * my call \u00b7 ! his call \u00b7 # serial \u00b7 {EXCH} sent exchange \u00b7 {SENTRST} {SENTRSTCUT} \u00b7 {LOG} {WIPE} {RUN} {S&P} {F1}\u2026{F12}',
        text: m.text || (m.label && m.label !== 'F' + n) ? joinMcLine(m.label || ('F' + n), m.text) : '',
        upper: kind !== 'voice',
        defaultText: defaultLine,
        onSave: (text) => {
            const t = String(text || '').replace(/[\r\n]+/g, ' ').trim();
            const line = t ? (t.indexOf(',') < 0 ? joinMcLine('F' + n, t) : t) : '';
            if (kind === 'voice') {
                const miss = unsayable(P.keyer.markedText(splitMcLine(line).text, other, 'voice'));
                if (miss.length) return 'No clip for: ' + miss.join(', ') + '. ' + NO_CLIP_HELP;     // the editor stays open and says so
            }
            put(line);
        },
        onClear: () => put('')
    });
}

// ---- setup window: voice, clips, options, a whole set as text --------------------------
function openEditor() {
    const cfg = P.keyer.getConfig();
    const st = P.keyer.getState();
    $('contestEdSession').textContent = st.contestName + (st.myCall ? ' \u00b7 ' + st.myCall : '') + ' \u00b7 sent: ' + (P.keyer.sentExchange() || 'report only');
    $('contestEdRepeat').value = (cfg.repeatMs / 1000);
    $('contestEdNumbers').value = cfg.numbers;
    $('contestEdCut').value = cfg.cutNumbers;
    $('contestEdEsm').checked = !!cfg.esm;
    $('contestEdBigGun').checked = !!cfg.bigGun;
    $('contestEdWorkDupes').checked = !!cfg.workDupes;
    $('contestEdVoiceUrl').value = cfg.voiceUrl || '';
    $('contestEdLevel').value = Math.round(P.tx.gain * 100);
    $('contestEdWarn').textContent = '';
    $('contestEdProgress').textContent = P.loadedVoice === cfg.voiceName ? 'ready' : '';
    $('contestEdClipsOn').checked = cfg.clips !== false;
    P.edStash = { cw: P.keyer.getMessagesMc('cw'), voice: P.keyer.getMessagesMc('voice'), rtty: P.keyer.getMessagesMc('rtty') };
    showEdTab(P.kind || P.keyer.kind());
    fillVoiceSelect(cfg.voiceName);
    $('contestEditor').classList.add('visible');
    $('contestEdMc').focus();
}
function showEdTab(kind) {
    if (P.edTab && P.edTab !== 'clips' && $('contestEditor').classList.contains('visible')) P.edStash[P.edTab] = $('contestEdMc').value;
    P.edTab = kind;
    const clips = kind === 'clips';
    $('contestEdMc').classList.toggle('hidden', clips);
    $('contestEdWarn').classList.toggle('hidden', clips);
    $('contestEdClipsPane').classList.toggle('hidden', !clips);
    if (!clips) $('contestEdMc').value = P.edStash[kind] || '';
    $('contestEdTabCw').classList.toggle('active', kind === 'cw');
    $('contestEdTabVoice').classList.toggle('active', kind === 'voice');
    $('contestEdTabRtty').classList.toggle('active', kind === 'rtty');
    $('contestEdTabClips').classList.toggle('active', clips);
    $('contestEdSetHint').textContent = kind === 'cw' ? 'keyed as written (* ! # {EXCH} {SENTRSTCUT} expand)' : kind === 'rtty' ? 'sent as written (* ! # {EXCH} {SENTRST} expand; serials with three digits, never cut)' : clips ? '' : strict() ? 'spoken from clips, one voice: every word needs a clip (phonetics for calls and numbers)' : 'read by the Piper voice (phonetics for calls and numbers)';
    if (clips) { $('contestEdClipsOn').checked = P.keyer.getConfig().clips !== false; ensureBench(); P.store.index().then(() => renderClipGrid()).catch(e => clipsStatus('clips: ' + e.message)); renderClipGrid(); }
    else closeBench();                                              // the recording sitting ends with the tab
}
function closeEditor() { closeBench(); $('contestEditor').classList.remove('visible'); focusField(); }
function fillVoiceSelect(current, voices) {
    const sel = $('contestEdVoice');
    sel.innerHTML = '';
    const list = voices || P.voiceList || [];
    const seen = new Set();
    const add = (key, label) => { if (seen.has(key)) return; seen.add(key); const o = document.createElement('option'); o.value = key; o.textContent = label; sel.appendChild(o); };
    const cached = new Set(P.cachedList || []);
    list.forEach(v => add(v.key, (v.language && (v.language.name_english || v.language.code) || '') + ' · ' + (v.name || v.key) + ' · ' + (v.quality || '') + (v.sizeBytes ? ' · ' + Math.round(v.sizeBytes / 1048576) + ' MB' : '') + (cached.has(v.key) ? ' ✓' : '')));
    add(current, current);
    sel.value = current;
}
async function listVoices() {
    $('contestEdProgress').textContent = 'fetching catalog…';
    try {
        const m = await ttsModule();
        if (!P.tts) P.tts = m.createVoiceTts({ baseUrl: $('contestEdVoiceUrl').value.trim() || undefined });
        const voices = P.tts.listVoices ? await P.tts.listVoices() : [];
        P.voiceList = voices;
        try { P.cachedList = P.tts.cachedVoices ? await P.tts.cachedVoices() : []; } catch (e) { P.cachedList = []; }
        fillVoiceSelect($('contestEdVoice').value || P.keyer.getConfig().voiceName, voices);
        $('contestEdProgress').textContent = voices.length + ' voices';
    } catch (e) { $('contestEdProgress').textContent = 'catalog unavailable: ' + (e && e.message || e); }
}
async function testVoice() {
    try {
        saveEditor(true);
        const pcm = await synth(P.keyer.keyPreview(1, false, 'voice') || 'C Q contest Kilo one Foxtrot Mike', P.keyer.getConfig().rate);
        const ctx = new (window.AudioContext || window.webkitAudioContext)({ sampleRate: 48000 });
        const f32 = new Float32Array(pcm.length * 4);
        for (let i = 0; i < f32.length; i++) { const p = i / 4, k = Math.floor(p), f = p - k; const a = pcm[k] || 0, b = pcm[Math.min(k + 1, pcm.length - 1)] || 0; f32[i] = a + f * (b - a); }
        const buf = ctx.createBuffer(1, f32.length, 48000); buf.copyToChannel(f32, 0);
        const src = ctx.createBufferSource(); src.buffer = buf; src.connect(ctx.destination); src.onended = () => ctx.close(); src.start();
        $('contestEdProgress').textContent = 'ready · ' + (P.tts.stats ? Math.round(P.tts.stats().lastSynthMs || 0) + ' ms' : '');
    } catch (e) { $('contestEdProgress').textContent = 'test failed: ' + (e && e.message || e); }
}
function saveEditor(keepOpen) {
    if (P.edTab !== 'clips') P.edStash[P.edTab] = $('contestEdMc').value;
    let warnings = [];
    for (const kind of ['cw', 'voice', 'rtty']) warnings = warnings.concat(P.keyer.setMessagesMc(P.edStash[kind], kind).map(w => kind.toUpperCase() + ' ' + w));
    const voiceName = $('contestEdVoice').value || P.keyer.getConfig().voiceName;
    P.keyer.configure({
        repeatMs: Math.round((parseFloat($('contestEdRepeat').value) || 3) * 1000),
        numbers: $('contestEdNumbers').value, cutNumbers: $('contestEdCut').value,
        esm: $('contestEdEsm').checked, bigGun: $('contestEdBigGun').checked, workDupes: $('contestEdWorkDupes').checked,
        voiceName, voiceUrl: $('contestEdVoiceUrl').value.trim(),
        clips: $('contestEdClipsOn').checked
    });
    P.clipCache.clear();
    P.tx.gain = (parseInt($('contestEdLevel').value, 10) || 50) / 100;
    try { localStorage.setItem('wfContestTxLevel', String(P.tx.gain)); } catch (e) {}
    persist(P.keyer.getConfig());
    if (strict() && P.phraseTable) for (const other of [false, true]) for (let n = 1; n <= VOICE_KEYS; n++) {
        const miss = unsayable(P.keyer.keyMarked(n, other, 'voice'));
        if (miss.length) warnings.push('VOICE ' + ((P.keyer.getState().running !== other) ? 'Run' : 'S&P') + ' F' + n + ': no clip for ' + miss.join(', ') + ' (the key is not sent)');
    }
    if (warnings.some(w => / no clip for /.test(w))) warnings.push(NO_CLIP_HELP);
    $('contestEdWarn').textContent = warnings.join('\n');
    if (!keepOpen && !warnings.length) closeEditor();
    if (P.kind === 'voice') { warmVoice(); }
}

// ---- keys -------------------------------------------------------------------------
function inOurField(t) { return !!(t && t.dataset && t.dataset.field); }
function onKeyDown(e) {
    if (!P.visible) return;
    armTxCtx();
    const editorOpen = $('contestEditor').classList.contains('visible');
    const t = e.target;
    const eat = () => { e.preventDefault(); e.stopPropagation(); };
    if (e.key === 'Shift' && !P.shift) { P.shift = true; if (P.lastState) render(P.lastState); return; }
    if (editorOpen) {
        if (e.key === 'Escape') { eat(); closeEditor(); }
        return;
    }
    // The message editor (one key) has the keyboard while it is up.
    const one = $('cwMacroEditor');
    if (one && one.style.display && one.style.display !== 'none') return;
    // The contest form and the LOG window have the keyboard while they are up.
    if (modalUp()) return;
    if (t && t.id === 'contestRptInput') {
        if (e.key === 'Enter') { eat(); closeRepeat(true); }
        else if (e.key === 'Escape') { eat(); closeRepeat(false); }
        return;
    }
    const k = P.keyer;
    const fk = /^F([1-9]|1[0-2])$/.exec(e.key);
    if (fk && !e.ctrlKey && !e.altKey && !e.metaKey) {
        eat();
        if (P.editMode) editKey(Number(fk[1]), e.shiftKey); else k.sendKey(Number(fk[1]), { otherSet: e.shiftKey });
        return;
    }
    if (e.key === 'Escape') {
        if (P.editMode) { eat(); setEditMode(false); return; }
        const stopped = k.stop();
        if (stopped) { eat(); return; }
        if (P.lastState && P.lastState.kbOpen) { eat(); k.kbClose(); focusField(); return; }
        return;                                  // nothing of ours: the host closes its overlays
    }
    const inKb = t && t.id === 'contestKbInput';
    const ours = inOurField(t) || inKb || t === document.body || (P.bar && P.bar.contains(t));
    if (e.altKey && !e.ctrlKey && !e.metaKey) {
        const key = e.key.toLowerCase();
        if (key === 'w') { eat(); k.wipe({ hard: e.shiftKey }); return; }
        if (key === 'r') { eat(); k.toggleRepeat(); return; }
        if (key === 'u') { eat(); k.toggleRun(); return; }
        if (key === 'k') { eat(); openEditor(); return; }
        if (e.key === 'Enter' && ours) { eat(); k.enter({ alt: true }); return; }
    }
    if (e.ctrlKey && !e.metaKey) {
        const key = e.key.toLowerCase();
        if (key === 'm' && !e.altKey) { eat(); k.toggleEsm(); return; }
        if (key === 'k' && !e.altKey) { eat(); toggleKb(); return; }
        if (key === 'r' && !e.altKey) { eat(); promptRepeat(); return; }
        if (key === 'g' && !e.altKey) { eat(); k.cycleCutNumbers(); persist(k.getConfig()); return; }
        if (e.key === 'Enter' && e.altKey && ours) { eat(); k.enter({ alt: true, ctrl: true }); return; }
    }
    if (e.key === 'PageUp' || e.key === 'PageDown') {
        if (e.ctrlKey || e.altKey) return;       // the host's band change
        eat(); k.speedStep(e.key === 'PageUp' ? 1 : -1, e.shiftKey); if (P.kind === 'voice') persist(k.getConfig()); return;
    }
    if (inKb) {
        if (e.key === 'Enter') { eat(); if (P.kind === 'cw' || P.kind === 'rtty') { k.kbClose(); if (P.kind === 'rtty') P.rtty.release(); focusField(); } else { k.kbEnter(); focusField(); } return; }
        if ((e.key === 'Backspace' || e.key === 'Delete') && (P.kind === 'cw' || P.kind === 'rtty')) { if ((P.kind === 'cw' ? P.cw : P.rtty).backspace()) eat(); return; }
        return;
    }
    if (!ours || e.ctrlKey || e.altKey || e.metaKey) return;
    if (e.key === 'Enter') { eat(); k.enter(); return; }
    if (inOurField(t)) {
        // Space jumps CALL <-> EXCH, but an exchange has fields of its own
        // ("5 NJ", "1D ENY", "123 A 72 CT"): in EXCH with something typed it
        // is a space; on an empty EXCH it goes back to CALL.
        if (e.key === ' ' && !(t.dataset.field === 'exch' && t.value.trim())) { eat(); const f = k.space(); focusField(f); return; }
        if (e.key === '=') { eat(); k.resend(); return; }
        if (e.key === ';' || e.key === 'Insert') { eat(); k.hisCallAndExch(); focusField('exch'); return; }
        if (e.key === "'") { eat(); k.tuAndLog(); return; }
        if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
            const f = host(e.key === 'ArrowUp' ? 'tuneUp' : 'tuneDown');
            if (f) { eat(); f(); }
            return;
        }
    }
}
function onKeyUp(e) { if (e.key === 'Shift' && P.shift) { P.shift = false; if (P.lastState) render(P.lastState); } }
function toggleKb() {
    if (P.lastState && P.lastState.kbOpen) { P.keyer.kbClose(); P.rtty.release(); focusField(); return; }
    P.keyer.kbOpen();
    const inp = $('contestKbInput'); inp.value = ''; P.kbLast = ''; inp.focus();
}
function onKbInput(e) {
    const v = e.target.value;
    if (P.kind === 'cw' || P.kind === 'rtty') {
        // The CW bar's CHR mode: what was just typed goes to the rig now
        // (RTTY: into the open channel, held until the box is closed).
        if (v.length > P.kbLast.length && v.startsWith(P.kbLast)) (P.kind === 'cw' ? P.cw : P.rtty).typed(v.slice(P.kbLast.length));
        P.kbLast = v;
        return;
    }
    P.kbLast = v;
    P.keyer.kbInput(v);
}
// The repeat interval is typed in a row of the window, never a prompt(): a
// modal dialog stalls the page, and with it the audio and the keyer.
function promptRepeat() {
    const row = $('contestRpt'), input = $('contestRptInput');
    if (!row.classList.contains('hidden')) { closeRepeat(false); return; }
    input.value = String(P.keyer.getConfig().repeatMs / 1000);
    row.classList.remove('hidden');
    input.focus(); input.select();
}
function closeRepeat(apply) {
    const row = $('contestRpt'); if (row.classList.contains('hidden')) return;
    if (apply) {
        const s = parseFloat($('contestRptInput').value);
        if (isFinite(s) && s > 0) { P.keyer.setRepeatMs(Math.round(s * 1000)); persist(P.keyer.getConfig()); }
    }
    row.classList.add('hidden');
    focusField();
}

// ---- open / close --------------------------------------------------------------------
function open() {
    if (P.visible) return;
    // No contest open: the LOG window is where one is chosen or set up.
    if (!sessions.active()) { const lm = host('openLogModal'); if (lm) lm(); return; }
    armTxCtx();                                   // the way in is a click: the context is born running
    P.kind = keyerForMode(window.currentMode);
    if (P.kind === 'cw' && $('cwBar')) {          // in CW the entry line is the CW bar's
        sync();
        const show = host('renderCWOverlay');
        if ($('cwBar').classList.contains('hidden') && show) show();
        dockVisible(!$('cwBar').classList.contains('hidden'));
        focusField('call');
        return;
    }
    if (P.kind === 'rtty' && $('rttyBar')) {      // in RTTY, the RTTY bar's
        sync();
        if ($('rttyBar').classList.contains('hidden') && window.RttyPanel) window.RttyPanel.show();
        dockVisible(!$('rttyBar').classList.contains('hidden'));
        focusField('call');
        return;
    }
    const close = host('closeOtherModes'); if (close) close('contest');
    P.bar.classList.remove('hidden');
    document.body.classList.add('contest-open');
    P.visible = true;
    P.kind = keyerForMode(window.currentMode);
    const rc = host('resizeCanvases'); if (rc) rc();
    render(P.keyer.getState());
    focusField('call');
    if (P.kind === 'voice') warmVoice();   // start the voice download now, not on the first F-key
}
function close() {
    if (!P.visible) return;
    setEditMode(false);
    if (P.docked) {                               // the CW / RTTY bar closing (another panel opening over it)
        if (P.docked.id === 'rttyBar') { if (window.RttyPanel) window.RttyPanel.hide({ restore: true }); }
        else { P.docked.classList.add('hidden'); window.cwBarSuspended = false; }
        dockVisible(false);
        return;
    }
    P.keyer.stop();
    P.keyer.kbClose();
    $('contestRpt').classList.add('hidden');
    P.bar.classList.add('hidden');
    document.body.classList.remove('contest-open');
    P.visible = false;
    const rc = host('resizeCanvases'); if (rc) rc();
    if (document.activeElement && P.bar.contains(document.activeElement)) document.activeElement.blur();
}

// ---- init ----------------------------------------------------------------------------
function init() {
    const scope = document.getElementById('scopeArea') || document.body;
    scope.insertAdjacentHTML('beforeend', MARKUP);
    // The editor lives in #radio like the CW macro editor: the page's panels
    // stack inside it, so an overlay outside it can end up underneath them.
    (document.getElementById('radio') || document.body).insertAdjacentHTML('beforeend', EDITOR_MARKUP);
    P.bar = $('contestBar');
    P.serverStore = !!host('contestKeyerPersist');
    P.setStatus = setStatus; P.warn = warn;

    P.tx = new VoiceTx(P);
    P.tx.gain = loadLevel();
    P.cw = new CwSender(P);
    P.rtty = new RttySender(P);
    // The clip library: on the server (server build) or in this browser.
    P.store = P.serverStore ? createServerStore() : createIdbStore();
    P.store._lastIndex = {};
    P.store.onChange((ix) => { P.store._lastIndex = ix || {}; P.clipCache.clear(); syncWordClips(); renderClipGrid(); });
    const keyer = new ContestKeyer({
        keyer: () => keyerForMode(window.currentMode),
        synth, tx: P.tx, cw: P.cw, rtty: P.rtty,
        station: { call: myCall, grid: myGrid },
        isDupe, log: logEntry, onState: render, onConfig: persist, warn
    });
    P.keyer = keyer;
    // the words recorded whole, known before the first message is spoken
    P.store.index().then(syncWordClips).catch(() => {});
    P.sessionId = ''; P.sessionCall = '';
    sessions.on(() => adoptSession());
    formListeners.onSerialSet = () => adoptSession({ reset: true });
    setEntryWindow(() => { if (!P.visible) open(); else { armTxCtx(); focusField('call'); } });
    // Server build: the configuration is the server's; it may have arrived
    // in rigInfo before this module ran.  Standalone: localStorage.
    if (P.serverStore) { if (window.pendingContestKeyer) { keyer.configure(window.pendingContestKeyer, true); window.pendingContestKeyer = null; } }
    else { const local = loadLocal(); if (local) keyer.configure(local, true); }
    buildKeys();

    // header
    $('contestRunBtn').addEventListener('click', () => { keyer.toggleRun(); focusField(); });
    $('contestEsmBtn').addEventListener('click', () => { keyer.toggleEsm(); focusField(); });
    $('contestRepeatBtn').addEventListener('click', () => { keyer.toggleRepeat(); focusField(); });
    $('contestRepeatBtn').addEventListener('contextmenu', (e) => { e.preventDefault(); promptRepeat(); });
    $('contestRateDown').addEventListener('click', () => { keyer.speedStep(-1, false); if (P.kind !== 'cw') persist(keyer.getConfig()); focusField(); });
    $('contestRateUp').addEventListener('click', () => { keyer.speedStep(1, false); if (P.kind !== 'cw') persist(keyer.getConfig()); focusField(); });
    $('contestKbBtn').addEventListener('click', toggleKb);
    $('contestEditBtn').addEventListener('click', () => { setEditMode(!P.editMode); focusField(); });
    $('contestSetupBtn').addEventListener('click', () => { setEditMode(false); openEditor(); });
    $('contestStopBtn').addEventListener('click', () => { keyer.stop(); focusField(); });
    $('contestCloseBtn').addEventListener('click', close);
    $('contestLogBtn').addEventListener('click', () => { keyer.logQso({ force: true }); focusField(); });
    $('contestWipeBtn').addEventListener('click', () => { keyer.wipe(); focusField(); });
    // entry fields
    for (const name of ['call', 'snt', 'rcvd', 'exch']) {
        const el = fieldEl(name);
        el.addEventListener('input', () => keyer.setField(name, el.value));
        el.addEventListener('focus', () => keyer.setFocus(name));
    }
    $('contestKbInput').addEventListener('input', onKbInput);
    // editor
    $('contestEdSave').addEventListener('click', () => saveEditor(false));
    $('contestEdCancel').addEventListener('click', closeEditor);
    $('contestEdDefaults').addEventListener('click', () => { $('contestEdMc').value = keyer.defaultMessagesMc(P.edTab); });
    $('contestEdTabCw').addEventListener('click', () => showEdTab('cw'));
    $('contestEdTabVoice').addEventListener('click', () => showEdTab('voice'));
    $('contestEdTabRtty').addEventListener('click', () => showEdTab('rtty'));
    $('contestEdTabClips').addEventListener('click', () => showEdTab('clips'));
    $('contestWordAdd').addEventListener('click', addWord);
    $('contestWordNew').addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); e.stopPropagation(); addWord(); } });
    $('contestEdRegen').addEventListener('click', () => { P.clipCache.clear(); generateAll(true).then(renderClipGrid); });
    $('contestEdClipsOn').addEventListener('change', (e) => { keyer.configure({ clips: e.target.checked }); persist(keyer.getConfig()); P.clipCache.clear(); render(keyer.getState()); if (P.kind === 'voice') warmVoice(); });
    $('contestEdSessionBtn').addEventListener('click', () => { const s = sessions.active(); closeEditor(); if (s) openSessionForm(s.id); });
    $('contestTitle').addEventListener('click', () => { const lm = host('openLogModal'); if (lm) lm(); });
    $('contestEdVoiceList').addEventListener('click', listVoices);
    $('contestEdVoiceTest').addEventListener('click', testVoice);
    $('contestEditor').addEventListener('click', (e) => { if (e.target === $('contestEditor')) closeEditor(); });

    P.bar.addEventListener('pointerdown', armTxCtx, true);
    document.addEventListener('keydown', onKeyDown, true);
    document.addEventListener('keyup', onKeyUp, true);
    window.addEventListener('blur', () => { if (P.shift) { P.shift = false; if (P.lastState) render(P.lastState); } });
    if (window.ResizeObserver) { const rc = host('resizeCanvases'); if (rc) new ResizeObserver(() => rc()).observe(P.bar); }
    // the transport closing or the page hiding must not leave the rig keyed
    document.addEventListener('visibilitychange', () => { if (document.hidden && P.lastState && P.lastState.sending) keyer.stop(); });
    window.addEventListener('pagehide', () => { if (P.lastState && P.lastState.sending) keyer.stop(); });

    window.toggleContestBar = () => { if (P.visible) close(); else open(); };
    window.contestKeyerVisible = () => P.visible;
    window.contestKeyerDocked = () => !!P.docked;               // its rows are in the CW or the RTTY bar
    window.contestKeyerFocus = () => { if (P.visible) focusField(); };
    // A callsign pressed in the CW decoder's text (cw-decoder.js).
    window.contestKeyerSetCall = (call) => {
        if (!P.visible) return false;
        keyer.setField('call', String(call || '').toUpperCase());
        focusField('call');
        return true;
    };
    // The server refused our key (TX inhibit, a closed band) or the seat went.
    window.contestKeyerRefused = () => {
        if (!(P.lastState && (P.lastState.sending || P.lastState.holding))) return;
        keyer.stop();
        setStatus('TX REFUSED', 'warn');
    };
    window.contestKeyerAdopt = (cfg) => {
        if (!cfg) return;
        keyer.configure(cfg, true);
        // A server that has never stored messages adopts this page's defaults
        // (the CW macros do the same), so REST and other browsers see them.
        const empty = (set) => !set || !Array.isArray(set.run) || (!set.run.some(Boolean) && !(set.sp || []).some(Boolean));
        if (P.serverStore && empty(cfg.voice) && empty(cfg.cw)) persist(keyer.getConfig(), true);
        render(keyer.getState());
        if (P.visible && P.kind === 'voice') warmVoice();
    };
    window.contestClipsAdopt = (ix) => { if (ix) P.store.adoptIndex(ix); };
    if (window.pendingContestClips) { P.store.adoptIndex(window.pendingContestClips); window.pendingContestClips = null; }
    window.contestKeyerHalt = () => keyer.stop();
    window.contestKeyerState = () => keyer.getState();   // benches and the recorder
    window.contestClipBenchState = () => (P.bench ? P.bench.state() : null);   // tests/clip_bench_browser.mjs
    P.kind = keyerForMode(window.currentMode);
    adoptSession();
    render(keyer.getState());
    // The rig's mode arrives from the host's status stream; the CW bar opens
    // and closes on its own.  Both decide where the rows are and whether they
    // are in front of the operator.
    setInterval(checkMode, 300);
    const cwBar = $('cwBar');
    if (cwBar && window.MutationObserver) new MutationObserver(() => sync()).observe(cwBar, { attributes: true, attributeFilter: ['class'] });
}

if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init); else init();
