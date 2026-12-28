// accessible.js - the screen reader page (accessible.html).
//
// A second front end on the same server: the same WebSocket transport
// (transport/websocket-transport.js), the same JSON commands and messages,
// the same RX jitter buffer (rx-jitter.js) and the same TX audio frames as
// index.html. Only the presentation differs: plain HTML controls, text for
// everything that index.html draws, and announcements through two live
// regions. Nothing here changes how index.html behaves.
//
// Scope of this first version: connection and Shared Station sign-in and
// seat, frequency, tuning, VFO A/B and split, mode, filter, transmit, RX audio
// and microphone, the main level controls and the meters. ACCESSIBILITY.md
// lists what the standard page has that this one does not have yet.
//
// When the protocol changes (a message field renamed, a command added), the
// handlers below follow index.html: search for the same `case` there.
(function () {
    'use strict';

    // ------------------------------------------------------------------
    // Small helpers
    // ------------------------------------------------------------------
    function $(id) { return document.getElementById(id); }

    // Two live regions: polite for news, assertive for transmit state and
    // errors. The text is cleared first and set a moment later, so that the
    // same sentence twice in a row is spoken twice; sentences that arrive in
    // that moment are joined, not lost.
    var announceTimers = {}, announcePending = {};
    function announce(text, urgent) {
        var el = $(urgent ? 'a11yAlert' : 'a11yPolite');
        var key = urgent ? 'a' : 'p';
        if (announceTimers[key]) {
            clearTimeout(announceTimers[key]);
            if (announcePending[key] && announcePending[key] !== text) text = announcePending[key] + '. ' + text;
        }
        announcePending[key] = text;
        el.textContent = '';
        announceTimers[key] = setTimeout(function () {
            announceTimers[key] = null; announcePending[key] = '';
            el.textContent = text;
        }, 80);
    }

    // 14074000 -> "14.074 MHz", 14074500 -> "14.0745 MHz",
    // 145212500 -> "145.2125 MHz". At least three decimals, never trailing
    // zeros beyond them: short to listen to, exact to the hertz.
    function formatFreq(hz) {
        if (!(hz > 0)) return 'unknown';
        var mhz = (hz / 1e6).toFixed(6).replace(/0+$/, '');
        var dot = mhz.indexOf('.');
        while (mhz.length - dot - 1 < 3) mhz += '0';
        return mhz + ' MHz';
    }

    // What the operator typed, to hertz. Under 1000 is megahertz (14.074),
    // under a million is kilohertz (14074, 146520), anything larger is hertz.
    // A unit typed after the number (k, khz, m, mhz, hz) wins.
    function parseFreq(text) {
        var t = String(text).trim().toLowerCase().replace(/\s+/g, '').replace(',', '.');
        var unit = null;
        var m = t.match(/^([0-9.]+)(mhz|khz|hz|m|k)?$/);
        if (!m) return 0;
        var v = parseFloat(m[1]);
        if (!(v > 0)) return 0;
        unit = m[2] || '';
        if (unit === 'mhz' || unit === 'm') return Math.round(v * 1e6);
        if (unit === 'khz' || unit === 'k') return Math.round(v * 1e3);
        if (unit === 'hz') return Math.round(v);
        if (v < 1000) return Math.round(v * 1e6);
        if (v < 1e6) return Math.round(v * 1e3);
        return Math.round(v);
    }

    // sMeter is dB relative to S9; one S unit is 6 dB, S0 is -54 (REST_API.md).
    function formatSMeter(db) {
        if (db === null || db === undefined || isNaN(db)) return 'no reading';
        if (db <= 0) return 'S' + Math.max(0, Math.min(9, Math.round((db + 54) / 6)));
        return 'S9 plus ' + Math.round(Math.min(60, db)) + ' dB';
    }

    function pctOf(raw) { return Math.round((raw || 0) / 255 * 100); }
    function rawOf(pct) { return Math.round(pct / 100 * 255); }

    // ------------------------------------------------------------------
    // State, as the server last told it
    // ------------------------------------------------------------------
    var S = {
        connected: false, everConnected: false, rigUp: false, model: '', name: '',
        freq: 0, vfoA: 0, vfoB: 0, vfo: 'A', mode: '', modes: [], filter: null, filters: [],
        split: false, tx: false, sMeter: null, power: null, swr: null, powerOn: true,
        audioAvailable: false, audioRate: 48000, audioOn: false, txAudioAvailable: false
    };
    var access = { shared: false, user: null, can: { control: true, tx: true, admin: true }, denied: {}, needsSeat: {} };
    var seat = {};
    var authSetup = false;

    // ------------------------------------------------------------------
    // Transport and sending
    // ------------------------------------------------------------------
    var transport = new window.WebSocketRigTransport();
    var reconnectTimer = null;
    var pttSentHere = false;
    var closedForSignIn = false;

    // Shared Station: the server refuses what this account or the seat does
    // not allow; saying so here, in words, is the difference between a
    // control that seems dead and one that explains itself.
    // Why the server would refuse this command, for this account or without
    // the seat; '' when it would not.
    function refusal(cmd) {
        if (!access.shared) return '';
        if (access.denied[cmd]) return 'Your account cannot do that: ' + access.denied[cmd] + ' access is needed';
        if (seat.enabled && !seat.mine && access.needsSeat[cmd])
            return seat.holder ? seat.holder.name + ' has the seat. Use Ask for the seat, in the Seat section.'
                               : 'Take the seat first, in the Seat section.';
        return '';
    }
    function send(obj) {
        if (!transport.isOpen()) { announce('Not connected to the server', true); return false; }
        var ownKeyUp = (obj.cmd === 'setPTT' && obj.value === false && pttSentHere) ||
                       (obj.cmd === 'enableMic' && obj.value === false);
        var no = ownKeyUp ? '' : refusal(obj.cmd);
        if (no) { announce(no, true); return false; }
        if (obj.cmd === 'setPTT') pttSentHere = obj.value === true;
        transport.sendCommand(obj);
        return true;
    }

    // A slider dragged with arrow keys sends at most every 120 ms.
    var throttles = {};
    function throttledSend(key, obj) {
        if (throttles[key]) clearTimeout(throttles[key]);
        throttles[key] = setTimeout(function () { throttles[key] = null; send(obj); }, 120);
    }

    function connect() {
        if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null; }
        transport.connect();
    }
    function scheduleReconnect() {
        if (!$('loginSection').hidden) return;      // the sign-in form reconnects
        if (!reconnectTimer) reconnectTimer = setTimeout(connect, 3000);
    }

    transport.addEventListener('open', function () {
        S.connected = true;
        send({ cmd: 'getStatus' });
        // A visitor who signed in kept their audio across the new socket.
        if (S.audioOn) transport.sendCommand({ cmd: 'enableAudio', value: true });
        if (S.everConnected && !closedForSignIn) announce('Connected to the server again');
        closedForSignIn = false;
        S.everConnected = true;
        renderConnection();
    });
    transport.addEventListener('close', function (e) {
        // A socket we replaced ourselves (a visitor signing in: connect()
        // closes the old one) is not the connection going away.
        if (e && e.detail && e.detail.target && e.detail.target !== transport.ws) return;
        var code = e && e.detail && e.detail.code;
        var was = S.connected;
        S.connected = false; S.rigUp = false;
        pttSentHere = false;
        stopTxTimer();
        if (micOn || micStarting) stopMic();
        if (S.audioOn) stopAudio(true);
        S.audioAvailable = false; S.txAudioAvailable = false;
        // 4401: the server wants a session first (Shared Station). That is
        // the sign-in form, not a lost connection.
        closedForSignIn = code === 4401;
        if (code === 4401) { if ($('loginSection').hidden) showLogin('Please sign in.'); }
        else if (was) announce('Connection to the server lost. Trying again.', true);
        renderConnection(); renderAudio(); renderTx();
        scheduleReconnect();
    });
    transport.addEventListener('message', function (e) { handleMessage(e.detail); });
    transport.addEventListener('binary', function (e) { handleBinary(e.detail); });

    // ------------------------------------------------------------------
    // Messages from the server (the same cases as index.html handleMessage)
    // ------------------------------------------------------------------
    function applyCaps(msg) {
        // Only what this radio can do. A message that does not say leaves a
        // button as it is: an older server never says, and shows all.
        if (msg.hasVfoSwap !== undefined) $('swapBtn').hidden = !msg.hasVfoSwap;
        if (msg.hasVfoEqual !== undefined) $('equalBtn').hidden = !msg.hasVfoEqual;
        if (msg.hasSplit !== undefined) $('splitBtn').hidden = !msg.hasSplit;
        if (msg.model) S.model = msg.model;
        if (msg.modes) { S.modes = msg.modes.slice(); renderModes(); }
        if (msg.filters) { S.filters = msg.filters.slice(); renderFilters(); }
        if (msg.audioAvailable) { S.audioAvailable = true; S.audioRate = msg.audioSampleRate || 48000; }
        if (msg.txAudioAvailable !== undefined) S.txAudioAvailable = !!msg.txAudioAvailable;
        renderAudio();
    }

    function applyVfo(msg) {
        if (msg.vfoAFrequency !== undefined) S.vfoA = msg.vfoAFrequency;
        if (msg.vfoBFrequency !== undefined) S.vfoB = msg.vfoBFrequency;
        if (msg.selectedVfo === 'A' || msg.selectedVfo === 'B' || msg.selectedVfo === 'MEM') {
            if (S.vfo !== msg.selectedVfo && S.everConnected && S.freq) announce('VFO ' + msg.selectedVfo);
            S.vfo = msg.selectedVfo;
        }
        var f = 0;
        if (S.vfo === 'MEM') { if (msg.frequency !== undefined) f = msg.frequency; }
        else if (msg.vfoAFrequency !== undefined || msg.vfoBFrequency !== undefined) f = S.vfo === 'A' ? S.vfoA : S.vfoB;
        else if (msg.frequency !== undefined) f = msg.frequency;
        if (f > 0) setFreq(f);
        renderVfo();
    }

    function handleMessage(msg) {
        switch (msg.type) {
        case 'rigInfo':
            if (msg.name !== undefined) S.name = msg.name || '';
            if (msg.connected) { S.rigUp = true; applyCaps(msg); }
            else if (msg.connected === false) { S.rigUp = false; }
            renderConnection();
            sayConnectionOnce();
            break;
        case 'rigConnected':
            S.rigUp = true;
            applyCaps(msg);
            renderConnection();
            announce('Radio connected' + (S.model ? ': ' + S.model : ''));
            setTimeout(function () { send({ cmd: 'getStatus' }); }, 1500);
            break;
        case 'status':
            // A tab opened before a server upgrade reloads to get the page
            // that matches the new server (the same guard as index.html).
            if (msg.buildId !== undefined) {
                if (window._srvBuildId && window._srvBuildId !== msg.buildId) { location.reload(); return; }
                window._srvBuildId = msg.buildId;
            }
            applyRadio(msg);
            break;
        case 'update':
            applyRadio(msg);
            if (msg.powerState !== undefined) {
                if (S.powerOn !== !!msg.powerState) announce(msg.powerState ? 'Radio is on' : 'Radio is off');
                S.powerOn = !!msg.powerState;
                renderConnection();
            }
            break;
        case 'meters':
            applyMeters(msg);
            if (msg.transmitting !== undefined) setTx(!!msg.transmitting);
            break;
        case 'audioAvailable':
            if (msg.available) { S.audioAvailable = true; S.audioRate = msg.sampleRate || 48000; }
            else { S.audioAvailable = false; if (S.audioOn) stopAudio(true); }
            if (msg.txAudioAvailable !== undefined) S.txAudioAvailable = !!msg.txAudioAvailable;
            renderAudio();
            break;
        case 'audioStatus':
            if (msg.enabled && msg.sampleRate) S.audioRate = msg.sampleRate;
            break;
        case 'audioError':
            announce('Audio problem on the server: ' + (msg.reason || 'unknown'), true);
            break;
        case 'access':
            applyAccess(msg);
            break;
        case 'authRequired':
            authSetup = !!msg.setupRequired;
            showLogin(msg.reason || '');
            break;
        case 'stationFull':
            announce('The station is full (' + msg.max + ' connections). Reload the page to try again.', true);
            break;
        case 'seat':
            seat = msg || {};
            renderSeat();
            break;
        case 'seatLost':
            pttSentHere = false;
            stopTxTimer();
            if (micOn || micStarting) stopMic();
            announce('You lost the seat' + (msg.to ? ' to ' + msg.to : '') + (msg.reason ? ': ' + msg.reason : ''), true);
            break;
        case 'seatNotice':
            if (msg.text) announce(msg.text);
            break;
        case 'denied':
            announce(msg.reason || ('That needs ' + msg.need + ' access'), true);
            if (msg.cmd === 'setPTT') { pttSentHere = false; stopTxTimer(); renderTx(); }
            if (msg.cmd === 'enableMic' && (micOn || micStarting)) stopMic();
            break;
        case 'error':
            if (msg.message) console.error('Server error:', msg.message);
            break;
        }
    }

    function applyRadio(msg) {
        applyVfo(msg);
        if (msg.mode !== undefined) setMode(msg.mode);
        if (msg.filter !== undefined) setFilter(msg.filter);
        if (msg.split !== undefined) { S.split = !!msg.split; renderVfo(); }
        if (msg.transmitting !== undefined) setTx(!!msg.transmitting);
        ['afGain', 'rfGain', 'squelch', 'rfPower', 'micGain'].forEach(function (k) {
            if (msg[k] !== undefined) setLevel(k, msg[k]);
        });
        applyMeters(msg);
    }

    function applyMeters(msg) {
        if (msg.sMeter !== undefined) S.sMeter = msg.sMeter;
        if (msg.powerMeter !== undefined) S.power = msg.powerMeter;
        if (msg.swrMeter !== undefined) S.swr = msg.swrMeter;
        renderMeterThrottled();
    }

    function applyAccess(msg) {
        access.shared = !!msg.shared;
        access.anonymous = access.shared && !!msg.anonymous;
        access.role = msg.role || '';
        if (access.anonymous) authSetup = !!msg.setupRequired;
        if (!access.shared) {
            access = { shared: false, user: null, can: { control: true, tx: true, admin: true }, denied: {}, needsSeat: {} };
        } else {
            access.user = msg.user || null;
            access.can = msg.can || { control: false, tx: false, admin: false };
            access.denied = msg.denied || {};
            access.needsSeat = msg.needsSeat || {};
        }
        renderConnection();
        renderSeat();
        renderAccount();
    }

    // ------------------------------------------------------------------
    // Frequency
    // ------------------------------------------------------------------
    var freqAnnounceTimer = null;
    function setFreq(hz) {
        if (hz === S.freq) return;
        var first = !S.freq;
        S.freq = hz;
        $('freqText').textContent = formatFreq(hz);
        // The knob sends a stream of updates: speak where it stopped. The
        // first reading after the page opens is shown, not spoken.
        if (!first && $('optFreq').checked) {
            if (freqAnnounceTimer) clearTimeout(freqAnnounceTimer);
            freqAnnounceTimer = setTimeout(function () {
                freqAnnounceTimer = null;
                announce(formatFreq(S.freq));
            }, 700);
        }
    }

    function tune(dir) {
        if (!(S.freq > 0)) { announce('The frequency is not known yet'); return; }
        var step = parseInt($('stepSel').value, 10) || 1000;
        // Steps of 1 kHz and up land on the step grid, like index.html's
        // arrow keys; smaller steps move from where the VFO is.
        var f = step >= 1000
            ? (dir > 0 ? Math.floor(S.freq / step) * step + step : Math.ceil(S.freq / step) * step - step)
            : S.freq + dir * step;
        if (f > 0) send({ cmd: 'setFrequency', value: f });
    }

    $('freqForm').addEventListener('submit', function (ev) {
        ev.preventDefault();
        var hz = parseFreq($('freqInput').value);
        if (!hz) { announce('That is not a frequency. Try 14.074 or 7074.', true); return; }
        if (send({ cmd: 'setFrequency', value: hz })) {
            $('freqInput').value = '';
            if (!$('optFreq').checked) announce('Going to ' + formatFreq(hz));
        }
    });
    $('tuneUpBtn').addEventListener('click', function () { tune(1); });
    $('tuneDownBtn').addEventListener('click', function () { tune(-1); });

    // ------------------------------------------------------------------
    // VFO and split
    // ------------------------------------------------------------------
    function renderVfo() {
        var other = S.vfo === 'A' ? S.vfoB : S.vfoA;
        var t = S.vfo === 'MEM' ? 'Memory mode.' : 'VFO ' + S.vfo + '.';
        if (S.vfo !== 'MEM' && other > 0) t += ' VFO ' + (S.vfo === 'A' ? 'B' : 'A') + ' is ' + formatFreq(other) + '.';
        if (S.split) t += ' Split is on.';
        $('vfoText').textContent = t;
        $('vfoABtn').setAttribute('aria-pressed', String(S.vfo === 'A'));
        $('vfoBBtn').setAttribute('aria-pressed', String(S.vfo === 'B'));
        $('splitBtn').setAttribute('aria-pressed', String(S.split));
    }
    // Say what the radio did, not what it was asked: `happened` looks at the
    // radio's own report, `late` is said when that has not come in 5 seconds.
    var vfoTimer = null;
    function afterVfoCommand(happened, late) {
        clearInterval(vfoTimer);
        var end = Date.now() + 5000;
        vfoTimer = setInterval(function () {
            var t = happened();
            if (!t && Date.now() < end) return;
            clearInterval(vfoTimer);
            announce(t || late);
        }, 100);
    }
    $('vfoABtn').addEventListener('click', function () { send({ cmd: 'selectVFO', value: 'A' }); });
    $('vfoBBtn').addEventListener('click', function () { send({ cmd: 'selectVFO', value: 'B' }); });
    // Nothing to wait for when A and B are alike: the radio's report cannot
    // show a swap or a copy, so it is said at once.
    function sameAlready(a, b) {
        if (a !== b) return false;
        clearInterval(vfoTimer);
        announce('A and B have the same frequency');
        return true;
    }
    $('swapBtn').addEventListener('click', function () {
        var a = S.vfoA, b = S.vfoB;
        if (!send({ cmd: 'swapVFO' }) || sameAlready(a, b)) return;
        afterVfoCommand(function () { return S.vfoA === b && S.vfoB === a && 'Swapped A and B'; },
                        'The radio has not shown a swap');
    });
    $('equalBtn').addEventListener('click', function () {
        // Icom and Kenwood copy the VFO in use to the other, Yaesu always A to
        // B: which one kept its frequency tells.
        var a = S.vfoA, b = S.vfoB;
        if (!send({ cmd: 'equalizeVFO' }) || sameAlready(a, b)) return;
        afterVfoCommand(function () {
            if (S.vfoA !== S.vfoB) return '';
            return S.vfoA === a ? 'Copied A to B' : S.vfoB === b ? 'Copied B to A' : '';
        }, 'The radio has not shown a copy');
    });
    $('splitBtn').addEventListener('click', function () {
        var want = !S.split;
        if (!send({ cmd: 'setSplit', value: want })) return;
        afterVfoCommand(function () { return S.split === want && (want ? 'Split on' : 'Split off'); },
                        'The radio has not confirmed split ' + (want ? 'on' : 'off'));
    });

    // ------------------------------------------------------------------
    // Mode and filter
    // ------------------------------------------------------------------
    function renderModes() {
        var sel = $('modeSel');
        sel.innerHTML = '';
        var list = S.modes.slice();
        if (S.mode && list.indexOf(S.mode) < 0) list.unshift(S.mode);
        list.forEach(function (m) {
            var o = document.createElement('option');
            o.value = m; o.textContent = m;
            sel.appendChild(o);
        });
        sel.value = S.mode;
    }
    function setMode(mode) {
        if (mode === null) mode = '';
        if (mode === S.mode) return;
        var had = S.mode;
        S.mode = mode;
        if (S.modes.indexOf(mode) < 0) renderModes();
        if (document.activeElement !== $('modeSel')) $('modeSel').value = mode;
        if (had && mode && $('optMode').checked) announce('Mode ' + mode);
    }
    $('modeSel').addEventListener('change', function () {
        var v = $('modeSel').value;
        if (v && v !== S.mode) send({ cmd: 'setMode', value: v });
    });

    function filterName(num) {
        for (var i = 0; i < S.filters.length; i++) if (S.filters[i].num === num) return S.filters[i].name || ('Filter ' + num);
        return 'Filter ' + num;
    }
    function renderFilters() {
        var sel = $('filterSel');
        sel.innerHTML = '';
        var list = S.filters.length ? S.filters : [{ num: 1, name: 'FIL1' }, { num: 2, name: 'FIL2' }, { num: 3, name: 'FIL3' }];
        list.forEach(function (f) {
            var o = document.createElement('option');
            o.value = String(f.num); o.textContent = f.name || ('Filter ' + f.num);
            sel.appendChild(o);
        });
        if (S.filter !== null) sel.value = String(S.filter);
    }
    function setFilter(num) {
        if (num === S.filter) return;
        var had = S.filter;
        S.filter = num;
        if (!$('filterSel').options.length) renderFilters();
        if (document.activeElement !== $('filterSel')) $('filterSel').value = num === null ? '' : String(num);
        if (had !== null && num !== null && $('optMode').checked) announce(filterName(num));
    }
    $('filterSel').addEventListener('change', function () {
        var v = parseInt($('filterSel').value, 10);
        if (v && v !== S.filter) send({ cmd: 'setFilter', value: v });
    });

    // ------------------------------------------------------------------
    // Levels: 0-255 on the wire, percent on the page
    // ------------------------------------------------------------------
    var levelTouched = {};
    function setLevel(id, raw) {
        var el = $(id);
        if (!el) return;
        // Leave a slider alone while the operator is moving it.
        if (document.activeElement === el && Date.now() - (levelTouched[id] || 0) < 1500) return;
        el.value = pctOf(raw);
        el.setAttribute('aria-valuetext', pctOf(raw) + ' percent');
    }
    ['afGain', 'rfGain', 'squelch', 'rfPower', 'micGain'].forEach(function (id) {
        var el = $(id);
        el.setAttribute('aria-valuetext', el.value + ' percent');
        el.addEventListener('input', function () {
            levelTouched[id] = Date.now();
            el.setAttribute('aria-valuetext', el.value + ' percent');
            throttledSend(id, { cmd: el.dataset.cmd, value: rawOf(parseInt(el.value, 10)) });
        });
    });

    // ------------------------------------------------------------------
    // Meters
    // ------------------------------------------------------------------
    function meterSentence() {
        if (S.tx) {
            var p = S.power !== null ? Math.round(S.power) + ' watts' : 'power not known';
            var w = S.swr !== null ? ', SWR ' + (Math.round(S.swr * 10) / 10) : '';
            return 'Transmitting, ' + p + w;
        }
        return 'S-meter ' + formatSMeter(S.sMeter);
    }
    var meterRenderPending = false;
    function renderMeterThrottled() {
        // Meters arrive many times a second; the text follows at 2 Hz and is
        // not a live region, so it is read only when asked for.
        if (meterRenderPending) return;
        meterRenderPending = true;
        setTimeout(function () { meterRenderPending = false; $('meterText').textContent = meterSentence(); }, 500);
    }
    $('readMeterBtn').addEventListener('click', function () { announce(meterSentence()); });

    // ------------------------------------------------------------------
    // Transmit
    // ------------------------------------------------------------------
    var TX_LIMIT_MS = 180000;   // the same three minutes as index.html's PTT latch
    var txTimer = null;
    function startTxTimer() {
        stopTxTimer();
        txTimer = setTimeout(function () {
            txTimer = null;
            unkey();
            announce('Transmit time limit reached. Back to receive.', true);
        }, TX_LIMIT_MS);
    }
    function stopTxTimer() { if (txTimer) { clearTimeout(txTimer); txTimer = null; } }

    // Any CW mode the radio names: Icom CW / CW-R, Yaesu CW-U / CW-L, Kenwood CW-R.
    function isCwName(m) { return /^CW(-[A-Z]+)?$/.test(m || ''); }
    function isCw() { return isCwName(S.mode); }

    function key() {
        if (S.tx || pttSentHere) return;
        // Ahead of the audio checks: an account that may not transmit, or an
        // operator without the seat, is not sent to switch the audio on first.
        var no = refusal('setPTT');
        if (no) { announce(no, true); return; }
        if (!isCw()) {
            if (S.audioAvailable && !S.audioOn) { announce('Turn on Receive audio first, in the Audio section.', true); return; }
            if (S.txAudioAvailable && window.isSecureContext && !micOn) { announce('Turn on the Microphone first, in the Audio section.', true); return; }
        }
        flushRx();
        if (send({ cmd: 'setPTT', value: true })) startTxTimer();
        renderTx();
    }
    var releaseTimer = null;
    function unkey() {
        stopTxTimer();
        if (!pttSentHere && !S.tx) return;
        // 300 ms for the last of the TX audio to reach the radio (index.html).
        if (releaseTimer) clearTimeout(releaseTimer);
        releaseTimer = setTimeout(function () {
            releaseTimer = null;
            send({ cmd: 'setPTT', value: false });
            renderTx();
        }, 300);
    }
    function togglePtt() { if (S.tx || pttSentHere) unkey(); else key(); }

    // Alt+Shift+X: back to receive from anywhere. It reaches the page from
    // inside a text box, where a screen reader in focus mode keeps the first
    // Escape for itself (NVDA, on a real FT-991A: the radio stayed on transmit
    // until a second Escape). It stops only this page's own transmission, so
    // it needs no seat. setTx says "Receiving" when the radio reports it.
    function stopTx() {
        if (S.tx || pttSentHere) unkey();
        else announce('Nothing to stop. Receiving.', true);
    }

    function setTx(tx) {
        if (tx === S.tx) return;
        S.tx = tx;
        if (!tx) { stopTxTimer(); pttSentHere = false; }
        // In CW the gate lets a key through without audio or a microphone (the
        // radio's keyer makes the signal), so say why it keyed.
        announce(tx ? (isCw() ? 'Transmitting, CW' : 'Transmitting') : 'Receiving', true);
        renderTx();
        $('meterText').textContent = meterSentence();
    }
    function renderTx() {
        var on = S.tx || pttSentHere;
        $('txState').textContent = S.tx ? 'Transmitting' : 'Receiving';
        $('txState').className = S.tx ? 'on' : '';
        $('pttBtn').setAttribute('aria-pressed', String(on));
    }
    $('pttBtn').addEventListener('click', togglePtt);
    window.addEventListener('pagehide', function () { if (pttSentHere) transport.sendCommand({ cmd: 'setPTT', value: false }); });

    // ------------------------------------------------------------------
    // RX audio: the same worklet and jitter buffer as index.html
    // ------------------------------------------------------------------
    var audioCtx = null, gainNode = null, workletNode = null, scriptNode = null, jb = null, useWorklet = false;

    function savedVolume() {
        try { var v = parseInt(localStorage.getItem('wfA11yVolume'), 10); return isNaN(v) ? 100 : v; } catch (e) { return 100; }
    }
    function volumeGain() { var v = parseInt($('volSlider').value, 10) / 100; return v * v; }

    function startAudio() {
        if (!S.audioAvailable) { announce('This server has no receive audio from the radio', true); return; }
        if (audioCtx) stopAudio(true);
        audioCtx = new (window.AudioContext || window.webkitAudioContext)({ sampleRate: S.audioRate });
        audioCtx.resume().catch(function () {});
        gainNode = audioCtx.createGain();
        gainNode.gain.value = volumeGain();
        gainNode.connect(audioCtx.destination);
        var opts = { lockMs: 0, targetMs: 0 };
        if (audioCtx.audioWorklet && window.isSecureContext) {
            var url = window.wfRxWorkletUrl();
            audioCtx.audioWorklet.addModule(url).then(function () {
                URL.revokeObjectURL(url);
                if (!audioCtx) return;
                workletNode = new AudioWorkletNode(audioCtx, 'wfweb-audio-processor', { processorOptions: opts });
                workletNode.connect(gainNode);
                useWorklet = true;
                audioStarted();
            }).catch(function () { URL.revokeObjectURL(url); startScriptProcessor(opts); });
        } else {
            startScriptProcessor(opts);
        }
    }
    function startScriptProcessor(opts) {
        if (!audioCtx) return;
        jb = new window.WfJitterBuffer(audioCtx.sampleRate, opts);
        scriptNode = audioCtx.createScriptProcessor(4096, 0, 1);
        scriptNode.onaudioprocess = function (e) { jb.pull(e.outputBuffer.getChannelData(0)); };
        scriptNode.connect(gainNode);
        useWorklet = false;
        audioStarted();
    }
    function audioStarted() {
        if (send({ cmd: 'enableAudio', value: true })) {
            S.audioOn = true;
            announce('Receive audio on');
        } else {
            stopAudio(true);
        }
        renderAudio();
    }
    function stopAudio(quiet) {
        if (S.audioOn && transport.isOpen()) transport.sendCommand({ cmd: 'enableAudio', value: false });
        S.audioOn = false;
        if (workletNode) { workletNode.disconnect(); workletNode = null; }
        if (scriptNode) { scriptNode.disconnect(); scriptNode = null; }
        if (gainNode) { gainNode.disconnect(); gainNode = null; }
        jb = null; useWorklet = false;
        if (audioCtx) { audioCtx.close(); audioCtx = null; }
        if (!quiet) announce('Receive audio off');
        renderAudio();
    }
    function flushRx() {
        if (useWorklet && workletNode) workletNode.port.postMessage('flush');
        else if (jb) jb.flush();
    }
    function handleBinary(buf) {
        if (buf.byteLength < 8) return;
        if (new DataView(buf).getUint8(0) !== 0x02 || !S.audioOn) return;   // 0x02: RX audio
        if (audioCtx && audioCtx.state !== 'running') audioCtx.resume().catch(function () {});
        var pcm = new Int16Array(buf, 6);
        var f = new Float32Array(pcm.length);
        for (var i = 0; i < pcm.length; i++) f[i] = pcm[i] / 32768;
        if (useWorklet && workletNode) workletNode.port.postMessage(f, [f.buffer]);
        else if (jb) jb.push(f);
    }
    $('rxAudioBtn').addEventListener('click', function () { if (S.audioOn) stopAudio(false); else startAudio(); });
    $('volSlider').value = savedVolume();
    $('volSlider').setAttribute('aria-valuetext', $('volSlider').value + ' percent');
    $('volSlider').addEventListener('input', function () {
        var v = $('volSlider').value;
        $('volSlider').setAttribute('aria-valuetext', v + ' percent');
        if (gainNode) gainNode.gain.value = volumeGain();
        try { localStorage.setItem('wfA11yVolume', v); } catch (e) {}
    });

    // ------------------------------------------------------------------
    // Microphone: 48 kHz Int16 frames of type 0x03, as index.html sends them
    // ------------------------------------------------------------------
    var micOn = false, micStarting = false, micStream = null, micCtx = null, micNode = null, micSeq = 0;
    var CAPTURE_SRC = [
        'class WfwebCaptureProcessor extends AudioWorkletProcessor {',
        '  process(inputs) {',
        '    var input = inputs[0]; if (!input || !input[0] || input[0].length === 0) return true;',
        '    var s = input[0], o = new Int16Array(s.length);',
        '    for (var i = 0; i < s.length; i++) { var v = Math.max(-1, Math.min(1, s[i])); o[i] = v < 0 ? v * 32768 : v * 32767; }',
        '    this.port.postMessage(o.buffer, [o.buffer]); return true;',
        '  }',
        '}',
        'registerProcessor("wfweb-capture-processor", WfwebCaptureProcessor);'
    ].join('\n');

    function startMic() {
        if (micOn || micStarting) return;
        if (!window.isSecureContext || !navigator.mediaDevices) {
            announce('The microphone needs the secure address of this server, the one starting with https.', true);
            return;
        }
        if (!S.txAudioAvailable) { announce('This server has no transmit audio to the radio', true); return; }
        // Ahead of the browser's own question about the microphone.
        var no = refusal('enableMic');
        if (no) { announce(no, true); return; }
        micStarting = true;
        navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false } })
        .then(function (stream) {
            micStream = stream;
            micCtx = new (window.AudioContext || window.webkitAudioContext)({ sampleRate: 48000 });
            var src = micCtx.createMediaStreamSource(stream);
            var url = URL.createObjectURL(new Blob([CAPTURE_SRC], { type: 'application/javascript' }));
            return micCtx.audioWorklet.addModule(url).then(function () {
                URL.revokeObjectURL(url);
                micNode = new AudioWorkletNode(micCtx, 'wfweb-capture-processor');
                src.connect(micNode);
                micNode.port.onmessage = function (e) {
                    if (!micOn || !transport.isOpen()) return;
                    var pcm = e.data, frame = new ArrayBuffer(6 + pcm.byteLength), v = new DataView(frame);
                    v.setUint8(0, 0x03); v.setUint8(1, 0);
                    v.setUint16(2, micSeq++ & 0xffff, true); v.setUint16(4, 0, true);
                    new Uint8Array(frame, 6).set(new Uint8Array(pcm));
                    transport.sendAudioFrame(frame);
                };
                micStarting = false;
                var t = stream.getAudioTracks()[0];
                if (send({ cmd: 'enableMic', value: true, device: t ? (t.label || '') : '' })) {
                    micOn = true;
                    announce('Microphone on');
                } else {
                    stopMic(true);
                }
                renderAudio();
            });
        })
        .catch(function (err) {
            micStarting = false;
            stopMic(true);
            announce('The microphone could not start: ' + (err && err.message ? err.message : err), true);
        });
    }
    function stopMic(quiet) {
        if (micOn && transport.isOpen()) send({ cmd: 'enableMic', value: false });
        var was = micOn;
        micOn = false; micStarting = false; micSeq = 0;
        if (micNode) { micNode.disconnect(); micNode = null; }
        if (micStream) { micStream.getTracks().forEach(function (t) { t.stop(); }); micStream = null; }
        if (micCtx) { micCtx.close(); micCtx = null; }
        if (was && !quiet) announce('Microphone off');
        renderAudio();
    }
    $('micBtn').addEventListener('click', function () { if (micOn) { unkey(); stopMic(false); } else startMic(); });

    function renderAudio() {
        $('rxAudioBtn').setAttribute('aria-pressed', String(S.audioOn));
        $('micBtn').setAttribute('aria-pressed', String(micOn));
        var t = [];
        if (S.connected && S.rigUp) {
            if (!S.audioAvailable) t.push('This server has no receive audio from the radio.');
            if (!S.txAudioAvailable) t.push('This server has no transmit audio to the radio.');
            else if (!window.isSecureContext) t.push('The microphone needs the https address of this server.');
        }
        $('audioText').textContent = t.join(' ');
    }

    // ------------------------------------------------------------------
    // Connection line
    // ------------------------------------------------------------------
    // Say once, a moment after the first rigInfo, whether the radio is there.
    // The line under the heading is read only if NVDA's reading of the page
    // starts at the top, which it often does not (it began at the links below
    // the line in a run on Windows, 2026-12-20).
    var connSpoken = false;
    function sayConnectionOnce() {
        if (connSpoken) return;
        connSpoken = true;
        setTimeout(function () { announce($('connText').textContent); }, 1000);
    }

    function renderConnection() {
        var t;
        // The sign-in form holds the reconnect (scheduleReconnect): nothing
        // is tried again until somebody signs in.
        if (!S.connected) t = $('loginSection').hidden ? 'Not connected to the server. Trying again every few seconds.'
                                                       : 'Not connected to the server. Sign in to connect.';
        else if (!S.rigUp) t = 'Connected to the server. The radio is not connected.';
        else if (!S.powerOn) t = 'Connected. The radio is switched off.';
        else t = 'Connected to ' + (S.model || 'the radio') + '.';
        if (access.shared && access.user) t += ' Signed in as ' + access.user.name + '.';
        $('connText').textContent = t;
        $('rigName').textContent = S.name ? '- ' + S.name : (S.model ? '- ' + S.model : '');
        document.title = 'wfweb' + (S.name || S.model ? ' - ' + (S.name || S.model) : '') + ' - accessible page';
    }

    // ------------------------------------------------------------------
    // Shared Station: sign-in and the seat
    // ------------------------------------------------------------------
    var signingOut = false;
    // asVisitor: opened by a visitor's Sign in button, who may put it away
    // again (Cancel) and go on listening. The server asking (authRequired)
    // has no Cancel: there is nothing to go back to.
    function showLogin(reason, asVisitor) {
        // Our own Sign out comes back as authRequired + close 4401 ("logged
        // out"): say it in words, once, and put the form up.
        if (signingOut) { signingOut = false; reason = 'You are signed out.'; announce('Signed out', true); }
        $('accountSection').hidden = true;
        hidePasswordForm();
        $('loginSection').hidden = false;
        $('loginCancelBtn').hidden = !asVisitor;
        $('loginReason').textContent = reason || 'This station asks you to sign in.';
        $('loginSetupNote').hidden = !authSetup;
        $('loginError').textContent = '';
        renderConnection();
        $('loginUser').focus();
    }
    function hideLogin() {
        $('loginSection').hidden = true;
        $('loginCancelBtn').hidden = true;
        $('loginPass').value = '';
        $('loginError').textContent = '';
        renderConnection();
    }
    $('loginCancelBtn').addEventListener('click', function () {
        hideLogin();
        renderAccount();
        if (!$('accountSection').hidden) $('signInBtn').focus();
        if (!S.connected) scheduleReconnect();   // held while the form was up
    });
    $('signInBtn').addEventListener('click', function () {
        showLogin('Sign in with your account to do more than a visitor can.', true);
    });

    $('loginForm').addEventListener('submit', function (ev) {
        ev.preventDefault();
        $('loginBtn').disabled = true;
        $('loginError').textContent = '';
        fetch('/api/v1/auth/login', {
            method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ username: $('loginUser').value.trim(), password: $('loginPass').value })
        }).then(function (r) {
            return r.json().catch(function () { return {}; }).then(function (j) { return { ok: r.ok, status: r.status, body: j }; });
        }).then(function (res) {
            $('loginBtn').disabled = false;
            if (!res.ok) {
                var text = res.body.error || ('Sign-in failed (' + res.status + ')');
                if (res.status === 429 && res.body.retryAfter) text += '. Try again in ' + res.body.retryAfter + ' seconds.';
                $('loginError').textContent = text;
                return;
            }
            hideLogin();
            announce('Signed in');
            $('freqHead').focus();
            // A fresh socket carries the new session cookie. A visitor's open
            // one is replaced (connect() closes it): no "lost" or "connected
            // again" for that.
            closedForSignIn = true;
            connect();
        }).catch(function (err) {
            $('loginBtn').disabled = false;
            $('loginError').textContent = 'Sign-in failed: ' + err;
        });
    });

    // ------------------------------------------------------------------
    // Shared Station: the signed-in account (change password, sign out),
    // or a visitor's Sign in
    // ------------------------------------------------------------------
    function visitorText(role) {
        if (role === 'control') return 'You are a visitor: you can listen and tune the radio, but not transmit.';
        if (role === 'listen') return 'You are a visitor: you can listen, but not operate.';
        return 'You are a visitor.';
    }
    function renderAccount() {
        var u = access.shared ? access.user : null;
        var visitor = access.shared && access.anonymous;
        // Not while the sign-in form is up: it stands in for this section.
        $('accountSection').hidden = !(u || visitor) || !$('loginSection').hidden;
        $('visitorButtons').hidden = !visitor;
        $('memberButtons').hidden = !u;
        if (!u) hidePasswordForm();
        if (visitor) {
            $('accountText').textContent = visitorText(access.role) + ' Sign in to do more.';
        } else if (u) {
            $('accountText').textContent = 'Signed in as ' + u.name + ', ' + u.role +
                (u.callsign ? ', callsign ' + u.callsign : '') + '.';
        }
    }

    function hidePasswordForm() {
        $('pwForm').hidden = true;
        $('pwOpenBtn').setAttribute('aria-expanded', 'false');
        ['pwCurrent', 'pwNew', 'pwRepeat'].forEach(function (id) { $(id).value = ''; });
        $('pwError').textContent = '';
        $('pwSaveBtn').disabled = false;
    }

    $('pwOpenBtn').addEventListener('click', function () {
        if (!$('pwForm').hidden) { hidePasswordForm(); return; }
        hidePasswordForm();
        $('pwForm').hidden = false;
        $('pwOpenBtn').setAttribute('aria-expanded', 'true');
        $('pwCurrent').focus();
    });
    $('pwCancelBtn').addEventListener('click', function () {
        hidePasswordForm();
        $('pwOpenBtn').focus();
    });
    $('pwForm').addEventListener('submit', function (ev) {
        ev.preventDefault();
        var cur = $('pwCurrent').value, next = $('pwNew').value;
        // Cleared first, so the same message made twice is read again.
        function fail(text, field) {
            $('pwError').textContent = '';
            if (field) $(field).focus();
            setTimeout(function () { $('pwError').textContent = text; }, 50);
        }
        if (!cur) return fail('Type your current password.', 'pwCurrent');
        if (next.length < 8) return fail('The new password needs at least 8 characters.', 'pwNew');
        if (next !== $('pwRepeat').value) return fail('The two new passwords are different. Type them again.', 'pwRepeat');
        $('pwError').textContent = '';
        $('pwSaveBtn').disabled = true;
        fetch('/api/v1/auth/password', {
            method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ current: cur, password: next })
        }).then(function (r) {
            return r.json().catch(function () { return {}; }).then(function (j) { return { ok: r.ok, status: r.status, body: j }; });
        }).then(function (res) {
            $('pwSaveBtn').disabled = false;
            if (res.ok) {
                hidePasswordForm();
                announce('Password changed. Other devices signed in to this account are signed out.', true);
                $('pwOpenBtn').focus();
                return;
            }
            if (res.status === 403 && /current password/.test(res.body.error || ''))
                return fail('The current password is wrong.', 'pwCurrent');
            if (res.status === 429)
                return fail('Too many wrong passwords.' + (res.body.retryAfter
                    ? ' Try again in ' + res.body.retryAfter + ' seconds.' : ' Try again later.'));
            fail('The password was not changed: ' + (res.body.error || ('error ' + res.status)) + '.');
        }).catch(function (err) {
            $('pwSaveBtn').disabled = false;
            fail('The password was not changed: ' + err + '.');
        });
    });

    // The server ends the session and closes the socket with 4401; the
    // sign-in form comes up from that (showLogin).
    $('signOutBtn').addEventListener('click', function () {
        signingOut = true;
        fetch('/api/v1/auth/logout', { method: 'POST', credentials: 'same-origin' })
            .then(function (r) { if (!r.ok) throw new Error('error ' + r.status); })
            .catch(function (err) { signingOut = false; announce('Sign out failed: ' + err.message, true); });
    });

    function seatButton(label, cmd, extra) {
        var b = document.createElement('button');
        b.type = 'button';
        b.textContent = label;
        b.dataset.key = cmd + (extra && extra.accept !== undefined ? ':' + extra.accept : '');
        b.addEventListener('click', function () {
            var o = extra || {};
            o.cmd = cmd;
            transport.sendCommand(o);   // seat commands are never refused locally
        });
        return b;
    }
    var lastSeatText = '';
    function renderSeat() {
        var on = access.shared && seat.enabled;
        $('seatSection').hidden = !on;
        if (!on) return;
        var h = seat.holder, box = $('seatButtons'), t;
        var canAsk = access.can.control;
        // The buttons are rebuilt on every seat message. A screen reader
        // user on one of them (say, just after Take the seat) must not be
        // dropped onto the page body: focus goes to the button with the
        // same command, else the first one, else the seat text.
        var had = box.contains(document.activeElement) ? document.activeElement.dataset.key : null;
        box.innerHTML = '';
        if (seat.mine) {
            t = 'You have the seat.';
            box.appendChild(seatButton('Release the seat', 'seatRelease'));
            if (seat.request) {
                t += ' ' + seat.request.name + ' asks for the seat.';
                box.appendChild(seatButton('Hand over', 'seatHandover', { accept: true }));
                box.appendChild(seatButton('Decline', 'seatHandover', { accept: false }));
            }
        } else if (seat.offer) {
            t = 'The seat is free for you for ' + seat.offer.secs + ' seconds.';
            box.appendChild(seatButton('Take the seat', 'seatAccept'));
            box.appendChild(seatButton('Pass', 'seatCancel'));
        } else if (h) {
            if (seat.requested) { t = 'You asked ' + h.name + ' for the seat.'; box.appendChild(seatButton('Withdraw the request', 'seatCancel')); }
            else if (seat.position) { t = h.name + ' has the seat. You are number ' + seat.position + ' in line.'; box.appendChild(seatButton('Leave the line', 'seatCancel')); }
            else {
                t = h.name + ' has the seat.';
                var r = seat.reservation;
                if (canAsk && r && r.mine) box.appendChild(seatButton('Take the seat (your reserved time)', 'seatTake'));
                else if (canAsk) box.appendChild(seatButton('Ask for the seat', 'seatTake'));
            }
        } else if (seat.grace) {
            t = 'The seat is kept for ' + seat.grace.name + ', who dropped off.';
        } else if (seat.reservation && !seat.reservation.mine) {
            t = 'The seat is reserved for ' + seat.reservation.name + '.';
        } else {
            t = 'Nobody has the seat.';
            if (canAsk) box.appendChild(seatButton('Take the seat', 'seatTake'));
        }
        if (!canAsk && !seat.mine) t += ' Your account can listen but not operate.';
        $('seatText').textContent = t;
        if (had !== null) {
            var next = box.querySelector('button[data-key="' + had + '"]') || box.querySelector('button');
            if (next) next.focus();
            else { $('seatText').setAttribute('tabindex', '-1'); $('seatText').focus(); }
        }
        // Speak changes of who has the seat, not the seconds ticking down.
        var spoken = t.replace(/ for \d+ seconds/, '');
        if (spoken !== lastSeatText) { lastSeatText = spoken; announce(spoken); }
    }

    // ------------------------------------------------------------------
    // Keyboard: Alt+Shift chords, and Escape. Plain keys are left alone, so
    // screen reader browse keys and form controls work as everywhere else.
    // ------------------------------------------------------------------
    // The physical key of a chord. Keys sent by a program (an on-screen
    // keyboard, a macro tool, SendInput without a scan code) reach Chrome on
    // Windows with an empty `code`; the legacy keyCode still names the key.
    function chordKey(e) {
        if (e.code) return e.code;
        var c = e.keyCode;
        if (c >= 65 && c <= 90) return 'Key' + String.fromCharCode(c);
        if (c >= 48 && c <= 57) return 'Digit' + (c - 48);
        if (c === 38) return 'ArrowUp';
        if (c === 40) return 'ArrowDown';
        return '';
    }

    document.addEventListener('keydown', function (e) {
        if (e.key === 'Escape') {
            if (S.tx || pttSentHere) { e.preventDefault(); unkey(); }
            return;
        }
        if (!(e.altKey && e.shiftKey) || e.ctrlKey || e.metaKey) return;
        var k = chordKey(e);
        var handled = true;
        if (k === 'KeyF') announce(formatFreq(S.freq) + ', ' + (S.mode || 'mode unknown') + ', ' + (S.vfo === 'MEM' ? 'memory' : 'VFO ' + S.vfo) + (S.split ? ', split' : ''));
        else if (k === 'KeyS') announce(meterSentence());
        else if (k === 'KeyG') $('freqInput').focus();
        else if (k === 'KeyT') togglePtt();
        else if (k === 'KeyX') stopTx();
        else if (k === 'ArrowUp') tune(1);
        else if (k === 'ArrowDown') tune(-1);
        else handled = false;
        if (handled) e.preventDefault();
    });

    // ------------------------------------------------------------------
    // Start
    // ------------------------------------------------------------------
    $('freqHead').tabIndex = -1;
    renderModes(); renderFilters(); renderVfo(); renderTx(); renderAudio(); renderConnection();
    connect();
})();
