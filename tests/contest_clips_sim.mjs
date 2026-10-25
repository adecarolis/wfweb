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
    check(eq(ex, [{ clips: ['5', '9'] }, { clips: ['0', '0', '7'] }]), 'report and serial are two number groups: ' + JSON.stringify(ex));
    check(eq(C.parseSpoken('again?'), [{ tts: 'again?' }]) && eq(C.parseSpoken(''), []), 'plain text and empty');
    check(eq(C.parseSpoken('⁅W 1 A W / 7⁆?'), [{ clips: ['W', '1', 'A', 'W', '/', '7'] }, { tts: '?' }]), 'stroke inside a call, trailing punctuation kept as text');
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
    void url;
}

console.log(failures ? `\n${failures} check(s) FAILED` : '\nall checks passed');
process.exit(failures ? 1 : 0);
