// wfweb contest catalogue: which contests there are, what each side sends,
// when a received exchange is complete, and how a contact counts as a dupe.
//
// Pure data and functions, no DOM, no audio: loaded by contest-keyer.mjs /
// contest-panel.mjs in the browser and by tests/contest_catalog_sim.mjs under
// node.  contest-export.mjs turns a session's log into Cabrillo and ADIF from
// the same table.  Scoring and multipliers are not modelled.
//
// An exchange is a list of FIELDS.  The signal report is not one of them: it
// has its own SNT / RCVD boxes in the Entry window, and `rst: false` says the
// contest does not exchange one (Sweepstakes, Field Day, the sprints).
//
// `rcvd` is a list of alternatives, for the contests where the two sides
// send different things (ARRL DX: a state from W/VE, power from DX).  What
// the operator types in the one EXCH box is split on blanks and must match
// one alternative whole.

const GRID_RE = /^[A-R]{2}[0-9]{2}([A-X]{2})?$/;

// ARRL / RAC sections, the 85 on contests.arrl.org/contestmultipliers.php
// (checked 2026-12-06: ONE / ONN / ONS / GH, TER, PE; no ON, GTA, NT, MAR).
// DX is what a station outside the US and Canada is logged as in the
// contests that take a section (it sends a report alone).
export const ARRL_SECTIONS = ('CT EMA ME NH RI VT WMA ENY NLI NNJ NNY SNJ WNY DE EPA MDC WPA AL GA KY NC NFL SC SFL WCF TN VA PR VI ' +
    'AR LA MS NM NTX OK STX WTX EB LAX ORG SB SCV SDG SF SJV SV PAC AZ EWA ID MT NV OR UT WWA WY AK MI OH WV IL IN WI ' +
    'CO IA KS MN MO NE ND SD NB NS PE NL QC ONE ONN ONS GH MB SK AB BC TER').split(' ');
export const US_STATES = ('AL AK AZ AR CA CO CT DE DC FL GA HI ID IL IN IA KS KY LA ME MD MA MI MN MS MO MT NE NV NH NJ NM NY NC ND ' +
    'OH OK OR PA RI SC SD TN TX UT VT VA WA WV WI WY').split(' ');
// Both spellings in use: the postal ones and the ones the ARRL DX rules print.
export const VE_PROVINCES = 'NB NS PE PEI NL NF LB QC ON MB SK AB BC NT NWT NU YT'.split(' ');

const inList = (list) => { const set = new Set(list); return (s) => set.has(s); };
const isSection = inList(ARRL_SECTIONS.concat(['DX']));
const isState = inList(US_STATES.concat(VE_PROVINCES));

// key -> { label, hint, valid(s), canon(s)?, width (Cabrillo column), greedy? }
// `valid` gets the token upper-cased.  `greedy` takes the rest of the line.
export const FIELDS = {
    serial:     { label: 'Nr',        hint: 'serial number',        width: 4, valid: (s) => /^\d{1,5}$/.test(s), canon: (s) => String(parseInt(s, 10)) },
    cqzone:     { label: 'CQ zone',   hint: 'CQ zone 1-40',         width: 2, valid: (s) => /^\d{1,2}$/.test(s) && +s >= 1 && +s <= 40, canon: (s) => String(+s).padStart(2, '0') },
    ituzone:    { label: 'ITU zone',  hint: 'ITU zone 1-90',        width: 2, valid: (s) => /^\d{1,2}$/.test(s) && +s >= 1 && +s <= 90, canon: (s) => String(+s).padStart(2, '0') },
    section:    { label: 'Section',   hint: 'ARRL / RAC section, DX', width: 3, valid: isSection },
    state:      { label: 'State',     hint: 'state / province',     width: 3, valid: isState },
    qth:        { label: 'QTH',       hint: 'state, province or country', width: 4, valid: (s) => /^[A-Z0-9]{1,5}$/.test(s) },
    grid:       { label: 'Grid',      hint: '4 or 6 character grid', width: 6, valid: (s) => GRID_RE.test(s) },
    power:      { label: 'Power',     hint: 'watts, K or KW',       width: 4, valid: (s) => /^(\d{1,4}|KW?)$/.test(s) },
    name:       { label: 'Name',      hint: 'name',                 width: 10, valid: (s) => /^[A-Z]{1,12}$/.test(s) },
    check:      { label: 'Check',     hint: 'check: 2 digit year',  width: 2, valid: (s) => /^\d{2}$/.test(s) },
    precedence: { label: 'Prec',      hint: 'precedence Q A B U M S', width: 1, valid: (s) => /^[QABUMS]$/.test(s) },
    fdclass:    { label: 'Class',     hint: 'class, e.g. 2A',       width: 3, valid: (s) => /^\d{1,2}[A-F]$/.test(s) },
    wfdclass:   { label: 'Class',     hint: 'class, e.g. 1H',       width: 3, valid: (s) => /^\d{1,2}[HIOM]$/.test(s) },
    age:        { label: 'Age',       hint: 'age, 2 digits',      width: 2, valid: (s) => /^\d{2}$/.test(s) },
    // CQ WW RTTY: W / VE send their state or province after the zone, DX
    // sends the zone alone and writes DX in that column of the log.  A value
    // of DX is logged, never put on the air (`silent`).
    stdx:       { label: 'State',     hint: 'state / province, DX outside W/VE', width: 3, silent: 'DX', valid: (s) => s === 'DX' || isState(s) },
    // ARRL RTTY Roundup: W / VE send their state or province, DX a serial
    // number: '#' in this field is the serial, as in a message.
    stser:      { label: 'State or #', hint: 'state / province, # (serial) outside W/VE', width: 4, valid: (s) => s === '#' || isState(s) },
    word:       { label: 'Exch',      hint: 'one word',             width: 6, valid: (s) => /^[A-Z0-9\/]{1,10}$/.test(s) },
    text:       { label: 'Exch',      hint: 'anything',             width: 10, greedy: true, valid: (s) => s.length > 0 }
};

const HF = ['160M', '80M', '40M', '20M', '15M', '10M'];
const VHF = ['6M', '2M', '1.25M', '70CM', '33CM', '23CM'];
const BOTH = ['CW', 'PH'];
const RY = ['RY'];

// id            the stable key stored in a session
// cabrillo      the CONTEST: line; '' = the operator types it in the session
// modes         'CW' / 'PH' (the Entry window follows the rig's mode anyway)
// dupe          'band' | 'band-mode' | 'once'
// sent / rcvd   field keys, the report left out; rcvd is a list of alternatives
// rcvdFill     {field: value} written in a cabRcvd column the station did
//               not send (CQ WW RTTY: DX in the state column)
// cabSent / cabRcvd   the QSO: line's columns when they are not rst + fields
//               ('rst', 'call' and field keys); no contest needs it today
//               (ARRL's Sweepstakes line does not repeat the call)
// The Cabrillo names were read on the sponsors' pages or in the wwrof.org
// list on 2026-12-06, except ARRL-FD, DARC-WAEDC-*, OCEANIA-DX-*, SAC-*,
// STEW-PERRY, CW-OPS and K1USN-SST, which are from memory: check them
// against the sponsor's instructions before a log is sent in.
function c(id, name, cabrillo, o) {
    return Object.assign({ id, name, cabrillo, adif: cabrillo, modes: BOTH, bands: HF, dupe: 'band', rst: true, sent: [], rcvd: [[]] }, o);
}
export const CONTESTS = [
    // ---- generic templates: the operator names the contest ----
    c('generic',  'Generic (any exchange)',     '', { dupe: 'band-mode', sent: ['text'], rcvd: [['text']], template: true }),
    c('serial',   'Generic: serial number',     '', { dupe: 'band-mode', sent: ['serial'], rcvd: [['serial']], template: true }),
    c('cqzone',   'Generic: CQ zone',           '', { dupe: 'band-mode', sent: ['cqzone'], rcvd: [['cqzone']], template: true }),
    c('ituzone',  'Generic: ITU zone',          '', { dupe: 'band-mode', sent: ['ituzone'], rcvd: [['ituzone']], template: true }),
    c('state',    'Generic: state / province',  '', { dupe: 'band-mode', sent: ['state'], rcvd: [['state']], template: true }),
    c('section',  'Generic: ARRL / RAC section', '', { dupe: 'band-mode', sent: ['section'], rcvd: [['section']], template: true }),
    c('grid',     'Generic: grid square',       '', { dupe: 'band-mode', bands: HF.concat(VHF), sent: ['grid'], rcvd: [['grid']], template: true }),
    c('qsoparty', 'State QSO party',            '', { dupe: 'band-mode', sent: ['qth'], rcvd: [['qth'], ['serial', 'qth']], template: true }),

    // ---- ARRL ----
    c('ARRL-160',    'ARRL 160-Meter',            'ARRL-160',    { modes: ['CW'], bands: ['160M'], sent: ['section'], rcvd: [['section']] }),
    c('ARRL-10',     'ARRL 10-Meter',             'ARRL-10',     { bands: ['10M'], dupe: 'band-mode', sent: ['state'], rcvd: [['state'], ['serial']] }),
    c('ARRL-DX-CW',  'ARRL International DX CW',  'ARRL-DX-CW',  { modes: ['CW'], sent: ['state'], rcvd: [['power'], ['state']] }),
    c('ARRL-DX-SSB', 'ARRL International DX Phone', 'ARRL-DX-SSB', { modes: ['PH'], sent: ['state'], rcvd: [['power'], ['state']] }),
    c('ARRL-SS-CW',  'ARRL Sweepstakes CW',       'ARRL-SS-CW',  { modes: ['CW'], bands: HF.slice(0, 6), dupe: 'once', rst: false,
        sent: ['serial', 'precedence', 'check', 'section'], rcvd: [['serial', 'precedence', 'check', 'section']] }),
    c('ARRL-SS-SSB', 'ARRL Sweepstakes Phone',    'ARRL-SS-SSB', { modes: ['PH'], dupe: 'once', rst: false,
        sent: ['serial', 'precedence', 'check', 'section'], rcvd: [['serial', 'precedence', 'check', 'section']] }),
    c('ARRL-FD',     'ARRL Field Day',            'ARRL-FD',     { bands: HF.concat(VHF), dupe: 'band-mode', rst: false, sent: ['fdclass', 'section'], rcvd: [['fdclass', 'section']] }),
    c('WFD',         'Winter Field Day',          'WFD',         { bands: HF.concat(VHF), dupe: 'band-mode', rst: false, sent: ['wfdclass', 'section'], rcvd: [['wfdclass', 'section']] }),
    c('ARRL-VHF-JAN', 'ARRL January VHF',         'ARRL-VHF-JAN', { bands: VHF, rst: false, sent: ['grid'], rcvd: [['grid']] }),
    c('ARRL-VHF-JUN', 'ARRL June VHF',            'ARRL-VHF-JUN', { bands: VHF, rst: false, sent: ['grid'], rcvd: [['grid']] }),
    c('ARRL-VHF-SEP', 'ARRL September VHF',       'ARRL-VHF-SEP', { bands: VHF, rst: false, sent: ['grid'], rcvd: [['grid']] }),
    c('IARU-HF',     'IARU HF Championship',      'IARU-HF',     { dupe: 'band-mode', sent: ['ituzone'], rcvd: [['ituzone'], ['word']] }),

    // ---- CQ ----
    c('CQ-WW-CW',    'CQ WW DX CW',               'CQ-WW-CW',    { modes: ['CW'], sent: ['cqzone'], rcvd: [['cqzone']] }),
    c('CQ-WW-SSB',   'CQ WW DX SSB',              'CQ-WW-SSB',   { modes: ['PH'], sent: ['cqzone'], rcvd: [['cqzone']] }),
    c('CQ-WPX-CW',   'CQ WPX CW',                 'CQ-WPX-CW',   { modes: ['CW'], sent: ['serial'], rcvd: [['serial']] }),
    c('CQ-WPX-SSB',  'CQ WPX SSB',                'CQ-WPX-SSB',  { modes: ['PH'], sent: ['serial'], rcvd: [['serial']] }),
    c('CQ-160-CW',   'CQ 160-Meter CW',           'CQ-160-CW',   { modes: ['CW'], bands: ['160M'], sent: ['state'], rcvd: [['state'], ['cqzone']] }),
    c('CQ-160-SSB',  'CQ 160-Meter SSB',          'CQ-160-SSB',  { modes: ['PH'], bands: ['160M'], sent: ['state'], rcvd: [['state'], ['cqzone']] }),
    c('CQ-VHF',      'CQ WW VHF',                 'CQ-VHF-SSBCW',    { bands: ['6M', '2M'], rst: false, sent: ['grid'], rcvd: [['grid']] }),

    // ---- RTTY ----
    c('CQ-WW-RTTY',  'CQ WW RTTY DX',             'CQ-WW-RTTY',  { modes: RY, sent: ['cqzone', 'stdx'], rcvd: [['cqzone', 'stdx'], ['cqzone']],
        cabRcvd: ['rst', 'cqzone', 'stdx'], rcvdFill: { stdx: 'DX' } }),
    c('CQ-WPX-RTTY', 'CQ WPX RTTY',               'CQ-WPX-RTTY', { modes: RY, sent: ['serial'], rcvd: [['serial']] }),
    c('ARRL-RTTY',   'ARRL RTTY Roundup',         'ARRL-RTTY',   { modes: RY, bands: ['80M', '40M', '20M', '15M', '10M'], dupe: 'once',
        sent: ['stser'], rcvd: [['state'], ['serial']], cabRcvd: ['rst', 'state', 'serial'] }),

    // ---- NCJ and the weekly sprints ----
    c('NAQP-CW',     'North American QSO Party CW', 'NAQP-CW',   { modes: ['CW'], rst: false, sent: ['name', 'qth'], rcvd: [['name', 'qth'], ['name']] }),
    c('NAQP-SSB',    'North American QSO Party SSB', 'NAQP-SSB', { modes: ['PH'], rst: false, sent: ['name', 'qth'], rcvd: [['name', 'qth'], ['name']] }),
    c('NA-SPRINT-CW', 'North American Sprint CW', 'NA-SPRINT-CW', { modes: ['CW'], bands: ['80M', '40M', '20M'], rst: false, sent: ['serial', 'name', 'qth'], rcvd: [['serial', 'name', 'qth']] }),
    c('CWOPS-CWT',   'CWops CWT',                 'CW-OPS',      { modes: ['CW'], rst: false, sent: ['name', 'word'], rcvd: [['name', 'word']] }),
    c('K1USN-SST',   'K1USN SST',                 'K1USN-SST',   { modes: ['CW'], rst: false, sent: ['name', 'qth'], rcvd: [['name', 'qth']] }),
    c('STEW-PERRY',  'Stew Perry Topband Challenge', 'STEW-PERRY', { modes: ['CW'], bands: ['160M'], rst: false, sent: ['grid'], rcvd: [['grid']] }),

    // ---- Europe, Asia, Oceania ----
    c('DARC-WAEDC-CW',  'WAE DX CW',              'DARC-WAEDC-CW',  { modes: ['CW'], bands: ['80M', '40M', '20M', '15M', '10M'], sent: ['serial'], rcvd: [['serial']] }),
    c('DARC-WAEDC-SSB', 'WAE DX SSB',             'DARC-WAEDC-SSB', { modes: ['PH'], bands: ['80M', '40M', '20M', '15M', '10M'], sent: ['serial'], rcvd: [['serial']] }),
    c('RDXC',        'Russian DX',                'RDXC',        { dupe: 'band-mode', sent: ['serial'], rcvd: [['serial'], ['word']] }),
    c('SAC-CW',      'Scandinavian Activity CW',  'SAC-CW',      { modes: ['CW'], bands: ['80M', '40M', '20M', '15M', '10M'], sent: ['serial'], rcvd: [['serial']] }),
    c('SAC-SSB',     'Scandinavian Activity SSB', 'SAC-SSB',     { modes: ['PH'], bands: ['80M', '40M', '20M', '15M', '10M'], sent: ['serial'], rcvd: [['serial']] }),
    c('ARI-DX',      'ARI International DX',      'ARI-DX',      { dupe: 'band-mode', sent: ['serial'], rcvd: [['serial'], ['word']] }),
    c('AADX-CW',     'All Asian DX CW',           'AADX-CW',     { modes: ['CW'], sent: ['age'], rcvd: [['age']] }),
    c('AADX-SSB',    'All Asian DX Phone',        'AADX-SSB',    { modes: ['PH'], sent: ['age'], rcvd: [['age']] }),
    c('JIDX-CW',     'Japan International DX CW', 'JIDX-CW',     { modes: ['CW'], sent: ['cqzone'], rcvd: [['cqzone'], ['serial']] }),
    c('JIDX-SSB',    'Japan International DX Phone', 'JIDX-PH', { modes: ['PH'], sent: ['cqzone'], rcvd: [['cqzone'], ['serial']] }),
    c('OCEANIA-DX-CW',  'Oceania DX CW',          'OCEANIA-DX-CW',  { modes: ['CW'], sent: ['serial'], rcvd: [['serial']] }),
    c('OCEANIA-DX-SSB', 'Oceania DX Phone',       'OCEANIA-DX-SSB', { modes: ['PH'], sent: ['serial'], rcvd: [['serial']] })
];

export function contestById(id) { return CONTESTS.find(x => x.id === id) || CONTESTS[0]; }
export function knownContest(id) { return CONTESTS.some(x => x.id === id); }

function matchAlternative(alt, tokens) {
    const fields = {};
    let t = 0;
    for (let i = 0; i < alt.length; i++) {
        const def = FIELDS[alt[i]];
        if (!def) return null;
        if (def.greedy && i === alt.length - 1) {
            const rest = tokens.slice(t).join(' ');
            if (!def.valid(rest)) return null;
            fields[alt[i]] = rest; t = tokens.length;
            continue;
        }
        const tok = tokens[t++];
        if (tok === undefined || !def.valid(tok)) return null;
        fields[alt[i]] = def.canon ? def.canon(tok) : tok;
    }
    return t === tokens.length ? fields : null;
}

// What was typed in the EXCH box -> { valid, fields, order, canonical }.
// An alternative with no fields (a report and nothing else) matches the
// empty box.
export function parseExchange(contest, text) {
    const k = typeof contest === 'string' ? contestById(contest) : contest;
    const tokens = String(text || '').toUpperCase().trim().split(/\s+/).filter(Boolean);
    for (const alt of k.rcvd) {
        const fields = matchAlternative(alt, tokens);
        if (fields) return { valid: true, fields, order: alt.slice(), canonical: alt.map(f => fields[f]).join(' ') };
    }
    return { valid: false, fields: {}, order: [], canonical: tokens.join(' ') };
}

// "section or DX", "state / province or serial number": the EXCH box's hint.
export function exchangeHint(contest) {
    const k = typeof contest === 'string' ? contestById(contest) : contest;
    return k.rcvd.map(alt => alt.length ? alt.map(f => FIELDS[f].hint).join(' + ') : 'report only').join('  |  ');
}

// The session's sent values, checked.  -> { valid, errors: {field: why}, fields }
export function checkSent(contest, sent) {
    const k = typeof contest === 'string' ? contestById(contest) : contest;
    const errors = {}, fields = {};
    for (const f of k.sent) {
        if (f === 'serial') continue;                      // the keyer counts it
        const def = FIELDS[f];
        const v = String((sent && sent[f]) || '').toUpperCase().trim();
        if (!v || (def.greedy ? !def.valid(v) : !def.valid(v))) errors[f] = def.hint;
        else fields[f] = def.canon ? def.canon(v) : v;
    }
    return { valid: Object.keys(errors).length === 0, errors, fields };
}

// Does this session send a serial number?  The serial field, or '#' typed
// in a field that takes one (stser: the Roundup's DX side).
export function sendsSerial(contest, sent) {
    const k = typeof contest === 'string' ? contestById(contest) : contest;
    return k.sent.some(f => f === 'serial' || String((sent && sent[f]) || '').trim() === '#');
}
// A field's value as it goes on the air: '#' for the serial, nothing for a
// value the field keeps for the log only (stdx's DX).
function airValue(f, sent) {
    if (f === 'serial') return '#';
    const v = String((sent && sent[f]) || '').toUpperCase().trim();
    return FIELDS[f] && FIELDS[f].silent === v ? '' : v;
}

// The sent exchange as the {EXCH} macro wants it: '#' where the serial goes.
// The same, field by field, for the voice (contest-keyer.mjs says a section
// in phonetics and a name as a word): [{field, value}], the serial as '#'.
export function sentExchangeParts(contest, sent) {
    const k = typeof contest === 'string' ? contestById(contest) : contest;
    return k.sent.map(f => ({ field: f, value: airValue(f, sent) })).filter(p => p.value);
}
export function sentExchangeText(contest, sent) {
    const k = typeof contest === 'string' ? contestById(contest) : contest;
    return k.sent.map(f => airValue(f, sent)).filter(Boolean).join(' ');
}
// ... and as it is written into a logged QSO, the serial filled in.
export function sentExchangeLogged(contest, sent, serial) {
    const k = typeof contest === 'string' ? contestById(contest) : contest;
    return k.sent.map(f => {
        const v = f === 'serial' ? '#' : String((sent && sent[f]) || '').toUpperCase().trim();
        return v === '#' ? String(serial || '') : v;
    }).filter(Boolean).join(' ');
}

// ---- dupes -------------------------------------------------------------------
export function modeFamily(mode) {
    const m = String(mode || '').toUpperCase();
    if (m.indexOf('CW') === 0) return 'CW';
    if (/^(RTTY|JTTY|PSK|FT8|FT4|JS8|DIGI|DATA|PKT)/.test(m)) return 'DG';
    return 'PH';
}
export function dupeKey(contest, call, band, mode) {
    const k = typeof contest === 'string' ? contestById(contest) : contest;
    const cs = String(call || '').toUpperCase().trim();
    if (k.dupe === 'once') return cs;
    const b = String(band || '').toUpperCase();
    return k.dupe === 'band' ? cs + '|' + b : cs + '|' + b + '|' + modeFamily(mode);
}
export function dupeIndex(contest, qsos) {
    const set = new Set();
    for (const q of qsos || []) if (q && q.call) set.add(dupeKey(contest, q.call, q.band, q.mode));
    return set;
}
