// The Standalone Web Serial transport's connect under node, once as every rig
// in rig-caps.js, never a real radio.
//
// A fake port answers every CI-V read with a value (the command's own bytes
// and some BCD after them), so each rig's connect-time and polled replies go
// through the real parser and _onFrame. A reply only some rigs are asked for
// is otherwise never seen by the IC-7300 fakes: the duplex offset (0C;
// IC-705, 9700, 905, 785x) threw in its parser, which ended the read loop, and
// the page stood still on the first frequency with no scope and no audio.
//
// Run through tests/test_serial_connect.py.

import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const RES = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'resources');
const store = new Map();
globalThis.window = globalThis;
Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: {
  getItem: (k) => (store.has(k) ? store.get(k) : null),
  setItem: (k, v) => store.set(k, String(v)), removeItem: (k) => store.delete(k) } });
for (const f of ['web-shared/transport/rig-transport.js', 'web-standalone/civ/icom.js', 'web-standalone/civ/rig-caps.js',
  'web-shared/dv-modes.js', 'web-standalone/transport/dv-session.js', 'web-standalone/transport/serial-transport.js'])
  vm.runInThisContext(fs.readFileSync(path.join(RES, f), 'utf8'), { filename: f });

const errors = [];
console.error = (...a) => errors.push(a.map((x) => (x && x.stack) || String(x)).join(' '));
console.warn = () => {};
const say = console.log;
console.log = () => {};
let fails = 0;
const check = (ok, msg) => { if (!ok) { fails++; say('FAIL ' + msg); } };

function fakePort(rig, seen) {
  let out;
  const reply = (p) => {
    switch (p[0]) {
      case 0x19: return [0x19, 0x00, rig];
      case 0x03: return [0x03, 0x00, 0x40, 0x07, 0x14, 0x00];           // 14.074 MHz
      case 0x25: return [0x25, p[1], 0x00, 0x40, 0x07, 0x14, 0x00];
      case 0x04: return [0x04, 0x01, 0x01];                            // USB FIL1
      case 0x0C: return [0x0C, 0x00, 0x60, 0x00];                      // 600 kHz
      case 0x1C: return [0x1C, p[1], 0x00];                            // RX, tuner off
      default:   return [...p, 0x00, 0x01, 0x00];
    }
  };
  return {
    async open() {
      this.readable = new ReadableStream({ start(c) { out = c; } });
      this.writable = new WritableStream({ write(b) {
        const p = Array.from(b).slice(4, -1);
        seen.push(p);
        out.enqueue(new Uint8Array([0xFE, 0xFE, 0xE0, rig, ...reply(p), 0xFD]));
      } });
    },
    async close() {},
  };
}

async function run(rig, model) {
  const seen = [], updates = {};
  let closed = false;
  const t = new globalThis.SerialRigTransport();
  t.addEventListener('close', () => { closed = true; });
  t.addEventListener('message', (e) => Object.assign(updates, e.detail));
  const before = errors.length;
  await t.connect(fakePort(rig, seen));
  await new Promise((r) => setTimeout(r, 1000));
  check(!closed && t.isOpen(), `${model}: the link is still up after the connect`);
  check(errors.length === before, `${model}: every reply handled\n  ` + errors.slice(before, before + 2).join('\n  '));
  check(seen.slice(-12).some((p) => p[0] === 0x15 && p[1] === 0x02), `${model}: the S-meter is being polled`);
  const caps = globalThis.IcomRigCaps[rig].caps;
  if (caps.hasDuplex) check(updates.duplexOffset === 600000, `${model}: duplex offset 600 kHz, got ${updates.duplexOffset}`);
  if (caps.hasSpectrum) check(seen.some((p) => p[0] === 0x27 && p[1] === 0x11), `${model}: scope output switched on`);
  return { t, updates };
}

store.set('directInitialDefaultsApplied', '1');
const rigs = Object.entries(globalThis.IcomRigCaps).map(([a, e]) => [Number(a), e.model]);
// One at a time, so an error is counted against the rig that caused it.
const done = [];
for (const [a, m] of rigs) done.push(await run(a, m));
check(rigs.some(([, m]) => m === 'IC-705'), 'the IC-705 is in the table');

// A frame whose handling throws costs that frame only.
const { t } = done[0];
const n = errors.length;
const real = t._applyVfoFreq;
t._applyVfoFreq = () => { throw new Error('planted'); };
t.parser.feed(new Uint8Array([0xFE, 0xFE, 0xE0, rigs[0][0], 0x03, 0x00, 0x00, 0x10, 0x14, 0x00, 0xFD]));
t._applyVfoFreq = real;
check(errors.slice(n).some((e) => /planted/.test(e)) && t.isOpen(), 'a frame that fails is logged and the link stays up');

say(fails ? `${fails} failed` : `PASS ${rigs.length} rigs`);
process.exit(fails ? 1 : 0);
