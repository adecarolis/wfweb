// A macro key of the CW and RTTY bars as one line of text, the form the
// message editor shows it in (both builds; tests/macro_lines_sim.mjs).
//
// `label,message` splits at the first comma, so the message may carry
// commas of its own; a line with no comma is a message with no label, and
// so is `,message` (the form a message containing a comma needs when it
// has no label).  formatMacroLine writes a key as `label,message`
// (`,message` without a label), so what was saved comes back exactly.  The
// label and the text are stored apart (cwMacros + cwMacroLabels), never as
// one string: macros saved before the labels existed hold commas that are
// not label separators.
(function (global) {
    'use strict';

    function splitMacroLine(line) {
        var s = String(line == null ? '' : line).trim();
        var i = s.indexOf(',');
        if (i < 0) return { label: '', text: s };
        return { label: s.slice(0, i).trim(), text: s.slice(i + 1).trim() };
    }

    // An empty key is an empty line; a label alone sends nothing and is not kept.
    function formatMacroLine(label, text) {
        var t = String(text || '').trim(), l = String(label || '').trim();
        return t ? l + ',' + t : '';
    }

    // The CW bar's keys as shipped: a set for the everyday QSO, used while
    // no CW macro has ever been stored (all ten empty), as the contest keys
    // do; EDIT's DEFAULT puts one back.  [CALL] is my call, [QSO] the other
    // station's; <SK> <BK> are prosigns (cw-keyer.js).
    var CW_DEFAULT_MACROS = {
        1:  { label: 'CQ',     text: 'CQ CQ CQ DE [CALL] [CALL] [CALL] K' },
        2:  { label: 'ANSWER', text: '[QSO] DE [CALL] [CALL] K' },
        3:  { label: 'RST',    text: '[QSO] DE [CALL] R TNX FER CALL UR RST 5NN 5NN <BK>' },
        4:  { label: '73',     text: 'TNX FER QSO 73 [QSO] DE [CALL] <SK>' },
        5:  { label: 'MYCALL', text: '[CALL]' },
        6:  { label: 'QRZ?',   text: 'QRZ? DE [CALL] K' },
        7:  { label: 'AGN?',   text: 'PSE AGN <BK>' },
        8:  { label: 'QRL?',   text: 'QRL?' },
        9:  { label: 'CQ DX',  text: 'CQ DX CQ DX DE [CALL] [CALL] K' },
        10: { label: 'TU',     text: 'TU 73 [CALL]' }
    };
    // -> { macros: {slot: text}, labels: {slot: label} }, fresh copies
    function cwDefaultMacros() {
        var out = { macros: {}, labels: {} };
        for (var k in CW_DEFAULT_MACROS) { out.macros[k] = CW_DEFAULT_MACROS[k].text; out.labels[k] = CW_DEFAULT_MACROS[k].label; }
        return out;
    }
    function cwDefaultMacroLine(slot) {
        var d = CW_DEFAULT_MACROS[slot];
        return d ? formatMacroLine(d.label, d.text) : undefined;
    }

    global.cwDefaultMacros = cwDefaultMacros;
    global.cwDefaultMacroLine = cwDefaultMacroLine;
    global.splitMacroLine = splitMacroLine;
    global.formatMacroLine = formatMacroLine;
})(typeof window !== 'undefined' ? window : this);
