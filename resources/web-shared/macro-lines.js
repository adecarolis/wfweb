// The macro keys of the CW and RTTY bars as text, one line per key (both
// builds; tests/macro_lines_sim.mjs).
//
// Line n is Fn.  `label,message` splits at the first comma, so the message
// may carry commas of its own; a line with no comma is a message with no
// label, and so is `,message` (the form a message containing a comma needs
// when it has no label).  A blank line is an empty key.  formatMacroLines
// writes every key as `label,message` (`,message` without a label), so what
// was saved comes back exactly.  The label and the text are stored apart
// (cwMacros + cwMacroLabels), never as one string: macros saved before the
// labels existed hold commas that are not label separators.
(function (global) {
    'use strict';

    function splitMacroLine(line) {
        var s = String(line == null ? '' : line).trim();
        var i = s.indexOf(',');
        if (i < 0) return { label: '', text: s };
        return { label: s.slice(0, i).trim(), text: s.slice(i + 1).trim() };
    }

    // texts, labels: { slot: string }; slots 1..n.
    function formatMacroLines(texts, labels, n) {
        var out = [];
        for (var i = 1; i <= n; i++) {
            var t = (texts && texts[i]) || '', l = (labels && labels[i]) || '';
            out.push(t || l ? l + ',' + t : '');
        }
        // drop trailing blank lines: an empty key at the end needs no line
        while (out.length && !out[out.length - 1]) out.pop();
        return out.join('\n');
    }

    // -> { texts, labels, extra } (extra: lines past the n-th that were not
    // blank, so the editor can say they were left out).  A key with a label
    // and no text keeps neither: a label alone sends nothing.
    function parseMacroLines(text, n) {
        var lines = String(text == null ? '' : text).replace(/\r/g, '').split('\n');
        var texts = {}, labels = {}, extra = 0;
        for (var i = 0; i < lines.length; i++) {
            var m = splitMacroLine(lines[i]);
            if (i >= n) { if (m.text || m.label) extra++; continue; }
            if (!m.text) continue;
            texts[i + 1] = m.text;
            if (m.label) labels[i + 1] = m.label;
        }
        return { texts: texts, labels: labels, extra: extra };
    }

    global.splitMacroLine = splitMacroLine;
    global.formatMacroLines = formatMacroLines;
    global.parseMacroLines = parseMacroLines;
})(typeof window !== 'undefined' ? window : this);
