// resources/web-shared/macro-lines.js: a CW / RTTY macro key as one line of text.
// Run: node tests/macro_lines_sim.mjs
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const src = fs.readFileSync(path.join(here, '../resources/web-shared/macro-lines.js'), 'utf8');
const M = new Function('window', src + '\nreturn window;')({});

let failed = 0;
const check = (ok, what, got) => {
    console.log((ok ? 'ok   ' : 'FAIL ') + what + (ok || got === undefined ? '' : ' -- got ' + JSON.stringify(got)));
    if (!ok) failed++;
};
const eq = (a, b) => JSON.stringify(a) === JSON.stringify(b);

let s = M.splitMacroLine('CQ,CQ CQ DE [CALL] K');
check(eq(s, { label: 'CQ', text: 'CQ CQ DE [CALL] K' }), 'label,message', s);
s = M.splitMacroLine('TU,5NN, TU');
check(eq(s, { label: 'TU', text: '5NN, TU' }), 'split at the first comma, the message keeps its own', s);
s = M.splitMacroLine('QRZ? DE [CALL]');
check(eq(s, { label: '', text: 'QRZ? DE [CALL]' }), 'no comma: a message with no label', s);
s = M.splitMacroLine(',5NN, TU');
check(eq(s, { label: '', text: '5NN, TU' }), ',message: no label, commas kept', s);
s = M.splitMacroLine('   ');
check(eq(s, { label: '', text: '' }), 'blank line: empty key', s);

check(M.formatMacroLine('CQ', 'CQ CQ DE [CALL] K') === 'CQ,CQ CQ DE [CALL] K', 'format: label,message');
check(M.formatMacroLine('', '5NN, TU') === ',5NN, TU', 'format: ,message without a label, so its own commas survive');
check(M.formatMacroLine('LABEL', '') === '' && M.formatMacroLine('', '') === '', 'an empty key is an empty line; a label alone is not kept');
for (const [l, t] of [['CQ', 'CQ DE [CALL]'], ['', '5NN, TU'], ['TU', 'TU, 73'], ['', 'QRZ?']]) {
    s = M.splitMacroLine(M.formatMacroLine(l, t));
    check(eq(s, { label: l, text: t }), 'format then split round-trips: ' + JSON.stringify([l, t]), s);
}

if (failed) { console.log(failed + ' failed'); process.exit(1); }
console.log('all passed');
