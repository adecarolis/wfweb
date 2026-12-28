// Digital voice modem for the Standalone build: the main-thread face of
// dv-modem-worker.js.  One object for every mode of the table (dv-modes.js);
// the surface is the server's DvModem (include/dvmodem.h), so the transports
// do what webserver.cpp does with it.
//
//   import { DvModem } from '/wasm/dv-modem.js';
//   const dv = await DvModem.create('RADEV2', 48000);   // mode id, rig audio rate
//   dv.addEventListener('rxSpeech',    ev => ev.detail.samples);   // Int16Array, rig rate
//   dv.addEventListener('txReady',     ev => ev.detail.samples);   // Int16Array, rig rate
//   dv.addEventListener('statsUpdate', ev => ev.detail);           // {sync, snr, freqOffset, mistune, voice}
//   dv.addEventListener('micStats',    ev => ev.detail);           // {level, loudest, gain, clipping}, in an over
//   dv.addEventListener('rxCallsign',  ev => ev.detail);           // {callsign, grid}
//   dv.addEventListener('txIdStatus',  ev => ev.detail.sent);
//   dv.setTxId('K1FM', 'FN30');
//   dv.processRx(int16);                 // received audio
//   dv.beginOver();                      // key down
//   dv.processTx(int16Mic);              // encoded only during an over
//   (RADE V2: DvModem.create('RADEV2', 48000, { receiver: 'rade2rx' }), and
//    await dv.setReceiver('original') while it runs)
//   ({ levelling: true } brings the microphone to one level; dv.forgetMic()
//    when it is switched off)
//   const tailMs = await dv.endOver();   // the end-of-over signal has gone to txReady
//   dv.close();
//
// Audio is copied to the worker, not transferred: the callers keep using
// their buffers (the RX path tees the same samples to the packet modem).

const WORKER_URL = new URL('./dv-modem-worker.js', import.meta.url);

export class DvModem extends EventTarget {
    constructor(worker, info) {
        super();
        this._w = worker;
        this.mode = info.mode;
        this.speechRate = info.speechRate;
        this.modemRate = info.modemRate;
        this._over = false;
        this._ending = null;        // {resolve} of the endOver() in flight
        this._closed = false;
        this._receiverSeq = 0;
        this._receiverWaits = new Map();    // seq -> {resolve, reject}
        worker.onmessage = (ev) => this._onMessage(ev.data || {});
        worker.onerror = (ev) => {
            console.error('[dv] worker error:', ev && ev.message);
            this._finishEnd(0);
        };
    }

    // Resolves once the codec is open in the worker; rejects with what went
    // wrong (the module failed to load, the mode is unknown).
    static create(mode, radioRate, opts) {
        const worker = (opts && opts.worker) || new Worker(WORKER_URL, { type: 'module' });
        return new Promise((resolve, reject) => {
            const fail = (text) => { try { worker.terminate(); } catch (e) { /* gone */ } reject(new Error(text)); };
            worker.onmessage = (ev) => {
                const m = ev.data || {};
                if (m.type === 'ready') resolve(new DvModem(worker, m));
                else if (m.type === 'error') fail(m.error || 'digital voice modem failed to start');
            };
            worker.onerror = (ev) => fail((ev && ev.message) || 'digital voice worker failed to load');
            worker.postMessage({ type: 'init', mode: String(mode || ''), rate: radioRate | 0, receiver: (opts && opts.receiver) || '', levelling: !!(opts && opts.levelling) });
        });
    }

    _onMessage(m) {
        switch (m.type) {
        case 'rxSpeech':
            this.dispatchEvent(new CustomEvent('rxSpeech', { detail: { samples: m.pcm } }));
            break;
        case 'txReady':
            this.dispatchEvent(new CustomEvent('txReady', { detail: { samples: m.pcm } }));
            break;
        case 'stats':
            this.dispatchEvent(new CustomEvent('statsUpdate', {
                detail: { sync: !!m.sync, snr: m.snr, freqOffset: m.freqOffset, mistune: m.mistune | 0, voice: m.voice } }));
            break;
        case 'mic':
            this.dispatchEvent(new CustomEvent('micStats', {
                detail: { level: m.level, loudest: m.loudest, gain: m.gain, clipping: !!m.clipping } }));
            break;
        case 'rxId':
            this.dispatchEvent(new CustomEvent('rxCallsign', { detail: { callsign: m.call || '', grid: m.grid || '' } }));
            break;
        case 'idStatus':
            this.dispatchEvent(new CustomEvent('txIdStatus', { detail: { sent: !!m.sent } }));
            break;
        case 'receiver': {
            const w = this._receiverWaits.get(m.seq);
            this._receiverWaits.delete(m.seq);
            if (w && m.error) w.reject(new Error(m.error));
            else if (w) w.resolve(m.receiver);
            break;
        }
        case 'txEnded':
            this._finishEnd(m.tailMs | 0);
            break;
        case 'error':
            console.error('[dv] ' + (m.during || 'modem') + ':', m.error);
            if (m.during === 'txEnd') this._finishEnd(0);
            break;
        }
    }

    _finishEnd(tailMs) {
        const e = this._ending;
        this._ending = null;
        if (e) e.resolve(tailMs);
    }

    _post(msg) {
        if (!this._closed) this._w.postMessage(msg);
    }

    // The station ID sent with every over; 'txIdStatus' says whether the
    // mode can carry it.
    setTxId(call, grid) {
        this._post({ type: 'setId', call: String(call || '').toUpperCase().trim(), grid: String(grid || '').toUpperCase().trim() });
    }

    // The receiver RADE V2 is heard with.  Resolves once it runs; rejects
    // with the reason when it cannot, and the one before is then still in
    // use.  An over that is going out is not touched.
    setReceiver(name) {
        if (this._closed) return Promise.reject(new Error('the modem is closed'));
        const seq = ++this._receiverSeq;
        return new Promise((resolve, reject) => {
            this._receiverWaits.set(seq, { resolve, reject });
            this._post({ type: 'setReceiver', receiver: String(name || ''), seq });
        });
    }

    processRx(int16) {
        if (int16 && int16.length) this._post({ type: 'rx', pcm: new Int16Array(int16) });
    }

    resetRx() { this._post({ type: 'rxReset' }); }

    // The next microphone may be another one: learn its level afresh.
    forgetMic() { this._post({ type: 'forgetMic' }); }

    get overActive() { return this._over; }

    beginOver() {
        if (this._over) return;         // a second key-down is the same over
        this._over = true;
        this._post({ type: 'txBegin' });
    }

    // The microphone streams whenever it is enabled; only what is spoken
    // with the key down is an over.
    processTx(int16) {
        if (this._over && int16 && int16.length) this._post({ type: 'tx', pcm: new Int16Array(int16) });
    }

    // Resolves with the length in ms of the end-of-over signal, once it has
    // been handed to 'txReady': how long the key has to stay down for it.
    endOver() {
        if (!this._over || this._closed) return Promise.resolve(0);
        this._over = false;
        return new Promise((resolve) => {
            this._ending = { resolve };
            this._post({ type: 'txEnd' });
        });
    }

    // The key went up without us: no end-of-over signal.
    abortOver() {
        if (!this._over) return;
        this._over = false;
        this._post({ type: 'txAbort' });
    }

    close() {
        if (this._closed) return;
        this._post({ type: 'close' });
        this._closed = true;
        this._finishEnd(0);
        for (const w of this._receiverWaits.values()) w.reject(new Error('the modem is closed'));
        this._receiverWaits.clear();
        try { this._w.terminate(); } catch (e) { /* gone */ }
    }
}
