// Drives resources/web-shared/contest-clips.mjs under node: the clip key
// set and file names, the WAV codec, trimming and normalising, the
// resampler, the marker parser and the splicer's gap arithmetic, plus the
// server store against a fake fetch.  Exit code 1 on the first failed check.
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const C = await import(path.join(here, '../resources/web-shared/contest-clips.mjs'));
const K = await import(path.join(here, '../resources/web-shared/contest-keyer.mjs'));

let failures = 0;
function check(ok, msg) { console.log((ok ? 'PASS ' : 'FAIL ') + msg); if (!ok) failures++; }
const eq = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const tone = (hz, ms, rate, amp) => { const n = Math.round(ms * rate / 1000); const p = new Float32Array(n); for (let i = 0; i < n; i++) p[i] = (amp || 0.5) * Math.sin(2 * Math.PI * hz * i / rate); return p; };
const rms = (p) => Math.sqrt(p.reduce((a, v) => a + v * v, 0) / Math.max(1, p.length));

console.log('--- keys');
{
    check(C.CLIP_KEYS.length === 52 && C.CLIP_KEYS.includes('K+') && !C.CLIP_KEYS.includes('B+') && C.CLIP_KEYS.includes('/'), '52 keys: letters, the 15 alternates, digits, stroke');
    check(C.ALT_LETTERS.split('').every(ch => K.ALT_PHONETICS[ch]) && Object.keys(K.ALT_PHONETICS).length === C.ALT_LETTERS.length, 'alternate letters match the keyer table');
    check(C.clipFileName('K+') === 'K_alt' && C.clipFileName('/') === 'stroke' && C.clipFileName('7') === '7' && C.clipKeyFromName('K_alt') === 'K+' && C.clipKeyFromName('stroke') === '/', 'file names round-trip');
    check(C.CLIP_OPEN === K.CLIP_OPEN && C.CLIP_CLOSE === K.CLIP_CLOSE, 'marker code points match the keyer');
}

console.log('--- parseSpoken');
{
    const segs = C.parseSpoken(K.phoneticize('CQ contest K1FM K1FM contest'));
    check(eq(segs, [{ tts: 'C Q contest' }, { clips: ['K', '1', 'F', 'M'] }, { clips: ['K+', '1', 'F+', 'M+'] }, { tts: 'contest' }]), 'CQ splits into text, two calls, text: ' + JSON.stringify(segs));
    const ex = C.parseSpoken(K.expandMessage('{SENTRST} {EXCH}', { form: 'voice', sentRst: '59', sentExchange: '#', serial: () => 7, myCall: 'K1FM', numbers: 'digits', lang: 'en' }).spoken);
    check(eq(ex, [{ clips: ['5', '9'] }, { clips: ['0', '7'] }]), 'report and serial are two number groups: ' + JSON.stringify(ex));
    check(eq(C.parseSpoken('again?'), [{ tts: 'again?' }]) && eq(C.parseSpoken(''), []), 'plain text and empty');
    check(eq(C.parseSpoken('⁅W 1 A W / 7⁆?'), [{ clips: ['W', '1', 'A', 'W', '/', '7'] }]), 'stroke inside a call; a lone question mark is not a piece to synthesize');
}

console.log('--- word clips');
{
    check(C.isWordKey('K1FM') && C.isWordKey('59') && C.isWordKey('F/K1FM') && C.isWordKey('A'.repeat(16)), 'a word key: 2 to 16 of A-Z 0-9 /');
    check(!C.isWordKey('K') && !C.isWordKey('k1fm') && !C.isWordKey('K+') && !C.isWordKey('A'.repeat(17)) && !C.isWordKey('CQ TEST') && !C.isWordKey(''), 'not one: a single letter, lower case, an alternate, too long, two words');
    check(C.wordKey(' k1fm ') === 'K1FM' && C.wordKey('cq!') === '' && C.wordKey('x') === '', 'wordKey normalises what is typed, or refuses it');
    check(C.clipFileName('K1FM') === 'w_K1FM' && C.clipFileName('F/K1FM') === 'w_F-K1FM' && C.clipFileName('59') === 'w_59', 'file names: w_<word>, a stroke as a dash');
    check(C.clipKeyFromName('w_K1FM') === 'K1FM' && C.clipKeyFromName('w_F-K1FM') === 'F/K1FM' && C.clipKeyFromName('K_alt') === 'K+' && C.clipKeyFromName('7') === '7', 'and back, next to the letters');
    for (const k of C.CLIP_KEYS) if (C.isWordKey(k) || C.clipKeyFromName(C.clipFileName(k)) !== k) check(false, 'letter key ' + k + ' collides with the words');

    const words = new Set(['K1FM', '59', 'CQ', 'CONTEST', '001']);
    const ctx = { form: 'voice', words, myCall: 'K1FM', hisCall: 'W1AW', sentRst: '59', sentExchange: '{SENTRST} #', serial: () => 1, numbers: 'digits', lang: 'en' };
    const cq = C.parseSpoken(K.expandMessage('cq contest * * contest', ctx).spoken);
    check(eq(cq.map(sg => sg.word || '?'), ['CQ', 'CONTEST', 'K1FM', 'K1FM', 'CONTEST']), 'a CQ of recorded words is five word clips: ' + JSON.stringify(cq));
    check(cq[0].tts === 'C Q' && cq[2].tts === 'Kilo one, Foxtrot Mike' && cq[3].tts === 'Kilowatt one, Florida Mexico', 'each carries what to say without its clip');
    const ex = C.parseSpoken(K.expandMessage('! {SENTRST} {EXCH}', ctx).spoken);
    check(eq(ex, [{ clips: ['W', '1', 'A', 'W'] }, { word: '59', tts: 'five nine' }, { word: '59', tts: 'five nine' }, { word: '001', tts: 'zero one' }]), 'his call is spelled, the report and the serial are words: ' + JSON.stringify(ex));
    const tu = C.parseSpoken(K.expandMessage('tu *, qrz?', ctx).spoken);
    check(eq(tu, [{ tts: 'thanks' }, { word: 'K1FM', tts: 'Kilo one, Foxtrot Mike' }, { tts: 'Q R Z?' }]), 'punctuation after a word stays outside it: ' + JSON.stringify(tu));
    check(K.plainSpoken(K.expandMessage('cq contest * * contest', ctx).spoken, 'en') === 'C Q contest Kilo one, Foxtrot Mike, Kilowatt one, Florida Mexico, contest', 'with the clips off the same message reads as before: ' + K.plainSpoken(K.expandMessage('cq contest * * contest', ctx).spoken, 'en'));
    check(K.expandMessage('cq contest * *', Object.assign({}, ctx, { form: 'cw' })).spoken === 'CQ CONTEST K1FM K1FM', 'the CW form knows nothing of word clips');

    // the splicer: a word from its clip, the fallback words when there is none
    const asked = [];
    const o = {
        tts: async (t) => { asked.push('tts:' + t); return new Float32Array(1200); },
        clip: async (k) => { asked.push('clip:' + k); return new Float32Array(2400); },
        word: async (k) => { asked.push('word:' + k); return k === '59' ? null : new Float32Array(6000); }
    };
    const segs = [{ word: 'CQ', tts: 'C Q' }, { word: 'K1FM', tts: 'Kilo one' }, { clips: ['W', '1'] }, { word: '59', tts: 'five nine' }, { tts: 'thanks' }];
    const pcm = await C.assemble(segs, o);
    check(eq(asked, ['word:CQ', 'word:K1FM', 'clip:W', 'clip:1', 'word:59', 'tts:five nine', 'tts:thanks']), 'a missing word clip falls back to its words: ' + asked.join(','));
    const want = 6000 + 1200 /*word gap*/ + 6000 + 1200 + (2400 + 720 + 2400) + 3000 /*group gap*/ + 1200 + 1200 /*word gap*/ + 1200;
    check(pcm.length === want, 'gaps: 100 ms after a word, 250 after a spelled group: ' + pcm.length + ' / ' + want);
    check(C.assembledMs(segs, { tts: () => 100, clip: () => 200, word: () => 500 }) === 500 + 100 + 500 + 100 + (200 + 60 + 200) + 250 + 500 + 100 + 100, 'assembledMs counts the same gaps');
}

console.log('--- auto trim, fades, cut');
{
    const R = 12000;
    const noise = (n, amp, seed) => { const p = new Float32Array(n); let x = seed || 1; for (let i = 0; i < n; i++) { x = (x * 1103515245 + 12345) & 0x7fffffff; p[i] = amp * (x / 0x3fffffff - 1); } return p; };
    const mix = (len, parts) => { const p = new Float32Array(len); for (const [at, buf] of parts) for (let i = 0; i < buf.length && at + i < len; i++) p[at + i] += buf[i]; return p; };
    const at = (msv) => Math.round(msv * R / 1000);
    const near = (got, wantMs, tolMs) => Math.abs(got * 1000 / R - wantMs) <= tolMs;

    // a word of 300 ms at 0.8 s in a 2 s take, with steady receiver noise 26 dB under it
    const take = mix(at(2000), [[0, noise(at(2000), 0.02, 7)], [at(800), tone(300, 300, R, 0.4)]]);
    const t = C.autoTrim(take, R);
    check(t.found && near(t.start, 785, 25) && near(t.end, 1130, 35), 'a word in steady noise is found: ' + Math.round(t.start / 12) + '..' + Math.round(t.end / 12) + ' ms (word 800..1100)');
    const old = C.trimSilence(take, R);
    check(old.length > at(1900), 'the old relative trim cut nothing there (' + Math.round(old.length / 12) + ' ms of 2000)');

    // a 10 ms click at 100 ms (the mouse), then the word
    const click = mix(at(2000), [[0, noise(at(2000), 0.003, 3)], [at(100), tone(2000, 10, R, 0.9)], [at(900), tone(300, 250, R, 0.4)]]);
    const tc = C.autoTrim(click, R);
    check(tc.found && tc.start > at(700) && near(tc.end, 1180, 40), 'a click before the word is not the word: starts at ' + Math.round(tc.start / 12) + ' ms');

    // a noise a second after the word (a chair, the stop click held long): left out
    const late = mix(at(3000), [[0, noise(at(3000), 0.003, 5)], [at(500), tone(300, 300, R, 0.4)], [at(2000), tone(500, 120, R, 0.2)]]);
    const tl = C.autoTrim(late, R);
    check(tl.found && near(tl.end, 830, 40), 'a sound a second later is not part of the word: ends at ' + Math.round(tl.end / 12) + ' ms');

    // a stop inside the word (150 ms of closure) keeps both halves
    const stop = mix(at(2000), [[0, noise(at(2000), 0.003, 9)], [at(500), tone(300, 200, R, 0.4)], [at(850), tone(300, 150, R, 0.3)]]);
    const ts = C.autoTrim(stop, R);
    check(ts.found && near(ts.start, 485, 25) && near(ts.end, 1030, 40), 'a closure inside the word does not split it: ' + Math.round(ts.start / 12) + '..' + Math.round(ts.end / 12) + ' ms');

    // a soft onset: 80 ms 20 dB under the body is kept
    const soft = mix(at(1500), [[0, noise(at(1500), 0.001, 11)], [at(420), tone(250, 80, R, 0.04)], [at(500), tone(300, 300, R, 0.4)]]);
    const tso = C.autoTrim(soft, R);
    check(tso.found && tso.start <= at(425), 'a soft onset is inside the cut: starts at ' + Math.round(tso.start / 12) + ' ms (onset 420)');

    check(!C.autoTrim(noise(at(1000), 0.02, 2), R).found && !C.autoTrim(new Float32Array(at(1000)), R).found, 'noise alone, or silence: nothing found, the whole take stays');
    const none = C.autoTrim(noise(at(1000), 0.02, 2), R);
    check(none.start === 0 && none.end === at(1000), 'and the handles are at the ends');

    const f = C.fadeEdges(new Float32Array(1200).fill(1), R, 5);
    check(f[0] === 0 && f[59] < 1 && f[60] === 1 && f[600] === 1 && f[1199] === 0 && f[1140] < 1 && f[1139] === 1, 'fades: 5 ms in, 5 ms out, flat between');
    const cut = C.cutClip(take, t.start, t.end, R);
    let pk = 0; for (const v of cut) pk = Math.max(pk, Math.abs(v));
    check(cut.length === t.end - t.start && Math.abs(cut[0]) < 1e-6 && Math.abs(cut[cut.length - 1]) < 1e-6 && Math.abs(pk - Math.pow(10, -3 / 20)) < 0.01, 'cutClip: the selection, starting and ending at zero, at -3 dBFS');
    check(C.cutClip(take, -50, 1e9, R).length === take.length && C.cutClip(take, 500, 100, R).length === 0, 'cutClip clamps a selection to the take');
}

console.log('--- shipped phrases cover the default voice messages');
{
    const K = await import('../resources/web-shared/contest-keyer.mjs');
    const fs = await import('node:fs');
    const dir = new URL('../resources/web-shared/contest-letters/', import.meta.url);
    const phrases = JSON.parse(fs.readFileSync(new URL('phrases.json', dir), 'utf8'));
    check(C.phraseKey('  C Q   Contest. ') === 'c q contest' && C.phraseKey('Q S O before, thanks') === 'q s o before thanks' && C.phraseKey('Again?') === 'again?' && C.phraseKey('? contest') === 'contest', 'phraseKey: case, spacing and , . do not count, ? does except at the start (the end of a spelled call)');
    const mc = K.parseMc(K.DEFAULT_MC_VOICE), missing = [];
    let pieces = 0;
    for (const set of ['run', 'sp']) for (const line of mc[set]) {
        // the exchange is the contest's and is not wording: left empty here
        const ctx = { form: 'voice', lang: 'en', myCall: 'K1FM', hisCall: 'W1AW', lastLoggedCall: 'W1AW', serial: () => 1, sentExchange: '', sentRst: '59', grid: 'FN31', numbers: 'digits', words: new Set(), keyText: () => '' };
        for (const sg of C.parseSpoken(K.expandMessage(K.splitMcLine(line).text, ctx).spoken)) if (sg.tts) { pieces++; if (!phrases.phrases[C.phraseKey(sg.tts)]) missing.push(sg.tts); }
    }
    check(pieces >= 8 && missing.length === 0, `every piece of text in the default messages has a shipped phrase (${pieces} pieces${missing.length ? ', missing: ' + missing.join(' | ') : ''})`);
    const files = [].concat(...['phrases', 'words', 'ask', 'letters', 'digits'].map(k => Object.values(phrases[k])));
    check(files.length > 150 && files.every(f => C.decodeWav(new Uint8Array(fs.readFileSync(new URL(f, dir))).buffer).rate === 12000), `every file phrases.json names is a 12 kHz WAV (${files.length})`);
    const plan = (t) => { const p = C.phrasePlan(t, phrases); return p && p.map(x => x.file.replace(/\.wav$/, '') + (x.gapMs ? '+' + x.gapMs : '')).join(' '); };
    check(plan('C Q contest') === 'p_cq_contest' && plan('? contest') === 'p_contest', 'a whole shipped phrase is one clip, a leftover ? before it does not count');
    check(plan('again again?') === 'v_again q_again' && plan('you call again?') === 'v_you v_call q_again', 'other wording is spliced word by word, the question\'s last word in its asking form');
    check(plan('roger') === 'v_roger' && plan('C T') === 'l_C l_T' && plan('C T?') === 'l_C l_T' && plan('Q S O, thanks') === 'l_Q l_S l_O+150 v_thanks', 'letters in a run are said as letters; a comma leaves 150 ms');
    check(plan('is a dupe') === 'v_is v_a v_dupe' && plan('I copy') === 'v_i v_copy' && plan('5 N Y') === '5 l_N l_Y', 'a lone a / I is the word; digits are the digit clips');
    check(plan('thanks. QRZ?') === 'v_thanks+250 q_qrz' && plan('please QSY to 7.150') === null && plan('xylophone') === null && plan('') === null, 'a word outside the vocabulary leaves the whole piece to the voice');
    check(C.phrasePlan('thanks', null) === null, 'no table, no plan');
    check(plan('again???') === 'p_again' && plan('your call again???') === 'p_your_call_again' && plan('Your number again?') === 'p_your_number_again', 'the default questions are one clip each, however many question marks');
    // the strict voice names the words it has no clip for
    check(C.phraseMissing('thanks. QRZ?', phrases).length === 0 && C.phraseMissing('my antenna is a xylophone, thanks', phrases).join() === 'ANTENNA,XYLOPHONE', 'the words without a clip are named, once each: ' + C.phraseMissing('my antenna is a xylophone, thanks', phrases).join());
    const marked = '\u2045K 1 F M\u2046 my antenna \u2045=BOB|Bob\u2046 xylophone';
    check(C.spokenMissing(marked, phrases).join() === 'ANTENNA,XYLOPHONE' && C.spokenMissing('C Q contest \u2045K 1 F M\u2046', phrases).length === 0, 'in a whole message: spelled groups and recorded words are clips already: ' + C.spokenMissing(marked, phrases).join());
    check(C.phraseMissing('thanks', null).length === 1, 'no table: nothing can be said');
}

console.log('--- speed without pitch (timeStretch)');
{
    // a 150 Hz buzz with a slow envelope: the length follows the speed, the period does not
    const rate = 12000, n = rate * 2, x = new Float32Array(n);
    for (let i = 0; i < n; i++) { const ph = (i * 150 / rate) % 1; x[i] = (ph < 0.2 ? 1 - ph * 5 : 0) * (0.3 + 0.2 * Math.sin(2 * Math.PI * 3 * i / rate)); }
    const period = (y) => { let bl = 0, bv = -1; for (let lag = 40; lag < 160; lag++) { let a = 0; for (let j = 3000; j < 6000; j++) a += y[j] * y[j + lag]; if (a > bv) { bv = a; bl = lag; } } return bl; };
    let ok = true, said = [];
    for (const sp of [0.7, 0.85, 1.25, 1.5]) {
        const y = C.timeStretch(x, sp, rate);
        said.push(sp + ':' + y.length + '/' + period(y));
        if (Math.abs(y.length - n / sp) > 2 || Math.abs(period(y) - 80) > 1) ok = false;
    }
    check(ok, 'the length is the original over the speed, the pitch period stays 80 samples: ' + said.join(' '));
    check(C.timeStretch(x, 1, rate) === x && C.timeStretch(x, 1.01, rate) === x && C.timeStretch(new Float32Array(100), 1.5, rate).length === 100, '100 % (and a clip too short to work on) comes back untouched');
    let peak = 0; const y = C.timeStretch(x, 1.3, rate); for (let i = 0; i < y.length; i++) peak = Math.max(peak, Math.abs(y[i]));
    check(peak > 0.3 && peak < 0.6, 'no level jump: peak ' + peak.toFixed(2) + ' (0.5 in)');
}

console.log('--- WAV codec, trim, normalise');
{
    const p = tone(440, 200, 12000, 0.3);
    const back = C.decodeWav(C.encodeWav(p, 12000));
    check(back.rate === 12000 && back.pcm.length === p.length && Math.abs(back.pcm[100] - p[100]) < 1e-3, 'WAV round-trips at 12 kHz');
    const buf = C.encodeWav(p, 12000);
    check(buf.byteLength === 44 + p.length * 2 && new DataView(buf).getUint16(22, true) === 1 && new DataView(buf).getUint32(24, true) === 12000, 'header: mono, 12 kHz, PCM');
    let threw = false; try { C.decodeWav(new ArrayBuffer(10)); } catch (e) { threw = true; }
    check(threw, 'a non-WAV buffer is refused');
    // 300 ms silence, 200 ms word, 400 ms silence
    const word = tone(300, 200, 12000, 0.4);
    const padded = new Float32Array(3600 + word.length + 4800); padded.set(word, 3600);
    const trimmed = C.trimSilence(padded, 12000);
    check(trimmed.length >= word.length && trimmed.length <= word.length + 2 * 240 + 120, 'trim keeps the word plus 20 ms pads: ' + trimmed.length + ' samples');
    const n = C.normalize(tone(300, 100, 12000, 0.1), -3);
    let peak = 0; for (const v of n) peak = Math.max(peak, Math.abs(v));
    check(Math.abs(peak - Math.pow(10, -3 / 20)) < 0.01, 'normalised to −3 dBFS: peak ' + peak.toFixed(3));
    check(C.trimSilence(new Float32Array(1000), 12000).length === 0, 'silence trims to nothing');
}

console.log('--- resample');
{
    const in48 = tone(1000, 500, 48000, 0.5);
    const out = C.resample(in48, 48000, 12000);
    check(Math.abs(out.length - in48.length / 4) <= 1, '48 → 12 kHz: a quarter of the samples');
    const mid = out.slice(1000, 5000);
    check(Math.abs(rms(mid) - 0.5 / Math.SQRT2) < 0.03, '1 kHz tone keeps its level: RMS ' + rms(mid).toFixed(3));
    const hi = C.resample(tone(9000, 500, 48000, 0.5), 48000, 12000);
    check(rms(hi.slice(1000, 5000)) < 0.05, 'a 9 kHz tone (above the new Nyquist) is filtered out: RMS ' + rms(hi.slice(1000, 5000)).toFixed(3));
    check(C.resample(in48, 48000, 48000) === in48, 'same rate: untouched');
}

console.log('--- assemble');
{
    const segs = C.parseSpoken(K.phoneticize('CQ contest K1FM K1FM contest'));
    const lens = { tts: (t) => t.length * 50, clip: (k) => (/^[0-9]$/.test(k) ? 300 : 400) };
    const expected = lens.tts('C Q contest') + 120 + (400 + 60 + 300 + 150 + 400 + 60 + 400) + 250 + (400 + 60 + 300 + 150 + 400 + 60 + 400) + 250 + lens.tts('contest');
    check(C.assembledMs(segs, lens) === expected, 'gap arithmetic: text, call, call, text = ' + expected + ' ms');
    const asked = [];
    const pcm = await C.assemble(segs, {
        tts: async (t) => { asked.push('tts:' + t); return new Float32Array(Math.round(lens.tts(t) * 12)); },
        clip: async (k) => { asked.push('clip:' + k); return new Float32Array(Math.round(lens.clip(k) * 12)); }
    });
    check(pcm.length === expected * 12, 'assembled buffer has that length');
    check(asked[0] === 'tts:C Q contest' && asked[1] === 'clip:K' && asked[5] === 'clip:K+' && asked[asked.length - 1] === 'tts:contest', 'asks for text pieces and each clip in order: ' + asked.join(','));
    const gaps = await C.assemble([{ clips: ['5', '9'] }], { clip: async () => new Float32Array(1200), tts: async () => new Float32Array(0) }, { gaps: {} });
    check(gaps.length === 1200 + 1800 + 1200, 'digit gap of 150 ms between digits of a number');
}

console.log('--- server store with a fake fetch');
{
    const files = {}; let index = {}; const calls = [];
    const fakeFetch = async (url, o) => {
        calls.push((o && o.method || 'GET') + ' ' + url);
        const m = /\/api\/v1\/contest\/clips(?:\/([^?]+)\.wav)?(\?.*)?$/.exec(url);
        const name = m && m[1];
        const json = (obj, status) => ({ ok: (status || 200) < 300, status: status || 200, json: async () => obj, arrayBuffer: async () => obj });
        if (!name) return json({ clips: index });
        if (o && o.method === 'PUT') {
            const q = new URLSearchParams(m[2] || '');
            files[name] = o.body; index[name] = { source: q.get('source'), voice: q.get('voice'), ms: Math.round((o.body.byteLength - 44) / 24), updated: 'T' + calls.length };
            return json({ clips: index });
        }
        if (o && o.method === 'DELETE') { delete files[name]; delete index[name]; return json({ clips: index }); }
        if (!files[name]) return json({ error: 'nope' }, 404);
        return { ok: true, status: 200, arrayBuffer: async () => files[name] };
    };
    const store = C.createServerStore({ fetch: fakeFetch });
    check(eq(await store.index(), {}), 'empty index');
    check(await store.get('K') === null, 'missing clip → null, no download');
    const word = tone(300, 200, 12000, 0.4);
    const ix = await store.put('K', word, { source: 'tts', voice: 'en_US-lessac-low' });
    check(ix.K && ix.K.source === 'tts' && ix.K.ms === 200 && files.K, 'PUT stores the WAV and the meta: ' + JSON.stringify(ix.K));
    const got = await store.get('K');
    check(got && got.length === word.length && calls.filter(c => c.startsWith('GET') && /K\.wav/.test(c)).length === 0, 'get after put comes from the memory cache');
    store.clearCache();
    const got2 = await store.get('K');
    check(got2 && got2.length === word.length && calls.some(c => /^GET .*K\.wav/.test(c)), 'after a cache clear the file is fetched and decoded');
    check(C.isStale(ix.K, 'it_IT-paola-medium') && !C.isStale(ix.K, 'en_US-lessac-low') && !C.isStale({ source: 'mic' }, 'x'), 'a tts clip from another voice is stale, a mic clip never');
    let changed = 0; store.onChange(() => changed++);
    store.adoptIndex({ K: Object.assign({}, ix.K, { updated: 'later' }) });
    check(changed === 1 && (await store.get('K')) && calls.filter(c => /^GET .*K\.wav/.test(c)).length === 2, 'a broadcast with a newer stamp drops the cached copy');
    await store.remove('K');
    check(eq(await store.index(), {}) && (await store.get('K')) === null, 'DELETE empties the index');
    check(calls.some(c => /PUT .*\/K\.wav\?source=tts&voice=en_US-lessac-low/.test(c)), 'PUT URL carries source and voice');
    const url = calls.find(c => /K_alt|stroke/.test(c));
    await store.put('K+', word, { source: 'mic' }); await store.put('/', word, { source: 'mic' });
    check(calls.some(c => /\/K_alt\.wav/.test(c)) && calls.some(c => /\/stroke\.wav/.test(c)), 'alternate and stroke file names on the wire');
    // the server lists file names; the page asks by key
    const ix2 = await store.index();
    check(ix2['K+'] && ix2['/'] && !ix2.K_alt && !ix2.stroke, 'the index is keyed by clip key, not by file name: ' + Object.keys(ix2).join(','));
    check((await store.get('K+')) && (await store.get('/')), 'so an alternate and the stroke are found again (they read as missing before)');
    await store.put('K1FM', word, { source: 'mic' });
    check(calls.some(c => /PUT .*\/w_K1FM\.wav/.test(c)) && (await store.index()).K1FM && (await store.get('K1FM')), 'a word clip goes up as w_K1FM and comes back as K1FM');
    let seen = null; store.onChange((ix) => { seen = ix; });
    store.adoptIndex({ 'w_59': { source: 'mic', ms: 400, updated: 'x' }, A_alt: { source: 'tts', voice: 'v', ms: 300, updated: 'y' } });
    check(seen && seen['59'] && seen['A+'] && !seen.w_59, 'a broadcast index is translated the same way');
    void url;
}

console.log(failures ? `\n${failures} check(s) FAILED` : '\nall checks passed');
process.exit(failures ? 1 : 0);
