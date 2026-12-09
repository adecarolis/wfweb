// Contest sessions in a real browser, Standalone build on the virtual rig,
// never a real radio.
//
// The way in is the LOG window: nothing of the contest shows before one is
// set up there (no FUNC tile, no tag, no CW bar button).  A new ARRL 160
// session under a contest callsign that is not MY CALL: the Entry window keys
// that callsign, three contacts go into the contest's own log and none into
// the station log, a second contact with the same station on the band is a
// dupe, the Cabrillo file is read back line by line, COPY TO STATION LOG
// copies once, a row is edited and one deleted (two presses), and back on
// "Station log" everything of the contest is gone again.  A reload finds the
// session.  Last, the LOG window with a contest open on a 390 px phone.
//
// With WFWEB_CONTEST_URL=https://host:port/ the same runs on the Server
// build's page (tests/test_contest_sessions_server.py gives it the IC-7300
// mock): the sessions and their logs are then the server's files.
//
// Needs playwright-core and a Chromium (found like tuner_browser.mjs);
// `--probe` only reports whether they were found.  Run through
// tests/test_contest_keyer.py.  WFWEB_SHOT_DIR=<dir> saves screenshots.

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

// ---- the page: the Server build's, or the Standalone bundle built and served here ----
const SERVER_URL = process.env.WFWEB_CONTEST_URL || '';
let dist = null, server = null, BASE = SERVER_URL;
if (!SERVER_URL) {
  dist = fs.mkdtempSync(path.join(os.tmpdir(), 'wfweb-contest-'));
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
  BASE = `http://127.0.0.1:${server.address().port}/?virtual=1&id=1`;
}

const browser = await chromium.launch({ executablePath: found.chrome, args: ['--autoplay-policy=no-user-gesture-required'] });
const ctx = await browser.newContext({ viewport: { width: 1400, height: 900 }, acceptDownloads: true, ignoreHTTPSErrors: true });
const page = await ctx.newPage();
const errs = [];
page.on('pageerror', e => errs.push(String(e)));
page.on('dialog', d => { errs.push('a modal dialog: ' + d.message()); d.dismiss(); });

async function start(p) {
  await p.goto(BASE);
  await p.click('#startBtn');
  await p.waitForFunction(() => typeof window.toggleContestBar === 'function' && window.currentMode && document.getElementById('contestLogSel'), null, { timeout: 30000 });
}
const visible = (p, sel) => p.evaluate((s) => { const el = document.querySelector(s); if (!el) return false; const r = el.getBoundingClientRect(); return !el.hidden && getComputedStyle(el).display !== 'none' && r.width > 0 && r.height > 0; }, sel);
const settle = (ms) => page.waitForTimeout(ms || 250);
// The station log: this browser's (Standalone) or the server's.
const stationCount = () => page.evaluate(async (srv) => srv ? (await (await fetch('/api/v1/logbook')).json()).total : qsoLog.length, !!SERVER_URL);
const wipeServer = () => page.evaluate(async () => {
  await fetch('/api/v1/contest/active', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: '{"id":""}' });
  for (const s of (await (await fetch('/api/v1/contest/sessions')).json()).sessions) await fetch('/api/v1/contest/sessions/' + s.id, { method: 'DELETE' });
  await fetch('/api/v1/logbook', { method: 'DELETE' });
});

try {
  // Server: the keys as shipped.  The fixture's settings file outlives a run
  // and a key edited by the last one would be what EDIT finds; twelve empty
  // messages are "never stored".  Before any page loads: a page that sees its
  // set emptied pushes its own back.
  if (SERVER_URL) {
    const empty = { run: Array(12).fill(''), sp: Array(12).fill('') };
    const r = await ctx.request.put(SERVER_URL.replace(/\/$/, '') + '/api/v1/contest/keyer', { data: { voice: empty, cw: empty, rtty: empty } });
    check(r.ok(), 'keyer messages reset on the server');
  }
  await start(page);
  if (SERVER_URL) { await wipeServer(); await settle(500); }
  await page.evaluate(() => { window.App.callsign.set('K1FM'); send({ cmd: 'setFrequency', value: 1825000 }); setMode('CW'); });
  await page.waitForFunction(() => window.currentMode === 'CW' && (window.vfoAFreq === 1825000 || window.currentFreq === 1825000), null, { timeout: 10000 });

  // ---- nothing of the contest before one is set up -------------------------------
  await page.evaluate(() => { renderFuncOverlay(); });
  const tiles = await page.evaluate(() => [...document.querySelectorAll('#funcGrid .btn-label')].map(e => e.textContent));
  check(tiles.length > 5 && tiles.indexOf('CONTEST') < 0, 'FUNC has no CONTEST tile (' + tiles.length + ' tiles)');
  await page.evaluate(() => setPanel('default'));
  check(!(await visible(page, '#contestTag')) && !(await page.$('#cwContestBtn')), 'no CONTEST tag without a contest, and the CW bar has no CONTEST button');

  // ---- the regular CW bar: the keyboard's F keys press its macros ----------------------
  await page.evaluate(() => { if (document.getElementById('cwBar').classList.contains('hidden')) renderCWOverlay(); });
  await settle();
  check(await visible(page, '#cwMacroGrid1') && !(await page.evaluate(() => document.getElementById('cwBar').classList.contains('contest-state'))), 'CW without a contest: the bar is in its own layout');
  check((await page.evaluate(() => [1, 2, 3, 4, 5, 6, 7, 8, 9, 10].map(i => document.getElementById('cwMacro' + i).dataset.fkey).join())) === 'F1,F2,F3,F4,F5,F6,F7,F8,F9,F10', 'its ten macro buttons carry their F key, F5 included');
  check(await page.evaluate(() => { const r = document.querySelector('.cw-callsign-row'); const e = document.getElementById('cwMacroEditBtn'); return !!e && e.parentNode === r && e.previousElementSibling.id === 'cwPaddleBtn'; }), 'EDIT sits next to PADDLE');
  // EDIT, then the key: one key at a time, label,message, as the contest keys
  const editKey = async (editBtn, key, line) => {
    await page.click(editBtn);
    await page.click(key);
    await settle();
    const was = await page.inputValue('#cwMacroText');
    if (line !== undefined) { await page.fill('#cwMacroText', line); await page.click('#cwMacroSave'); await settle(SERVER_URL ? 800 : 200); await page.click(editBtn); }
    return was;
  };
  // the keys as shipped while none has been stored
  const stock = await page.evaluate(() => [1, 2, 3, 4, 5, 6, 7, 8, 9, 10].map(i => document.getElementById('cwMacro' + i).textContent).join('|'));
  check(stock === 'CQ|ANSWER|RST|73|MYCALL|QRZ?|AGN?|QRL?|CQ DX|TU', 'a CW bar with no macro stored has the stock keys: ' + stock);
  await page.click('#cwMacro4', { button: 'right' });
  await settle();
  check(await visible(page, '#cwMacroDefault') && (await page.inputValue('#cwMacroText')) === '73,TNX FER QSO 73 [QSO] DE [CALL] <SK>', 'a stock key opens as label,message, with DEFAULT: ' + await page.inputValue('#cwMacroText'));
  await page.fill('#cwMacroText', 'x');
  await page.click('#cwMacroDefault');
  check((await page.inputValue('#cwMacroText')) === '73,TNX FER QSO 73 [QSO] DE [CALL] <SK>', 'DEFAULT puts the stock line back');
  await page.click('#cwMacroCancel');
  await settle();
  // the rest works on an empty set
  await page.evaluate(() => { cwMacros = {}; cwMacroLabels = {}; updateMacroButtons(); });
  await page.click('#cwMacroEditBtn');
  check(await page.evaluate(() => document.getElementById('cwBar').classList.contains('macro-editing') && document.getElementById('cwMacroEditBtn').classList.contains('active')) && !(await visible(page, '#cwMacroEditor')),
        'EDIT arms the keys, nothing opens yet');
  await page.click('#cwMacro1');
  await settle();
  check(await visible(page, '#cwMacroEditor') && /F1 . CW macro/.test(await page.textContent('#cwMacroTitle')) &&
        await page.evaluate(() => document.getElementById('cwBar').classList.contains('macro-editing')), 'then a key opens the editor on that key alone, EDIT stays on: ' + await page.textContent('#cwMacroTitle'));
  await page.fill('#cwMacroText', 'cq,cq de [call]');
  await page.click('#cwMacroSave');
  await settle(SERVER_URL ? 800 : 200);
  await page.click('#cwMacroEditBtn');
  check(!(await page.evaluate(() => document.getElementById('cwBar').classList.contains('macro-editing'))), 'EDIT again leaves edit mode');
  await page.click('#cwMacro2');                         // an empty key pressed opens its editor
  await settle();
  check(await visible(page, '#cwMacroEditor') && /F2 . CW macro/.test(await page.textContent('#cwMacroTitle')), 'an empty key pressed opens its editor');
  await page.fill('#cwMacroText', ',test de [call], k');
  await page.click('#cwMacroSave');
  await settle(SERVER_URL ? 800 : 200);
  await editKey('#cwMacroEditBtn', '#cwMacro5', 'five');
  await page.click('#cwMacro6', { button: 'right' });    // a right click edits too
  await settle();
  check(await visible(page, '#cwMacroEditor') && /F6 . CW macro/.test(await page.textContent('#cwMacroTitle')), 'a right click on a key edits it');
  await page.fill('#cwMacroText', 'six');
  await page.click('#cwMacroSave');
  await settle(SERVER_URL ? 800 : 200);
  const faces = await page.evaluate(() => [1, 2, 3, 5, 6].map(i => document.getElementById('cwMacro' + i).textContent));
  check(faces.join('|') === 'CQ|TEST DE K1FM, K||FIVE|SIX', 'a key shows its label, else its message filled in; a blank line is an empty key: ' + faces.join('|'));
  await page.evaluate(() => { window.__cwf = []; window.__cwfOrig = cwKeyer.sendText; cwKeyer.sendText = (t) => { window.__cwf.push(t); return 0; }; });
  await page.focus('#cwInput');
  for (const k of ['F1', 'F2', 'F5', 'F6', 'F11']) await page.keyboard.press(k);
  await settle();
  check((await page.evaluate(() => window.__cwf.join('|'))) === 'CQ DE K1FM |TEST DE K1FM, K |FIVE |SIX ', 'F1, F2, F5 and F6 send their messages, F11 nothing: ' + await page.evaluate(() => window.__cwf.join('|')));
  check((await editKey('#cwMacroEditBtn', '#cwMacro1')) === 'CQ,CQ DE [CALL]', 'reopened, a key comes back as label,message');
  await page.click('#cwMacroCancel');
  check(!(await visible(page, '#cwMacroEditor')), 'CANCEL closes it');
  await page.click('#cwMacro2');
  await settle();
  check((await page.inputValue('#cwMacroText')) === ',TEST DE [CALL], K', 'and as ,message without a label');
  await page.click('#cwMacroClear');
  await settle(SERVER_URL ? 800 : 200);
  await page.click('#cwMacroEditBtn');
  check(await page.evaluate(() => document.getElementById('cwMacro2').classList.contains('empty') && !cwMacros[2]), 'CLEAR empties that key');
  await page.evaluate(() => { cwKeyer.sendText = window.__cwfOrig; cwMacros = {}; cwMacroLabels = {}; saveCWMacros(); updateMacroButtons(); });
  await page.evaluate(() => window.toggleContestBar());
  await settle();
  check(!(await visible(page, '#contestBar')) && await visible(page, '#digiLogModal'), 'the Entry window does not open without a contest: the LOG window does');
  const opts = await page.evaluate(() => [...document.getElementById('contestLogSel').options].map(o => o.textContent));
  check(opts[0] === 'Station log' && /New contest/.test(opts[opts.length - 1]), 'the LOG window offers the station log and a new contest: ' + opts.join(' | '));
  check(!(await visible(page, '#contestLogView')) && await visible(page, '#digiAddQsoBtn'), 'on the station log the window is as it was');

  // ---- a new ARRL 160 session under a contest call --------------------------------
  await page.selectOption('#contestLogSel', '+');
  await settle();
  check(await visible(page, '#contestSessionForm'), 'New contest opens the form');
  await page.fill('#contestSfFind', '160 arrl');
  const first = await page.evaluate(() => document.getElementById('contestSfContest').value);
  check(first === 'ARRL-160', 'typing "160 arrl" finds ARRL 160: ' + first);
  check((await page.inputValue('#contestSfCall')) === 'K1FM', 'the callsign starts as MY CALL');
  await page.fill('#contestSfCall', 'w1aw/1');
  await page.click('#contestSfSave');
  await settle();
  check(/Section/.test(await page.textContent('#contestSfWarn')), 'a session without its sent section is not saved: ' + await page.textContent('#contestSfWarn'));
  await page.fill('#contestSfSent input[data-sent="section"]', 'ct');
  await page.fill('#contestSfName', 'ARRL 160 2026');
  await page.click('#contestSfSave');
  await page.waitForFunction(() => !document.getElementById('contestSessionForm').classList.contains('visible'), null, { timeout: 5000 });
  await settle();
  check((await page.evaluate(() => document.getElementById('contestLogSel').selectedOptions[0].textContent)).startsWith('ARRL 160 2026 · W1AW/1'), 'the new contest is the one open');
  check(await visible(page, '#contestLogView') && !(await visible(page, '#digiAddQsoBtn')), 'the LOG window shows the contest log in place of the station log');
  check(await visible(page, '#contestTag') && /CONTEST · ARRL 160 2026/.test(await page.textContent('#contestTag')), 'the spectrum has the CONTEST tag');
  await shot(page, 'contest-log-empty');

  // ---- the Entry window keys the contest call --------------------------------------
  await page.click('#contestLogEntryBtn');
  await settle(400);
  check(await visible(page, '#contestBar') && !(await visible(page, '#digiLogModal')), 'ENTRY WINDOW opens it and puts the LOG window away');
  // In CW the entry line is the CW bar's: same bar, the decoder stays.
  const dock = await page.evaluate(() => ({ parent: document.getElementById('contestBar').parentNode.id, state: document.getElementById('cwBar').classList.contains('contest-state'),
    docked: window.contestKeyerDocked(), decoder: !!document.getElementById('cwDecoderToggle') && document.getElementById('cwBar').contains(document.getElementById('cwDecoderToggle')),
    focus: document.activeElement && document.activeElement.id }));
  check(dock.parent === 'cwBar' && dock.state && dock.docked && dock.decoder, 'in CW the contest rows are docked in the CW bar, next to the decoder: ' + JSON.stringify(dock));
  check(dock.focus === 'contestCall', 'the keyboard is in CALL: ' + dock.focus);
  check(!(await visible(page, '#cwMacroGrid1')) && !(await visible(page, '#cwInput')) && !(await visible(page, '#cwCallInput')) && !(await visible(page, '#cwLogBtn')) && !(await visible(page, '#contestCloseBtn')),
        'the macro grid, the CALL / QSO row, the type box and LOG QSO make room for them');
  check(await visible(page, '#cwSpeedInput') && await visible(page, '#cwToneBtn') && await visible(page, '#cwDisplay') && await visible(page, '#cwPaddleBtn') && await visible(page, '#cwCloseBtn'),
        'WPM, TONE, PADDLE, the transcript and the close button stay');
  const wfFit = await page.evaluate(() => { const b = document.getElementById('cwBar').getBoundingClientRect(), w = document.getElementById('waterfallCanvas').getBoundingClientRect(); return { bar: Math.round(b.top), wf: Math.round(w.bottom) }; });
  check(wfFit.wf <= wfFit.bar + 2, 'the waterfall ends where the bar begins: ' + JSON.stringify(wfFit));
  check(/W1AW\/1/.test(await page.textContent('#contestTitle')), 'its header names the contest and the call: ' + await page.textContent('#contestTitle'));
  await page.evaluate(() => { window.__cw = []; const orig = cwKeyer.sendText.bind(cwKeyer); cwKeyer.sendText = (t, o) => { window.__cw.push(t); return orig(t, o); }; });
  await page.focus('#contestCall');
  await page.keyboard.press('F1');
  await settle(500);
  let cw = (await page.evaluate(() => window.__cw)).join('');
  check(cw.replace(/\s+/g, ' ').indexOf('CQ TEST W1AW/1') === 0 && cw.indexOf('K1FM') < 0, 'F1 keys the contest call, not MY CALL: ' + cw);
  await page.keyboard.press('Escape');
  await page.evaluate(() => setCwSpeedValue && setCwSpeedValue(40));   // short overs: the test waits for them

  // Esc only while something is being sent: with nothing of ours to stop the key is the page's.
  const stop = async () => { if (await page.evaluate(() => window.contestKeyerState().sending)) await page.keyboard.press('Escape'); await settle(100); };
  const qso = async (call, exch) => {
    await page.evaluate(() => { window.__cw = []; });
    await page.fill('#contestCall', call);
    await page.keyboard.press('Enter');                       // F5 + F2
    await page.waitForFunction(() => window.__cw.length >= 2, null, { timeout: 15000 });
    const sent = (await page.evaluate(() => window.__cw)).join('|');
    await stop();
    await page.fill('#contestExch', exch);
    await page.keyboard.press('Enter');                       // TU + log
    await settle(300);
    await stop();
    return sent;
  };
  const sent1 = await qso('K1ZZ', 'ema');
  check(/K1ZZ/.test(sent1) && /5NN CT/.test(sent1.replace(/\s+/g, ' ')), 'the exchange sent is the report and the section: ' + sent1);
  await qso('W1XX', 'NH');
  await qso('DL1ABC', 'DX');
  let n = await page.evaluate(async () => { const m = { sessions: window.contestSessions }; return { log: m.sessions.log().map(q => q.call + ' ' + q.exch + ' ' + q.stationCall) }; });
  check(n.log.join() === 'K1ZZ EMA W1AW/1,W1XX NH W1AW/1,DL1ABC DX W1AW/1', 'three contacts in the contest log, under the contest call: ' + n.log.join());
  check((await stationCount()) === 0, 'none in the station log');

  await page.fill('#contestCall', 'K1ZZ');
  await settle();
  check(await visible(page, '#contestDupe'), 'K1ZZ again on 160 m is a dupe');
  await page.fill('#contestCall', 'K1ZY');
  await settle();
  check(!(await visible(page, '#contestDupe')), 'K1ZY is not');
  await page.fill('#contestExch', 'XX');
  await settle();
  check(!(await page.evaluate(() => window.contestKeyerState().exchValid)), 'XX is no section');
  await page.click('#contestWipeBtn');
  await shot(page, 'contest-entry');

  // ---- a decoded callsign pressed fills CALL -------------------------------------------
  const drawDecoded = () => { CWDecoder.state.textBuffer = 'CQ TEST DE W1AW/1 K3LR K3LR 599 '; CWDecoder.state.pendingText = 'N2IC/P'; CWDecoder.redraw(); };
  const linked = await page.evaluate((draw) => { new Function('return (' + draw + ')()')(); return [...document.querySelectorAll('#cwDecoderText .cw-decoded-call')].map(e => e.dataset.call).join(); }, drawDecoded.toString());
  check(linked === 'K3LR,K3LR,N2IC/P', 'decoded calls are links, the pending one and a /P too, the contest call is not: ' + linked);
  await page.focus('#contestExch');
  await page.evaluate((draw) => { new Function('return (' + draw + ')()')();
    document.querySelector('#cwDecoderText .cw-decoded-call').dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true })); }, drawDecoded.toString());
  await settle();
  check((await page.inputValue('#contestCall')) === 'K3LR' && (await page.evaluate(() => window.contestKeyerState().fields.call)) === 'K3LR' && (await page.evaluate(() => document.activeElement.id)) === 'contestCall',
        'a press on K3LR puts it in CALL, with the keyboard');
  await page.click('#contestWipeBtn');
  await page.evaluate(() => { CWDecoder.state.textBuffer = ''; CWDecoder.state.pendingText = ''; CWDecoder.redraw(); });

  // ---- one editor: EDIT then a key ----------------------------------------------------
  await page.click('#contestEditBtn');
  await page.focus('#contestCall');
  await page.keyboard.press('F4');
  await settle();
  check(await visible(page, '#cwMacroEditor') && /Run F4 . CW/.test(await page.textContent('#cwMacroTitle')), 'EDIT then F4 opens the CW bar\'s editor on that key: ' + await page.textContent('#cwMacroTitle'));
  const f4 = await page.inputValue('#cwMacroText');
  await page.fill('#cwMacroText', 'MyCall,* *');
  await page.click('#cwMacroSave');
  await settle();
  check((await page.textContent('#contestKeys .contest-key:nth-child(4) .contest-key-label')) === 'MYCALL' && (await page.evaluate(() => window.contestKeyerState().labels.run[3])) === 'MYCALL',
        'SAVE changes that key (was "' + f4 + '")');
  check((await page.evaluate(() => window.contestKeyerState().labels.run[0])) !== 'MYCALL' && !(await visible(page, '#cwMacroEditor')), 'and only that key');
  // DEFAULT puts the stock message back in the box; SAVE keeps it
  await page.focus('#contestCall');
  await page.keyboard.press('F4');                       // EDIT is still on
  await settle();
  check(await visible(page, '#cwMacroDefault') && (await page.inputValue('#cwMacroText')) === 'MYCALL,* *', 'a contest key has DEFAULT');
  await page.click('#cwMacroDefault');
  check((await page.inputValue('#cwMacroText')) === f4, 'DEFAULT puts the stock message back in the box: ' + await page.inputValue('#cwMacroText') + ' (was ' + JSON.stringify(f4) + ')');
  await page.click('#cwMacroSave');
  await settle();
  check((await page.evaluate(() => window.contestKeyerState().labels.run[3])) !== 'MYCALL', 'and SAVE keeps it');
  await page.keyboard.press('F4');
  await settle();
  await page.fill('#cwMacroText', 'MyCall,* *');
  await page.click('#cwMacroSave');
  await settle();
  await page.keyboard.press('Escape');
  check(!(await page.evaluate(() => document.getElementById('contestEditBtn').classList.contains('active'))), 'Escape leaves edit mode');
  await page.click('#contestSetupBtn');
  await settle();
  check(await visible(page, '#contestEditor') && /MYCALL,\* \*/.test(await page.inputValue('#contestEdMc')), 'SETUP has the whole set as text, the edited key in it');
  await page.click('#contestEdCancel');

  // ---- the CW bar closed and opened: straight into the contest layout ------------------
  await page.click('#cwCloseBtn');
  await settle();
  check(!(await visible(page, '#contestBar')) && !(await page.evaluate(() => window.contestKeyerVisible())), 'closing the CW bar puts the entry line away');
  await page.click('#contestTag');
  await settle(400);
  check(await visible(page, '#cwBar') && await visible(page, '#contestBar') && await visible(page, '#contestCall'), 'the CONTEST tag opens the CW bar in its contest layout');

  // ---- phone: no CW bar, the same rows stand alone ------------------------------------
  await page.evaluate(() => setMode('LSB'));
  await page.waitForFunction(() => window.currentMode === 'LSB', null, { timeout: 10000 });
  await settle(900);
  const alone = await page.evaluate(() => ({ parent: document.getElementById('contestBar').parentNode.id, docked: window.contestKeyerDocked(), cw: !document.getElementById('cwBar').classList.contains('hidden'),
    paddle: document.getElementById('cwPaddleBtn').parentNode.className }));
  check(alone.parent === 'scopeArea' && !alone.docked && !alone.cw && await visible(page, '#contestBar') && await visible(page, '#contestCloseBtn'), 'on LSB the entry line follows and stands alone: ' + JSON.stringify(alone));
  check(/cw-callsign-row/.test(alone.paddle), 'PADDLE is back in the CW bar\'s own row');
  await page.evaluate(() => setMode('CW'));
  await page.waitForFunction(() => window.currentMode === 'CW', null, { timeout: 10000 });
  await settle(900);
  check(await page.evaluate(() => window.contestKeyerDocked() && document.getElementById('contestBar').parentNode.id === 'cwBar') && await visible(page, '#contestBar'), 'back in CW it is in the CW bar again, open');

  // ---- the contest log in the LOG window: Cabrillo, copy, edit, delete --------------
  await page.click('#contestTag');
  await settle(400);
  check(await visible(page, '#contestBar'), 'the CONTEST tag opens the Entry window');
  await page.click('#contestTitle');
  await settle();
  check(await visible(page, '#digiLogModal') && (await page.locator('#contestLogRows .contest-log-row').count()) === 3, 'the header opens the LOG window on the contest log: 3 rows');
  const [dl] = await Promise.all([page.waitForEvent('download'), page.click('#contestLogCabBtn')]);
  const cab = fs.readFileSync(await dl.path(), 'utf8').split('\r\n');
  check(dl.suggestedFilename() === 'W1AW_1-ARRL-160-2026.log', 'the file is named after the call and the contest: ' + dl.suggestedFilename());
  check(cab[0] === 'START-OF-LOG: 3.0' && cab[1] === 'CONTEST: ARRL-160' && cab[2] === 'CALLSIGN: W1AW/1' && cab[cab.length - 2] === 'END-OF-LOG:', 'Cabrillo header: ' + cab.slice(0, 3).join(' / '));
  const lines = cab.filter(l => l.startsWith('QSO:'));
  const want = [/^QSO:  1825 CW \d{4}-\d\d-\d\d \d{4} W1AW\/1 +599 CT +K1ZZ +599 EMA$/, /^QSO:  1825 CW \S+ \d{4} W1AW\/1 +599 CT +W1XX +599 NH$/, /^QSO:  1825 CW \S+ \d{4} W1AW\/1 +599 CT +DL1ABC +599 DX$/];
  check(lines.length === 3 && want.every((re, i) => re.test(lines[i])), 'Cabrillo QSO lines:\n  ' + lines.join('\n  '));
  const [dl2] = await Promise.all([page.waitForEvent('download'), page.click('#contestLogAdifBtn')]);
  const adif = fs.readFileSync(await dl2.path(), 'utf8');
  check((adif.match(/<EOR>/g) || []).length === 3 && /<CONTEST_ID:8>ARRL-160/.test(adif) && /<STATION_CALLSIGN:6>W1AW\/1/.test(adif) && /<ARRL_SECT:3>EMA/.test(adif), 'ADIF export');

  await page.click('#contestLogMergeBtn');
  await settle();
  check((await stationCount()) === 0 && /PRESS AGAIN/.test(await page.textContent('#contestLogMergeBtn')), 'COPY TO STATION LOG asks for a second press');
  await page.click('#contestLogMergeBtn');
  await settle(400);
  check((await stationCount()) === 3 && /3 copied/.test(await page.textContent('#contestLogMsg')), 'then copies: ' + await page.textContent('#contestLogMsg'));
  await page.click('#contestLogMergeBtn'); await page.click('#contestLogMergeBtn');
  await settle(400);
  check((await stationCount()) === 3, 'a second copy adds nothing');

  await page.click('#contestLogRows .contest-log-row:nth-child(1) button[data-act="edit"]');
  await page.fill('#contestLogRows .editing input[data-f="exch"]', 'sv');
  await page.click('#contestLogRows .editing button[data-act="save"]');
  await settle();
  n = await page.evaluate(async () => { const m = { sessions: window.contestSessions }; return m.sessions.log().map(q => q.call + ' ' + q.exch); });
  check(n.join() === 'K1ZZ EMA,W1XX NH,DL1ABC SV', 'a row is edited in place: ' + n.join());
  await page.click('#contestLogRows .contest-log-row:nth-child(2) button[data-act="delete"]');
  await settle();
  check((await page.locator('#contestLogRows .contest-log-row').count()) === 3, 'one press on delete removes nothing');
  await page.click('#contestLogRows .contest-log-row:nth-child(2) button[data-act="delete"]');
  await settle();
  n = await page.evaluate(async () => { const m = { sessions: window.contestSessions }; return m.sessions.log().map(q => q.call); });
  check(n.join() === 'K1ZZ,DL1ABC', 'the second does: ' + n.join());
  await shot(page, 'contest-log');

  // ---- edit the contest: the callsign moves, the contest of a log with contacts does not ---
  await page.click('#contestLogEditBtn');
  await settle();
  check(await page.evaluate(() => document.getElementById('contestSfContest').disabled), 'a log with contacts keeps its contest');
  await page.fill('#contestSfCall', 'N1MM');
  await page.click('#contestSfSave');
  await settle(400);
  check(/N1MM/.test(await page.evaluate(() => document.getElementById('contestLogSel').selectedOptions[0].textContent)), 'the callsign of the contest is changed in its form');
  check((await page.evaluate(() => window.contestKeyerState().myCall)) === 'N1MM' && (await page.evaluate(() => window.App.callsign.get())) === 'K1FM', 'the keyer follows it, MY CALL does not');

  // ---- phone ------------------------------------------------------------------------
  await page.setViewportSize({ width: 390, height: 780 });
  await settle(400);
  const fit = await page.evaluate(() => { const m = document.getElementById('digiLogModal'), r = m.getBoundingClientRect(); return { left: r.left, right: r.right, over: m.scrollWidth - m.clientWidth }; });
  check(fit.left >= 0 && fit.right <= 390 && fit.over <= 1, 'the LOG window with a contest fits a 390 px phone: ' + JSON.stringify(fit));
  await shot(page, 'contest-log-phone');
  await page.setViewportSize({ width: 1400, height: 900 });

  // ---- back to the station log --------------------------------------------------------
  await page.selectOption('#contestLogSel', '');
  await settle(400);
  check(!(await visible(page, '#contestLogView')) && await visible(page, '#digiAddQsoBtn'), 'Station log: the window is the station log again');
  check(!(await visible(page, '#contestTag')), 'and the tag is gone');
  check(await page.evaluate(() => !window.contestKeyerDocked() && !document.getElementById('cwBar').classList.contains('contest-state') && document.getElementById('contestBar').parentNode.id === 'scopeArea'),
        'the CW bar is back in its own layout');
  check((await page.locator('#digiLogRows .digi-log-row').count()) >= 3, 'the copied contacts are in the station log');

  // ---- a reload finds the session ------------------------------------------------------
  await start(page);
  const after = await page.evaluate(async () => { const m = { sessions: window.contestSessions }; await m.sessions.ready; return { list: m.sessions.sessions().map(s => s.title + ' ' + s.callsign + ' ' + s.count), active: m.sessions.activeId }; });
  check(after.list.join() === 'ARRL 160 2026 N1MM 2' && after.active === '', 'a reload finds the session and its contacts, no contest open: ' + JSON.stringify(after));

  // ---- the RTTY bar's keys: F1-F10, EDIT next to the RST fields ------------------------
  // a station that never stored an RTTY macro: the stock set, with its labels
  await page.evaluate(() => { localStorage.removeItem('wfRttyMacros'); localStorage.removeItem('wfRttyMacroLabels'); localStorage.removeItem('wfRttyMacroLabelsV'); });
  await start(page);
  await page.evaluate(() => setMode('RTTY'));
  await page.waitForFunction(() => window.RttyPanel && window.RttyPanel.visible(), null, { timeout: 10000 });
  await settle();
  const rttyStock = await page.evaluate(() => [1, 2, 3, 4, 5, 6, 7, 8, 9, 10].map(i => document.getElementById('rttyMacro' + i).textContent).join('|'));
  check(rttyStock === 'CQ|ANSWER|RST|73|MYCALL|QRZ?|AGN?|CQ TEST|DE …|RY TEST', 'RTTY: the stock keys, labelled: ' + rttyStock);
  check((await page.evaluate(() => [...document.querySelectorAll('#rttyMacroGrid .rtty-macro-btn')].map(b => b.dataset.fkey).join())) === 'F1,F2,F3,F4,F5,F6,F7,F8,F9,F10', 'RTTY: ten keys F1-F10, no EDIT/SET');
  const r1 = await editKey('#rttyMacroEditBtn', '#rttyMacro1');
  check(await visible(page, '#cwMacroEditor') && /F1 . RTTY macro/.test(await page.textContent('#cwMacroTitle')) && r1 === 'CQ,CQ CQ CQ DE [CALL] [CALL] [CALL] PSE K' && await visible(page, '#cwMacroDefault'),
        'RTTY: EDIT then a key opens the same editor on that key, with DEFAULT: ' + r1);
  await page.fill('#cwMacroText', 'cq,cq test de [call]');
  await page.click('#cwMacroDefault');
  check((await page.inputValue('#cwMacroText')) === r1, 'RTTY: DEFAULT puts the stock message back');
  await page.fill('#cwMacroText', r1);
  await page.click('#cwMacroSave');
  await settle();
  await page.click('#rttyMacroEditBtn');
  check(!(await visible(page, '#cwMacroEditor')) && await page.evaluate(() => document.getElementById('rttyBar').style.opacity !== '0'), 'RTTY: SAVE closes it and the bar is back');
  await page.click('#rttyMacro5', { button: 'right' });
  await settle();
  check(/F5 . RTTY macro/.test(await page.textContent('#cwMacroTitle')) && (await page.inputValue('#cwMacroText')) === 'MYCALL,DE [CALL] [CALL] [CALL] K' && await visible(page, '#cwMacroDefault'), 'RTTY: F5 has a stock message too: ' + await page.inputValue('#cwMacroText'));
  await page.fill('#cwMacroText', 'QRZ,QRZ? DE [CALL] K');
  await page.click('#cwMacroSave');
  await settle();
  await editKey('#rttyMacroEditBtn', '#rttyMacro9', 'KN,[QSO] DE [CALL] [HOLD]');
  const rttyFaces = await page.evaluate(() => [1, 2, 5, 9].map(i => document.getElementById('rttyMacro' + i).textContent));
  check(rttyFaces.join('|') === 'CQ|ANSWER|QRZ|KN …', 'RTTY: labels on the keys, a [HOLD] key keeps its ellipsis: ' + rttyFaces.join('|'));
  check(await page.evaluate(() => JSON.parse(localStorage.getItem('wfRttyMacroLabels'))[5] === 'QRZ' && JSON.parse(localStorage.getItem('wfRttyMacros'))[5] === 'QRZ? DE [CALL] K'), 'RTTY: text and labels stored apart');
  await page.evaluate(() => { localStorage.removeItem('wfRttyMacros'); localStorage.removeItem('wfRttyMacroLabels'); });

  check(errs.length === 0, 'no page errors, no modal dialogs' + (errs.length ? ': ' + errs.slice(0, 5).join(' | ') : ''));
} catch (e) {
  fails++;
  console.log('FAIL exception: ' + (e && e.stack || e));
  try { await page.screenshot({ path: path.join(os.tmpdir(), 'contest_browser_fail.png') }); console.log('screenshot: ' + path.join(os.tmpdir(), 'contest_browser_fail.png')); } catch (x) { /* closed */ }
  if (errs.length) console.log('page errors: ' + errs.join(' | '));
}
if (SERVER_URL) { try { await wipeServer(); } catch (e) { /* the page is gone */ } }
await browser.close();
if (server) server.close();
if (dist) fs.rmSync(dist, { recursive: true, force: true });
console.log(fails ? `\n${fails} FAILED` : '\nall passed');
process.exit(fails ? 1 : 0);
