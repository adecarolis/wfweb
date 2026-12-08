// resources/web-shared/macro-lines.js: the CW / RTTY macro keys as text.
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

const texts = { 1: 'CQ CQ DE [CALL] K', 2: '5NN, TU', 5: 'QRZ?', 10: 'TEST' };
const labels = { 1: 'CQ', 5: 'QRZ' };
const text = M.formatMacroLines(texts, labels, 10);
check(text === 'CQ,CQ CQ DE [CALL] K\n,5NN, TU\n\n\nQRZ,QRZ?\n\n\n\n\n,TEST', 'format: every key label,message, blanks kept in place', text);
let r = M.parseMacroLines(text, 10);
check(eq(r.texts, texts) && eq(r.labels, labels) && r.extra === 0, 'format then parse round-trips, commas included', r);

check(M.formatMacroLines({ 1: 'A' }, {}, 10) === ',A', 'trailing empty keys need no line');
r = M.parseMacroLines('A\nB', 10);
check(eq(r.texts, { 1: 'A', 2: 'B' }), 'fewer lines than keys: the rest are empty', r);
r = M.parseMacroLines('1\n2\n3\n4\n5\n6\n7\n8\n9\n10\n11\n\n12', 10);
check(r.texts[10] === '10' && !r.texts[11] && r.extra === 2, 'lines past the tenth are counted, not kept', r);
r = M.parseMacroLines('ONLY LABEL,\r\nX,Y', 10);
check(eq(r.texts, { 2: 'Y' }) && eq(r.labels, { 2: 'X' }), 'a label with no message is an empty key; CRLF read', r);

if (failed) { console.log(failed + ' failed'); process.exit(1); }
console.log('all passed');
