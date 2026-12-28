// The digital voice line's gauges (both pages could use it; the server page
// does).  Listening: SNR and VOICE, how loud the other station's voice comes
// out of the decoder.  Sending: MIC and TX, whether the signal reaches the
// radio whole.  The first half turns numbers into what is shown and touches
// no page (tests/dv_gauges_sim.mjs), the second writes it into the spans.
//
// The modes send the loudness of the voice as data, so a quiet microphone is
// a quiet voice at any SNR: SNR good and VOICE low says it is the other
// station's microphone (2026-12-28).
(function (root) {
    'use strict';

    var OK = 'ok', WARN = 'warn', BAD = 'bad', IDLE = 'idle';

    function part(v, lo, hi) { return Math.max(0, Math.min(1, (v - lo) / (hi - lo))); }
    function num(v) { return typeof v === 'number' && isFinite(v); }

    // SNR in dB.  The limits are rough and the same for every mode.
    function snr(db, sync) {
        if (!sync || !num(db)) return { fill: 0, state: IDLE, text: '--', title: 'SNR: no signal' };
        return { fill: part(db, -5, 25), state: db < 3 ? BAD : db < 8 ? WARN : OK,
            text: db.toFixed(0), title: 'Signal to noise ratio: ' + db.toFixed(1) + ' dB' };
    }

    // The decoded voice.  Its colour goes by the loudest of the last
    // seconds, so that it does not blink with every syllable.
    var HOLD_MS = 3000;
    function loudest(hist, db, now) {
        hist.push([now, db]);
        while (hist.length && now - hist[0][0] > HOLD_MS) hist.shift();
        var m = -120;
        for (var i = 0; i < hist.length; i++) m = Math.max(m, hist[i][1]);
        return m;
    }
    // `settled`: the voice has been listened to for long enough to call it low.
    function voice(db, held, sync, settled) {
        if (!sync || !num(db)) return { fill: 0, state: IDLE, text: '--', title: 'Decoded voice: no signal' };
        var r = { fill: part(db, -60, -10), text: held <= -60 ? '--' : String(Math.round(held)) };
        if (held <= -60) { r.state = IDLE; r.title = 'Decoded voice: nobody is speaking'; }
        else if (held < -36 && !settled) { r.state = IDLE; r.title = 'Decoded voice: listening'; }
        else if (held < -36) { r.state = WARN; r.title = 'Decoded voice: ' + Math.round(held) + ' dBFS, low. The other station\'s microphone is quiet; its signal is not the reason'; }
        else { r.state = OK; r.title = 'Decoded voice: ' + Math.round(held) + ' dBFS'; }
        return r;
    }

    // tx: what the server says of our over (status `freedvTx`).
    function mic(tx) {
        var gain = Math.round(tx.gain || 0);
        var sign = (gain > 0 ? '+' : '') + gain + ' dB';
        var r = { fill: part(tx.mic + (tx.gain || 0), -60, -10), text: sign, state: OK,
            title: 'Your microphone, turned ' + (gain < 0 ? 'down' : 'up') + ' by ' + Math.abs(gain) + ' dB' };
        if (tx.ms > 2000 && tx.heard < -65) { r.state = BAD; r.fill = 0; r.text = 'NONE'; r.title = 'Your microphone: no sound'; }
        else if (tx.clip) { r.state = BAD; r.text = 'CLIP'; r.title = 'Your microphone is overloading: lower its level in the system'; }
        else if (gain >= 36) { r.state = WARN; r.title += ', close to the limit of 40: raise its level in the system'; }
        return r;
    }

    var FAULTS = {
        gap: ['GAP', 'The signal had a gap in this over: audio came too late'],
        dropped: ['DROP', 'Audio was dropped in this over: more came in than could be sent']
    };
    function out(tx) {
        var f = FAULTS[tx.fault];
        if (f) return { state: BAD, text: f[0], title: f[1] };
        if (tx.out) return { state: OK, text: 'OK', title: 'The signal reaches the radio without gaps' };
        if (tx.ms > 1500) return { state: BAD, text: 'NONE', title: 'No signal is going to the radio: is the microphone on?' };
        return { state: IDLE, text: '--', title: 'Starting' };
    }

    function gauge(id, label) {
        return '<span id="' + id + '" class="dv-gauge"><span class="dv-g-name">' + label
            + '</span><span class="dv-g-bar"><span></span></span><span class="dv-g-text"></span></span>';
    }
    function html() {
        return gauge('dvGaugeSnr', 'SNR') + gauge('dvGaugeVoice', 'VOICE') + gauge('dvGaugeMic', 'MIC')
            + '<span id="dvGaugeTx" class="dv-gauge"><span class="dv-g-name">TX</span><span class="dv-g-text"></span></span>';
    }

    function show(id, g) {
        var el = document.getElementById(id);
        if (!el) return;
        el.style.display = g ? '' : 'none';
        if (!g) return;
        el.className = 'dv-gauge dv-' + g.state;
        el.title = g.title;
        var bar = el.querySelector('.dv-g-bar > span');
        if (bar) bar.style.width = Math.round(g.fill * 100) + '%';
        el.querySelector('.dv-g-text').textContent = g.text;
    }

    var hist = [];
    var since = 0;          // the signal locked
    // s: {snr, sync, voice (undefined: not measured), tx (null: listening)}
    function update(s) {
        var tx = s.tx || null, now = Date.now();
        if (!s.sync || tx) { hist = []; since = now; }
        show('dvGaugeSnr', tx ? null : snr(s.snr, s.sync));
        show('dvGaugeVoice', tx || s.voice === undefined ? null
            : voice(s.voice, s.sync ? loudest(hist, s.voice, now) : -120, s.sync, now - since > 1500));
        show('dvGaugeMic', tx ? mic(tx) : null);
        show('dvGaugeTx', tx ? out(tx) : null);
    }

    root.WfDvGauges = { html: html, update: update, snr: snr, voice: voice, mic: mic, out: out, loudest: loudest };
})(typeof window !== 'undefined' ? window : globalThis);
