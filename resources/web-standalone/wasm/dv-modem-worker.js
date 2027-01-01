// Digital voice modem worker (Standalone): runs one mode's codec, compiled
// to WebAssembly, off the main thread.  The neural decoders take tens of
// milliseconds for a frame; on the main thread that would stall the scope
// and the audio.
//
// The WebAssembly module is the same engine the server runs (DvEngine,
// src/dvengine.cpp, behind the C exports of resources/dv-shim): it takes and
// gives audio at the rig's rate and does the resampling, the framing, the
// station ID and the end of the over itself.  This file only moves samples
// in and out of its heap.
//
// Messages in (host -> worker):
//   {type: 'init', mode, rate, receiver?, levelling?}  load the mode's module, open the codec
//                                       (receiver: RADE V2's, 'original' if left out;
//                                       levelling: bring the microphone to one level)
//   {type: 'setReceiver', receiver, seq}  RADE V2: the receiver to hear it with,
//                                       while it runs
//   {type: 'setId', call, grid}         the station ID sent with every over
//   {type: 'rx', pcm: Int16Array}       received audio at the rig's rate
//   {type: 'rxReset'}                   what was heard is unrelated to what follows
//   {type: 'txBegin'}                   the key goes down
//   {type: 'tx', pcm: Int16Array}       microphone audio at the rig's rate
//   {type: 'forgetMic'}                 the microphone was switched off
//   {type: 'txEnd'}                     the key is about to go up
//   {type: 'txAbort'}                   the key went up without us
//   {type: 'close'}
// Messages out:
//   {type: 'ready', mode, speechRate, modemRate}
//   {type: 'error', error}
//   {type: 'receiver', receiver, seq, error?}  the one in use after a setReceiver
//   {type: 'idStatus', sent}            false: the mode cannot carry this callsign
//   {type: 'rxSpeech', pcm}             decoded speech at the rig's rate
//   {type: 'stats', sync, snr, freqOffset, mistune, voice}   voice: the decoded speech, dBFS
//   {type: 'mic', level, loudest, gain, clipping}   ten times a second in an over
//   {type: 'rxId', call, grid}
//   {type: 'txReady', pcm}              modem signal at the rig's rate
//   {type: 'txEnded', tailMs}           after the end-of-over signal's txReady

// One WebAssembly module per family of modes; the id is the one of the mode
// table (dv-modes.js).  Each URL is written out in full so that
// tools/fingerprint-static.py can version it.  DV_MODULE_URLS lets a test
// point elsewhere.
//
// RADE V2's module carries its network; its second receiver (RADE2-RX) loads
// one of its own from a weights file, fetched when that receiver is chosen.
// The modes of N4IP share one small
// module of code (tools/build-vocoder-wasm.sh) and each loads its network
// from a weights file, fetched when the mode is first switched on.
const RADE_MODULE = new URL('./rade.mjs', import.meta.url).href;
const VOCODER_MODULE = new URL('./vocoder.mjs', import.meta.url).href;
const MODULES = {
    RADEV2:       { module: RADE_MODULE, receivers: { original: null, rade2rx: 'rade2rx.bin' } },
    MONDRIAN:     { module: VOCODER_MODULE, weights: 'mondrian.bin' },
    MONDRIANLITE: { module: VOCODER_MODULE, weights: 'mondrian_lite.bin' },
    NORAV1:       { module: VOCODER_MODULE, weights: 'nora.bin' },
    NORAV2:       { module: VOCODER_MODULE, weights: 'nora2.bin' },
    PACEV1:       { module: VOCODER_MODULE, weights: 'pace.bin' },
};

// The weights files, as tools/build-static.sh copies them from the
// submodules to models/.  A file is used only when it is the one its mode
// was added with: the SHA-256 is the one src/dvweights.cpp holds the
// server's copy to (tests/test_dv_vocoder_interop.py keeps the two tables
// and the files in step).  DV_WEIGHTS_BASE lets a test fetch them from
// elsewhere.
const WEIGHTS = {
    'mondrian.bin': {
        url: new URL('../models/mondrian.bin', import.meta.url).href, bytes: 15475052,
        sha256: '0ed4159a40a8af90926457c9a92584faaeaee7702bd1ce63cf22bf018a75a9aa' },
    'mondrian_lite.bin': {
        url: new URL('../models/mondrian_lite.bin', import.meta.url).href, bytes: 3180484,
        sha256: '95e4e54751f27fcf18aa503e65290fa2214d3f05c44efb21058c925de6a4fefc' },
    'nora.bin': {
        url: new URL('../models/nora.bin', import.meta.url).href, bytes: 3092648,
        sha256: 'bb8011b88d141eff438d658d1449bb492ee36a0eb068b167cccff1e56512c124' },
    'nora2.bin': {
        url: new URL('../models/nora2.bin', import.meta.url).href, bytes: 6948912,
        sha256: 'f0582a627f22b99bd21629b6e9443be68f3c33dcb920acb25cd5d50af082ffe6' },
    'pace.bin': {
        url: new URL('../models/pace.bin', import.meta.url).href, bytes: 6934752,
        sha256: 'e0d55215878d84804e43a9c984a0eeec13f6f1acd302c83b6b6980dfecbfdbae' },
    'rade2rx.bin': {
        url: new URL('../models/rade2rx.bin', import.meta.url).href, bytes: 12599188,
        sha256: '3761c31ed1c8784015ca182a5e397b110c6caa10f4760faf7e8df596ce4e0825' },
};
// Cache Storage, for the reasons the CW model is kept there
// (cw-decoder-worker.js): Chrome keeps nothing in its HTTP cache for an
// origin whose certificate it was told to accept.
const WEIGHTS_CACHE = 'wfweb-dv-weights';
const WEIGHTS_DIR = '/dv';

let M = null;           // the Emscripten module
let api = null;
let opened = false;
let openMode = '';              // the mode that is open
let receiver = 'original';      // for the modes that have a choice
let inPtr = 0, inCap = 0;       // int16 scratch in the module's heap
let outPtr = 0, outCap = 0;
let last = { sync: null, snr: 0, freqOffset: 0, mistune: 0, at: 0 };

function post(msg, transfer) {
    if (transfer) self.postMessage(msg, transfer);
    else self.postMessage(msg);
}

function moduleUrl(mode) {
    const over = self.DV_MODULE_URLS && self.DV_MODULE_URLS[mode];
    if (over) return over;
    return (MODULES[mode] && MODULES[mode].module) || null;
}

async function sha256Hex(bytes) {
    const d = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
    let s = '';
    for (const b of d) s += (b < 16 ? '0' : '') + b.toString(16);
    return s;
}

// True when `bytes` is the file the mode was added with.  Without Web
// Crypto (a page that is not a secure context) only the length is known.
async function isTheWeights(w, bytes) {
    if (bytes.length !== w.bytes) return false;
    if (typeof crypto === 'undefined' || !crypto.subtle) return true;
    return (await sha256Hex(bytes)) === w.sha256;
}

// The bytes of a weights file: the copy in Cache Storage when it is whole,
// otherwise a download, kept for the next time.  The address carries the
// start of the hash, so a file that changed is never answered from an HTTP
// cache or from the stored copy of the one before.
async function weightsBytes(name) {
    const w = WEIGHTS[name];
    if (!w) throw new Error('no such weights file: ' + name);
    const base = self.DV_WEIGHTS_BASE;
    const url = (base ? base + name : w.url) + (base ? '' : (w.url.indexOf('?') < 0 ? '?' : '&') + 'sha=' + w.sha256.slice(0, 16));
    let cache = null;
    try {
        if (typeof caches !== 'undefined') cache = await caches.open(WEIGHTS_CACHE);
    } catch (e) { cache = null; }       // no Cache Storage here: download every time
    if (cache) {
        try {
            const hit = await cache.match(url);
            if (hit) {
                const b = new Uint8Array(await hit.arrayBuffer());
                if (await isTheWeights(w, b)) return b;
                await cache.delete(url);
            }
        } catch (e) { /* a broken entry is a miss */ }
    }
    let resp;
    try {
        resp = await fetch(url);
    } catch (e) {
        throw new Error('could not download ' + name + ' (' + ((e && e.message) || e) + ')');
    }
    if (!resp.ok) throw new Error('could not download ' + name + ' (HTTP ' + resp.status + ')');
    const bytes = new Uint8Array(await resp.arrayBuffer());
    if (!(await isTheWeights(w, bytes)))
        throw new Error(name + ' is not the file its mode was added with (' + bytes.length + ' bytes)');
    if (cache) {
        try {
            // One copy of each file: an older one is of no use any more.
            for (const req of await cache.keys())
                if (req.url !== url && req.url.split('?')[0].split('/').pop() === name) await cache.delete(req);
            await cache.put(url, new Response(bytes, { headers: { 'Content-Type': 'application/octet-stream' } }));
        } catch (e) { console.warn('[DV worker] could not store ' + name + ': ' + ((e && e.message) || e)); }
    }
    return bytes;
}

// Put the mode's weights where its codec opens them (Dv::weightsFile in
// resources/dv-shim), run fn, and take them away again: the codec has read
// them into its own memory by then, and a second copy of 15 MB would stay
// in the module's heap for as long as the page is open.
async function withWeights(mode, fn) {
    const name = MODULES[mode] && MODULES[mode].weights;
    if (!name || !M.FS) return fn();
    const path = WEIGHTS_DIR + '/' + name;
    M.FS.mkdirTree(WEIGHTS_DIR);
    M.FS.writeFile(path, await weightsBytes(name));
    try {
        return fn();
    } finally {
        try { M.FS.unlink(path); } catch (e) { /* not there */ }
    }
}

// The weights file of a receiver, or null for one that has none.
function receiverWeights(mode, name) {
    const r = MODULES[mode] && MODULES[mode].receivers;
    return (r && r[name]) || null;
}

// The files of the receivers that are not in use leave the module's file
// system.  The one in use keeps its file there (it lives in this worker's
// memory, not in the module's heap): RADE2-RX has no reset, and a receiver
// reset reads it again.
function dropReceiverFiles(mode) {
    const r = (MODULES[mode] && MODULES[mode].receivers) || {};
    const keep = r[receiver];
    for (const name of Object.values(r)) {
        if (!name || name === keep) continue;
        try { M.FS.unlink(WEIGHTS_DIR + '/' + name); } catch (e) { /* not there */ }
    }
}

function putReceiverFile(name, bytes) {
    M.FS.mkdirTree(WEIGHTS_DIR);
    M.FS.writeFile(WEIGHTS_DIR + '/' + name, bytes);
}

function bind(m) {
    const w = (name, ret, args) => m.cwrap(name, ret, args);
    return {
        // Only the RADE V2 module has more than one receiver.
        setReceiver: typeof m._wfweb_dv_set_receiver === 'function' ? w('wfweb_dv_set_receiver', 'number', ['string']) : null,
        open:       w('wfweb_dv_open', 'number', ['string', 'number']),
        close:      w('wfweb_dv_close', null, []),
        lastError:  w('wfweb_dv_last_error', 'string', []),
        speechRate: w('wfweb_dv_speech_rate', 'number', []),
        modemRate:  w('wfweb_dv_modem_rate', 'number', []),
        setId:      w('wfweb_dv_set_tx_id', 'number', ['string', 'string']),
        rx:         w('wfweb_dv_rx', 'number', ['number', 'number', 'number', 'number']),
        rxReset:    w('wfweb_dv_rx_reset', null, []),
        sync:       w('wfweb_dv_rx_sync', 'number', []),
        snr:        w('wfweb_dv_rx_snr', 'number', []),
        offset:     w('wfweb_dv_rx_freq_offset', 'number', []),
        mistune:    w('wfweb_dv_rx_mistune', 'number', []),
        takeId:     w('wfweb_dv_take_rx_id', 'number', []),
        idCall:     w('wfweb_dv_rx_id_call', 'string', []),
        idGrid:     w('wfweb_dv_rx_id_grid', 'string', []),
        voice:      w('wfweb_dv_rx_voice', 'number', []),
        levelling:  w('wfweb_dv_set_mic_levelling', null, ['number']),
        forgetMic:  w('wfweb_dv_forget_mic', null, []),
        micLevel:   w('wfweb_dv_mic_level', 'number', []),
        micLoudest: w('wfweb_dv_mic_loudest', 'number', []),
        micGain:    w('wfweb_dv_mic_gain', 'number', []),
        micClip:    w('wfweb_dv_mic_clipping', 'number', []),
        txBegin:    w('wfweb_dv_tx_begin', null, []),
        tx:         w('wfweb_dv_tx', 'number', ['number', 'number', 'number', 'number']),
        txEnd:      w('wfweb_dv_tx_end', 'number', ['number', 'number']),
        txAbort:    w('wfweb_dv_tx_abort', null, []),
        tailMs:     w('wfweb_dv_tail_ms', 'number', []),
        outNeeded:  w('wfweb_dv_out_needed', 'number', []),
    };
}

function ensure(which, samples) {
    if (which === 'in') {
        if (samples <= inCap) return;
        if (inPtr) M._free(inPtr);
        inCap = Math.max(samples, 4096);
        inPtr = M._malloc(inCap * 2);
    } else {
        if (samples <= outCap) return;
        if (outPtr) M._free(outPtr);
        outCap = Math.max(samples, 16384);
        outPtr = M._malloc(outCap * 2);
    }
}

// Copy `pcm` in, call fn(inPtr, n, outPtr, outCap), copy the result out.
// The engine keeps what did not fit and says so (wfweb_dv_out_needed): the
// buffer grows and the rest is collected with an empty call.
function run(fn, pcm) {
    const n = pcm ? pcm.length : 0;
    ensure('in', n);
    ensure('out', 16384);
    if (n) M.HEAP16.set(pcm, inPtr >> 1);
    const parts = [];
    let total = 0;
    let got = fn(inPtr, n, outPtr, outCap);
    for (;;) {
        if (got > 0) {
            parts.push(M.HEAP16.slice(outPtr >> 1, (outPtr >> 1) + got));
            total += got;
        }
        const more = api.outNeeded();
        if (more <= 0) break;
        ensure('out', more);
        got = fn(inPtr, 0, outPtr, outCap);
    }
    if (!total) return null;
    if (parts.length === 1) return parts[0];
    const out = new Int16Array(total);
    let at = 0;
    for (const p of parts) { out.set(p, at); at += p.length; }
    return out;
}

// The receiver's state, on a change of lock or of the tuning hint at once,
// otherwise five times a second.
function reportStats() {
    const sync = api.sync() !== 0;
    const mistune = api.mistune();
    const now = Date.now();
    if (sync === last.sync && mistune === last.mistune && now - last.at < 200) return;
    last = { sync, mistune, at: now };
    post({ type: 'stats', sync, snr: sync ? api.snr() : -5, freqOffset: sync ? api.offset() : 0, mistune, voice: sync ? api.voice() : -120 });
}

async function init(mode, rate, wanted, levelling) {
    receiver = wanted || 'original';
    over = false;
    held = [];
    const url = moduleUrl(mode);
    if (!url) throw new Error('no such digital voice mode: ' + mode);
    if (opened) { api.close(); opened = false; }
    if (!M || M.__dvUrl !== url) {
        const factory = (await import(url)).default;
        const m = await factory();
        // A module from before the engine (a stale cache, an old build)
        // has none of its exports.
        if (typeof m._wfweb_dv_open !== 'function')
            throw new Error('the modem module is not a digital voice build (' + url.split('/').pop().split('?')[0] + ')');
        M = m;
        M.__dvUrl = url;
        api = bind(M);
        inPtr = outPtr = 0; inCap = outCap = 0;
    }
    const choice = MODULES[mode] && MODULES[mode].receivers;
    if (choice) {
        const file = receiverWeights(mode, receiver);
        if (receiver !== 'original' && !api.setReceiver)
            throw new Error('this build of the modem has no receiver ' + receiver);
        if (file) putReceiverFile(file, await weightsBytes(file));
        if (api.setReceiver && !api.setReceiver(receiver)) throw new Error(api.lastError());
    }
    const ok = await withWeights(mode, () => api.open(mode, rate));
    if (!ok) throw new Error(api.lastError() || ('could not open ' + mode));
    opened = true;
    openMode = mode;
    micEvery = rate / 10;
    api.levelling(levelling ? 1 : 0);
    last = { sync: null, snr: 0, freqOffset: 0, mistune: 0, at: 0 };
    post({ type: 'ready', mode, speechRate: api.speechRate(), modemRate: api.modemRate() });
}

// Messages are handled in order: 'init' is asynchronous and what follows it
// must wait for the codec.
let chain = Promise.resolve();
self.onmessage = (ev) => {
    const msg = ev.data || {};
    if (msg.type === 'setReceiver') { setReceiver(msg); return; }
    chain = chain.then(() => handle(msg)).catch((err) => {
        post({ type: 'error', error: String((err && err.message) || err), during: msg.type });
    });
};

// The receiver changes while the modem runs.  Its weights are fetched
// outside the chain: until they are here, audio in both directions goes on
// through the modem as it is.  Of several asked for in a row the last counts,
// whichever file is here first.  The change itself takes a tenth of a second,
// which would be a hole in the signal we are sending: during an over it waits
// for the end of it.
let receiverAsked = 0;
let over = false;
let micSamples = 0, micEvery = 4800;    // since the last 'mic' message; between two
let held = [];              // changes that wait for the over to end
function releaseHeld() {
    over = false;
    const now = held;
    held = [];
    for (const f of now) f();
}
function setReceiver(msg) {
    const name = String(msg.receiver || '');
    const asked = ++receiverAsked;
    const answer = (error) => post(Object.assign({ type: 'receiver', receiver, seq: msg.seq }, error ? { error } : null));
    const fail = (e) => answer(String((e && e.message) || e));
    const change = (mode, file, bytes) => {
        if (asked === receiverAsked && opened && openMode === mode) {
            if (!api.setReceiver) throw new Error('this build of the modem has one receiver');
            if (file) putReceiverFile(file, bytes);
            const ok = api.setReceiver(name);
            const why = ok ? '' : api.lastError();
            if (ok) receiver = name;
            dropReceiverFiles(mode);
            last.at = 0;                // the new one has no lock yet: tell it at once
            if (!ok) throw new Error(why);
        }
        answer();
    };
    // Behind what is in the chain already: an 'init' decides openMode.
    chain = chain.then(() => {
        if (!opened) { answer('the modem is not open'); return; }
        const mode = openMode;
        const file = receiverWeights(mode, name);
        const bytes = file ? weightsBytes(file) : Promise.resolve(null);
        bytes.then((b) => {
            const go = () => { chain = chain.then(() => (over ? held.push(go) : change(mode, file, b))).catch(fail); };
            go();
        }, fail);
    });
}

async function handle(msg) {
    if (msg.type === 'init') return init(String(msg.mode || ''), msg.rate | 0, msg.receiver, msg.levelling);
    if (!opened) return;
    switch (msg.type) {
    case 'setId':
        post({ type: 'idStatus', sent: api.setId(String(msg.call || ''), String(msg.grid || '')) !== 0 });
        break;
    case 'rx': {
        const speech = run(api.rx, msg.pcm);
        if (speech) post({ type: 'rxSpeech', pcm: speech }, [speech.buffer]);
        reportStats();
        while (api.takeId()) post({ type: 'rxId', call: api.idCall(), grid: api.idGrid() });
        break;
    }
    case 'rxReset':
        api.rxReset();
        break;
    case 'txBegin':
        api.txBegin();
        over = true;
        micSamples = 0;
        break;
    case 'forgetMic':
        api.forgetMic();
        break;
    case 'tx': {
        const modem = run(api.tx, msg.pcm);
        if (modem) post({ type: 'txReady', pcm: modem }, [modem.buffer]);
        micSamples += msg.pcm.length;
        if (over && micSamples >= micEvery) {
            micSamples = 0;
            post({ type: 'mic', level: api.micLevel(), loudest: api.micLoudest(), gain: api.micGain(), clipping: api.micClip() !== 0 });
        }
        break;
    }
    case 'txEnd': {
        const tail = run((i, n, o, cap) => api.txEnd(o, cap), null);
        if (tail) post({ type: 'txReady', pcm: tail }, [tail.buffer]);
        post({ type: 'txEnded', tailMs: api.tailMs() });
        releaseHeld();
        break;
    }
    case 'txAbort':
        api.txAbort();
        releaseHeld();
        break;
    case 'close':
        api.close();
        opened = false;
        break;
    }
}
