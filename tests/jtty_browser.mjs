// The JTTY bar on two Standalone virtual rigs sharing the browser air bus
// (?virtual=1&id=1 and id=2), never a real radio.
//
// Both rigs start on LSB and open JTTY from the MODE grid's function: the
// rig goes to USB and the mode tile says so. A sends its CQ key; B's row
// grows to the same text, the call stands over the signal on the strip, and
// pressed it fills QSO. B answers with the exchange key, two frames on the
// air. A types an over with a pause in it (filler frames) and ends it; B
// reads the text with the filler taken out. STOP cuts an over at once. LOG
// QSO writes the contact as JTTY and moves the serial on. The close button
// puts the rig back on LSB; a mode chosen by hand closes the bar and stays.
//
// With WFWEB_JTTY_URLS=<url A>,<url B> the same runs on the C++ bench (two
// wfweb servers on two virtual rigs) instead of the Standalone pages.
//
// Needs playwright-core and a Chromium (found like contest_browser.mjs).
// Run through tests/test_jtty.py. WFWEB_SHOT_DIR=<dir> saves screenshots.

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
const SHOTS = process.env.WFWEB_SHOT_DIR || '';
async function shot(page, name) { if (SHOTS) { fs.mkdirSync(SHOTS, { recursive: true }); await page.screenshot({ path: path.join(SHOTS, name + '.png') }); } }

const BENCH = (process.env.WFWEB_JTTY_URLS || '').split(',').map(s => s.trim()).filter(Boolean);
let dist = null, server = null, rigUrl;
if (BENCH.length === 2) {
  rigUrl = (id) => BENCH[id - 1];
} else {
  dist = fs.mkdtempSync(path.join(os.tmpdir(), 'wfweb-jtty-'));
  execFileSync('bash', [path.join(ROOT, 'tools', 'build-static.sh'), dist], { stdio: 'ignore' });
  const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.mjs': 'text/javascript', '.css': 'text/css', '.wasm': 'application/wasm', '.svg': 'image/svg+xml', '.png': 'image/png', '.json': 'application/json', '.onnx': 'application/octet-stream' };
  server = http.createServer((req, res) => {
    let p = decodeURIComponent(new URL(req.url, 'http://x').pathname);
    if (p.endsWith('/')) p += 'index.html';
    const f = path.join(dist, path.normalize(p));
    if (!f.startsWith(dist) || !fs.existsSync(f) || fs.statSync(f).isDirectory()) { res.writeHead(404); res.end(); return; }
    res.writeHead(200, { 'Content-Type': TYPES[path.extname(f)] || 'application/octet-stream', 'Cache-Control': 'no-store' });
    fs.createReadStream(f).pipe(res);
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  rigUrl = (id) => `http://127.0.0.1:${server.address().port}/?virtual=1&id=${id}`;
}

const browser = await chromium.launch({ executablePath: found.chrome, args: ['--autoplay-policy=no-user-gesture-required',
  // two rigs in two tabs: the one behind must not have its timers throttled
  '--disable-background-timer-throttling', '--disable-renderer-backgrounding', '--disable-backgrounding-occluded-windows'] });
const FREQ = 14090000;
try {
  const ctx = await browser.newContext({ viewport: { width: 1400, height: 900 }, ignoreHTTPSErrors: true });
  async function rig(id, call) {
    const page = await ctx.newPage();
    page.on('pageerror', (e) => { console.log(`pageerror (rig ${id}): ` + e.message); fails++; });
    page.on('console', (m) => { if (m.type() === 'error' && /JTTY/.test(m.text())) { console.log(`console error (rig ${id}): ` + m.text()); fails++; } });
    page.on('dialog', (d) => { console.log(`a modal dialog (rig ${id}): ` + d.message()); fails++; d.dismiss(); });
    await page.goto(rigUrl(id));
    await page.evaluate(() => { for (const k of Object.keys(localStorage)) if (/^wfJtty/.test(k)) localStorage.removeItem(k); });
    await page.goto(rigUrl(id));
    await page.click('#startBtn');
    await page.waitForFunction(() => window.currentFreq > 0 && window.audioEnabled === true && typeof window.toggleJttyBar === 'function', null, { timeout: 30000 });
    await page.evaluate(({ call, f }) => {
      window.__cmds = [];
      const orig = window.send;
      window.send = function (obj) { window.__cmds.push(JSON.parse(JSON.stringify(obj))); return orig.apply(this, arguments); };
      window.App.callsign.set(call);
      send({ cmd: 'setFrequency', value: f });
      setMode('LSB');
    }, { call, f: FREQ });
    await page.waitForFunction((f) => window.currentMode === 'LSB' && window.currentFreq === f, FREQ, { timeout: 15000 });
    return page;
  }
  const A = await rig(1, 'K1FM'), B = await rig(2, 'W1AW');
  const J = (page, fn, arg) => page.evaluate(fn, arg);

  // ---- opening: USB, the tile, the decoder -------------------------------------------------
  for (const [name, page] of [['A', A], ['B', B]]) {
    await page.evaluate(() => window.toggleJttyBar());
    await page.waitForFunction(() => window.JttyPanel.visible() && window.currentMode === 'USB' && window.JttyPanel.state.ready && window.JttyPanel.state.codec, null, { timeout: 30000 });
    check((await J(page, () => document.getElementById('modeBtn').textContent)) === 'JTTY - USB', name + ': the mode tile reads JTTY - USB');
    check(await J(page, () => localStorage.getItem('wfJttyOpen') === '1'), name + ': the bar is remembered as open');
  }
  check((await J(A, () => document.getElementById('jttyBandSel').value)) === '20m', 'on 14.090 the band select shows 20m');
  const layout = await J(A, () => {
    const r = (id) => document.getElementById(id).getBoundingClientRect();
    const bar = r('jttyBar'), area = r('scopeArea'), wf = r('waterfallCanvas');
    return { docked: Math.abs(bar.bottom - area.bottom) < 2, scopeAbove: wf.bottom <= bar.top + 2 && wf.height > 60,
             keys: document.querySelectorAll('#jttyMacroGrid .jtty-macro-btn').length, f1: document.getElementById('jttyMacro1').textContent };
  });
  check(layout.docked && layout.scopeAbove, 'the bar is docked at the bottom with the waterfall above it');
  check(layout.keys === 10 && layout.f1 === 'CQ', 'ten macro keys, F1 = CQ');
  await shot(A, 'jtty-A-open');

  // The virtual rig sends no audio on a quiet air, and the decoder works on
  // the audio it is given: the listening rig gets quiet noise meanwhile, as
  // a receiver would.
  const lastBusy = { A: 0, B: 0 };
  const busy = async (name, page) => {
    if (await J(page, () => window.JttyPanel.state.txBusy)) lastBusy[name] = Date.now();
    return Date.now() - lastBusy[name] < 1000;
  };
  const hiss = (page) => J(page, () => {
    const rate = window.audioSampleRate || 48000, n = Math.round(rate / 5), x = new Int16Array(n);
    for (let i = 0; i < n; i++) x[i] = Math.round((Math.random() - 0.5) * 60);
    window.JttyPanel.feedRx(x);
  });
  const rows = (page) => J(page, () => window.JttyPanel.state.lines.filter(l => l.kind === 'rx' && l.text).map(l => ({ text: l.text, done: l.done, freq: l.freq })));
  // Waits until the listener's rows, run together, match; the sender is `from`.
  const waitHeard = async (page, from, fromName, re, ms, wantDone) => {
    const t0 = Date.now();
    let last = '';
    while (Date.now() - t0 < (ms || 60000)) {
      const r = await rows(page);
      last = r.map(x => x.text).join(' | ');
      if (re.test(r.map(x => x.text).join(' ').replace(/\s+/g, ' ')) && (!wantDone || r.every(x => x.done))) return true;
      if (!(await busy(fromName, from))) await hiss(page);
      await page.waitForTimeout(200);
    }
    console.log('  heard so far: ' + JSON.stringify(last));
    return false;
  };
  const idle = (page) => page.waitForFunction(() => !window.JttyPanel.state.txBusy, null, { timeout: 90000 });
  const cmds = (page) => J(page, () => window.__cmds.slice());
  const clear = (page) => J(page, () => document.getElementById('jttyClearBtn').click());

  // ---- A calls CQ with its key; B reads it ---------------------------------------------------
  await A.click('#jttyMacro1');
  await A.waitForFunction(() => window.JttyPanel.state.txBusy, null, { timeout: 5000 });
  check(await waitHeard(B, A, 'A', /^CQ K1FM CQ$/, 60000, true), 'B reads "CQ K1FM CQ" and the row closes');
  await idle(A);
  let c = await cmds(A);
  const mic = c.findIndex(x => x.cmd === 'enableMic' && x.value === true), key = c.findIndex(x => x.cmd === 'setPTT' && x.value === true);
  check(mic >= 0 && key > mic && c[key].digital === true, 'A keyed with setPTT {digital: true} after enableMic');
  check(c.some(x => x.cmd === 'setPTT' && x.value === false), 'A unkeyed at the end of the over');
  check((await J(A, () => window.JttyPanel.state.lines.filter(l => l.kind === 'tx').map(l => l.text).join('|'))) === 'CQ K1FM CQ', 'A shows the over as its own row');
  const rowB = (await rows(B))[0];
  check(rowB && Math.abs(rowB.freq - 1500) < 4, 'B puts the signal at 1500 Hz (' + (rowB && rowB.freq.toFixed(1)) + ')');
  check((await J(B, () => Array.from(document.querySelectorAll('#jttySigs span')).map(s => s.textContent).join(','))) === 'K1FM', 'the call stands over the signal on B\'s strip');
  // The call pressed is the station to work.
  await B.dispatchEvent('#jttyText .jtty-callsign[data-call="K1FM"]', 'pointerdown');
  check((await J(B, () => document.getElementById('jttyQsoInput').value)) === 'K1FM', 'a decoded call pressed fills QSO');
  check((await J(B, () => document.getElementById('jttyMacro2').title)).includes('K1FM 599 001'), 'the exchange key now reads K1FM 599 001');
  await shot(B, 'jtty-B-cq');

  // ---- B answers with the exchange: two frames ---------------------------------------------------
  await clear(A);
  await B.click('#jttyMacro2');
  check(await waitHeard(A, B, 'B', /^K1FM 599 001$/, 60000, true), 'A reads "K1FM 599 001"');
  await idle(B);
  check((await J(B, () => window.JttyPanel.state.lastOver.frames)) === 2, 'the exchange went out as two frames (the call, then 599 001 as one)');

  // ---- A types an over with a pause in it ----------------------------------------------------------
  await clear(B);
  await A.click('#jttyTxBtn');
  await A.waitForFunction(() => window.JttyPanel.state.tx, null, { timeout: 5000 });
  check((await J(A, () => document.getElementById('jttyTxBtn').textContent)) === 'END', 'TX opens the channel and reads END');
  await A.type('#jttyInput', 'HELLO BOB ', { delay: 60 });
  check((await J(A, () => document.getElementById('jttyInput').value)) === '', 'typed characters go to the air, not into the box');
  // nothing typed for a while: filler frames
  const t0 = Date.now();
  while (Date.now() - t0 < 6500) { await hiss(A); await A.waitForTimeout(200); }
  await A.type('#jttyInput', 'UR 599 IN NY', { delay: 60 });
  check(await J(A, () => document.querySelectorAll('#jttyText .jtty-live .jtty-ch').length > 10), 'the over on the air is drawn a character at a time');
  await shot(A, 'jtty-A-typing');
  await A.click('#jttyTxBtn');
  check(await waitHeard(B, A, 'A', /^HELLO BOB UR 599 IN NY$/, 90000, true), 'B reads the typed over with the filler taken out');
  await idle(A);
  const over = await J(A, () => window.JttyPanel.state.lastOver);
  check(over.filler >= 1 && !over.aborted, 'the pause went out as filler (' + over.filler + ' of ' + over.frames + ' frames)');
  check((await J(A, () => window.JttyPanel.state.lines.filter(l => l.kind === 'tx').pop().text)) === 'HELLO BOB UR 599 IN NY', 'A\'s row has what was typed');
  await shot(B, 'jtty-B-typed');

  // ---- STOP cuts at once -----------------------------------------------------------------------------
  await A.fill('#jttyInput', 'THE QUICK BROWN FOX JUMPS OVER THE LAZY DOG AND THEN SOME MORE OF THE SAME');
  await A.click('#jttySendBtn');
  await A.waitForFunction(() => window.JttyPanel.state.txBusy && window.JttyPanel.state.tx && window.JttyPanel.state.tx.marked >= 1, null, { timeout: 20000 });
  await A.click('#jttyStopBtn');
  await A.waitForFunction(() => !window.JttyPanel.state.txBusy, null, { timeout: 2000 });
  check((await J(A, () => window.JttyPanel.state.lastOver.aborted)) === true, 'STOP cuts the over');
  c = await cmds(A);
  check(c[c.length - 1].cmd === 'setPTT' && c[c.length - 1].value === false || c.slice(-2).some(x => x.cmd === 'setPTT' && x.value === false), 'and the key drops');
  check((await J(A, () => window.JttyPanel.state.lines.filter(l => l.kind === 'tx').pop().text.length)) < 60, 'what had not gone out is gone from the row');

  // ---- LOG QSO -------------------------------------------------------------------------------------------
  const logged = await J(B, () => {
    const before = window.qsoLog.length;
    document.getElementById('jttyLogBtn').click();
    const e = window.qsoLog[0] || {};
    return { added: window.qsoLog.length - before, call: e.call, mode: e.mode, stx: e.stx, nr: document.getElementById('jttyNr').value, defaultMode: window.defaultLogMode() };
  });
  check(logged.call === 'K1FM' && logged.mode === 'JTTY' && logged.stx === 1, 'LOG QSO writes K1FM as JTTY with the serial sent (' + JSON.stringify(logged) + ')');
  check(logged.nr === '002', 'and moves the serial on');
  check(logged.defaultMode === 'JTTY', 'a hand-added log row defaults to JTTY while the bar is open');
  await J(B, () => { const m = document.getElementById('digiLogModal'); if (m) m.classList.remove('visible'); });

  // ---- closing puts the rig back; a mode by hand does not ---------------------------------------
  await A.click('#jttyCloseBtn');
  await A.waitForFunction(() => !window.JttyPanel.open() && window.currentMode === 'LSB', null, { timeout: 10000 }).catch(() => {});
  check(await J(A, () => !window.JttyPanel.open() && window.currentMode === 'LSB' && document.getElementById('modeBtn').textContent === 'LSB'), 'the close button puts the rig back on LSB');
  check(await J(A, () => localStorage.getItem('wfJttyOpen') === '0'), 'and the bar is remembered as closed');
  await J(B, () => setMode('AM'));
  await B.waitForFunction(() => !window.JttyPanel.open(), null, { timeout: 10000 }).catch(() => {});
  await B.waitForTimeout(1500);
  check(await J(B, () => !window.JttyPanel.open() && window.currentMode === 'AM'), 'a mode chosen by hand closes the bar and stays');

  // ---- the bar closed in mid-over: the unkey goes out before the rig is put back ------------
  await J(A, () => { window.toggleJttyBar(); });
  await A.waitForFunction(() => window.JttyPanel.visible() && window.currentMode === 'USB' && window.JttyPanel.state.ready, null, { timeout: 15000 });
  await J(A, () => { window.__cmds.length = 0; window.JttyPanel.send('CQ CQ CQ DE K1FM K1FM K1FM'); });
  await A.waitForFunction(() => window.__cmds.some(c => c.cmd === 'setPTT' && c.value === true), null, { timeout: 15000 });
  await A.click('#jttyCloseBtn');
  {
    const order = (await cmds(A)).map(c => c.cmd + (c.cmd === 'setPTT' ? ':' + c.value : ''));
    const keyAt = order.indexOf('setPTT:true'), un = order.indexOf('setPTT:false');
    const back = order.findIndex((c, i) => i > keyAt && (c === 'setMode' || c === 'setFrequency'));
    check(un > keyAt && back > un, 'closed in mid-over: the unkey goes out before the mode is put back (' + order.slice(keyAt).join(' ') + ')');
    check(await J(A, () => !window.JttyPanel.state.txBusy && window.JttyPanel.state.lastOver.aborted === true), 'and the over is over at once');
  }
  await A.waitForFunction(() => window.currentMode === 'LSB', null, { timeout: 10000 }).catch(() => {});
  // reopened, a new decoder numbers its messages from 1 again: the old rows stay as they are
  await J(B, () => { window.toggleJttyBar(); });
  await B.waitForFunction(() => window.JttyPanel.visible() && window.JttyPanel.state.ready, null, { timeout: 15000 });
  {
    const had = (await rows(B)).map(r => r.text);
    await J(A, () => { window.toggleJttyBar(); });
    await A.waitForFunction(() => window.JttyPanel.visible() && window.currentMode === 'USB' && window.JttyPanel.state.ready, null, { timeout: 15000 });
    await J(B, () => setMode('USB'));
    await B.waitForFunction(() => window.currentMode === 'USB', null, { timeout: 10000 });
    await J(A, () => window.JttyPanel.send('QRZ? DE K1FM'));
    const ok = await waitHeard(B, A, 'A', /QRZ\? DE K1FM/, 60000);
    const now = (await rows(B)).map(r => r.text);
    check(ok && had.length > 0 && had.every((t, i) => now[i] === t) && now.length > had.length, 'after a close and reopen a new message is a new row, the old ones untouched');
    await idle(A);
    await J(A, () => window.JttyPanel.hide());
    await A.waitForFunction(() => window.currentMode === 'LSB', null, { timeout: 10000 }).catch(() => {});
    await J(B, () => window.JttyPanel.hide({ restore: false }));
  }

  // ---- another panel opening over the bar inherits the VFO to put back --------------------
  await J(A, () => { window.toggleJttyBar(); });
  await A.waitForFunction(() => window.JttyPanel.visible() && window.currentMode === 'USB', null, { timeout: 10000 });
  await J(A, () => window.toggleSstvBar());
  await A.waitForFunction(() => !window.JttyPanel.open() && window.SstvPanel.visible(), null, { timeout: 10000 });
  await J(A, () => window.toggleSstvBar());
  await A.waitForFunction(() => window.currentMode === 'LSB', null, { timeout: 10000 }).catch(() => {});
  check(await J(A, () => window.currentMode === 'LSB'), 'SSTV opened over JTTY and closed: the rig is back on the LSB it started from');

  if (!BENCH.length) {
    // ---- ?m=JTTY opens the bar --------------------------------------------------------------------
    await A.goto(rigUrl(1) + '&m=JTTY');
    await A.click('#startBtn');
    await A.waitForFunction(() => window.JttyPanel && window.JttyPanel.visible() && window.currentMode === 'USB', null, { timeout: 30000 }).catch(() => {});
    check(await J(A, () => !!(window.JttyPanel && window.JttyPanel.visible()) && window.currentMode === 'USB'), '?m=JTTY opens the bar on USB');
    await J(A, () => window.JttyPanel.hide());

    // ---- a phone ------------------------------------------------------------------------------------------
    const phone = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
    const P = await phone.newPage();
    P.on('pageerror', (e) => { console.log('pageerror (phone): ' + e.message); fails++; });
    await P.goto(rigUrl(1));
    await P.click('#startBtn');
    await P.waitForFunction(() => window.currentFreq > 0 && typeof window.toggleJttyBar === 'function', null, { timeout: 30000 });
    await J(P, () => window.toggleJttyBar());
    await P.waitForFunction(() => window.JttyPanel.visible() && window.JttyPanel.state.ready, null, { timeout: 30000 });
    await P.waitForTimeout(500);
    const fit = await J(P, () => {
      const r = (el) => el.getBoundingClientRect();
      const bar = r(document.getElementById('jttyBar')), area = r(document.getElementById('scopeArea'));
      const inside = Array.from(document.querySelectorAll('#jttyBar button, #jttyBar input, #jttyBar select, #jttyBar textarea'))
        .filter(el => getComputedStyle(el).display !== 'none').every(el => { const b = r(el); return b.left >= -1 && b.right <= innerWidth + 1; });
      return { wide: document.documentElement.scrollWidth, w: innerWidth, share: bar.height / area.height, inside };
    });
    check(fit.wide <= fit.w && fit.inside, 'on a phone every control of the bar is inside the screen');
    check((await J(P, () => document.getElementById('modeBtn').textContent)) === 'JTTY' && (await J(P, () => document.getElementById('topBar').scrollWidth)) <= 390, 'the mode tile reads JTTY there and the top bar fits');
    check(fit.share <= 0.66, 'and the bar leaves the scope its share (' + fit.share.toFixed(2) + ' of the area)');
    await shot(P, 'jtty-phone');
    await phone.close();
  }
} catch (e) {
  console.log('FAIL exception: ' + (e && e.stack || e)); fails++;
} finally {
  await browser.close();
  if (server) server.close();
  if (dist) fs.rmSync(dist, { recursive: true, force: true });
}
console.log(fails ? `\n${fails} check(s) FAILED` : '\nall passed');
process.exit(fails ? 1 : 0);
