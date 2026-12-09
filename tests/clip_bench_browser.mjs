// The clip bench of the contest keyer in a real browser: Standalone build on
// the virtual rig, Chromium's fake microphone playing a file (a 700 Hz "word"
// of 350 ms every two seconds), never a real radio.
//
// What the first recorder got wrong is what is checked: the microphone is
// opened once for a whole sitting and given back at its end, the receiver is
// silent meanwhile and back after, a take ends by itself and its cut can be
// moved by key, SAVE stores what is between the handles, Space on the bench
// plays and never keys the rig.  Then word clips: K1FM, CQ and CONTEST
// recorded or imported, and F1 goes on the air as those recordings with no
// voice model at all (the model's host is blocked for the whole test).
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

function wav(rate, parts) {            // parts: [ms, hz, amp]
  const pcm = [];
  for (const [ms, hz, amp] of parts) { const n = Math.round(ms * rate / 1000); for (let i = 0; i < n; i++) pcm.push(hz ? Math.round(32767 * amp * Math.sin(2 * Math.PI * hz * i / rate)) : 0); }
  const b = Buffer.alloc(44 + pcm.length * 2);
  b.write('RIFF', 0); b.writeUInt32LE(36 + pcm.length * 2, 4); b.write('WAVEfmt ', 8); b.writeUInt32LE(16, 16); b.writeUInt16LE(1, 20); b.writeUInt16LE(1, 22);
  b.writeUInt32LE(rate, 24); b.writeUInt32LE(rate * 2, 28); b.writeUInt16LE(2, 32); b.writeUInt16LE(16, 34); b.write('data', 36); b.writeUInt32LE(pcm.length * 2, 40);
  pcm.forEach((v, i) => b.writeInt16LE(v, 44 + i * 2));
  return b;
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wfweb-bench-'));
const micFile = path.join(tmp, 'mic.wav');
fs.writeFileSync(micFile, wav(48000, [[300, 0, 0], [350, 700, 0.5], [1350, 0, 0]]));       // the "word", every 2 s
const importFile = path.join(tmp, 'contest.wav');
fs.writeFileSync(importFile, wav(44100, [[200, 0, 0], [500, 500, 0.4], [300, 0, 0]]));

const dist = fs.mkdtempSync(path.join(os.tmpdir(), 'wfweb-bench-dist-'));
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
const BASE = `http://127.0.0.1:${server.address().port}/?virtual=1&id=1`;

const browser = await chromium.launch({ executablePath: found.chrome, args: ['--autoplay-policy=no-user-gesture-required',
  '--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream', '--use-file-for-fake-audio-capture=' + micFile] });
const ctx = await browser.newContext({ viewport: { width: 1400, height: 950 }, permissions: ['microphone'] });
// the voice models' host is out of reach: nothing here may need a voice
await ctx.route(/huggingface\.co/, r => r.abort());
await ctx.addInitScript(() => {
  window.__gum = 0; window.__stops = 0;
  const md = navigator.mediaDevices, orig = md.getUserMedia.bind(md);
  md.getUserMedia = async (c) => {
    window.__gum++;
    const s = await orig(c);
    for (const t of s.getTracks()) { const stop = t.stop.bind(t); t.stop = () => { window.__stops++; stop(); }; }
    return s;
  };
});
const page = await ctx.newPage();
const errs = [];
page.on('pageerror', e => errs.push(String(e)));
page.on('dialog', d => { errs.push('a modal dialog: ' + d.message()); d.dismiss(); });

const visible = (sel) => page.evaluate((s) => { const el = document.querySelector(s); if (!el) return false; const r = el.getBoundingClientRect(); return !el.hidden && getComputedStyle(el).display !== 'none' && r.width > 0 && r.height > 0; }, sel);
const settle = (ms) => page.waitForTimeout(ms || 250);
const bench = () => page.evaluate(() => window.contestClipBenchState());
const rx = () => page.evaluate(() => ({ held: window.rxHeld, gain: window.audioGainNode ? window.audioGainNode.gain.value : null, want: typeof rxVolumeGain === 'function' ? rxVolumeGain() : null }));
const tile = (key) => page.evaluate((k) => { const t = document.querySelector('.contest-clip[data-key="' + k + '"]'); return t ? { cls: t.className, meta: t.querySelector('.contest-clip-meta').textContent } : null; }, key);
// One take with the fake microphone: REC, and wait for it to end by itself.
async function take() {
  await page.click('#contestClipBench [data-act="rec"]');
  await page.waitForFunction(() => { const s = window.contestClipBenchState(); return s && s.recording; }, null, { timeout: 8000 });
  await page.waitForFunction(() => { const s = window.contestClipBenchState(); return s && !s.recording && s.takeMs > 0; }, null, { timeout: 9000 });
  return bench();
}

try {
  await page.goto(BASE);
  await page.click('#startBtn');
  await page.waitForFunction(() => typeof window.toggleContestBar === 'function' && window.currentMode && document.getElementById('contestLogSel'), null, { timeout: 30000 });
  await page.evaluate(() => { window.App.callsign.set('K1FM'); send({ cmd: 'setFrequency', value: 1850000 }); setMode('LSB'); });
  await page.waitForFunction(() => window.currentMode === 'LSB', null, { timeout: 10000 });

  // a contest, its Entry window, SETUP > CLIPS
  await page.evaluate(() => window.toggleContestBar());
  await settle();
  await page.selectOption('#contestLogSel', '+');
  await settle();
  await page.fill('#contestSfFind', '160 arrl');
  await page.fill('#contestSfSent input[data-sent="section"]', 'ct');
  await page.fill('#contestSfName', 'Clip bench');
  await page.click('#contestSfSave');
  await page.waitForFunction(() => !document.getElementById('contestSessionForm').classList.contains('visible'), null, { timeout: 5000 });
  await page.click('#contestLogEntryBtn');
  await settle(400);
  check(await visible('#contestBar'), 'the Entry window is open on a phone mode');
  await page.click('#contestSetupBtn');
  await page.click('#contestEdTabClips');
  await settle();
  check(await visible('#contestClipBench') && await visible('#contestWordNew') && (await page.$$('#contestClipGrid .contest-clip')).length === 52, 'CLIPS: the bench, the WORDS row and the 52 letter tiles');
  let st = await bench();
  const rx0 = await rx();
  const gum0 = await page.evaluate(() => window.__gum), stops0 = await page.evaluate(() => window.__stops);
  check(st && !st.session && !st.mic && rx0.held === false, 'nothing is open before the first REC: no audio session, no microphone, RX as it was');
  check(await page.evaluate(() => document.querySelector('#contestClipBench [data-act="rec"]').disabled), 'REC waits for a word to be picked');

  // ---- a word clip, recorded ---------------------------------------------------------
  await page.fill('#contestWordNew', 'k1fm');
  await page.keyboard.press('Enter');
  await settle();
  st = await bench();
  check(st.key === 'K1FM' && /word/.test((await tile('K1FM')).cls) && /selected/.test((await tile('K1FM')).cls) && /not recorded/.test((await tile('K1FM')).meta), 'ADD WORD puts K1FM on the bench and among the tiles, not recorded yet');
  check((await page.textContent('.clip-bench-word')) === 'K1FM' && /REC/.test(await page.textContent('.clip-bench-empty')), 'the bench names it and says what to do');

  st = await take();
  check(st.found && st.dirty && (st.endMs - st.startMs) >= 90 && (st.endMs - st.startMs) <= 470, 'the take ended by itself and the word was found in it: ' + st.startMs + '..' + st.endMs + ' of ' + st.takeMs + ' ms');
  check(st.session && st.mic, 'the audio session and the microphone are open');
  const rx1 = await rx();
  check(rx1.held === true && (rx1.gain === null || rx1.gain < 0.01), 'RX is held silent while the bench has the microphone (gain ' + rx1.gain + ')');
  check(await visible('.clip-bench-rx') && /RX MUTED/.test(await page.textContent('.clip-bench-rx')), 'and the bench says so');
  await shot(page, 'clip-bench-take');

  // wait for the gap after the word, so the next takes hold one whole word each
  const quiet = () => page.waitForFunction(() => { const s = window.contestClipBenchState(); window.__q = s.levelDb < -60 ? (window.__q || 0) + 1 : 0; return window.__q > 12; }, null, { timeout: 5000, polling: 50 });

  // ---- the cut is the operator's: keys move the handles --------------------------------
  await page.evaluate(() => document.getElementById('contestClipBench').focus());
  const before = await bench();
  await page.keyboard.press('e');
  for (let i = 0; i < 4; i++) await page.keyboard.press('ArrowLeft');
  await page.keyboard.press('s');
  await page.keyboard.press('Shift+ArrowRight');
  st = await bench();
  check(Math.abs((before.endMs - st.endMs) - 20) <= 1 && Math.abs((st.startMs - before.startMs) - 25) <= 1, 'E and four ← pull the end in by 20 ms, S and Shift+→ push the start by 25: ' + st.startMs + '..' + st.endMs);
  // the keys rested: the bench played the edge that moved.  Space while it plays stops it.
  await page.waitForFunction(() => window.contestClipBenchState().playing, null, { timeout: 2000 });
  await page.keyboard.press('Space');
  const stopped = !(await bench()).playing;
  await page.keyboard.press('Space');
  await settle(60);
  const playing = (await bench()).playing, keyed = await page.evaluate(() => !!window.isTransmitting);
  check(stopped && playing && !keyed, 'the moved edge is played once the keys rest; Space stops it, Space plays the selection, and neither keys the rig (stopped ' + stopped + ', playing ' + playing + ', keyed ' + keyed + ')');
  await settle(600);
  const wantMs = st.endMs - st.startMs;
  await page.keyboard.press('Enter');
  await page.waitForFunction(() => { const s = window.contestClipBenchState(); return s && !s.dirty; }, null, { timeout: 5000 });
  st = await bench();
  const t1 = await tile('K1FM');
  check(Math.abs(st.takeMs - wantMs) <= 2 && /mic/.test(t1.cls) && new RegExp('mic . ' + st.takeMs + ' ms').test(t1.meta), 'Enter stores what was between the handles: ' + st.takeMs + ' ms (' + wantMs + ' selected), tile "' + t1.meta + '"');
  check(/saved/.test(await page.textContent('.clip-bench-status')) && await page.evaluate(() => document.querySelector('#contestClipBench [data-act="save"]').disabled), 'saved, and nothing left to save');

  // ---- two more takes: nothing opens or closes between them ------------------------------
  await page.fill('#contestWordNew', 'cq');
  await page.click('#contestWordAdd');
  await quiet();
  st = await take();
  check(st.key === 'CQ' && st.found && Math.abs((st.endMs - st.startMs) - 395) <= 70, 'a second take, a whole word this time: ' + (st.endMs - st.startMs) + ' ms between the handles (350 + the margins)');
  await page.keyboard.press('Enter');
  await page.waitForFunction(() => !window.contestClipBenchState().dirty, null, { timeout: 5000 });
  // SAVE goes to the next word, and straight into its take
  await page.click('.contest-clip[data-key="Y"]');
  await settle();
  await page.check('.clip-bench-next input');
  await quiet();
  st = await take();
  check(st.key === 'Y' && st.found, 'a letter on the bench: Yankee recorded');
  await page.evaluate(() => document.getElementById('contestClipBench').focus());
  await page.keyboard.press('Enter');
  await page.waitForFunction(() => { const s = window.contestClipBenchState(); return s.key === 'Z' && s.recording; }, null, { timeout: 5000 });
  check(/mic/.test((await tile('Y')).cls), 'with "SAVE goes to the next word", Enter saved Yankee and is already recording the next (Zulu)');
  await page.keyboard.press('r');
  await page.waitForFunction(() => !window.contestClipBenchState().recording, null, { timeout: 3000 });
  await page.uncheck('.clip-bench-next input');
  const counts = await page.evaluate(() => ({ gum: window.__gum, stops: window.__stops }));
  st = await bench();
  check(counts.gum - gum0 <= 1 && st.micOpens <= 1 && counts.stops === stops0, 'four takes, the microphone opened ' + (counts.gum - gum0) + ' time(s) and never closed between them');

  // ---- IMPORT: a file in place of a take ------------------------------------------------
  await page.fill('#contestWordNew', 'contest');
  await page.click('#contestWordAdd');
  await settle();
  await page.setInputFiles('#contestClipBench input[type=file]', importFile);
  await page.waitForFunction(() => { const s = window.contestClipBenchState(); return s.key === 'CONTEST' && s.takeMs > 0; }, null, { timeout: 5000 });
  st = await bench();
  check(st.found && Math.abs(st.takeMs - 1000) <= 5 && Math.abs((st.endMs - st.startMs) - 545) <= 70, 'IMPORT of a 44.1 kHz file: 1 s on the bench, the 500 ms word found (' + (st.endMs - st.startMs) + ' ms)');
  await page.click('#contestClipBench [data-act="save"]');
  await page.waitForFunction(() => !window.contestClipBenchState().dirty, null, { timeout: 5000 });
  const words = await page.evaluate(() => [...document.querySelectorAll('#contestWordGrid .contest-clip')].map(t => t.dataset.key + ':' + (t.classList.contains('mic') ? 'mic' : '-')));
  check(words.join() === 'CONTEST:mic,CQ:mic,K1FM:mic', 'three word clips: ' + words.join(' '));
  await shot(page, 'clip-bench-words');

  // an invalid word is refused where it is typed
  await page.fill('#contestWordNew', 'x');
  await page.click('#contestWordAdd');
  check(/2 to 16/.test(await page.textContent('#contestEdClipsStatus')) && (await page.$$('#contestWordGrid .contest-clip')).length === 3, 'a one-letter word is refused');

  // ---- the end of the sitting --------------------------------------------------------------
  await page.click('#contestEdCancel');
  await settle(300);
  st = await bench();
  const rx2 = await rx();
  const stops = await page.evaluate(() => window.__stops);
  check(!st.session && !st.mic && rx2.held === false && (rx2.gain === null || Math.abs(rx2.gain - rx2.want) < 0.02), 'closing SETUP ends it: no session, RX back (gain ' + rx2.gain + ' of ' + rx2.want + ')');
  check(stops - stops0 === counts.gum - gum0, 'and the microphone it opened is given back (a stream of the page\'s own is left alone)');

  // ---- on the air: F1 is the recordings, and no voice model was ever there ------------------
  await page.evaluate(() => {
    window.__tx = []; const orig = window.sendTxAudio;
    // the keyer's frames are modem-tagged (0x03 0x01); the page's own mic frames are not
    window.sendTxAudio = (frame) => { if (new Uint8Array(frame)[1] === 1) window.__tx.push(new Int16Array(frame.slice(6))); return orig(frame); };
  });
  await page.focus('#contestCall');
  await page.keyboard.press('F1');
  await page.waitForFunction(() => window.__tx.length > 5, null, { timeout: 10000 }).catch(() => {});
  await page.waitForFunction(() => { const s = window.contestKeyerState(); return !s.sending && !window.isTransmitting; }, null, { timeout: 20000 }).catch(() => {});
  const air = await page.evaluate(() => {
    let n = 0; for (const f of window.__tx) n += f.length;
    const all = new Int16Array(n); let p = 0; for (const f of window.__tx) { all.set(f, p); p += f.length; }
    const rate = window.digiTxCtx ? window.digiTxCtx.sampleRate : 48000;
    let a = -1, b = -1; for (let i = 0; i < n; i++) if (Math.abs(all[i]) > 200) { if (a < 0) a = i; b = i; }
    let zc = 0, loud = 0;
    for (let i = Math.max(1, a); i <= b; i++) { if (Math.abs(all[i]) > 200) loud++; if ((all[i - 1] < 0) !== (all[i] < 0)) zc++; }
    return { frames: window.__tx.length, ms: a < 0 ? 0 : Math.round((b - a) * 1000 / rate), loudMs: Math.round(loud * 1000 / rate), hz: a < 0 ? 0 : Math.round(zc / 2 / ((b - a) / rate)), status: document.getElementById('contestStatus') ? document.getElementById('contestStatus').textContent : '' };
  });
  const lens = await page.evaluate(() => Object.fromEntries([...document.querySelectorAll('#contestWordGrid .contest-clip')].map(t => [t.dataset.key, parseInt(/(\d+) ms/.exec(t.querySelector('.contest-clip-meta').textContent)[1], 10)])));
  const expect = lens.CQ + 100 + lens.CONTEST + 100 + lens.K1FM + 100 + lens.K1FM + 100 + lens.CONTEST;
  check(air.frames > 5 && Math.abs(air.ms - expect) <= 120, 'F1 "CQ contest K1FM K1FM contest" went out as the five recordings and their gaps: ' + air.ms + ' ms on the air, ' + expect + ' expected');
  check(air.hz > 430 && air.hz < 720, 'and it is the recorded tones (700 and 500 Hz), not a voice: about ' + air.hz + ' Hz');
  // ---- the default wording is shipped spoken: "again?" goes out with no voice model (Hugging Face is blocked)
  await page.evaluate(() => { window.__tx = []; });
  await page.keyboard.press('F8');
  await page.waitForFunction(() => window.__tx.length > 3, null, { timeout: 10000 }).catch(() => {});
  await page.waitForFunction(() => { const s = window.contestKeyerState(); return !s.sending && !window.isTransmitting; }, null, { timeout: 20000 }).catch(() => {});
  const again = await page.evaluate(() => {
    let n = 0; for (const f of window.__tx) n += f.length;
    const all = new Int16Array(n); let p = 0; for (const f of window.__tx) { all.set(f, p); p += f.length; }
    const rate = window.digiTxCtx ? window.digiTxCtx.sampleRate : 48000;
    let a = -1, b = -1; for (let i = 0; i < n; i++) if (Math.abs(all[i]) > 200) { if (a < 0) a = i; b = i; }
    return { ms: a < 0 ? 0 : Math.round((b - a) * 1000 / rate), status: document.getElementById('contestStatus') ? document.getElementById('contestStatus').textContent : '' };
  });
  check(again.ms > 350 && again.ms < 900, 'F8 "again?" went out from the shipped phrase, no voice loaded: ' + again.ms + ' ms on the air (' + again.status + ')');
  // ---- one voice: a word without a clip is refused by the editor, never left to another voice
  await page.click('#contestEditBtn');
  await page.keyboard.press('F7');
  await page.waitForSelector('#cwMacroEditor', { state: 'visible', timeout: 5000 });
  await page.fill('#cwMacroText', 'Ant,my antenna is good');
  await page.click('#cwMacroSave');
  await page.waitForTimeout(200);
  const refused = await page.evaluate(() => ({ open: document.getElementById('cwMacroEditor').style.display !== 'none', hint: document.getElementById('cwMacroHint').textContent, warn: document.getElementById('cwMacroHint').classList.contains('warn'), label: window.contestKeyerState().labels.run[6] }));
  check(refused.open && refused.warn && /No clip for: ANTENNA\./.test(refused.hint) && !/^ANT/i.test(refused.label || ''), 'a message with a word that has no clip is refused, the word named: ' + refused.hint.slice(0, 40) + ' / ' + refused.label);
  await page.fill('#cwMacroText', 'Gl,good luck, thanks');
  await page.click('#cwMacroSave');
  await page.waitForTimeout(200);
  const kept = await page.evaluate(() => ({ open: document.getElementById('cwMacroEditor').style.display !== 'none', label: window.contestKeyerState().labels.run[6], nosay: !!document.querySelector('#contestKeys .contest-key.nosay') }));
  check(!kept.open && /^GL$/i.test(kept.label) && !kept.nosay, 'wording inside the vocabulary is saved, no key marked: ' + JSON.stringify(kept));
  await page.keyboard.press('Escape');
  check(errs.length === 0, 'no page errors, no modal dialogs' + (errs.length ? ': ' + errs.join(' | ') : ''));
} catch (e) {
  check(false, 'the run did not finish: ' + (e && e.stack || e));
  await shot(page, 'clip-bench-failed');
} finally {
  await browser.close();
  server.close();
  fs.rmSync(dist, { recursive: true, force: true });
  fs.rmSync(tmp, { recursive: true, force: true });
}
console.log(fails ? `\n${fails} check(s) FAILED` : '\nall checks passed');
process.exit(fails ? 1 : 0);
