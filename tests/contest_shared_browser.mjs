// The contest sessions in the Server page under Shared Station: what an admin
// and an operator each see and may do.
//
//   WFWEB_CONTEST_URL=https://127.0.0.1:<port>/ \
//   WFWEB_CONTEST_ADMIN=name:password WFWEB_CONTEST_OP=name:password \
//   node tests/contest_shared_browser.mjs
//
// The admin (with the seat) makes an ARRL 160 session under a contest call in
// the LOG window; the operator finds the contest on, has no way to make, edit
// or merge one, nor to close it while the admin has the seat, then takes the seat, works a station from the
// Entry window, and the contact is in both pages under the contest call.
// The server's own gates are in tests/test_shared_logbook.py; this is the
// page.  Run through that file (test_contest_page_under_shared); `--probe`
// only reports whether playwright-core and a Chromium were found.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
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
      if (base.endsWith('_npx')) { for (const d of fs.readdirSync(base)) cands.push(path.join(base, d, 'node_modules', 'playwright-core')); }
      else cands.push(path.join(base, 'playwright-core'));
    }
    core = cands.find(c => fs.existsSync(path.join(c, 'package.json'))) || null;
  }
  let chrome = process.env.WFWEB_CHROMIUM || null;
  if (!chrome) {
    const cands = ['/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/bin/google-chrome', '/usr/bin/google-chrome-stable',
                   '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'];
    const cache = path.join(home, '.cache', 'ms-playwright');
    if (fs.existsSync(cache)) for (const d of fs.readdirSync(cache)) if (d.startsWith('chromium')) {
      cands.push(path.join(cache, d, 'chrome-linux', 'chrome'), path.join(cache, d, 'chrome-linux64', 'chrome'));
    }
    chrome = cands.find(c => fs.existsSync(c)) || null;
  }
  return { core, chrome };
}
const found = findBrowser();
if (process.argv.includes('--probe')) {
  if (!found.core || !found.chrome) { console.log(`missing: playwright-core=${found.core} chromium=${found.chrome}`); process.exit(1); }
  console.log('ok'); process.exit(0);
}
if (!found.core || !found.chrome) { console.log('playwright-core or Chromium not found'); process.exit(2); }
const BASE = process.env.WFWEB_CONTEST_URL || '';
const ADMIN = (process.env.WFWEB_CONTEST_ADMIN || '').split(':');
const OP = (process.env.WFWEB_CONTEST_OP || '').split(':');
if (!BASE || ADMIN.length < 2 || OP.length < 2) { console.log('WFWEB_CONTEST_URL, WFWEB_CONTEST_ADMIN and WFWEB_CONTEST_OP are needed'); process.exit(2); }
const { chromium } = createRequire(import.meta.url)(found.core);

let fails = 0;
function check(ok, msg) { console.log((ok ? 'PASS ' : 'FAIL ') + msg); if (!ok) fails++; }
const SHOTS = process.env.WFWEB_SHOT_DIR || '';
async function shot(page, name) { if (SHOTS) { fs.mkdirSync(SHOTS, { recursive: true }); await page.screenshot({ path: path.join(SHOTS, name + '.png') }); } }
const visible = (p, sel) => p.evaluate((s) => { const el = document.querySelector(s); if (!el) return false; const r = el.getBoundingClientRect(); return !el.hidden && getComputedStyle(el).display !== 'none' && r.width > 0 && r.height > 0; }, sel);

const browser = await chromium.launch({ executablePath: found.chrome, args: ['--autoplay-policy=no-user-gesture-required'] });
const errs = [];
async function login(who) {
  const ctx = await browser.newContext({ viewport: { width: 1400, height: 900 }, ignoreHTTPSErrors: true });
  const r = await ctx.request.post(BASE + 'api/v1/auth/login', { data: { username: who[0], password: who[1] } });
  check(r.ok(), `${who[0]} logged in (${r.status()})`);
  const page = await ctx.newPage();
  page.on('pageerror', e => errs.push(who[0] + ': ' + String(e)));
  page.on('dialog', d => { errs.push(who[0] + ': a modal dialog: ' + d.message()); d.dismiss(); });
  await page.goto(BASE);
  await page.click('#startBtn');
  await page.waitForFunction(() => typeof window.toggleContestBar === 'function' && window.currentMode && document.getElementById('contestLogSel')
                                   && document.body.classList.contains('shared-on'), null, { timeout: 30000 });
  return page;
}
const seat = async (page, take) => {
  await page.evaluate((t) => send({ cmd: t ? 'seatTake' : 'seatRelease' }), take);
  await page.waitForFunction((t) => !!(window.seatState && window.seatState.mine) === t, take, { timeout: 5000 });
};
const options = (page) => page.evaluate(() => [...document.getElementById('contestLogSel').options].map(o => o.textContent));
const toast = (page) => page.evaluate(() => (document.getElementById('contestLogMsg').textContent || '').trim());

try {
  // ---- the admin makes the contest ---------------------------------------------------
  const admin = await login(ADMIN);
  await seat(admin, true);
  await admin.evaluate(() => { send({ cmd: 'setFrequency', value: 1825000 }); setMode('CW'); });
  await admin.waitForFunction(() => window.currentMode === 'CW', null, { timeout: 10000 });
  await admin.evaluate(() => window.toggleContestBar());
  await admin.waitForTimeout(300);
  check(await visible(admin, '#digiLogModal') && /New contest/.test((await options(admin)).join('|')), 'admin: the LOG window offers a new contest');
  await admin.selectOption('#contestLogSel', '+');
  await admin.waitForTimeout(300);
  await admin.fill('#contestSfFind', '160 arrl');
  await admin.fill('#contestSfCall', 'W1TEST');
  await admin.fill('#contestSfSent input[data-sent="section"]', 'CT');
  await admin.fill('#contestSfName', 'ARRL 160 club');
  await admin.click('#contestSfSave');
  await admin.waitForFunction(() => !document.getElementById('contestSessionForm').classList.contains('visible'), null, { timeout: 5000 });
  await admin.waitForTimeout(400);
  check(await visible(admin, '#contestLogView') && await visible(admin, '#contestLogEditBtn') && await visible(admin, '#contestLogMergeBtn'),
        'admin: the contest log is open, with EDIT CONTEST and COPY TO STATION LOG');
  await admin.click('#digiLogCloseBtn');

  // ---- the operator works it -----------------------------------------------------------
  const op = await login(OP);
  await op.waitForFunction(() => window.contestSessions && window.contestSessions.active(), null, { timeout: 10000 });
  check(await visible(op, '#contestTag') && /ARRL 160 club/.test(await op.textContent('#contestTag')), 'operator: the CONTEST tag is there, the contest being the station\'s');
  await op.click('#contestTag');
  await op.waitForTimeout(400);
  check(await visible(op, '#contestBar') && /W1TEST/.test(await op.textContent('#contestTitle')), 'operator: the Entry window opens on the contest call: ' + await op.textContent('#contestTitle'));
  await op.click('#contestTitle');
  await op.waitForTimeout(300);
  const opts = await options(op);
  check(await visible(op, '#digiLogModal') && opts[0] === 'Station log' && opts.some(o => /ARRL 160 club/.test(o)) && !/New contest/.test(opts.join('|')), 'operator: the selector has the station log and the contest, no new contest: ' + opts.join(' | '));
  check(!(await visible(op, '#contestLogEditBtn')) && !(await visible(op, '#contestLogMergeBtn')) && await visible(op, '#contestLogCabBtn'),
        'operator: no EDIT CONTEST, no COPY TO STATION LOG; CABRILLO stays');
  await shot(op, 'contest-shared-operator-log');

  // While somebody else has the seat the contest cannot be closed.
  await op.selectOption('#contestLogSel', '');
  await op.waitForTimeout(600);
  check(await op.evaluate(() => !!window.contestSessions.active()) && (await op.inputValue('#contestLogSel')) !== '',
        'operator, the admin on the seat: choosing Station log does not close the contest (selector back on it; it says: "' + (await toast(op)) + '")');

  await seat(admin, false);
  await seat(op, true);
  await op.click('#contestLogEntryBtn');
  await op.waitForTimeout(400);
  await op.evaluate(() => { setCwSpeedValue(40); window.__cw = []; const orig = cwKeyer.sendText.bind(cwKeyer); cwKeyer.sendText = (t, o) => { window.__cw.push(t); return orig(t, o); }; });
  const stop = async () => { if (await op.evaluate(() => window.contestKeyerState().sending)) await op.keyboard.press('Escape'); await op.waitForTimeout(100); };
  await op.fill('#contestCall', 'K1ZZ');
  await op.keyboard.press('Enter');
  await op.waitForFunction(() => window.__cw.length >= 2, null, { timeout: 15000 });
  const sent = (await op.evaluate(() => window.__cw)).join('|');
  await stop();
  check(/K1ZZ/.test(sent) && /5NN CT/.test(sent.replace(/\s+/g, ' ')), 'operator with the seat: the keyer sends the exchange: ' + sent);
  await op.fill('#contestExch', 'EMA');
  await op.keyboard.press('Enter');
  await op.waitForFunction(() => window.contestSessions.log().length === 1, null, { timeout: 5000 });
  await stop();
  const q = await op.evaluate(() => { const r = window.contestSessions.log()[0]; return { call: r.call, exch: r.exch, stationCall: r.stationCall, operator: r.operator }; });
  check(q.call === 'K1ZZ' && q.exch === 'EMA' && q.stationCall === 'W1TEST' && !!q.operator, 'the contact is under the contest call, with the operator: ' + JSON.stringify(q));
  await seat(op, false);

  // ---- and the admin's page has it ------------------------------------------------------
  await admin.waitForFunction(() => window.contestSessions.log().length === 1, null, { timeout: 5000 });
  check((await admin.evaluate(() => window.contestSessions.log().map(r => r.call + ' ' + r.stationCall).join())) === 'K1ZZ W1TEST', 'admin: the contact arrived in the other page');
  await shot(admin, 'contest-shared-admin');
  // ---- a visitor (no login, let in to tune) has nothing of it ---------------------------
  const policy = (anonymous) => admin.evaluate(async (a) => (await fetch('/api/v1/shared/policy', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ anonymous: a }) })).status, anonymous);
  check((await policy('control')) === 200, 'admin: visitors are let in (control)');
  try {
    const vctx = await browser.newContext({ viewport: { width: 1400, height: 900 }, ignoreHTTPSErrors: true });
    const vis = await vctx.newPage();
    const seen = [];
    vis.on('websocket', ws => ws.on('framereceived', f => { if (typeof f.payload === 'string') seen.push(f.payload); }));
    vis.on('pageerror', e => errs.push('visitor: ' + String(e)));
    vis.on('dialog', d => { errs.push('visitor: a modal dialog: ' + d.message()); d.dismiss(); });
    await vis.goto(BASE);
    await vis.click('#startBtn');
    await vis.waitForFunction(() => typeof window.toggleContestBar === 'function' && window.currentMode && document.getElementById('contestLogSel')
                                    && document.body.classList.contains('shared-on'), null, { timeout: 30000 });
    await vis.waitForTimeout(800);
    const v = await vis.evaluate(() => ({ mode: window.currentMode, sessions: window.contestSessions.sessions().length, active: !!window.contestSessions.active(),
      docked: window.contestKeyerDocked(), state: document.getElementById('cwBar').classList.contains('contest-state'),
      cwBar: !document.getElementById('cwBar').classList.contains('hidden') }));
    check(v.sessions === 0 && !v.active, 'visitor: the page has no contest: ' + JSON.stringify(v));
    check(v.mode === 'CW' && v.cwBar && !v.docked && !v.state && await visible(vis, '#cwMacroGrid1') && !(await visible(vis, '#contestBar')),
          'visitor: the CW bar is in its own layout, no entry line');
    check(!(await visible(vis, '#contestTag')), 'visitor: no CONTEST tag over the spectrum');
    // a contact logged and the session edited while the visitor watches
    await seat(op, true);
    await op.fill('#contestCall', 'K1VV');
    await op.fill('#contestExch', 'NH');
    await op.click('#contestLogBtn');
    await op.waitForFunction(() => window.contestSessions.log().length === 2, null, { timeout: 5000 });
    await stop();
    await seat(op, false);
    await vis.waitForTimeout(600);
    await vis.evaluate(() => openLogModal());
    await vis.waitForTimeout(400);
    const vopts = await options(vis);
    check(vopts.join('|') === 'Station log', 'visitor: the LOG window offers the station log only: ' + vopts.join(' | '));
    check(!(await visible(vis, '#contestLogView')) && !(await visible(vis, '#contestLogCabBtn')), 'visitor: no contest log, no Cabrillo button');
    await vis.evaluate(() => window.toggleContestBar());
    await vis.waitForTimeout(300);
    check(!(await visible(vis, '#contestBar')), 'visitor: asking for the Entry window opens none');
    const text = await vis.evaluate(() => document.body.innerText);
    const leaked = ['W1TEST', 'ARRL 160 club', 'K1ZZ', 'K1VV'].filter(x => text.indexOf(x) >= 0 || seen.some(f => f.indexOf(x) >= 0));
    check(leaked.length === 0, 'visitor: neither the page nor its socket has the contest, its call or its contacts' + (leaked.length ? ': ' + leaked.join() : ''));
    check(!seen.some(f => /"type":"contest(Qso|Sessions)/.test(f)), 'visitor: no contest message came down the socket (' + seen.length + ' frames)');
    await shot(vis, 'contest-shared-visitor');
    await vctx.close();
  } finally {
    await policy('none');
  }

  check(errs.length === 0, 'no page errors, no modal dialogs' + (errs.length ? ': ' + errs.join(' ; ') : ''));
} catch (e) {
  console.log('FAIL exception: ' + (e && e.stack || e)); fails++;
} finally {
  await browser.close();
}
console.log(fails ? `${fails} FAILED` : 'ALL PASSED');
process.exit(fails ? 1 : 0);
