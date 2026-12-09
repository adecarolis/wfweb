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

    global.splitMacroLine = splitMacroLine;
    global.formatMacroLine = formatMacroLine;
})(typeof window !== 'undefined' ? window : this);
