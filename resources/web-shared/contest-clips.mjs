// Contest keyer clip library — the "letters files" of N1MM, for both builds.
//
// The keyer core marks spelled elements in the voice text as clip groups,
// ⁅K 1 F M⁆ for a call and ⁅5 9⁆ for a number (contest-keyer.mjs).  This
// module turns them into audio from one short clip per word — a letter's
// phonetic word, an alternate, a digit, "stroke" — spliced with fixed gaps,
// the way a contester spells and the way a sentence-trained TTS cannot.
// The clips come from the Piper voice (each word synthesised alone) or
// from the operator's own microphone, and live on the server (server build,
// REST below) or in IndexedDB (standalone).
//
// Self-contained on purpose (no import of the keyer module) so node can run
// tests/contest_clips_sim.mjs against it: the marker code points and the
// alternate-letter list are repeated here and must match contest-keyer.mjs.

export const CLIP_RATE = 12000;                       // the TX sink rate
export const CLIP_OPEN = '⁅', CLIP_CLOSE = '⁆';
const CLIP_GROUP_RE = /⁅([^⁆]*)⁆/g;
export const ALT_LETTERS = 'AFGHIJKMOPRUXYZ';          // letters with an alternate word (ALT_PHONETICS)
export const CLIP_KEYS = (() => {
    const keys = [];
    for (let c = 65; c <= 90; c++) keys.push(String.fromCharCode(c));
    for (const ch of ALT_LETTERS) keys.push(ch + '+');
    for (let d = 0; d <= 9; d++) keys.push(String(d));
    keys.push('/');
    return keys;
})();
export const GAPS = { element: 60, digit: 150, group: 250, tts: 120 };   // ms

export function clipFileName(key) {
    if (key === '/') return 'stroke';
    if (key.endsWith('+')) return key[0] + '_alt';
    return key;
}
export function clipKeyFromName(name) {
    if (name === 'stroke') return '/';
    const m = /^([A-Z])_alt$/.exec(name);
    if (m) return m[1] + '+';
    return name;
}
export function isClipKey(key) { return CLIP_KEYS.indexOf(key) >= 0; }

// "C Q contest ⁅K 1 F M⁆ ⁅K+ 1 F+ M+⁆ contest" →
// [{tts:'C Q contest'}, {clips:['K','1','F','M']}, {clips:[...]}, {tts:'contest'}]
export function parseSpoken(text) {
    const out = [];
    let last = 0;
    const s = String(text || '');
    CLIP_GROUP_RE.lastIndex = 0;
    let m;
    while ((m = CLIP_GROUP_RE.exec(s)) !== null) {
        const before = s.slice(last, m.index).replace(/^[\s,]+|[\s,]+$/g, '');
        if (before) out.push({ tts: before });
        const keys = m[1].trim().split(/\s+/).filter(isClipKey);
        if (keys.length) out.push({ clips: keys });
        last = m.index + m[0].length;
    }
    const tail = s.slice(last).replace(/^[\s,]+|[\s,]+$/g, '');
    if (tail) out.push({ tts: tail });
    return out;
}

// ---------------------------------------------------------------------------
// PCM helpers (Float32, mono)
// ---------------------------------------------------------------------------
export function encodeWav(pcm, rate) {
    rate = rate || CLIP_RATE;
    const n = pcm.length;
    const buf = new ArrayBuffer(44 + n * 2);
    const v = new DataView(buf);
    const str = (o, s) => { for (let i = 0; i < s.length; i++) v.setUint8(o + i, s.charCodeAt(i)); };
    str(0, 'RIFF'); v.setUint32(4, 36 + n * 2, true); str(8, 'WAVE');
    str(12, 'fmt '); v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
    v.setUint32(24, rate, true); v.setUint32(28, rate * 2, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true);
    str(36, 'data'); v.setUint32(40, n * 2, true);
    for (let i = 0; i < n; i++) { const x = Math.max(-1, Math.min(1, pcm[i])); v.setInt16(44 + i * 2, x < 0 ? x * 32768 : x * 32767, true); }
    return buf;
}
export function decodeWav(buf) {
    const v = new DataView(buf);
    const tag = (o) => String.fromCharCode(v.getUint8(o), v.getUint8(o + 1), v.getUint8(o + 2), v.getUint8(o + 3));
    if (buf.byteLength < 44 || tag(0) !== 'RIFF' || tag(8) !== 'WAVE') throw new Error('not a WAV file');
    let o = 12, rate = 0, channels = 1, bits = 16, fmt = 1, data = null;
    while (o + 8 <= buf.byteLength) {
        const id = tag(o), size = v.getUint32(o + 4, true);
        if (id === 'fmt ') { fmt = v.getUint16(o + 8, true); channels = v.getUint16(o + 10, true); rate = v.getUint32(o + 12, true); bits = v.getUint16(o + 22, true); }
        else if (id === 'data') { data = { off: o + 8, size: Math.min(size, buf.byteLength - o - 8) }; }
        o += 8 + size + (size & 1);
    }
    if (!data || fmt !== 1 || bits !== 16) throw new Error('unsupported WAV: fmt ' + fmt + ', ' + bits + ' bit');
    const frames = Math.floor(data.size / 2 / channels);
    const pcm = new Float32Array(frames);
    for (let i = 0; i < frames; i++) {
        let acc = 0;
        for (let c = 0; c < channels; c++) acc += v.getInt16(data.off + (i * channels + c) * 2, true);
        pcm[i] = acc / channels / 32768;
    }
    return { rate, pcm };
}

// Cut the silence around a word: the first and last samples above
// thresholdDb below the peak, with padMs of room on each side.
export function trimSilence(pcm, rate, opts) {
    opts = opts || {};
    const thresholdDb = opts.thresholdDb !== undefined ? opts.thresholdDb : -40;
    const pad = Math.round((opts.padMs !== undefined ? opts.padMs : 20) * (rate || CLIP_RATE) / 1000);
    let peak = 0;
    for (let i = 0; i < pcm.length; i++) peak = Math.max(peak, Math.abs(pcm[i]));
    if (!peak) return new Float32Array(0);
    const th = peak * Math.pow(10, thresholdDb / 20);
    // RMS over 5 ms windows so a single click does not count as speech
    const win = Math.max(1, Math.round((rate || CLIP_RATE) * 0.005));
    let first = -1, lastIdx = -1;
    for (let i = 0; i < pcm.length; i += win) {
        let acc = 0; const end = Math.min(pcm.length, i + win);
        for (let j = i; j < end; j++) acc += pcm[j] * pcm[j];
        if (Math.sqrt(acc / (end - i)) >= th) { if (first < 0) first = i; lastIdx = end; }
    }
    if (first < 0) return new Float32Array(0);
    return pcm.slice(Math.max(0, first - pad), Math.min(pcm.length, lastIdx + pad));
}

export function normalize(pcm, peakDb) {
    const target = Math.pow(10, (peakDb !== undefined ? peakDb : -3) / 20);
    let peak = 0;
    for (let i = 0; i < pcm.length; i++) peak = Math.max(peak, Math.abs(pcm[i]));
    if (!peak) return pcm;
    const g = target / peak;
    const out = new Float32Array(pcm.length);
    for (let i = 0; i < pcm.length; i++) out[i] = pcm[i] * g;
    return out;
}

// Windowed-sinc resampler for a recording (48 kHz → 12 kHz typically):
// low-pass at the lower Nyquist, 32 taps a side.
export function resample(pcm, fromRate, toRate) {
    toRate = toRate || CLIP_RATE;
    if (fromRate === toRate) return pcm;
    const ratio = fromRate / toRate;
    const cutoff = Math.min(fromRate, toRate) / 2 / fromRate;   // cycles per input sample
    const taps = 32;
    const outLen = Math.floor(pcm.length / ratio);
    const out = new Float32Array(outLen);
    for (let i = 0; i < outLen; i++) {
        const center = i * ratio;
        const k0 = Math.floor(center);
        let acc = 0, wsum = 0;
        for (let k = k0 - taps; k <= k0 + taps; k++) {
            if (k < 0 || k >= pcm.length) continue;
            const x = k - center;
            const sinc = x === 0 ? 1 : Math.sin(2 * Math.PI * cutoff * x) / (2 * Math.PI * cutoff * x);
            const w = 0.5 + 0.5 * Math.cos(Math.PI * x / (taps + 1));   // Hann over the taps
            const c = sinc * w;
            acc += pcm[k] * c; wsum += c;
        }
        out[i] = wsum ? acc * (2 * cutoff) / (wsum * 2 * cutoff) : 0;
    }
    return out;
}

// Trim, normalise: what every clip gets before it is stored, whatever its source.
export function conditionClip(pcm, rate) {
    const t = trimSilence(pcm, rate || CLIP_RATE);
    return normalize(t.length ? t : pcm);
}

// ---------------------------------------------------------------------------
// Splicer: segments → one buffer at CLIP_RATE.
//   opts.tts(text)  → Promise<Float32Array @12k>   a free-text piece
//   opts.clip(key)  → Promise<Float32Array @12k>   one word
//   opts.gaps       → override GAPS
// ---------------------------------------------------------------------------
export async function assemble(segments, opts) {
    const gaps = Object.assign({}, GAPS, (opts && opts.gaps) || {});
    const ms = (n) => Math.round(n * CLIP_RATE / 1000);
    const pieces = [];     // Float32Array | number (silence samples)
    let total = 0;
    const push = (p) => { pieces.push(p); total += typeof p === 'number' ? p : p.length; };
    for (let s = 0; s < segments.length; s++) {
        const seg = segments[s];
        if (s > 0) push(ms(segments[s - 1].clips ? gaps.group : gaps.tts));
        if (seg.tts) { const pcm = await opts.tts(seg.tts); if (pcm && pcm.length) push(pcm); continue; }
        const keys = seg.clips || [];
        for (let i = 0; i < keys.length; i++) {
            const pcm = await opts.clip(keys[i]);
            if (pcm && pcm.length) push(pcm);
            if (i < keys.length - 1) push(ms(/^[0-9]$/.test(keys[i]) ? gaps.digit : gaps.element));
        }
    }
    const out = new Float32Array(total);
    let pos = 0;
    for (const p of pieces) {
        if (typeof p === 'number') { pos += p; continue; }
        out.set(p, pos); pos += p.length;
    }
    return out;
}
// Length the splicer would produce, in ms, for a quick sanity check.
export function assembledMs(segments, lengthsMs, gaps) {
    gaps = Object.assign({}, GAPS, gaps || {});
    let total = 0;
    for (let s = 0; s < segments.length; s++) {
        const seg = segments[s];
        if (s > 0) total += segments[s - 1].clips ? gaps.group : gaps.tts;
        if (seg.tts) { total += lengthsMs.tts(seg.tts); continue; }
        seg.clips.forEach((k, i) => { total += lengthsMs.clip(k); if (i < seg.clips.length - 1) total += /^[0-9]$/.test(k) ? gaps.digit : gaps.element; });
    }
    return total;
}

// ---------------------------------------------------------------------------
// Stores.  One API: index() → Promise<{key: meta}>, get(key) → Promise<Float32Array|null>,
// put(key, pcm, meta) → Promise<index>, remove(key) → Promise<index>,
// onChange(fn), adoptIndex(index) (a broadcast from the server).
// meta = { source: 'tts'|'mic', voice, ms, updated }
// ---------------------------------------------------------------------------
export function isStale(meta, voice) { return !!meta && meta.source === 'tts' && (meta.voice || '') !== (voice || ''); }

function memoCache() {
    const pcm = new Map();      // key → Float32Array
    const stamp = new Map();    // key → updated
    return {
        get: (key, updated) => (stamp.get(key) === updated ? pcm.get(key) || null : null),
        set: (key, updated, data) => { pcm.set(key, data); stamp.set(key, updated); },
        drop: (key) => { pcm.delete(key); stamp.delete(key); },
        clear: () => { pcm.clear(); stamp.clear(); }
    };
}

export function createServerStore(opts) {
    opts = opts || {};
    const base = (opts.base || '') + '/api/v1/contest/clips';
    const fetchImpl = opts.fetch || ((u, o) => fetch(u, o));
    const cache = memoCache();
    let index = null;
    const listeners = [];
    const notify = () => listeners.forEach(fn => { try { fn(index); } catch (e) { /* listener's problem */ } });
    const setIndex = (ix) => { index = ix || {}; notify(); return index; };
    const url = (key) => base + '/' + encodeURIComponent(clipFileName(key)) + '.wav';
    return {
        kind: 'server',
        async index(force) {
            if (index && !force) return index;
            const r = await fetchImpl(base);
            if (!r.ok) throw new Error('clips index: HTTP ' + r.status);
            const j = await r.json();
            return setIndex(j.clips || j);
        },
        async get(key) {
            const ix = await this.index();
            const meta = ix[key]; if (!meta) return null;
            const hit = cache.get(key, meta.updated); if (hit) return hit;
            const r = await fetchImpl(url(key));
            if (!r.ok) return null;
            const { rate, pcm } = decodeWav(await r.arrayBuffer());
            const out = rate === CLIP_RATE ? pcm : resample(pcm, rate, CLIP_RATE);
            cache.set(key, meta.updated, out);
            return out;
        },
        async put(key, pcm, meta) {
            meta = meta || {};
            const q = '?source=' + encodeURIComponent(meta.source || 'mic') + '&voice=' + encodeURIComponent(meta.voice || '');
            const r = await fetchImpl(url(key) + q, { method: 'PUT', headers: { 'content-type': 'audio/wav' }, body: encodeWav(pcm, CLIP_RATE) });
            if (!r.ok) throw new Error('clip upload: HTTP ' + r.status);
            const j = await r.json();
            cache.drop(key);
            const ix = setIndex(j.clips || j);
            if (ix[key]) cache.set(key, ix[key].updated, pcm);
            return ix;
        },
        async remove(key) {
            const r = await fetchImpl(url(key), { method: 'DELETE' });
            if (!r.ok) throw new Error('clip delete: HTTP ' + r.status);
            cache.drop(key);
            const j = await r.json();
            return setIndex(j.clips || j);
        },
        adoptIndex(ix) { if (!ix) return; for (const k of Object.keys(ix)) { const c = cache.get(k, ix[k].updated); if (!c) cache.drop(k); } setIndex(ix); },
        onChange(fn) { listeners.push(fn); },
        clearCache() { cache.clear(); }
    };
}

export function createIdbStore(opts) {
    opts = opts || {};
    const dbName = opts.dbName || 'wfContestClips';
    const cache = memoCache();
    let index = null;
    const listeners = [];
    const notify = () => listeners.forEach(fn => { try { fn(index); } catch (e) { /* */ } });
    let dbp = null;
    const db = () => dbp || (dbp = new Promise((res, rej) => {
        const req = indexedDB.open(dbName, 1);
        req.onupgradeneeded = () => { req.result.createObjectStore('clips', { keyPath: 'key' }); };
        req.onsuccess = () => res(req.result);
        req.onerror = () => rej(req.error);
    }));
    const tx = async (mode, fn) => { const d = await db(); return new Promise((res, rej) => { const t = d.transaction('clips', mode); const st = t.objectStore('clips'); const r = fn(st); t.oncomplete = () => res(r && r.result !== undefined ? r.result : r); t.onerror = () => rej(t.error); }); };
    const readAll = () => tx('readonly', (st) => st.getAll());
    const rebuild = async () => { const rows = await readAll(); index = {}; for (const row of rows) index[row.key] = row.meta; notify(); return index; };
    return {
        kind: 'idb',
        async index(force) { if (index && !force) return index; return rebuild(); },
        async get(key) {
            const ix = await this.index();
            const meta = ix[key]; if (!meta) return null;
            const hit = cache.get(key, meta.updated); if (hit) return hit;
            const row = await tx('readonly', (st) => st.get(key));
            if (!row) return null;
            const { rate, pcm } = decodeWav(row.wav);
            const out = rate === CLIP_RATE ? pcm : resample(pcm, rate, CLIP_RATE);
            cache.set(key, meta.updated, out);
            return out;
        },
        async put(key, pcm, meta) {
            const m = Object.assign({ source: 'mic', voice: '' }, meta || {}, { ms: Math.round(pcm.length * 1000 / CLIP_RATE), updated: new Date().toISOString() });
            await tx('readwrite', (st) => st.put({ key, wav: encodeWav(pcm, CLIP_RATE), meta: m }));
            cache.set(key, m.updated, pcm);
            return rebuild();
        },
        async remove(key) { await tx('readwrite', (st) => st.delete(key)); cache.drop(key); return rebuild(); },
        adoptIndex() {},
        onChange(fn) { listeners.push(fn); },
        clearCache() { cache.clear(); }
    };
}
