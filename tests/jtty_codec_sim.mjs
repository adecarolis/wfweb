// JTTY codec under node: the bridge (resources/web-shared/jtty.mjs), the
// wasm modem both builds ship (resources/web-standalone/wasm/jtty.mjs) and
// the real decoder worker (resources/web-shared/jtty-worker.js).
//
//   node tests/jtty_codec_sim.mjs                  all the checks (~1 min)
//   node tests/jtty_codec_sim.mjs --sample f.wav   also WSJT-X's sample recording
//   node tests/jtty_codec_sim.mjs --wav out.wav "CQ K1ABC CQ" [f0]
//        writes one of our overs as a 12 kHz WAV, for WSJT-X to decode
//        (File > Open): the proof our transmit side is right for others
//   node tests/jtty_codec_sim.mjs --sweep          decode rate against SNR
//
// What is checked:
//   - the spec's ten 34-bit vectors (jtty_source_encoding.txt) decode to
//     their meaning and pack back to the same bits;
//   - the packer's frame counts for the design document's examples;
//   - the over model (JttyOver): native serial forms in one frame, typed
//     overs released a word at a time come out as the typed text whatever
//     the pacing, filler when idle, a message closed before a receiver's 80
//     characters, Backspace, a cut;
//   - stripFiller against WSJT-X's own test rows;
//   - the streaming synthesizer equals the modem's one-shot waveform;
//   - the worker decodes our overs at 12, 48 and 8 kHz, at -10 and -12 dB
//     (2500 Hz), two stations at once, a typed over with filler in it, a
//     long over without EOM (rolled over, not cut at 80 characters), stays
//     silent on noise, and starts over after a gap.
// Exit status 0 when everything passes.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const SHARED = path.resolve(here, '..', 'resources', 'web-shared');
const WASM = path.resolve(here, '..', 'resources', 'web-standalone', 'wasm', 'jtty.mjs');

const J = await import(pathToFileURL(path.join(SHARED, 'jtty.mjs')).href);
const codec = await J.jttyInit({ create: (await import(pathToFileURL(WASM).href)).default });

let failures = 0;
function check(ok, what, detail) {
    if (ok) { console.log('  ok   ' + what); return; }
    failures++;
    console.log('  FAIL ' + what + (detail !== undefined ? '\n       ' + String(detail) : ''));
}
const eq = (got, want, what) => check(JSON.stringify(got) === JSON.stringify(want), what, 'got ' + JSON.stringify(got) + ', want ' + JSON.stringify(want));

// ---- signal ----------------------------------------------------------------
let seed = 0x9e3779b9;
function rand() { seed |= 0; seed = seed + 0x6D2B79F5 | 0; let t = Math.imul(seed ^ seed >>> 15, 1 | seed); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296; }
function gaussian() { let u = 0; while (u === 0) u = rand(); return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * rand()); }

const AMP = 0.02;       // of full scale: leaves room for the noise at -12 dB and 48 kHz

// Float32 at 12 kHz of an over's frames at f0, amplitude AMP.
function overAudio(over, f0) {
    const synth = new J.JttySynth({ f0, amplitude: AMP });
    while (!over.finished) synth.push(over.nextFrame().tones);
    synth.end();
    return synth.pull(synth.total);
}
function lineAudio(text, f0) {
    const over = new J.JttyOver(codec);
    over.line(text);
    over.end();
    return overAudio(over, f0);
}

// Offline windowed-sinc resampling of a 12 kHz signal to `rate`.
function resample(x, rate) {
    if (rate === 12000) return x;
    const step = 12000 / rate, fc = 0.9 * Math.min(1, rate / 12000), half = Math.ceil(10 / fc);
    const out = new Float32Array(Math.floor(x.length / step));
    for (let i = 0; i < out.length; i++) {
        const t = i * step, i0 = Math.floor(t);
        let acc = 0;
        for (let k = i0 - half + 1; k <= i0 + half; k++) {
            if (k < 0 || k >= x.length) continue;
            const d = k - t;
            const w = 0.5 + 0.5 * Math.cos(Math.PI * d / half);
            acc += x[k] * w * (d === 0 ? fc : Math.sin(Math.PI * fc * d) / (Math.PI * d));
        }
        out[i] = acc;
    }
    return out;
}

// `parts`: [{audio (12 kHz), at (s)}] mixed over `seconds` of noise at
// `snr` dB (2500 Hz, against one signal of amplitude AMP); Int16 at `rate`.
function scene(parts, seconds, snr, rate) {
    const mix = new Float32Array(Math.round(seconds * 12000));
    for (const p of parts) {
        const at = Math.round(p.at * 12000);
        for (let i = 0; i < p.audio.length && at + i < mix.length; i++) mix[at + i] += p.audio[i];
    }
    const x = resample(mix, rate);
    const sigma = Math.sqrt(0.5 * AMP * AMP * (rate / 2 / 2500) / Math.pow(10, snr / 10));
    const out = new Int16Array(x.length);
    for (let i = 0; i < x.length; i++) {
        const v = Math.round((x[i] + sigma * gaussian()) * 32768);
        out[i] = v > 32767 ? 32767 : v < -32768 ? -32768 : v;
    }
    return out;
}

// ---- worker shim -----------------------------------------------------------
globalThis.self = globalThis;
self.JTTY_WASM_URL = pathToFileURL(WASM).href;
const replies = [];
globalThis.postMessage = (m) => replies.push(m);
await import(pathToFileURL(path.join(SHARED, 'jtty-worker.js')).href);
for (let i = 0; i < 200 && !replies.some(r => r.type === 'ready' || r.type === 'error'); i++) await new Promise(r => setTimeout(r, 10));
const post = (m) => self.onmessage({ data: m });

// Feeds Int16 audio in 20 ms chunks, as handleAudioData does. Returns the
// messages (the last state of each id, in order) and the spectrum lines.
function listen(pcm, rate, opts) {
    replies.length = 0;
    if (!(opts && opts.keep)) post({ type: 'reset' });
    post({ type: 'config', rate });
    const chunk = Math.round(rate * 0.02);
    for (let i = 0; i < pcm.length; i += chunk) post({ type: 'pcm', samples: pcm.slice(i, i + chunk) });
    const byId = new Map();
    for (const r of replies) if (r.type === 'msg') byId.set(r.id, r);
    return {
        msgs: [...byId.values()],
        texts: [...byId.values()].map(m => m.text).filter(t => t !== ''),
        lines: replies.filter(r => r.type === 'spectrum'),
        errors: replies.filter(r => r.type === 'error'),
    };
}

// ---- modes of use ----------------------------------------------------------
function writeWav(file, pcm, rate) {
    const b = Buffer.alloc(44 + pcm.length * 2);
    b.write('RIFF', 0); b.writeUInt32LE(36 + pcm.length * 2, 4); b.write('WAVEfmt ', 8);
    b.writeUInt32LE(16, 16); b.writeUInt16LE(1, 20); b.writeUInt16LE(1, 22);
    b.writeUInt32LE(rate, 24); b.writeUInt32LE(rate * 2, 28); b.writeUInt16LE(2, 32); b.writeUInt16LE(16, 34);
    b.write('data', 36); b.writeUInt32LE(pcm.length * 2, 40);
    for (let i = 0; i < pcm.length; i++) b.writeInt16LE(pcm[i], 44 + i * 2);
    fs.writeFileSync(file, b);
}
function readWav(file) {
    const b = fs.readFileSync(file);
    let off = 12, rate = 0, data = null;
    while (off + 8 <= b.length) {
        const id = b.toString('ascii', off, off + 4), len = b.readUInt32LE(off + 4);
        if (id === 'fmt ') rate = b.readUInt32LE(off + 12);
        if (id === 'data') data = new Int16Array(b.buffer.slice(b.byteOffset + off + 8, b.byteOffset + off + 8 + Math.min(len, b.length - off - 8) & ~1));
        off += 8 + len + (len & 1);
    }
    return { rate, data };
}

const args = process.argv.slice(2);
if (args[0] === '--wav') {
    const f0 = parseFloat(args[3] || '1500');
    const audio = lineAudio(args[2], f0);
    const pcm = scene([{ audio: audio.map(v => v * 10), at: 1 }], audio.length / 12000 + 3, 60, 12000);
    writeWav(args[1], pcm, 12000);
    const r = codec.packLine(args[2]);
    console.log(`${args[1]}: ${JSON.stringify(r.norm)} in ${r.payloads.length} frame(s) at ${f0} Hz, ${(pcm.length / 12000).toFixed(1)} s`);
    process.exit(0);
}
if (args[0] === '--noise') {
    // false decodes: minutes of plain noise, every message printed
    const minutes = parseInt(args[1] || '30', 10);
    let n = 0;
    for (let m = 0; m < minutes; m += 5) {
        const r = listen(scene([], 300, 0, 12000), 12000);
        for (const x of r.msgs) { n++; console.log(`  ${x.freq.toFixed(0).padStart(5)} Hz ${x.snr.toFixed(1).padStart(6)} dB  ${x.frames} frame(s)  ${JSON.stringify(x.raw)}`); }
    }
    console.log(`${n} false message(s) in ${minutes} min of noise`);
    process.exit(0);
}
if (args[0] === '--sweep') {
    const trials = parseInt(args[1] || '20', 10);
    console.log('SNR (2500 Hz)   1 frame   7 frames');
    for (const snr of [-16, -15, -14, -13, -12, -11, -10]) {
        let one = 0, seven = 0;
        for (let t = 0; t < trials; t++) {
            const f0 = 600 + 1800 * rand();
            if (listen(scene([{ audio: lineAudio('CQ K1ABC CQ', f0), at: 1 + rand() }], 9, snr, 12000), 12000).texts.includes('CQ K1ABC CQ')) one++;
            if (listen(scene([{ audio: lineAudio('NAME ALAN ES QTH NOTTINGHAM BTU', f0), at: 1 + rand() }], 20, snr, 12000), 12000).texts.includes('NAME ALAN ES QTH NOTTINGHAM BTU')) seven++;
        }
        console.log(`${String(snr).padStart(5)} dB      ${String(Math.round(100 * one / trials)).padStart(4)} %     ${String(Math.round(100 * seven / trials)).padStart(4)} %`);
    }
    process.exit(0);
}

// ---- 1. the spec's vectors -------------------------------------------------
console.log('Source coding');
const VECTORS = [
    [0x026F78D41, 'call', 'CQ K1ABC CQ', true],
    [0x20007B008, 'struct', '599 123', false],
    [0x20007B009, 'struct', '599 123', true],
    [0x2001BA019, 'struct', '599 CA', true],
    [0x00B790D29, 'struct', '599 05 NWT', true],
    [0x082C58029, 'struct', '1D EMA', true],
    [0x204E42D39, 'struct', '599 156 1749', true],
    [0x000000049, 'struct', 'AGN?', true],
    [0x04A198049, 'struct', 'FN42', true],
    [0x11395558D, 'text5', 'HELLO', true],
];
{
    const got = VECTORS.map(([n]) => { const a = codec.decodeAtom(J.payloadFromNumber(n)); return a && [a.kind, a.text, a.eom]; });
    eq(got, VECTORS.map(v => v.slice(1)), 'the ten vectors of jtty_source_encoding.txt decode to their meaning');
    const back = ['CQ K1ABC CQ', 'AGN?', 'FN42', 'HELLO', '1D EMA'].map(t => J.payloadHex(codec.packText(t).payloads[0]));
    back.push(J.payloadHex(codec.packMacro(8, '', '', 123).payloads[0]));
    eq(back, ['0x026F78D41', '0x000000049', '0x04A198049', '0x11395558D', '0x082C58029', '0x20007B009'], 'and pack back to the same bits (the serial through the native form)');
    check(codec.decodeAtom({ lo: 0xFFFFFFFF, hi: 3 }) === null && codec.decodeAtom({ lo: 2, hi: 0 }) === null, 'a payload outside the grammar, or with the reserved bit set, is refused');
    eq(J.payloadHex(J.text5('HELLO', true)), '0x11395558D', 'text5() builds the TEXT5 atom itself');
    eq(codec.decodeAtom(J.text5(J.FILLER, false)), { kind: 'text5', eom: false, text: '<<<<<' }, 'the filler frame is TEXT5 "<<<<<" without EOM');
    eq(codec.sync.join(''), '0223003213120', 'the sync tones');
}

// ---- 2. packer frame counts (jtty_design.md) -------------------------------
{
    const COUNTS = [['CQ K1ABC CQ', 1], ['CQ KA1ABC CQ', 1], ['WB9XYZ', 1], ['WB9XYZ TU CQ KA1ABC CQ', 2], ['WB9XYZ 599 123', 2],
        ['599 123', 1], ['599 MA', 1], ['599 FN42', 1], ['1D EMA', 1], ['599 001', 2], ['599 05', 2], ['599 BRUCE', 2],
        ['HI WB9XYZ', 2], ['TEST WB9XYZ', 2], ['K1ABC HELLO', 2]];
    const got = COUNTS.map(([t]) => { const r = codec.packText(t); return [r.norm, r.payloads.length, codec.render(r.payloads)]; });
    eq(got, COUNTS.map(([t, n]) => [t, n, t]), 'the packer: the design document\'s frame counts, each rendering its text');
}

// ---- 3. the over model -----------------------------------------------------
console.log('Over model');
{
    const kinds = (t) => { const r = codec.packLine(t); return [r.payloads.length, r.messages, r.payloads.map(p => codec.decodeAtom(p).eom)]; };
    eq(kinds('599 001'), [1, ['599 001'], [true]], '"599 001" is one frame (the native serial exchange)');
    eq(kinds('K1ABC 599 001'), [2, ['K1ABC 599 001'], [false, true]], '"K1ABC 599 001" is two, EOM on the last');
    eq(kinds('TU NOW K1ABC 599 007'), [2, ['TU NOW K1ABC 599 007'], [false, true]], '"TU NOW K1ABC 599 007" is two');
    eq(kinds('cq k1abc cq'), [1, ['CQ K1ABC CQ'], [true]], 'lower case is folded');
    eq(kinds('HELLO WORLD'), [3, ['HELLO WORLD'], [false, false, true]], 'plain text in fives');
    eq(kinds('café ~ ok')[1], ['CAF# # OK'], 'a character outside the alphabet becomes #');

    const long = 'THE QUICK BROWN FOX JUMPS OVER THE LAZY DOG AND THEN RUNS ALL THE WAY BACK HOME TO SLEEP FOR A WHILE BEFORE DINNER TIME';
    const r = codec.packLine(long);
    check(r.messages.length === 2 && r.messages.join(' ') === long && r.messages.every(m => m.length <= 80),
        'a line past 80 characters is two messages, split between words', JSON.stringify(r.messages));

    // typed overs: any pacing, any packing, the text comes out
    const words = ['CQ', 'K1ABC', 'DE', 'W9XYZ', 'HELLO', 'OM', 'TNX', 'FER', 'CALL', '599', '001', '123', 'NAME', 'ALAN', 'QTH',
        'NOTTINGHAM', 'TU', 'NOW', 'AGN?', 'RIG', 'IC-7300', 'ANT', 'DIPOLE', 'WX', 'RAIN', '73', 'GL', 'A'];
    let bad = 0, firstBad = '', fillers = 0, compact = 0;
    for (let trial = 0; trial < 300; trial++) {
        const n = 1 + Math.floor(rand() * 25);
        let text = '';
        for (let i = 0; i < n; i++) text += words[Math.floor(rand() * words.length)] + (rand() < 0.15 ? '\n' : ' ');
        const over = new J.JttyOver(codec, { holdback: trial % 3 === 0 ? 3 : 0 });
        let i = 0;
        for (let guard = 0; guard < 2000; guard++) {
            const k = Math.floor(rand() * 12);
            if (i < text.length) { over.type(text.slice(i, i + k)); i += k; if (i >= text.length) over.end(); }
            if (over.finished) break;
            over.nextFrame();
        }
        const got = over.messages().join(' ');
        const want = text.replace(/\s+/g, ' ').trim();
        let longest = 0, cur = 0, framesOk = true;
        for (const f of over.frames) {
            cur += f.text.length; longest = Math.max(longest, cur); if (f.eom) cur = 0;
            if (f.filler) fillers++;
            const a = codec.decodeAtom(f.payload);
            if (a.kind !== 'text5') compact++;
            if ((a.kind === 'text5' ? a.text : a.text + ' ') !== f.text || a.eom !== f.eom) framesOk = false;
        }
        if (got !== want || longest > 80 || over.pending || !framesOk || !over.chars.every(c => c.state === 'sending')) {
            bad++;
            if (!firstBad) firstBad = `want ${JSON.stringify(want)}\n       got  ${JSON.stringify(got)} longest ${longest}`;
        }
    }
    check(bad === 0, '300 typed overs at random pacing come out as typed, no message past 80 characters', firstBad);
    check(fillers > 100 && compact > 300, `with filler while waiting (${fillers} frames) and compact atoms (${compact})`);

    // a word waits for its space; a pause lets it go
    let o = new J.JttyOver(codec);
    o.type('HELLO OM HO');
    eq([o.nextFrame().text, o.nextFrame().text, o.nextFrame().filler, o.pending], ['HELLO', ' OM  ', true, 2], 'the word being typed waits: filler meanwhile');
    o.settle();
    eq([o.nextFrame().text, o.nextFrame().filler], ['HO   ', true], 'settle() (a pause) lets it go');

    // Enter after the pause already let the text go: the message is closed
    // by a frame of its own, else a receiver runs the next one into it
    o = new J.JttyOver(codec);
    o.type('HELLO');
    o.settle();
    const hello = o.nextFrame();
    o.flush();
    const closing = o.nextFrame();
    o.type('NEXT ');
    const next = o.nextFrame();
    eq([hello.text, hello.eom, closing.filler, closing.eom, codec.decodeAtom(closing.payload).eom, next.text, o.messages()],
       ['HELLO', false, true, true, true, 'NEXT ', ['HELLO', 'NEXT']], 'Enter after a pause sends the EOM on a filler frame');
    check(o.chars[4].eol === true, 'and the display marks the message end');
    // the same at END: the over is not finished until that frame is out
    o = new J.JttyOver(codec);
    o.type('HELLO OM');
    o.settle();
    o.nextFrame(); o.nextFrame();
    o.end();
    const before = o.finished, last = o.nextFrame();
    eq([before, last.filler, last.eom, o.finished], [false, true, true, true], 'END after a pause closes the message before the key drops');
    // a line (a macro) after text that has gone out continues its message: no frame spent
    o = new J.JttyOver(codec);
    o.type('TNX ');
    o.nextFrame();
    o.line('BTU K1ABC');
    const cont = [];
    while (!o.idle) cont.push(o.nextFrame());
    check(cont.every(f => !f.filler) && cont[cont.length - 1].eom && o.messages().join('|') === 'TNX BTU K1ABC',
        'a macro after text already sent continues that message, EOM on its last atom', JSON.stringify(o.messages()));
    // while a word is still being typed, a line closes that message first
    o = new J.JttyOver(codec);
    o.type('TNX');
    o.line('BTU K1ABC');
    while (!o.idle) o.nextFrame();
    eq(o.messages(), ['TNX', 'BTU K1ABC'], 'a macro over a half-typed word closes that message first');

    // Backspace
    o = new J.JttyOver(codec);
    o.type('HELLOWORLD AB');
    o.nextFrame();                                  // "HELLO": the rest of the word is committed
    let taken = 0;
    while (o.backspace()) taken++;
    eq([taken, o.chars.map(c => c.ch).join('')], [3, 'HELLOWORLD'], 'Backspace takes back what is typed, not the rest of a word on the air');

    // idle: filler frames, closed before a receiver's limit; then the key drops
    o = new J.JttyOver(codec);
    o.type('HI ');
    const run = [];
    for (let i = 0; i < 40; i++) run.push(o.nextFrame());
    let cur = 0, longest = 0;
    for (const f of run) { cur += f.text.length; longest = Math.max(longest, cur); if (f.eom) cur = 0; }
    check(longest <= 80 && run.filter(f => f.eom).length >= 2 && o.fillerRun === 39 && o.fillerRun >= J.FILLER_LIMIT_FRAMES,
        'idle filler is closed into messages of at most 80 characters, and counted for the time-out');
    eq(o.messages(), ['HI'], 'and shows as nothing');

    // a cut
    o = new J.JttyOver(codec);
    o.type('ONE TWO THREE FOUR ');
    o.nextFrame();
    o.cut();
    eq([o.chars.map(c => c.ch).join(''), o.finished], ['ONE T', true], 'a cut keeps what went out and drops the rest');
}

// ---- 4. filler on receive --------------------------------------------------
{
    const ROWS = [['CQ CQ DE K1ABC', 'CQ CQ DE K1ABC'], ['OVER<<<<<THE', 'OVER THE'], ['OVER<<<<<<THE', 'OVER <THE'],
        ['OVER<<<<<<<<<<THE', 'OVER THE'], ['OVER<<<<<<<<<<<<THE', 'OVER <<THE'], ['OVER <<<<< <<<<< THE', 'OVER THE'],
        ['OVER<<<<< <<<<<THE', 'OVER THE'], ['OVER  <<<<<   <<<<<\t THE', 'OVER THE'], ['<<<<< <<<<< OVER', 'OVER'],
        ['OVER <<<<< <<<<<', 'OVER'], ['OVER <<<<<', 'OVER'], ['<<<<< <<<<<', ''], ['<<<<<', ''], ['A <<<<<<<<< B', 'A <<<< B'],
        ['A<<<<<B <<<<< C', 'A B C'], ['HI ... THE<<<<< ... X', 'HI ... THE ... X']];
    eq(ROWS.map(r => J.stripFiller(r[0])), ROWS.map(r => r[1]), 'stripFiller: WSJT-X\'s own test rows');
}

// ---- 5. the synthesizer ----------------------------------------------------
console.log('Synthesizer');
{
    const r = codec.packLine('K1ABC 599 001');
    const tones = [];
    for (const p of r.payloads) tones.push(...codec.frameTones(p));
    const ref = codec.modWave(Uint8Array.from(tones), 1500);
    const s = new J.JttySynth({ f0: 1500, amplitude: 1 });
    const out = [];
    for (let i = 0; i < tones.length;) {
        const n = 1 + (i * 7) % 11;
        s.push(tones.slice(i, i + n)); i += n;
        for (let ch = s.pull(333); ch.length; ch = s.pull(333)) out.push(...ch);
    }
    const before = out.length;
    s.end();
    for (let ch = s.pull(500); ch.length; ch = s.pull(500)) out.push(...ch);
    let maxd = 0;
    for (let k = 0; k < ref.length; k++) maxd = Math.max(maxd, Math.abs(ref[k] - out[k]));
    check(ref.length === out.length && ref.length === 2 * J.FRAME_SAMPLES + 2 * J.RAMP && maxd < 1e-6 && s.done,
        `rendered in pieces it is the modem's one-shot waveform (max difference ${maxd.toExponential(1)})`);
    check(before === tones.length * J.NSPS + J.RAMP - 2 * J.NSPS, 'and holds back two symbols until the over ends');
}

// ---- 6. the worker ---------------------------------------------------------
console.log('Decoder worker');
check(replies.some(r => r.type === 'ready') && !replies.some(r => r.type === 'error'), 'loads the modem', JSON.stringify(replies.filter(r => r.type === 'error')));
{
    const text = 'K1ABC DE W9XYZ 599 001';
    for (const rate of [12000, 48000, 8000, 16000]) {
        const r = listen(scene([{ audio: lineAudio(text, 1500), at: 1 }], 12, 25, rate), rate);
        const m = r.msgs.find(x => x.text === text);
        check(!!m && m.done && !m.gap && Math.abs(m.freq - 1500) < 4 && r.texts.length === 1,
            `${rate / 1000} kHz: ${JSON.stringify(text)} at ${m ? m.freq.toFixed(1) : '?'} Hz, ${m ? m.snr.toFixed(0) : '?'} dB`, JSON.stringify(r.texts));
        if (rate === 48000) {
            const l = r.lines[r.lines.length >> 1];
            check(r.lines.length > 60 && l.line.length === 600 && Math.abs(l.binHz - 5) < 1e-6 && l.lowHz === 0,
                `and ${r.lines.length} waterfall lines of 600 bins`);
            // the over's band stands out of the line taken in its middle
            const mid = r.lines[Math.round(r.lines.length * 3 / 12)].line;
            const inBand = Math.max(...mid.subarray(300, 320)), off = Math.max(...mid.subarray(100, 120));
            check(inBand > off + 15, `with the signal ${Math.round(inBand - off)} dB above the noise at 1500 Hz`);
        }
    }
    for (const [snr, trials, need] of [[-10, 6, 6], [-12, 8, 7]]) {
        let ok = 0;
        for (let t = 0; t < trials; t++) {
            const f0 = 500 + 2000 * rand();
            if (listen(scene([{ audio: lineAudio('CQ K1ABC CQ', f0), at: 1 + rand() }], 9, snr, 12000), 12000).texts.includes('CQ K1ABC CQ')) ok++;
        }
        check(ok >= need, `${snr} dB: ${ok} of ${trials} single frames`);
    }
    {
        const r = listen(scene([{ audio: lineAudio('NAME ALAN ES QTH NOTTINGHAM BTU', 900), at: 1 }], 20, -10, 48000), 48000);
        check(r.texts.includes('NAME ALAN ES QTH NOTTINGHAM BTU'), '-10 dB at 48 kHz: seven frames whole', JSON.stringify(r.texts));
    }
    {
        const r = listen(scene([{ audio: lineAudio('CQ K1ABC CQ', 700), at: 1 }, { audio: lineAudio('W9XYZ DE DL1ABC 599 123', 1900), at: 1.7 }], 14, 10, 12000), 12000);
        eq(r.texts.slice().sort(), ['CQ K1ABC CQ', 'W9XYZ DE DL1ABC 599 123'], 'two stations at once, 1200 Hz apart');
    }
    {
        // a typed over: words as they come, filler in the pauses
        const over = new J.JttyOver(codec);
        const typed = ['GM OM ', '', '', 'TNX FER CALL ', 'UR 599 ', '', 'NAME IS ALAN', '', ' BTU W9XYZ DE K1ABC'];
        const synth = new J.JttySynth({ f0: 1200, amplitude: AMP });
        for (const t of typed) { over.type(t); synth.push(over.nextFrame().tones); }
        over.end();
        while (!over.finished) synth.push(over.nextFrame().tones);
        synth.end();
        const fillers = over.frames.filter(f => f.filler).length;
        const r = listen(scene([{ audio: synth.pull(synth.total), at: 1 }], over.frames.length * J.FRAME_S + 8, 15, 12000), 12000);
        check(fillers >= 2 && JSON.stringify(r.texts) === JSON.stringify(over.messages()) && r.texts.join(' ') === 'GM OM TNX FER CALL UR 599 NAME IS ALAN BTU W9XYZ DE K1ABC',
            `a typed over with ${fillers} filler frames comes back as typed`, JSON.stringify(r.texts) + ' / raw ' + JSON.stringify(r.msgs.map(m => m.raw)));
    }
    {
        // a sender that never closes its message (a typed over from WSJT-X):
        // 30 TEXT5 frames without EOM must not be cut at 80 characters
        const text = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123ABCDEFGHIJKLMNOPQRSTUVWXYZ0123ABCDEFGHIJKLMNOPQRSTUVWXYZ0123ABCDEFGHIJKLMNOPQRSTUVWXYZ0123ABCDEFGHIJKLMNOPQRSTUVWXYZ0123';
        const synth = new J.JttySynth({ f0: 1500, amplitude: AMP });
        for (let i = 0; i < text.length; i += 5) synth.push(codec.frameTones(J.text5(text.slice(i, i + 5), false)));
        synth.end();
        const r = listen(scene([{ audio: synth.pull(synth.total), at: 1 }], 30 * J.FRAME_S + 8, 20, 12000), 12000);
        check(r.texts.length === 2 && r.texts.join('') === text && r.msgs.every(m => m.done),
            'a 150-character over without EOM rolls over into a second message', JSON.stringify(r.texts));
    }
    {
        // Not a law: a false frame passes the CRC-12 and the grammar about
        // once in an hour or two of noise (--noise measures it). The seed is
        // fixed here so this run is the same five minutes every time.
        seed = 0x1234567;
        const r = listen(scene([], 300, 0, 12000), 12000);
        check(r.msgs.length === 0, '5 minutes of noise: no message', JSON.stringify(r.msgs.map(m => [m.raw, m.freq, m.snr, m.frames])));
    }
    {
        // we transmit in the middle of somebody's message: it is closed, and
        // what comes after our over is decoded afresh
        const a = scene([{ audio: lineAudio('ONE TWO THREE FOUR FIVE SIX', 1500), at: 1 }], 7, 20, 12000);
        const first = listen(a, 12000);
        post({ type: 'gap', samples: 24000 });
        post({ type: 'gap', samples: 24000 });
        const b = scene([{ audio: lineAudio('CQ K1ABC CQ', 1500), at: 1 }], 8, 20, 12000);
        const second = listen(b, 12000, { keep: true });
        const cut = second.msgs.find(m => m.text.startsWith('ONE TWO'));
        check(first.msgs.length === 1 && !first.msgs[0].done && !!cut && cut.done && second.texts.includes('CQ K1ABC CQ'),
            'a gap (our over) closes the message that was arriving; the next one is decoded', JSON.stringify(second.msgs.map(m => [m.text, m.done])));
    }
}

// ---- 7. WSJT-X's sample recording -----------------------------------------
if (args[0] === '--sample') {
    console.log('WSJT-X sample recording');
    const wav = readWav(args[1]);
    const r = listen(wav.data, wav.rate);
    for (const m of r.msgs) console.log(`       ${m.freq.toFixed(0).padStart(5)} Hz ${m.snr.toFixed(0).padStart(4)} dB  ${m.text}${m.gap ? '   (a frame lost)' : ''}`);
    const want = ['OK2PDH PD1ADA +12 OPR GEERT', 'PD1ADA', 'OK2PDH PD1ADA R+12'];
    check(want.every(t => r.texts.includes(t)), 'the three messages the modem copies whole are there', JSON.stringify(r.texts));
    check(r.texts.some(t => t.startsWith('GLAD TO BE 1ST JTTY')), 'and the long one, in part');
}

console.log(failures ? `\n${failures} check(s) FAILED` : '\nall passed');
process.exit(failures ? 1 : 0);
