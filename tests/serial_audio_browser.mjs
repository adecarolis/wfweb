// Which audio output the Standalone Web Serial transport sends TX audio to,
// in a real browser against a fake rig, with the browser's device list
// stubbed: two rigs' codecs with the same label, as an IC-7300 and an IC-705
// have. The output must be the one of the device we receive from, and an
// output id saved by an earlier version (directTxAudioId), gone since, must
// not matter: setSinkId failed on it and TX came out of the computer's
// speaker (IC-705, 2027-01-01).
//
// Needs playwright-core and a Chromium (found like comp_browser.mjs);
// `--probe` only reports whether they were found. Run through
// tests/test_serial_connect.py.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(here, '..');

function findBrowser() {
  const home = os.homedir();
  let core = process.env.WFWEB_PLAYWRIGHT_CORE || null;
  if (!core) {
    const cands = [];
    for (const base of [path.join(home, '.npm', '_npx'), path.join(ROOT, 'node_modules')]) {
      if (!fs.existsSync(base)) continue;
      const dirs = base.endsWith('node_modules') ? [base] : fs.readdirSync(base).map(d => path.join(base, d, 'node_modules'));
      for (const d of dirs) {
        const p = path.join(d, 'playwright-core');
        if (fs.existsSync(path.join(p, 'package.json'))) cands.push({ p, v: JSON.parse(fs.readFileSync(path.join(p, 'package.json'))).version });
      }
    }
    cands.sort((a, b) => b.v.localeCompare(a.v, undefined, { numeric: true }));
    if (cands.length) core = cands[0].p;
  }
  let chrome = process.env.WFWEB_CHROMIUM || null;
  if (!chrome) {
    const base = path.join(home, '.cache', 'ms-playwright');
    if (fs.existsSync(base)) {
      const revs = fs.readdirSync(base).filter(d => /^chromium-\d+$/.test(d)).sort((a, b) => parseInt(b.slice(9)) - parseInt(a.slice(9)));
      for (const r of revs) {
        for (const sub of ['chrome-linux64/chrome', 'chrome-linux/chrome']) {
          const p = path.join(base, r, sub);
          if (fs.existsSync(p)) { chrome = p; break; }
        }
        if (chrome) break;
      }
    }
    if (!chrome) for (const p of ['/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser']) if (fs.existsSync(p)) { chrome = p; break; }
  }
  return core && chrome ? { core, chrome } : null;
}

const found = findBrowser();
if (process.argv.includes('--probe')) { console.log(found ? `playwright-core ${found.core}\nchromium ${found.chrome}` : 'no browser'); process.exit(found ? 0 : 3); }
if (!found) { console.error('no playwright-core / Chromium found'); process.exit(3); }
const { chromium } = createRequire(import.meta.url)(found.core);

let fails = 0;
function check(ok, msg) { console.log((ok ? 'PASS ' : 'FAIL ') + msg); if (!ok) fails++; }

// ---- build + serve the Standalone bundle -----------------------------------
const dist = fs.mkdtempSync(path.join(os.tmpdir(), 'wfweb-seraud-'));
execFileSync('bash', [path.join(ROOT, 'tools', 'build-static.sh'), dist], { stdio: 'ignore' });
const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.mjs': 'text/javascript', '.css': 'text/css', '.wasm': 'application/wasm', '.svg': 'image/svg+xml', '.png': 'image/png', '.json': 'application/json', '.onnx': 'application/octet-stream' };
const server = http.createServer((req, res) => {
  let p = decodeURIComponent(new URL(req.url, 'http://x').pathname);
  if (p.endsWith('/')) p += 'index.html';
  const f = path.join(dist, path.normalize(p));
  if (!f.startsWith(dist) || !fs.existsSync(f) || fs.statSync(f).isDirectory()) { res.writeHead(404); res.end(); return; }
  res.writeHead(200, { 'Content-Type': TYPES[path.extname(f)] || 'application/octet-stream', 'Cache-Control': 'no-store' });
  fs.createReadStream(f).pipe(res);
});
await new Promise(r => server.listen(0, '127.0.0.1', r));
const BASE = `http://127.0.0.1:${server.address().port}/`;

// A fake IC-7300 behind navigator.serial: answers the probe, frequency and
// mode, AGC (16 12, 1 FAST / 2 MID / 3 SLOW, FAST and NG in FM like the
// radio), takes a mode set, and ACKs everything else.
function fakeIc7300() {
  const RIG = 0x94, CTL = 0xE0;
  const rig = window.__rig = { agc: 2, mode: 0x01, freq: 14074000 };
  const log = window.__civLog = [];
  let ctrl = null;
  const readable = new ReadableStream({ start(c) { ctrl = c; } });
  const reply = (bytes) => ctrl.enqueue(new Uint8Array([0xFE, 0xFE, CTL, RIG, ...bytes, 0xFD]));
  const bcd = (hz) => { const out = []; for (let i = 0; i < 5; i++) { const two = hz % 100; hz = Math.floor(hz / 100); out.push(((two / 10 | 0) << 4) | (two % 10)); } return out; };
  const respond = (p) => {
    const [c, s] = p;
    if (c === 0x19) return reply([0x19, 0x00, RIG]);
    if (c === 0x03) return reply([0x03, ...bcd(rig.freq)]);
    if (c === 0x04) return reply([0x04, rig.mode, 0x01]);
    if (c === 0x06 && p.length >= 2) { rig.mode = p[1]; return reply([0xFB]); }
    if (c === 0x16 && s === 0x12) {
      const fm = rig.mode === 0x05;
      if (p.length === 2) return reply([0x16, 0x12, fm ? 1 : rig.agc]);
      if (fm || p[2] < 1 || p[2] > 3) return reply([0xFA]);
      rig.agc = p[2];
      return reply([0xFB]);
    }
    return reply([0xFB]);
  };
  let buf = [];
  const writable = new WritableStream({
    write(chunk) {
      for (const b of chunk) {
        buf.push(b);
        if (b !== 0xFD) continue;
        let i = 0;
        while (buf[i] === 0xFE) i++;
        const payload = buf.slice(i + 2, buf.length - 1);
        buf = [];
        if (!payload.length) continue;
        log.push(payload);
        setTimeout(() => respond(payload), 3);
      }
    },
  });
  const port = {
    readable, writable,
    open: async () => {}, close: async () => {},
    getInfo: () => ({ usbVendorId: 0x10C4, usbProductId: 0xEA60 }),
    addEventListener() {}, removeEventListener() {},
  };
  const serial = {
    getPorts: async () => [], requestPort: async () => port,
    addEventListener() {}, removeEventListener() {},
  };
  Object.defineProperty(Navigator.prototype, 'serial', { configurable: true, get: () => serial });
}

const browser = await chromium.launch({
  executablePath: found.chrome, headless: true,
  args: ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream', '--autoplay-policy=no-user-gesture-required'],
});

// Real capture is Chromium's fake microphone; the list and the ids are ours.
function fakeDevices(rxGroup) {
  const dev = (kind, label, deviceId, groupId) => ({ kind, label, deviceId, groupId });
  const list = [
    dev('audioinput', 'Built-in Audio Analog Stereo', 'mic', 'laptop'),
    dev('audioinput', 'PCM2901 Audio Codec Analog Stereo', 'in-' + rxGroup, rxGroup),
    dev('audiooutput', 'Built-in Audio Analog Stereo', 'speaker', 'laptop'),
    dev('audiooutput', 'PCM2901 Audio Codec Analog Stereo', 'out-A', 'A'),
    dev('audiooutput', 'PCM2901 Audio Codec Analog Stereo', 'out-B', 'B'),
  ];
  const md = navigator.mediaDevices;
  md.enumerateDevices = async () => list;
  const gum = md.getUserMedia.bind(md);
  md.getUserMedia = async (c) => {
    const want = c.audio && c.audio.deviceId && c.audio.deviceId.exact;
    const stream = await gum({ audio: true });
    const d = list.find((x) => x.deviceId === want);
    if (d) stream.getAudioTracks()[0].getSettings = () => ({ deviceId: d.deviceId, groupId: d.groupId });
    return stream;
  };
  window.__sinks = [];
  AudioContext.prototype.setSinkId = async function (id) {
    window.__sinks.push(id);
    if (!list.some((d) => d.deviceId === id)) throw new DOMException('not found', 'NotFoundError');
  };
  localStorage.setItem('directTxAudioId', 'out-gone');
}

try {
  for (const group of ['A', 'B']) {
    const ctx = await browser.newContext();
    const page = await ctx.newPage();
    page.on('pageerror', (e) => check(false, 'pageerror: ' + e.message));
    await page.addInitScript(fakeIc7300);
    await page.addInitScript(fakeDevices, group);
    await page.goto(BASE);
    await page.click('#startBtn');
    await page.waitForFunction(() => window.serialTransport && serialTransport._rxAudio.stream, null, { timeout: 30000 });
    await page.evaluate(() => {                       // one silent, modem-tagged frame
      const v = new DataView(new ArrayBuffer(6 + 960));
      v.setUint8(0, 0x03); v.setUint8(1, 0x01);
      serialTransport.sendAudioFrame(v.buffer);
    });
    await page.waitForFunction(() => serialTransport._txAudio.ctx, null, { timeout: 10000 });
    const sinks = await page.evaluate(() => window.__sinks.filter((s) => s !== 'speaker'));
    check(sinks.length === 1 && sinks[0] === 'out-' + group,
      `receiving from codec ${group}, TX audio goes to its output (got ${JSON.stringify(sinks)})`);
    await ctx.close();
  }
} finally {
  await browser.close();
  server.close();
  fs.rmSync(dist, { recursive: true, force: true });
}
process.exit(fails ? 1 : 0);
