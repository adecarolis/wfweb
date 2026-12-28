// The screen reader page (/accessible.html, ACCESSIBILITY.md) in a real
// browser, on the servers tests/test_accessible_page.py starts.
//
// It operates the page as its user does, from the keyboard, and judges it by
// what that user gets:
//  - what the two live regions say (#a11yPolite, #a11yAlert), recorded as it
//    is set: that is what a screen reader speaks;
//  - what goes to the server, recorded at WebSocket.send: a control that
//    says one thing and sends another is the fault this looks for;
//  - Chromium's accessibility tree: every control has a role and a name;
//  - axe-core's rules (WCAG 2 A / AA and best practices) in every state of
//    the page, when WFWEB_AXE names the script.
//
//   --part open      an open server on an IC-7300 mock (WFWEB_A11Y_URL,
//                    WFWEB_A11Y_REST = the plain REST port)
//   --part shared    a Shared Station (WFWEB_A11Y_OP1 / _OP2 / _LIS =
//                    name:password): sign-in, seat, listener, password
//   --part visitor   the same station with visitors let in to listen
//
// The mock is never a radio: Transmit keys nothing but the mock.
//
// Needs playwright-core and a Chromium (found like start_screen_browser.mjs);
// `--probe` only reports whether they were found. WFWEB_SHOT_DIR=<dir> saves
// the page in each state.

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

const BASE = process.env.WFWEB_A11Y_URL;
if (!BASE) { console.error('WFWEB_A11Y_URL is not set: run through tests/test_accessible_page.py'); process.exit(2); }
const REST = process.env.WFWEB_A11Y_REST || null;
const PART = process.argv[process.argv.indexOf('--part') + 1] || 'open';
const AXE = process.env.WFWEB_AXE || null;
const shots = process.env.WFWEB_SHOT_DIR || null;
const account = k => { const v = (process.env['WFWEB_A11Y_' + k] || '').split(':'); return { name: v[0], password: v.slice(1).join(':') }; };

let fails = 0;
function check(ok, msg) { console.log((ok ? 'PASS ' : 'FAIL ') + msg); if (!ok) fails++; }
const sleep = ms => new Promise(r => setTimeout(r, ms));

const browser = await chromium.launch({
  executablePath: found.chrome,
  args: ['--ignore-certificate-errors', '--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream'] });

// Runs in the page before its own scripts: what goes out, and what is said.
function recorder() {
  window.__sent = []; window.__bin = {}; window.__said = [];
  const send = WebSocket.prototype.send;
  WebSocket.prototype.send = function (d) {
    if (typeof d === 'string') { try { window.__sent.push(JSON.parse(d)); } catch (e) {} }
    else { const b = new Uint8Array(d.buffer || d)[0]; window.__bin[b] = (window.__bin[b] || 0) + 1; }
    return send.apply(this, arguments);
  };
  document.addEventListener('DOMContentLoaded', () => {
    for (const [id, urgent] of [['a11yPolite', false], ['a11yAlert', true]]) {
      const el = document.getElementById(id);
      if (!el) continue;
      new MutationObserver(() => { if (el.textContent) window.__said.push({ urgent, text: el.textContent }); })
        .observe(el, { childList: true, characterData: true, subtree: true });
    }
  });
}

async function open(opts = {}) {
  const ctx = await browser.newContext({
    ignoreHTTPSErrors: true, viewport: opts.viewport || { width: 1100, height: 900 },
    colorScheme: opts.colorScheme || 'dark', permissions: ['microphone'] });
  await ctx.addInitScript(recorder);
  const p = await ctx.newPage();
  p.errs = [];
  p.on('pageerror', e => p.errs.push(String(e)));
  if (opts.clock) await p.clock.install();
  await p.goto(BASE + 'accessible.html');
  return p;
}
const text = (p, id) => p.evaluate(i => document.getElementById(i).textContent, id);
const attr = (p, id, a) => p.evaluate(([i, a]) => document.getElementById(i).getAttribute(a), [id, a]);
const hidden = (p, id) => p.evaluate(i => document.getElementById(i).hidden, id);
const focusId = p => p.evaluate(() => document.activeElement ? (document.activeElement.id || document.activeElement.dataset.key || document.activeElement.tagName) : null);
const mark = p => p.evaluate(() => { window.__sent.length = 0; window.__said.length = 0; });
const sent = (p, cmd) => p.evaluate(c => window.__sent.filter(m => !c || m.cmd === c), cmd || null);
const saidAll = p => p.evaluate(() => window.__said.map(s => (s.urgent ? '! ' : '') + s.text));
// Waits for something said (re) on the polite or the alert line; the text, or null.
async function said(p, re, urgent, timeout = 5000) {
  try {
    const h = await p.waitForFunction(([src, urgent]) => {
      const re = new RegExp(src);
      const hit = window.__said.find(s => s.urgent === urgent && re.test(s.text));
      return hit ? hit.text : false;
    }, [re.source, !!urgent], { timeout });
    return await h.jsonValue();
  } catch (e) { return null; }
}
async function waitSent(p, cmd, pred = () => true, timeout = 3000) {
  const end = Date.now() + timeout;
  for (;;) {
    const hit = (await sent(p, cmd)).find(pred);
    if (hit || Date.now() > end) return hit || null;
    await sleep(50);
  }
}
async function waitText(p, id, re, timeout = 6000) {
  try { await p.waitForFunction(([i, src]) => new RegExp(src).test(document.getElementById(i).textContent), [id, re.source], { timeout }); return true; }
  catch (e) { return false; }
}
// (The server answers 200 with an empty body while it has no value yet.)
async function rest(what) { const t = await (await fetch(`${REST}/api/v1/radio/${what}`)).text(); return t ? JSON.parse(t) : {}; }
async function waitRest(what, pred, timeout = 6000) {
  const end = Date.now() + timeout;
  let j;
  for (;;) {
    try { j = await rest(what); if (pred(j)) return j; } catch (e) {}
    if (Date.now() > end) return j;
    await sleep(150);
  }
}
async function shot(p, name) { if (shots) await p.screenshot({ path: path.join(shots, name + '.png'), fullPage: true }); }

// axe-core over the whole page as it stands.
async function axe(p, label) {
  if (!AXE) { console.log('SKIP axe-core (' + label + '): WFWEB_AXE is not set'); return; }
  if (!(await p.evaluate(() => !!window.axe))) await p.addScriptTag({ path: AXE });
  const v = await p.evaluate(async () => {
    const r = await window.axe.run(document, { runOnly: { type: 'tag', values: ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa', 'best-practice'] } });
    return r.violations.map(v => `${v.id} (${v.impact}): ${v.help} @ ${v.nodes.map(n => n.target.join(' ')).slice(0, 5).join(', ')}`);
  });
  check(v.length === 0, `axe-core finds nothing, ${label}` + (v.length ? ':\n     ' + v.join('\n     ') : ''));
}

// What Chromium hands a screen reader: the accessibility tree, flattened.
async function axTree(p) {
  const cdp = await p.context().newCDPSession(p);
  const { nodes } = await cdp.send('Accessibility.getFullAXTree');
  await cdp.detach();
  return nodes.filter(n => !n.ignored && n.role).map(n => ({
    role: n.role.value, name: n.name ? String(n.name.value || '') : '',
    value: n.value ? n.value.value : undefined,
    props: Object.fromEntries((n.properties || []).map(q => [q.name, q.value ? q.value.value : undefined])) }));
}
const CONTROL_ROLES = ['button', 'textbox', 'combobox', 'slider', 'checkbox', 'link', 'listbox'];
function namedControls(tree, label) {
  const controls = tree.filter(n => CONTROL_ROLES.includes(n.role));
  const nameless = controls.filter(n => !n.name.trim());
  check(controls.length > 0 && nameless.length === 0,
        `every control has a name in the accessibility tree, ${label} (${controls.length} controls` +
        (nameless.length ? `, nameless: ${nameless.map(n => n.role).join(' ')}` : '') + ')');
  return controls;
}
const node = (tree, role, name) => tree.find(n => n.role === role && n.name === name);

async function signIn(p, who) {
  await p.fill('#loginUser', who.name);
  await p.fill('#loginPass', who.password);
  await p.keyboard.press('Enter');
}
// Signed in and connected as that account. (The Account section keeps its
// last text while it is hidden, so that alone does not say it.)
async function signedIn(p, name, timeout = 20000) {
  try {
    await p.waitForFunction(n => document.getElementById('loginSection').hidden && !document.getElementById('accountSection').hidden &&
      new RegExp('Signed in as ' + n + '\\.$').test(document.getElementById('connText').textContent) &&
      new RegExp('^Signed in as ' + n + ',').test(document.getElementById('accountText').textContent), name, { timeout });
    return true;
  } catch (e) { return false; }
}
async function signOut(p) {
  await p.focus('#signOutBtn');
  await p.keyboard.press('Enter');
  try { await p.waitForFunction(() => !document.getElementById('loginSection').hidden && document.getElementById('accountSection').hidden, null, { timeout: 8000 }); return true; }
  catch (e) { return false; }
}

// ---------------------------------------------------------------------------
async function partOpen() {
  let p = await open();
  check(await waitText(p, 'connText', /^Connected to IC-7300\.$/, 20000), `the connection line names the radio ("${await text(p, 'connText')}")`);
  check(await waitText(p, 'freqText', /^\d+\.\d{3,6} MHz$/), `the frequency is text ("${await text(p, 'freqText')}")`);
  const title = await p.title();
  check(/^wfweb - .+ - accessible page$/.test(title), `the tab's title names the radio and the page ("${title}")`);
  const doc = await p.evaluate(() => ({
    lang: document.documentElement.lang, h1: document.querySelectorAll('h1').length,
    h2: [...document.querySelectorAll('section:not([hidden]) > h2')].map(h => h.textContent),
    hiddenH2: [...document.querySelectorAll('section[hidden] > h2')].map(h => h.textContent),
    main: document.querySelectorAll('main').length,
    wide: document.documentElement.scrollWidth - innerWidth }));
  check(doc.lang === 'en' && doc.h1 === 1 && doc.main === 1, `one h1, one main, a language (${JSON.stringify({ lang: doc.lang, h1: doc.h1, main: doc.main })})`);
  check(doc.h2.join('|') === 'Frequency|Mode and filter|Transmit|Audio|Radio levels|Meters|Announcements|Keyboard shortcuts',
        `a heading per section, in order (${doc.h2.join(', ')})`);
  check(doc.hiddenH2.join('|') === 'Sign in|Seat|Account', `the Shared Station sections are not there on an open server (${doc.hiddenH2.join(', ')})`);
  await said(p, /^Connected to/, false);
  await sleep(1500);
  const first = await saidAll(p);
  check(first.join('|') === 'Connected to IC-7300.', `as the page opens the connection is spoken, once, and nothing else (${JSON.stringify(first)})`);
  await shot(p, 'accessible-dark');
  await axe(p, 'open server, dark');

  // ---- the accessibility tree ------------------------------------------------
  let tree = await axTree(p);
  namedControls(tree, 'open server');
  const ptt = node(tree, 'button', 'Transmit');
  check(ptt && String(ptt.props.pressed) === 'false', `Transmit is a toggle button, not pressed (${ptt ? JSON.stringify(ptt.props) : 'missing'})`);
  const pw = node(tree, 'slider', 'RF power');
  // (aria-valuetext is not in what CDP returns for any slider; the attribute is checked below, with the levels.)
  check(pw && typeof pw.value === 'number' && pw.props.valuemin === 0 && pw.props.valuemax === 100, `RF power is a slider from 0 to 100 (${pw ? JSON.stringify({ value: pw.value, ...pw.props }) : 'missing'})`);
  check(!!tree.find(n => n.role === 'combobox' && n.name === 'Mode') && !!tree.find(n => n.role === 'combobox' && n.name === 'Filter') &&
        !!tree.find(n => n.role === 'combobox' && n.name === 'Tuning step'), 'Mode, Filter and Tuning step are named lists');
  check(!!node(tree, 'textbox', 'Go to frequency'), 'the frequency box is named "Go to frequency"');
  check(tree.filter(n => n.role === 'status').length === 1 && tree.filter(n => n.role === 'alert').length >= 1, 'a status line and an alert line are in the tree');
  const regions = tree.filter(n => n.role === 'region').map(n => n.name);
  check(regions.includes('Frequency') && regions.includes('Transmit') && regions.includes('Meters'), `the sections are named regions (${regions.join(', ')})`);

  // ---- keyboard order: the page's own links first, then the frequency box ---
  await p.keyboard.press('Tab');
  const tab1 = await p.evaluate(() => document.activeElement.textContent);
  check(tab1 === 'Go to the standard page', `Tab reaches the way back to the standard page first ("${tab1}")`);
  await p.keyboard.press('Tab'); await p.keyboard.press('Tab');
  check(await focusId(p) === 'freqInput', `then the frequency box (focus on ${await focusId(p)})`);

  // ---- going to a frequency --------------------------------------------------
  async function goTo(typed, hz, spoken) {
    await mark(p);
    await p.fill('#freqInput', typed);
    await p.keyboard.press('Enter');
    const m = await waitSent(p, 'setFrequency');
    const ok = await waitText(p, 'freqText', new RegExp('^' + spoken.replace('.', '\\.') + '$'));
    const heard = await said(p, new RegExp('^' + spoken.replace('.', '\\.') + '$'), false);
    check(m && m.value === hz && ok && heard, `"${typed}" + Enter tunes to ${hz} Hz, shown and spoken as "${spoken}" (sent ${m ? m.value : 'nothing'}, shown "${await text(p, 'freqText')}", said ${JSON.stringify(await saidAll(p))})`);
    check(await p.inputValue('#freqInput') === '', 'the box is empty again for the next one');
  }
  await goTo('21.074', 21074000, '21.074 MHz');
  await goTo('7074', 7074000, '7.074 MHz');
  await goTo('3573 khz', 3573000, '3.573 MHz');
  await goTo('14,0745', 14074500, '14.0745 MHz');
  await goTo('14074000', 14074000, '14.074 MHz');
  check((await waitRest('frequency', j => j.hz === 14074000)).hz === 14074000, 'the radio is where the page says');
  await mark(p);
  await p.fill('#freqInput', 'twenty');
  await p.keyboard.press('Enter');
  const no = await said(p, /not a frequency/, true);
  check(no && (await sent(p, 'setFrequency')).length === 0, `"twenty" is refused in the alert line and nothing is sent ("${no}")`);
  await p.fill('#freqInput', '');

  // ---- tuning by step --------------------------------------------------------
  async function tuneTo(how, hz, act) {
    await mark(p);
    await act();
    const m = await waitSent(p, 'setFrequency');
    check(m && m.value === hz, `${how} goes to ${hz} Hz (sent ${m ? m.value : 'nothing'})`);
    await waitRest('frequency', j => j.hz === hz);
    await waitText(p, 'freqText', /MHz/);
    await p.waitForFunction(hz => window.__said.some(s => !s.urgent && /MHz$/.test(s.text)) || true, hz);
  }
  await goTo('14.0745', 14074500, '14.0745 MHz');
  await tuneTo('Tune up at the 1 kHz step lands on the grid', 14075000, () => p.click('#tuneUpBtn'));
  await goTo('14.0745', 14074500, '14.0745 MHz');
  await tuneTo('Tune down at the 1 kHz step lands on the grid', 14074000, () => p.click('#tuneDownBtn'));
  await p.selectOption('#stepSel', '100');
  await tuneTo('Tune up at the 100 Hz step', 14074100, () => p.click('#tuneUpBtn'));
  await p.selectOption('#stepSel', '1000');
  await waitText(p, 'freqText', /^14\.0741 MHz$/);
  await tuneTo('Alt+Shift+Up arrow', 14075000, () => p.keyboard.press('Alt+Shift+ArrowUp'));
  await waitText(p, 'freqText', /^14\.075 MHz$/);
  await tuneTo('Alt+Shift+Down arrow', 14074000, () => p.keyboard.press('Alt+Shift+ArrowDown'));
  check(await waitText(p, 'freqText', /^14\.074 MHz$/), 'and the text follows');

  // ---- the chords that only speak or move focus ------------------------------
  await sleep(900);
  await mark(p);
  await p.keyboard.press('Alt+Shift+F');
  const where = await said(p, /^14\.074 MHz, [A-Z-]+, VFO A$/, false);
  check(!!where, `Alt+Shift+F says frequency, mode and VFO (${JSON.stringify(await saidAll(p))})`);
  await mark(p);
  await p.keyboard.press('Alt+Shift+S');
  const sm = await said(p, /^S-meter (S[0-9]|S9 plus \d+ dB|no reading)$/, false);
  check(!!sm, `Alt+Shift+S says the S-meter (${JSON.stringify(await saidAll(p))})`);
  await p.evaluate(() => document.activeElement.blur());
  await p.keyboard.press('Alt+Shift+G');
  check(await focusId(p) === 'freqInput', 'Alt+Shift+G puts focus in the frequency box');
  check((await sent(p)).length === 0, `none of those three sent anything (${JSON.stringify(await sent(p))})`);

  // Keys sent by a program can reach Chrome on Windows with an empty `code`.
  await mark(p);
  await p.evaluate(() => document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'F', keyCode: 70, code: '', altKey: true, shiftKey: true, bubbles: true, cancelable: true })));
  check(!!(await said(p, /^14\.074 MHz, [A-Z-]+, VFO A$/, false)), `a chord whose key has no code works too (${JSON.stringify(await saidAll(p))})`);

  // ---- plain keys belong to the screen reader and the browser ---------------
  await p.evaluate(() => document.activeElement.blur());
  await mark(p);
  for (const k of ['Space', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Enter', 't', 'f', 's', 'g', 'h', '1', 'PageUp', 'Home', 'Shift+T', 'Alt+T', 'Control+Shift+T']) await p.keyboard.press(k);
  await sleep(500);
  check((await sent(p)).length === 0, `Space, arrows, Enter, letters and Alt or Shift alone send nothing (${JSON.stringify(await sent(p))})`);
  check((await saidAll(p)).length === 0, `and say nothing (${JSON.stringify(await saidAll(p))})`);
  check((await rest('ptt')).transmitting !== true, 'the radio did not key');
  await p.evaluate(() => scrollTo(0, 0));

  // ---- mode and filter -------------------------------------------------------
  const modes = await p.evaluate(() => [...document.getElementById('modeSel').options].map(o => o.value));
  const mode0 = await p.inputValue('#modeSel');
  check(modes.includes('USB') && modes.includes('LSB') && modes.includes('CW') && modes.includes(mode0), `the mode list is the radio's (${modes.join(' ')}; now ${mode0})`);
  async function toMode(m) {
    await mark(p);
    await p.selectOption('#modeSel', m);
    const c = await waitSent(p, 'setMode');
    const j = await waitRest('mode', j => j.mode === m);
    const heard = await said(p, new RegExp('^Mode ' + m + '$'), false);
    check(c && c.value === m && j.mode === m && heard, `choosing ${m} sets the radio and is spoken (sent ${c ? c.value : 'nothing'}, radio ${j.mode}, said ${JSON.stringify(await saidAll(p))})`);
  }
  await toMode(mode0 === 'LSB' ? 'USB' : 'LSB');
  await toMode('CW');
  const filters = await p.evaluate(() => [...document.getElementById('filterSel').options].map(o => o.textContent));
  check(filters.length >= 3, `the filter list is filled (${filters.join(' ')})`);
  const fil0 = await p.inputValue('#filterSel');
  const fil1 = fil0 === '2' ? '1' : '2';
  await mark(p);
  await p.selectOption('#filterSel', fil1);
  const fc = await waitSent(p, 'setFilter');
  const fj = await waitRest('mode', j => String(j.filter) === fil1);
  const fh = await said(p, /./, false);
  check(fc && String(fc.value) === fil1 && String(fj.filter) === fil1 && fh, `choosing a filter sets the radio and is spoken (sent ${fc ? fc.value : 'nothing'}, radio ${fj.filter}, said "${fh}")`);
  await p.selectOption('#filterSel', fil0);
  await waitRest('mode', j => String(j.filter) === fil0);

  // ---- transmit: in CW the page needs no audio -------------------------------
  await sleep(900);
  await mark(p);
  await p.focus('#pttBtn');
  await p.keyboard.press('Space');
  let k = await waitSent(p, 'setPTT');
  let on = await waitRest('ptt', j => j.transmitting === true);
  let heard = await said(p, /^Transmitting, CW$/, true);
  check(k && k.value === true && on.transmitting === true && heard, `Transmit pressed keys the radio and "Transmitting, CW" is an alert (sent ${JSON.stringify(k)}, radio ${on.transmitting}, said ${JSON.stringify(await saidAll(p))})`);
  check(await attr(p, 'pttBtn', 'aria-pressed') === 'true' && await text(p, 'txState') === 'Transmitting', 'the button reads pressed and the status line Transmitting');
  check(await waitText(p, 'meterText', /^Transmitting, /), `the meter line turns to power ("${await text(p, 'meterText')}")`);
  await shot(p, 'accessible-transmitting');
  await axe(p, 'transmitting');
  await mark(p);
  await p.keyboard.press('Escape');
  k = await waitSent(p, 'setPTT');
  let off = await waitRest('ptt', j => j.transmitting === false);
  heard = await said(p, /^Receiving$/, true);
  check(k && k.value === false && off.transmitting === false && heard, `Escape goes back to receive, spoken as an alert (sent ${JSON.stringify(k)}, radio ${off.transmitting})`);
  check(await attr(p, 'pttBtn', 'aria-pressed') === 'false', 'the button reads not pressed');
  await p.evaluate(() => document.activeElement.blur());
  await mark(p);
  await p.keyboard.press('Alt+Shift+T');
  on = await waitRest('ptt', j => j.transmitting === true);
  await said(p, /^Transmitting, CW$/, true);
  await p.keyboard.press('Alt+Shift+T');
  off = await waitRest('ptt', j => j.transmitting === false);
  const pair = (await sent(p, 'setPTT')).map(m => m.value);
  check(on.transmitting === true && off.transmitting === false && pair.join() === 'true,false', `Alt+Shift+T keys, and again unkeys (sent ${pair.join()})`);
  await said(p, /^Receiving$/, true);

  // Alt+Shift+X, from the frequency box: there a screen reader keeps the first Escape.
  await p.keyboard.press('Alt+Shift+T');
  on = await waitRest('ptt', j => j.transmitting === true);
  await said(p, /^Transmitting, CW$/, true);
  await p.focus('#freqInput');
  await mark(p);
  await p.keyboard.press('Alt+Shift+X');
  off = await waitRest('ptt', j => j.transmitting === false);
  heard = await said(p, /^Receiving$/, true);
  check(on.transmitting === true && off.transmitting === false && heard, `Alt+Shift+X in a text box unkeys, and is spoken (${JSON.stringify(await saidAll(p))})`);
  await mark(p);
  await p.keyboard.press('Alt+Shift+X');
  check(await said(p, /^Nothing to stop\. Receiving\.$/, true) && (await sent(p)).length === 0, 'in receive it says there is nothing to stop, and sends nothing');

  // ---- voice: receive audio and the microphone come first --------------------
  await toMode('USB');
  await sleep(600);
  const audioNote = await text(p, 'audioText');
  check(audioNote === '', `the server offers receive and transmit audio ("${audioNote}")`);
  await mark(p);
  await p.click('#pttBtn');
  let refusal = await said(p, /Turn on Receive audio first/, true);
  check(refusal && (await sent(p, 'setPTT')).length === 0, `Transmit without receive audio is refused in words, nothing sent ("${refusal}")`);
  await mark(p);
  await p.focus('#rxAudioBtn');
  await p.keyboard.press('Enter');
  let c = await waitSent(p, 'enableAudio', m => m.value === true, 6000);
  heard = await said(p, /^Receive audio on$/, false);
  check(c && heard && await attr(p, 'rxAudioBtn', 'aria-pressed') === 'true', `Receive audio starts, is spoken and reads pressed (said ${JSON.stringify(await saidAll(p))})`);
  await mark(p);
  await p.click('#pttBtn');
  refusal = await said(p, /Turn on the Microphone first/, true);
  check(refusal && (await sent(p, 'setPTT')).length === 0, `Transmit without the microphone is refused in words ("${refusal}")`);
  await mark(p);
  await p.focus('#micBtn');
  await p.keyboard.press('Enter');
  c = await waitSent(p, 'enableMic', m => m.value === true, 8000);
  heard = await said(p, /^Microphone on$/, false, 8000);
  check(c && heard && await attr(p, 'micBtn', 'aria-pressed') === 'true', `the microphone starts, is spoken and reads pressed (said ${JSON.stringify(await saidAll(p))})`);
  await p.evaluate(() => { window.__bin = {}; });
  await mark(p);
  await p.click('#pttBtn');
  on = await waitRest('ptt', j => j.transmitting === true);
  await said(p, /^Transmitting$/, true);
  await sleep(600);
  const frames = await p.evaluate(() => window.__bin[3] || 0);
  check(on.transmitting === true && frames > 5, `with both on, Transmit keys and microphone frames go out (${frames} frames of type 0x03)`);
  await mark(p);
  await p.click('#micBtn');
  off = await waitRest('ptt', j => j.transmitting === false);
  const micOff = await waitSent(p, 'enableMic', m => m.value === false);
  heard = await said(p, /^Microphone off$/, false);
  check(off.transmitting === false && micOff && heard, 'switching the microphone off while keyed unkeys first');
  await said(p, /^Receiving$/, true);
  await mark(p);
  await p.click('#rxAudioBtn');
  c = await waitSent(p, 'enableAudio', m => m.value === false);
  heard = await said(p, /^Receive audio off$/, false);
  check(c && heard && await attr(p, 'rxAudioBtn', 'aria-pressed') === 'false', 'Receive audio stops, is spoken and reads not pressed');

  // ---- VFO, copy, swap, split: what is spoken is what the radio reports -------
  // (The page joins what it says within a moment: "Copied B to A. 7.100 MHz".)
  async function vfoKey(id, cmd, re, what) {
    await mark(p);
    await p.focus('#' + id);
    await p.keyboard.press('Enter');
    const m = await waitSent(p, cmd);
    const h = await said(p, re, false, 7000);
    check(m && h, `${what} (sent ${JSON.stringify(m)}, said ${JSON.stringify(await saidAll(p))})`);
    return m;
  }
  await goTo('7.04', 7040000, '7.040 MHz');
  c = await vfoKey('vfoBBtn', 'selectVFO', /\bVFO B\b/, 'VFO B is sent and spoken');
  check(c && c.value === 'B' && await attr(p, 'vfoBBtn', 'aria-pressed') === 'true', 'and its button reads pressed');
  await goTo('7.1', 7100000, '7.100 MHz');
  check(await waitText(p, 'vfoText', /^VFO B\. VFO A is 7\.040 MHz/), `B tunes and A stays ("${await text(p, 'vfoText')}")`);
  await vfoKey('swapBtn', 'swapVFO', /\bSwapped A and B\b/, 'Swap is spoken once the radio shows it');
  await vfoKey('swapBtn', 'swapVFO', /\bSwapped A and B\b/, 'and back');
  await vfoKey('equalBtn', 'equalizeVFO', /\bCopied B to A\b/, 'with B in use, the copy is B to A');
  // A and B are alike now, so the radio's report can show nothing: no wait.
  await mark(p);
  await p.focus('#swapBtn');
  await p.keyboard.press('Enter');
  check(await waitSent(p, 'swapVFO') && await said(p, /A and B have the same frequency/, false, 1500),
        `a swap of two like frequencies is sent and answered at once (said ${JSON.stringify(await saidAll(p))})`);
  await vfoKey('vfoABtn', 'selectVFO', /\bVFO A\b/, 'back to VFO A');
  await goTo('7.04', 7040000, '7.040 MHz');
  check(await waitText(p, 'vfoText', /^VFO A\. VFO B is 7\.100 MHz/), `A tunes and B stays ("${await text(p, 'vfoText')}")`);
  await vfoKey('equalBtn', 'equalizeVFO', /\bCopied A to B\b/, 'with A in use, the copy is A to B');
  c = await vfoKey('splitBtn', 'setSplit', /\bSplit on\b/, 'Split is sent and spoken');
  check(c && c.value === true && await waitText(p, 'vfoText', /Split is on\./) && await attr(p, 'splitBtn', 'aria-pressed') === 'true', `the page follows: "${await text(p, 'vfoText')}"`);
  c = await vfoKey('splitBtn', 'setSplit', /\bSplit off\b/, 'and off again');
  check(c && c.value === false && await attr(p, 'splitBtn', 'aria-pressed') === 'false', 'its button reads not pressed');

  // The same page on a radio whose rig file has no swap and no split.
  const bare = await p.context().newPage();
  let toBare = null;
  await bare.routeWebSocket(/.*/, ws => {
    toBare = ws;
    const server = ws.connectToServer();
    server.onMessage(m => {
      if (typeof m === 'string' && /"type":"rig(Info|Connected)"/.test(m)) m = JSON.stringify({ ...JSON.parse(m), hasSplit: false, hasVfoSwap: false });
      ws.send(m);
    });
  });
  await bare.goto(BASE + 'accessible.html');
  await waitText(bare, 'connText', /^Connected to/, 20000);
  check(await bare.waitForFunction(() => document.getElementById('splitBtn').hidden && document.getElementById('swapBtn').hidden && !document.getElementById('equalBtn').hidden, null, { timeout: 6000 }).then(() => true, () => false),
        'a radio without swap and split is not offered them');
  // The radio connecting again, as a server from before these fields tells it:
  // a message that says nothing about a button leaves it as it is. (They came
  // back here: the server's rigConnected did not carry the fields.)
  await mark(bare);
  toBare.send(JSON.stringify({ type: 'rigConnected', model: 'IC-7300' }));
  check(await said(bare, /Radio connected/, false, 3000) && await hidden(bare, 'splitBtn') && await hidden(bare, 'swapBtn') && !await hidden(bare, 'equalBtn'),
        'and they stay away when the radio connects again without saying');
  toBare.send(JSON.stringify({ type: 'rigConnected', model: 'IC-7300', hasSplit: true, hasVfoSwap: true, hasVfoEqual: false }));
  check(await bare.waitForFunction(() => !document.getElementById('splitBtn').hidden && !document.getElementById('swapBtn').hidden && document.getElementById('equalBtn').hidden, null, { timeout: 3000 }).then(() => true, () => false),
        'another radio connecting brings its own set');
  await bare.close();

  // ---- levels: percent on the page, 0-255 on the wire ------------------------
  for (const [id, cmd, what] of [['rfPower', 'setRfPower', 'rfPower'], ['afGain', 'setAfGain', 'afGain']]) {
    await p.focus('#' + id);
    const before = parseInt(await p.inputValue('#' + id), 10);
    await mark(p);
    const keyName = before >= 100 ? 'ArrowLeft' : 'ArrowRight';
    await p.keyboard.press(keyName);
    const now = parseInt(await p.inputValue('#' + id), 10);
    const m = await waitSent(p, cmd);
    check(m && m.value === Math.round(now / 100 * 255) && Math.abs(now - before) === 1,
          `${id}: an arrow key moves 1 percent (${before} -> ${now}) and sends ${cmd} ${m ? m.value : 'nothing'} of 255`);
    check(await attr(p, id, 'aria-valuetext') === now + ' percent', `${id} reads "${now} percent"`);
    await p.keyboard.press(keyName === 'ArrowRight' ? 'ArrowLeft' : 'ArrowRight');
    await sleep(300);
  }
  await p.focus('#volSlider');
  await mark(p);
  await p.keyboard.press('ArrowLeft');
  await sleep(300);
  check((await sent(p)).length === 0 && await attr(p, 'volSlider', 'aria-valuetext') === '99 percent', 'the browser volume is the browser\'s: nothing goes to the radio');
  await p.keyboard.press('ArrowRight');

  // ---- meters ----------------------------------------------------------------
  const meter = await text(p, 'meterText');
  check(/^S-meter (S[0-9]|S9 plus \d+ dB)$/.test(meter), `the meter is a sentence ("${meter}")`);
  await mark(p);
  await p.focus('#readMeterBtn');
  await p.keyboard.press('Enter');
  check(!!(await said(p, /^S-meter /, false)), 'Read meter speaks it');
  const live = await p.evaluate(() => { const m = document.getElementById('meterText'); return m.getAttribute('aria-live') || m.closest('[aria-live]'); });
  check(!live, 'the meter line itself is not a live region (it would never stop talking)');

  // ---- the announcement switches ---------------------------------------------
  await p.uncheck('#optFreq');
  await mark(p);
  await p.fill('#freqInput', '14.076');
  await p.keyboard.press('Enter');
  check(await said(p, /^Going to 14\.076 MHz$/, false), 'with frequency announcements off, a typed frequency is still confirmed once');
  await waitText(p, 'freqText', /^14\.076 MHz$/);
  await mark(p);
  await p.click('#tuneUpBtn');
  await waitText(p, 'freqText', /^14\.077 MHz$/);
  await sleep(1100);
  check((await saidAll(p)).length === 0, `and tuning is silent (${JSON.stringify(await saidAll(p))})`);
  await p.check('#optFreq');

  check(p.errs.length === 0, `no page errors (${p.errs.join(' | ')})`);
  await p.context().close();

  // ---- light scheme, and a phone ---------------------------------------------
  p = await open({ colorScheme: 'light' });
  await waitText(p, 'connText', /^Connected to/, 20000);
  await shot(p, 'accessible-light');
  await axe(p, 'open server, light');
  await p.context().close();
  p = await open({ viewport: { width: 390, height: 844 } });
  await waitText(p, 'connText', /^Connected to/, 20000);
  const wide = await p.evaluate(() => document.documentElement.scrollWidth - innerWidth);
  check(wide <= 0, `the page fits a 390 px phone without sideways scrolling (${wide} px over)`);
  await shot(p, 'accessible-phone');
  await p.context().close();

  // ---- the three-minute limit, on the page's own clock -----------------------
  p = await open({ clock: true });
  await waitText(p, 'connText', /^Connected to/, 20000);
  await p.selectOption('#modeSel', 'CW');
  await waitRest('mode', j => j.mode === 'CW');
  await sleep(500);
  await mark(p);
  await p.click('#pttBtn');
  on = await waitRest('ptt', j => j.transmitting === true);
  await said(p, /^Transmitting, CW$/, true);
  await p.clock.fastForward(179000);
  await sleep(600);
  const still = await rest('ptt');
  await p.clock.fastForward(2000);
  off = await waitRest('ptt', j => j.transmitting === false);
  const limit = await said(p, /Transmit time limit reached/, true);
  check(on.transmitting === true && still.transmitting === true && off.transmitting === false && limit,
        `Transmit stops by itself at three minutes, and says so (keyed ${on.transmitting}, at 2:59 ${still.transmitting}, after ${off.transmitting}, "${limit}")`);
  await p.selectOption('#modeSel', mode0);
  await waitRest('mode', j => j.mode === mode0);
  await p.context().close();

  // ---- leaving the page keyed ------------------------------------------------
  p = await open();
  await waitText(p, 'connText', /^Connected to/, 20000);
  await p.selectOption('#modeSel', 'CW');
  await waitRest('mode', j => j.mode === 'CW');
  await sleep(500);
  await p.click('#pttBtn');
  on = await waitRest('ptt', j => j.transmitting === true);
  await p.goto(BASE + 'accessible.html');
  off = await waitRest('ptt', j => j.transmitting === false, 8000);
  check(on.transmitting === true && off.transmitting === false, 'a page left while keyed unkeys the radio');
  await waitText(p, 'connText', /^Connected to/, 20000);
  await p.selectOption('#modeSel', mode0);
  await waitRest('mode', j => j.mode === mode0);
  await p.context().close();
}

// ---------------------------------------------------------------------------
async function partShared() {
  const op1 = account('OP1'), op2 = account('OP2'), lis = account('LIS');
  const p = await open();

  // ---- the server asks for a sign-in -----------------------------------------
  await p.waitForFunction(() => !document.getElementById('loginSection').hidden, null, { timeout: 20000 });
  check(await focusId(p) === 'loginUser', `the sign-in form comes up with focus in User name (focus on ${await focusId(p)})`);
  check((await text(p, 'loginReason')).length > 0 && await hidden(p, 'loginCancelBtn') && await hidden(p, 'loginSetupNote'),
        `it says why ("${await text(p, 'loginReason')}"), with no Cancel and no setup note`);
  await shot(p, 'accessible-sign-in');
  await axe(p, 'sign-in form');
  namedControls(await axTree(p), 'sign-in form');
  await signIn(p, { name: op1.name, password: 'not-the-password' });
  check(await waitText(p, 'loginError', /./) && await p.evaluate(() => document.getElementById('loginError').getAttribute('role')) === 'alert',
        `a wrong password is said in the form's alert line ("${await text(p, 'loginError')}")`);
  check(!(await hidden(p, 'loginSection')), 'and the form stays');
  check(await text(p, 'connText') === 'Not connected to the server. Sign in to connect.', `the connection line above it does not promise a retry ("${await text(p, 'connText')}")`);

  // ---- signing in ------------------------------------------------------------
  await mark(p);
  await signIn(p, op1);
  check(!!(await said(p, /^Signed in/, false)), `"Signed in" is spoken (${JSON.stringify(await saidAll(p))})`);
  check(await focusId(p) === 'freqHead' && await hidden(p, 'loginSection'), `the form goes and focus lands on the Frequency heading (focus on ${await focusId(p)})`);
  check(await signedIn(p, op1.name), `the connection line names the account ("${await text(p, 'connText')}")`);
  check(/^Signed in as \w+, operate\.$/.test(await text(p, 'accountText')), `and so does the Account section, with the role ("${await text(p, 'accountText')}")`);
  const lost = (await saidAll(p)).filter(s => /lost|again/i.test(s));
  check(lost.length === 0, `the new socket is not announced as a lost connection (${JSON.stringify(lost)})`);

  // ---- the seat --------------------------------------------------------------
  check(await waitText(p, 'seatText', /^Nobody has the seat\.$/), `the Seat section says the seat is free ("${await text(p, 'seatText')}")`);
  await waitText(p, 'freqText', /MHz$/, 20000);
  await sleep(900);
  await mark(p);
  await p.click('#tuneUpBtn');
  const first = await said(p, /Take the seat first, in the Seat section/, true);
  check(first && (await sent(p, 'setFrequency')).length === 0, `tuning without the seat is refused in words, nothing sent ("${first}")`);
  await mark(p);
  await p.click('#pttBtn');
  const firstTx = await said(p, /^Take the seat first, in the Seat section\.$/, true);
  check(firstTx && (await sent(p, 'setPTT')).length === 0, `and Transmit says the same, not "turn on the audio" (${JSON.stringify(await saidAll(p))})`);
  await mark(p);
  await p.focus('#seatButtons button');
  await p.keyboard.press('Enter');
  check(!!(await waitSent(p, 'seatTake')) && await waitText(p, 'seatText', /^You have the seat\.$/), `Take the seat takes it ("${await text(p, 'seatText')}")`);
  check(!!(await said(p, /^You have the seat\.$/, false)), 'and it is spoken');
  check(await focusId(p) === 'seatRelease', `focus stays in the Seat section, on Release the seat (focus on ${await focusId(p)})`);
  await shot(p, 'accessible-seat');
  await axe(p, 'signed in, with the seat');
  namedControls(await axTree(p), 'signed in, with the seat');
  const f0 = await text(p, 'freqText');
  await mark(p);
  await p.click('#tuneUpBtn');
  check(!!(await waitSent(p, 'setFrequency')) && await p.waitForFunction(f => document.getElementById('freqText').textContent !== f, f0).then(() => true, () => false),
        `with the seat, tuning works (${f0} -> ${await text(p, 'freqText')})`);
  await p.click('#tuneDownBtn');
  await waitText(p, 'freqText', new RegExp('^' + f0.replace('.', '\\.') + '$'));

  // ---- a second operator asks for it -----------------------------------------
  const q = await open();
  await q.waitForFunction(() => !document.getElementById('loginSection').hidden, null, { timeout: 20000 });
  await signIn(q, op2);
  await signedIn(q, op2.name);
  check(await waitText(q, 'seatText', new RegExp('^' + op1.name + ' has the seat\\.$'), 20000), `the second operator is told who has the seat ("${await text(q, 'seatText')}")`);
  await waitText(q, 'freqText', /MHz$/, 20000);
  await mark(q);
  await q.click('#tuneUpBtn');
  const whose = await said(q, new RegExp('^' + op1.name + ' has the seat\\. Use Ask for the seat'), true);
  check(whose && (await sent(q, 'setFrequency')).length === 0, `their tuning is refused with the holder's name ("${whose}")`);
  await mark(p);
  await q.focus('#seatButtons button');
  await q.keyboard.press('Enter');
  check(await waitText(q, 'seatText', new RegExp('^You asked ' + op1.name + ' for the seat\\.$')), `Ask for the seat: "${await text(q, 'seatText')}"`);
  check(await focusId(q) === 'seatCancel', `focus moves to Withdraw the request (focus on ${await focusId(q)})`);
  check(await waitText(p, 'seatText', new RegExp(op2.name + ' asks for the seat\\.$')) && await said(p, new RegExp(op2.name + ' asks for the seat'), false),
        `the holder is told, in the text and aloud ("${await text(p, 'seatText')}")`);
  const offered = await p.evaluate(() => [...document.querySelectorAll('#seatButtons button')].map(b => b.textContent));
  check(offered.join('|') === 'Release the seat|Hand over|Decline', `with Hand over and Decline to answer (${offered.join(', ')})`);
  await mark(p); await mark(q);
  await p.click('#seatButtons button[data-key="seatHandover:true"]');
  check(await waitText(q, 'seatText', /^You have the seat\.$/) && await said(q, /^You have the seat\.$/, false), `Hand over gives it: the second operator hears "You have the seat." ("${await text(q, 'seatText')}")`);
  check(await waitText(p, 'seatText', new RegExp('^' + op2.name + ' has the seat\\.$')), `and the first reads "${await text(p, 'seatText')}"`);
  check(await p.evaluate(() => document.activeElement !== document.body), `the first operator's focus is not dropped on the page body (focus on ${await focusId(p)})`);
  await q.click('#seatButtons button[data-key="seatRelease"]');
  check(await waitText(q, 'seatText', /^Nobody has the seat\.$/) && await waitText(p, 'seatText', /^Nobody has the seat\.$/), 'Release the seat frees it for both');
  await q.context().close();

  // ---- change password -------------------------------------------------------
  await p.focus('#pwOpenBtn');
  await p.keyboard.press('Enter');
  check(!(await hidden(p, 'pwForm')) && await attr(p, 'pwOpenBtn', 'aria-expanded') === 'true' && await focusId(p) === 'pwCurrent',
        `Change password opens its form, reads expanded, focus in Current password (focus on ${await focusId(p)})`);
  await axe(p, 'change password form');
  const newPw = op1.password + '-new';
  async function tryPw(cur, next, again) {
    await p.fill('#pwCurrent', cur); await p.fill('#pwNew', next); await p.fill('#pwRepeat', again);
    await p.keyboard.press('Enter');
  }
  await tryPw(op1.password, 'short', 'short');
  check(await waitText(p, 'pwError', /at least 8 characters/) && await focusId(p) === 'pwNew', `a short password is refused in the alert line, focus on the field ("${await text(p, 'pwError')}")`);
  await tryPw(op1.password, newPw, newPw + 'x');
  check(await waitText(p, 'pwError', /two new passwords are different/) && await focusId(p) === 'pwRepeat', `two different ones too ("${await text(p, 'pwError')}")`);
  await tryPw('not-the-password', newPw, newPw);
  check(await waitText(p, 'pwError', /current password is wrong/) && await focusId(p) === 'pwCurrent', `and a wrong current password ("${await text(p, 'pwError')}")`);
  await mark(p);
  await tryPw(op1.password, newPw, newPw);
  const changed = await said(p, /^Password changed/, true);
  check(changed && await hidden(p, 'pwForm') && await focusId(p) === 'pwOpenBtn' && await attr(p, 'pwOpenBtn', 'aria-expanded') === 'false',
        `the right one is changed, said, the form closes and focus is back on Change password ("${changed}")`);

  // ---- sign out, and in again with the new password --------------------------
  await mark(p);
  check(await signOut(p) && await said(p, /^Signed out$/, true), `Sign out is spoken and the sign-in form is back (${JSON.stringify(await saidAll(p))})`);
  check(await text(p, 'loginReason') === 'You are signed out.' && await focusId(p) === 'loginUser' && await hidden(p, 'accountSection'),
        `it says "${await text(p, 'loginReason')}", focus in User name, the Account section gone`);
  await signIn(p, { name: op1.name, password: newPw });
  check(await signedIn(p, op1.name), 'the new password signs in');
  await signOut(p);

  // ---- a listener ------------------------------------------------------------
  await signIn(p, lis);
  check(await signedIn(p, lis.name), `a second account signs in on the same page ("${await text(p, 'connText')}")`);
  check(await waitText(p, 'seatText', /Your account can listen but not operate\.$/, 20000), `a listen account is told what it is ("${await text(p, 'seatText')}")`);
  check(await p.evaluate(() => document.querySelectorAll('#seatButtons button').length) === 0, 'and is offered no seat button');
  await waitText(p, 'freqText', /MHz$/, 20000);
  await mark(p);
  await p.click('#tuneUpBtn');
  const cannot = await said(p, /^Your account cannot do that: control access is needed$/, true);
  check(cannot && (await sent(p, 'setFrequency')).length === 0, `tuning is refused with the level it needs ("${cannot}")`);
  await mark(p);
  await p.click('#pttBtn');
  const cannotTx = await said(p, /^Your account cannot do that: operate access is needed$/, true);
  check(cannotTx && (await sent(p, 'setPTT')).length === 0, `and so is Transmit, at once (${JSON.stringify(await saidAll(p))})`);
  await mark(p);
  await p.evaluate(() => { window.__gum = 0; const g = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices); navigator.mediaDevices.getUserMedia = c => { window.__gum++; return g(c); }; });
  await p.click('#micBtn');
  const cannotMic = await said(p, /^Your account cannot do that: operate access is needed$/, true);
  check(cannotMic && await p.evaluate(() => window.__gum) === 0 && await attr(p, 'micBtn', 'aria-pressed') === 'false',
        `the Microphone button says so without asking the browser for the microphone (${JSON.stringify(await saidAll(p))})`);
  await axe(p, 'a listen account');
  check(p.errs.length === 0, `no page errors (${p.errs.join(' | ')})`);
  await signOut(p);
  await p.context().close();
}

// ---------------------------------------------------------------------------
async function partVisitor() {
  const op = account('OP2');
  const p = await open();
  check(await waitText(p, 'accountText', /^You are a visitor: you can listen, but not operate\. Sign in to do more\.$/, 20000),
        `a visitor is let in and told what they are ("${await text(p, 'accountText')}")`);
  check(await hidden(p, 'loginSection') && !(await hidden(p, 'visitorButtons')) && await hidden(p, 'memberButtons'), 'no sign-in form in the way; a Sign in button, no Change password or Sign out');
  check(await waitText(p, 'freqText', /MHz$/, 20000), `the visitor reads the frequency ("${await text(p, 'freqText')}")`);
  await mark(p);
  await p.click('#tuneUpBtn');
  const cannot = await said(p, /^Your account cannot do that: /, true);
  check(cannot && (await sent(p, 'setFrequency')).length === 0, `tuning is refused in words ("${cannot}")`);
  await shot(p, 'accessible-visitor');
  await axe(p, 'a visitor');
  namedControls(await axTree(p), 'a visitor');

  await p.focus('#signInBtn');
  await p.keyboard.press('Enter');
  check(!(await hidden(p, 'loginSection')) && !(await hidden(p, 'loginCancelBtn')) && await focusId(p) === 'loginUser', 'Sign in opens the form, this time with Cancel');
  await p.click('#loginCancelBtn');
  check(await hidden(p, 'loginSection') && await focusId(p) === 'signInBtn', `Cancel puts it away and focus back on Sign in (focus on ${await focusId(p)})`);
  await p.keyboard.press('Enter');
  await mark(p);
  await signIn(p, op);
  check(await signedIn(p, op.name), `signing in from there makes the visitor a member ("${await text(p, 'accountText')}")`);
  await sleep(1500);
  const all = await saidAll(p);
  check(all.some(s => /^Signed in/.test(s)) && !all.some(s => /lost|again/i.test(s)), `"Signed in" is spoken; the socket swap is not a lost connection (${JSON.stringify(all)})`);
  check(!(await hidden(p, 'memberButtons')) && await hidden(p, 'visitorButtons'), 'Change password and Sign out take the place of Sign in');
  check(p.errs.length === 0, `no page errors (${p.errs.join(' | ')})`);
  await signOut(p);
  await p.context().close();
}

try {
  if (PART === 'open') await partOpen();
  else if (PART === 'shared') await partShared();
  else if (PART === 'visitor') await partVisitor();
  else { console.log('FAIL unknown part ' + PART); fails++; }
} catch (e) {
  console.log('FAIL exception: ' + (e && e.stack || e));
  fails++;
} finally {
  await browser.close();
}
console.log(fails ? `${fails} FAILED` : 'all passed');
process.exit(fails ? 1 : 0);
