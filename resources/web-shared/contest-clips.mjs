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
export const GAPS = { element: 60, digit: 150, group: 250, tts: 120, word: 100 };   // ms

// A word clip: one recording for a whole word ("K1FM", "59", "CQ"), used
// in place of spelling it or handing it to the voice.  Its key is the word
// in capitals, two characters or more, so it never collides with a letter
// or a digit; on disk and on the wire it is w_<word>, a stroke written '-'.
const WORD_RE = /^[A-Z0-9/]{2,16}$/;
export const WORD_MARK = '=';                           // ⁅=K1FM|Kilo one, Foxtrot Mike,⁆
export function isWordKey(key) { return WORD_RE.test(String(key || '')); }
export function wordKey(text) { const k = String(text || '').trim().toUpperCase(); return isWordKey(k) ? k : ''; }

export function clipFileName(key) {
    if (key === '/') return 'stroke';
    if (key.endsWith('+')) return key[0] + '_alt';
    if (isWordKey(key)) return 'w_' + key.replace(/\//g, '-');
    return key;
}
export function clipKeyFromName(name) {
    if (name === 'stroke') return '/';
    const m = /^([A-Z])_alt$/.exec(name);
    if (m) return m[1] + '+';
    const w = /^w_([A-Z0-9-]{2,16})$/.exec(name);
    if (w) return w[1].replace(/-/g, '/');
    return name;
}
// The key of a piece of free text in contest-letters/phrases.json (the
// default messages' wording, shipped spoken): case, spacing and , . ; : !
// do not count, a question mark does ("again???" is "again?": one clip,
// which asks as hard as it can) -- except one the piece starts with:
// that is the end of the spelled group before it ("{MYCALL}? contest"),
// which a clip cannot ask anyway.
export function phraseKey(text) { return String(text || '').toLowerCase().replace(/[.,;:!]/g, ' ').replace(/\s+/g, ' ').trim().replace(/^[?\s]+/, '').replace(/\?+/g, '?'); }
// How to say a piece of free text from the shipped clips
// (contest-letters/phrases.json): [{file, gapMs}] (the silence to leave
// after that clip), or null when some word has no clip -- then the whole
// piece is the voice's, never half one voice and half the other.
// A piece that is a shipped phrase is that one clip; otherwise each word
// is its own clip, the last one of a question in its asking form when there
// is one, a run of single letters ("C T", "Q S O") said as letters, a lone
// "a" or "I" as the word.  A comma leaves 150 ms, an end of sentence 250.
export const PHRASE_GAPS = { word: 0, comma: 150, stop: 250 };
export function phrasePlan(text, table) { const r = phraseLookup(text, table); return r.plan && r.plan.length ? r.plan : null; }
// The words of a piece of free text the shipped clips cannot say, in
// capitals ([] = all of it can be said).  The strict voice names them to
// the operator instead of handing the piece to another voice.
export function phraseMissing(text, table) { return phraseLookup(text, table).missing; }
// The same for a whole marked message: its free-text pieces (a spelled
// group and a word the operator recorded are clips already).
export function spokenMissing(marked, table) {
    const out = [];
    parseSpoken(marked).forEach(seg => { if (seg.tts && !seg.word) phraseMissing(seg.tts, table).forEach(w => { if (out.indexOf(w) < 0) out.push(w); }); });
    return out;
}
function phraseLookup(text, table) {
    const none = (w) => ({ plan: null, missing: [String(w || '').toUpperCase() || '?'] });
    if (!table) return none(String(text || '').trim());
    const phrases = table.phrases || {}, words = table.words || {}, ask = table.ask || {};
    const letters = table.letters || {}, digits = table.digits || {};
    const whole = phrases[phraseKey(text)];
    if (whole) return { plan: [{ file: whole, gapMs: 0 }], missing: [] };
    const toks = [];
    for (const raw of String(text || '').split(/\s+/)) {
        const m = /^[^a-z0-9']*([a-z0-9'-]*)([^a-z0-9']*)$/i.exec(raw);
        if (!m) return none(raw);
        const core = m[1].toLowerCase(), punct = m[2];
        if (!core) { if (toks.length && punct) toks[toks.length - 1].punct += punct; continue; }
        toks.push({ core, punct });
    }
    if (!toks.length) return { plan: [], missing: [] };
    const plan = [], missing = [];
    for (let i = 0; i < toks.length; i++) {
        const t = toks[i], single = /^[a-z]$/.test(t.core);
        const run = single && ((i > 0 && /^[a-z]$/.test(toks[i - 1].core)) || (i < toks.length - 1 && /^[a-z]$/.test(toks[i + 1].core)));
        const asking = /\?/.test(t.punct);
        let file = null;
        if (/^[0-9]$/.test(t.core)) file = digits[t.core];
        else if (single && (run || !words[t.core])) file = letters[t.core];
        else file = (asking && ask[t.core]) || words[t.core];
        if (!file) { if (missing.indexOf(t.core.toUpperCase()) < 0) missing.push(t.core.toUpperCase()); continue; }
        const gapMs = i === toks.length - 1 ? 0 : /[.!?;:]/.test(t.punct) ? PHRASE_GAPS.stop : /,/.test(t.punct) ? PHRASE_GAPS.comma : PHRASE_GAPS.word;
        plan.push({ file, gapMs });
    }
    return { plan: missing.length ? null : plan, missing };
}
export function isClipKey(key) { return CLIP_KEYS.indexOf(key) >= 0; }

// "C Q contest ⁅K 1 F M⁆ ⁅K+ 1 F+ M+⁆ contest" →
// [{tts:'C Q contest'}, {clips:['K','1','F','M']}, {clips:[...]}, {tts:'contest'}]
// A word group ⁅=K1FM|Kilo one, Foxtrot Mike,⁆ → {word:'K1FM', tts:'Kilo one, Foxtrot Mike'}:
// the clip to play and what to say when it is not there.
// A piece of text is worth a synthesis when it has a letter or a digit: the
// full stop or question mark left between two clips is not.
const speakable = (t) => /[\p{L}\p{N}]/u.test(t);
export function parseSpoken(text) {
    const out = [];
    let last = 0;
    const s = String(text || '');
    CLIP_GROUP_RE.lastIndex = 0;
    let m;
    while ((m = CLIP_GROUP_RE.exec(s)) !== null) {
        const before = s.slice(last, m.index).replace(/^[\s,]+|[\s,]+$/g, '');
        if (speakable(before)) out.push({ tts: before });
        if (m[1][0] === WORD_MARK) {
            const bar = m[1].indexOf('|');
            const word = wordKey(bar < 0 ? m[1].slice(1) : m[1].slice(1, bar));
            const say = (bar < 0 ? '' : m[1].slice(bar + 1)).replace(/^[\s,]+|[\s,]+$/g, '');
            if (word) out.push({ word, tts: say });
            else if (speakable(say)) out.push({ tts: say });
        } else {
            const keys = m[1].trim().split(/\s+/).filter(isClipKey);
            if (keys.length) out.push({ clips: keys });
        }
        last = m.index + m[0].length;
    }
    const tail = s.slice(last).replace(/^[\s,]+|[\s,]+$/g, '');
    if (speakable(tail)) out.push({ tts: tail });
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

// Level of 10 ms frames, in dB re full scale.
function frameDb(pcm, rate) {
    const win = Math.max(1, Math.round((rate || CLIP_RATE) / 100));
    const n = Math.floor(pcm.length / win);
    const out = new Float32Array(n);
    for (let f = 0; f < n; f++) {
        let acc = 0;
        for (let j = f * win, e = j + win; j < e; j++) acc += pcm[j] * pcm[j];
        out[f] = 10 * Math.log10(acc / win + 1e-10);
    }
    return { db: out, win };
}

// Where the word is in a take: { start, end, found } in samples.
// trimSilence measures against the take's own peak, which fails on a real
// microphone: with receiver or room noise there is no silence 40 dB down,
// and a click (the mouse, a relay) counts as speech.  Here the noise floor
// is taken from the take's quietest frames, speech is 30 ms or more above
// floor + 12 dB, the word is the loudest such run with the runs closer
// than 350 ms to it (a stop inside a word, never a noise a second later),
// and the edges are walked out while the level is still above the floor,
// so a soft onset or a trailing consonant is kept.  A proposal: the bench
// shows it and the operator moves it.
export function autoTrim(pcm, rate, opts) {
    rate = rate || CLIP_RATE; opts = opts || {};
    const none = { start: 0, end: pcm.length, found: false };
    const { db, win } = frameDb(pcm, rate);
    if (db.length < 6) return none;
    const sorted = Float32Array.from(db).sort();
    const floor = Math.max(-90, sorted[Math.floor(sorted.length * 0.1)]);
    const peak = sorted[sorted.length - 1];
    if (peak - floor < 9 || peak < -60) return none;
    const thr = Math.min(peak - 6, Math.max(floor + 12, peak - 45));
    const runs = [];                                    // [first, last, energy] of frames at or above thr
    for (let i = 0; i < db.length; i++) {
        if (db[i] < thr) continue;
        let j = i, e = 0;
        while (j < db.length && db[j] >= thr) { e += Math.pow(10, db[j] / 10); j++; }
        if (j - i >= 3) runs.push([i, j - 1, e]);
        i = j;
    }
    if (!runs.length) return none;
    let best = 0;
    for (let r = 1; r < runs.length; r++) if (runs[r][2] > runs[best][2]) best = r;
    const join = Math.round((opts.joinMs !== undefined ? opts.joinMs : 350) / 10);
    let lo = best, hi = best;
    while (lo > 0 && runs[lo][0] - runs[lo - 1][1] <= join) lo--;
    while (hi < runs.length - 1 && runs[hi + 1][0] - runs[hi][1] <= join) hi++;
    let a = runs[lo][0], b = runs[hi][1];
    const soft = floor + 4;
    for (let k = 0; k < 8 && a > 0 && db[a - 1] > soft; k++) a--;                    // up to 80 ms of onset
    for (let k = 0; k < 15 && b < db.length - 1 && db[b + 1] > soft; k++) b++;       // up to 150 ms of tail
    const lead = Math.round((opts.leadMs !== undefined ? opts.leadMs : 15) * rate / 1000);
    const tail = Math.round((opts.tailMs !== undefined ? opts.tailMs : 30) * rate / 1000);
    return { start: Math.max(0, a * win - lead), end: Math.min(pcm.length, (b + 1) * win + tail), found: true };
}

// Raised-cosine fades at both ends, in place: a cut in the middle of a
// sound is a click without them.
export function fadeEdges(pcm, rate, ms) {
    const n = Math.min(Math.floor(pcm.length / 2), Math.round((ms !== undefined ? ms : 5) * (rate || CLIP_RATE) / 1000));
    for (let i = 0; i < n; i++) {
        const g = 0.5 - 0.5 * Math.cos(Math.PI * i / n);
        pcm[i] *= g; pcm[pcm.length - 1 - i] *= g;
    }
    return pcm;
}

// The clip the bench stores: the selection, faded at the cuts, normalised.
export function cutClip(pcm, start, end, rate) {
    start = Math.max(0, Math.min(pcm.length, Math.round(start)));
    end = Math.max(start, Math.min(pcm.length, Math.round(end)));
    return normalize(fadeEdges(pcm.slice(start, end), rate || CLIP_RATE));
}

// Trim, normalise: what every clip gets before it is stored, whatever its source.
export function conditionClip(pcm, rate) {
    const t = trimSilence(pcm, rate || CLIP_RATE);
    return normalize(t.length ? t : pcm);
}

// ---------------------------------------------------------------------------
// Splicer: segments → one buffer at CLIP_RATE.
//   opts.tts(text)  → Promise<Float32Array @12k>   a free-text piece
//   opts.clip(key)  → Promise<Float32Array @12k>   one letter word or digit
//   opts.word(key)  → Promise<Float32Array|null>   a whole-word clip (null: say seg.tts)
//   opts.gaps       → override GAPS
// ---------------------------------------------------------------------------
function gapAfter(seg, gaps) { return seg.clips ? gaps.group : seg.word ? gaps.word : gaps.tts; }
export async function assemble(segments, opts) {
    const gaps = Object.assign({}, GAPS, (opts && opts.gaps) || {});
    const ms = (n) => Math.round(n * CLIP_RATE / 1000);
    const pieces = [];     // Float32Array | number (silence samples)
    let total = 0;
    const push = (p) => { pieces.push(p); total += typeof p === 'number' ? p : p.length; };
    for (let s = 0; s < segments.length; s++) {
        const seg = segments[s];
        if (s > 0) push(ms(gapAfter(segments[s - 1], gaps)));
        if (seg.word) {
            // the whole word from its clip; without one, the words it stands for
            let pcm = opts.word ? await opts.word(seg.word) : null;
            if (!(pcm && pcm.length) && seg.tts) pcm = await opts.tts(seg.tts);
            if (pcm && pcm.length) push(pcm);
            continue;
        }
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
        if (s > 0) total += gapAfter(segments[s - 1], gaps);
        if (seg.word) { total += lengthsMs.word(seg.word); continue; }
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
// Keys: the 52 of CLIP_KEYS plus any word key (isWordKey).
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
    // the server lists its files (K_alt, stroke, w_K1FM); the page works in keys
    const setIndex = (ix) => { index = {}; for (const name of Object.keys(ix || {})) index[clipKeyFromName(name)] = ix[name]; notify(); return index; };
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
        adoptIndex(ix) { if (!ix) return; for (const n of Object.keys(ix)) { const k = clipKeyFromName(n); if (!cache.get(k, ix[n].updated)) cache.drop(k); } setIndex(ix); },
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

// ---------------------------------------------------------------------------
// Speed without pitch: the voice-speed control on recorded clips
// ---------------------------------------------------------------------------
// WSOLA (waveform-similarity overlap-add).  speed > 1 is faster (shorter),
// < 1 slower; the pitch stays where it was recorded, which plain resampling
// would move ("chipmunk").  30 ms Hann frames laid down half a frame apart;
// each is taken from where the speed says, moved by up to 8 ms to the spot
// that best continues the frame before it, so the pitch periods line up and
// the overlap does not beat.  Good between about 0.7 and 1.5; beyond that a
// voice starts to sound cut up, whatever the method.
export function timeStretch(pcm, speed, rate) {
    rate = rate || CLIP_RATE;
    speed = Number(speed) || 1;
    if (!pcm || !pcm.length || Math.abs(speed - 1) < 0.02) return pcm;
    const N = 2 * Math.round(0.015 * rate), Hs = N / 2, search = Math.round(0.008 * rate);
    if (pcm.length < 2 * N) return pcm;
    const win = new Float32Array(N);
    for (let i = 0; i < N; i++) win[i] = 0.5 - 0.5 * Math.cos(2 * Math.PI * i / N);
    const frames = Math.max(1, Math.ceil(pcm.length / speed / Hs));
    const out = new Float32Array(frames * Hs + N), weight = new Float32Array(out.length);
    const at = (i) => (i >= 0 && i < pcm.length) ? pcm[i] : 0;
    let prev = 0;                                   // where the frame before this one was taken from
    for (let k = 0; k < frames; k++) {
        let start = Math.round(k * Hs * speed);
        if (k > 0) {
            // the frame that would follow the last one if nothing were changed
            const want = prev + Hs;
            let best = -Infinity, bestD = 0;
            for (let d = -search; d <= search; d++) {
                const c = start + d;
                if (c < 0 || c + N > pcm.length + Hs) continue;
                let acc = 0;
                for (let i = 0; i < N; i += 2) acc += at(c + i) * at(want + i);
                if (acc > best) { best = acc; bestD = d; }
            }
            start += bestD;
        }
        const o = k * Hs;
        for (let i = 0; i < N; i++) { out[o + i] += at(start + i) * win[i]; weight[o + i] += win[i]; }
        prev = start;
    }
    const len = Math.min(out.length, Math.round(pcm.length / speed));
    const res = new Float32Array(len);
    for (let i = 0; i < len; i++) res[i] = weight[i] > 0.05 ? out[i] / weight[i] : out[i];
    return res;
}
