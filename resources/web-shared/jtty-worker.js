// JTTY decoder worker (module worker, both builds).
//
// Owns the receive side of the JTTY modem (jtty.mjs over wasm/jtty.mjs): the
// rig's RX PCM comes in at whatever rate the rig streams, is resampled to the
// modem's 12 kHz and fed to it; the modem searches the whole passband every
// half second over the last four seconds of audio and reports each message
// as it grows. One worker, one receiver.
//
// In:
//   {type: 'config', rate, band?: [lowHz, highHz], strip?: {lowHz, highHz, bins}}
//        rate = sample rate of the 'pcm' that follows; band = where tone 0 of
//        a signal is looked for (default 200-2800 Hz); strip = the waterfall
//        lines wanted (default 0-3000 Hz in 600 bins; bins 0 = none)
//   {type: 'pcm', samples: Int16Array}       RX audio (transferable)
//   {type: 'gap', samples: n}                we transmitted n input samples:
//        the audio in hand is dropped and the messages still open are closed
//   {type: 'reset'}                          new dial frequency: start over
//
// Out:
//   {type: 'ready'}
//   {type: 'msg', id, freq, snr, frames, gap, done, raw, text}
//        one message, again each time it changes. freq = Hz of its lowest
//        tone (the signal is freq .. freq + 94 Hz, 125 Hz wide with the
//        skirts); snr = dB in 2500 Hz of the newest frame; gap = a frame was
//        lost ("..." in the text); done = closed (EOM, or the sender stopped);
//        raw = as decoded, text = with the filler ("<<<<<" diddle) taken out
//   {type: 'spectrum', line: Float32Array, lowHz, binHz}
//        about eight a second: dB above the line's median, one value a bin
//   {type: 'error', message}
//
// tests/jtty_codec_sim.mjs runs this file under node (self.JTTY_WASM_URL
// names the wasm module there, which lives in another directory in the tree).

import { jttyInit, stripFiller, RATE } from "./jtty.mjs";

const FEED = 1200;              // samples of 12 kHz audio handed to the modem at a time

let codec = null;
let rate = 48000;
let resampler = null;
let pending = new Float32Array(FEED * 4);
let npending = 0;
let strip = { lowHz: 0, highHz: 3000, bins: 600 };
let inGap = false;
let queue = [];                 // messages that arrived before the codec was up

const post = (msg, transfer) => self.postMessage(msg, transfer || []);

// ---------------------------------------------------------- resampler ----

// Streaming windowed-sinc resampler, any input rate to 12 kHz. The low-pass
// sits at 90 % of the lower Nyquist, Kaiser window (beta 8, ~80 dB): a plain
// decimation would fold everything above 6 kHz of a 48 kHz stream onto the
// passband.
function bessel0(x) {
    let sum = 1, term = 1;
    for (let k = 1; k < 40; k++) {
        term *= (x / (2 * k)) * (x / (2 * k));
        sum += term;
        if (term < 1e-12 * sum) break;
    }
    return sum;
}

class Resampler {
    constructor(inRate, outRate) {
        this.step = inRate / outRate;                   // input samples an output sample
        const fc = 0.9 * Math.min(1, outRate / inRate); // cutoff, 1 = input Nyquist
        this.half = Math.ceil(8 / fc);                  // taps either side
        this.phases = 256;
        const taps = 2 * this.half;
        this.table = new Float32Array((this.phases + 1) * taps);
        const beta = 8, i0b = bessel0(beta);
        for (let p = 0; p <= this.phases; p++) {
            const frac = p / this.phases;
            let sum = 0;
            for (let k = 0; k < taps; k++) {
                const x = k - this.half + 1 - frac;     // distance from the output instant
                const w = Math.abs(x) >= this.half ? 0
                    : bessel0(beta * Math.sqrt(1 - (x / this.half) * (x / this.half))) / i0b;
                const s = x === 0 ? fc : Math.sin(Math.PI * fc * x) / (Math.PI * x);
                const v = s * w;
                this.table[p * taps + k] = v;
                sum += v;
            }
            for (let k = 0; k < taps; k++) this.table[p * taps + k] /= sum;     // unity gain at DC
        }
        this.buf = new Float32Array(0);
        this.pos = this.half - 1;                       // output instant, in samples of buf
    }

    // Int16 in, Float32 (+-1) out.
    process(int16) {
        const taps = 2 * this.half;
        const buf = new Float32Array(this.buf.length + int16.length);
        buf.set(this.buf);
        for (let i = 0; i < int16.length; i++) buf[this.buf.length + i] = int16[i] / 32768;
        const out = new Float32Array(Math.max(0, Math.ceil((buf.length - this.half - this.pos) / this.step)) + 1);
        let n = 0;
        while (Math.floor(this.pos) + this.half < buf.length) {
            const i0 = Math.floor(this.pos);
            const p = Math.round((this.pos - i0) * this.phases);
            const row = p * taps;
            const first = i0 - this.half + 1;
            let acc = 0;
            for (let k = 0; k < taps; k++) acc += buf[first + k] * this.table[row + k];
            out[n++] = acc;
            this.pos += this.step;
        }
        const keep = Math.max(0, Math.floor(this.pos) - this.half + 1);
        this.buf = buf.subarray(keep);
        this.pos -= keep;
        return out.subarray(0, n);
    }
}

// ------------------------------------------------------------ decoder ----

function drain() {
    for (let m = codec.rxPop(); m; m = codec.rxPop()) {
        post({ type: 'msg', id: m.id, freq: m.freq, snr: m.snr, frames: m.frames, gap: m.gap, done: m.done,
               raw: m.text, text: stripFiller(m.text) });
    }
    for (let line = codec.psdPop(); line; line = codec.psdPop()) {
        post({ type: 'spectrum', line, lowHz: strip.lowHz, binHz: (strip.highHz - strip.lowHz) / line.length }, [line.buffer]);
    }
}

function feed(samples) {
    let off = 0;
    while (off < samples.length) {
        const n = Math.min(samples.length - off, FEED - npending);
        pending.set(samples.subarray(off, off + n), npending);
        npending += n;
        off += n;
        if (npending === FEED) {
            codec.rxFeed(pending.subarray(0, FEED));
            npending = 0;
            drain();
        }
    }
}

function startOver() {
    npending = 0;
    resampler = rate === RATE ? null : new Resampler(rate, RATE);
    codec.rxReset();
}

function handle(msg) {
    switch (msg.type) {
    case 'config':
        if (msg.rate && msg.rate !== rate) { rate = msg.rate; startOver(); }
        if (msg.band) codec.rxBand(msg.band[0], msg.band[1]);
        if (msg.strip) { strip = msg.strip; codec.rxPsd(strip.lowHz, strip.highHz, strip.bins); }
        break;
    case 'pcm': {
        inGap = false;
        const s = msg.samples;
        if (resampler) feed(resampler.process(s));
        else { const f = new Float32Array(s.length); for (let i = 0; i < s.length; i++) f[i] = s[i] / 32768; feed(f); }
        break;
    }
    case 'gap':
        // Our own over is not for the decoder, and what was arriving when
        // it began cannot be finished: drop the audio, close the messages
        // (the modem does that on the pass after a reset).
        if (!inGap) { inGap = true; startOver(); }
        break;
    case 'reset':
        startOver();
        break;
    }
}

self.onmessage = (e) => {
    if (!codec) { queue.push(e.data); return; }
    try { handle(e.data); } catch (err) { post({ type: 'error', message: String(err && err.message || err) }); }
};

(async () => {
    try {
        const opts = self.JTTY_WASM_URL ? { create: (await import(self.JTTY_WASM_URL)).default } : undefined;
        codec = await jttyInit(opts);
        if (!codec.rxInit()) throw new Error('receiver not created');
        codec.rxPsd(strip.lowHz, strip.highHz, strip.bins);
        resampler = rate === RATE ? null : new Resampler(rate, RATE);
        post({ type: 'ready' });
        const q = queue; queue = [];
        for (const m of q) self.onmessage({ data: m });
    } catch (err) {
        post({ type: 'error', message: 'JTTY modem failed to load: ' + String(err && err.message || err) });
    }
})();
