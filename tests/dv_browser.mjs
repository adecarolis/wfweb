// Digital voice (RADE V2) on two Standalone virtual rigs sharing the browser
// air bus (?virtual=1&id=1 and id=2), never a real radio.
//
// Both rigs switch digital voice on from the page (STARTING, then the
// indicator) with Chromium's fake microphone playing real speech
// (rade_c's wav/peter.wav).  A keys an over with its callsign set: B locks
// (SYNC), plays the decoded speech, and shows A's callsign in the indicator;
// A's key stays down for the end-of-over signal; B loses the signal and
// keeps the callsign for 10 s.  Then B to A.  MON on B hands the page the
// channel itself, untouched, and released the decoded speech again.  A
// callsign the ID cannot carry shows ID NOT SENT and the over goes out with
// no ID.  Digital voice switches itself off when the rig leaves the voice
// modes.
//
// Needs playwright-core and a Chromium (found like contest_browser.mjs).
// Run through tests/test_dv_modem_sim.py.  WFWEB_SHOT_DIR=<dir> saves
// screenshots.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(here, '..');
const SPEECH = path.join(ROOT, 'resources', 'rade_c', 'wav', 'peter.wav');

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
if (process.argv.includes('--probe')) {
  if (!fs.existsSync(SPEECH)) { console.log('no speech sample at ' + SPEECH); process.exit(3); }
  console.log(found ? `playwright-core ${found.core}\nchromium ${found.chrome}` : 'no browser');
  process.exit(found ? 0 : 3);
}
if (!found) { console.error('no playwright-core / Chromium found'); process.exit(3); }
const { chromium } = createRequire(import.meta.url)(found.core);

let fails = 0;
function check(ok, msg) { console.log((ok ? 'PASS ' : 'FAIL ') + msg); if (!ok) fails++; }
const SHOTS = process.env.WFWEB_SHOT_DIR || '';
async function shot(page, name) { if (SHOTS) { fs.mkdirSync(SHOTS, { recursive: true }); await page.screenshot({ path: path.join(SHOTS, name + '.png') }); } }

const dist = fs.mkdtempSync(path.join(os.tmpdir(), 'wfweb-dv-'));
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
// 127.0.0.1 is a secure context: getUserMedia and the AudioWorklet work.
const rigUrl = (id) => `http://127.0.0.1:${server.address().port}/?virtual=1&id=${id}`;

const browser = await chromium.launch({ executablePath: found.chrome, args: [
  '--autoplay-policy=no-user-gesture-required',
  '--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream', '--use-file-for-fake-audio-capture=' + SPEECH,
  // two rigs in two tabs: the one behind must not have its timers throttled
  '--disable-background-timer-throttling', '--disable-renderer-backgrounding', '--disable-backgrounding-occluded-windows'] });
const FREQ = 14236000;
try {
  const ctx = await browser.newContext({ viewport: { width: 1400, height: 900 } });
  async function rig(id, call) {
    const page = await ctx.newPage();
    page.on('pageerror', (e) => { console.log(`pageerror (rig ${id}): ` + e.message); fails++; });
    page.on('dialog', (d) => { console.log(`a modal dialog (rig ${id}): ` + d.message()); fails++; d.dismiss(); });
    page.on('console', (m) => { if (m.type() === 'error') console.log(`console (rig ${id}): ` + m.text()); });
    await page.goto(rigUrl(id));
    if (id === 1) await page.evaluate(() => { localStorage.clear(); sessionStorage.clear(); });
    await page.goto(rigUrl(id));
    await page.click('#startBtn');
    await page.waitForFunction(() => window.currentFreq > 0 && window.audioEnabled === true && typeof window.toggleFreeDV === 'function', null, { timeout: 30000 });
    await page.evaluate(({ call, f }) => {
      window.App.callsign.set(call);
      send({ cmd: 'setFrequency', value: f });
      setMode('USB');
    }, { call, f: FREQ });
    await page.waitForFunction(() => window.currentMode === 'USB', null, { timeout: 10000 });
    await page.evaluate(() => window.startMic());
    await page.waitForFunction(() => window.micEnabled === true, null, { timeout: 15000 });
    // What the transport hands the page's RX audio path, and what came off the air.
    await page.evaluate(() => {
      const T = window.transport;
      window.__rx = { frames: 0, loud: 0, same: 0, lastAir: null };
      const air = T._onAirRx.bind(T);
      T._onAirRx = function (msg) { window.__rx.lastAir = msg && msg.samples ? msg.samples.slice(0, 64) : null; return air(msg); };
      T.addEventListener('binary', (ev) => {
        const buf = ev.detail; if (!(buf instanceof ArrayBuffer) || new DataView(buf).getUint8(0) !== 0x02) return;
        const s = new Int16Array(buf, 6);
        let e = 0; for (let i = 0; i < s.length; i++) e += s[i] * s[i];
        window.__rx.frames++;
        if (Math.sqrt(e / Math.max(1, s.length)) > 100) window.__rx.loud++;
        const a = window.__rx.lastAir;
        if (a && a.length && s.length >= a.length) { let eq = true; for (let i = 0; i < a.length; i++) if (a[i] !== s[i]) { eq = false; break; } if (eq) window.__rx.same++; }
      });
      window.__rxReset = () => { window.__rx.frames = 0; window.__rx.loud = 0; window.__rx.same = 0; };
      // Whether the indicator ever said STARTING.
      window.__sawStarting = false;
      new MutationObserver(() => { if (document.getElementById('freedvStarting')) window.__sawStarting = true; })
        .observe(document.body, { childList: true, subtree: true });
    });
    return page;
  }
  const A = await rig(1, 'K1FM'), B = await rig(2, 'W1AW');

  const dvOn = async (page, who) => {
    await page.evaluate(() => window.toggleFreeDV());
    await page.waitForFunction(() => window.freedvEnabled === true || !!document.getElementById('freedvNotice'), null, { timeout: 90000 });
    const st = await page.evaluate(() => ({
      on: window.freedvEnabled, mode: window.freedvModeName, starting: window.__sawStarting,
      notice: (document.getElementById('freedvNotice') || {}).textContent || '',
      label: (document.getElementById('freedvModeLink') || {}).textContent || '',
      shown: getComputedStyle(document.getElementById('freedvIndicator')).display !== 'none',
      tile: (document.getElementById('modeBtn') || document.body).textContent }));
    check(st.on && st.mode === 'RADEV2' && st.shown && /RADE V2/.test(st.label), `${who}: digital voice on in RADE V2, the indicator shows it ` + JSON.stringify({ on: st.on, mode: st.mode, label: st.label, notice: st.notice }));
    check(st.starting, `${who}: the indicator said STARTING while the module loaded`);
  };
  await dvOn(A, 'A');
  await dvOn(B, 'B');
  await shot(A, 'dv-A-on');

  const state = (page) => page.evaluate(() => ({
    sync: window.freedvSync, snr: window.freedvSNR, call: window.radeRxCallsign,
    shown: (document.getElementById('freedvCallsign') || {}).textContent || '',
    syncText: (document.getElementById('freedvSyncEl') || {}).textContent || '',
    noId: !!document.getElementById('freedvNoIdWarn'), tx: window.isTransmitting, rx: Object.assign({}, window.__rx, { lastAir: undefined }) }));

  // One over from `tx` heard by `rx`: `call` is what rx must show (or '' for none).
  async function over(tx, rx, txName, rxName, call, opts = {}) {
    await rx.evaluate(() => window.__rxReset());
    await tx.evaluate(() => window.send({ cmd: 'setPTT', value: true }));
    await tx.waitForFunction(() => window.isTransmitting === true, null, { timeout: 5000 });
    const locked = await rx.waitForFunction(() => window.freedvSync === true, null, { timeout: 8000 }).then(() => true, () => false);
    check(locked, `${rxName} locks on ${txName}'s over (SYNC)`);
    let heard = '';
    if (call) {
      heard = await rx.waitForFunction((c) => window.radeRxCallsign === c && (document.getElementById('freedvCallsign') || {}).textContent === c ? c : null, call, { timeout: 15000 })
        .then(h => h.jsonValue(), () => '');
      check(heard === call, `${rxName} shows ${txName}'s callsign ${call} in the indicator: ` + JSON.stringify((await state(rx)).shown));
    } else {
      await rx.waitForTimeout(opts.holdMs || 11000);
      const s = await state(rx);
      check(!s.call && !s.shown, `${rxName} shows no callsign from an over without an ID: ` + JSON.stringify(s.call));
    }
    if (opts.during) await opts.during();
    const mid = await state(rx);
    check(mid.sync && mid.syncText === 'SYNC' && mid.snr > 5, `${rxName} still locked, SNR ${mid.snr && mid.snr.toFixed(1)}`);
    check(mid.rx.loud > 20, `${rxName} plays the decoded speech (${mid.rx.loud} loud frames of ${mid.rx.frames})`);
    const t0 = Date.now();
    await tx.evaluate(() => window.send({ cmd: 'setPTT', value: false }));
    const keyWas = await tx.evaluate(() => window.isTransmitting);
    await tx.waitForFunction(() => window.isTransmitting === false, null, { timeout: 5000 });
    const held = Date.now() - t0;
    check(keyWas === true && held >= 250, `${txName} keeps the key down for the end of over (${held} ms)`);
    const lost = await rx.waitForFunction(() => window.freedvSync === false, null, { timeout: 5000 }).then(() => true, () => false);
    check(lost, `${rxName} loses the signal when ${txName} unkeys`);
    if (call) {
      const after = await state(rx);
      check(after.call === call, `${rxName} keeps ${call} after the signal went`);
    }
  }

  // ---- A to B ----------------------------------------------------------------------------
  await over(A, B, 'A', 'B', 'K1FM', {
    during: async () => {
      // MON, held on B: the page gets the channel itself, as it came off the air.
      await B.evaluate(() => window.__rxReset());
      await B.dispatchEvent('#freedvMonBtn', 'mousedown');
      await B.waitForTimeout(1500);
      const mon = await state(B);
      check(await B.evaluate(() => window.transport._dv.monitor === true), 'MON pressed: the session monitors');
      check(mon.rx.frames > 20 && mon.rx.same >= mon.rx.frames - 2, `MON: the page gets the air untouched (${mon.rx.same} of ${mon.rx.frames} frames equal to what came off the bus)`);
      await B.dispatchEvent('#freedvMonBtn', 'mouseup');
      await B.waitForTimeout(300);
      await B.evaluate(() => window.__rxReset());
      await B.waitForTimeout(1500);
      const dec = await state(B);
      check(await B.evaluate(() => window.transport._dv.monitor === false), 'MON released');
      check(dec.rx.frames > 10 && dec.rx.same <= 1, `released, decoded speech again (${dec.rx.same} of ${dec.rx.frames} frames are the raw air)`);
      await shot(B, 'dv-B-hears-A');
    },
  });
  // The callsign heard stays readable for 10 s after the signal, then goes.
  const cleared = await B.waitForFunction(() => !window.radeRxCallsign && !document.getElementById('freedvCallsign'), null, { timeout: 14000 }).then(() => true, () => false);
  check(cleared, 'B clears the callsign about 10 s after the signal went');

  // ---- B to A ----------------------------------------------------------------------------
  await over(B, A, 'B', 'A', 'W1AW');
  await shot(A, 'dv-A-hears-B');

  // ---- a callsign the ID cannot carry ----------------------------------------------------
  // The page's callsign field keeps only the ID's own alphabet (A-Z 0-9 /),
  // so K1FM-7 can only come in by the protocol: setDvId as the server's page
  // sends it for an on-air call.
  await A.evaluate(() => window.send({ cmd: 'setDvId', call: 'K1FM-7', grid: '' }));
  const warned = await A.waitForFunction(() => { const w = document.getElementById('freedvNoIdWarn'); return w && /ID NOT SENT/.test(w.textContent); }, null, { timeout: 5000 }).then(() => true, () => false);
  check(warned, 'A: setDvId K1FM-7 shows ID NOT SENT');
  await shot(A, 'dv-A-id-not-sent');
  await over(A, B, 'A', 'B', '', { holdMs: 10000 });
  // A callsign longer than the ID's 32 characters is what the page itself can set.
  await A.evaluate(() => window.App.callsign.set('K1FM'));
  await A.waitForFunction(() => !document.getElementById('freedvNoIdWarn'), null, { timeout: 5000 }).then(() => check(true, 'A: back to K1FM, the warning goes'), () => check(false, 'A: back to K1FM, the warning goes'));
  await A.evaluate(() => window.App.callsign.set('K1FM/' + 'P'.repeat(30)));
  const longWarn = await A.waitForFunction(() => !!document.getElementById('freedvNoIdWarn'), null, { timeout: 5000 }).then(() => true, () => false);
  check(longWarn, 'A: a 35-character callsign from the page shows ID NOT SENT');
  await A.evaluate(() => window.App.callsign.set('K1FM'));
  await A.waitForFunction(() => !document.getElementById('freedvNoIdWarn'), null, { timeout: 5000 }).catch(() => {});

  // ---- leaving the voice modes switches it off ----------------------------------------------
  await A.evaluate(() => setMode('CW'));
  const off = await A.waitForFunction(() => window.freedvEnabled === false && getComputedStyle(document.getElementById('freedvIndicator')).display === 'none', null, { timeout: 8000 }).then(() => true, () => false);
  check(off, 'A: the rig going to CW switches digital voice off and the indicator goes');
  check(await A.evaluate(() => !window.transport._dv.active()), 'A: the modem is out of the audio path');
  await shot(A, 'dv-A-cw-off');
} catch (e) {
  console.log('FAIL exception: ' + (e && e.stack || e)); fails++;
} finally {
  await browser.close();
  server.close();
  fs.rmSync(dist, { recursive: true, force: true });
}
console.log(fails ? `\n${fails} check(s) FAILED` : '\nall passed');
process.exit(fails ? 1 : 0);
