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
//   {type: 'init', mode, rate}          load the mode's module, open the codec
//   {type: 'setId', call, grid}         the station ID sent with every over
//   {type: 'rx', pcm: Int16Array}       received audio at the rig's rate
//   {type: 'rxReset'}                   what was heard is unrelated to what follows
//   {type: 'txBegin'}                   the key goes down
//   {type: 'tx', pcm: Int16Array}       microphone audio at the rig's rate
//   {type: 'txEnd'}                     the key is about to go up
//   {type: 'txAbort'}                   the key went up without us
//   {type: 'close'}
// Messages out:
//   {type: 'ready', mode, speechRate, modemRate}
//   {type: 'error', error}
//   {type: 'idStatus', sent}            false: the mode cannot carry this callsign
//   {type: 'rxSpeech', pcm}             decoded speech at the rig's rate
//   {type: 'stats', sync, snr, freqOffset, mistune}
//   {type: 'rxId', call, grid}
//   {type: 'txReady', pcm}              modem signal at the rig's rate
//   {type: 'txEnded', tailMs}           after the end-of-over signal's txReady

// One WebAssembly module per family of modes; the id is the one of the mode
// table (dv-modes.js).  Each URL is written out in full so that
// tools/fingerprint-static.py can version it.  DV_MODULE_URLS lets a test
// point elsewhere.
const MODULES = {
    RADEV2: new URL('./rade.mjs', import.meta.url).href,
};

let M = null;           // the Emscripten module
let api = null;
let opened = false;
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
    return MODULES[mode] || null;
}

function bind(m) {
    const w = (name, ret, args) => m.cwrap(name, ret, args);
    return {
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
    post({ type: 'stats', sync, snr: sync ? api.snr() : -5, freqOffset: sync ? api.offset() : 0, mistune });
}

async function init(mode, rate) {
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
    if (!api.open(mode, rate)) throw new Error(api.lastError() || ('could not open ' + mode));
    opened = true;
    last = { sync: null, snr: 0, freqOffset: 0, mistune: 0, at: 0 };
    post({ type: 'ready', mode, speechRate: api.speechRate(), modemRate: api.modemRate() });
}

// Messages are handled in order: 'init' is asynchronous and what follows it
// must wait for the codec.
let chain = Promise.resolve();
self.onmessage = (ev) => {
    const msg = ev.data || {};
    chain = chain.then(() => handle(msg)).catch((err) => {
        post({ type: 'error', error: String((err && err.message) || err), during: msg.type });
    });
};

async function handle(msg) {
    if (msg.type === 'init') return init(String(msg.mode || ''), msg.rate | 0);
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
        break;
    case 'tx': {
        const modem = run(api.tx, msg.pcm);
        if (modem) post({ type: 'txReady', pcm: modem }, [modem.buffer]);
        break;
    }
    case 'txEnd': {
        const tail = run((i, n, o, cap) => api.txEnd(o, cap), null);
        if (tail) post({ type: 'txReady', pcm: tail }, [tail.buffer]);
        post({ type: 'txEnded', tailMs: api.tailMs() });
        break;
    }
    case 'txAbort':
        api.txAbort();
        break;
    case 'close':
        api.close();
        opened = false;
        break;
    }
}
