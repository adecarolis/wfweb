// Digital voice in the Standalone build, under node:
//   resources/web-standalone/wasm/dv-modem-worker.js   (the module worker)
//   resources/web-standalone/wasm/dv-modem.js          (its main-thread host)
//   resources/web-standalone/transport/dv-session.js   (what both transports use)
//
// Part 1, always: the three files with a stand-in for the codec module
// (tests/dv_fake_module.mjs, the same C exports written in JavaScript).  It
// checks the plumbing around the codec: the order of messages, audio that
// overflows the transfer buffer, the over's begin and end, the unkey delay,
// the TX gain, MON, the station ID in both directions, the status messages
// the page reads.
//
// Also the receiver of RADE V2 (original / RADE2-RX): the download that must
// not hold up the audio, damaged and missing weights, what is remembered.
//
// Part 2, with --real <dir> [--mode <id>] [--receiver <name>]: the real WebAssembly module of a
// mode (RADEV2 by default: rade.mjs / rade.wasm as tools/build-rade-wasm.sh
// makes them; MONDRIAN, MONDRIANLITE, NORAV1, NORAV2, PACEV1: vocoder.mjs /
// vocoder.wasm of tools/build-vocoder-wasm.sh, with the mode's weights file
// from its submodule).  <dir> holds
//   speech.wav      16 kHz speech (the test's input)
//   ref_tx.wav      the reference transmitter's signal for it, 8 kHz
// and receives
//   wasm_tx.wav     our signal at 48 kHz, for the server's and the
//                   reference receiver (tests/test_dv_modem_sim.py)
//   wasm_tx_8k.wav  the same at 8 kHz
// and one JSON line with what happened is printed last.
//
// With --decode <mode> <receiver> <in.wav> <out.wav> nothing is checked: the
// real module receives the file and writes its speech, for a comparison with
// `wfweb --dv-file`.
//
// Exit status 0 when everything passes.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');
const WASM = path.join(root, 'resources', 'web-standalone', 'wasm');
const url = (p) => pathToFileURL(p).href;

let failed = 0;
function check(ok, what, detail) {
    if (ok) { console.log('  ok   ' + what); return; }
    failed++;
    console.log('  FAIL ' + what + (detail !== undefined ? '  -> ' + JSON.stringify(detail) : ''));
}
const tick = () => new Promise((r) => setImmediate(r));
async function until(pred, ms = 5000, what = 'condition') {
    const t0 = Date.now();
    while (!pred()) {
        if (Date.now() - t0 > ms) throw new Error('timeout waiting for ' + what);
        await tick();
    }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---- the worker, in this process -----------------------------------------
// One module worker per process: its globals are ours.  A FakeWorker is the
// object new Worker() would have returned to the host.
globalThis.self = globalThis;
let currentWorker = null;
globalThis.postMessage = (msg, transfer) => {
    const w = currentWorker;
    const copy = structuredClone(msg, transfer ? { transfer } : undefined);
    setImmediate(() => { if (w && !w.dead && w.onmessage) w.onmessage({ data: copy }); });
};
class FakeWorker {
    constructor() { this.dead = false; this.onmessage = null; this.onerror = null; currentWorker = this; }
    postMessage(msg) {
        if (this.dead) return;
        const copy = structuredClone(msg);
        setImmediate(() => { if (!this.dead) globalThis.onmessage({ data: copy }); });
    }
    terminate() { this.dead = true; }
}

// The weights files of the modes that load their network from one.  The
// worker fetches them; node's fetch has no file: scheme, so the test answers
// for it, from the submodules or from wherever a check points
// (weightsFrom).
const WEIGHT_FILES = {
    'mondrian.bin': path.join(root, 'resources', 'mondrian-vocoder', 'weights', 'mondrian.bin'),
    'mondrian_lite.bin': path.join(root, 'resources', 'mondrian-vocoder', 'weights', 'mondrian_lite.bin'),
    'nora.bin': path.join(root, 'resources', 'nora-vocoder', 'weights', 'nora.bin'),
    'nora2.bin': path.join(root, 'resources', 'nora-vocoder', 'v2', 'weights', 'nora2.bin'),
    'pace.bin': path.join(root, 'resources', 'pace-vocoder', 'weights', 'pace.bin'),
    'rade2rx.bin': path.join(root, 'resources', 'rade2-rx', 'voice.bin'),
};
let weightsFrom = (name) => WEIGHT_FILES[name];
let weightFetches = 0;
let weightDelay = 0;            // ms a download takes
globalThis.DV_WEIGHTS_BASE = 'file:///dv-weights/';
const realFetch = globalThis.fetch;
globalThis.fetch = async (u, opts) => {
    const s = String(u);
    if (!s.startsWith(globalThis.DV_WEIGHTS_BASE)) return realFetch(u, opts);
    weightFetches++;
    if (weightDelay) await sleep(weightDelay);
    const file = weightsFrom(s.slice(globalThis.DV_WEIGHTS_BASE.length));
    if (!file || !fs.existsSync(file)) return new Response('', { status: 404 });
    return new Response(fs.readFileSync(file));
};

globalThis.DV_MODULE_URLS = { RADEV2: url(path.join(here, 'dv_fake_module.mjs')) };
await import(url(path.join(WASM, 'dv-modem-worker.js')));
const { DvModem } = await import(url(path.join(WASM, 'dv-modem.js')));
await import(url(path.join(root, 'resources', 'web-shared', 'dv-modes.js')));
await import(url(path.join(root, 'resources', 'web-standalone', 'transport', 'dv-session.js')));
const { WfDvSession, WfDvModes } = globalThis;

const createModem = (mode, rate, opts) => DvModem.create(mode, rate, { ...opts, worker: new FakeWorker() });

function ramp(n, first) {
    const a = new Int16Array(n);
    for (let i = 0; i < n; i++) a[i] = (first + i) % 30000;
    return a;
}

// ---- Part 1: the host and the worker --------------------------------------
async function hostChecks() {
    console.log('host + worker (stand-in codec)');
    // A module without the engine's exports (an old build, a stale cache).
    const good = globalThis.DV_MODULE_URLS.RADEV2;
    globalThis.DV_MODULE_URLS.RADEV2 = 'data:text/javascript,export default async () => ({ cwrap() {} })';
    let stale = null;
    try { await createModem('RADEV2', 48000); } catch (e) { stale = e; }
    check(stale && /not a digital voice build/.test(stale.message), 'a module that is not the engine\'s build is refused in words', stale && stale.message);
    globalThis.DV_MODULE_URLS.RADEV2 = good;

    const dv = await createModem('RADEV2', 48000);
    check(dv.mode === 'RADEV2' && dv.speechRate === 16000 && dv.modemRate === 8000, 'ready carries the mode and its rates',
        [dv.mode, dv.speechRate, dv.modemRate]);

    let bad = null;
    try { await createModem('NOPE', 48000); } catch (e) { bad = e; }
    check(bad && /no such/.test(bad.message), 'an unknown mode is refused with a reason', bad && bad.message);
    // The refused worker was terminated; the first modem's must be current again.
    currentWorker = dv._w;

    const ev = { speech: [], tx: [], stats: [], ids: [], idStatus: [] };
    dv.addEventListener('rxSpeech', (e) => ev.speech.push(e.detail.samples));
    dv.addEventListener('txReady', (e) => ev.tx.push(e.detail.samples));
    dv.addEventListener('statsUpdate', (e) => ev.stats.push(e.detail));
    dv.addEventListener('rxCallsign', (e) => ev.ids.push(e.detail));
    dv.addEventListener('txIdStatus', (e) => ev.idStatus.push(e.detail.sent));

    // RX: 960 samples in, twice as many out, each + 1.
    const in1 = ramp(960, 10);
    dv.processRx(in1);
    await until(() => ev.speech.length === 1, 5000, 'rxSpeech');
    const s1 = ev.speech[0];
    check(s1.length === 1920 && s1[0] === 11 && s1[1] === 11 && s1[1919] === in1[959] + 1, 'received audio comes back decoded', [s1.length, s1[0], s1[1919]]);
    check(in1[0] === 10, 'the caller keeps its buffer');
    check(ev.stats.length === 1 && ev.stats[0].sync === false && ev.stats[0].snr === -5, 'no signal: sync false, SNR -5', ev.stats);

    // One call that produces more than the transfer buffer holds (40000 out
    // of a 16384-sample buffer) arrives whole and in order.
    const big = ramp(20000, 1000);
    dv.processRx(big);
    await until(() => ev.speech.length === 2, 5000, 'big rxSpeech');
    const s2 = ev.speech[1];
    let inOrder = s2.length === 40000;
    for (let i = 0; inOrder && i < 20000; i++) inOrder = s2[2 * i] === big[i] + 1 && s2[2 * i + 1] === big[i] + 1;
    check(inOrder, 'audio larger than the transfer buffer is collected whole, in order', s2.length);
    check(ev.stats.length === 2 && ev.stats[1].sync === true && ev.stats[1].snr === 12.5 && ev.stats[1].freqOffset === -3.25,
        'a lock is reported at once with SNR and offset', ev.stats[1]);

    // Stats: at most five a second while nothing changes.
    for (let i = 0; i < 5; i++) dv.processRx(ramp(480, 1000));
    await until(() => ev.speech.length === 7, 5000, 'five more');
    check(ev.stats.length === 2, 'unchanged stats are not repeated at once', ev.stats.length);
    await sleep(220);
    dv.processRx(ramp(480, 1000));
    await until(() => ev.speech.length === 8);
    check(ev.stats.length === 3, '... and are after 200 ms', ev.stats.length);

    dv.processRx(ramp(480, 500));
    await until(() => ev.speech.length === 9);
    const st = ev.stats[ev.stats.length - 1];
    check(st.sync === false && st.mistune === 1, 'the tuning hint travels', st);

    dv.processRx(ramp(480, 2000));
    await until(() => ev.ids.length === 1, 5000, 'rxCallsign');
    check(ev.ids[0].callsign === 'K1FM' && ev.ids[0].grid === 'FN30', 'a station ID heard is reported once', ev.ids);

    // TX: nothing outside an over.
    dv.processTx(ramp(960, 1));
    await sleep(30);
    check(ev.tx.length === 0, 'the microphone is not encoded without an over');
    check((await dv.endOver()) === 0, 'endOver without an over is 0');

    dv.setTxId(' k1fm ', 'fn30');
    await until(() => ev.idStatus.length === 1);
    check(ev.idStatus[0] === true && globalThis.__dvFakeModule.fake.call === 'K1FM', 'the station ID is sent upper case and trimmed', globalThis.__dvFakeModule.fake.call);
    dv.setTxId('K1FM-7', '');
    await until(() => ev.idStatus.length === 2);
    check(ev.idStatus[1] === false, 'an ID the mode cannot carry is reported');

    dv.beginOver();
    dv.beginOver();
    const mic = ramp(960, 100);
    dv.processTx(mic);
    await until(() => ev.tx.length === 1, 5000, 'txReady');
    check(ev.tx[0].length === 960 && ev.tx[0][0] === -100 && ev.tx[0][959] === -(100 + 959), 'the microphone is encoded during an over', ev.tx[0].length);

    let tailSeenAtResolve = -1;
    const ending = dv.endOver().then((ms) => { tailSeenAtResolve = ev.tx.length; return ms; });
    dv.processTx(ramp(960, 1));            // the mic keeps streaming: not part of the over
    const tailMs = await ending;
    check(tailMs === 130, 'endOver resolves with the tail length', tailMs);
    check(tailSeenAtResolve === 2 && ev.tx[1].length === 6240 && ev.tx[1][0] === 7, 'the end-of-over signal has been handed over by then', [tailSeenAtResolve, ev.tx[1] && ev.tx[1].length]);
    await sleep(30);
    check(ev.tx.length === 2, 'what the microphone sends after the over is dropped', ev.tx.length);

    dv.beginOver();
    dv.processTx(ramp(480, 1));
    dv.abortOver();
    check((await dv.endOver()) === 0, 'an aborted over has no tail');

    dv.close();
    dv.processRx(ramp(480, 1));
    check((await dv.endOver()) === 0 && dv._w.dead, 'a closed modem takes nothing and its worker is gone');

    // A mode whose network is a file: the worker fetches it, checks it and
    // hands it to the module before the mode opens.
    if (!fs.existsSync(WEIGHT_FILES['nora.bin'])) {
        console.log('  skip the weights checks (resources/nora-vocoder not checked out)');
        return;
    }
    globalThis.DV_MODULE_URLS.NORAV1 = good;
    const real = fs.readFileSync(WEIGHT_FILES['nora.bin']);
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wfweb-dv-sim-'));
    try {
        const nora = await createModem('NORAV1', 48000);
        const fake = globalThis.__dvFakeModule.fake;
        check(nora.mode === 'NORAV1' && fake.weightsBytes === real.length, 'a mode with a weights file opens with the whole file in the module', fake.weightsBytes);
        check(fake.files.length === 0, 'the file is taken out of the module once the codec has read it', fake.files);
        nora.close();

        // The same length with one byte changed, a short file, no file.
        const flipped = Buffer.from(real);
        flipped[flipped.length >> 1] ^= 0xff;
        fs.writeFileSync(path.join(tmp, 'flipped.bin'), flipped);
        fs.writeFileSync(path.join(tmp, 'short.bin'), real.subarray(0, 1000));
        const refused = async (file) => {
            weightsFrom = () => file;
            try { await createModem('NORAV1', 48000); } catch (e) { return e.message; }
            return null;
        };
        const a = await refused(path.join(tmp, 'flipped.bin'));
        check(a && /nora\.bin is not the file its mode was added with/.test(a), 'weights with one byte changed are refused in words', a);
        const b = await refused(path.join(tmp, 'short.bin'));
        check(b && /not the file its mode was added with \(1000 bytes\)/.test(b), 'a cut-off download is refused', b);
        const c = await refused(path.join(tmp, 'nothing.bin'));
        check(c && /could not download nora\.bin \(HTTP 404\)/.test(c), 'a missing weights file says so', c);
    } finally {
        weightsFrom = (name) => WEIGHT_FILES[name];
        delete globalThis.DV_MODULE_URLS.NORAV1;
        fs.rmSync(tmp, { recursive: true, force: true });
    }
}

// ---- Part 1: the receiver of RADE V2 ----------------------------------------
async function receiverChecks() {
    console.log('the receiver of RADE V2 (stand-in codec)');
    if (!fs.existsSync(WEIGHT_FILES['rade2rx.bin'])) {
        console.log('  skip (resources/rade2-rx not checked out)');
        return;
    }
    const refusal = (p) => p.then(() => null, (e) => e.message);
    const fake = () => globalThis.__dvFakeModule.fake;
    const mark = weightFetches;

    let dv = await createModem('RADEV2', 48000, { receiver: 'original' });
    check(fake().receiver === 'original' && weightFetches === mark, 'the original receiver opens without a download');
    dv.close();
    dv = await createModem('RADEV2', 48000, { receiver: 'rade2rx' });
    check(fake().receiver === 'rade2rx' && weightFetches === mark + 1, 'RADE2-RX opens with its weights fetched');
    check(fake().files.join() === '/dv/rade2rx.bin', 'its file stays in the module, for a receiver reset', fake().files);
    check((await dv.setReceiver('original')) === 'original' && fake().receiver === 'original', 'a change to the original');
    check(fake().files.length === 0, '... takes the file out');

    // The download takes its time: both directions go on meanwhile.
    const ev = { speech: [], tx: [] };
    dv.addEventListener('rxSpeech', (e) => ev.speech.push(e.detail.samples));
    dv.addEventListener('txReady', (e) => ev.tx.push(e.detail.samples));
    weightDelay = 300;
    let done = false;
    dv.beginOver();
    const change = dv.setReceiver('rade2rx').then((r) => { done = true; return r; });
    dv.processRx(ramp(480, 10));
    dv.processTx(ramp(480, 100));
    await until(() => ev.speech.length === 1 && ev.tx.length === 1, 250, 'audio during the download');
    check(!done && ev.speech[0][0] === 11, 'while the weights are fetched the receiver there is goes on, and so does the over');
    await sleep(400);
    dv.processTx(ramp(480, 100));
    await until(() => ev.tx.length === 2);
    check(!done && fake().receiver === 'original', 'the change waits for the end of the over: starting a receiver would be a hole in it');
    check((await dv.endOver()) === 130, 'the over ends as it would have');
    check((await change) === 'rade2rx', '... and then the new one is in use');
    dv.processRx(ramp(480, 10));
    await until(() => ev.speech.length === 2);
    check(ev.speech[1][0] === 12, 'received audio goes to the new receiver');

    // Several asked for in a row: the last counts.
    await dv.setReceiver('original');
    const first = dv.setReceiver('rade2rx'), second = dv.setReceiver('original');
    await Promise.all([first, second]);
    check(fake().receiver === 'original', 'of two changes in a row the last counts, though the first took longer', fake().receiver);
    weightDelay = 0;

    check(/no such receiver/.test(await refusal(dv.setReceiver('nope'))), 'an unknown receiver is refused');

    // Weights that are damaged, cut short or not there.
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wfweb-dv-sim-'));
    try {
        const real = fs.readFileSync(WEIGHT_FILES['rade2rx.bin']);
        real[real.length >> 1] ^= 0xff;
        fs.writeFileSync(path.join(tmp, 'flipped'), real);
        fs.writeFileSync(path.join(tmp, 'short'), real.subarray(0, 5000));
        for (const [file, words] of [['flipped', /rade2rx\.bin is not the file/], ['short', /\(5000 bytes\)/], ['none', /could not download rade2rx\.bin \(HTTP 404\)/]]) {
            weightsFrom = () => path.join(tmp, file);
            const why = await refusal(dv.setReceiver('rade2rx'));
            dv.processRx(ramp(480, 10));
            const n = ev.speech.length;
            await until(() => ev.speech.length > n);
            check(words.test(why) && fake().receiver === 'original' && ev.speech[n][0] === 11, `weights ${file}: the change is refused in words and the original goes on`, why);
        }
        const w = dv._w;
        const why = await refusal(createModem('RADEV2', 48000, { receiver: 'rade2rx' }));
        check(/could not download/.test(why), 'RADE V2 does not start with a receiver whose weights cannot be had', why);
        currentWorker = w;
    } finally {
        weightsFrom = (name) => WEIGHT_FILES[name];
        fs.rmSync(tmp, { recursive: true, force: true });
    }
    dv.close();
    check(/closed/.test(await refusal(dv.setReceiver('original'))), 'a closed modem takes no change');

    // The session: what the page sees, and what is remembered.
    const store = new Map();
    globalThis.localStorage = { getItem: (k) => (store.has(k) ? store.get(k) : null), setItem: (k, v) => store.set(k, String(v)) };
    const msgs = [];
    const session = () => new WfDvSession({ rate: 48000, message: (m) => msgs.push(m), playRx() {}, sendTx() {},
        loadModem: async () => ({ DvModem: { create: createModem } }) });
    const last = (type) => msgs.filter((m) => m.type === type).pop();
    let s = session();
    check(s.receiver === 'rade2rx', 'nothing chosen: RADE2-RX');
    await s.setReceiver('original');
    check(s.receiver === 'original' && store.get('wfDvReceiver') === 'original', 'the original chosen and remembered');
    await s.setReceiver('rade2rx');
    check(last('dvReceiver').dvReceiver === 'rade2rx' && !('pending' in last('dvReceiver')) && store.get('wfDvReceiver') === 'rade2rx', 'chosen with digital voice off: told and remembered', last('dvReceiver'));
    s = session();
    check(s.receiver === 'rade2rx' && (await s.enable('RADEV2')) && fake().receiver === 'rade2rx', 'the next page starts RADE V2 with it');
    const n = msgs.length;
    await s.setReceiver('original');
    const said = msgs.slice(n).filter((m) => m.type === 'dvReceiver');
    check(said.length === 2 && said[0].pending === 'original' && said[0].dvReceiver === 'rade2rx' && said[1].dvReceiver === 'original' && !said[1].pending,
        'a change while it runs is told as asked for, then as done', said);
    check(store.get('wfDvReceiver') === 'original' && fake().receiver === 'original' && s.active(), '... without a restart of the mode');
    weightsFrom = () => null;
    await s.setReceiver('rade2rx');
    const no = last('dvReceiver');
    check(no.dvReceiver === 'original' && /could not download/.test(no.error) && store.get('wfDvReceiver') === 'original', 'one that cannot start is an error; the original stays, on the page and in the memory', no);
    s.disable();
    await s.setReceiver('rade2rx');
    check((await s.enable('RADEV2')) === false && !last('freedvStatus').enabled && /could not download/.test(last('freedvStatus').error) && s.receiver === 'rade2rx',
        'a start without the weights leaves the mode off with the reason: no other receiver in its place', last('freedvStatus'));
    weightsFrom = (name) => WEIGHT_FILES[name];
    check((await s.enable('RADEV2')) && fake().receiver === 'rade2rx', '... and works once they are there');
    s.disable();
    await s.setReceiver('nope');
    check(s.receiver === 'rade2rx' && last('dvReceiver').dvReceiver === 'rade2rx', 'an unknown name changes nothing');
    delete globalThis.localStorage;
}

// ---- Part 1: the session ---------------------------------------------------
async function sessionChecks() {
    console.log('session (what the transports use)');
    const out = { msgs: [], rx: [], tx: [] };
    const host = {
        rate: 48000,
        message: (m) => out.msgs.push(m),
        playRx: (s) => out.rx.push(s),
        sendTx: (s) => out.tx.push(s),
        loadModem: async () => ({ DvModem: { create: createModem } }),
    };
    const dv = new WfDvSession(host);
    const last = (type) => out.msgs.filter((m) => m.type === type).pop();

    check(dv.feedRx(ramp(480, 1)) === false && dv.feedMic(ramp(480, 1)) === false, 'switched off, audio passes untouched');
    check((await dv.keyUp(160)) === 0, 'switched off, a key-up has nothing to wait for');

    dv.setId('k1fm', 'fn30');
    check((await dv.enable('NOPE')) === false && /no such/.test(last('freedvStatus').error) && last('freedvStatus').enabled === false,
        'an unknown mode leaves it off and says why', last('freedvStatus'));
    check((await dv.enable('RADE')) === true, 'RADE (the old name) starts RADE V2');
    const st = last('freedvStatus');
    check(st.enabled === true && st.freedvMode === 'RADEV2' && st.freedvIdSent === true && st.freedvSync === false
        && 'freedvFreqOffset' in st && 'freedvMistune' in st, 'the status is the server\'s freedvStatus', st);
    await until(() => globalThis.__dvFakeModule.fake.call === 'K1FM', 5000, 'the ID set before the mode started');
    check(true, 'the station ID set before the mode started reaches the modem');

    // RX: the page gets the decoded speech in place of the rig's audio.
    check(dv.feedRx(ramp(480, 1000)) === true, 'received audio is taken from the page');
    await until(() => out.rx.length === 1, 5000, 'playRx');
    check(out.rx[0].length === 960, 'decoded speech goes to the page');
    const stats = last('dvStats');
    check(stats && stats.sync === true && stats.snr === 12.5 && stats.freqOffset === -3.25 && stats.mistune === 0, 'dvStats carries the receiver\'s state', stats);
    // The level of the audio the decoder was given: one 10 ms frame of a ramp
    // from 1000 into the 300 ms average, so well under the ramp's own -28 dBFS.
    check(typeof stats.input === 'number' && stats.input < -28 && stats.input > -70, 'dvStats carries the level of the decoder\'s input, dBFS', stats.input);

    check(stats.voice === -21 && stats.tx === null, 'dvStats carries the level of the decoded voice, and no over', [stats.voice, stats.tx]);
    check(globalThis.__dvFakeModule.fake.levelling === true, 'the page\'s modem levels the microphone');

    dv.feedRx(ramp(480, 2000));
    await until(() => last('radeCallsign'), 5000, 'radeCallsign');
    check(last('radeCallsign').callsign === 'K1FM' && last('radeCallsign').grid === 'FN30', 'a station ID heard reaches the page', last('radeCallsign'));
    // Signal gone, then a new one: the old station is cleared when the new
    // signal locks, not kept for it.
    dv.feedRx(ramp(480, 1));
    await until(() => last('dvStats').sync === false);
    check(last('radeCallsign').callsign === 'K1FM', 'the station stays readable when the signal goes');
    dv.feedRx(ramp(480, 1000));
    await until(() => last('dvStats').sync === true);
    check(last('radeCallsign').callsign === '', 'a new signal clears the station shown', last('radeCallsign'));

    // An ID read as the signal goes (NORA V2 sends it at the end of the
    // over) is shown, and goes like any other a while later.
    dv.feedRx(ramp(480, 300));
    await until(() => last('radeCallsign').callsign === 'K1FM', 5000, 'the late ID');
    check(last('dvStats').sync === false && dv._clearTimer !== null, 'an ID that arrives after the signal went is shown and will be cleared', last('dvStats'));
    dv.feedRx(ramp(480, 1000));
    await until(() => last('dvStats').sync === true);
    check(last('radeCallsign').callsign === '' && dv._clearTimer === null, '... and a new signal clears it at once');

    // From one mode straight to another: the station the old mode heard
    // is taken from the page before the new one starts.
    dv.feedRx(ramp(480, 2000));
    await until(() => last('radeCallsign').callsign === 'K1FM', 5000, 'a station before the switch');
    const mark = out.msgs.length;
    check(await dv.enable('NORAV1'), 'a switch to another mode while one is on');
    const after = out.msgs.slice(mark);
    const gone = after.findIndex(m => m.type === 'radeCallsign' && m.callsign === '');
    const started = after.findIndex(m => m.type === 'freedvStatus' && m.freedvMode === 'NORAV1');
    check(gone >= 0 && started > gone && after[started].freedvSync === false && dv._clearTimer === null,
        'the old mode\'s station is cleared first and the new mode starts without sync', after.map(m => m.type));
    check(await dv.enable('RADEV2'), 'and back');

    // MON: the page hears the modem signal itself.
    dv.setMonitor(true);
    const before = out.rx.length;
    check(dv.feedRx(ramp(480, 1000)) === false, 'MON on: the rig\'s audio goes to the page');
    await sleep(40);
    check(out.rx.length === before, 'MON on: no decoded speech on top of it');
    dv.setMonitor(false);

    // TX: the raw voice never goes to the rig while the mode is on.
    check(dv.feedMic(ramp(480, 1)) === true, 'the microphone is taken even without an over');
    await sleep(30);
    check(out.tx.length === 0, '... and nothing is sent');
    // A receiver in sync when the key goes down lets go of that signal: the
    // rig's receiver is silent while we transmit, and it stayed in sync
    // through our whole over.
    const fake = globalThis.__dvFakeModule.fake;
    dv.feedRx(ramp(480, 1000));
    await until(() => last('dvStats').sync === true, 5000, 'in sync ahead of the key');
    const resets = fake.resets;
    dv.keyDown();
    await until(() => fake.resets === resets + 1, 5000, 'receiver reset at the key');
    check(true, 'the key going down resets a receiver that was in sync');
    dv.feedMic(ramp(960, 1000));
    await until(() => out.tx.length === 1, 5000, 'sendTx');
    const gain = WfDvModes.find('RADEV2').txGain;
    check(gain > 0 && gain < 1 && out.tx[0][0] === Math.round(-1000 * gain) && out.tx[0][959] === Math.round(-1959 * gain),
        'the modem signal goes out at the mode\'s TX gain', [gain, out.tx[0][0]]);
    // The over as the page's MIC and TX gauges get it.
    check(last('dvStats').tx && last('dvStats').tx.fault === '', 'an over is reported from the key on', last('dvStats').tx);
    dv.feedMic(ramp(4800, 1000));
    await until(() => last('dvStats').tx.gain === 22, 5000, 'the microphone in dvStats.tx');
    const over = last('dvStats').tx;
    check(over.mic === -50 && over.heard === -44 && over.clip === false && over.out === true && over.ms > 0, 'with the microphone, its gain and the signal going out', over);
    dv.txFault('gap');
    dv.txFault('dropped');
    await until(() => last('dvStats').tx.fault === 'gap', 5000, 'the fault');
    check(true, 'a gap the transport saw stays for the over, the first one named');
    out.tx.length = 1;
    const wait = await dv.keyUp(160);
    check(last('dvStats').tx !== null, 'the over is still on while the end of it plays');
    check(wait === 300, 'the unkey waits for the tail behind the playback buffer, 300 ms at least', wait);
    check(fake.resets === resets + 1, 'the receiver is left alone until the key is up', fake.resets - resets);
    await until(() => fake.resets === resets + 2, 2000, 'receiver reset after the unkey');
    check(true, 'the receiver starts afresh once the key is up');
    check(out.tx.length === 2 && out.tx[1].length === 6240 && out.tx[1][0] === Math.round(7 * gain), 'the end-of-over signal is on its way before the wait starts', out.tx.length);
    await until(() => last('dvStats').tx === null, 2000, 'the end of the over in dvStats');
    check(true, 'and gone when the key is up');
    dv.keyDown();
    check(last('dvStats').tx.fault === '' && last('dvStats').tx.out === false, 'the next over starts clean', last('dvStats').tx);
    check((await dv.keyUp(400)) === 530, 'a slow pipeline lengthens the wait');
    dv.keyDown();
    dv.abort();
    await until(() => last('dvStats').tx === null, 2000, 'an aborted over in dvStats');
    check(true, 'an over cut short ends its report too');
    dv.forgetMic();
    await until(() => fake.forgotten === 1, 2000, 'forgetMic');
    check(true, 'a microphone switched off is forgotten');

    // A callsign the mode cannot carry.
    dv.setId('K1FM-7', '');
    await until(() => last('freedvStatus').freedvIdSent === false, 5000, 'freedvIdSent false');
    check(true, 'an ID that cannot be carried reaches the page as freedvIdSent: false');
    dv.setId('', '');
    await until(() => last('freedvStatus').freedvIdSent === true, 5000, 'freedvIdSent true');
    check(true, 'no callsign at all is not "ID not sent"');

    dv.disable();
    const off = last('freedvStatus');
    check(off.enabled === false && off.freedvSync === false, 'switching off is announced', off);
    check(dv.feedRx(ramp(480, 1000)) === false && dv.feedMic(ramp(480, 1)) === false, 'and audio passes again');

    // Digital voice goes with the voice modes.
    await dv.enable('RADEV2');
    dv.onRigMode('LSB');
    dv.onRigMode('FM');
    check(dv.active(), 'it stays on across voice modes');
    dv.onRigMode('CW');
    check(!dv.active() && last('freedvStatus').enabled === false, 'the rig going to CW switches it off and says so');

    // A stop that overtakes the start: the late modem is not adopted.
    const n = out.msgs.length;
    const starting = dv.enable('RADEV2');
    dv.disable();
    check((await starting) === false && !dv.active(), 'a start overtaken by a stop does not switch it on');
    check(!out.msgs.slice(n).some((m) => m.type === 'freedvStatus' && m.enabled), '... and announces nothing');
}

// The playback worklet of the Web Serial transport, run here on its own: a
// chunk that finds nothing left to play in mid-over is reported as a gap.
function workletChecks() {
    console.log('worklet (the modem signal on its way to the rig)');
    const src = fs.readFileSync(new URL('../resources/web-standalone/transport/serial-transport.js', import.meta.url), 'utf8');
    const code = /var workletCode =([\s\S]*?);\n\s*var url =/.exec(src);
    check(!!code, 'found in serial-transport.js');
    if (!code) return;
    const said = [];
    let Cls = null;
    class Base { constructor() { this.port = { postMessage: (m) => said.push(m.fault) }; } }
    new Function('AudioWorkletProcessor', 'registerProcessor', 'sampleRate', new Function('return (' + code[1] + ')')())(Base, (n, c) => { Cls = c; }, 48000);
    const w = new Cls();
    const chunk = (n, cont) => w.port.onmessage({ data: { pcm: new Float32Array(n).fill(0.5), voice: false, reserve: 9600, cont } });
    let sound = 0;
    const play = (n) => { for (let i = 0; i < n; i += 128) { const o = new Float32Array(128); w.process([], [[o]]); for (const v of o) if (v) sound++; } };
    chunk(4800, false); play(9600);
    check(sound === 0, 'the first chunk waits out the reserve', sound);
    chunk(4800, true); play(9600);
    check(sound === 9600 && said.length === 0, 'chunks that come in time play without a report', [sound, said]);
    chunk(4800, true);
    check(said.join() === 'gap', 'one that comes too late is a gap', said);
    play(19200);
    chunk(4800, false);
    check(said.length === 1, 'the first chunk of the next over is not', said);
    w.port.onmessage({ data: { pcm: new Float32Array(48000), voice: true } });
    check(said.length === 1, 'other audio reports nothing');
    chunk(48000 * 10, true);
    check(said.join() === 'gap,dropped', 'more than the ring holds is dropped audio', said);
}

// ---- Part 2: the real module ----------------------------------------------
function readWav(file) {
    const d = fs.readFileSync(file);
    let pos = 12, rate = 0, ch = 1;
    while (pos + 8 <= d.length) {
        const id = d.toString('latin1', pos, pos + 4), len = d.readUInt32LE(pos + 4);
        if (id === 'fmt ') { ch = d.readUInt16LE(pos + 10); rate = d.readUInt32LE(pos + 12); }
        if (id === 'data') {
            const n = Math.floor(Math.min(len, d.length - pos - 8) / (2 * ch));
            const s = new Int16Array(n);
            for (let i = 0; i < n; i++) s[i] = d.readInt16LE(pos + 8 + i * 2 * ch);
            return { rate, samples: s };
        }
        pos += 8 + len + (len & 1);
    }
    throw new Error('no data chunk in ' + file);
}
function writeWav(file, rate, s) {
    const h = Buffer.alloc(44);
    h.write('RIFF', 0); h.writeUInt32LE(36 + s.length * 2, 4); h.write('WAVEfmt ', 8);
    h.writeUInt32LE(16, 16); h.writeUInt16LE(1, 20); h.writeUInt16LE(1, 22);
    h.writeUInt32LE(rate, 24); h.writeUInt32LE(rate * 2, 28); h.writeUInt16LE(2, 32); h.writeUInt16LE(16, 34);
    h.write('data', 36); h.writeUInt32LE(s.length * 2, 40);
    fs.writeFileSync(file, Buffer.concat([h, Buffer.from(s.buffer, s.byteOffset, s.length * 2)]));
}
// Windowed-sinc rate change by a whole factor, up or down.
function lowpassTaps(cutoff, n) {      // cutoff as a fraction of the sample rate
    const t = new Float64Array(n);
    const mid = (n - 1) / 2;
    let sum = 0;
    for (let i = 0; i < n; i++) {
        const x = i - mid;
        const sinc = x === 0 ? 2 * cutoff : Math.sin(2 * Math.PI * cutoff * x) / (Math.PI * x);
        t[i] = sinc * (0.42 - 0.5 * Math.cos(2 * Math.PI * i / (n - 1)) + 0.08 * Math.cos(4 * Math.PI * i / (n - 1)));
        sum += t[i];
    }
    for (let i = 0; i < n; i++) t[i] /= sum;
    return t;
}
function upsample(s, k) {
    const taps = lowpassTaps(0.45 / k, 32 * k + 1), mid = (taps.length - 1) / 2;
    const out = new Int16Array(s.length * k);
    for (let o = 0; o < out.length; o++) {
        let acc = 0;
        // Input sample i sits at output position i * k.
        const lo = Math.ceil((o - mid) / k), hi = Math.floor((o + mid) / k);
        for (let i = Math.max(0, lo); i <= Math.min(s.length - 1, hi); i++) acc += s[i] * taps[o - i * k + mid];
        out[o] = Math.max(-32768, Math.min(32767, Math.round(acc * k)));
    }
    return out;
}
function downsample(s, k) {
    const taps = lowpassTaps(0.45 / k, 32 * k + 1), mid = (taps.length - 1) / 2;
    const out = new Int16Array(Math.floor(s.length / k));
    for (let o = 0; o < out.length; o++) {
        let acc = 0;
        const c = o * k;
        for (let j = 0; j < taps.length; j++) {
            const i = c + j - mid;
            if (i >= 0 && i < s.length) acc += s[i] * taps[j];
        }
        out[o] = Math.max(-32768, Math.min(32767, Math.round(acc)));
    }
    return out;
}
function concat(parts) {
    let n = 0;
    for (const p of parts) n += p.length;
    const out = new Int16Array(n);
    let at = 0;
    for (const p of parts) { out.set(p, at); at += p.length; }
    return out;
}

// What an over of each mode looks like from outside: the module's file, the
// tail the transmitter adds at the end of the over, a station ID the mode
// carries and one it does not.
const REAL = {
    // lockBy: event times are told to the second they fall in; NORA V2
    // locks after its start frame, 1.1 s in.
    RADEV2:       { label: 'RADE V2', wasm: 'rade.wasm', tail: 130, frame: 640, call: 'F/K1FM/P', grid: '', bad: 'K1FM-7' },
    MONDRIAN:     { label: 'Mondrian', wasm: 'vocoder.wasm', tail: 91, call: 'K1FM', grid: 'FN30', bad: 'K1FM/P' },
    MONDRIANLITE: { label: 'Mondrian Lite', wasm: 'vocoder.wasm', tail: 91, call: 'K1FM', grid: 'FN30', bad: 'K1FM/P' },
    NORAV1:       { label: 'NORA V1', wasm: 'vocoder.wasm', tail: 91, call: 'K1FM', grid: 'FN30', bad: 'K1FM/P' },
    NORAV2:       { label: 'NORA V2', wasm: 'vocoder.wasm', tail: 503, call: 'K1FM', grid: 'FN30', bad: 'K1FM/P', lockBy: 3 },
    // The tail is the one of the test speech (the speech that waited for the
    // callsign frames is in it); the grid does not go out in an over this
    // short; the receiver's SNR sinks to 5 dB in the second half of this
    // clean file, in PACE's own program too.
    PACEV1:       { label: 'PACE V1', wasm: 'vocoder.wasm', tail: 1210, call: 'K1FM', grid: 'FN30', gridRead: '', bad: 'K1FM-7', lockBy: 3, minSnr: 5 },
};

async function realChecks(dir, mode, receiver) {
    const spec = REAL[mode];
    if (!spec) throw new Error('no such mode: ' + mode);
    console.log('real module (' + path.join(WASM, spec.wasm.replace('.wasm', '.mjs')) + ', ' + mode + ')');
    delete globalThis.DV_MODULE_URLS;
    const RATE = 48000, CHUNK = RATE / 50;
    const speech = readWav(path.join(dir, 'speech.wav'));
    if (speech.rate !== 16000) throw new Error('speech.wav must be 16 kHz');
    const mic = upsample(speech.samples, 3);
    const report = { mode, receiver, rate: RATE, speechSeconds: speech.samples.length / 16000 };

    const dv = await createModem(mode, RATE, receiver ? { receiver } : undefined);
    check(dv.speechRate === 16000 && dv.modemRate === 8000, spec.label + ' opens: 16 kHz speech, 8 kHz modem', [dv.speechRate, dv.modemRate]);
    const ev = { speech: [], tx: [], locks: [], ids: [], idStatus: [] };
    let fedRx = 0, sync = false, snrSum = 0, snrN = 0, offMax = 0;
    dv.addEventListener('rxSpeech', (e) => ev.speech.push(e.detail.samples));
    dv.addEventListener('txReady', (e) => ev.tx.push(e.detail.samples));
    dv.addEventListener('statsUpdate', (e) => {
        const d = e.detail;
        if (d.sync !== sync) { sync = d.sync; ev.locks.push({ t: fedRx / RATE, event: sync ? 'lock' : 'lost' }); }
        // The estimate climbs from below 0 dB in the first seconds of a lock.
        if (d.sync && fedRx / RATE - ev.locks[ev.locks.length - 1].t >= 3) { snrSum += d.snr; snrN++; }
        if (d.sync) { offMax = Math.max(offMax, Math.abs(d.freqOffset)); }
    });
    dv.addEventListener('rxCallsign', (e) => ev.ids.push({ t: fedRx / RATE, call: e.detail.callsign, grid: e.detail.grid }));
    dv.addEventListener('txIdStatus', (e) => ev.idStatus.push(e.detail.sent));

    // The worker handles messages in order: a marker round trip (a setId)
    // says everything sent before it has been dealt with.
    const drain = async () => {
        const n = ev.idStatus.length;
        dv.setTxId(currentId, spec.grid);
        await until(() => ev.idStatus.length > n, 600000, 'the worker to catch up');
    };
    let currentId = spec.call;

    // TX: two overs, timed.
    dv.setTxId(currentId, spec.grid);
    const overs = [];
    const tails = [];
    const t0 = Date.now();
    for (let over = 0; over < 2; over++) {
        ev.tx.length = 0;
        dv.beginOver();
        for (let at = 0; at < mic.length; at += CHUNK) dv.processTx(mic.subarray(at, Math.min(mic.length, at + CHUNK)));
        tails.push(await dv.endOver());
        overs.push(concat(ev.tx));
    }
    report.txSecondsPerSecond = (Date.now() - t0) / 1000 / (2 * mic.length / RATE);
    report.tailMs = tails;
    report.txSeconds = overs.map((o) => o.length / RATE);
    report.idSent = ev.idStatus[0];
    check(tails[0] === spec.tail && tails[1] === spec.tail, 'each over ends with the ' + spec.tail + ' ms end-of-over signal', tails);
    // RADE V2 sends whole 40 ms modem frames of the speech; the others all
    // of it.  Then the tail.
    const voice = spec.frame ? Math.floor(speech.samples.length / spec.frame) * spec.frame / 16000 : speech.samples.length / 16000;
    const want = voice + spec.tail / 1000;
    check(overs.every((o) => Math.abs(o.length / RATE - want) < 0.05), 'the signal is as long as the speech plus the tail', [report.txSeconds, want]);
    check(ev.idStatus[0] === true, spec.label + ' carries ' + spec.call);
    writeWav(path.join(dir, 'wasm_tx.wav'), RATE, overs[0]);
    writeWav(path.join(dir, 'wasm_tx_8k.wav'), 8000, downsample(overs[0], 6));

    currentId = spec.bad;
    await drain();
    check(ev.idStatus[ev.idStatus.length - 1] === false, spec.label + ' does not carry ' + spec.bad);
    currentId = spec.call;

    // RX of our own signal, timed: lock, the ID, speech of the right length.
    const quiet = new Int16Array(RATE);         // a second of nothing after the signal
    const rxRun = async (signal) => {
        ev.speech.length = 0; ev.locks.length = 0; ev.ids.length = 0;
        fedRx = 0; snrSum = 0; snrN = 0; offMax = 0;
        dv.resetRx();
        const all = concat([signal, quiet]);
        const t = Date.now();
        let waited = 0;
        for (let at = 0; at < all.length; at += CHUNK) {
            dv.processRx(all.subarray(at, Math.min(all.length, at + CHUNK)));
            fedRx += CHUNK;
            if ((at / CHUNK) % 50 === 49) {
                await drain();      // events get the time they belong to, within a second
                // The worker reports stats at most every 200 ms of clock
                // time, and a fast machine decodes the whole over in 300:
                // the average was two reports, one of them the lock's.
                const w = Date.now();
                await new Promise((resolve) => setTimeout(resolve, 210));
                waited += Date.now() - w;
            }
        }
        await drain();
        return {
            cpuPerSecond: (Date.now() - t - waited) / 1000 / (all.length / RATE),
            events: ev.locks.slice(), ids: ev.ids.slice(),
            speechSeconds: concat(ev.speech).length / RATE,
            snrDb: snrN ? snrSum / snrN : 0, offsetMaxHz: offMax, lockedAtEnd: sync,
        };
    };
    const own = await rxRun(overs[0]);
    report.rxOwn = own;
    const locks = own.events.filter((e) => e.event === 'lock'), losts = own.events.filter((e) => e.event === 'lost');
    check(locks.length === 1 && locks[0].t < (spec.lockBy || 2) && losts.length === 1 && !own.lockedAtEnd, 'our own signal: one lock, held to the end of the over', own.events);
    check(own.ids.length >= 1 && own.ids.every((i) => i.call === spec.call && i.grid === (spec.gridRead === undefined ? spec.grid : spec.gridRead)), 'our own signal: the station ID is read', own.ids);
    check(Math.abs(own.speechSeconds - speech.samples.length / 16000) < 0.8, 'our own signal: speech of the right length', own.speechSeconds);
    check(own.offsetMaxHz < 2 && own.snrDb > (spec.minSnr || 10), 'our own signal: on frequency and clean', [own.offsetMaxHz, own.snrDb]);

    // RX of the reference transmitter's signal.
    const refFile = path.join(dir, 'ref_tx.wav');
    if (fs.existsSync(refFile)) {
        const ref = readWav(refFile);
        if (ref.rate !== 8000) throw new Error('ref_tx.wav must be 8 kHz');
        const r = await rxRun(upsample(ref.samples, 6));
        report.rxReference = r;
        const l = r.events.filter((e) => e.event === 'lock'), g = r.events.filter((e) => e.event === 'lost');
        check(l.length === 1 && l[0].t < (spec.lockBy || 2) && g.length === 1 && !r.lockedAtEnd, 'the reference transmitter: one lock, held to the end', r.events);
        check(Math.abs(r.speechSeconds - speech.samples.length / 16000) < 0.8, 'the reference transmitter: speech of the right length', r.speechSeconds);
        check(r.offsetMaxHz < 2 && r.snrDb > (spec.minSnr || 10), 'the reference transmitter: on frequency and clean', [r.offsetMaxHz, r.snrDb]);
        // The receiver was reset between the two signals: nothing of the
        // first is told as the second's station.
        check(r.ids.every((i) => i.t >= l[0].t), 'the reference transmitter: no station from before the reset', r.ids);
    }
    dv.close();

    const wasm = path.join(WASM, spec.wasm);
    report.wasmBytes = fs.statSync(wasm).size;
    report.weightFetches = weightFetches;
    console.log('REPORT ' + JSON.stringify(report));
}

// ---- a file through the real module -----------------------------------------
async function decodeFile(mode, receiver, inFile, outFile) {
    delete globalThis.DV_MODULE_URLS;
    const wav = readWav(inFile);
    const chunk = wav.rate / 50;
    const dv = await createModem(mode, wav.rate, { receiver });
    const speech = [], ids = [];
    let locks = 0, sync = false, marks = 0;
    dv.addEventListener('rxSpeech', (e) => speech.push(e.detail.samples));
    dv.addEventListener('rxCallsign', (e) => ids.push(e.detail.callsign));
    dv.addEventListener('statsUpdate', (e) => { if (e.detail.sync && !sync) locks++; sync = e.detail.sync; });
    dv.addEventListener('txIdStatus', () => marks++);
    const drain = async () => { const n = marks; dv.setTxId('K1FM', ''); await until(() => marks > n, 600000, 'the worker'); };
    await drain();
    const cpu0 = process.cpuUsage();
    for (let at = 0; at < wav.samples.length; at += chunk) {
        dv.processRx(wav.samples.subarray(at, Math.min(wav.samples.length, at + chunk)));
        if ((at / chunk) % 50 === 49) await drain();
    }
    // The second of silence `wfweb --dv-file` adds.
    for (let i = 0; i < 50; i++) dv.processRx(new Int16Array(chunk));
    await drain();
    const cpu = process.cpuUsage(cpu0);
    dv.close();
    writeWav(outFile, wav.rate, concat(speech));
    console.log('REPORT ' + JSON.stringify({ mode, receiver, locks, ids, inSeconds: wav.samples.length / wav.rate,
        cpuPerSecond: (cpu.user + cpu.system) / 1e6 / (wav.samples.length / wav.rate + 1) }));
}

const decodeAt = process.argv.indexOf('--decode');
if (decodeAt > 0) {
    await decodeFile(...process.argv.slice(decodeAt + 1, decodeAt + 5));
    process.exit(0);
}

try {
    await hostChecks();
    await receiverChecks();
    await sessionChecks();
    workletChecks();
    const at = process.argv.indexOf('--real');
    const m = process.argv.indexOf('--mode');
    if (at > 0) await realChecks(process.argv[at + 1], m > 0 ? process.argv[m + 1] : 'RADEV2',
        process.argv.includes('--receiver') ? process.argv[process.argv.indexOf('--receiver') + 1] : '');
} catch (e) {
    failed++;
    console.log('  FAIL ' + (e && e.stack || e));
}
console.log(failed ? `${failed} check(s) failed` : 'all passed');
process.exit(failed ? 1 : 0);
