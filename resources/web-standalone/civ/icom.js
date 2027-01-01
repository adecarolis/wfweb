// Icom CI-V codec — minimal subset for Phase 1 (Direct mode MVP).
//
// This is a hand-port of the relevant parts of src/radio/icomcommander.cpp.
// Scope (intentionally small — grow as features come online):
//   build/parse the FE FE … FD frame envelope
//   set/get frequency  (cmd 0x05 / 0x03)
//   set/get mode+filter (cmd 0x06 / 0x04)
//   set/get PTT        (cmd 0x1C 0x00)
//   get S-meter        (cmd 0x15 0x02)
//   read transceiver ID (cmd 0x19 0x00)
//
// Frame format (little-endian BCD throughout):
//   FE FE <to> <from> <cmd> [<sub>] [<data...>] FD
// Echo: every byte sent is echoed back by the rig. Parser must skip echoes.
//
// Frequencies are 5 BCD bytes for HF/VHF/UHF: byte 0 = 1Hz/10Hz, byte 1 =
// 100Hz/1kHz, byte 2 = 10kHz/100kHz, byte 3 = 1MHz/10MHz, byte 4 = 100MHz/1GHz.
// SHF rigs (IC-905) use 6 bytes.

(function (global) {
    'use strict';

    var FE = 0xFE;
    var FD = 0xFD;
    var CONTROLLER_ADDR = 0xE0;  // wfweb (default; can be overridden)

    // ---------- Frame framing ---------------------------------------------

    function buildFrame(toAddr, fromAddr, payload) {
        var len = 4 + payload.length + 1;  // FE FE to from <payload> FD
        var out = new Uint8Array(len);
        out[0] = FE;
        out[1] = FE;
        out[2] = toAddr & 0xFF;
        out[3] = fromAddr & 0xFF;
        out.set(payload, 4);
        out[len - 1] = FD;
        return out;
    }

    /**
     * Streaming CI-V parser. Feed bytes; receive complete frames via onFrame.
     * Filters out our own echo (frames whose 'from' equals controllerAddr).
     */
    class CivParser {
        constructor(opts) {
            opts = opts || {};
            this.controllerAddr = opts.controllerAddr || CONTROLLER_ADDR;
            this.buf = [];
            this.inFrame = false;
            this.preambleSeen = 0;  // count of consecutive FE
            this.onFrame = opts.onFrame || function () {};
        }

        feed(bytes) {
            for (var i = 0; i < bytes.length; i++) {
                var b = bytes[i] & 0xFF;
                if (!this.inFrame) {
                    if (b === FE) {
                        this.preambleSeen++;
                        if (this.preambleSeen >= 2) {
                            this.inFrame = true;
                            this.buf = [];
                            // collapse any further leading FEs
                        }
                    } else {
                        this.preambleSeen = 0;
                    }
                    continue;
                }
                // in-frame
                if (b === FE) {
                    // extra FE inside body — Icom rigs send these as filler;
                    // restart frame buffer.
                    this.buf = [];
                    continue;
                }
                if (b === FD) {
                    this.inFrame = false;
                    this.preambleSeen = 0;
                    if (this.buf.length >= 2) {
                        var to = this.buf[0];
                        var from = this.buf[1];
                        var payload = this.buf.slice(2);
                        // Drop our own echo.
                        if (from !== this.controllerAddr) {
                            this.onFrame({ to: to, from: from, payload: payload });
                        }
                    }
                    this.buf = [];
                    continue;
                }
                this.buf.push(b);
            }
        }
    }

    // ---------- BCD helpers -----------------------------------------------

    // Encode a non-negative integer as little-endian BCD pairs into N bytes.
    // Each byte holds two BCD digits: low nibble = lower digit, high nibble = upper.
    function encodeBcdLE(value, numBytes) {
        var out = new Uint8Array(numBytes);
        var v = Math.floor(Math.max(0, value));
        for (var i = 0; i < numBytes; i++) {
            var lo = v % 10; v = Math.floor(v / 10);
            var hi = v % 10; v = Math.floor(v / 10);
            out[i] = (hi << 4) | lo;
        }
        return out;
    }

    function decodeBcdLE(bytes) {
        var v = 0, mul = 1;
        for (var i = 0; i < bytes.length; i++) {
            var lo = bytes[i] & 0x0F;
            var hi = (bytes[i] >> 4) & 0x0F;
            v += lo * mul; mul *= 10;
            v += hi * mul; mul *= 10;
        }
        return v;
    }

    // Encode a 2-digit BCD byte (e.g. for PBT centre, levels expressed as 0-99).
    function encodeBcd2(num) {
        var n = Math.max(0, Math.min(99, Math.floor(num)));
        return ((Math.floor(n / 10) << 4) | (n % 10)) & 0xFF;
    }

    // Encode a 0..255 value as 4-digit BCD across 2 bytes (Icom level format,
    // where 0 -> 0x0000 and 255 -> 0x0255).
    function encodeBcdLevel(value) {
        var v = Math.max(0, Math.min(255, Math.floor(value)));
        var thousands = Math.floor(v / 1000); v -= thousands * 1000;
        var hundreds  = Math.floor(v / 100);  v -= hundreds  * 100;
        var tens      = Math.floor(v / 10);   v -= tens      * 10;
        var units     = v;
        return new Uint8Array([
            (thousands << 4) | hundreds,
            (tens << 4) | units,
        ]);
    }

    function decodeBcdLevel(b0, b1) {
        var thousands = (b0 >> 4) & 0x0F;
        var hundreds  =  b0       & 0x0F;
        var tens      = (b1 >> 4) & 0x0F;
        var units     =  b1       & 0x0F;
        return thousands * 1000 + hundreds * 100 + tens * 10 + units;
    }

    // ---------- Mode tables ------------------------------------------------
    //
    // Icom mode codes (cmd 0x06 byte 0). Names match wfweb's existing JSON
    // 'mode' string surface; the SPA already speaks these.
    var MODE_TO_CODE = {
        'LSB':    0x00,
        'USB':    0x01,
        'AM':     0x02,
        'CW':     0x03,
        'RTTY':   0x04,
        'FM':     0x05,
        'CW-R':   0x07,
        'RTTY-R': 0x08,
        'DV':     0x17,
        'DD':     0x22,
    };
    var CODE_TO_MODE = {};
    for (var k in MODE_TO_CODE) CODE_TO_MODE[MODE_TO_CODE[k]] = k;

    // ---------- Command builders ------------------------------------------
    //
    // Each builder returns a Uint8Array of just the FRAME PAYLOAD (cmd + data),
    // ready to be wrapped with buildFrame(toAddr, fromAddr, payload).

    function cmdReadFrequency() {
        return new Uint8Array([0x03]);
    }

    // Read selected / unselected VFO frequency on A/B-VFO Icoms that
    // implement the 0x25 command (IC-7300, IC-705, IC-7100, IC-905,
    // IC-9700, IC-7300MK2). 0x00 = currently-selected VFO, 0x01 = the
    // other one — neither flips the rig's selection.
    function cmdReadSelectedFreq()   { return new Uint8Array([0x25, 0x00]); }
    function cmdReadUnselectedFreq() { return new Uint8Array([0x25, 0x01]); }

    // Read Main / Sub frequency on Main/Sub rigs (IC-7610 / IC-785x /
    // IC-7760 / IC-7600 fw 2.00): 0x25
    // takes the band as its first byte, 0x00 = Main, 0x01 = Sub. The IC-7600
    // has no 0x29 prefix at all, so this is the one form every Main/Sub rig
    // answers, and the one the server build uses on all of them.
    function cmdReadMainFreq() { return new Uint8Array([0x25, 0x00]); }
    function cmdReadSubFreq()  { return new Uint8Array([0x25, 0x01]); }

    function cmdSetFrequency(hz, numBytes) {
        numBytes = numBytes || (hz >= 1e10 ? 6 : 5);
        var bcd = encodeBcdLE(hz, numBytes);
        var out = new Uint8Array(1 + numBytes);
        out[0] = 0x05;
        out.set(bcd, 1);
        return out;
    }

    function cmdReadMode() {
        return new Uint8Array([0x04]);
    }

    function cmdSetMode(modeName, filterIndex) {
        var code = MODE_TO_CODE[modeName];
        if (code === undefined) throw new Error('unknown mode: ' + modeName);
        if (filterIndex === undefined || filterIndex === null) {
            return new Uint8Array([0x06, code]);
        }
        return new Uint8Array([0x06, code, filterIndex & 0xFF]);
    }

    function cmdReadPTT() {
        return new Uint8Array([0x1C, 0x00]);
    }

    function cmdSetPTT(on) {
        return new Uint8Array([0x1C, 0x00, on ? 0x01 : 0x00]);
    }

    function cmdReadSMeter() {
        return new Uint8Array([0x15, 0x02]);
    }

    function cmdReadTransceiverID() {
        return new Uint8Array([0x19, 0x00]);
    }

    // ---------- Analog levels (cmd 0x14) ---------------------------------
    // Sub-commands map to functions like AF gain, RF gain, etc. Values are
    // 0..255 encoded as 4-digit BCD in 2 bytes (encodeBcdLevel format).
    function cmdReadAnalogLevel(sub) {
        return new Uint8Array([0x14, sub]);
    }
    function cmdSetAnalogLevel(sub, level) {
        var bcd = encodeBcdLevel(level);
        var out = new Uint8Array(2 + bcd.length);
        out[0] = 0x14; out[1] = sub;
        out.set(bcd, 2);
        return out;
    }
    function parseAnalogLevelReply(payload) {
        // [0x14, sub, b0, b1]  -> { sub, value }
        if (payload.length < 4 || payload[0] !== 0x14) return null;
        return { sub: payload[1], value: decodeBcdLevel(payload[2], payload[3]) };
    }

    // ---------- Bool toggles (cmd 0x16) ----------------------------------
    function cmdReadBoolFunc(sub) {
        return new Uint8Array([0x16, sub]);
    }
    function cmdSetBoolFunc(sub, on) {
        return new Uint8Array([0x16, sub, on ? 0x01 : 0x00]);
    }
    // Preamp is multi-state (0=off, 1=Pre1, 2=Pre2). Treat separately.
    function cmdSetPreamp(level) {
        return new Uint8Array([0x16, 0x02, level & 0xFF]);
    }
    // CW break-in is three-state too: 0 = OFF, 1 = SEMI, 2 = FULL.
    function cmdReadBreakIn() { return new Uint8Array([0x16, 0x47]); }
    function cmdSetBreakIn(mode) {
        return new Uint8Array([0x16, 0x47, Math.max(0, Math.min(2, mode | 0))]);
    }
    // AGC, 0x16 0x12: the value of one of the rig's settings (rig-caps
    // agcModes; IC-7300 1 FAST / 2 MID / 3 SLOW, IC-7600 0-2, IC-7200 0 OFF).
    function cmdReadAgc() { return new Uint8Array([0x16, 0x12]); }
    function cmdSetAgc(value) {
        return new Uint8Array([0x16, 0x12, Math.max(0, Math.min(9, value | 0))]);
    }
    // SSB transmit filter (TBW), 0x16 0x58: 0 = WIDE, 1 = MID, 2 = NAR.
    function cmdReadTxBandwidth() { return new Uint8Array([0x16, 0x58]); }
    function cmdSetTxBandwidth(value) {
        return new Uint8Array([0x16, 0x58, Math.max(0, Math.min(2, value | 0))]);
    }
    function parseBoolFuncReply(payload) {
        // [0x16, sub, value]
        if (payload.length < 3 || payload[0] !== 0x16) return null;
        return { sub: payload[1], value: payload[2] };
    }

    // ---------- Repeater access tone --------------------------------------
    //
    // Two dialects, both driven from rig-caps `cmds`:
    //   * `toneSqlType` ([0x16, 0x5D]) — one register holding the whole
    //     TONE/TSQL/DTCS selection (IC-705 / IC-9700 / IC-905).
    //   * `rptTone` / `rptTsql` / `rptDtcs` ([0x16, 0x42/0x43/0x4B]) —
    //     independent booleans (IC-7300 / IC-7610 / IC-7760 / R8600).
    // Mode names match src/webserver.cpp's toneModeName() so both builds put
    // the same strings on the wire.
    var TONE_MODE_BY_REG = {
        0x00: 'OFF', 0x01: 'TONE', 0x02: 'TSQL', 0x03: 'DTCS', 0x06: 'DTCS(T)',
        0x07: 'TONE(T)/DTCS(R)', 0x08: 'DTCS(T)/TSQL(R)', 0x09: 'TONE(T)/TSQL(R)',
    };
    var TONE_MODE_TO_REG = {};
    for (var _tmk in TONE_MODE_BY_REG) TONE_MODE_TO_REG[TONE_MODE_BY_REG[_tmk]] = parseInt(_tmk, 10);

    // The tone-mode nibble stored in a memory channel uses the same encoding
    // as the 0x16 0x5D register, so memories and the live mode share these.
    function toneModeFromReg(reg) {
        var n = TONE_MODE_BY_REG[reg & 0x0F];
        return n === undefined ? 'OFF' : n;
    }
    function toneModeToReg(name) { return TONE_MODE_TO_REG[name] || 0; }

    function toneModeUsesTone(m) { return m === 'TONE' || m === 'TONE(T)/DTCS(R)' || m === 'TONE(T)/TSQL(R)'; }
    function toneModeUsesTsql(m) { return m === 'TSQL' || m === 'DTCS(T)/TSQL(R)' || m === 'TONE(T)/TSQL(R)'; }
    function toneModeUsesDtcs(m) {
        return m === 'DTCS' || m === 'DTCS(T)' || m === 'TONE(T)/DTCS(R)' || m === 'DTCS(T)/TSQL(R)';
    }

    function cmdReadToneSqlType(cmdBytes) { return new Uint8Array(cmdBytes || [0x16, 0x5D]); }
    function cmdSetToneSqlType(cmdBytes, modeName) {
        var bytes = (cmdBytes || [0x16, 0x5D]).slice();
        // Unknown names fall back to OFF — the safe direction.
        bytes.push(encodeBcd2(TONE_MODE_TO_REG[modeName] || 0));
        return new Uint8Array(bytes);
    }
    function parseToneSqlTypeReply(payload, cmdBytes) {
        var pre = cmdBytes || [0x16, 0x5D];
        if (payload.length < pre.length + 1) return null;
        for (var i = 0; i < pre.length; i++) if (payload[i] !== pre[i]) return null;
        var reg = ((payload[pre.length] >> 4) & 0x0F) * 10 + (payload[pre.length] & 0x0F);
        return TONE_MODE_BY_REG[reg] !== undefined ? TONE_MODE_BY_REG[reg] : 'OFF';
    }

    // The boolean dialect (0x16 0x42/0x43/0x4B). Same shape as the generic
    // 0x16 helpers above, but keyed off the rig's own command bytes instead
    // of a sub-command number so a rig that moves them still works.
    function cmdReadToneBool(cmdBytes) { return new Uint8Array(cmdBytes); }
    function cmdSetToneBool(cmdBytes, on) {
        var bytes = cmdBytes.slice();
        bytes.push(on ? 0x01 : 0x00);
        return new Uint8Array(bytes);
    }
    function parseToneBoolReply(payload, cmdBytes) {
        if (payload.length < cmdBytes.length + 1) return null;
        for (var i = 0; i < cmdBytes.length; i++) if (payload[i] !== cmdBytes[i]) return null;
        return !!payload[cmdBytes.length];
    }

    // Fold the three booleans back into one mode name, the way
    // webServer::currentToneMode() does. DTCS wins over the CTCSS pair: a rig
    // in DTCS is not also sending a tone.
    function toneModeFromBools(tone, tsql, dtcs) {
        if (dtcs) return 'DTCS';
        if (tone && tsql) return 'TONE(T)/TSQL(R)';
        if (tsql) return 'TSQL';
        if (tone) return 'TONE';
        return 'OFF';
    }

    // ---------- Tone / DTCS frequency (cmd 0x1B 0x00/0x01/0x02) -----------
    //
    // Payload is 3 bytes: an invert-flags byte then the value as big-endian
    // BCD in tenths of Hz for CTCSS (1273 = 127.3), or the bare code for
    // DTCS. Mirrors icomCommander::encodeTone / decodeTone.
    function cmdReadTone(cmdBytes) { return new Uint8Array(cmdBytes); }
    function cmdSetTone(cmdBytes, value, tinv, rinv) {
        var bytes = cmdBytes.slice();
        bytes.push(((tinv ? 1 : 0) << 4) | (rinv ? 1 : 0));
        var v = Math.max(0, Math.min(9999, value | 0));
        var th = Math.floor(v / 1000), hu = Math.floor((v % 1000) / 100);
        var te = Math.floor((v % 100) / 10), un = v % 10;
        bytes.push((th << 4) | hu, (te << 4) | un);
        return new Uint8Array(bytes);
    }
    function parseToneReply(payload, cmdBytes) {
        if (payload.length < cmdBytes.length + 3) return null;
        for (var i = 0; i < cmdBytes.length; i++) if (payload[i] !== cmdBytes[i]) return null;
        var f = payload[cmdBytes.length];
        var b1 = payload[cmdBytes.length + 1], b2 = payload[cmdBytes.length + 2];
        return {
            value: ((b1 >> 4) & 0x0F) * 1000 + (b1 & 0x0F) * 100
                 + ((b2 >> 4) & 0x0F) * 10   + (b2 & 0x0F),
            tinv: !!(f & 0xF0),
            rinv: !!(f & 0x0F),
        };
    }

    // ---------- Squelch status (cmd 0x15 0x05) ----------------------------
    // "Various squelch": 1 when the squelch is open. Unlike the noise squelch
    // this reflects tone/DTCS squelch too, which is what makes a tone scan
    // possible — with TSQL engaged it opens only on the matching tone.
    function cmdReadSqlStatus(cmdBytes) { return new Uint8Array(cmdBytes || [0x15, 0x05]); }
    function parseSqlStatusReply(payload, cmdBytes) {
        var pre = cmdBytes || [0x15, 0x05];
        if (payload.length < pre.length + 1) return null;
        for (var i = 0; i < pre.length; i++) if (payload[i] !== pre[i]) return null;
        return !!payload[pre.length];
    }

    // ---------- Attenuator (cmd 0x11) ------------------------------------
    function cmdReadAttenuator() { return new Uint8Array([0x11]); }
    function cmdSetAttenuator(dB) {
        // 0 = off, otherwise BCD-encoded dB value (0x14 = 20dB on IC-7300)
        return new Uint8Array([0x11, encodeBcd2(dB)]);
    }

    // ---------- Antenna selector (cmd 0x12) -------------------------------
    // Per-rig command bytes come from rig-caps (`cmds.antenna`): most rigs
    // use bare [0x12], the IC-7300MK2 uses [0x12, 0x00]. Rigs with an RX
    // antenna input (`cmds.rxAntenna` present) carry its on/off flag as an
    // extra byte in the same frame — mirrors src/radio/icomcommander.cpp.
    function cmdReadAntenna(cmdBytes) {
        return new Uint8Array(cmdBytes || [0x12]);
    }
    function cmdSetAntenna(cmdBytes, ant, rx, hasRxAnt) {
        var bytes = (cmdBytes || [0x12]).slice();
        bytes.push(encodeBcd2(ant));
        if (hasRxAnt) bytes.push(rx ? 0x01 : 0x00);
        return new Uint8Array(bytes);
    }
    function parseAntennaReply(payload, cmdBytes) {
        var pre = cmdBytes || [0x12];
        if (payload.length < pre.length + 1) return null;
        for (var i = 0; i < pre.length; i++) {
            if (payload[i] !== pre[i]) return null;
        }
        var b = payload[pre.length];
        return {
            antenna: ((b >> 4) & 0x0F) * 10 + (b & 0x0F),
            // null = frame carried no RX flag (rig has no RX antenna)
            rx: payload.length > pre.length + 1 ? !!payload[pre.length + 1] : null,
        };
    }

    // ---------- Filter width (cmd 0x1A 0x03) -----------------------------
    // Encoded as a single BCD byte holding an "index" into the rig's
    // mode-dependent passband table:
    //   AM:        index = (pass / 200) - 1, range 0..49 (200..10000 Hz)
    //   SSB/CW/PSK pass < 600: index = (pass / 50) - 1, range 0..9 (50..500 Hz)
    //   SSB/CW/PSK pass >= 600: index = (pass / 100) + 4, range 10..40 (600..3600 Hz)
    // Mirrors src/radio/icomcommander.cpp::makeFilterWidth().
    function _hzToFilterWidthIdx(hz, modeName) {
        var calc;
        var isAM = (modeName === 'AM');
        if (isAM) {
            calc = Math.floor(hz / 200) - 1;
            if (calc > 49) calc = 49;
        } else if (hz >= 600) {
            calc = Math.floor(hz / 100) + 4;
            if (calc > 40) calc = 40;
        } else {
            calc = Math.floor(hz / 50) - 1;
        }
        if (calc < 0) calc = 0;
        var tens = Math.floor(calc / 10);
        var units = calc - 10 * tens;
        return ((tens & 0x0F) << 4) | (units & 0x0F);
    }
    function cmdReadFilterWidth() { return new Uint8Array([0x1A, 0x03]); }
    function cmdSetFilterWidth(hz, modeName) {
        return new Uint8Array([0x1A, 0x03, _hzToFilterWidthIdx(hz, modeName)]);
    }
    function _filterWidthIdxToHz(idx, modeName) {
        if (modeName === 'AM') return (idx + 1) * 200;
        if (idx <= 9) return (idx + 1) * 50;
        return (idx - 4) * 100;
    }
    function parseFilterWidthReply(payload, modeName) {
        // [0x1A, 0x03, BCD-byte]
        if (payload.length < 3 || payload[0] !== 0x1A || payload[1] !== 0x03) return null;
        var b = payload[2];
        var idx = ((b >> 4) & 0x0F) * 10 + (b & 0x0F);
        return _filterWidthIdxToHz(idx, modeName || 'USB');
    }
    function parseAttenuatorReply(payload) {
        // [0x11, level]
        if (payload.length < 2 || payload[0] !== 0x11) return null;
        // BCD-decode the level byte to dB
        var hi = (payload[1] >> 4) & 0x0F;
        var lo = payload[1] & 0x0F;
        return hi * 10 + lo;
    }

    // ---------- Split / duplex (cmd 0x0F) ---------------------------------
    // One command carries two settings. 0x0F with no data reads whichever is
    // current; the value byte is
    //   0x00 split off   0x01 split on
    //   0x10 simplex     0x11 DUP-      0x12 DUP+
    var DUP_SIMPLEX = 0x10, DUP_MINUS = 0x11, DUP_PLUS = 0x12;
    function cmdReadSplit() { return new Uint8Array([0x0F]); }
    function cmdSetSplit(on) {
        return new Uint8Array([0x0F, on ? 0x01 : 0x00]);
    }
    function cmdSetDuplex(name) {
        var b = name === 'DUP-' ? DUP_MINUS : (name === 'DUP+' ? DUP_PLUS : DUP_SIMPLEX);
        return new Uint8Array([0x0F, b]);
    }
    // Only the dedicated 0x01 sub-command means split; a duplex value means
    // the rig is in repeater shift, which is not split.
    function parseSplitReply(payload) {
        if (payload.length < 2 || payload[0] !== 0x0F) return null;
        return payload[1] === 0x01;
    }
    // Verified on a real IC-705: the rig answers 0x11/0x12 whenever a shift is
    // engaged and falls back to the split flag when it is not, so a split
    // answer also means simplex. RPS (0x13) has no UI, so it returns null and
    // leaves the tile alone rather than mislabelling itself.
    function parseDuplexReply(payload) {
        if (payload.length < 2 || payload[0] !== 0x0F) return null;
        if (payload[1] === DUP_MINUS) return 'DUP-';
        if (payload[1] === DUP_PLUS) return 'DUP+';
        if (payload[1] === 0x13) return null;
        return 'OFF';
    }

    // ---------- Duplex offset (0x0C read / 0x0D write) --------------------
    // Three little-endian BCD bytes starting at the 100 Hz digit, so 600 kHz
    // is 00 60 00 and nothing finer than 100 Hz can be represented.
    function cmdReadDuplexOffset() { return new Uint8Array([0x0C]); }
    function cmdSetDuplexOffset(hz) {
        var bcd = encodeBcdLE(Math.round(Math.max(0, hz) / 100), 3);
        var out = new Uint8Array(4);
        out[0] = 0x0D;
        out.set(bcd, 1);
        return out;
    }
    function parseDuplexOffsetReply(payload) {
        if (payload.length < 4 || payload[0] !== 0x0C) return null;
        return decodeBcdLE(payload.slice(1, 4)) * 100;   // the parser's payload is a plain Array
    }

    // ---------- VFO ops (cmd 0x07) ---------------------------------------
    // A/B rigs: 'A' -> 07 00, 'B' -> 07 01. Main/Sub rigs (IC-7610 / IC-785x /
    // IC-7760 / IC-7600) have no VFO A/B at all: 'A' is the Main band (07 D0)
    // and 'B' the Sub band (07 D1), the same mapping the server build uses.
    function cmdSelectVFO(letter, mainSub) {
        var b = letter === 'B';
        return new Uint8Array([0x07, mainSub ? (b ? 0xD1 : 0xD0) : (b ? 0x01 : 0x00)]);
    }
    // 07 B0 exchanges the two on both families; equalize is 07 A0 (A=B) on
    // A/B rigs and 07 B1 (Main=Sub) on Main/Sub rigs.
    function cmdSwapVFO()      { return new Uint8Array([0x07, 0xB0]); }
    function cmdEqualizeVFO(mainSub) { return new Uint8Array([0x07, mainSub ? 0xB1 : 0xA0]); }

    // ---------- Tuner (cmd 0x1C 0x01) ------------------------------------
    // value: 0 = off, 1 = on, 2 = start tune
    function cmdSetTuner(value) {
        return new Uint8Array([0x1C, 0x01, value & 0xFF]);
    }
    function cmdReadTuner() { return new Uint8Array([0x1C, 0x01]); }
    function parseTunerReply(payload) {
        if (payload.length < 3 || payload[0] !== 0x1C || payload[1] !== 0x01) return null;
        return payload[2];
    }

    // ---------- Power on/off (cmd 0x18) ----------------------------------
    function cmdSetPower(on) {
        return new Uint8Array([0x18, on ? 0x01 : 0x00]);
    }

    // Power-on from a powered-off rig requires a baud-dependent run of 0xFE
    // wake-up bytes before the framed command — the rig's CI-V receiver is in
    // a low-power state and needs the preamble to lock onto the bit clock.
    // Counts mirror icomCommander::powerOn(); 150 is the Icom-recommended
    // value for 115200 and is the safe default.
    function powerOnPreambleSize(baud) {
        switch (baud) {
            case 57600: return 75;
            case 38400: return 50;
            case 19200: return 25;
            case 9600:  return 13;
            case 4800:  return 7;
            default:    return 150;
        }
    }

    function buildPowerOnFrame(toAddr, fromAddr, baud) {
        var n = powerOnPreambleSize(baud);
        var out = new Uint8Array(n + 7);
        for (var i = 0; i < n; i++) out[i] = FE;
        out[n + 0] = FE;
        out[n + 1] = FE;
        out[n + 2] = toAddr & 0xFF;
        out[n + 3] = fromAddr & 0xFF;
        out[n + 4] = 0x18;
        out[n + 5] = 0x01;
        out[n + 6] = FD;
        return out;
    }

    // ---------- TX meters (cmd 0x15 0x11..0x16) --------------------------
    function cmdReadPowerMeter() { return new Uint8Array([0x15, 0x11]); }
    function cmdReadSwrMeter()   { return new Uint8Array([0x15, 0x12]); }
    function cmdReadAlcMeter()   { return new Uint8Array([0x15, 0x13]); }
    function cmdReadCompMeter()  { return new Uint8Array([0x15, 0x14]); }
    function cmdReadVdMeter()    { return new Uint8Array([0x15, 0x15]); }
    function cmdReadIdMeter()    { return new Uint8Array([0x15, 0x16]); }
    function parseTxMeterReply(payload, sub) {
        if (payload.length < 4 || payload[0] !== 0x15 || payload[1] !== sub) return null;
        return decodeBcdLevel(payload[2], payload[3]);
    }

    // Default meter calibration tables. Used when the detected rig either
    // has no entry in window.IcomRigCaps or has no entry for that meter
    // kind. The defaults are the IC-7300 tables — a reasonable fit for any
    // modern Icom HF rig and graceful for older / receiver-only rigs.
    // Each entry is [rigVal (0..255), actualVal]. Caller's lookup table
    // takes precedence; we just interpolate over it.
    var DEFAULT_METER_CAL = {
        sMeter: [[0,-54],[10,-48],[30,-36],[60,-24],[90,-12],[120,0],[241,64]],
        swr:    [[0,1.0],[48,1.5],[80,2.0],[120,3.0],[255,6.0]],
        power:  [[0,0],[21,5],[43,10],[65,15],[83,20],[95,25],[105,30],
                 [114,35],[124,40],[143,50],[183,75],[213,100],[255,120]],
        alc:    [[0,0],[120,1],[255,2]],
        // Less common meters — no useful default, return raw if absent.
        center: null, comp: null, voltage: null, current: null,
    };
    // Piecewise-linear interpolate `raw` through the [rigVal, actualVal]
    // table, clamping to the endpoints (mirrors rigCommander::getMeterCal).
    function interpolate(tbl, raw) {
        if (!tbl || !tbl.length || raw == null) return raw;
        if (raw <= tbl[0][0]) return tbl[0][1];
        if (raw >= tbl[tbl.length - 1][0]) return tbl[tbl.length - 1][1];
        for (var i = 1; i < tbl.length; i++) {
            if (raw <= tbl[i][0]) {
                var k0 = tbl[i - 1][0], v0 = tbl[i - 1][1];
                var k1 = tbl[i][0],     v1 = tbl[i][1];
                return v0 + (v1 - v0) * (raw - k0) / (k1 - k0);
            }
        }
        return raw;
    }
    // Public entry point — caller passes the rig-specific cal table (from
    // window.IcomRigCaps[civAddr].meters[kind]). Falls back to the IC-7300
    // default for that kind when the rig has no entry.
    function calMeter(kind, raw, rigTable) {
        var tbl = rigTable || DEFAULT_METER_CAL[kind];
        if (!tbl) return raw;
        return interpolate(tbl, raw);
    }
    // Best-effort lookup helper. Reads from the global IcomRigCaps that
    // rig-caps.js publishes. Returns null when the rig isn't registered or
    // doesn't have that meter — caller should fall back to the default.
    function getRigMeterTable(civAddr, kind) {
        var caps = (typeof globalThis !== 'undefined' ? globalThis : window).IcomRigCaps;
        if (!caps) return null;
        var entry = caps[civAddr];
        if (!entry || !entry.meters) return null;
        return entry.meters[kind] || null;
    }

    // Returns the parsed memory format for a rig, or null if memories
    // aren't supported (the .rig file's MemFormat= is empty for several
    // older Icoms — e.g. IC-756PRO family, IC-706, IC-746, IC-718).
    var _memFormatCache = {};
    function getRigMemFormat(civAddr) {
        if (Object.prototype.hasOwnProperty.call(_memFormatCache, civAddr)) {
            return _memFormatCache[civAddr];
        }
        var caps = (typeof globalThis !== 'undefined' ? globalThis : window).IcomRigCaps;
        var entry = caps && caps[civAddr];
        var parsed = entry && entry.memFormat ? parseMemFormat(entry.memFormat) : null;
        _memFormatCache[civAddr] = parsed;
        return parsed;
    }

    // ---------- CW keyer (cmd 0x17) --------------------------------------
    // The keyer command takes at most 30 characters per frame; a longer frame
    // is answered NG and nothing is keyed (#141).  Cut the text into pieces of
    // at most maxLen bytes, never inside a "^XX" prosign; the caller sends one
    // frame per piece and the rig appends them to its keyer buffer.
    function splitCWText(text, maxLen) {
        var s = String(text);
        var pieces = [], cur = '';
        for (var i = 0; i < s.length; ) {
            var unit = (s[i] === '^' && i + 2 < s.length) ? 3 : 1;
            if (cur && cur.length + unit > maxLen) { pieces.push(cur); cur = ''; }
            cur += s.substr(i, unit);
            i += unit;
        }
        if (cur || !pieces.length) pieces.push(cur);
        return pieces;
    }
    function cmdSendCW(text) {
        // ASCII bytes after 0x17, one piece of splitCWText() (<= 30 chars).
        var s = String(text);
        var out = new Uint8Array(1 + s.length);
        out[0] = 0x17;
        for (var i = 0; i < s.length; i++) out[i + 1] = s.charCodeAt(i) & 0xFF;
        return out;
    }
    function cmdStopCW() {
        // Sending 0xFF as the only byte cancels in-progress CW transmission.
        return new Uint8Array([0x17, 0xFF, 0xFF]);
    }

    // ---------- Scope center-span (cmd 0x27 0x15) -----------------------
    // 3 BCD-LE bytes give the ± half-span in Hz (e.g. ±50kHz = 50000).
    // Frame layout matches the C++ wfweb's funcScopeSpan: cmd sub recv data.
    function cmdSetScopeSpan(hz) {
        var bcd = encodeBcdLE(hz, 3);
        var out = new Uint8Array(3 + 3);
        out[0] = 0x27; out[1] = 0x15; out[2] = 0x00;  // recv = 0 (single-receiver)
        out.set(bcd, 3);
        return out;
    }
    function cmdReadScopeSpan() {
        return new Uint8Array([0x27, 0x15, 0x00]);
    }
    function parseScopeSpanReply(payload) {
        // [0x27, 0x15, recv, b0, b1, b2]
        if (payload.length < 6 || payload[0] !== 0x27 || payload[1] !== 0x15) return null;
        return decodeBcdLE(payload.slice(3, 6));
    }

    // ---------- Scope reference level (cmd 0x27 0x19) -------------------
    // -20.0..+20.0 dB, given in tenths of a dB. Payload after the scope byte:
    // BCD(10dB,1dB) BCD(0.1dB,0) sign(0=+, 1=-), e.g. +2.5 dB = 02 50 00.
    function cmdSetScopeRef(tenths) {
        var t = Math.max(-200, Math.min(200, Math.round(tenths)));
        var mag = Math.abs(t);
        return new Uint8Array([0x27, 0x19, 0x00, encodeBcd2((mag / 10) | 0), ((mag % 10) << 4) & 0xF0, t < 0 ? 0x01 : 0x00]);
    }

    // ---------- Scope sweep speed (cmd 0x27 0x1A) ------------------------
    // 0 = FAST, 1 = MID, 2 = SLOW, after the scope byte.
    function cmdSetScopeSpeed(speed) {
        return new Uint8Array([0x27, 0x1A, 0x00, Math.max(0, Math.min(2, speed | 0))]);
    }

    // ---------- Scope mode (cmd 0x27 0x14) --------------------------------
    // 0 = Center, 1 = Fixed, 2 = Scroll-C, 3 = Scroll-F, after the scope byte.
    function cmdSetScopeMode(mode) {
        return new Uint8Array([0x27, 0x14, 0x00, Math.max(0, Math.min(3, mode | 0))]);
    }

    // ---------- Fixed-mode edges (cmd 0x27 0x1E / 0x16) ---------------------
    // 27 1E [range BCD] [edge BCD] [lower 5-byte BCD] [upper 5-byte BCD] writes
    // one edge set of one frequency range; 27 16 [scope] [edge] picks which
    // set Fixed mode uses. The edge table is a global setting like 27 1C: no
    // per-scope byte, the rig refuses the prefixed form (IC-7300, #113).
    function cmdSetScopeFixedEdges(range, edge, lowerHz, upperHz) {
        var out = new Uint8Array(14);
        out.set([0x27, 0x1E, encodeBcd2(range | 0), encodeBcd2(edge | 0)], 0);
        out.set(encodeBcdLE(lowerHz, 5), 4);
        out.set(encodeBcdLE(upperHz, 5), 9);
        return out;
    }
    function cmdSetScopeEdge(edge) {
        return new Uint8Array([0x27, 0x16, 0x00, encodeBcd2(Math.max(1, Math.min(4, edge | 0)))]);
    }

    // ---------- MOD INPUT — modulation source selector -----------------
    // Two registers: "Data OFF Mod Input" (used in voice modes) and
    // "DATA1 Mod Input" (used in DATA-on modes — USB-D, LSB-D, …). The
    // CI-V byte sequence varies per rig (0x1A 0x05 NN MM); we get the
    // exact bytes from the rig-caps table generated from rigs/*.rig.
    //
    // The "input value" written into the register is also rig-specific:
    // each .rig file's Inputs section lists which Reg byte means USB,
    // MIC, etc. Defaults below match the IC-7300 (the most common rig).
    var DEFAULT_MOD_INPUTS = {
        off:    [0x1A, 0x05, 0x00, 0x66],  // IC-7300 Data OFF
        data1:  [0x1A, 0x05, 0x00, 0x67],  // IC-7300 DATA1
        usbReg: 0x03,                       // IC-7300 input value for USB
        micReg: 0x00,                       // IC-7300 input value for MIC
    };
    function getRigModInputs(civAddr) {
        var caps = (typeof globalThis !== 'undefined' ? globalThis : window).IcomRigCaps;
        var entry = caps && caps[civAddr];
        // Network (WLAN/LAN) register values. The browser has no network
        // audio path to the rig, so selecting one of these as the mod
        // input always means silent TX — the transport refuses to ever
        // write them (issue #79).
        var netRegs = [];
        if (entry && entry.inputs) {
            if (entry.inputs.WLAN != null) netRegs.push(entry.inputs.WLAN);
            if (entry.inputs.LAN  != null) netRegs.push(entry.inputs.LAN);
        }
        return {
            off:    (entry && entry.cmds && entry.cmds.modOff)   || DEFAULT_MOD_INPUTS.off,
            data1:  (entry && entry.cmds && entry.cmds.modData1) || DEFAULT_MOD_INPUTS.data1,
            usbReg: (entry && entry.inputs && entry.inputs.USB != null)
                        ? entry.inputs.USB : DEFAULT_MOD_INPUTS.usbReg,
            micReg: (entry && entry.inputs && entry.inputs.MIC != null)
                        ? entry.inputs.MIC : DEFAULT_MOD_INPUTS.micReg,
            netRegs: netRegs,
        };
    }
    // Append a single value byte to a CI-V prefix, returning a fresh Uint8Array.
    function _appendByte(prefix, value) {
        var out = new Uint8Array(prefix.length + 1);
        out.set(prefix);
        out[prefix.length] = value & 0xFF;
        return out;
    }
    function cmdSetModInput(prefix, regByte) { return _appendByte(prefix, regByte); }
    function cmdReadModInput(prefix) { return new Uint8Array(prefix); }
    function parseModInputReply(payload, prefix) {
        if (payload.length < prefix.length + 1) return null;
        for (var i = 0; i < prefix.length; i++) {
            if (payload[i] !== prefix[i]) return null;
        }
        return payload[prefix.length];
    }
    // Back-compat shims — same surface, IC-7300 defaults.
    function cmdSetDataOffMod(input) { return cmdSetModInput(DEFAULT_MOD_INPUTS.off, input); }
    function cmdReadDataOffMod()     { return cmdReadModInput(DEFAULT_MOD_INPUTS.off); }
    function cmdSetDataMod(input)    { return cmdSetModInput(DEFAULT_MOD_INPUTS.data1, input); }
    function parseDataOffModReply(payload) { return parseModInputReply(payload, DEFAULT_MOD_INPUTS.off); }
    var MOD_INPUT_USB = DEFAULT_MOD_INPUTS.usbReg;
    var MOD_INPUT_MIC = DEFAULT_MOD_INPUTS.micReg;

    // Probe frame for auto-detecting the rig: broadcast read-transceiver-ID.
    // Any rig listening on the bus replies with its own CI-V address in the
    // frame's "from" field (regardless of how the rig is currently addressed).
    var PROBE_FRAME = new Uint8Array([0xFE, 0xFE, 0x00, 0xE0, 0x19, 0x00, 0xFD]);

    // ---------- Response parsers ------------------------------------------
    //
    // Parsers consume the frame payload (i.e. starting at the cmd byte).
    // Return null if the payload doesn't match.

    function parseFrequencyReply(payload) {
        // Solicited: [0x03, b0..b4 or b5]
        // Unsolicited (the rig pushes 0x00 frames whenever the dial moves):
        //                  [0x00, b0..b4 or b5]
        if (payload.length < 6) return null;
        if (payload[0] !== 0x03 && payload[0] !== 0x00) return null;
        return decodeBcdLE(payload.slice(1));
    }

    // Reply to cmdReadSelectedFreq / cmdReadUnselectedFreq.
    // Layout: [0x25, 0x00 | 0x01, b0..b4 or b5]
    // selected=true -> the rig's currently-selected VFO; selected=false -> the other.
    function parseSelectedUnselectedFreqReply(payload) {
        if (payload.length < 7) return null;
        if (payload[0] !== 0x25) return null;
        if (payload[1] !== 0x00 && payload[1] !== 0x01) return null;
        return { hz: decodeBcdLE(payload.slice(2)), selected: payload[1] === 0x00 };
    }

    // Reply to cmdReadMainFreq / cmdReadSubFreq on cmd29 rigs.
    // Layout: [0x29, recv (0=Main, 1=Sub), 0x03 | 0x00, b0..b4 or b5]
    // (0x00 covers the unsolicited form the rig sends on dial motion.)
    function parseCmd29FreqReply(payload) {
        if (payload.length < 8) return null;
        if (payload[0] !== 0x29) return null;
        if (payload[2] !== 0x03 && payload[2] !== 0x00) return null;
        return { hz: decodeBcdLE(payload.slice(3)), receiver: payload[1] };
    }

    function parseModeReply(payload) {
        // Solicited: [0x04, mode, filter]
        // Unsolicited: [0x01, mode, filter]
        if (payload.length < 2) return null;
        if (payload[0] !== 0x04 && payload[0] !== 0x01) return null;
        var modeName = CODE_TO_MODE[payload[1]] || ('mode_0x' + payload[1].toString(16));
        var filter = payload.length >= 3 ? payload[2] : null;
        return { mode: modeName, filter: filter };
    }

    function parsePTTReply(payload) {
        // [0x1C, 0x00, state]
        if (payload.length < 3 || payload[0] !== 0x1C || payload[1] !== 0x00) return null;
        return payload[2] !== 0x00;
    }

    function parseSMeterReply(payload) {
        // [0x15, 0x02, b0, b1] -> 0..255
        if (payload.length < 4 || payload[0] !== 0x15 || payload[1] !== 0x02) return null;
        return decodeBcdLevel(payload[2], payload[3]);
    }

    function parseTransceiverIDReply(payload) {
        // [0x19, 0x00, civAddr]
        if (payload.length < 3 || payload[0] !== 0x19 || payload[1] !== 0x00) return null;
        return payload[2];
    }

    // OK / NG response (when issuing a set command without expecting data back).
    // OK = single 0xFB payload; NG = single 0xFA payload.
    function parseAck(payload) {
        if (payload.length === 1 && payload[0] === 0xFB) return true;
        if (payload.length === 1 && payload[0] === 0xFA) return false;
        return null;
    }

    // ---------- Memory contents (cmd 0x1A 0x00) --------------------------
    //
    // The wire format for memory contents is rig-specific and described by
    // the "MemFormat" string from rigs/<model>.rig — e.g. for the IC-7300:
    //
    //   %01.2b %3.1d %4.5f %9.1g %10.1h %11.1k %12.3n %15.3o %18.5F
    //   %23.1G %24.1H %25.1K %26.3N %29.3O %32.10z
    //
    // Each token is %<offset>.<length><spec>. Specs follow the table in
    // src/radio/icomcommander.cpp. Offsets are 1-based and used on the
    // parse path; the encoder appends in token order.

    function parseMemFormat(str) {
        if (!str) return null;
        var out = [];
        var re = /%(\d+)\.(\d+)([a-zA-Z+])/g;
        var m;
        while ((m = re.exec(str)) !== null) {
            out.push({ pos: parseInt(m[1], 10), len: parseInt(m[2], 10), spec: m[3] });
        }
        return out;
    }

    // BCD helpers, big-endian — matches icomCommander::bcdEncodeInt /
    // bcdHexToUInt. Used for memory channel, group, and CTCSS tone (in
    // tenths of Hz). Frequency uses the existing little-endian encoding.
    function bcdEncodeCharBE(num) {
        var n = Math.max(0, Math.min(99, Math.floor(num)));
        return (((Math.floor(n / 10) & 0x0F) << 4) | (n % 10)) & 0xFF;
    }
    function bcdEncodeIntBE(num) {
        var n = Math.max(0, Math.min(9999, Math.floor(num)));
        var th = Math.floor(n / 1000); n -= th * 1000;
        var hu = Math.floor(n / 100);  n -= hu * 100;
        var te = Math.floor(n / 10);
        var un = n - te * 10;
        return [((th & 0x0F) << 4) | (hu & 0x0F), ((te & 0x0F) << 4) | (un & 0x0F)];
    }
    function bcdDecodeCharBE(b) {
        return ((b >> 4) & 0x0F) * 10 + (b & 0x0F);
    }
    function bcdDecodeIntBE(b0, b1) {
        return (((b0 >> 4) & 0x0F) * 1000 + (b0 & 0x0F) * 100
              + ((b1 >> 4) & 0x0F) * 10   + (b1 & 0x0F));
    }

    // Stored CTCSS tones travel as the printable name ('88.5'), matching the
    // server build's memoryType::tone, so the SPA renders both forks the same.
    function toneNameFromReg(reg) { return ((reg | 0) / 10).toFixed(1); }
    function toneRegFromName(name) {
        var v = Math.round(parseFloat(name) * 10);
        return isFinite(v) && v > 0 ? v : 0;
    }

    // Find the 'a' (group) spec, if any — the read-frame payload for rigs
    // that have memory groups starts with the group bytes.
    function _memGroupSpec(memFormat) {
        for (var i = 0; i < memFormat.length; i++) {
            if (memFormat[i].spec === 'a') return memFormat[i];
        }
        return null;
    }

    // Build the CI-V payload that READS one memory channel. The rig
    // responds with a full memory-contents frame for that channel — or a
    // short reply (channel + 0xFF terminator, or just truncation) when the
    // memory is empty.
    function cmdReadMemoryContents(channel, group, memFormat) {
        var data = [0x1A, 0x00];
        var aSpec = _memGroupSpec(memFormat);
        if (aSpec) {
            if (aSpec.len === 1) {
                data.push(bcdEncodeCharBE(group | 0));
            } else {
                var gb = bcdEncodeIntBE(group | 0);
                data.push(gb[0], gb[1]);
            }
        }
        var cb = bcdEncodeIntBE(channel | 0);
        data.push(cb[0], cb[1]);
        return new Uint8Array(data);
    }

    // Build the CI-V payload that WRITES a memory channel from `mem`.
    // `mem` mirrors include/wfwebtypes.h memoryType; only the fields we need
    // for a basic VFO-A snapshot are populated by the caller.
    function cmdWriteMemoryContents(mem, memFormat) {
        var data = [0x1A, 0x00];
        for (var i = 0; i < memFormat.length; i++) {
            var p = memFormat[i];
            if (_encodeMemSpec(data, p, mem)) break;
        }
        return new Uint8Array(data);
    }

    // Build a "clear this channel" frame. Sets mem.del so the first
    // del-aware spec ('c'/'C'/'d'/'f'/'F') writes 0xFF and the encoder
    // stops after the channel/group prefix — matching the C++ path.
    function cmdClearMemoryContents(channel, group, memFormat) {
        return cmdWriteMemoryContents(
            { del: true, channel: channel | 0, group: group | 0 },
            memFormat
        );
    }

    // ---------- Memory mode / channel select (cmd 0x08, 0x07) -----------
    // Mirrors icomCommander's funcMemoryMode / funcMemoryGroup /
    // funcVFOModeSelect encoders (issue #92):
    //   08 <ch>     select a channel. Always 2 BCD bytes — the 1-byte form
    //               truncates channels > 99. The rig stays on VFO A/B.
    //   08          bare: enter memory mode (the front-panel V/M switch).
    //   08 A0 <g>   select a memory group. Width follows the memFormat 'a'
    //               spec (IC-705/905/R8600 %1.2a = 2 bytes, IC-7100/9100
    //               %1.1a = 1) — the 2-byte rigs reject a 1-byte group.
    //   07          bare: VFO mode, exits memory mode. cmd29 rigs (IC-7610)
    //               want it prefixed, 29 00 07.
    function cmdSelectMemoryChannel(channel) {
        var cb = bcdEncodeIntBE(channel | 0);
        return new Uint8Array([0x08, cb[0], cb[1]]);
    }
    function cmdMemoryMode() { return new Uint8Array([0x08]); }
    function cmdSelectMemoryGroup(group, memFormat) {
        var aSpec = memFormat ? _memGroupSpec(memFormat) : null;
        if (aSpec && aSpec.len === 2) {
            var gb = bcdEncodeIntBE(group | 0);
            return new Uint8Array([0x08, 0xA0, gb[0], gb[1]]);
        }
        return new Uint8Array([0x08, 0xA0, bcdEncodeCharBE(group | 0)]);
    }
    function cmdVfoMode(cmd29) {
        return cmd29 ? new Uint8Array([0x29, 0x00, 0x07]) : new Uint8Array([0x07]);
    }

    // A blank memory channel answers the frequency and mode reads with a
    // lone 0xFF (IC-705: 25 00 FF / 26 00 FF; plain reads 03 FF / 04 FF).
    // Returns 'freq' | 'mode' | null.
    function parseBlankReply(payload) {
        if (payload.length === 3 && (payload[1] === 0x00 || payload[1] === 0x01) && payload[2] === 0xFF) {
            if (payload[0] === 0x25) return 'freq';
            if (payload[0] === 0x26) return 'mode';
        }
        if (payload.length === 2 && payload[1] === 0xFF) {
            if (payload[0] === 0x03) return 'freq';
            if (payload[0] === 0x04) return 'mode';
        }
        return null;
    }

    function _encodeMemSpec(data, p, mem) {
        var len = p.len;
        switch (p.spec) {
        case 'a':
            if (len === 1) {
                data.push(bcdEncodeCharBE(mem.group || 0));
            } else {
                var gb = bcdEncodeIntBE(mem.group || 0);
                data.push(gb[0], gb[1]);
            }
            return false;
        case 'b': {
            var cb = bcdEncodeIntBE(mem.channel | 0);
            data.push(cb[0], cb[1]);
            return false;
        }
        case 'c':
        case 'C':
            if (mem.del) { data.push(0xFF); return true; }
            data.push((mem.skip || 0) << 4 | (mem.scan || 0));
            return false;
        case 'd':
            if (mem.del) { data.push(0xFF); return true; }
            data.push(((mem.split || 0) << 4 & 0xF0) | ((mem.scan || 0) & 0x0F));
            return false;
        case 'D':
            data.push((mem.duplex || 0) & 0xFF);
            return false;
        case 'e':
            data.push((mem.vfo || 0) & 0xFF);
            return false;
        case 'E':
            data.push((mem.vfoB || 0) & 0xFF);
            return false;
        case 'f':
            if (mem.del) { data.push(0xFF); return true; }
            _appendFreqLE(data, mem.frequency || 0, len);
            return false;
        case 'F':
            _appendFreqLE(data, mem.frequencyB || 0, len);
            return false;
        case 'g':
            data.push(bcdEncodeCharBE(mem.mode || 0));
            return false;
        case 'G':
            data.push(bcdEncodeCharBE(mem.modeB || 0));
            return false;
        case 'h':
            data.push(bcdEncodeCharBE(mem.filter || 0));
            return false;
        case 'H':
            data.push(bcdEncodeCharBE(mem.filterB || 0));
            return false;
        case 'i':
            data.push(bcdEncodeCharBE(mem.datamode || 0));
            return false;
        case 'I':
            data.push(bcdEncodeCharBE(mem.datamodeB || 0));
            return false;
        case 'j':
            data.push((((mem.duplex || 0) << 4) | ((mem.tonemode || 0) & 0x0F)) & 0xFF);
            return false;
        case 'J':
            data.push((((mem.duplexB || 0) << 4) | ((mem.tonemodeB || 0) & 0x0F)) & 0xFF);
            return false;
        case 'k':
            data.push((((mem.datamode || 0) << 4) | ((mem.tonemode || 0) & 0x0F)) & 0xFF);
            return false;
        case 'K':
            data.push((((mem.datamodeB || 0) << 4) | ((mem.tonemodeB || 0) & 0x0F)) & 0xFF);
            return false;
        case 'l':
            data.push((mem.tonemode || 0) & 0xFF);
            return false;
        case 'L':
            data.push((mem.tonemodeB || 0) & 0xFF);
            return false;
        case 'm':
            data.push(((mem.dsql || 0) << 4) & 0xFF);
            return false;
        case 'M':
            data.push(((mem.dsqlB || 0) << 4) & 0xFF);
            return false;
        case 'n':
        case 'o':
        case 'N':
        case 'O': {
            // CTCSS tone in tenths of Hz, big-endian BCD across 2 bytes,
            // preceded by an invert-flags byte (always 0 for CTCSS) → 3 bytes
            // total. The IC-7300 NACKs the whole frame if the value is zero,
            // even with tonemode off, so an unset tone falls back to 67.0 —
            // the lowest standard CTCSS and wfwebtypes.h's own default.
            var isTx = (p.spec === 'n' || p.spec === 'N');
            var isB = (p.spec === 'N' || p.spec === 'O');
            var src = isTx ? (isB ? mem.toneB : mem.tone)
                           : (isB ? mem.tsqlB : mem.tsql);
            data.push(0x00);
            if (len >= 3) {
                var tb = bcdEncodeIntBE(toneRegFromName(src) || 670);
                data.push(tb[0], tb[1]);
            }
            for (var nfi = 3; nfi < len; nfi++) data.push(0x00);
            return false;
        }
        case 'p':
            data.push(((((mem.dtcsp || 0) << 3) & 0x10) | ((mem.dtcsp || 0) & 0x01)) & 0xFF);
            return false;
        case 'P':
            data.push(((((mem.dtcspB || 0) << 3) & 0x10) | ((mem.dtcspB || 0) & 0x01)) & 0xFF);
            return false;
        case 'q': {
            var qb = bcdEncodeIntBE(mem.dtcs || 0);
            data.push(qb[0], qb[1]);
            return false;
        }
        case 'Q': {
            var Qb = bcdEncodeIntBE(mem.dtcsB || 0);
            data.push(Qb[0], Qb[1]);
            return false;
        }
        case 'r':
            data.push(bcdEncodeCharBE(mem.dvsql || 0));
            return false;
        case 'R':
            data.push(bcdEncodeCharBE(mem.dvsqlB || 0));
            return false;
        case 's':
        case 'S':
            // Repeater shift. The field drops the two lowest digits, so its
            // unit is 100 Hz — same convention as CI-V 0x0D.
            _appendFreqLE(data, Math.round((p.spec === 's' ? (mem.duplexOffset || 0)
                                                           : (mem.duplexOffsetB || 0)) / 100), len);
            return false;
        case 't':
        case 'T':
        case 'u':
        case 'U':
        case 'v':
        case 'V':
            // D-STAR / duplex offset / call fields. Pad to declared length
            // with zeros (D-STAR) or spaces (call signs). Without UI to
            // populate them, the contents are "unset" — zeros are accepted
            // by the rig as "empty".
            for (var dfi = 0; dfi < len; dfi++) data.push(0x00);
            return false;
        case 'w':
            // Tuning step: 1 enable + 1 step + 2 prog ts BCD = 4 bytes
            for (var wfi = 0; wfi < len; wfi++) data.push(0x00);
            return false;
        case 'x':
            data.push(bcdEncodeCharBE(mem.atten || 0));
            data.push(bcdEncodeCharBE(mem.preamp || 0));
            return false;
        case 'y':
            data.push(bcdEncodeCharBE(mem.antenna || 0));
            return false;
        case '+':
            data.push(bcdEncodeCharBE(mem.ipplus ? 1 : 0));
            return false;
        case 'z': {
            // Right-pad the channel name with spaces (0x20) to declared
            // length. mem.name is a JS string — convert to bytes.
            var name = String(mem.name || '');
            for (var zi = 0; zi < len; zi++) {
                var ch = zi < name.length ? name.charCodeAt(zi) & 0x7F : 0x20;
                data.push(ch);
            }
            return false;
        }
        default:
            // Unknown / mode-dependent ('Z'). Skip — the rig will accept a
            // short trailing frame, same as the C++ path when 'Z' yields
            // no output.
            return false;
        }
    }

    function _appendFreqLE(data, hz, len) {
        var bcd = encodeBcdLE(hz | 0, len);
        for (var i = 0; i < bcd.length; i++) data.push(bcd[i]);
    }

    // ---------- Band stacking register (cmd 0x1A 0x01) -------------------
    // The rig's per-band memory behind its BAND keys: three slots per band
    // holding freq + mode + filter (+ data/tone bytes whose layout differs
    // per rig family and is not consumed here). `bsr` is the rig file's
    // Bands\N\BSR code, carried in rig-caps bands[].bsr; `reg` is 1..3,
    // 1 = most recent. The command without data reads the slot.
    function cmdReadBandStack(bsr, reg) {
        return new Uint8Array([0x1A, 0x01, encodeBcd2(bsr), encodeBcd2(reg)]);
    }

    // Write a register: the rig rejects a record without its data / tone
    // bytes (IC-7300 bench, 2026-10-09), so `tail` is what a read of the
    // same register returned after its filter byte, echoed back verbatim
    // (read-modify-write; the layout of those bytes differs per rig).
    function cmdWriteBandStack(bsr, reg, hz, modeName, filter, tail, nBytes) {
        var code = MODE_TO_CODE[modeName];
        if (code === undefined) throw new Error('unknown mode: ' + modeName);
        var out = [0x1A, 0x01, encodeBcd2(bsr), encodeBcd2(reg)];
        var fb = encodeBcdLE(hz, nBytes || 5);
        for (var i = 0; i < fb.length; i++) out.push(fb[i]);
        out.push(code, Math.max(1, Math.min(3, filter | 0)));
        for (var j = 0; tail && j < tail.length; j++) out.push(tail[j]);
        return new Uint8Array(out);
    }

    // Parse a `0x1A 0x01 …` reply: {bsr, reg, frequency, modeCode, mode,
    // filter, nBytes, tail}, or null for anything else / a truncated frame.
    // `bands` is the rig-caps band table, for the frequency width (5 bytes
    // everywhere but the IC-905's 10 GHz band).
    function parseBandStackReply(payload, bands) {
        if (!payload || payload.length < 4) return null;
        if (payload[0] !== 0x1A || payload[1] !== 0x01) return null;
        var bsr = bcdDecodeCharBE(payload[2]);
        var reg = bcdDecodeCharBE(payload[3]);
        var nBytes = 5;
        for (var i = 0; bands && i < bands.length; i++) {
            if (bands[i].bsr === bsr && bands[i].bytes) { nBytes = bands[i].bytes; break; }
        }
        if (payload.length < 4 + nBytes + 2) return null;
        var fb = [];
        for (var j = 0; j < nBytes; j++) fb.push(payload[4 + j]);
        // Mode is the raw register byte (0x17 DV / 0x22 DD are hex, not BCD).
        var modeCode = payload[4 + nBytes];
        var tail = [];
        for (var k = 6 + nBytes; k < payload.length; k++) tail.push(payload[k]);
        return {
            bsr: bsr, reg: reg,
            frequency: decodeBcdLE(fb),
            modeCode: modeCode,
            mode: CODE_TO_MODE[modeCode] || null,
            filter: payload[5 + nBytes] || 1,
            nBytes: nBytes,
            tail: tail
        };
    }

    // Parse an incoming `0x1A 0x00 …` reply. Returns null if the reply
    // isn't a memory-contents frame; otherwise returns the populated `mem`
    // (with `mem.empty = true` if the rig truncated the response, which
    // signals "no entry stored for this channel").
    function parseMemoryContentsReply(payload, memFormat) {
        if (!payload || payload.length < 2) return null;
        if (payload[0] !== 0x1A || payload[1] !== 0x00) return null;
        if (!memFormat) return null;
        // Skip the 0x1A 0x00 cmd bytes. The format's offsets are 1-based
        // against the payload as the rig sees it (post-cmd bytes).
        var data = payload.subarray ? payload.subarray(2) : payload.slice(2);
        var mem = _newMemDefaults();
        for (var i = 0; i < memFormat.length; i++) {
            var p = memFormat[i];
            var off = p.pos - 1;
            if (off + p.len > data.length) {
                mem.empty = true;
                break;
            }
            _decodeMemSpec(mem, p, data, off);
        }
        // Mirror webserver.cpp's empty-detection (a freq-of-zero, mode-of-zero
        // memory came from a truncated response on rigs that just drop the
        // reply for absent channels).
        if (!mem.empty && (mem.frequency || 0) === 0 && (mem.mode || 0) === 0) {
            mem.empty = true;
        }
        return mem;
    }

    function _newMemDefaults() {
        return {
            channel: 0, group: 0, del: false, empty: false,
            scan: 0, skip: 0, split: 0,
            frequency: 0, mode: 0, filter: 1, datamode: 0, tonemode: 0,
            tone: '', tsql: '', dtcs: 0, dtcsp: 0,
            duplex: 0, duplexOffset: 0, dsql: 0, dvsql: 0,
            frequencyB: 0, modeB: 0, filterB: 1, datamodeB: 0, tonemodeB: 0,
            toneB: '', tsqlB: '', dtcsB: 0, dtcspB: 0, duplexB: 0, duplexOffsetB: 0,
            atten: 0, preamp: 0, antenna: 0, ipplus: false,
            name: '',
        };
    }

    function _decodeMemSpec(mem, p, data, off) {
        var len = p.len;
        switch (p.spec) {
        case 'a':
            mem.group = (len === 1) ? bcdDecodeCharBE(data[off])
                                    : bcdDecodeIntBE(data[off], data[off + 1]);
            break;
        case 'b':
            mem.channel = bcdDecodeIntBE(data[off], data[off + 1]);
            break;
        case 'c':
            if (data[off] === 0xFF) mem.del = true;
            else mem.scan = data[off];
            break;
        case 'C':
            if (data[off] === 0xFF) mem.del = true;
            else { mem.skip = (data[off] >> 4) & 0xF; mem.scan = data[off] & 0xF; }
            break;
        case 'd':
            if (data[off] === 0xFF) mem.del = true;
            else { mem.split = (data[off] >> 4) & 0xF; mem.scan = data[off] & 0xF; }
            break;
        case 'D':
            mem.duplex = data[off] & 0xF;
            break;
        case 'f':
            if (data[off] === 0xFF && _allFF(data, off, len)) { mem.del = true; break; }
            mem.frequency = decodeBcdLE(data.subarray ? data.subarray(off, off + len)
                                                     : data.slice(off, off + len));
            break;
        case 'F':
            mem.frequencyB = decodeBcdLE(data.subarray ? data.subarray(off, off + len)
                                                      : data.slice(off, off + len));
            break;
        case 'g':
            mem.mode = bcdDecodeCharBE(data[off]);
            break;
        case 'G':
            mem.modeB = bcdDecodeCharBE(data[off]);
            break;
        case 'h':
            mem.filter = bcdDecodeCharBE(data[off]);
            break;
        case 'H':
            mem.filterB = bcdDecodeCharBE(data[off]);
            break;
        case 'i':
            mem.datamode = bcdDecodeCharBE(data[off]);
            break;
        case 'I':
            mem.datamodeB = bcdDecodeCharBE(data[off]);
            break;
        case 'j':
            mem.duplex = (data[off] >> 4) & 0xF;
            mem.tonemode = data[off] & 0xF;
            break;
        case 'J':
            mem.duplexB = (data[off] >> 4) & 0xF;
            mem.tonemodeB = data[off] & 0xF;
            break;
        case 'k':
            mem.datamode = (data[off] >> 4) & 0xF;
            mem.tonemode = data[off] & 0xF;
            break;
        case 'K':
            mem.datamodeB = (data[off] >> 4) & 0xF;
            mem.tonemodeB = data[off] & 0xF;
            break;
        case 'z': {
            var s = '';
            for (var zi = 0; zi < len; zi++) {
                var ch = data[off + zi];
                if (ch === 0x00 || ch === 0xFF) break;
                if (ch >= 0x20 && ch < 0x7F) s += String.fromCharCode(ch);
            }
            mem.name = s.replace(/\s+$/, '');
            break;
        }
        case 'l':
            mem.tonemode = data[off] & 0x0F;
            break;
        case 'L':
            mem.tonemodeB = data[off] & 0x0F;
            break;
        case 'm':
            mem.dsql = (data[off] >> 4) & 0x0F;
            break;
        case 'M':
            mem.dsqlB = (data[off] >> 4) & 0x0F;
            break;
        // Tone fields lead with an invert-flags byte; the value follows as
        // two big-endian BCD bytes.
        case 'n':
            mem.tone = toneNameFromReg(bcdDecodeIntBE(data[off + 1], data[off + 2]));
            break;
        case 'N':
            mem.toneB = toneNameFromReg(bcdDecodeIntBE(data[off + 1], data[off + 2]));
            break;
        case 'o':
            mem.tsql = toneNameFromReg(bcdDecodeIntBE(data[off + 1], data[off + 2]));
            break;
        case 'O':
            mem.tsqlB = toneNameFromReg(bcdDecodeIntBE(data[off + 1], data[off + 2]));
            break;
        // DTCS polarity: bit 4 inverts TX, bit 0 inverts RX — the same
        // packing the encoder above writes.
        case 'p':
            mem.dtcsp = ((data[off] >> 3) & 0x02) | (data[off] & 0x01);
            break;
        case 'P':
            mem.dtcspB = ((data[off] >> 3) & 0x02) | (data[off] & 0x01);
            break;
        case 'q':
            mem.dtcs = bcdDecodeIntBE(data[off], data[off + 1]);
            break;
        case 'Q':
            mem.dtcsB = bcdDecodeIntBE(data[off], data[off + 1]);
            break;
        case 'r':
            mem.dvsql = bcdDecodeCharBE(data[off]);
            break;
        case 'R':
            mem.dvsqlB = bcdDecodeCharBE(data[off]);
            break;
        case 's':
            mem.duplexOffset = decodeBcdLE(data.subarray ? data.subarray(off, off + len)
                                                         : data.slice(off, off + len)) * 100;
            break;
        case 'S':
            mem.duplexOffsetB = decodeBcdLE(data.subarray ? data.subarray(off, off + len)
                                                          : data.slice(off, off + len)) * 100;
            break;
        // Remaining fields (D-STAR calls, antenna, IP+) aren't surfaced in
        // the standalone UI — leave defaults in place.
        default:
            break;
        }
    }

    function _allFF(data, off, len) {
        for (var i = 0; i < len; i++) if (data[off + i] !== 0xFF) return false;
        return true;
    }

    global.IcomCiv = {
        FE: FE, FD: FD, CONTROLLER_ADDR: CONTROLLER_ADDR,
        PROBE_FRAME: PROBE_FRAME,
        buildFrame: buildFrame,
        CivParser: CivParser,
        encodeBcdLE: encodeBcdLE,
        decodeBcdLE: decodeBcdLE,
        encodeBcd2: encodeBcd2,
        encodeBcdLevel: encodeBcdLevel,
        decodeBcdLevel: decodeBcdLevel,
        modeToCode: MODE_TO_CODE,
        codeToMode: CODE_TO_MODE,
        // command builders
        cmdReadFrequency: cmdReadFrequency,
        cmdReadSelectedFreq: cmdReadSelectedFreq,
        cmdReadUnselectedFreq: cmdReadUnselectedFreq,
        cmdReadMainFreq: cmdReadMainFreq,
        cmdReadSubFreq: cmdReadSubFreq,
        cmdSetFrequency: cmdSetFrequency,
        cmdReadMode: cmdReadMode,
        cmdSetMode: cmdSetMode,
        cmdReadPTT: cmdReadPTT,
        cmdSetPTT: cmdSetPTT,
        cmdReadSMeter: cmdReadSMeter,
        cmdReadTransceiverID: cmdReadTransceiverID,
        cmdReadAnalogLevel: cmdReadAnalogLevel,
        cmdSetAnalogLevel: cmdSetAnalogLevel,
        cmdReadBoolFunc: cmdReadBoolFunc,
        cmdSetBoolFunc: cmdSetBoolFunc,
        cmdSetPreamp: cmdSetPreamp,
        cmdReadBreakIn: cmdReadBreakIn,
        cmdSetBreakIn: cmdSetBreakIn,
        cmdReadAgc: cmdReadAgc,
        cmdSetAgc: cmdSetAgc,
        cmdReadTxBandwidth: cmdReadTxBandwidth,
        cmdSetTxBandwidth: cmdSetTxBandwidth,
        cmdReadAttenuator: cmdReadAttenuator,
        cmdSetAttenuator: cmdSetAttenuator,
        cmdReadAntenna: cmdReadAntenna,
        cmdSetAntenna: cmdSetAntenna,
        parseAntennaReply: parseAntennaReply,
        cmdReadFilterWidth: cmdReadFilterWidth,
        cmdSetFilterWidth: cmdSetFilterWidth,
        parseFilterWidthReply: parseFilterWidthReply,
        cmdReadSplit: cmdReadSplit,
        cmdSetSplit: cmdSetSplit,
        cmdSetDuplex: cmdSetDuplex,
        // Repeater access tone
        toneModeFromReg: toneModeFromReg,
        toneModeToReg: toneModeToReg,
        toneModeUsesTone: toneModeUsesTone,
        toneModeUsesTsql: toneModeUsesTsql,
        toneModeUsesDtcs: toneModeUsesDtcs,
        toneNameFromReg: toneNameFromReg,
        toneRegFromName: toneRegFromName,
        toneModeFromBools: toneModeFromBools,
        cmdReadToneBool: cmdReadToneBool,
        cmdSetToneBool: cmdSetToneBool,
        parseToneBoolReply: parseToneBoolReply,
        cmdReadToneSqlType: cmdReadToneSqlType,
        cmdSetToneSqlType: cmdSetToneSqlType,
        parseToneSqlTypeReply: parseToneSqlTypeReply,
        cmdReadTone: cmdReadTone,
        cmdSetTone: cmdSetTone,
        parseToneReply: parseToneReply,
        cmdReadSqlStatus: cmdReadSqlStatus,
        parseSqlStatusReply: parseSqlStatusReply,
        cmdReadDuplexOffset: cmdReadDuplexOffset,
        cmdSetDuplexOffset: cmdSetDuplexOffset,
        cmdSelectVFO: cmdSelectVFO,
        cmdSwapVFO: cmdSwapVFO,
        cmdEqualizeVFO: cmdEqualizeVFO,
        cmdReadTuner: cmdReadTuner,
        cmdSetTuner: cmdSetTuner,
        cmdSetPower: cmdSetPower,
        buildPowerOnFrame: buildPowerOnFrame,
        cmdReadPowerMeter: cmdReadPowerMeter,
        cmdReadSwrMeter: cmdReadSwrMeter,
        cmdReadAlcMeter: cmdReadAlcMeter,
        cmdReadCompMeter: cmdReadCompMeter,
        cmdReadVdMeter: cmdReadVdMeter,
        cmdReadIdMeter: cmdReadIdMeter,
        cmdSendCW: cmdSendCW,
        splitCWText: splitCWText,
        cmdStopCW: cmdStopCW,
        cmdSetScopeSpan: cmdSetScopeSpan,
        cmdReadScopeSpan: cmdReadScopeSpan,
        parseScopeSpanReply: parseScopeSpanReply,
        cmdSetScopeRef: cmdSetScopeRef,
        cmdSetScopeSpeed: cmdSetScopeSpeed,
        cmdSetScopeMode: cmdSetScopeMode,
        cmdSetScopeFixedEdges: cmdSetScopeFixedEdges,
        cmdSetScopeEdge: cmdSetScopeEdge,
        cmdSetDataOffMod: cmdSetDataOffMod,
        cmdReadDataOffMod: cmdReadDataOffMod,
        cmdSetDataMod: cmdSetDataMod,
        parseDataOffModReply: parseDataOffModReply,
        MOD_INPUT_USB: MOD_INPUT_USB,
        MOD_INPUT_MIC: MOD_INPUT_MIC,
        // Per-rig MOD INPUT (preferred over the back-compat helpers above)
        getRigModInputs: getRigModInputs,
        cmdSetModInput: cmdSetModInput,
        cmdReadModInput: cmdReadModInput,
        parseModInputReply: parseModInputReply,
        // response parsers
        parseFrequencyReply: parseFrequencyReply,
        parseSelectedUnselectedFreqReply: parseSelectedUnselectedFreqReply,
        parseCmd29FreqReply: parseCmd29FreqReply,
        parseModeReply: parseModeReply,
        parsePTTReply: parsePTTReply,
        parseSMeterReply: parseSMeterReply,
        parseTransceiverIDReply: parseTransceiverIDReply,
        parseAnalogLevelReply: parseAnalogLevelReply,
        parseBoolFuncReply: parseBoolFuncReply,
        parseAttenuatorReply: parseAttenuatorReply,
        parseSplitReply: parseSplitReply,
        parseDuplexReply: parseDuplexReply,
        parseDuplexOffsetReply: parseDuplexOffsetReply,
        parseTunerReply: parseTunerReply,
        parseTxMeterReply: parseTxMeterReply,
        calMeter: calMeter,
        getRigMeterTable: getRigMeterTable,
        parseAck: parseAck,
        // Memory contents (cmd 0x1A 0x00)
        parseMemFormat: parseMemFormat,
        getRigMemFormat: getRigMemFormat,
        cmdReadMemoryContents: cmdReadMemoryContents,
        cmdWriteMemoryContents: cmdWriteMemoryContents,
        cmdClearMemoryContents: cmdClearMemoryContents,
        parseMemoryContentsReply: parseMemoryContentsReply,
        // Band stacking register (0x1A 0x01)
        cmdReadBandStack: cmdReadBandStack,
        cmdWriteBandStack: cmdWriteBandStack,
        parseBandStackReply: parseBandStackReply,
        memGroupSpec: _memGroupSpec,
        // Memory mode / channel / group select (cmd 0x08) + VFO mode (0x07)
        cmdSelectMemoryChannel: cmdSelectMemoryChannel,
        cmdMemoryMode: cmdMemoryMode,
        cmdSelectMemoryGroup: cmdSelectMemoryGroup,
        cmdVfoMode: cmdVfoMode,
        parseBlankReply: parseBlankReply,
    };
})(window);
