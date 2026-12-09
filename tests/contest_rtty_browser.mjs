// The contest keyer in RTTY, on two Standalone virtual rigs sharing the
// browser air bus (?virtual=1&id=1 and id=2), never a real radio.
//
// A sets up a CQ WW RTTY session in the LOG window with the RTTY bar open
// (AFSK): the entry line moves into the RTTY bar in place of its own rows,
// and its keys send through the bar's open channel.  B, an ordinary RTTY
// bar, decodes what A sends: the CQ, then (B having called) his call and the
// exchange as ONE over (Enter = F5 + F2: one key-down), the TU.  A decoded
// call pressed in A's text fills CALL.  The QSO lands in the contest log as
// RTTY with the exchange received.  Esc cuts an over; the Ctrl+K box sends
// what is typed on a channel held until Enter.  Closing the RTTY bar takes
// the rows out of it.
//
// Needs playwright-core and a Chromium (found like contest_browser.mjs).
// Run through tests/test_contest_keyer.py.  WFWEB_SHOT_DIR=<dir> saves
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

const dist = fs.mkdtempSync(path.join(os.tmpdir(), 'wfweb-contest-rtty-'));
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
const rigUrl = (id) => `http://127.0.0.1:${server.address().port}/?virtual=1&id=${id}`;

const browser = await chromium.launch({ executablePath: found.chrome, args: ['--autoplay-policy=no-user-gesture-required',
  // two rigs in two tabs: the one behind must not have its timers throttled, or its
  // RX audio arrives in bursts and the decoder's timeline has holes
  '--disable-background-timer-throttling', '--disable-renderer-backgrounding', '--disable-backgrounding-occluded-windows'] });
const FREQ = 14085000;
try {
  const ctx = await browser.newContext({ viewport: { width: 1400, height: 900 }, ignoreHTTPSErrors: true });
  async function rig(id, call) {
    const page = await ctx.newPage();
    page.on('pageerror', (e) => { console.log(`pageerror (rig ${id}): ` + e.message); fails++; });
    page.on('dialog', (d) => { console.log(`a modal dialog (rig ${id}): ` + d.message()); fails++; d.dismiss(); });
    await page.goto(rigUrl(id));
    if (id === 1) await page.evaluate(() => { localStorage.clear(); sessionStorage.clear(); indexedDB.deleteDatabase('wfweb-contest'); });
    await page.goto(rigUrl(id));
    await page.click('#startBtn');
    await page.waitForFunction(() => window.currentFreq > 0 && window.audioEnabled === true && typeof window.toggleContestBar === 'function', null, { timeout: 30000 });
    await page.evaluate(({ call, f }) => {
      window.__cmds = [];
      const orig = window.send;
      window.send = function (obj) { window.__cmds.push(JSON.parse(JSON.stringify(obj))); return orig.apply(this, arguments); };
      window.App.callsign.set(call);
      send({ cmd: 'setFrequency', value: f });
      setMode('RTTY');
    }, { call, f: FREQ });
    // The RTTY bar opens with the mode and engages AFSK (the rig goes to LSB).
    await page.waitForFunction(() => window.RttyPanel && window.RttyPanel.visible() && window.RttyPanel.afsk() && window.currentMode === 'LSB', null, { timeout: 15000 });
    await page.waitForFunction(() => window.RttyPanel.state.decoding, null, { timeout: 60000 });
    return page;
  }
  const A = await rig(1, 'K1FM'), B = await rig(2, 'W1AW');
  // Hiss only while the other rig is quiet: noise mixed into a real over would be a test of its own.
  // (and for a second after it ends: the last of its audio is still on its way)
  const lastBusy = { A: 0, B: 0 };
  const txOn = {};
  for (const [name, pg] of [['A', A], ['B', B]]) txOn[name] = async () => {
    if (await pg.evaluate(() => window.RttyPanel.state.txBusy)) lastBusy[name] = Date.now();
    return Date.now() - lastBusy[name] < 1000;
  };
  for (const [page, other] of [[A, 'B'], [B, 'A']]) await page.exposeFunction('__airBusy', () => txOn[other]());
  // What a rig has decoded: its RX lines, the pending tail run on to the last one.
  const heard = (page) => page.evaluate(() => { const S = window.RttyPanel.state; return S.lines.filter(l => l.dir === 'rx').map(l => l.text).join(' ') + (S.pending || ''); });
  const keyDowns = (page) => page.evaluate(() => window.__cmds.filter(c => c.cmd === 'setPTT' && c.value === true).length);
  const idle = (page) => page.waitForFunction(() => !window.RttyPanel.state.txBusy && !window.contestKeyerState().sending, null, { timeout: 60000 });
  // A receiver hears noise when the air is quiet; the virtual rig sends
  // nothing, and the decoder, which works a second of audio at a time and
  // settles a character only with audio after it, would sit on the end of
  // the over.  So the listening rig is fed quiet noise while we wait.
  const hiss = (page) => page.evaluate(() => {
    const rate = window.audioSampleRate || 48000, n = Math.round(rate / 10), x = new Int16Array(n);
    for (let i = 0; i < n; i++) x[i] = Math.round((Math.random() - 0.5) * 60);
    window.RttyPanel.feedRx(x);
  });
  const waitHeard = async (page, re, ms) => {
    const t0 = Date.now();
    while (Date.now() - t0 < (ms || 60000)) {
      if (re.test((await heard(page)).replace(/\s+/g, ' '))) return true;
      if (!(await page.evaluate(() => window.__airBusy && window.__airBusy()))) for (let i = 0; i < 2; i++) await hiss(page);
      await page.waitForTimeout(200);
    }
    return false;
  };

  // ---- A sets up CQ WW RTTY in the LOG window ------------------------------------------
  check(!(await A.evaluate(() => document.getElementById('rttyBar').classList.contains('contest-state'))), 'RTTY without a contest: the bar is in its own layout');
  await A.evaluate(() => window.toggleContestBar());       // no contest: opens the LOG window
  await A.waitForFunction(() => document.getElementById('contestLogSel'), null, { timeout: 5000 });
  await A.selectOption('#contestLogSel', '+');
  await A.waitForFunction(() => document.getElementById('contestSessionForm').classList.contains('visible'));
  await A.fill('#contestSfFind', 'cq ww rtty');
  check((await A.evaluate(() => document.getElementById('contestSfContest').value)) === 'CQ-WW-RTTY', 'the catalogue has CQ WW RTTY');
  await A.fill('#contestSfSent input[data-sent="cqzone"]', '5');
  await A.fill('#contestSfSent input[data-sent="stdx"]', 'ct');
  await A.fill('#contestSfName', 'CQ WW RTTY 2026');
  await A.click('#contestSfSave');
  await A.waitForFunction(() => !document.getElementById('contestSessionForm').classList.contains('visible'), null, { timeout: 5000 });
  await A.evaluate(() => { const m = document.getElementById('digiLogModal'); if (m && m.classList.contains('visible')) document.getElementById('digiLogCloseBtn') ? document.getElementById('digiLogCloseBtn').click() : m.classList.remove('visible'); });
  await A.waitForFunction(() => document.getElementById('rttyBar').classList.contains('contest-state') && document.getElementById('contestBar').parentNode.id === 'rttyBar', null, { timeout: 5000 });
  const layout = await A.evaluate(() => {
    const vis = (sel) => { const el = document.querySelector(sel); if (!el) return false; const r = el.getBoundingClientRect(); return getComputedStyle(el).display !== 'none' && r.width > 0 && r.height > 0; };
    return { keys: vis('#contestKeys'), call: vis('#contestCall'), text: vis('#rttyText'), strip: vis('#rttyScopeCanvas'), afsk: vis('#rttyAfskBtn'),
             ownRow: vis('.rtty-callsign-row'), macros: vis('#rttyMacroGrid'), compose: vis('.rtty-compose-row'), st: window.contestKeyerState() };
  });
  check(layout.keys && layout.call && layout.text && layout.strip && layout.afsk, 'the contest rows are in the RTTY bar, with its text, strip and AFSK');
  check(!layout.ownRow && !layout.macros && !layout.compose, 'and the bar\'s own CALL row, macro keys and compose row make way');
  check(layout.st.keyer === 'rtty' && layout.st.fields.snt === '599' && /CQ WW RTTY/.test(layout.st.contestName), 'the keyer is RTTY, reports 599: ' + layout.st.keyer + ' ' + layout.st.fields.snt);
  await shot(A, 'contest-rtty-docked');

  // ---- the CQ, heard by B ----------------------------------------------------------------
  let downs = await keyDowns(A);
  await A.focus('#contestCall');
  await A.keyboard.press('Enter');                           // ESM: F1
  check(await waitHeard(B, /CQ TEST K1FM K1FM CQ/), 'B decodes A\'s CQ: ' + JSON.stringify((await heard(B)).trim().slice(-80)));
  await idle(A);
  check((await keyDowns(A)) === downs + 1, 'the CQ is one over');

  // ---- B calls; A presses the decoded call ------------------------------------------------
  await B.evaluate(() => { document.getElementById('rttyInput').value = 'W1AW W1AW'; document.getElementById('rttySendBtn').click(); });
  check(await waitHeard(A, /W1AW W1AW /), 'A decodes B calling: ' + JSON.stringify((await heard(A)).trim().slice(-60)));
  await idle(B);
  await A.waitForSelector('#rttyText .rtty-call[data-call="W1AW"]', { timeout: 5000 });
  check(!(await A.$('#rttyText .rtty-call[data-call="K1FM"]')), 'A\'s own call is no link in its text');
  await A.dispatchEvent('#rttyText .rtty-call[data-call="W1AW"]', 'pointerdown');
  check((await A.inputValue('#contestCall')) === 'W1AW' && (await A.evaluate(() => window.contestKeyerState().fields.call)) === 'W1AW', 'a decoded call pressed fills CALL');

  // ---- Enter: his call and the exchange, one over --------------------------------------------
  downs = await keyDowns(A);
  await A.focus('#contestCall');
  await A.keyboard.press('Enter');                           // ESM: F5 + F2
  check(await waitHeard(B, /W1AW 599 05 CT 05 CT/), 'B decodes his call, 599 and the exchange twice: ' + JSON.stringify((await heard(B)).trim().slice(-60)));
  await idle(A);
  check((await keyDowns(A)) === downs + 1, 'F5 + F2 went out as one over, not two');
  const txLine = await A.evaluate(() => window.RttyPanel.state.lines.filter(l => l.dir === 'tx').map(l => l.text).pop());
  check(/^\s*W1AW 599 05 CT 05 CT\s*$/.test(txLine), 'A\'s TX line shows the over: ' + JSON.stringify(txLine));

  // ---- the exchange received; Enter = TU + log ------------------------------------------------
  // typed, as an operator does: Space jumps from CALL to EXCH, and in EXCH it is a space
  await A.focus('#contestCall');
  await A.keyboard.press('Space');
  check((await A.evaluate(() => document.activeElement.id)) === 'contestExch', 'Space in CALL goes to EXCH');
  await A.keyboard.type('5 ma', { delay: 40 });
  check((await A.inputValue('#contestExch')) === '5 ma' || (await A.inputValue('#contestExch')).toUpperCase() === '5 MA', 'Space in EXCH types a space: ' + JSON.stringify(await A.inputValue('#contestExch')));
  await A.waitForFunction(() => window.contestKeyerState().willLog, null, { timeout: 3000 });
  await A.focus('#contestExch');
  await A.keyboard.press('Enter');
  check(await waitHeard(B, /TU K1FM TEST/), 'B decodes the TU');
  await idle(A);
  await A.evaluate(() => window.openLogModal());
  await A.waitForFunction(() => [...document.querySelectorAll('#contestLogView .contest-log-row')].some(r => /W1AW/.test(r.textContent)), null, { timeout: 5000 });
  const row = await A.evaluate(() => [...document.querySelectorAll('#contestLogView .contest-log-row')].find(r => /W1AW/.test(r.textContent)).textContent.replace(/\s+/g, ' '));
  check(/W1AW/.test(row) && /RTTY/.test(row) && /05 MA/.test(row) && /599 05 CT/.test(row), 'the QSO is in the contest log as RTTY, exchange both ways: ' + row);
  await A.evaluate(() => { const b = document.getElementById('digiLogCloseBtn'); if (b) b.click(); else document.getElementById('digiLogModal').classList.remove('visible'); });

  // ---- Esc cuts an over -------------------------------------------------------------------------
  await A.focus('#contestCall');
  await A.keyboard.press('F1');
  await A.waitForFunction(() => window.RttyPanel.state.txBusy, null, { timeout: 5000 });
  await A.waitForTimeout(800);
  await A.keyboard.press('Escape');
  await A.waitForFunction(() => !window.RttyPanel.state.txBusy, null, { timeout: 3000 });
  check(await A.evaluate(() => { const c = window.__cmds.filter(c => c.cmd === 'setPTT'); return c.length && c[c.length - 1].value === false; }), 'Esc cuts the over and unkeys');
  await A.waitForTimeout(1500);

  // ---- the Ctrl+K box: typed characters, the channel held until Enter ---------------------------
  downs = await keyDowns(A);
  await A.focus('#contestCall');
  await A.keyboard.press('Control+k');
  await A.waitForFunction(() => window.contestKeyerState().kbOpen && document.activeElement.id === 'contestKbInput', null, { timeout: 3000 });
  await A.keyboard.type('pse qrx', { delay: 60 });
  await A.waitForTimeout(1500);
  check(await A.evaluate(() => window.RttyPanel.state.txBusy && !window.RttyPanel.state.tx.ending), 'the channel stays open while typing');
  await A.keyboard.type(' 1 min', { delay: 60 });
  await A.keyboard.press('Enter');
  check(await waitHeard(B, /PSE QRX 1 MIN/), 'B decodes what was typed: ' + JSON.stringify((await heard(B)).trim().slice(-40)));
  await idle(A);
  check((await keyDowns(A)) === downs + 1, 'typed text is one over');

  // ---- the RTTY bar closing takes the rows with it ------------------------------------------------
  await A.click('#rttyCloseBtn');
  await A.waitForFunction(() => !window.RttyPanel.visible(), null, { timeout: 5000 });
  await A.waitForTimeout(800);
  check(await A.evaluate(() => !document.getElementById('rttyBar').classList.contains('contest-state') && document.getElementById('contestBar').parentNode.id !== 'rttyBar'),
        'closed, the RTTY bar is in its own layout again');
  await shot(B, 'contest-rtty-B');
} catch (e) {
  console.log('FAIL exception: ' + (e && e.stack || e)); fails++;
} finally {
  await browser.close();
  server.close();
  fs.rmSync(dist, { recursive: true, force: true });
}
console.log(fails ? `\n${fails} check(s) FAILED` : '\nall passed');
process.exit(fails ? 1 : 0);
