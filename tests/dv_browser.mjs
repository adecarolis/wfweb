// Digital voice on two Standalone virtual rigs sharing the browser air bus
// (?virtual=1&id=1 and id=2), never a real radio.  RADE V2 first, in full;
// then the modes of N4IP (see "the other modes" below).
//
// Both rigs switch digital voice on from the page (STARTING, then the
// indicator) with Chromium's fake microphone playing real speech
// (rade_c's wav/peter.wav, 30 dB down: the levelling has to bring it back).  A keys an over with its callsign set: B locks
// (SYNC), plays the decoded speech, and shows A's callsign in the indicator;
// A's key stays down for the end-of-over signal; B loses the signal and
// keeps the callsign for 10 s.  Then B to A.  MON on B hands the page the
// channel itself, untouched, and released the decoded speech again.  A
// callsign the ID cannot carry shows ID NOT SENT and the over goes out with
// no ID.  Digital voice switches itself off when the rig leaves the voice
// modes.
//
// The other modes: the MODE grid's DIGI VOICE button lists the five modes
// and remembers the one chosen; an over in Mondrian heard in Mondrian Lite
// and back (one signal, two networks), in NORA V1, NORA V2 and PACE V1, each with
// callsign and grid shown (NORA V2's arrives as the over ends); a callsign
// with a stroke shows ID NOT SENT; the mode tile and the indicator fit a
// phone; ?m=NORAV1 starts the mode.  The weights files are fetched from
// models/ and kept in Cache Storage.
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
// The microphone: the speech 30 dB down, as quiet as a laptop's raw one.
// The levelling is what brings it back: without it VOICE is low (amber) on
// the page that listens.
const QUIET = path.join(dist, 'quiet-mic.wav');
{
  const b = Buffer.from(fs.readFileSync(SPEECH));
  for (let i = b.indexOf('data') + 8; i + 1 < b.length; i += 2) b.writeInt16LE(Math.round(b.readInt16LE(i) / 31.6), i);
  fs.writeFileSync(QUIET, b);
}
let weightRequests = [];
let damaged = '';           // this weights file is served with a byte changed
const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.mjs': 'text/javascript', '.css': 'text/css', '.wasm': 'application/wasm', '.svg': 'image/svg+xml', '.png': 'image/png', '.json': 'application/json', '.onnx': 'application/octet-stream' };
const server = http.createServer((req, res) => {
  let p = decodeURIComponent(new URL(req.url, 'http://x').pathname);
  if (p.endsWith('/')) p += 'index.html';
  const f = path.join(dist, path.normalize(p));
  if (!f.startsWith(dist) || !fs.existsSync(f) || fs.statSync(f).isDirectory()) { res.writeHead(404); res.end(); return; }
  if (p.endsWith('.bin')) weightRequests.push(path.basename(p));
  if (damaged && path.basename(p) === damaged) {
    const b = fs.readFileSync(f);
    b[b.length >> 1] ^= 0xff;
    res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Cache-Control': 'no-store' });
    res.end(b);
    return;
  }
  res.writeHead(200, { 'Content-Type': TYPES[path.extname(f)] || 'application/octet-stream', 'Cache-Control': 'no-store' });
  fs.createReadStream(f).pipe(res);
});
await new Promise(r => server.listen(0, '127.0.0.1', r));
// 127.0.0.1 is a secure context: getUserMedia and the AudioWorklet work.
const rigUrl = (id) => `http://127.0.0.1:${server.address().port}/?virtual=1&id=${id}`;

const browser = await chromium.launch({ executablePath: found.chrome, args: [
  '--autoplay-policy=no-user-gesture-required',
  '--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream', '--use-file-for-fake-audio-capture=' + QUIET,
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
    // Nothing chosen yet: the first of the list, RADE V2.
    await page.evaluate(() => window.dvStart(window.dvPreferred()));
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
    // What the indicator shows: the callsign, and the grid behind it where
    // the mode carries one.
    const shown = call + (opts.grid ? ' ' + opts.grid : '');
    const waitId = () => rx.waitForFunction(([c, s]) => window.radeRxCallsign === c && (document.getElementById('freedvCallsign') || {}).textContent === s ? c : null, [call, shown], { timeout: 15000 })
        .then(h => h.jsonValue(), () => '');
    if (call && opts.idAtEnd) {
      // The ID comes in pauses of the voice and for certain as the over
      // ends: keep the key down for a while, the check is after the unkey.
      await rx.waitForTimeout(5000);
    } else if (call) {
      heard = await waitId();
      // PACE gives the callsign as it locks, before any speech is out.
      if (opts.speechMs) await rx.waitForTimeout(opts.speechMs);
      check(heard === call, `${rxName} shows ${txName}'s station ${shown} in the indicator: ` + JSON.stringify((await state(rx)).shown));
    } else {
      await rx.waitForTimeout(opts.holdMs || 11000);
      const s = await state(rx);
      check(!s.call && !s.shown, `${rxName} shows no callsign from an over without an ID: ` + JSON.stringify(s.call));
    }
    if (opts.during) await opts.during();
    const mid = await state(rx);
    check(mid.sync && mid.syncText === 'SYNC' && mid.snr > 5, `${rxName} still locked, SNR ${mid.snr && mid.snr.toFixed(1)}`);
    check(mid.rx.loud > 20, `${rxName} plays the decoded speech (${mid.rx.loud} loud frames of ${mid.rx.frames})`);
    // The gauges: MIC and TX on the sending page, SNR and VOICE on the other.
    const gauges = (page) => page.evaluate(() => {
      const o = {};
      for (const n of ['Snr', 'Voice', 'Mic', 'Tx']) {
        const el = document.getElementById('dvGauge' + n);
        o[n] = el && el.style.display !== 'none' ? el.className.replace(/.*dv-(ok|warn|bad|idle).*/, '$1') + ' ' + el.querySelector('.dv-g-text').textContent : '';
      }
      return o;
    });
    const gt = await gauges(tx), gr = await gauges(rx);
    check(!gt.Snr && !gt.Voice && /^ok \+[23]\d dB$/.test(gt.Mic) && gt.Tx === 'ok OK', `${txName} shows MIC and TX: ` + JSON.stringify(gt));
    check(!gr.Mic && !gr.Tx && /^ok \d+$/.test(gr.Snr) && /^ok -\d+$/.test(gr.Voice), `${rxName} shows SNR and VOICE: ` + JSON.stringify(gr));
    await shot(tx, 'dv-gauges-tx-' + txName[0]);
    const t0 = Date.now();
    await tx.evaluate(() => window.send({ cmd: 'setPTT', value: false }));
    const keyWas = await tx.evaluate(() => window.isTransmitting);
    await tx.waitForFunction(() => window.isTransmitting === false, null, { timeout: 5000 });
    const held = Date.now() - t0;
    check(keyWas === true && held >= 250, `${txName} keeps the key down for the end of over (${held} ms)`);
    const back = await tx.waitForFunction(() => !window.freedvTx && document.getElementById('dvGaugeMic').style.display === 'none', null, { timeout: 3000 }).then(() => true, () => false);
    check(back, `${txName} is back to SNR and VOICE once the key is up`);
    // The virtual rig sends no audio on a quiet air, and a receiver notices
    // a signal gone by the audio that follows it: the listening rig gets
    // quiet noise meanwhile, as a receiver would.  (RADE V2 is told by the
    // end-of-over frame and needs none.)
    let lost = false;
    for (const t1 = Date.now(); Date.now() - t1 < 5000 && !lost;) {
      lost = await rx.evaluate(() => {
        if (window.freedvSync === false) return true;
        const x = new Int16Array(9600);
        for (let i = 0; i < x.length; i++) x[i] = Math.round((Math.random() - 0.5) * 60);
        window.transport._onAirRx({ samples: x });
        return false;
      });
      if (!lost) await rx.waitForTimeout(200);
    }
    check(lost, `${rxName} loses the signal when ${txName} unkeys`);
    if (call && opts.idAtEnd) {
      heard = await waitId();
      check(heard === call, `${rxName} shows ${txName}'s station ${shown} once the over has ended: ` + JSON.stringify((await state(rx)).shown));
    }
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

  // ---- the receiver of RADE V2 ---------------------------------------------------------------
  const rxShown = (page) => page.evaluate(() => (document.getElementById('freedvRxEl') || {}).textContent || '');
  // The word next to the mode's name: a press goes to the other receiver.
  const pickRx = (page, id) => page.evaluate((id) => {
    const el = document.getElementById('freedvRxEl');
    if (el && window.dvReceiver !== id) el.click();
    return !!el;
  }, id);
  const LABEL = { original: 'ORIGINAL', rade2rx: 'RADE2-RX' };
  const rxIs = (page, id, ms = 30000) => page.waitForFunction(([id, label]) => window.dvReceiver === id && !window.dvReceiverPending
    && (document.getElementById('freedvRxEl') || {}).textContent === label, [id, LABEL[id]], { timeout: ms }).then(() => true, () => false);
  check(await rxShown(B) === 'RADE2-RX' && await rxShown(A) === 'RADE2-RX', 'nothing chosen: the pages receive with RADE2-RX: ' + await rxShown(B));
  check(weightRequests.filter(n => n === 'rade2rx.bin').length >= 1, 'its weights were downloaded as RADE V2 started');
  // With the original remembered, a new page downloads nothing for it.
  check(await pickRx(B, 'original') && await rxIs(B, 'original'), 'B: the original chosen');
  await B.evaluate(() => caches.delete('wfweb-dv-weights'));

  // Weights damaged on the way: said in words, and the receiver there was goes on.
  damaged = 'rade2rx.bin';
  await pickRx(B, 'rade2rx');
  const refused = await B.waitForFunction(() => { const n = document.getElementById('freedvNotice'); return n && !window.dvReceiverPending ? n.textContent : null; }, null, { timeout: 30000 }).then(h => h.jsonValue(), () => '');
  check(/rade2rx\.bin is not the file/.test(refused) && /still on ORIGINAL/.test(refused), 'B: damaged weights are told on the page: ' + refused);
  check(await rxShown(B) === 'ORIGINAL' && await B.evaluate(() => window.freedvEnabled && localStorage.getItem('wfDvReceiver') !== 'rade2rx'), 'B: RADE V2 stays on with the original receiver');
  await shot(B, 'dv-B-rx-damaged');
  damaged = '';

  check(await pickRx(B, 'rade2rx') && await rxIs(B, 'rade2rx'), 'B: RADE2-RX chosen again, no reload');
  await shot(B, 'dv-B-rx-switch');
  await over(A, B, 'A', 'B (RADE2-RX)', 'K1FM', { during: () => shot(B, 'dv-B-rade2rx-hears-A') });
  // Both ways while A transmits: each locks on the signal that is there.
  await over(A, B, 'A', 'B (receiver changed twice in the over)', 'K1FM', {
    during: async () => {
      for (const id of ['original', 'rade2rx']) {
        await pickRx(B, id);
        check(await rxIs(B, id), `B: ${id} in use while A transmits`);
        const locked = await B.waitForFunction(() => window.freedvSync === true && window.freedvSNR > 5, null, { timeout: 8000 }).then(() => true, () => false);
        check(locked, `B: ${id} locks on the over in progress`);
      }
      await B.evaluate(() => { setPanel('default'); window.__rxReset(); });
      await B.waitForFunction(() => window.radeRxCallsign === 'K1FM', null, { timeout: 15000 }).catch(() => {});
    },
  });
  // B transmits with RADE2-RX chosen: the transmitter is the same.
  await over(B, A, 'B (RADE2-RX chosen)', 'A', 'W1AW');
  // A phone.
  for (const w of [390, 360]) {
    await B.setViewportSize({ width: w, height: 780 });
    await B.waitForTimeout(400);
    const box = await B.evaluate(() => { const r = document.getElementById('freedvIndicator').getBoundingClientRect(); return { left: r.left, right: r.right, bottom: r.bottom, area: document.getElementById('scopeArea').getBoundingClientRect().right }; });
    check(box.left >= 0 && box.right <= box.area, `${w} px: the indicator with the receiver stays in the scope area: ` + JSON.stringify(box));
    await shot(B, `dv-B-phone-${w}-rade2rx`);
  }
  await B.setViewportSize({ width: 1400, height: 900 });

  // Remembered: a page of its own starts with it, from the stored file.
  const asked = weightRequests.filter(n => n === 'rade2rx.bin').length;
  const D = await ctx.newPage();
  D.on('pageerror', (e) => { console.log('pageerror (rig 4): ' + e.message); fails++; });
  await D.goto(rigUrl(4) + '&f=14236&m=RADEV2');
  await D.click('#startBtn');
  const again = await D.waitForFunction(() => window.freedvEnabled === true && (document.getElementById('freedvRxEl') || {}).textContent === 'RADE2-RX' && window.transport._dv.active(), null, { timeout: 60000 }).then(() => true, () => false);
  check(again, 'a new page starts RADE V2 with the receiver chosen before');
  check(weightRequests.filter(n => n === 'rade2rx.bin').length === asked && asked >= 2, `the weights were not fetched again (${asked} requests before)`);
  await D.close();

  // ---- leaving the voice modes switches it off ----------------------------------------------
  await A.evaluate(() => setMode('CW'));
  const off = await A.waitForFunction(() => window.freedvEnabled === false && getComputedStyle(document.getElementById('freedvIndicator')).display === 'none', null, { timeout: 8000 }).then(() => true, () => false);
  check(off, 'A: the rig going to CW switches digital voice off and the indicator goes');
  check(await A.evaluate(() => !window.transport._dv.active()), 'A: the modem is out of the audio path');
  await shot(A, 'dv-A-cw-off');

  // ---- the other modes --------------------------------------------------------------------
  await A.evaluate(() => setMode('USB'));
  await A.waitForFunction(() => window.currentMode === 'USB', null, { timeout: 10000 });
  for (const [page, grid] of [[A, 'FN30'], [B, 'FN31']]) {
    await page.evaluate((g) => { const el = document.getElementById('digiGrid'); el.value = g; el.dispatchEvent(new Event('input', { bubbles: true })); }, grid);
  }

  // The MODE grid: DIGI VOICE opens the list; Mondrian, NORA and PACE are
  // one button in it, which opens theirs.
  await A.evaluate(() => setPanel('mode'));
  await A.evaluate(() => { for (const b of document.querySelectorAll('#modeGrid .ov-btn')) if (/DIGI VOICE/.test(b.textContent)) b.click(); });
  const buttons = () => A.evaluate(() => Array.from(document.querySelectorAll('#modeGrid .ov-btn:not(.back-btn)')).map(b => (b.querySelector('.btn-label') || b).textContent.trim()));
  const press = (label) => A.evaluate((l) => { for (const b of document.querySelectorAll('#modeGrid .ov-btn')) if ((b.querySelector('.btn-label') || b).textContent.trim() === l) { b.click(); return; } }, label);
  const top = await buttons();
  check(JSON.stringify(top) === '["RADE V2","Mondrian / NORA / PACE"]', 'DIGI VOICE lists RADE V2 and one button for Mondrian / NORA / PACE: ' + JSON.stringify(top));
  await shot(A, 'dv-A-picker');
  await press('Mondrian / NORA / PACE');
  const five = await buttons();
  check(JSON.stringify(five) === '["Mondrian","Mondrian Lite","NORA V1","NORA V2","PACE V1"]', 'that button opens the five variants: ' + JSON.stringify(five));
  await shot(A, 'dv-A-picker-variants');
  await A.evaluate(() => document.querySelector('#modeGrid .back-btn').click());
  check((await buttons()).length === 2, 'the back key goes up one level');
  await press('Mondrian / NORA / PACE');
  await press('Mondrian');

  // `page` in `id`, started the way the picker starts it.
  const inMode = async (page, who, id, label, { press = true } = {}) => {
    if (press) await page.evaluate((m) => window.dvStart(m), id);
    // The page names the new mode at once; the modem behind it is there
    // when the session has it and the page has its answer.
    await page.waitForFunction((m) => (window.freedvEnabled === true && window.freedvModeName === m && !window.dvStarting
        && window.transport._dv.mode === m && window.transport._dv.active())
      || !!document.getElementById('freedvNotice'), id, { timeout: 90000 });
    const st = await page.evaluate(() => ({
      on: window.freedvEnabled, mode: window.freedvModeName,
      notice: (document.getElementById('freedvNotice') || {}).textContent || '',
      label: (document.getElementById('freedvModeLink') || {}).textContent || '',
      remembered: localStorage.getItem('wfDvMode'), preferred: window.dvPreferred(),
      rigMode: window.currentMode, sync: window.freedvSync, call: window.radeRxCallsign,
      shown: (document.getElementById('freedvCallsign') || {}).textContent || '' }));
    check(st.on && st.mode === id && st.label === label, `${who}: digital voice on in ${label}, the indicator names it ` + JSON.stringify(st));
    check(!st.sync && !st.call && !st.shown, `${who}: nothing of the mode before is left in the indicator (no SYNC, no station)`);
    check(st.remembered === id && st.preferred === id, `${who}: ${id} is the mode a press on DIGI VOICE starts next time`);
  };

  // Mondrian and Mondrian Lite are one signal on the air.
  await inMode(A, 'A', 'MONDRIAN', 'Mondrian', { press: false });
  await inMode(B, 'B', 'MONDRIANLITE', 'Mondrian Lite');
  await over(A, B, 'A (Mondrian)', 'B (Mondrian Lite)', 'K1FM', { grid: 'FN30' });
  await shot(B, 'dv-B-mondrian-lite-hears-A');
  await over(B, A, 'B (Mondrian Lite)', 'A (Mondrian)', 'W1AW', { grid: 'FN31' });

  await inMode(A, 'A', 'NORAV1', 'NORA V1');
  await inMode(B, 'B', 'NORAV1', 'NORA V1');
  await over(A, B, 'A (NORA V1)', 'B (NORA V1)', 'K1FM', { grid: 'FN30' });
  await shot(B, 'dv-B-nora1-hears-A');

  // A callsign with a stroke does not pack into these modes' ID: the page
  // says so and nothing cut short goes out.
  await A.evaluate(() => window.App.callsign.set('K1FM/P'));
  const stroke = await A.waitForFunction(() => { const w = document.getElementById('freedvNoIdWarn'); return w && /ID NOT SENT/.test(w.textContent) && /NORA V1 cannot carry the callsign K1FM\/P/.test(w.title); }, null, { timeout: 5000 }).then(() => true, () => false);
  check(stroke, 'A in NORA V1: the callsign K1FM/P shows ID NOT SENT and says which mode cannot carry it');
  await over(A, B, 'A (NORA V1, K1FM/P)', 'B', '', { holdMs: 6000 });
  await A.evaluate(() => window.App.callsign.set('K1FM'));
  await A.waitForFunction(() => !document.getElementById('freedvNoIdWarn'), null, { timeout: 5000 }).then(() => check(true, 'A: back to K1FM, the warning goes'), () => check(false, 'A: back to K1FM, the warning goes'));

  // A phone: the mode tile takes the mode's short name, and the new modes
  // take no more of the top bar than RADE V2 does.  (This page with a
  // virtual rig is wider than a phone with any digital voice mode on; the
  // Server page is the one phones use.)
  const phone = () => A.evaluate(() => {
    const r = (el) => Math.round(el.getBoundingClientRect().right);
    return { tile: document.getElementById('modeBtn').textContent.trim(), win: window.innerWidth,
             bar: r(document.getElementById('topBar')), ind: r(document.getElementById('freedvIndicator')) };
  });
  const widths = {};
  for (const [id, label, short] of [['RADEV2', 'RADE V2', 'RADE'], ['MONDRIANLITE', 'Mondrian Lite', 'MONL'], ['NORAV1', 'NORA V1', 'NOR1'], ['PACEV1', 'PACE V1', 'PACE']]) {
    await A.setViewportSize({ width: 1400, height: 900 });
    await inMode(A, 'A', id, label);
    for (const w of [390, 360]) {
      await A.setViewportSize({ width: w, height: 780 });
      await A.waitForTimeout(400);
      const ph = await phone();
      widths[id + w] = ph;
      check(ph.tile === 'USB | ' + short, `${w} px, ${label}: the mode tile reads the short name: ` + JSON.stringify(ph.tile));
      if (id !== 'RADEV2') check(ph.bar <= widths['RADEV2' + w].bar + 2 && ph.ind <= widths['RADEV2' + w].ind + 2,
        `${w} px, ${label}: the top bar and the indicator are no wider than in RADE V2 ` + JSON.stringify({ now: ph, radeV2: widths['RADEV2' + w] }));
      await shot(A, `dv-A-phone-${w}-${id}`);
    }
  }
  await A.setViewportSize({ width: 1400, height: 900 });

  // NORA V2 sends its ID in the pauses of the voice and as the over ends.
  await inMode(A, 'A', 'NORAV2', 'NORA V2');
  await inMode(B, 'B', 'NORAV2', 'NORA V2');
  await over(A, B, 'A (NORA V2)', 'B (NORA V2)', 'K1FM', { grid: 'FN30', idAtEnd: true });
  await shot(B, 'dv-B-nora2-heard-A');
  const cleared2 = await B.waitForFunction(() => !window.radeRxCallsign && !document.getElementById('freedvCallsign'), null, { timeout: 14000 }).then(() => true, () => false);
  check(cleared2, 'B clears a callsign that arrived as the over ended, about 10 s later');

  // The recorder's digital voice panel takes the mode's name from the table.
  check(await A.evaluate(() => window.WfDvModes.find(window.freedvModeName).label === 'NORA V2' && window.defaultLogMode() === 'DIGITALVOICE'),
    'A: the log and the recorder take the mode\'s name and log mode from the table');

  // PACE V1: the callsign is read as the over starts, a stroke included;
  // the grid comes only in the pauses of a long over.
  await A.evaluate(() => window.App.callsign.set('K1FM/P'));
  await inMode(A, 'A', 'PACEV1', 'PACE V1');
  await inMode(B, 'B', 'PACEV1', 'PACE V1');
  await over(A, B, 'A (PACE V1)', 'B (PACE V1)', 'K1FM/P', { speechMs: 4000 });
  check(await A.evaluate(() => !document.getElementById('freedvNoIdWarn')), 'A in PACE V1: no ID NOT SENT for K1FM/P');
  await shot(B, 'dv-B-pace-hears-A');
  await over(B, A, 'B (PACE V1)', 'A (PACE V1)', 'W1AW', { speechMs: 4000 });
  await A.evaluate(() => window.App.callsign.set('K1FM'));

  // Each weights file came over the network once for the two pages: the
  // second page and every later start found it in Cache Storage.
  const counts = {};
  for (const n of weightRequests) counts[n] = (counts[n] || 0) + 1;
  check(['mondrian.bin', 'mondrian_lite.bin', 'nora.bin', 'nora2.bin', 'pace.bin'].every(n => counts[n] >= 1 && counts[n] <= 2),
    'the weights files were downloaded, and not again for a later start: ' + JSON.stringify(counts));
  const stored = await A.evaluate(async () => (await (await caches.open('wfweb-dv-weights')).keys()).map(r => r.url.split('/').pop().split('?')[0]).sort());
  check(JSON.stringify(stored) === JSON.stringify(['mondrian.bin', 'mondrian_lite.bin', 'nora.bin', 'nora2.bin', 'pace.bin', 'rade2rx.bin']), 'and are kept in Cache Storage: ' + JSON.stringify(stored));

  // ?m=<id> starts a mode by its id.
  const C = await ctx.newPage();
  C.on('pageerror', (e) => { console.log('pageerror (rig 3): ' + e.message); fails++; });
  await C.goto(rigUrl(3) + '&f=14236&m=NORAV1');
  await C.click('#startBtn');
  const byUrl = await C.waitForFunction(() => window.freedvEnabled === true && window.freedvModeName === 'NORAV1' && !document.getElementById('freedvStarting'), null, { timeout: 60000 }).then(() => true, () => false);
  check(byUrl, '?m=NORAV1 starts NORA V1: ' + JSON.stringify(await C.evaluate(() => ({ on: window.freedvEnabled, mode: window.freedvModeName, rig: window.currentMode, f: window.currentFreq }))));
  await C.close();
} catch (e) {
  console.log('FAIL exception: ' + (e && e.stack || e)); fails++;
} finally {
  await browser.close();
  server.close();
  fs.rmSync(dist, { recursive: true, force: true });
}
console.log(fails ? `\n${fails} check(s) FAILED` : '\nall passed');
process.exit(fails ? 1 : 0);
