// What the digital voice gauges say (resources/web-shared/dv-gauges.js), for
// the cases of 2026-12-28.  Run under node by tests/test_dv_gauges.py.
import '../resources/web-shared/dv-gauges.js';

const g = globalThis.WfDvGauges;
let bad = 0;
const check = (ok, what, got) => { if (!ok) { bad++; console.error('FAIL', what, JSON.stringify(got)); } };
const is = (r, state, text, what) => check(r.state === state && (text === null || r.text === text), what, r);

is(g.snr(18.3, true), 'ok', '18', 'a strong signal is green');
is(g.snr(5, true), 'warn', '5', 'a weak one is amber');
is(g.snr(1, true), 'bad', '1', 'a poor one is red');
is(g.snr(-5, false), 'idle', '--', 'no sync: grey, no number');

is(g.voice(-24, -22, true), 'ok', '-22', 'a normal voice is green');
is(g.voice(-55, -45, true, true), 'warn', '-45', 'the quiet microphone at the other end is amber');
is(g.voice(-55, -45, true, false), 'idle', '-45', 'but not in the first moment of an over');
is(g.voice(-90, -24, true), 'ok', '-24', 'a pause between words does not change the colour');
is(g.voice(-90, -90, true), 'idle', '--', 'nobody speaking is no fault');
is(g.voice(-24, -24, false), 'idle', '--', 'no sync: grey');
const h = [];
g.loudest(h, -20, 1000);
check(g.loudest(h, -80, 3500) === -20, 'the loudest is held through a pause', h);
check(g.loudest(h, -80, 5000) === -80, 'and let go after three seconds', h);

const tx = (o) => Object.assign({ ms: 4000, mic: -20, heard: -15, gain: -3, clip: false, out: true, fault: '' }, o);
is(g.mic(tx({})), 'ok', '-3 dB', 'a normal microphone is green');
is(g.mic(tx({ mic: -56, heard: -50, gain: 34 })), 'ok', '+34 dB', 'a quiet one that is levelled is green');
is(g.mic(tx({ mic: -60, heard: -55, gain: 38 })), 'warn', '+38 dB', 'close to the limit is amber');
is(g.mic(tx({ clip: true })), 'bad', 'CLIP', 'an overloaded one is red');
is(g.mic(tx({ mic: -120, heard: -90, gain: 0 })), 'bad', 'NONE', 'a silent one is red');
is(g.mic(tx({ ms: 500, mic: -120, heard: -120, gain: 0 })), 'ok', null, 'but not before there was time to speak');
is(g.out(tx({})), 'ok', 'OK', 'a whole signal is green');
is(g.out(tx({ fault: 'gap' })), 'bad', 'GAP', 'a gap is red');
is(g.out(tx({ fault: 'dropped' })), 'bad', 'DROP', 'dropped audio is red');
is(g.out(tx({ ms: 300, out: false })), 'idle', '--', 'grey as the over starts');
is(g.out(tx({ ms: 3000, out: false })), 'bad', 'NONE', 'nothing going out is red');
for (const r of [g.snr(99, true), g.voice(5, 5, true), g.mic(tx({ gain: 40, mic: 0 }))])
    check(r.fill >= 0 && r.fill <= 1, 'the bar stays inside its track', r);
if (bad) process.exit(1);
console.log('dv_gauges_sim: all checks passed');
