// wfweb contest export: a contest session's log as Cabrillo 3.0 or ADIF.
//
// Pure functions over the session object and its QSO list (see
// contest-store.mjs for both shapes); no DOM.  Used by the LOG window in both
// builds and by tests/contest_catalog_sim.mjs under node.
//
// A QSO here: { date 'YYYYMMDD', time 'HHMMSS' (UTC), call, freq (Hz), band,
// mode, rstSent, rstRcvd, sentExch, exch, stx, srx, stationCall, operator }.
// `sentExch` and `exch` are the exchanges without the report, blank-separated,
// in the catalogue's field order.

import { contestById, parseExchange, FIELDS } from './contest-catalog.mjs';

// Cabrillo writes HF in kHz and the bands above 30 MHz by name.
const VHF_NAMES = [[50e6, 54e6, '50'], [70e6, 71e6, '70'], [144e6, 148e6, '144'], [219e6, 225e6, '222'], [420e6, 450e6, '432'],
                   [902e6, 928e6, '902'], [1240e6, 1300e6, '1.2G'], [2300e6, 2450e6, '2.3G'], [3300e6, 3500e6, '3.4G'],
                   [5650e6, 5925e6, '5.7G'], [10e9, 10.5e9, '10G']];
export function cabrilloFreq(hz) {
    const f = Number(hz) || 0;
    if (f < 30e6) return String(Math.round(f / 1000));
    for (const [lo, hi, name] of VHF_NAMES) if (f >= lo && f <= hi) return name;
    return String(Math.round(f / 1000));
}
export function cabrilloMode(mode) {
    const m = String(mode || '').toUpperCase();
    if (m.indexOf('CW') === 0) return 'CW';
    if (m === 'FM' || m === 'WFM') return 'FM';
    if (m.indexOf('RTTY') === 0) return 'RY';
    if (/^(USB|LSB|SSB|AM|PH)/.test(m)) return 'PH';
    return 'DG';
}

// The sent exchange of one QSO, by field: stored blank-separated in the
// catalogue's order, the last field taking the rest when it is free text.
function sentFields(k, q) {
    const tokens = String(q.sentExch || '').toUpperCase().trim().split(/\s+/).filter(Boolean);
    const out = {};
    k.sent.forEach((f, i) => {
        out[f] = (FIELDS[f].greedy && i === k.sent.length - 1) ? tokens.slice(i).join(' ') : (tokens[i] || '');
    });
    if (k.sent.indexOf('serial') >= 0 && !out.serial && q.stx !== undefined && q.stx !== '') out.serial = String(q.stx);
    return out;
}
function column(key, value) {
    const w = key === 'rst' ? 3 : key === 'call' ? 13 : (FIELDS[key] ? FIELDS[key].width : 6);
    return String(value || '').padEnd(w, ' ');
}

// One "QSO:" line.  A received exchange that no longer parses (edited by
// hand, a contest changed after the fact) is written as it stands rather
// than dropped: a log checker's complaint beats a missing contact.
export function cabrilloQsoLine(session, q) {
    const k = contestById(session.contest);
    const my = String(q.stationCall || session.callsign || '').toUpperCase();
    const date = String(q.date || ''), time = String(q.time || '');
    const head = ['QSO:', cabrilloFreq(q.freq).padStart(5, ' '), cabrilloMode(q.mode),
                  date.slice(0, 4) + '-' + date.slice(4, 6) + '-' + date.slice(6, 8), time.slice(0, 4), my.padEnd(13, ' ')];
    const sent = sentFields(k, q);
    const sentCols = k.cabSent || (k.rst ? ['rst'] : []).concat(k.sent);
    const s = sentCols.map(c => column(c, c === 'rst' ? q.rstSent : c === 'call' ? my : sent[c]));
    const parsed = parseExchange(k, q.exch);
    let r;
    if (parsed.valid) {
        const fill = k.rcvdFill || {};
        const rcvdCols = k.cabRcvd ? k.cabRcvd.filter(c => c === 'rst' || c === 'call' || parsed.fields[c] !== undefined || fill[c] !== undefined)
                                   : (k.rst ? ['rst'] : []).concat(parsed.order);
        r = rcvdCols.map(c => column(c, c === 'rst' ? q.rstRcvd : c === 'call' ? q.call : parsed.fields[c] !== undefined ? parsed.fields[c] : fill[c]));
    } else {
        r = (k.rst ? [column('rst', q.rstRcvd)] : []).concat([String(q.exch || '').toUpperCase().trim()]);
    }
    return head.concat(s, [String(q.call || '').toUpperCase().padEnd(13, ' ')], r).join(' ').replace(/\s+$/, '');
}

const HEADER_ORDER = [
    ['operator', 'CATEGORY-OPERATOR'], ['assisted', 'CATEGORY-ASSISTED'], ['band', 'CATEGORY-BAND'], ['mode', 'CATEGORY-MODE'],
    ['power', 'CATEGORY-POWER'], ['station', 'CATEGORY-STATION'], ['transmitter', 'CATEGORY-TRANSMITTER'], ['overlay', 'CATEGORY-OVERLAY'],
    ['club', 'CLUB'], ['location', 'LOCATION'], ['grid', 'GRID-LOCATOR'], ['operators', 'OPERATORS'], ['name', 'NAME'], ['email', 'EMAIL']
];
// The values a Cabrillo robot accepts for the category lines; the session
// form offers them.
export const CABRILLO_CHOICES = {
    operator: ['SINGLE-OP', 'MULTI-OP', 'CHECKLOG'],
    assisted: ['NON-ASSISTED', 'ASSISTED'],
    band: ['ALL', '160M', '80M', '40M', '20M', '15M', '10M', '6M', '2M', 'VHF-3-BAND', 'VHF-FM-ONLY'],
    mode: ['CW', 'SSB', 'MIXED', 'FM', 'RTTY', 'DIGI'],
    power: ['HIGH', 'LOW', 'QRP'],
    station: ['FIXED', 'PORTABLE', 'MOBILE', 'ROVER', 'DISTRIBUTED', 'EXPEDITION', 'HQ', 'SCHOOL'],
    transmitter: ['ONE', 'TWO', 'LIMITED', 'UNLIMITED', 'SWL']
};
const oneLine = (s) => String(s === undefined || s === null ? '' : s).replace(/[\r\n]+/g, ' ').trim();

export function toCabrillo(session, qsos, opts) {
    const k = contestById(session.contest);
    const cab = session.cabrillo || {};
    const lines = ['START-OF-LOG: 3.0'];
    lines.push('CONTEST: ' + oneLine(k.cabrillo || cab.contest || session.title || k.id).toUpperCase());
    lines.push('CALLSIGN: ' + oneLine(session.callsign).toUpperCase());
    for (const [key, tag] of HEADER_ORDER) { const v = oneLine(cab[key]); if (v) lines.push(tag + ': ' + v); }
    for (const a of String(cab.address || '').split(/\r?\n/).map(oneLine).filter(Boolean).slice(0, 6)) lines.push('ADDRESS: ' + a);
    for (const a of String(cab.soapbox || '').split(/\r?\n/).map(oneLine).filter(Boolean)) lines.push('SOAPBOX: ' + a);
    lines.push('CREATED-BY: wfweb' + (opts && opts.version ? ' ' + oneLine(opts.version) : ''));
    const sorted = (qsos || []).slice().sort((a, b) => (String(a.date) + String(a.time)).localeCompare(String(b.date) + String(b.time)));
    for (const q of sorted) lines.push(cabrilloQsoLine(session, q));
    lines.push('END-OF-LOG:');
    return lines.join('\r\n') + '\r\n';
}

// ---- ADIF ----------------------------------------------------------------------
const utf8Length = (s) => { let n = 0; for (const ch of s) { const c = ch.codePointAt(0); n += c < 0x80 ? 1 : c < 0x800 ? 2 : c < 0x10000 ? 3 : 4; } return n; };
export function adifField(tag, value) {
    const v = oneLine(value);
    return v ? '<' + tag + ':' + utf8Length(v) + '>' + v + ' ' : '';
}
const ADIF_MODE = (mode) => {
    const m = String(mode || '').toUpperCase();
    if (m === 'USB' || m === 'LSB' || m === 'PH') return ['SSB', m === 'PH' ? '' : m];
    if (m === 'CW-R') return ['CW', ''];
    if (m === 'RTTY-R') return ['RTTY', ''];
    return [m, ''];
};
export function toAdif(session, qsos, opts) {
    const k = contestById(session.contest);
    const contestId = k.adif || (session.cabrillo && session.cabrillo.contest) || '';
    let out = 'ADIF Export from wfweb' + (opts && opts.version ? ' ' + oneLine(opts.version) : '') + '\n<ADIF_VER:5>3.1.4 <PROGRAMID:5>wfweb <EOH>\n';
    for (const q of qsos || []) {
        const [mode, submode] = ADIF_MODE(q.mode);
        const numeric = (v) => v !== undefined && v !== null && /^\d+$/.test(String(v));
        const sent = sentFields(k, q);
        let rec = adifField('CALL', String(q.call || '').toUpperCase()) + adifField('QSO_DATE', q.date) + adifField('TIME_ON', q.time)
            + adifField('FREQ', q.freq ? (Number(q.freq) / 1e6).toFixed(6) : '') + adifField('BAND', q.band)
            + adifField('MODE', mode) + adifField('SUBMODE', submode)
            + adifField('RST_SENT', q.rstSent) + adifField('RST_RCVD', q.rstRcvd)
            + adifField('STATION_CALLSIGN', String(q.stationCall || session.callsign || '').toUpperCase())
            + adifField('OPERATOR', q.operator) + adifField('CONTEST_ID', contestId);
        const stx = sent.serial || (numeric(q.stx) ? String(q.stx) : '');
        if (stx) rec += adifField('STX', stx);
        rec += adifField('STX_STRING', q.sentExch);
        const parsed = parseExchange(k, q.exch);
        const srx = parsed.valid && parsed.fields.serial ? parsed.fields.serial : (numeric(q.srx) ? String(q.srx) : '');
        if (srx) rec += adifField('SRX', srx);
        rec += adifField('SRX_STRING', q.exch);
        if (parsed.valid) {
            rec += adifField('CQZ', parsed.fields.cqzone ? String(+parsed.fields.cqzone) : '') + adifField('ITUZ', parsed.fields.ituzone ? String(+parsed.fields.ituzone) : '')
                + adifField('ARRL_SECT', parsed.fields.section && parsed.fields.section !== 'DX' ? parsed.fields.section : '')
                + adifField('STATE', parsed.fields.state) + adifField('GRIDSQUARE', parsed.fields.grid)
                + adifField('NAME', parsed.fields.name) + adifField('CLASS', parsed.fields.fdclass || parsed.fields.wfdclass)
                + adifField('PRECEDENCE', parsed.fields.precedence) + adifField('CHECK', parsed.fields.check);
        }
        out += rec + '<EOR>\n';
    }
    return out;
}
