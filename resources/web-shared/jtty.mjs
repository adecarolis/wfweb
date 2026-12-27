// JTTY codec bridge (both builds).
//
// JTTY is the keyboard-to-keyboard mode of WSJT-X 3.2+: 4-GFSK at 31.25 baud,
// 127 Hz wide, frames of 1.888 s that start at any time, each carrying one
// 34-bit "atom" (a call action, a typed exchange, a control phrase or five
// characters) behind a CRC-12 and a K=10 tail-biting convolutional code.
// Spec: lib/jtty/jtty_source_encoding.txt and jtty_design.md in WSJT-X.
//
// The modem is the OpenX6100 one (resources/jtty-src/, GPL-3.0-or-later)
// compiled to WebAssembly (wasm/jtty.mjs, tools/build-jtty-wasm.sh). This file
// is everything around it that has no DOM in it, so tests/jtty_codec_sim.mjs
// runs it under node:
//
//   jttyInit()   the wasm module behind a small class: packer, atom decoder,
//                frame tones, and the receiver the worker drives
//   JttySynth    the transmit waveform, rendered a piece at a time so an over
//                can be typed while it goes out
//   JttyOver     what goes in each frame of an open over: typed text released
//                a word at a time, filler when there is nothing to send
//   stripFiller  the receive side of that filler
//
// Timing, packing and the waveform live here, not in the page (the CW keyer
// rule): jtty-panel.js only draws and wires buttons.

export const RATE = 12000;
export const NSPS = 384;                    // samples a symbol at 12 kHz
export const BAUD = RATE / NSPS;            // 31.25
export const NSYNC = 13;
export const NDATA = 46;
export const NSYM = NSYNC + NDATA;          // 59
export const FRAME_SAMPLES = NSYM * NSPS;   // 22656 = 1.888 s
export const FRAME_S = FRAME_SAMPLES / RATE;
export const TONES = 4;
export const BW_HZ = TONES * BAUD;          // 125
export const RAMP = NSPS / 8;               // raised-cosine edge of an over
export const MSG_MAX = 80;

// One filler ("diddle") frame: what an open over sends while there is
// nothing to say, so the other side keeps its place. WSJT-X's jttyFillerText.
export const FILLER = '<<<<<';
// Unbroken filler frames after which the key drops by itself (WSJT-X's
// kJttyMaxDiddleFrames: about a minute).
export const FILLER_LIMIT_FRAMES = 32;
// A pause in typing after which the word being typed goes out as it is
// (WSJT-X's kJttyAutoAdvanceIdleMs).
export const IDLE_FLUSH_MS = 1500;

// The TEXT5 alphabet, value 0-63.
export const ALPHABET = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ +-./?!"#$%,&*()_\'=[]{}<>|:;';

// WSJT-X 3.3's JTTY dial frequencies (models/FrequencyList.cpp), USB.
export const JTTY_BANDS = [
    { label: '160m', hz: 1839000 },
    { label: '80m', hz: 3572000 },
    { label: '40m', hz: 7078000 },
    { label: '30m', hz: 10140000 },
    { label: '20m', hz: 14090000 },
    { label: '17m', hz: 18104000 },
    { label: '15m', hz: 21090000 },
    { label: '12m', hz: 24920000 },
    { label: '10m', hz: 28090000 },
    { label: '6m', hz: 50160000 },
    { label: '2m', hz: 144160000 },
];

// The frame's 13 sync tones (the same in every frame).
let SYNC = null;

// ------------------------------------------------------------- text ------

// The literal source interface: upper case, anything outside the alphabet
// becomes '#', leading, trailing and repeated spaces go, 80 characters.
export function normalize(text) {
    let out = '';
    for (const ch of String(text == null ? '' : text).toUpperCase()) {
        const c = /\s/.test(ch) ? ' ' : (ALPHABET.indexOf(ch) >= 0 ? ch : '#');
        if (c === ' ' && (out === '' || out[out.length - 1] === ' ')) continue;
        out += c;
    }
    return out.replace(/ +$/, '').slice(0, MSG_MAX).replace(/ +$/, '');
}

// One typed character as it goes on the air, '' for one that is dropped.
export function normalizeChar(ch) {
    if (ch === '\n' || ch === '\r') return '\n';
    const u = String(ch).toUpperCase();
    if (u.length !== 1) return '#';
    if (/\s/.test(u)) return ' ';
    return ALPHABET.indexOf(u) >= 0 ? u : '#';
}

// Received text with the filler taken out, as WSJT-X shows it
// (stripJttyFillerText): each run of '<<<<<' blocks, with the blanks before,
// between and after them, becomes one space; then the ends are trimmed and
// inner runs of blanks become one.
export function stripFiller(text) {
    return String(text == null ? '' : text)
        .replace(/\s*(?:<<<<<\s*)+/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
}

// ---------------------------------------------------------- payloads -----

// A payload is 34 bits, bit 1 the most significant; here {lo, hi} with lo
// the low 32 bits. Bit 34 (the least significant) is end-of-message.
export function payloadHex(p) {
    return '0x' + (p.hi * 4294967296 + p.lo).toString(16).toUpperCase().padStart(9, '0');
}
export function payloadFromNumber(n) {
    return { lo: n % 4294967296 >>> 0, hi: Math.floor(n / 4294967296) >>> 0 };
}
export function withEom(p, eom) {
    return { lo: (eom ? (p.lo | 1) : (p.lo & ~1)) >>> 0, hi: p.hi };
}

// Five characters as a TEXT5 atom (shorter text is padded on the right).
export function text5(chars, eom) {
    const s = (String(chars) + '     ').slice(0, 5);
    let n = 0;
    for (let i = 0; i < 5; i++) {
        const v = ALPHABET.indexOf(s[i]);
        n = n * 64 + (v < 0 ? ALPHABET.indexOf('#') : v);
    }
    return payloadFromNumber(n * 16 + 12 + (eom ? 1 : 0));
}

// -------------------------------------------------------------- codec ----

// Offsets of wfj_event_t (resources/jtty-src/wfweb_jtty_wasm.c).
const EVENT = { id: 0, freq: 4, snr: 8, startLo: 12, startHi: 16, frames: 20, flags: 24, text: 28 };

class JttyCodec {
    constructor(M) {
        this.M = M;
        this.buf = M._malloc(1024);         // scratch: strings and payload pairs
        const tones = this.frameTones({ lo: 1, hi: 0 });
        SYNC = Array.from(tones.subarray(0, NSYNC));
    }

    get sync() { return SYNC; }

    _putString(ptr, s, max) {
        const u8 = this.M.HEAPU8;
        const n = Math.min(s.length, max - 1);
        for (let i = 0; i < n; i++) u8[ptr + i] = s.charCodeAt(i) & 0x7F;
        u8[ptr + n] = 0;
    }
    _getString(ptr, max) {
        const u8 = this.M.HEAPU8;
        let s = '';
        for (let i = 0; i < max && u8[ptr + i]; i++) s += String.fromCharCode(u8[ptr + i]);
        return s;
    }
    _payloads(ptr, n) {
        const out = [];
        const u32 = this.M.HEAPU32;
        for (let i = 0; i < n; i++) out.push({ lo: u32[(ptr >> 2) + 2 * i], hi: u32[(ptr >> 2) + 2 * i + 1] });
        return out;
    }

    // Ordinary text into the fewest atoms (the packer's Unknown profile),
    // the last one with EOM. -> {payloads, norm}
    packText(text) {
        const b = this.buf;
        this._putString(b, String(text), 256);
        const n = this.M._wfj_pack_text(b, b + 256, b + 512);
        return { payloads: this._payloads(b + 256, n), norm: this._getString(b + 512, 96) };
    }

    // WSJT-X's native F<key> with a serial exchange. -> {payloads, norm}
    packMacro(key, myCall, hisCall, serial) {
        const b = this.buf;
        this._putString(b, String(myCall || ''), 32);
        this._putString(b + 32, String(hisCall || ''), 32);
        const n = this.M._wfj_pack_macro(key, b, b + 32, serial >>> 0, b + 256, b + 512);
        return { payloads: this._payloads(b + 256, n), norm: this._getString(b + 512, 96) };
    }

    // A whole line as one over sends it: {payloads, norm, messages}. This
    // is JttyOver's packing (the native serial form, messages of at most 80
    // characters), not the bare packer's.
    packLine(text) {
        const over = new JttyOver(this);
        over.line(text);
        over.end();
        const payloads = [];
        while (!over.finished) payloads.push(over.nextFrame().payload);
        return { payloads, norm: over.messages().join(' '), messages: over.messages() };
    }

    // One atom. -> {kind: 'call' | 'struct' | 'text5', eom, text} or null
    // for a payload outside the grammar.
    decodeAtom(p) {
        const b = this.buf;
        const r = this.M._wfj_source_decode(p.lo, p.hi, b);
        if (!r) return null;
        return { kind: ['call', 'struct', 'text5'][(r & 15) - 1], eom: !!(r & 16), text: this._getString(b, 32) };
    }

    // The 59 channel tones of one frame.
    frameTones(p) {
        const b = this.buf;
        this.M._wfj_frame_tones(p.lo, p.hi, b);
        return this.M.HEAPU8.slice(b, b + NSYM);
    }

    // Atoms rendered into the message a receiver shows.
    render(payloads) {
        let msg = '';
        for (const p of payloads) {
            const a = this.decodeAtom(p);
            if (!a) return null;
            msg += a.kind === 'text5' ? a.text : a.text + ' ';
        }
        return msg.replace(/ +$/, '');
    }

    // The modem's own one-shot waveform for `tones` (amplitude 1, 12 kHz):
    // the reference JttySynth is held to.
    modWave(tones, f0) {
        const M = this.M;
        const n = M._wfj_mod_length(tones.length);
        const tp = M._malloc(tones.length);
        const op = M._malloc(4 * n);
        M.HEAPU8.set(tones, tp);
        const got = M._wfj_mod_wave(tp, tones.length, f0, op);
        const out = M.HEAPF32.slice(op >> 2, (op >> 2) + got);
        M._free(tp);
        M._free(op);
        return out;
    }

    // ---- receiver (one per module instance; the worker owns it) ----

    rxInit() { return !!this.M._wfj_rx_init(); }
    rxBand(fmin, fmax) { this.M._wfj_rx_band(fmin, fmax); }
    rxPsd(lowHz, highHz, bins) { this.M._wfj_rx_psd(lowHz, highHz, bins | 0); }
    rxReset() { this.M._wfj_rx_reset(); }

    // 12 kHz Float32 in; returns the number of decoding passes it ran.
    rxFeed(samples) {
        const ptr = this.M._wfj_rx_input(samples.length);
        if (!ptr) return 0;
        this.M.HEAPF32.set(samples, ptr >> 2);
        return this.M._wfj_rx_feed(samples.length);
    }

    // The next message that changed, or null.
    rxPop() {
        const e = this.M._wfj_rx_pop();
        if (!e) return null;
        const u32 = this.M.HEAPU32, f32 = this.M.HEAPF32, i32 = this.M.HEAP32;
        const flags = i32[(e + EVENT.flags) >> 2];
        return {
            id: u32[(e + EVENT.id) >> 2],
            freq: f32[(e + EVENT.freq) >> 2],
            snr: f32[(e + EVENT.snr) >> 2],
            start: u32[(e + EVENT.startHi) >> 2] * 4294967296 + u32[(e + EVENT.startLo) >> 2],
            frames: i32[(e + EVENT.frames) >> 2],
            gap: !!(flags & 1),
            done: !!(flags & 2),
            text: this._getString(e + EVENT.text, MSG_MAX + 4),
        };
    }

    // The next waterfall line (dB above its median), or null.
    psdPop() {
        const p = this.M._wfj_psd_pop();
        if (!p) return null;
        return this.M.HEAPF32.slice(p >> 2, (p >> 2) + this.M._wfj_psd_bins());
    }
}

let modulePromise = null;

// Resolves to the codec. Idempotent. `opts.create` is the node sim's way in
// (the factory of wasm/jtty.mjs, imported by file path there).
export async function jttyInit(opts) {
    if (modulePromise) return modulePromise;
    modulePromise = (async () => {
        const create = (opts && opts.create) || (await import("./wasm/jtty.mjs")).default;
        return new JttyCodec(await create());
    })();
    return modulePromise;
}

// -------------------------------------------------------------- synth ----

// erf to double precision: the Maclaurin series where it converges fast,
// 1 beyond (the pulse's arguments reach 30).
function erf(x) {
    const a = Math.abs(x);
    if (a >= 6) return x < 0 ? -1 : 1;
    if (a < 2.5) {
        let term = a, sum = a;
        for (let n = 1; n < 80; n++) {
            term *= -a * a / n;
            const add = term / (2 * n + 1);
            sum += add;
            if (Math.abs(add) < 1e-17 * Math.abs(sum)) break;
        }
        const r = 2 / Math.sqrt(Math.PI) * sum;
        return x < 0 ? -r : r;
    }
    // erfc by its continued fraction (Lentz), accurate from 2 upwards
    let f = a, c = a, d = 0;
    for (let n = 1; n < 200; n++) {
        const an = n / 2;
        d = a + an * d;
        d = d === 0 ? 1e-300 : 1 / d;
        c = a + an / c;
        const delta = c * d;
        f *= delta;
        if (Math.abs(delta - 1) < 1e-16) break;
    }
    const r = 1 - Math.exp(-a * a) / (f * Math.sqrt(Math.PI));
    return x < 0 ? -r : r;
}

// The frequency pulse of one symbol: a rectangle one symbol wide convolved
// with a Gaussian, BT = 2 (jtty_mod.c). PULSE[m][s]: the weight of symbol
// k - 2 + m at sample s of symbol k.
let PULSE = null;
function pulseTable() {
    if (PULSE) return PULSE;
    const k = Math.PI * Math.sqrt(2 / Math.log(2)) * 2.0;
    PULSE = [];
    for (let m = 0; m < 5; m++) {
        const row = new Float64Array(NSPS);
        for (let s = 0; s < NSPS; s++) {
            const t = s / NSPS + 2 - m - 0.5;
            row[s] = 0.5 * (erf(k * (t + 0.5)) - erf(k * (t - 0.5)));
        }
        PULSE.push(row);
    }
    return PULSE;
}

// Continuous-phase 4-GFSK at 12 kHz, rendered as the tones arrive. The
// frequency at any sample depends on the two symbols either side of it, so
// pull() stops two symbols short of what was pushed until end() says there
// is nothing more: an over typed as it goes out is then sample for sample
// the over rendered in one go (the test holds it to jtty_mod_wave).
//
//   const s = new JttySynth({ f0: 1500 });
//   s.push(tones); ... s.pull(n) -> Float32Array (maybe shorter, maybe empty)
//   s.end();       ... s.pull(n) until s.done
export class JttySynth {
    constructor(opts) {
        const o = opts || {};
        this.f0 = o.f0 != null ? o.f0 : 1500;          // Hz of tone 0
        this.amplitude = o.amplitude != null ? o.amplitude : 0.8;
        this.reset();
    }
    reset() {
        this.tones = [];        // from symbol `base` on
        this.base = 0;
        this.count = 0;         // symbols pushed
        this.pos = 0;           // samples rendered, from the start of the up-ramp
        this.phi = 0;
        this.ended = false;
        this.done = false;
    }
    push(tones) {
        if (this.ended) return;
        for (let i = 0; i < tones.length; i++) this.tones.push(tones[i]);
        this.count += tones.length;
    }
    end() { this.ended = true; if (!this.count) this.done = true; }

    // Samples the over has in all (known once it has ended).
    get total() { return this.count * NSPS + 2 * RAMP; }
    // Samples that can be rendered now.
    get available() {
        if (this.done) return 0;
        const limit = this.ended ? this.total : Math.max(0, (this.count - 2) * NSPS + RAMP);
        return Math.max(0, limit - this.pos);
    }
    // Symbols still wanted before another sample can be rendered.
    get starved() { return !this.ended && this.available === 0; }

    _tone(j) {
        const n = this.count;
        const s = j < 0 ? 0 : (j >= n ? n - 1 : j);
        return this.tones[s - this.base];
    }

    pull(max) {
        const n = Math.min(max | 0, this.available);
        const out = new Float32Array(n > 0 ? n : 0);
        if (n <= 0) return out;
        const P = pulseTable();
        const total = this.ended ? this.total : Infinity;
        const w = 2 * Math.PI / RATE;
        for (let i = 0; i < n; i++) {
            const at = this.pos + i - RAMP;                 // sample from the first symbol's start
            const k = Math.floor(at / NSPS);
            const s = at - k * NSPS;
            let f = this.f0;
            for (let m = 0; m < 5; m++) f += BAUD * this._tone(k - 2 + m) * P[m][s];
            let v = Math.fround(Math.sin(this.phi));
            this.phi += w * f;
            if (this.phi > 2 * Math.PI) this.phi -= 2 * Math.PI;
            const p = this.pos + i;
            if (p < RAMP) v *= Math.fround(0.5 * (1 - Math.cos(Math.PI * p / RAMP)));
            else if (p >= total - RAMP) v *= Math.fround(0.5 * (1 - Math.cos(Math.PI * (total - 1 - p) / RAMP)));
            out[i] = v * this.amplitude;
        }
        this.pos += n;
        // drop the symbols no sample needs any more
        const keepFrom = Math.max(0, Math.floor((this.pos - RAMP) / NSPS) - 2);
        if (keepFrom > this.base + 256) {
            this.tones.splice(0, keepFrom - this.base);
            this.base = keepFrom;
        }
        if (this.ended && this.pos >= this.total) this.done = true;
        return out;
    }
}

// One over rendered in one go: text -> Float32Array at 12 kHz.
export function renderOver(codec, text, f0, amplitude) {
    const r = codec.packLine(text);
    const synth = new JttySynth({ f0, amplitude });
    for (const p of r.payloads) synth.push(codec.frameTones(p));
    synth.end();
    return { audio: synth.pull(synth.total), norm: r.norm, frames: r.payloads.length };
}

// --------------------------------------------------------------- over ----

// What goes in each frame of an open over.
//
// Text arrives as it is typed (type) or a line at a time (line). The
// renderer asks for one frame at a time (nextFrame), as late as it can: the
// text released then is packed into the best atom its start allows, and
// with nothing to release the frame is filler. The rules, WSJT-X's where it
// has one (widgets/mainwindow_jtty.cpp, JttyLiveEntry.hpp):
//
//  - Typed text goes out in complete words; the word being typed waits for
//    its space, for flush() (Enter, a macro, a SEND line, END) or for
//    settle() (a pause in typing). `holdback` more words can be kept back
//    so a compact atom of up to three words is not split by an early frame;
//    0, as WSJT-X does for typed text, favours speed.
//  - flush() closes the message: its last atom carries EOM and what follows
//    is a new message.
//  - A receiver keeps 80 characters of a message (the spec's rule; filler
//    counts where the receiver does not know it), so a message that runs on
//    is closed with EOM at a word boundary past 55 characters (a word of
//    up to 16 letters that starts there still fits), or wherever it stands
//    past 75; a closed message of up to 75 characters is never split.
//  - The stream is exact: the atoms rendered by the spec's rule (a compact
//    atom and one space, TEXT5 verbatim) are the typed text. A TEXT5 atom
//    takes five characters wherever they fall, so one may end inside a
//    word; the rest of that word then follows as TEXT5 too, and can no
//    longer be taken back (`locked`). A short TEXT5 is padded with blanks,
//    which receivers show as they show any run of blanks.
//
// Every typed character is an object in `chars` ({ch, state: 'typed' |
// 'sending' | 'sent', frame, eol: true on the last one of a closed message});
// the renderer marks a frame sent with frameState().
export class JttyOver {
    constructor(codec, opts) {
        const o = opts || {};
        this.codec = codec;
        this.holdback = o.holdback || 0;
        this.chars = [];            // every character of the over, in order
        this.segs = [this._seg()];  // messages as typed: the last one is open
        this.frames = [];           // frames handed out
        this.ending = false;
        this.fillerRun = 0;         // filler frames in a row
        this.shown = 0;             // characters of the message now on the air
        this.tail = '';             // its last character ('' = it has none yet)
        this.eomDue = false;        // the message on the air is to be closed by a frame of its own
    }

    _seg() { return { text: '', objs: [], final: false, locked: 0 }; }
    get _open() { return this.segs[this.segs.length - 1]; }

    // Typed characters. '\n' closes the message (flush).
    type(text) {
        for (const raw of String(text)) {
            const c = normalizeChar(raw);
            if (c === '\n') { this.flush(); continue; }
            const seg = this._open;
            if (c === ' ') {
                if (seg.text === '' && (seg !== this.segs[0] || this.tail === '' || this.tail === ' ')) continue;
                if (seg.text.endsWith(' ')) continue;
            }
            const obj = { ch: c, state: 'typed', frame: -1 };
            seg.text += c;
            seg.objs.push(obj);
            this.chars.push(obj);
        }
    }

    // A whole message: typed and closed. A message being typed is closed
    // first; one whose text has all gone out is continued (the EOM then
    // rides on this text's last atom instead of costing a frame).
    line(text) {
        if (this._open.text !== '') this.flush();
        this.type(' ' + String(text).replace(/[\r\n]+/g, ' '));
        this.flush();
    }

    _drop(seg) {
        seg.text = seg.text.slice(0, -1);
        const obj = seg.objs.pop();
        const i = this.chars.lastIndexOf(obj);
        if (i >= 0) this.chars.splice(i, 1);
    }

    // Takes back the last character typed. False when there is none left
    // that has not gone out.
    backspace() {
        const seg = this._open;
        if (seg.text.length <= seg.locked) return false;
        this._drop(seg);
        return true;
    }

    // Closes the message being typed: all of it may go, EOM on its last atom.
    flush() {
        const seg = this._open;
        while (seg.text.endsWith(' ')) this._drop(seg);
        if (seg.text === '') {
            // All of it went out already (a pause released the last word),
            // without EOM: a receiver would run the next message into this
            // one. The next frame is a filler that carries the EOM.
            if (this.idle && this.shown > 0 && !this.eomDue) {
                this.eomDue = true;
                const c = this.chars[this.chars.length - 1];
                if (c) c.eol = true;
            }
            return;
        }
        seg.final = true;
        seg.objs[seg.objs.length - 1].eol = true;      // for a display: a message ends here
        this.segs.push(this._seg());
    }

    // A pause: the word being typed is taken as complete.
    settle() {
        const seg = this._open;
        if (seg.text !== '' && !seg.text.endsWith(' ')) this.type(' ');
    }

    // Flush, and the over ends when everything has gone out.
    end() { this.flush(); this.ending = true; }

    // Nothing left to send.
    get idle() { return this.segs.every(s => s.text.trim() === ''); }
    // The key may drop.
    get finished() { return this.ending && this.idle && !this.eomDue; }
    // Characters typed that have not gone out.
    get pending() { return this.chars.filter(c => c.state === 'typed').length; }

    // Index in `u` up to which whole words may go.
    _limit(u) {
        const ends = [];
        for (let i = 1; i < u.length; i++) if (u[i] === ' ' && u[i - 1] !== ' ') ends.push(i);
        const release = ends.length - this.holdback;
        return release <= 0 ? 0 : ends[release - 1] + 1;
    }

    // The next atom of the first message that has text: {payload, n, text}
    // (n typed characters consumed, text as a receiver appends it) or null.
    _atom() {
        while (this.segs.length > 1 && this.segs[0].final && this.segs[0].text === '') this.segs.shift();
        const seg = this.segs[0];
        const atStart = this.tail === '' || this.tail === ' ';
        let skip = 0;
        if (atStart) while (seg.text[skip] === ' ') skip++;     // blanks the stream already has
        const u = seg.text.slice(skip);
        const final = seg.final;
        const limit = final ? u.length : this._limit(u);
        if (limit <= 0) {
            if (skip && final) this._consume(seg, skip);
            return null;
        }
        const room = MSG_MAX - this.shown;
        const raw = () => {                                     // five characters as they are
            const e = Math.min(5, limit);
            const chunk = u.slice(0, e);
            return { payload: text5(chunk, false), n: skip + e, text: (chunk + '     ').slice(0, 5) };
        };
        if (!atStart) return raw();                             // inside a word, or a blank first

        const serial = /^599 (\d{3,6})(?= |$)/.exec(u);
        if (serial && serial[0].length <= limit && serial[0].length + 1 <= room) {
            const r = this.codec.packMacro(8, '', '', parseInt(serial[1], 10));
            if (r.payloads.length === 1 && r.norm === serial[0]) {
                const n = serial[0].length + (u[serial[0].length] === ' ' ? 1 : 0);
                return { payload: withEom(r.payloads[0], false), n: skip + n, text: serial[0] + ' ' };
            }
        }
        let w = u.slice(0, limit);
        if (w.length > MSG_MAX) {
            const cut = w.lastIndexOf(' ', MSG_MAX);
            w = w.slice(0, cut > 0 ? cut : MSG_MAX);
        }
        w = w.replace(/ +$/, '');
        const r = this.codec.packText(w);
        if (!r.payloads.length || r.norm !== w) return raw();
        const a = this.codec.decodeAtom(r.payloads[0]);
        if (!a || a.kind === 'text5') {
            const e = Math.min(5, w.length);
            const pad = e < 5 && u[e] === ' ' ? 1 : 0;          // the padding is that blank
            return { payload: text5(w.slice(0, e), false), n: skip + e + pad, text: (w.slice(0, e) + '     ').slice(0, 5) };
        }
        if (u.slice(0, a.text.length) !== a.text || a.text.length + 1 > room) return raw();
        const n = a.text.length + (u[a.text.length] === ' ' ? 1 : 0);
        return { payload: withEom(r.payloads[0], false), n: skip + n, text: a.text + ' ' };
    }

    _consume(seg, n) {
        const objs = seg.objs.splice(0, n);
        seg.text = seg.text.slice(n);
        seg.locked = Math.max(0, seg.locked - n);
        return objs;
    }

    // The next frame to send: {n, payload, tones, chars, text, filler, eom}.
    nextFrame() {
        const a = this.eomDue ? null : this._atom();
        let f;
        if (a) {
            const seg = this.segs[0];
            const chars = this._consume(seg, a.n);
            const last = seg.final && seg.text.trim() === '';
            if (last) chars.push(...this._consume(seg, seg.text.length));
            this.shown += a.text.length;
            this.tail = a.text[a.text.length - 1];
            const rest = seg.text;
            const inWord = this.tail !== ' ' && rest !== '' && rest[0] !== ' ';
            if (inWord) {                                       // the rest of this word must follow
                const sp = rest.indexOf(' ');
                seg.locked = Math.max(seg.locked, sp < 0 ? rest.length : sp);
            }
            // a closed message whose rest still fits is not split
            const fits = seg.final && this.shown + rest.length + 5 <= MSG_MAX;
            const eom = last || this.shown > 75 || (this.shown > 55 && !inWord && !fits);
            f = { payload: withEom(a.payload, eom), chars, text: a.text, filler: false, eom };
            this.fillerRun = 0;
        } else {
            this.shown += FILLER.length;
            this.tail = ' ';                                    // a receiver shows filler as a blank
            const eom = this.eomDue || this.shown > 55;
            this.eomDue = false;
            f = { payload: text5(FILLER, eom), chars: [], text: FILLER, filler: true, eom };
            this.fillerRun++;
        }
        if (f.eom) { this.shown = 0; this.tail = ''; }
        f.n = this.frames.length;
        f.state = 'sending';
        f.tones = this.codec.frameTones(f.payload);
        for (const c of f.chars) { c.frame = f.n; c.state = 'sending'; }
        this.frames.push(f);
        return f;
    }

    // Marks frame n and its characters: 'sent' once it has gone out.
    frameState(n, state) {
        const f = this.frames[n];
        if (!f) return;
        f.state = state;
        for (const c of f.chars) c.state = state;
    }

    // An over cut short: what had not started to go out is dropped.
    cut() {
        this.chars = this.chars.filter(c => c.state !== 'typed');
        this.segs = [this._seg()];
        this.eomDue = false;
        this.ending = true;
    }

    // The over as a receiver that follows the spec shows it: one string a
    // message, filler taken out. `upTo`: only the first so many frames.
    messages(upTo) {
        const out = [];
        let cur = '';
        const frames = upTo == null ? this.frames : this.frames.slice(0, upTo);
        for (const f of frames) {
            cur += f.text;
            if (f.eom) { out.push(cur); cur = ''; }
        }
        if (cur) out.push(cur);
        return out.map(stripFiller).filter(m => m !== '');
    }
}
