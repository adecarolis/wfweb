// Digital voice modes: one table for both pages, the recorder and urltune.
// The server's copy is include/dvmodes.h / src/dvmodes.cpp; keep the ids and
// the flags the same in both.
//
//   id             what travels in setFreeDV / freedvStatus / freedvModes
//   label          the name as the mode's authors write it
//   short          at most four characters, for the top-bar mode tile on a
//                  phone ("USB | RADE" is all that fits at 360 px)
//   reporter       the spotting service the mode is told to, and to no
//                  other: 'freedv' (the FreeDV Reporter) or 'hamdv'
//                  (hamdv.rfcake.com); the page's reporter dot follows it
//   hasFreqOffset  the receiver reports the frequency offset of the signal
//   hasMistune     the receiver says which way to tune while it cannot lock
//   sendsGrid      the station ID carries a grid locator next to the callsign
//   logMode        MODE of a QSO logged while the mode is on
//   txGain         fixed gain on the modem signal on its way to the rig; the
//                  Standalone build applies it in the page (dv-session.js), the
//                  server from its own table (the reasons are in dvmodes.cpp)
(function (root) {
    'use strict';

    var MODES = [
        { id: 'RADEV2', reporter: 'freedv', label: 'RADE V2', short: 'RADE', hasFreqOffset: true, hasMistune: true,
          sendsGrid: false, logMode: 'FREEDV', txGain: 0.26 },
        // The modes of N4IP.  Mondrian and Mondrian Lite are one signal on
        // the air, with networks of two sizes.
        { id: 'MONDRIAN', reporter: 'hamdv', label: 'Mondrian', short: 'MOND', hasFreqOffset: true, hasMistune: false,
          sendsGrid: true, logMode: 'DIGITALVOICE', txGain: 0.165 },
        { id: 'MONDRIANLITE', reporter: 'hamdv', label: 'Mondrian Lite', short: 'MONL', hasFreqOffset: true, hasMistune: false,
          sendsGrid: true, logMode: 'DIGITALVOICE', txGain: 0.165 },
        { id: 'NORAV1', reporter: 'hamdv', label: 'NORA V1', short: 'NOR1', hasFreqOffset: true, hasMistune: false,
          sendsGrid: true, logMode: 'DIGITALVOICE', txGain: 0.165 },
        { id: 'NORAV2', reporter: 'hamdv', label: 'NORA V2', short: 'NOR2', hasFreqOffset: true, hasMistune: false,
          sendsGrid: true, logMode: 'DIGITALVOICE', txGain: 0.165 }
    ];
    // Names older links and settings may still carry.
    var ALIASES = { RADE: 'RADEV2' };

    function canonical(id) {
        var k = String(id || '').toUpperCase();
        return ALIASES[k] || k;
    }
    function find(id) {
        var k = canonical(id);
        for (var i = 0; i < MODES.length; i++) if (MODES[i].id === k) return MODES[i];
        return null;
    }
    function label(id) {
        var m = find(id);
        return m ? m.label : String(id || '');
    }

    function short(id) {
        var m = find(id);
        return m ? m.short : String(id || '').slice(0, 4);
    }

    root.WfDvModes = { all: MODES, find: find, label: label, short: short, canonical: canonical };
})(typeof window !== 'undefined' ? window : globalThis);
