// Unit test for the resampler inside the voice-tts.mjs worker: the voice's
// 16 kHz / 22.05 kHz / 44.1 kHz output has to reach the page's 12 kHz TX sink
// through a real low-pass, not nearest neighbour. The worker body is lifted
// out of the stringified function the Blob worker is built from, so this
// tests the very code the browser runs. Exit 1 on the first failed check.
import { _ttsWorker, TTS_SAMPLE_RATE } from '../resources/web-shared/voice-tts.mjs';

const src = _ttsWorker.toString();
const body = src.slice(src.indexOf('{') + 1, src.lastIndexOf('}'));
// The body only installs self.onmessage; give it a sink and pull the factory out.
const makeResampler = new Function('self', 'importScripts', body + '\nreturn makeResampler;')({}, () => {});

let fails = 0;
function check(ok, msg) { console.log((ok ? 'PASS ' : 'FAIL ') + msg); if (!ok) fails++; }
const rms = (x) => Math.sqrt(x.reduce((a, v) => a + v * v, 0) / x.length);
const db = (x) => 20 * Math.log10(Math.max(x, 1e-12));
const tone = (f, rate, secs) => Float32Array.from({ length: Math.round(rate * secs) }, (_, i) => Math.sin(2 * Math.PI * f * i / rate));
// Goertzel power at one frequency over the middle of the signal (edges are zero-padded by the filter).
function powerAt(x, f, rate) {
  const n = x.length, a = Math.floor(n * 0.2), b = Math.floor(n * 0.8);
  let re = 0, im = 0;
  for (let i = a; i < b; i++) { re += x[i] * Math.cos(2 * Math.PI * f * i / rate); im -= x[i] * Math.sin(2 * Math.PI * f * i / rate); }
  return Math.hypot(re, im) * 2 / (b - a);   // amplitude of a sine at f
}

const OUT = TTS_SAMPLE_RATE;
check(OUT === 12000, 'TX rate is 12 kHz');

for (const inRate of [16000, 22050, 44100]) {
  const rs = makeResampler(inRate, OUT);
  // length and passband
  const y1 = rs(tone(1000, inRate, 1));
  check(Math.abs(y1.length - OUT) <= 1, `${inRate} → ${OUT}: 1 s in, ${y1.length} samples out`);
  const a1 = powerAt(y1, 1000, OUT);
  check(Math.abs(db(a1)) < 0.2, `${inRate}: 1 kHz tone passes at ${db(a1).toFixed(2)} dB`);
  const y3 = rs(tone(3000, inRate, 1));
  check(Math.abs(db(powerAt(y3, 3000, OUT))) < 0.2, `${inRate}: 3 kHz tone passes at ${db(powerAt(y3, 3000, OUT)).toFixed(2)} dB`);
  const y5 = rs(tone(5000, inRate, 1));
  check(db(powerAt(y5, 5000, OUT)) > -1.5, `${inRate}: 5 kHz tone within 1.5 dB (${db(powerAt(y5, 5000, OUT)).toFixed(2)} dB)`);
  // stopband: a tone above the new Nyquist must not alias back
  const nyq = OUT / 2;
  for (const f of [nyq + 300, nyq + 1000, Math.min(inRate / 2 - 200, 7500)]) {
    if (f >= inRate / 2) continue;
    const y = rs(tone(f, inRate, 1));
    const alias = inRate - f > nyq ? OUT - ((f % OUT) > nyq ? OUT - (f % OUT) : f % OUT) : f;   // where it would fold to
    const fold = Math.abs(((f + nyq) % OUT) - nyq);                                            // |f| folded into [0, nyq]
    const level = Math.max(db(rms(y) * Math.SQRT2), db(powerAt(y, fold, OUT)));
    check(level < -40, `${inRate}: ${f} Hz tone (folds to ${fold.toFixed(0)} Hz) suppressed to ${level.toFixed(1)} dB`);
    void alias;
  }
}

// identity rate copies
const same = makeResampler(OUT, OUT)(tone(1000, OUT, 0.1));
check(same.length === Math.round(OUT * 0.1), 'same rate: pass-through length');

// speed: 3 s of 22.05 kHz speech-length audio in a few ms
const rs22 = makeResampler(22050, OUT);
const long = tone(440, 22050, 3);
const t0 = performance.now(); rs22(long); const ms = performance.now() - t0;
check(ms < 200, `22.05 kHz → 12 kHz, 3 s: ${ms.toFixed(1)} ms`);

console.log(fails ? `${fails} check(s) failed` : 'all checks passed');
process.exit(fails ? 1 : 0);
