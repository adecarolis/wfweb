// The JTTY bar on the Server page, against the IC-7300 mock (never a real
// radio): WFWEB_JTTY_URL=https://host:port/ node tests/jtty_server_browser.mjs
//
// What the two-rig test on the Standalone pages cannot show: that the server
// serves the modem and the bar (web.qrc), that the bar's commands go out over
// the WebSocket in the right order (the rig to USB, enableMic before the
// first audio, the key flagged digital, tagged 0x03 frames, the unkey), and
// that the close button puts the rig's mode back. The mock loops no audio,
// so what the page decodes is an over of its own synthesizer fed to the bar.
//
// Needs playwright-core and a Chromium. Run through tests/test_jtty.py.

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

let fails = 0;
function check(ok, msg) { console.log((ok ? 'PASS ' : 'FAIL ') + msg); if (!ok) fails++; }
const URL0 = process.env.WFWEB_JTTY_URL || '';
if (!URL0) { console.error('WFWEB_JTTY_URL is not set'); process.exit(2); }

const browser = await chromium.launch({ executablePath: found.chrome, args: ['--autoplay-policy=no-user-gesture-required'] });
try {
  const ctx = await browser.newContext({ viewport: { width: 1400, height: 900 }, ignoreHTTPSErrors: true });
  const page = await ctx.newPage();
  page.on('pageerror', (e) => { console.log('pageerror: ' + e.message); fails++; });
  page.on('dialog', (d) => { console.log('a modal dialog: ' + d.message()); fails++; d.dismiss(); });
  // every 0x03 frame the page sends, by its tag byte
  const tx = { tagged: 0, plain: 0 };
  page.on('websocket', (ws) => ws.on('framesent', (f) => {
    if (typeof f.payload === 'string') return;
    if (f.payload[0] === 0x03) { if (f.payload[1] === 0x01) tx.tagged++; else tx.plain++; }
  }));
  const J = (fn, arg) => page.evaluate(fn, arg);

  await page.goto(URL0);
  await J(() => { for (const k of Object.keys(localStorage)) if (/^wfJtty/.test(k)) localStorage.removeItem(k); });
  await page.goto(URL0);
  await page.click('#startBtn');
  await page.waitForFunction(() => window.currentFreq > 0 && !!window.currentMode && typeof window.toggleJttyBar === 'function', null, { timeout: 30000 });
  await J(() => {
    window.__cmds = [];
    const orig = window.send;
    window.send = function (obj) { const r = orig.apply(this, arguments); window.__cmds.push(Object.assign({ _sent: r !== false }, JSON.parse(JSON.stringify(obj)))); return r; };
    window.App.callsign.set('K1FM');
    send({ cmd: 'setFrequency', value: 14090000 });
    setMode('LSB');
  });
  await page.waitForFunction(() => window.currentMode === 'LSB' && window.currentFreq === 14090000, null, { timeout: 15000 });

  // ---- the server serves the bar and the modem; the rig goes to USB ------------------------
  await J(() => window.toggleJttyBar());
  await page.waitForFunction(() => window.JttyPanel.visible() && window.JttyPanel.state.ready && window.JttyPanel.state.codec, null, { timeout: 30000 }).catch(() => {});
  check(await J(() => !!(window.JttyPanel.state.ready && window.JttyPanel.state.codec)), 'the server page loads the modem and the decoder worker');
  await page.waitForFunction(() => window.currentMode === 'USB', null, { timeout: 15000 }).catch(() => {});
  check(await J(() => window.currentMode === 'USB'), 'the rig reports USB');
  check((await J(() => document.getElementById('modeBtn').textContent)) === 'JTTY - USB', 'the mode tile reads JTTY - USB');
  check(await J(() => window.defaultLogMode() === 'JTTY'), 'the log would say JTTY');

  // ---- an over of the page's own synthesizer, fed as received audio ------------------------------
  await J(async () => {
    const m = await import('/jtty.mjs');
    const over = m.renderOver(window.JttyPanel.state.codec, 'CQ W1AW CQ', 1200, 0.3).audio;
    const rate = window.audioSampleRate || 48000, k = rate / 12000;
    const n = Math.floor(over.length * k), lead = Math.round(rate * 0.5), tail = Math.round(rate * 5);
    const x = new Int16Array(lead + n + tail);
    for (let i = 0; i < x.length; i++) x[i] = Math.round((Math.random() - 0.5) * 60);
    for (let i = 0; i < n; i++) {                        // linear interpolation: the tones are far below Nyquist
      const p = i / k, j = Math.floor(p), a = over[j] || 0, b = over[j + 1] || 0;
      x[lead + i] += Math.round((a + (b - a) * (p - j)) * 20000);
    }
    const step = Math.round(rate / 10);
    for (let o = 0; o < x.length; o += step) window.JttyPanel.feedRx(x.subarray(o, Math.min(x.length, o + step)));
  });
  await page.waitForFunction(() => window.JttyPanel.state.lines.some(l => l.kind === 'rx' && /CQ W1AW CQ/.test(l.text)), null, { timeout: 30000 }).catch(() => {});
  const heard = await J(() => window.JttyPanel.state.lines.filter(l => l.kind === 'rx').map(l => ({ text: l.text, freq: Math.round(l.freq) })));
  check(heard.some(l => /CQ W1AW CQ/.test(l.text) && Math.abs(l.freq - 1200) <= 3), 'a CQ at 1200 Hz in the received audio is a row: ' + JSON.stringify(heard));
  check(await J(() => Array.from(document.querySelectorAll('#jttySigs *')).some(el => el.textContent === 'W1AW')), 'with the call over its signal on the strip');

  // ---- the CQ key: what goes to the server, in order --------------------------------------------------
  await J(() => { window.__cmds.length = 0; });
  await page.click('#jttyMacro1');
  await page.waitForFunction(() => window.JttyPanel.state.txBusy, null, { timeout: 10000 }).catch(() => {});
  await page.waitForFunction(() => !window.JttyPanel.state.txBusy && window.__cmds.some(c => c.cmd === 'setPTT' && c.value === false), null, { timeout: 30000 }).catch(() => {});
  const cmds = await J(() => window.__cmds.slice());
  const at = (pred) => cmds.findIndex(pred);
  const mic = at(c => c.cmd === 'enableMic' && c.value === true), key = at(c => c.cmd === 'setPTT' && c.value === true), unkey = at(c => c.cmd === 'setPTT' && c.value === false);
  check(cmds.every(c => c._sent), 'nothing the bar sent was refused by the page');
  check(mic >= 0 && key > mic, 'enableMic goes out before the key');
  check(key >= 0 && cmds[key].digital === true, 'the key is flagged digital (COMP and the TX filter are held)');
  check(unkey > key, 'and the over ends with the unkey');
  // CQ K1FM CQ is one frame: 1.888 s at 12 kHz
  check(tx.tagged >= 10 && tx.plain === 0, 'the audio went out as modem-tagged 0x03 frames (' + tx.tagged + ' tagged, ' + tx.plain + ' untagged)');
  const last = await J(() => window.JttyPanel.state.lastOver);
  check(last && last.frames === 1 && !last.aborted, 'one frame, run to its end');
  const rest = await (await ctx.request.get(URL0.replace(/\/$/, '') + '/api/v1/radio/ptt')).json().catch(() => null);
  check(rest && (rest.ptt === false || rest.value === false || rest.transmitting === false), 'the rig is back on receive: ' + JSON.stringify(rest));

  // ---- the close button puts the mode back ---------------------------------------------------------------
  await page.click('#jttyCloseBtn');
  await page.waitForFunction(() => window.currentMode === 'LSB', null, { timeout: 15000 }).catch(() => {});
  check(await J(() => !window.JttyPanel.open() && window.currentMode === 'LSB'), 'the close button puts the rig back on LSB');
} catch (e) {
  console.log('FAIL exception: ' + (e && e.stack || e)); fails++;
} finally {
  await browser.close();
}
console.log(fails ? `\n${fails} check(s) FAILED` : '\nall passed');
process.exit(fails ? 1 : 0);
