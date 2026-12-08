// Piper text-to-speech bridge for the voice keyer (both builds).
//
// Everything heavy runs in a Worker built from a Blob URL (the recorder.js
// pattern): onnxruntime-web (WASM, single thread — the page is not
// cross-origin isolated, so no SharedArrayBuffer) and piper_phonemize
// (espeak-ng compiled to WASM). The UI thread only moves text in and
// Float32 PCM out. The runtime is vendored under piper/ next to this file
// (tools/vendor-piper.sh); the voice models are downloaded on demand from
// Hugging Face (or any mirror set with setBaseUrl) and kept in Cache Storage.
//
// Pipeline, as Piper does it: text → piper_phonemize (espeak-ng voice from
// the model config) → phoneme ids through the config's phoneme_id_map, pad
// (`_`) interspersed, BOS `^` / EOS `$` per sentence → ORT run with
// `input`, `input_lengths`, `scales` = [noise_scale, length_scale, noise_w]
// → float audio at the voice's sample rate → windowed-sinc resample to the
// page's 12 kHz TX sink.
//
//   import { createVoiceTts } from './voice-tts.mjs';
//   const tts = createVoiceTts();
//   const voices = await tts.listVoices();
//   await tts.loadVoice('en_US-lessac-low', p => console.log(p.loaded / p.total));
//   const pcm = await tts.synth('CQ contest', { rate: 1.1 });   // Float32Array @ 12 kHz

export const TTS_SAMPLE_RATE = 12000;
export const PIPER_VOICES_URL = 'https://huggingface.co/rhasspy/piper-voices/resolve/v1.0.0/';
export const VOICE_CACHE_NAME = 'wf-piper-voices';

const DEFAULT_LRU = 64;
const RATE_MIN = 0.5, RATE_MAX = 2.0;

export function isVoiceTtsSupported() {
    return typeof Worker !== 'undefined' && typeof WebAssembly !== 'undefined' &&
        typeof BigInt64Array !== 'undefined' && typeof fetch !== 'undefined';
}

// ---------------------------------------------------------------------------
// Worker: ORT + phonemizer + resampler. Stringified into a Blob URL, so it
// must be self-contained — no closures over module scope, assets by absolute
// URL (a Blob worker has no base URL of its own).
// ---------------------------------------------------------------------------
function ttsWorker() {
    var base = '', ver = '';
    var ort = null, phon = null;      // ORT namespace, piper_phonemize module
    var out = [], err = [];           // phonemizer stdout / stderr lines
    var session = null, cfg = null, voiceRate = 0, resampler = null;
    var queue = Promise.resolve();    // one job at a time: the wasm is single-threaded anyway
    var OUT_RATE = 12000;

    // fingerprint-static.py already versions the wasmBinaryFile literal inside
    // piper_phonemize.js, so only add ?v= to a name that has no query yet.
    function url(f) { return base + f + (f.indexOf('?') < 0 ? ver : ''); }

    async function init(msg) {
        base = msg.base; ver = msg.ver || ''; OUT_RATE = msg.outRate || OUT_RATE;
        importScripts(url('ort.wasm.min.js'));
        ort = self.ort;
        ort.env.wasm.numThreads = 1;                // no SAB without cross-origin isolation; be explicit and quiet
        ort.env.wasm.wasmPaths = { mjs: url('ort-wasm-simd-threaded.mjs'), wasm: url('ort-wasm-simd-threaded.wasm') };
        ort.env.logLevel = 'warning';
        importScripts(url('piper_phonemize.js'));
        await newPhonemizer();
    }

    // piper_phonemize is a main() program: every callMain leaves its heap a
    // little fuller, and after some 150 calls in one page it died with
    // "memory access out of bounds" -- a contest's worth of phrases with the
    // clips off (2026-12-06).  So the module is built afresh every
    // PHON_CALLS calls, and once more when a call fails anyway.
    var PHON_CALLS = 40, phonCalls = 0;
    async function newPhonemizer() {
        phon = await self.createPiperPhonemize({
            noInitialRun: true,
            print: function (l) { out.push(l); },
            printErr: function (l) { err.push(l); },
            locateFile: function (f) { return url(f); },
        });
        phonCalls = 0;
    }
    async function phonemizeSafe(text) {
        if (phonCalls >= PHON_CALLS) await newPhonemizer();
        try { phonCalls++; return phonemize(text); }
        catch (e) { await newPhonemizer(); phonCalls++; return phonemize(text); }
    }

    async function load(msg) {
        if (session) { try { await session.release(); } catch (e) { /* already gone */ } }
        session = null; cfg = null; resampler = null;
        var s = await ort.InferenceSession.create(new Uint8Array(msg.model), {
            executionProviders: ['wasm'], graphOptimizationLevel: 'all',
        });
        session = s; cfg = msg.config; voiceRate = cfg.audio.sample_rate;
        resampler = makeResampler(voiceRate, OUT_RATE);
    }

    // piper_phonemize is a main() program; callMain is synchronous and prints
    // one JSON line per input object.
    function phonemize(text) {
        out.length = 0; err.length = 0;
        phon.callMain(['-l', cfg.espeak.voice, '--input', JSON.stringify([{ text: text }]),
            '--espeak_data', '/espeak-ng-data', '--allow_missing_phonemes']);
        var line = out.length ? out[out.length - 1] : null;
        if (!line) throw new Error('phonemizer: ' + (err.join(' | ') || 'no output'));
        var r = JSON.parse(line);
        return { phonemes: r.phonemes || [], toolIds: r.phoneme_ids || [] };
    }

    // Phonemes → ids with the model's own map, interspersed pad, BOS/EOS per
    // sentence. The phonemizer flattens the sentences but its own id stream
    // still has one BOS…EOS run per sentence, so the sentence lengths are
    // taken from there; phonemes missing from the map are dropped, as Piper
    // drops them.
    function toIds(ph) {
        var map = cfg.phoneme_id_map;
        var pad = map['_'][0], bos = map['^'][0], eos = map['$'][0];
        var lens = [], n = 0;
        for (var i = 0; i < ph.toolIds.length; i++) {
            var id = ph.toolIds[i];
            if (id === eos) { lens.push(n); n = 0; }
            else if (id !== pad && id !== bos) n++;
        }
        if (!lens.length) lens.push(Infinity);
        var ids = [], p = 0;
        for (var s = 0; s < lens.length; s++) {
            ids.push(bos, pad);
            for (var c = 0; c < lens[s] && p < ph.phonemes.length; p++) {
                var m = map[ph.phonemes[p]];
                if (!m) continue;
                ids.push(m[0], pad); c++;
            }
            ids.push(eos);
        }
        return ids;
    }

    async function synth(msg) {
        if (!session) throw new Error('no voice loaded');
        var t0 = performance.now();
        var ph = await phonemizeSafe(msg.text);
        var ids = toIds(ph);
        var t1 = performance.now();
        if (ids.length <= 3) return { pcm: new Float32Array(0), ms: { phonemize: t1 - t0, infer: 0, resample: 0 } };
        var inf = cfg.inference || {};
        var feeds = {
            input: new ort.Tensor('int64', BigInt64Array.from(ids, function (v) { return BigInt(v); }), [1, ids.length]),
            input_lengths: new ort.Tensor('int64', BigInt64Array.from([BigInt(ids.length)]), [1]),
            scales: new ort.Tensor('float32', Float32Array.from([
                msg.noise != null ? msg.noise : inf.noise_scale != null ? inf.noise_scale : 0.667,
                (inf.length_scale != null ? inf.length_scale : 1) / msg.rate,
                msg.noiseW != null ? msg.noiseW : inf.noise_w != null ? inf.noise_w : 0.8]), [3]),
        };
        if ((cfg.num_speakers | 0) > 1) feeds.sid = new ort.Tensor('int64', BigInt64Array.from([BigInt(msg.speaker | 0)]), [1]);
        var res = await session.run(feeds);
        var t2 = performance.now();
        var raw = res.output.data;
        var pcm = resampler(raw);
        for (var i = 0; i < pcm.length; i++) { var v = pcm[i]; pcm[i] = v > 1 ? 1 : v < -1 ? -1 : v; }
        var t3 = performance.now();
        return { pcm: pcm, ms: { phonemize: t1 - t0, infer: t2 - t1, resample: t3 - t2 } };
    }

    // Windowed-sinc polyphase resampler, 256 phases, Blackman window, 32 zero
    // crossings each side scaled by the decimation ratio (64 taps for 16 kHz
    // in, 118 for 22.05 kHz); cutoff at 0.46 of the lower of the two rates.
    // Each phase row is normalised to unit DC. A few ms for 3 s of speech.
    function makeResampler(inRate, outRate) {
        if (inRate === outRate) return function (x) { return Float32Array.from(x); };
        var ratio = inRate / outRate, PH = 256;
        var half = Math.ceil(32 * Math.max(1, ratio)), taps = 2 * half;
        var fc = 0.46 * Math.min(1, outRate / inRate);
        var table = new Float32Array(PH * taps);
        for (var p = 0; p < PH; p++) {
            var frac = p / PH, sum = 0, row = p * taps;
            for (var j = 0; j < taps; j++) {
                var u = frac + half - 1 - j;                       // distance to tap, in input samples
                var w = 0.42 + 0.5 * Math.cos(Math.PI * u / half) + 0.08 * Math.cos(2 * Math.PI * u / half);
                var h = (u === 0 ? 2 * fc : Math.sin(2 * Math.PI * fc * u) / (Math.PI * u)) * w;
                table[row + j] = h; sum += h;
            }
            for (var k = 0; k < taps; k++) table[row + k] /= sum;
        }
        return function (x) {
            var n = Math.floor(x.length / ratio), y = new Float32Array(n), len = x.length;
            for (var i = 0; i < n; i++) {
                var t = i * ratio, k0 = Math.floor(t);
                var ph = Math.round((t - k0) * PH);
                if (ph === PH) { ph = 0; k0++; }
                var row = ph * taps, start = k0 - half + 1, acc = 0;
                var j0 = start < 0 ? -start : 0, j1 = start + taps > len ? len - start : taps;
                for (var j = j0; j < j1; j++) acc += x[start + j] * table[row + j];
                y[i] = acc;
            }
            return y;
        };
    }

    self.onmessage = function (e) {
        var m = e.data;
        queue = queue.then(async function () {
            try {
                if (m.k === 'init') { await init(m); self.postMessage({ id: m.id, ok: true }); }
                else if (m.k === 'load') { await load(m); self.postMessage({ id: m.id, ok: true }); }
                else if (m.k === 'unload') { if (session) { try { await session.release(); } catch (e2) { /* */ } } session = null; cfg = null; self.postMessage({ id: m.id, ok: true }); }
                else if (m.k === 'synth') { var r = await synth(m); self.postMessage({ id: m.id, ok: true, pcm: r.pcm, ms: r.ms }, [r.pcm.buffer]); }
                else if (m.k === 'phonemize') { var ph = await phonemizeSafe(m.text); self.postMessage({ id: m.id, ok: true, phonemes: ph.phonemes, ids: toIds(ph), toolIds: ph.toolIds }); }
                else throw new Error('unknown message ' + m.k);
            } catch (ex) {
                self.postMessage({ id: m.id, ok: false, error: String(ex && ex.message || ex) });
            }
        });
    };
}

function blobUrl(fn) {
    return URL.createObjectURL(new Blob(['(' + fn.toString() + ')();'], { type: 'application/javascript' }));
}

// tests/voice_tts_resample.mjs lifts makeResampler out of the worker source.
export { ttsWorker as _ttsWorker };

function withSlash(u) { return u.endsWith('/') ? u : u + '/'; }

// ---------------------------------------------------------------------------
// Main-thread object
// ---------------------------------------------------------------------------
export function createVoiceTts(opts = {}) {
    // Directory holding piper/ (and this module): /web/ on the server, / on the
    // static bundle. Derived from this module's URL unless the host says otherwise.
    const assetBase = withSlash(opts.assetBase || new URL('./', import.meta.url).href);
    const piperBase = assetBase + 'piper/';
    const ver = opts.version != null ? (opts.version ? '?v=' + opts.version : '')
        : (globalThis.__WFWEB_V__ ? '?v=' + globalThis.__WFWEB_V__ : '');
    const lruMax = opts.lruSize || DEFAULT_LRU;
    const cacheName = opts.cacheName || VOICE_CACHE_NAME;
    let baseUrl = withSlash(opts.baseUrl || PIPER_VOICES_URL);

    let worker = null, ready = null, seq = 0;
    const pending = new Map();
    let catalog = null;                 // Promise<voice[]>
    let voice = null;                   // catalog entry of the loaded voice
    let voiceCfg = null;                // its .onnx.json
    let loadChain = Promise.resolve();  // loads are serialised
    const lru = new Map();              // "voice|rate|speaker|text" → Float32Array
    const memCache = new Map();         // fallback when Cache Storage is unavailable
    const stats = { voice: null, lastSynthMs: 0, lastPhonemizeMs: 0, lastInferMs: 0, lastResampleMs: 0,
        cacheHits: 0, cacheMisses: 0, lruEntries: 0, workerReady: false };

    function call(msg, transfer) {
        return new Promise((res, rej) => {
            const id = ++seq;
            pending.set(id, { res, rej });
            worker.postMessage(Object.assign({ id }, msg), transfer || []);
        });
    }

    function ensureWorker() {
        if (ready) return ready;
        if (!isVoiceTtsSupported()) return Promise.reject(new Error('voice TTS needs Worker, WebAssembly and BigInt64Array'));
        worker = new Worker(blobUrl(ttsWorker));
        worker.onmessage = (e) => {
            const m = e.data, p = pending.get(m.id);
            if (!p) return;
            pending.delete(m.id);
            if (m.ok) p.res(m); else p.rej(new Error(m.error));
        };
        worker.onerror = (e) => {
            const msg = 'TTS worker: ' + (e.message || 'error');
            for (const p of pending.values()) p.rej(new Error(msg));
            pending.clear();
        };
        ready = call({ k: 'init', base: piperBase, ver, outRate: TTS_SAMPLE_RATE })
            .then(() => { stats.workerReady = true; })
            .catch((err) => { ready = null; worker.terminate(); worker = null; throw err; });
        return ready;
    }

    // ---- catalog -------------------------------------------------------------
    function listVoices() {
        if (!catalog) {
            catalog = fetch(piperBase + 'voices.json' + ver).then((r) => {
                if (!r.ok) throw new Error('voices.json: HTTP ' + r.status);
                return r.json();
            }).catch((err) => { catalog = null; throw err; });
        }
        return catalog.then((v) => v.slice());
    }

    async function entry(key) {
        const v = (await listVoices()).find((x) => x.key === key);
        if (!v) throw new Error('unknown voice ' + key);
        return v;
    }

    // ---- voice files: Cache Storage keyed by voice, independent of baseUrl --
    const cacheKey = (key, ext) => new URL('wf-piper-voices/' + key + ext, assetBase).href;
    const hasCaches = () => typeof caches !== 'undefined' && caches && typeof caches.open === 'function';

    async function cacheGet(key, ext) {
        const k = cacheKey(key, ext);
        if (hasCaches()) {
            try {
                const c = await caches.open(cacheName);
                const r = await c.match(k);
                return r ? await r.arrayBuffer() : null;
            } catch (e) { /* storage blocked: fall through */ }
        }
        return memCache.get(k) || null;
    }

    async function cachePut(key, ext, buf) {
        const k = cacheKey(key, ext);
        if (hasCaches()) {
            try {
                const c = await caches.open(cacheName);
                await c.put(k, new Response(buf, { headers: { 'content-type': 'application/octet-stream', 'content-length': String(buf.byteLength) } }));
                return;
            } catch (e) { /* quota or blocked storage: keep it for this session only */ }
        }
        memCache.set(k, buf);
    }

    async function download(url, expected, onProgress) {
        const res = await fetch(url);
        if (!res.ok) throw new Error('HTTP ' + res.status + ' for ' + url);
        const total = Number(res.headers.get('content-length')) || expected || 0;
        if (!res.body || !res.body.getReader) {
            const buf = await res.arrayBuffer();
            onProgress(buf.byteLength, buf.byteLength);
            return buf;
        }
        const reader = res.body.getReader(), chunks = [];
        let loaded = 0;
        for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            chunks.push(value); loaded += value.length;
            onProgress(loaded, Math.max(total, loaded));
        }
        const buf = new Uint8Array(loaded);
        let o = 0;
        for (const c of chunks) { buf.set(c, o); o += c.length; }
        return buf.buffer;
    }

    async function fetchVoice(v, onProgress) {
        const report = (loaded, total, phase) => { try { onProgress && onProgress({ loaded, total, phase }); } catch (e) { /* caller's problem */ } };
        let model = await cacheGet(v.key, '.onnx');
        let cfgBuf = await cacheGet(v.key, '.onnx.json');
        if (!model || !cfgBuf) {
            const dir = baseUrl + v.path + '/';
            cfgBuf = await (await download(dir + v.key + '.onnx.json', 0, () => {})).slice(0);
            model = await download(dir + v.key + '.onnx', v.sizeBytes, (l, t) => report(l, t, 'download'));
            await cachePut(v.key, '.onnx.json', cfgBuf);
            await cachePut(v.key, '.onnx', model);
        } else {
            report(model.byteLength, model.byteLength, 'download');
        }
        const config = JSON.parse(new TextDecoder().decode(cfgBuf));
        return { model, config };
    }

    function loadVoice(key, onProgress) {
        const job = loadChain.then(async () => {
            const v = await entry(key);
            await ensureWorker();
            const { model, config } = await fetchVoice(v, onProgress);
            const total = model.byteLength;
            try { onProgress && onProgress({ loaded: total, total, phase: 'load' }); } catch (e) { /* */ }
            // The model bytes are transferred: the worker owns them from here on
            // (Cache Storage still has its own copy for next time).
            await call({ k: 'load', model, config }, [model]);
            voice = v; voiceCfg = config; stats.voice = key;
            lru.clear(); stats.lruEntries = 0;
            try { onProgress && onProgress({ loaded: total, total, phase: 'ready' }); } catch (e) { /* */ }
            return currentVoice();
        });
        loadChain = job.catch(() => {});
        return job;
    }

    async function cachedVoices() {
        const keys = new Set();
        const seen = new Map();  // key → {onnx, json}
        const note = (href) => {
            const m = /wf-piper-voices\/([^/]+?)(\.onnx(?:\.json)?)$/.exec(href);
            if (!m) return;
            const s = seen.get(m[1]) || {}; s[m[2]] = true; seen.set(m[1], s);
        };
        if (hasCaches()) {
            try {
                const c = await caches.open(cacheName);
                for (const r of await c.keys()) note(r.url);
            } catch (e) { /* */ }
        }
        for (const k of memCache.keys()) note(k);
        for (const [k, s] of seen) if (s['.onnx'] && s['.onnx.json']) keys.add(k);
        return [...keys].sort();
    }

    async function deleteVoice(key) {
        for (const ext of ['.onnx', '.onnx.json']) {
            const k = cacheKey(key, ext);
            memCache.delete(k);
            if (hasCaches()) { try { const c = await caches.open(cacheName); await c.delete(k); } catch (e) { /* */ } }
        }
        if (voice && voice.key === key) {
            voice = null; voiceCfg = null; stats.voice = null;
            lru.clear(); stats.lruEntries = 0;
            if (worker) await call({ k: 'unload' }).catch(() => {});
        }
    }

    function currentVoice() {
        if (!voice) return null;
        return Object.assign({}, voice, { espeakVoice: voiceCfg && voiceCfg.espeak && voiceCfg.espeak.voice });
    }

    // ---- synthesis -----------------------------------------------------------
    const normText = (t) => String(t == null ? '' : t).replace(/\s+/g, ' ').trim();
    const normRate = (r) => { const x = Number(r); return Math.min(RATE_MAX, Math.max(RATE_MIN, isFinite(x) && x > 0 ? x : 1)); };

    function lruGet(k) {
        const v = lru.get(k);
        if (v) { lru.delete(k); lru.set(k, v); }
        return v;
    }
    function lruPut(k, v) {
        lru.set(k, v);
        while (lru.size > lruMax) lru.delete(lru.keys().next().value);
        stats.lruEntries = lru.size;
    }

    async function synth(text, o = {}) {
        if (!voice) throw new Error('no voice loaded');
        text = normText(text);
        const rate = normRate(o.rate), speaker = o.speaker | 0;
        if (!text) return new Float32Array(0);
        // o.noise / o.noiseW override the voice's own noise_scale / noise_w
        // (how much the model varies timbre and timing from one run to the next)
        const noise = o.noise != null ? Number(o.noise) : null, noiseW = o.noiseW != null ? Number(o.noiseW) : null;
        const k = voice.key + '|' + rate + '|' + speaker + '|' + noise + '|' + noiseW + '|' + text;
        const hit = lruGet(k);
        if (hit) { stats.cacheHits++; return hit.slice(); }
        stats.cacheMisses++;
        const t0 = performance.now();
        const r = await call({ k: 'synth', text, rate, speaker, noise, noiseW });
        stats.lastSynthMs = performance.now() - t0;
        stats.lastPhonemizeMs = r.ms.phonemize; stats.lastInferMs = r.ms.infer; stats.lastResampleMs = r.ms.resample;
        lruPut(k, r.pcm);
        return r.pcm.slice();
    }

    async function warm(texts, o = {}) {
        for (const t of texts || []) {
            try { await synth(t, o); } catch (e) { /* a bad line must not stop the rest */ }
        }
    }

    async function phonemize(text) {
        if (!voice) throw new Error('no voice loaded');
        const r = await call({ k: 'phonemize', text: normText(text) });
        return { phonemes: r.phonemes, ids: r.ids, toolIds: r.toolIds };
    }

    function destroy() {
        if (worker) worker.terminate();
        worker = null; ready = null; voice = null; voiceCfg = null;
        for (const p of pending.values()) p.rej(new Error('destroyed'));
        pending.clear(); lru.clear();
    }

    return {
        sampleRate: TTS_SAMPLE_RATE,
        listVoices, loadVoice, cachedVoices, deleteVoice, currentVoice,
        synth, warm, phonemize,
        setBaseUrl(u) { baseUrl = withSlash(u || PIPER_VOICES_URL); },
        getBaseUrl() { return baseUrl; },
        stats() { return Object.assign({}, stats); },
        destroy,
    };
}
