// A stand-in for the digital voice WebAssembly module (rade.mjs), with the
// same C exports (resources/dv-shim/wfweb_dv_wasm.cpp) written in
// JavaScript.  tests/dv_modem_sim.mjs loads it into the real worker to test
// the worker, the host and the session without the codec:
//   rx   "speech" out = the input with every sample + 1, twice as long as
//        it came (each sample doubled), so one large input overflows the
//        caller's buffer and has to be collected in parts;
//        sync while the input's first sample is >= 1000; mistune = +1 while
//        it is exactly 500; a station ID "K1FM" / "FN30" once when the
//        first sample is 2000, and once without sync when it is 300 (an
//        ID read from the end of an over, as NORA V2 sends it)
//   tx   modem out = the input negated, only during an over
//   end  a 6240-sample tail of 7s, 130 ms
//   id   refused when the callsign has a '-'
//   open "NORAV1" stands for the modes that load their network from a file:
//        it opens only when the worker has put /dv/nora.bin into the
//        module's file system (FS below), and remembers how long it was
//   receiver  "original" and "rade2rx"; the second needs /dv/rade2rx.bin and
//        adds 2 to every sample in place of 1
export default async function factory() {
    let mem = new ArrayBuffer(1 << 20);
    let top = 16;
    const M = {
        get HEAP16() { return new Int16Array(mem); },
        _malloc(bytes) {
            const at = top;
            top += (bytes + 7) & ~7;
            if (top > mem.byteLength) {
                const grown = new ArrayBuffer(Math.max(mem.byteLength * 2, top));
                new Uint8Array(grown).set(new Uint8Array(mem));
                mem = grown;
            }
            return at;
        },
        _free() {},
        // As much of Emscripten's FS as the worker uses.
        FS: {
            mkdirTree() {},
            writeFile(path, bytes) { files[path] = bytes; },
            unlink(path) { delete files[path]; },
        },
    };
    const files = {};
    let weightsBytes = -1;

    let open = false, over = false, rate = 0, tail = 0;
    let rxOut = [], txOut = [], last = rxOut;
    let sync = false, mistune = 0, idPending = false, error = '', resets = 0;
    let call = '', receiver = 'original';
    let levelling = false, forgotten = 0, heard = 0;

    function deliver(pending, out, cap) {
        last = pending;
        const n = Math.min(pending.length, cap);
        if (n > 0) M.HEAP16.set(pending.splice(0, n), out >> 1);
        return n;
    }

    const fns = {
        wfweb_dv_open(mode, r) {
            if (mode === 'NORAV1') {
                const w = files['/dv/nora.bin'];
                if (!w) { error = 'the weights file nora.bin has not been loaded'; return 0; }
                weightsBytes = w.length;
            } else if (mode === 'RADEV2' && receiver === 'rade2rx' && !files['/dv/rade2rx.bin']) {
                error = 'RADE2-RX: the weights file rade2rx.bin has not been loaded'; return 0;
            } else if (mode !== 'RADEV2') { error = 'no such mode: ' + mode; return 0; }
            open = true; over = false; rate = r; rxOut.length = 0; txOut.length = 0;
            sync = false; mistune = 0; idPending = false;
            return 1;
        },
        wfweb_dv_close() { open = false; },
        wfweb_dv_last_error() { return error; },
        wfweb_dv_speech_rate() { return 16000; },
        wfweb_dv_modem_rate() { return 8000; },
        wfweb_dv_set_receiver(name) {
            if (name !== 'original' && name !== 'rade2rx') { error = 'no such receiver: ' + name; return 0; }
            if (open && name === 'rade2rx' && !files['/dv/rade2rx.bin']) { error = 'RADE2-RX: the weights file rade2rx.bin has not been loaded'; return 0; }
            receiver = name; sync = false;
            return 1;
        },
        wfweb_dv_set_tx_id(c) { call = c; return c.indexOf('-') < 0 && c.length ? 1 : 0; },
        wfweb_dv_rx(inp, n, out, cap) {
            if (n > 0) {
                const h = M.HEAP16;
                const first = h[inp >> 1];
                sync = first >= 1000;
                mistune = first === 500 ? 1 : 0;
                if (first === 2000 || first === 300) idPending = true;
                for (let i = 0; i < n; i++) { const v = h[(inp >> 1) + i] + (receiver === 'rade2rx' ? 2 : 1); rxOut.push(v, v); }
            }
            return deliver(rxOut, out, cap);
        },
        wfweb_dv_rx_reset() { rxOut.length = 0; sync = false; resets++; },
        wfweb_dv_rx_sync() { return sync ? 1 : 0; },
        wfweb_dv_rx_snr() { return 12.5; },
        wfweb_dv_rx_freq_offset() { return -3.25; },
        wfweb_dv_rx_mistune() { return mistune; },
        wfweb_dv_rx_voice() { return -21.4; },
        wfweb_dv_set_mic_levelling(on) { levelling = !!on; },
        wfweb_dv_forget_mic() { forgotten++; },
        wfweb_dv_mic_level() { return heard ? -50 : -120; },
        wfweb_dv_mic_loudest() { return heard ? -44 : -120; },
        wfweb_dv_mic_gain() { return levelling ? 22 : 0; },
        wfweb_dv_mic_clipping() { return 0; },
        wfweb_dv_take_rx_id() { const p = idPending; idPending = false; return p ? 1 : 0; },
        wfweb_dv_rx_id_call() { return 'K1FM'; },
        wfweb_dv_rx_id_grid() { return 'FN30'; },
        wfweb_dv_tx_begin() { over = true; heard = 0; txOut.length = 0; tail = 0; },
        wfweb_dv_tx(inp, n, out, cap) {
            if (over && n > 0) {
                const h = M.HEAP16;
                heard += n;
                for (let i = 0; i < n; i++) txOut.push(-h[(inp >> 1) + i]);
            }
            return deliver(txOut, out, cap);
        },
        wfweb_dv_tx_end(out, cap) {
            if (over) {
                over = false;
                for (let i = 0; i < rate * 0.13; i++) txOut.push(7);
                tail = 130;
            }
            return deliver(txOut, out, cap);
        },
        wfweb_dv_tx_abort() { over = false; txOut.length = 0; tail = 0; },
        wfweb_dv_tail_ms() { return tail; },
        wfweb_dv_out_needed() { return last.length; },
    };
    for (const k in fns) M['_' + k] = fns[k];
    M.cwrap = (name) => {
        if (!fns[name]) throw new Error('fake module has no ' + name);
        return fns[name];
    };
    M.fake = {
        get call() { return call; }, get receiver() { return receiver; }, get open() { return open; },
        get weightsBytes() { return weightsBytes; },
        get levelling() { return levelling; }, get forgotten() { return forgotten; },
        get resets() { return resets; },
        get files() { return Object.keys(files); },
    };
    globalThis.__dvFakeModule = M;
    return M;
}
