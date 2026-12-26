// Digital voice on the air with the Standalone page on a real radio (by hand).
//
// The page runs in a real Chrome with the rig's real USB audio devices; its
// serial port is tests/serial_ws_bridge.py (Web Serial needs a person at the
// port picker) and its microphone is a speech recording.  The other station
// is a wfweb server on another radio, driven by tests/dv_onair.py.
//
//   --role tx   the page keys an over; the server on --peer records what it hears
//   --role rx   the server on --peer keys an over; the page's decoder is recorded
//
// IT KEYS A REAL TRANSMITTER: refuses unless the rig is on --freq in USB and
// its RF power reads 0 after being set to 0.
//
//   uv run --with websockets --with pyserial tests/serial_ws_bridge.py /dev/ttyUSB0 &
//   node tests/dv_onair_standalone.mjs --role tx --mode RADEV2 --peer 8090 --out DIR --tag T
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { execFileSync, spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(here, '..');
const arg = (name, def) => { const i = process.argv.indexOf('--' + name); return i > 0 ? process.argv[i + 1] : def; };
const ROLE = arg('role', 'tx'), MODE = arg('mode', 'RADEV2'), PEER = arg('peer', '8090');
const SECONDS = parseFloat(arg('seconds', '11')), FREQ = parseInt(arg('freq', '28100000'));
const OUT = arg('out', '.'), TAG = arg('tag', 'sa-over'), BRIDGE = arg('bridge', '8765');
const CHROME = arg('chrome', '/opt/google/chrome/chrome');
const DIST = arg('dist', '');
const SPEECH = arg('wav', path.join(ROOT, 'resources', 'rade_c', 'wav', 'peter.wav'));
const HEADED = process.argv.includes('--headed');
const RESERVE = parseFloat(arg('reserve', '200'));     // the page's TX playback reserve, for the model of it
const THROTTLE = parseFloat(arg('throttle', '0'));   // slow the page's main thread down this many times

function findCore() {
  const base = path.join(os.homedir(), '.npm', '_npx');
  const c = [];
  for (const d of fs.existsSync(base) ? fs.readdirSync(base) : []) {
    const p = path.join(base, d, 'node_modules', 'playwright-core');
    if (fs.existsSync(path.join(p, 'package.json'))) c.push(p);
  }
  return process.env.WFWEB_PLAYWRIGHT_CORE || c[0];
}
const { chromium } = createRequire(import.meta.url)(findCore());

let dist = DIST;
if (!dist) {
  dist = fs.mkdtempSync(path.join(os.tmpdir(), 'wfweb-dvair-'));
  execFileSync('bash', [path.join(ROOT, 'tools', 'build-static.sh'), dist], { stdio: 'ignore' });
}
const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.mjs': 'text/javascript', '.css': 'text/css', '.wasm': 'application/wasm', '.svg': 'image/svg+xml', '.png': 'image/png', '.json': 'application/json', '.wav': 'audio/wav' };
const server = http.createServer((req, res) => {
  let p = decodeURIComponent(new URL(req.url, 'http://x').pathname);
  if (p === '/__speech.wav') { res.writeHead(200, { 'Content-Type': 'audio/wav' }); fs.createReadStream(SPEECH).pipe(res); return; }
  if (p.endsWith('/')) p += 'index.html';
  const f = path.join(dist, path.normalize(p));
  if (!f.startsWith(dist) || !fs.existsSync(f) || fs.statSync(f).isDirectory()) { res.writeHead(404); res.end(); return; }
  res.writeHead(200, { 'Content-Type': TYPES[path.extname(f)] || 'application/octet-stream', 'Cache-Control': 'no-store' });
  fs.createReadStream(f).pipe(res);
});
await new Promise(r => server.listen(0, '127.0.0.1', r));
const URL_ = `http://127.0.0.1:${server.address().port}/`;

// What the page gets instead of Web Serial and of the operator's microphone.
function shim(bridgeUrl) {
  const RIG = /(USB Audio CODEC|USB-PCM Audio|IC-7300|IC-705|IC-9700|IC-7610|IC-7100|IC-9100|CP210|Burr-Brown|PCM29|PCM30)/i;
  let ws = null, ctrl = null;
  const port = {
    readable: null, writable: null,
    async open(o) {
      ws = new WebSocket(bridgeUrl); ws.binaryType = 'arraybuffer';
      await new Promise((res, rej) => { ws.onopen = res; ws.onerror = () => rej(new Error('no serial bridge')); });
      const opened = new Promise(res => { ws.onmessage = (e) => { if (typeof e.data === 'string') res(); }; });
      ws.send(JSON.stringify({ open: o.baudRate }));
      await opened;
      port.readable = new ReadableStream({ start(c) { ctrl = c; } });
      ws.onmessage = (e) => { if (typeof e.data !== 'string') { try { ctrl.enqueue(new Uint8Array(e.data)); } catch (_) { /* closed */ } } };
      port.writable = new WritableStream({ write(chunk) { ws.send(chunk); } });
    },
    async close() { try { ws.send(JSON.stringify({ close: true })); ws.close(); } catch (_) { /* gone */ } port.readable = null; port.writable = null; },
    getInfo: () => ({ usbVendorId: 0x10C4, usbProductId: 0xEA60 }),
    setSignals: async () => {}, getSignals: async () => ({}), forget: async () => {},
    addEventListener() {}, removeEventListener() {},
  };
  const serial = { getPorts: async () => [port], requestPort: async () => port, addEventListener() {}, removeEventListener() {} };
  Object.defineProperty(Navigator.prototype, 'serial', { configurable: true, get: () => serial });

  // The microphone: speech from a file, looped.  The rig's own input (its
  // RX audio) stays the real device.
  const md = navigator.mediaDevices, real = md.getUserMedia.bind(md);
  let speech = null, primed = false;
  async function speechStream() {
    if (!speech) {
      speech = (async () => {
        const ctx = new AudioContext({ sampleRate: 48000 });
        const buf = await ctx.decodeAudioData(await (await fetch('/__speech.wav')).arrayBuffer());
        const d = buf.getChannelData(0);
        let pk = 0; for (let i = 0; i < d.length; i++) pk = Math.max(pk, Math.abs(d[i]));
        for (let i = 0; i < d.length; i++) d[i] *= 0.8 / (pk || 1);
        const src = ctx.createBufferSource(); src.buffer = buf; src.loop = true;
        const dst = ctx.createMediaStreamDestination(); src.connect(dst); src.start();
        await ctx.resume();
        window.__speechCtx = ctx;
        return dst.stream;
      })();
    }
    const s = await speech;
    return new MediaStream(s.getAudioTracks().map(t => t.clone()));
  }
  md.getUserMedia = async function (c) {
    const a = c && c.audio;
    const id = a && a.deviceId && (a.deviceId.exact || a.deviceId);
    if (!primed) {           // device labels need one real capture
      primed = true;
      try { (await real({ audio: true })).getTracks().forEach(t => t.stop()); } catch (_) { /* no device */ }
    }
    if (id) {
      const devs = await md.enumerateDevices();
      const d = devs.find(x => x.kind === 'audioinput' && x.deviceId === id);
      if (d && RIG.test(d.label || '')) { window.__rigIn = d.label; return real(c); }
    }
    window.__micCalls = (window.__micCalls || 0) + 1;
    return speechStream();
  };
}

const browser = await chromium.launch({ executablePath: CHROME, headless: !HEADED, ignoreDefaultArgs: ['--mute-audio'], args: [
  '--autoplay-policy=no-user-gesture-required', '--use-fake-ui-for-media-stream', ...(HEADED ? ['--ozone-platform=wayland'] : []),
  '--disable-background-timer-throttling', '--disable-renderer-backgrounding', '--disable-backgrounding-occluded-windows'] });
const res = { tag: TAG, role: ROLE, mode: MODE, build: 'standalone' };
let page = null;
const logs = [];
function bail(msg) { res.error = msg; throw new Error(msg); }
try {
  const ctx = await browser.newContext({ viewport: { width: 1400, height: 900 } });
  await ctx.addInitScript(shim, `ws://127.0.0.1:${BRIDGE}`);
  page = await ctx.newPage();
  page.on('pageerror', (e) => logs.push('pageerror: ' + e.message));
  page.on('console', (m) => { if (m.type() === 'error' || m.type() === 'warning' || /\[dv\]|\[Audio\]|TX audio|RX audio/.test(m.text())) logs.push(m.type() + ': ' + m.text().slice(0, 300)); });
  await page.goto(URL_);
  await page.click('#startBtn');
  await page.waitForFunction(() => window.currentFreq > 0 && window.audioEnabled === true && typeof window.dvStart === 'function', null, { timeout: 45000 });
  await page.evaluate(() => { window.App.callsign.set('K1FM'); });
  await page.waitForTimeout(1500);
  const pre = await page.evaluate(() => ({ f: window.currentFreq, m: window.currentMode, tx: window.isTransmitting, rigIn: window.__rigIn || '' }));
  res.rigIn = pre.rigIn;
  if (pre.f !== FREQ) bail(`the rig is on ${pre.f} Hz, not ${FREQ}`);
  if (pre.m !== 'USB') bail(`the rig is in ${pre.m}, not USB`);
  await page.evaluate(() => window.send({ cmd: 'setRfPower', value: 0 }));
  await page.waitForTimeout(1500);
  const pw = await page.evaluate(() => window.transport.state.rfPower);
  if (ROLE === 'tx' && pw !== 0) bail(`RF power reads ${pw}, not 0`);
  res.rfPower = pw;

  await page.evaluate(() => window.startMic());
  await page.waitForFunction(() => window.micEnabled === true, null, { timeout: 15000 });
  const t0 = Date.now();
  await page.evaluate((m) => window.dvStart(m), MODE);
  await page.waitForFunction(() => window.freedvEnabled === true || !!document.getElementById('freedvNotice'), null, { timeout: 120000 });
  res.startMs = Date.now() - t0;
  const on = await page.evaluate(() => ({ on: window.freedvEnabled, mode: window.freedvModeName, notice: (document.getElementById('freedvNotice') || {}).textContent || '' }));
  if (!on.on || on.mode !== MODE) bail('digital voice did not start: ' + JSON.stringify(on));

  // Taps: the modem signal on its way to the rig, the mic into the modem,
  // the decoded speech and the receiver's state.
  await page.evaluate(() => {
    const T = window.transport;
    const w = window.__tap = { tx: [], mic: [], rx: [], rxPcm: [], st: [], long: 0, longMs: 0 };
    const send = T._dvSendTx.bind(T);
    const rms = (s) => { let e = 0, pk = 0; for (let i = 0; i < s.length; i++) { e += s[i] * s[i]; const a = Math.abs(s[i]); if (a > pk) pk = a; } return [Math.sqrt(e / Math.max(1, s.length)) / 32768, pk / 32768]; };
    T._dvSendTx = function (s) { w.tx.push([performance.now(), s.length, ...rms(s)]); return send(s); };
    const mic = T._dv.feedMic.bind(T._dv);
    T._dv.feedMic = function (s) { w.mic.push([performance.now(), s.length, ...rms(s)]); return mic(s); };
    T.addEventListener('binary', (ev) => {
      const b = ev.detail; if (!(b instanceof ArrayBuffer) || new DataView(b).getUint8(0) !== 0x02) return;
      const s = new Int16Array(b, 6);
      w.rx.push([performance.now(), s.length]);
      w.rxPcm.push(s.slice());
    });
    setInterval(() => w.st.push([performance.now(), !!window.freedvSync, window.freedvSNR, window.radeRxCallsign || '', !!window.isTransmitting, T.state.powerMeter, T.state.alcMeter, T.state.micGain]), 100);
    try { new PerformanceObserver((l) => { for (const e of l.getEntries()) { w.long++; w.longMs += e.duration; } }).observe({ entryTypes: ['longtask'] }); } catch (e) { /* none */ }
    window.__tapReset = () => { w.tx.length = 0; w.mic.length = 0; w.rx.length = 0; w.rxPcm.length = 0; w.st.length = 0; w.long = 0; w.longMs = 0; };
  });
  await page.waitForTimeout(1500);
  if (THROTTLE > 1) { const cdp = await ctx.newCDPSession(page); await cdp.send('Emulation.setCPUThrottlingRate', { rate: THROTTLE }); res.throttle = THROTTLE; }

  const py = (args) => new Promise((resolve) => {
    const p = spawn('uv', ['run', '-q', '--with', 'websockets', '--with', 'numpy', path.join(here, 'dv_onair.py'), ...args], { stdio: ['ignore', 'pipe', 'ignore'] });
    let out = ''; p.stdout.on('data', d => out += d);
    p.on('close', () => { try { resolve(JSON.parse(out.trim().split('\n').pop())); } catch (e) { resolve({ error: 'peer: ' + out.slice(-300) }); } });
  });

  if (ROLE === 'tx') {
    // The server on the other radio listens for the over and 5 s around it.
    const peer = py(['--rx', PEER, '--rx-only', '--mode', MODE, '--seconds', String(SECONDS + 5), '--out', OUT, '--tag', TAG]);
    await page.waitForTimeout(6500);          // its start-up: 2.5 + 1.5 s and the connection
    const chk = await page.evaluate(() => ({ f: window.currentFreq, p: window.transport.state.rfPower }));
    if (chk.f !== FREQ || chk.p !== 0) bail('frequency or power moved before the key');
    await page.evaluate(() => window.__tapReset());
    const k0 = await page.evaluate(() => { window.send({ cmd: 'setPTT', value: true }); return performance.now(); });
    let k1;
    try { await page.waitForTimeout(SECONDS * 1000); }
    finally { k1 = await page.evaluate(() => { window.send({ cmd: 'setPTT', value: false }); return performance.now(); }); }
    await page.waitForFunction(() => window.isTransmitting === false, null, { timeout: 8000 }).catch(() => { res.stuckKey = true; });
    const k2 = await page.evaluate(() => performance.now());
    res.unkeyDelay = Math.round(k2 - k1);
    const tap = await page.evaluate(() => ({ tx: window.__tap.tx, mic: window.__tap.mic, st: window.__tap.st, long: window.__tap.long, longMs: window.__tap.longMs }));
    const med = (a) => { const b = a.filter(x => typeof x === 'number').sort((x, y) => x - y); return b.length ? +b[b.length >> 1].toFixed(2) : null; };
    const during = tap.st.filter(x => x[0] >= k0 + 1000 && x[0] <= k1);
    res.txPo = med(during.map(x => x[5])); res.txAlc = med(during.map(x => x[6])); res.modLevel = during.length ? during[0][7] : null;
    // The modem signal against the clock: how much was produced, and what a
    // playback buffer that starts on the first chunk (the page's) runs dry of.
    const tx = tap.tx.filter(c => c[0] >= k0), mic = tap.mic.filter(c => c[0] >= k0 && c[0] <= k1);
    const sum = (a) => a.reduce((s, c) => s + c[1], 0);
    res.keyed = +((k1 - k0) / 1000).toFixed(2);
    res.micSec = +(sum(mic) / 48000).toFixed(2);
    res.modemSec = +(sum(tx) / 48000).toFixed(2);
    const r2 = (a, k) => a.length ? +Math.sqrt(a.reduce((q, c) => q + c[k] * c[k], 0) / a.length).toFixed(4) : null;
    res.micRms = r2(mic, 2); res.micPeak = mic.length ? +Math.max(...mic.map(c => c[3])).toFixed(3) : null;
    res.modemRms = r2(tx, 2); res.modemPeak = tx.length ? +Math.max(...tx.map(c => c[3])).toFixed(3) : null;
    res.firstChunkMs = tx.length ? Math.round(tx[0][0] - k0) : null;
    res.chunks = tx.length;
    const gaps = tx.slice(1).map((c, i) => c[0] - tx[i][0]);
    res.chunkGapMaxMs = gaps.length ? Math.round(Math.max(...gaps)) : null;
    res.chunkMs = tx.length ? Math.round(sum(tx) / tx.length / 48) : null;
    // The page's playback: a chunk that finds the buffer empty waits
    // RESERVE ms before it plays (DV_TX_RESERVE_MS in serial-transport.js).
    let level = 0, last = null, holdUntil = 0, dry = 0, dryMs = 0;
    for (const [t, n] of tx) {
      if (t > k1) break;
      if (last === null) { holdUntil = t + RESERVE; last = t; level = n; continue; }
      const from = Math.max(last, holdUntil);
      if (t > from) {
        const drained = (t - from) * 48;
        if (drained >= level) { dry++; dryMs += (drained - level) / 48; level = 0; holdUntil = t + RESERVE; } else level -= drained;
      }
      level += n; last = t;
    }
    res.bufferRanDry = dry; res.bufferDryMs = Math.round(dryMs);
    res.longTasks = tap.long; res.longTaskMs = Math.round(tap.longMs);
    res.peer = await peer;
  } else {
    await page.evaluate(() => window.__tapReset());
    const t0p = await page.evaluate(() => performance.now());
    const peer = await py(['--tx', PEER, '--mode', MODE, '--seconds', String(SECONDS), '--out', OUT, '--tag', TAG + '-peer']);
    await page.waitForTimeout(1500);
    res.peer = peer;
    const tap = await page.evaluate(() => {
      const w = window.__tap; let n = 0; for (const s of w.rxPcm) n += s.length;
      const all = new Int16Array(n); let o = 0; for (const s of w.rxPcm) { all.set(s, o); o += s.length; }
      let bin = ''; const u = new Uint8Array(all.buffer);
      for (let i = 0; i < u.length; i += 0x8000) bin += String.fromCharCode.apply(null, u.subarray(i, i + 0x8000));
      return { st: w.st, rx: w.rx, pcm: btoa(bin), long: w.long, longMs: w.longMs };
    });
    const st = tap.st;
    const firstSync = st.find(s => s[1]);
    const lastSync = [...st].reverse().find(s => s[1]);
    res.locked = !!firstSync;
    if (firstSync) {
      const span = st.filter(s => s[0] >= firstSync[0] && s[0] <= lastSync[0]);
      res.syncSec = +((lastSync[0] - firstSync[0]) / 1000).toFixed(2);
      res.syncHeld = +(span.filter(s => s[1]).length / span.length).toFixed(3);
      let drops = 0; for (let i = 1; i < span.length; i++) if (span[i - 1][1] && !span[i][1]) drops++;
      res.drops = drops;
      const snr = span.filter(s => s[1]).map(s => s[2]).sort((a, b) => a - b);
      res.snr = +snr[snr.length >> 1].toFixed(1);
      const id = st.find(s => s[3]);
      res.id = id ? [+((id[0] - firstSync[0]) / 1000).toFixed(1), id[3]] : null;
      // The decoded speech against the clock: a decoder slower than real
      // time delivers less audio than the time it covers.
      const rx = tap.rx.filter(c => c[0] >= firstSync[0] - 200);
      const audio = rx.reduce((s, c) => s + c[1], 0) / 48000;
      res.rxAudioSec = +audio.toFixed(2);
      res.rxAudioWall = rx.length ? +((rx[rx.length - 1][0] - rx[0][0]) / 1000).toFixed(2) : 0;
      const g = rx.slice(1).map((c, i) => c[0] - rx[i][0]);
      res.rxChunkGapMaxMs = g.length ? Math.round(Math.max(...g)) : null;
    }
    res.longTasks = tap.long; res.longTaskMs = Math.round(tap.longMs);
    const pcm = Buffer.from(tap.pcm, 'base64');
    if (pcm.length) {
      fs.mkdirSync(OUT, { recursive: true });
      const h = Buffer.alloc(44);
      h.write('RIFF', 0); h.writeUInt32LE(36 + pcm.length, 4); h.write('WAVEfmt ', 8); h.writeUInt32LE(16, 16); h.writeUInt16LE(1, 20); h.writeUInt16LE(1, 22);
      h.writeUInt32LE(48000, 24); h.writeUInt32LE(96000, 28); h.writeUInt16LE(2, 32); h.writeUInt16LE(16, 34); h.write('data', 36); h.writeUInt32LE(pcm.length, 40);
      res.wav = path.join(OUT, TAG + '.wav');
      fs.writeFileSync(res.wav, Buffer.concat([h, pcm]));
    }
  }
} catch (e) {
  if (!res.error) res.error = String(e && e.message || e);
} finally {
  if (page) {
    // Whatever happened: key up, then the transport's own way back.
    try { await page.evaluate(() => { try { window.send({ cmd: 'setPTT', value: false }); } catch (e) { /* no transport */ } }); await page.waitForTimeout(800); } catch (e) { /* page gone */ }
    try { await page.evaluate(() => window.dvStop && window.dvStop()); await page.waitForTimeout(500); } catch (e) { /* page gone */ }
    try { await page.evaluate(() => window.serialTransport && window.serialTransport.close()); } catch (e) { /* page gone */ }
  }
  res.logs = logs.slice(-12);
  console.log(JSON.stringify(res));
  await browser.close();
  server.close();
}
