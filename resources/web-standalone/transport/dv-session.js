// Digital voice in the Standalone build: what webserver.cpp does around its
// DvModem, for both browser transports (Web Serial and the virtual rig).
// One copy, so the two cannot drift: the transport hands over received
// audio, microphone frames and the key, and gets back messages for the
// page, decoded speech and the modem signal for the rig.
//
// The page speaks the server's protocol:
//   in   setFreeDV {enabled, mode}, setDvId {call, grid}, setFreeDVMonitor {value},
//        setDvReceiver {value}
//   out  freedvStatus {enabled, freedvMode, freedvIdSent, freedvSync, freedvSNR,
//                      freedvFreqOffset, freedvMistune, error?}
//        dvStats {sync, snr, freqOffset, mistune, input, voice, tx}   the live fields:
//                 input: the audio the decoder is given, voice: the speech that comes out
//                 of it, dBFS; tx: our over as the server's `freedvTx`, null while listening
//        radeCallsign {callsign, grid}
//        dvReceiver {dvReceiver, pending?, error?}       the receiver of RADE V2
//
// The host (a transport) supplies:
//   rate              the rig audio rate of both directions (48000)
//   message(obj)      a message for the page
//   playRx(Int16Array)   decoded speech, for the page's RX audio path
//   sendTx(Int16Array, first)   modem signal at the level the rig is fed, for the TX path
//                     (first: the over begins with it); false: it does not get there
// and tells the session txFault('gap' | 'dropped') when the signal did not go out whole.
(function (global) {
    'use strict';

    // A station heard stays readable this long after its signal went.
    var CALLSIGN_KEEP_MS = 10000;

    // The receiver RADE V2 is heard with, remembered in this browser (the
    // server keeps it in its settings file).
    var RECEIVER_KEY = 'wfDvReceiver';

    function storedReceiver() {
        var id = '';
        try { id = global.localStorage.getItem(RECEIVER_KEY) || ''; } catch (e) { /* no storage */ }
        return global.WfDvModes && global.WfDvModes.receiver(id) ? id : global.WfDvModes.receivers[0].id;
    }

    function modeEntry(id) {
        return (global.WfDvModes && global.WfDvModes.find(id)) || null;
    }

    function WfDvSession(host) {
        this._h = host;
        this.enabled = false;
        this.mode = '';
        this.modem = null;
        this.monitor = false;       // MON: hear the raw modem signal, not the decoded speech
        this.idSent = true;
        this.sync = false;
        this._snr = -5;
        this._offset = 0;
        this._mistune = 0;
        this._voice = -120;
        this._over = null;          // our over, for the page's MIC and TX gauges
        this._overTimer = null;
        this._overEnd = null;
        this._call = '';
        this._grid = '';
        this._rxCall = '';
        this._rxGrid = '';
        this._gen = 0;              // a newer start or stop cancels a load in flight
        this._clearTimer = null;
        this._modulePromise = null;
        this.receiver = storedReceiver();
        this._receiverAsked = 0;
    }

    // The modes this build has a WebAssembly module for.
    WfDvSession.MODES = ['RADEV2', 'MONDRIAN', 'MONDRIANLITE', 'NORAV1', 'NORAV2', 'PACEV1'];

    WfDvSession.prototype.canonical = function (id) {
        return global.WfDvModes ? global.WfDvModes.canonical(id) : String(id || '').toUpperCase();
    };

    WfDvSession.prototype.status = function (extra) {
        var m = modeEntry(this.mode);
        var o = {
            type: 'freedvStatus',
            enabled: this.enabled,
            freedvMode: this.mode,
            freedvIdSent: this.idSent,
            freedvSync: this.sync,
            freedvSNR: this._snr,
            freedvTx: this._txInfo()
        };
        if (m && m.hasFreqOffset) o.freedvFreqOffset = this._offset;
        if (m && m.hasMistune) o.freedvMistune = this._mistune;
        if (extra) for (var k in extra) o[k] = extra[k];
        return o;
    };

    // The live fields, for the page's indicator.
    WfDvSession.prototype._postStats = function () {
        this._h.message({ type: 'dvStats', sync: this.sync, snr: this._snr, freqOffset: this._offset,
            mistune: this._mistune, input: this._inputDb(), voice: this.sync ? Math.round(this._voice) : -120,
            tx: this._txInfo() });
    };

    // Our over in the server's words (addDvStatus in webserver.cpp).
    WfDvSession.prototype._txInfo = function () {
        var o = this._over;
        return o && { ms: Date.now() - o.at, mic: Math.round(o.mic), heard: Math.round(o.heard),
            gain: Math.round(o.gain), clip: o.clip, out: o.out, fault: o.fault };
    };

    WfDvSession.prototype._overBegins = function () {
        var self = this;
        this._overStops();
        this._over = { at: Date.now(), mic: -120, heard: -120, gain: 0, clip: false, out: false, first: true, fault: '' };
        // By the clock, not by what comes in: a microphone that sends
        // nothing is what one of the gauges is for.
        this._overTimer = setInterval(function () { self._postStats(); }, 200);
        this._postStats();
    };

    WfDvSession.prototype._overStops = function () {
        clearInterval(this._overTimer);
        clearTimeout(this._overEnd);
        this._overEnd = null;
        this._over = null;
    };

    // The key is up `afterMs` from now.
    WfDvSession.prototype._overEnds = function (afterMs) {
        var self = this;
        if (!this._over) return;
        clearTimeout(this._overEnd);
        this._overEnd = setTimeout(function () { self._overStops(); self._postStats(); }, afterMs);
    };

    // The transport could not send the signal whole: 'gap' or 'dropped'.
    WfDvSession.prototype.txFault = function (what) {
        if (this._over && !this._over.fault) this._over.fault = what;
    };

    // The microphone was switched off.
    WfDvSession.prototype.forgetMic = function () {
        if (this.modem) this.modem.forgetMic();
    };

    WfDvSession.prototype._setStation = function (call, grid) {
        this._rxCall = call;
        this._rxGrid = grid;
        this._h.message({ type: 'radeCallsign', callsign: call, grid: grid });
    };

    // The station shown goes away a while from now.
    WfDvSession.prototype._keepStationAWhile = function () {
        var self = this;
        this._stopClearTimer();
        this._clearTimer = setTimeout(function () {
            self._clearTimer = null;
            self._setStation('', '');
        }, CALLSIGN_KEEP_MS);
    };

    WfDvSession.prototype._stopClearTimer = function () {
        if (this._clearTimer) { clearTimeout(this._clearTimer); this._clearTimer = null; }
    };

    // setFreeDV {enabled: true, mode}.  Loads the modem (the WebAssembly is
    // megabytes: fetched on first use, cached by the browser after).
    WfDvSession.prototype.enable = function (mode) {
        var self = this;
        var id = this.canonical(mode || WfDvSession.MODES[0]);
        if (WfDvSession.MODES.indexOf(id) < 0) {
            this._h.message(this.status({ error: 'no such digital voice mode: ' + id }));
            return Promise.resolve(false);
        }
        if (this.enabled && this.mode === id && this.modem) {
            this._h.message(this.status());
            return Promise.resolve(true);
        }
        // From one mode straight to another: the station the old one heard
        // goes from the page with it.
        if (this._rxCall) this._setStation('', '');
        this._teardown();
        var gen = ++this._gen;
        // A literal, so tools/fingerprint-static.py can version the URL.
        // (host.loadModem is the tests' way in: node has no such path.)
        if (!this._modulePromise)
            this._modulePromise = this._h.loadModem ? this._h.loadModem() : import('/wasm/dv-modem.js');
        var choice = modeEntry(id) && modeEntry(id).hasReceivers;
        var receiver;
        return this._modulePromise.then(function (mod) {
            receiver = self.receiver;
            return mod.DvModem.create(id, self._h.rate, choice ? { receiver: receiver, levelling: true } : { levelling: true });
        }).then(function (modem) {
            if (gen !== self._gen) { modem.close(); return false; }
            self._wire(modem);
            self.modem = modem;
            self.mode = id;
            self.enabled = true;
            self.idSent = true;
            modem.setTxId(self._call, self._grid);
            self._h.message(self.status());
            // Chosen while the modem was loading.
            if (choice && receiver !== self.receiver) {
                var want = self.receiver;
                self.receiver = receiver;
                self.setReceiver(want);
            }
            return true;
        }).catch(function (err) {
            // A failed import is not kept: the next press tries again.
            self._modulePromise = null;
            if (gen !== self._gen) return false;
            console.error('[dv] could not start ' + id + ':', err);
            self._h.message(self.status({ error: String((err && err.message) || err) }));
            return false;
        });
    };

    WfDvSession.prototype._wire = function (modem) {
        var self = this;
        modem.addEventListener('rxSpeech', function (ev) {
            if (self.modem !== modem || self.monitor) return;
            self._h.playRx(ev.detail.samples);
        });
        modem.addEventListener('txReady', function (ev) {
            if (self.modem !== modem) return;
            // The mode's fixed level for the rig's modulator input, as the
            // server applies it (DvMode::txGain): the codec hands the signal
            // over at its reference transmitter's file level.
            var m = modeEntry(self.mode);
            var gain = m ? m.txGain : 0;
            var s = ev.detail.samples;
            var out = new Int16Array(s.length);
            for (var i = 0; i < s.length; i++) out[i] = Math.round(s[i] * gain);
            var o = self._over;
            var sent = self._h.sendTx(out, !!(o && o.first)) !== false;
            if (o && sent) { o.first = false; o.out = true; }
        });
        modem.addEventListener('micStats', function (ev) {
            var o = self._over, d = ev.detail;
            if (self.modem !== modem || !o) return;
            o.mic = d.level; o.heard = d.loudest; o.gain = d.gain; o.clip = d.clipping;
        });
        modem.addEventListener('statsUpdate', function (ev) {
            if (self.modem !== modem) return;
            var d = ev.detail;
            var was = self.sync;
            self.sync = !!d.sync;
            self._snr = d.snr;
            self._offset = d.freqOffset;
            self._mistune = d.mistune | 0;
            self._voice = typeof d.voice === 'number' ? d.voice : -120;
            self._postStats();
            if (self.sync === was) return;
            if (self.sync) {
                // A new signal: whoever was shown is not known to be this station.
                self._stopClearTimer();
                if (self._rxCall) self._setStation('', '');
            } else if (self._rxCall) {
                self._keepStationAWhile();
            }
        });
        modem.addEventListener('rxCallsign', function (ev) {
            if (self.modem !== modem) return;
            if (self.sync) self._stopClearTimer();
            self._setStation(ev.detail.callsign, ev.detail.grid);
            // An ID read from the end of an over (NORA V2 sends it in pauses
            // and at the end) arrives with the signal already gone.
            if (!self.sync) self._keepStationAWhile();
        });
        modem.addEventListener('txIdStatus', function (ev) {
            if (self.modem !== modem) return;
            // No callsign set is "nothing to send", not a callsign refused.
            var sent = ev.detail.sent || !self._call;
            if (sent === self.idSent) return;
            self.idSent = sent;
            if (self.enabled) self._h.message(self.status());
        });
    };

    WfDvSession.prototype._teardown = function () {
        clearTimeout(this._afreshTimer);
        this._overStops();
        this._voice = -120;
        this._rxPower = 0;
        this._gen++;
        this._stopClearTimer();
        if (this.modem) {
            try { this.modem.close(); } catch (e) { /* gone */ }
            this.modem = null;
        }
        this.enabled = false;
        this.sync = false;
        this._snr = -5;
        this._offset = 0;
        this._mistune = 0;
        this._rxCall = '';
        this._rxGrid = '';
    };

    // The transport is closing: stop without a word to the page.
    WfDvSession.prototype.shutdown = function () {
        this._teardown();
    };

    // setFreeDV {enabled: false}
    WfDvSession.prototype.disable = function () {
        var was = this.enabled;
        this._teardown();
        if (was) this._h.message(this.status());
    };

    // setDvId {call, grid}: the station ID sent with every over.
    WfDvSession.prototype.setId = function (call, grid) {
        this._call = String(call || '').toUpperCase().trim();
        this._grid = String(grid || '').toUpperCase().trim();
        if (this.modem) this.modem.setTxId(this._call, this._grid);
    };

    WfDvSession.prototype.receiverMessage = function (extra) {
        var o = { type: 'dvReceiver', dvReceiver: this.receiver };
        if (extra) for (var k in extra) o[k] = extra[k];
        return o;
    };

    WfDvSession.prototype._adoptReceiver = function (id) {
        this.receiver = id;
        try { global.localStorage.setItem(RECEIVER_KEY, id); } catch (e) { /* not remembered */ }
        this._h.message(this.receiverMessage());
    };

    // setDvReceiver {value}: the receiver RADE V2 is heard with.  While it
    // is on the modem changes over as it runs, and the page is told when it
    // has: the first time the weights are 12.6 MB to fetch.  One that cannot
    // start leaves the one before in use, and the page says why.
    WfDvSession.prototype.setReceiver = function (id) {
        var self = this;
        if (!global.WfDvModes.receiver(id)) {
            this._h.message(this.receiverMessage());
            return Promise.resolve(false);
        }
        var asked = ++this._receiverAsked;
        var modem = this.modem;
        var m = modeEntry(this.mode);
        if (!this.active() || !m || !m.hasReceivers) {
            this._adoptReceiver(id);
            return Promise.resolve(true);
        }
        this._h.message(this.receiverMessage({ pending: id }));
        return modem.setReceiver(id).then(function () {
            if (asked === self._receiverAsked) self._adoptReceiver(id);
            return true;
        }, function (err) {
            if (asked !== self._receiverAsked) return false;
            // Switched off meanwhile: the choice stands for the next start.
            if (self.modem !== modem) { self._adoptReceiver(id); return true; }
            console.error('[dv] receiver ' + id + ':', err);
            self._h.message(self.receiverMessage({ error: String((err && err.message) || err) }));
            return false;
        });
    };

    WfDvSession.prototype.setMonitor = function (on) {
        this.monitor = !!on;
    };

    // The rig's mode as the transport reports it.  Digital voice rides on a
    // voice mode; on anything that is its own signalling (CW, RTTY, PSK...)
    // it is switched off, as the server does.
    var VOICE_MODES = ['LSB', 'USB', 'AM', 'FM', 'WFM'];
    WfDvSession.prototype.onRigMode = function (name) {
        if (!this.enabled || typeof name !== 'string' || !name) return;
        if (VOICE_MODES.indexOf(name) >= 0) return;
        console.info('[dv] switched off: the rig went to ' + name);
        this.disable();
    };

    // True while the modem is in the audio path.
    WfDvSession.prototype.active = function () {
        return this.enabled && !!this.modem;
    };

    // Received audio from the rig.  Returns true when the page must NOT get
    // these samples as they are: the decoded speech takes their place.
    WfDvSession.prototype.feedRx = function (int16) {
        if (!this.active()) return false;
        var n = int16.length, sum = 0;
        for (var i = 0; i < n; i++) sum += int16[i] * int16[i];
        if (n) {
            var ms = n * 1000 / (this._h.rate || 48000);
            this._rxPower = (this._rxPower || 0) + Math.min(1, ms / 300) * (sum / n - (this._rxPower || 0));
        }
        try { this.modem.processRx(int16); }
        catch (e) { console.warn('[dv] RX feed:', e); }
        return !this.monitor;
    };

    // A microphone frame.  Returns true while digital voice is on: the rig
    // never gets the raw voice then, as on the server.  The modem encodes
    // the frame during an over and drops it otherwise (the microphone
    // streams whenever it is enabled, the end-of-over tail included).
    WfDvSession.prototype.feedMic = function (int16) {
        if (!this.active()) return false;
        try { this.modem.processTx(int16); }
        catch (e) { console.warn('[dv] TX feed:', e); }
        return true;
    };

    // The level of the audio the decoder is given, dBFS (rms over the last
    // third of a second; -120: none), as the server reports it.
    WfDvSession.prototype._inputDb = function () {
        var p = this._rxPower || 0;
        return p < 1e-3 ? -120 : Math.round(10 * Math.log10(p / (32768 * 32768)));
    };

    // What the receiver hears while we transmit is not the band: a signal
    // it was following when the key went down is dropped, and it starts
    // afresh when the key is up again.  It stayed in sync through our whole
    // over (the rig's receiver is silent then) and on into the band after.
    WfDvSession.prototype._rxAfresh = function (afterMs) {
        var self = this, modem = this.modem;
        clearTimeout(this._afreshTimer);
        this._afreshTimer = setTimeout(function () {
            if (self.modem === modem && modem) modem.resetRx();
        }, afterMs);
    };

    // The key goes down.
    WfDvSession.prototype.keyDown = function () {
        if (!this.active()) return;
        clearTimeout(this._afreshTimer);
        if (this.sync) this.modem.resetRx();
        this.modem.beginOver();
        this._overBegins();
    };

    // The key is about to go up: the end-of-over signal goes to sendTx and
    // the promise resolves with how long (ms) the key has to stay down for
    // what is still on its way to the rig.  `pipelineMs` is the transport's
    // own delay between sendTx and the rig (its playback buffer).
    WfDvSession.prototype.keyUp = function (pipelineMs) {
        if (!this.active() || !this.modem.overActive) {
            if (this._over && !this._overEnd) this._overEnds(0);
            return Promise.resolve(0);
        }
        var self = this;
        return this.modem.endOver().then(function (tailMs) {
            var wait = tailMs > 0 ? Math.max(300, tailMs + (pipelineMs || 0)) : 0;
            self._rxAfresh(wait + 100);
            self._overEnds(wait);
            return wait;
        });
    };

    // The key went up without us.
    WfDvSession.prototype.abort = function () {
        if (!this.modem) return;
        this.modem.abortOver();
        this._overEnds(0);
        this._rxAfresh(100);
    };

    global.WfDvSession = WfDvSession;
})(typeof window !== 'undefined' ? window : globalThis);
