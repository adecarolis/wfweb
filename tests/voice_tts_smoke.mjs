// Smoke test for resources/web-shared/voice-tts.mjs — the Piper TTS bridge —
// in a real headless Chromium: the worker, onnxruntime-web and piper_phonemize
// loaded from piper/ next to the module, a voice fetched through setBaseUrl
// from a local mirror into Cache Storage, and "CQ contest Kilo One Foxtrot
// Mike" synthesized as Float32 PCM at 12 kHz.
//
//   node tests/voice_tts_smoke.mjs            run (exit 0 pass, 1 fail, 3 skip)
//   node tests/voice_tts_smoke.mjs --probe    only report browser availability
//
// The voice (en_US-lessac-low, 63 MB) is mirrored once under
// $WFWEB_TEST_CACHE (default ~/.cache/wfweb-tests/piper) from Hugging Face,
// so re-runs are offline; a failed first download is a skip, not a failure.
// resources/web-shared/ and the mirror are each served by a throwaway
// tests/cors_http_server.py (http.server + CORS, as Hugging Face sends it)
// started from a temp dir (never from inside them).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SHARED = path.join(ROOT, 'resources', 'web-shared');
const VOICE = 'en_US-lessac-low';
const VOICE_PATH = 'en/en_US/lessac/low';
const HF = 'https://huggingface.co/rhasspy/piper-voices/resolve/v1.0.0/';
const TEXT = 'CQ contest Kilo One Foxtrot Mike';

// Same lookup as tests/cw_bench.mjs: playwright-core from the npx cache (or
// node_modules), Chromium from ~/.cache/ms-playwright.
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
      outer: for (const r of revs) for (const sub of ['chrome-linux64/chrome', 'chrome-linux/chrome']) {
        const p = path.join(base, r, sub);
        if (fs.existsSync(p)) { chrome = p; break outer; }
      }
    }
  }
  return core && chrome ? { core, chrome } : null;
}

const found = findBrowser();
if (process.argv.includes('--probe')) { console.log(found ? `playwright-core ${found.core}\nchromium ${found.chrome}` : 'no browser'); process.exit(found ? 0 : 3); }
if (!found) { console.error('no playwright-core / Chromium found'); process.exit(3); }
const { chromium } = createRequire(import.meta.url)(found.core);

let fails = 0;
function check(ok, msg) { console.log((ok ? 'PASS ' : 'FAIL ') + msg); if (!ok) fails++; }

// ---- local voice mirror -----------------------------------------------------
async function ensureMirror() {
  const mirror = process.env.WFWEB_TEST_CACHE || path.join(os.homedir(), '.cache', 'wfweb-tests', 'piper');
  const dir = path.join(mirror, VOICE_PATH);
  fs.mkdirSync(dir, { recursive: true });
  const catalog = JSON.parse(fs.readFileSync(path.join(SHARED, 'piper', 'voices.json'), 'utf8'));
  const entry = catalog.find(v => v.key === VOICE);
  if (!entry) throw new Error(`${VOICE} missing from piper/voices.json`);
  for (const [ext, size] of [['.onnx.json', 0], ['.onnx', entry.sizeBytes]]) {
    const f = path.join(dir, VOICE + ext);
    if (fs.existsSync(f) && (!size || fs.statSync(f).size === size)) continue;
    const url = HF + VOICE_PATH + '/' + VOICE + ext;
    console.log('fetching ' + url);
    const res = await fetch(url);
    if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
    await pipeline(Readable.fromWeb(res.body), fs.createWriteStream(f + '.part'));
    fs.renameSync(f + '.part', f);
    if (size && fs.statSync(f).size !== size) throw new Error(`${f}: size ${fs.statSync(f).size}, catalog says ${size}`);
  }
  return mirror;
}

// ---- throwaway static servers ----------------------------------------------
async function serve(dir, cwd) {
  for (let attempt = 0; attempt < 10; attempt++) {
    const port = 8700 + Math.floor(Math.random() * 1000);
    const p = spawn('python3', ['-I', path.join(ROOT, 'tests', 'cors_http_server.py'), String(port), dir], { cwd, stdio: ['ignore', 'ignore', 'pipe'] });
    let err = ''; p.stderr.on('data', d => { err += d; });
    const url = `http://127.0.0.1:${port}/`;
    for (let i = 0; i < 50; i++) {
      await new Promise(r => setTimeout(r, 100));
      if (p.exitCode !== null) break;
      try { const r = await fetch(url, { method: 'HEAD' }); if (r.ok || r.status === 404) return { url, proc: p }; } catch (e) { /* not up yet */ }
    }
    p.kill();
    if (!/Address already in use/.test(err)) throw new Error('cors_http_server.py did not start: ' + err);
  }
  throw new Error('no free port for http.server');
}

let mirror;
try { mirror = await ensureMirror(); }
catch (e) { console.log('SKIP voice mirror unavailable: ' + e.message); process.exit(3); }

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wfweb-tts-'));
const procs = [];
let browser = null;
try {
  const shared = await serve(SHARED, tmp); procs.push(shared.proc);
  const voices = await serve(mirror, tmp); procs.push(voices.proc);

  browser = await chromium.launch({ executablePath: found.chrome, headless: true });
  const page = await browser.newPage();
  const consoleErrors = [], pageErrors = [];
  page.on('console', m => { if (m.type() === 'error' || m.type() === 'warning') consoleErrors.push(m.text() + ' @ ' + (m.location() && m.location().url)); });
  page.on('response', r => { if (r.status() >= 400) consoleErrors.push('HTTP ' + r.status() + ' ' + r.url()); });
  page.on('pageerror', e => pageErrors.push(String(e)));
  let modelFetches = 0;
  page.on('request', r => { if (r.url().startsWith(voices.url) && r.url().endsWith('.onnx')) modelFetches++; });

  await page.goto(shared.url);   // the directory listing is document enough to import from
  const r = await page.evaluate(async ({ voicesUrl, VOICE, TEXT }) => {
    const out = { progress: [] };
    const mod = await import('/voice-tts.mjs');
    out.supported = mod.isVoiceTtsSupported();
    out.sampleRate = mod.TTS_SAMPLE_RATE;
    const tts = mod.createVoiceTts();
    out.defaultBase = tts.getBaseUrl();
    const list = await tts.listVoices();
    out.catalogSize = list.length;
    out.entry = list.find(v => v.key === VOICE) || null;
    tts.setBaseUrl(voicesUrl);
    let t = performance.now();
    out.loaded = await tts.loadVoice(VOICE, p => out.progress.push(p));
    out.loadMs = performance.now() - t;
    out.cachedAfterLoad = await tts.cachedVoices();

    const stat = (pcm) => { let e = 0, peak = 0; for (const v of pcm) { e += v * v; if (Math.abs(v) > peak) peak = Math.abs(v); } return { n: pcm.length, isF32: pcm instanceof Float32Array, rms: Math.sqrt(e / Math.max(1, pcm.length)), peak }; };
    t = performance.now();
    const a = await tts.synth(TEXT);
    out.synthMs = performance.now() - t;
    out.a = stat(a);
    out.stats1 = tts.stats();
    t = performance.now();
    const a2 = await tts.synth(TEXT);
    out.hitMs = performance.now() - t;
    out.a2 = stat(a2);
    out.a2Same = a2.length === a.length && a2.every((v, i) => v === a[i]);
    out.stats2 = tts.stats();
    t = performance.now();
    const b = await tts.synth(TEXT, { rate: 1.5 });
    out.synthMsB = performance.now() - t;
    out.b = stat(b);
    out.statsB = tts.stats();
    const c = await tts.synth(TEXT, { rate: 0.5 });
    out.c = stat(c);
    out.ph = await tts.phonemize(TEXT);
    out.empty = stat(await tts.synth('   '));
    await tts.warm(['73', 'QRZ', TEXT]);
    out.stats3 = tts.stats();
    await tts.synth('73');
    out.stats4 = tts.stats();

    // a second load must come from Cache Storage, not the network
    const prog2 = [];
    await tts.loadVoice(VOICE, p => prog2.push(p));
    out.progress2 = prog2;
    out.stats5 = tts.stats();

    const again = await tts.synth('Mike.', { rate: 1, noiseW: 0 });
    await tts.loadVoice(VOICE);          // clears the LRU: the next one is synthesized again
    const fresh = await tts.synth('Mike.', { rate: 1, noiseW: 0 });
    out.steady = fresh.length === again.length;
    // The phonemizer is a main() called again and again; it used to die with
    // "memory access out of bounds" after 100-200 calls in one page.
    out.phonCalls = 0; out.phonError = null;
    try {
      for (let i = 0; i < 300; i++) { const ph = await tts.phonemize('number ' + i + ' Kilo One Foxtrot Mike'); if (ph.ids.length > 10) out.phonCalls++; }
    } catch (e) { out.phonError = String(e && e.message || e); }

    await tts.deleteVoice(VOICE);
    out.cachedAfterDelete = await tts.cachedVoices();
    out.currentAfterDelete = tts.currentVoice();
    try { await tts.synth(TEXT); out.synthAfterDelete = 'resolved'; } catch (e) { out.synthAfterDelete = e.message; }
    tts.destroy();
    return out;
  }, { voicesUrl: voices.url, VOICE, TEXT });

  check(r.supported === true, 'isVoiceTtsSupported() in Chromium');
  check(r.sampleRate === 12000, 'TTS_SAMPLE_RATE is 12000');
  check(r.defaultBase === HF, 'default base URL is the Hugging Face release');
  check(r.catalogSize >= 100, `catalog has ${r.catalogSize} voices`);
  check(r.entry && r.entry.sampleRate === 16000 && r.entry.path === VOICE_PATH && r.entry.language.code === 'en_US', `${VOICE} in the catalog with sampleRate / path / language`);
  check(r.loaded && r.loaded.key === VOICE && r.loaded.espeakVoice === 'en-us', `loadVoice resolves to the voice (espeak ${r.loaded && r.loaded.espeakVoice}) in ${r.loadMs.toFixed(0)} ms`);
  const pr = r.progress;
  const mono = pr.every((p, i) => i === 0 || p.loaded >= pr[i - 1].loaded);
  const last = pr[pr.length - 1];
  check(pr.length >= 3 && mono && last.phase === 'ready' && last.loaded === last.total && last.total === r.entry.sizeBytes, `progress: ${pr.length} events, monotonic, ends ready at ${last && last.total} bytes`);
  check(r.cachedAfterLoad.includes(VOICE), 'cachedVoices() lists the voice after load');
  check(modelFetches === 1, `model fetched from the mirror exactly once (${modelFetches})`);

  const dur = r.a.n / 12000;
  check(r.a.isF32, 'synth returns a Float32Array');
  check(dur >= 1 && dur <= 4, `"${TEXT}" lasts ${dur.toFixed(2)} s at 12 kHz`);
  check(r.a.rms > 0.02 && r.a.peak <= 1, `RMS ${r.a.rms.toFixed(3)}, peak ${r.a.peak.toFixed(3)}`);
  console.log(`INFO synthesis ${r.synthMs.toFixed(0)} ms (phonemize ${r.stats1.lastPhonemizeMs.toFixed(0)}, infer ${r.stats1.lastInferMs.toFixed(0)}, resample ${r.stats1.lastResampleMs.toFixed(0)}; stats().lastSynthMs ${r.stats1.lastSynthMs.toFixed(0)})`);
  check(r.stats1.lastSynthMs > 0 && r.stats1.lastSynthMs <= r.synthMs + 1, 'stats().lastSynthMs records the synthesis time');
  check(r.a2Same && r.stats2.cacheHits === 1 && r.stats2.cacheMisses === 1 && r.hitMs < 20, `same text again is an LRU hit (${r.hitMs.toFixed(1)} ms, identical PCM)`);
  console.log(`INFO second synthesis (rate 1.5) ${r.synthMsB.toFixed(0)} ms (infer ${r.statsB.lastInferMs.toFixed(0)})`);
  // length_scale scales the predicted durations, but every token — pads
  // included — still takes at least one 256-sample frame, so the total moves
  // less than 1/rate. Direction and order are what matter here.
  const ratio15 = r.b.n / r.a.n, ratio05 = r.c.n / r.a.n;
  check(ratio15 > 0.55 && ratio15 < 0.9, `rate 1.5 → ${ratio15.toFixed(2)}× the samples`);
  check(ratio05 > 1.25 && ratio05 < 2.4, `rate 0.5 → ${ratio05.toFixed(2)}× the samples`);
  const idsMatch = r.ph.ids.length === r.ph.toolIds.length && r.ph.ids.every((v, i) => v === r.ph.toolIds[i]);
  check(r.ph.phonemes.length > 10 && idsMatch && r.ph.ids[0] === 1 && r.ph.ids[r.ph.ids.length - 1] === 2, `phoneme ids from the model map match the phonemizer's (${r.ph.phonemes.length} phonemes, ${r.ph.ids.length} ids): ${r.ph.phonemes.join('')}`);
  check(r.empty.n === 0, 'blank text synthesizes to an empty array');
  // warm(): '73' and 'QRZ' are misses, TEXT at rate 1 is already cached (hit #2)
  check(r.stats3.lruEntries === 5 && r.stats3.cacheMisses === 5 && r.stats3.cacheHits === 2, `warm() filled the LRU (${r.stats3.lruEntries} entries, ${r.stats3.cacheMisses} misses) without re-synthesizing a cached text`);
  check(r.stats4.cacheHits === 3 && r.stats4.cacheMisses === 5, 'a warmed text is a hit');
  check(modelFetches === 1 && r.progress2.length >= 1 && r.progress2[0].loaded === r.progress2[0].total, 'second loadVoice comes from Cache Storage');
  check(r.stats5.lruEntries === 0, 'reloading a voice clears the LRU');
  check(r.steady, 'noiseW 0: the same word has the same length on every run');
  check(r.phonCalls === 300 && !r.phonError, `300 phonemize calls in one page (${r.phonCalls}${r.phonError ? ', ' + r.phonError : ''})`);
  check(!r.cachedAfterDelete.includes(VOICE) && r.currentAfterDelete === null && /no voice loaded/.test(r.synthAfterDelete), 'deleteVoice empties the cache and unloads');
  check(pageErrors.length === 0, 'no page errors' + (pageErrors.length ? ': ' + pageErrors.join(' | ') : ''));
  const bad = consoleErrors.filter(m => !/favicon\.ico/.test(m));
  check(bad.length === 0, 'no console errors / warnings' + (bad.length ? ': ' + bad.join(' | ') : ''));
} catch (e) {
  console.log('FAIL ' + (e && e.stack || e));
  fails++;
} finally {
  if (browser) await browser.close().catch(() => {});
  for (const p of procs) p.kill();
  fs.rmSync(tmp, { recursive: true, force: true });
}
console.log(fails ? `${fails} check(s) failed` : 'all checks passed');
process.exit(fails ? 1 : 0);
