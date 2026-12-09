// Contest catalogue and export (resources/web-shared/contest-catalog.mjs,
// contest-export.mjs) under node: every contest's table is well formed, the
// received exchange of the two-sided contests parses from either side, the
// dupe rules, and Cabrillo / ADIF for a small ARRL 160, Sweepstakes and CQ WW
// log.  Exit code 1 on a failed check.
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const C = await import(path.join(here, '../resources/web-shared/contest-catalog.mjs'));
const X = await import(path.join(here, '../resources/web-shared/contest-export.mjs'));

let failures = 0;
function check(ok, msg) { console.log((ok ? 'PASS ' : 'FAIL ') + msg); if (!ok) failures++; }
const eq = (a, b) => JSON.stringify(a) === JSON.stringify(b);

// ---- the table -----------------------------------------------------------------
{
    const ids = C.CONTESTS.map(k => k.id);
    check(new Set(ids).size === ids.length, 'contest ids are unique');
    check(ids.length >= 38, ids.length + ' contests listed');
    let bad = [];
    for (const k of C.CONTESTS) {
        const fields = k.sent.concat(...k.rcvd, (k.cabSent || []).filter(f => f !== 'call' && f !== 'rst'), (k.cabRcvd || []).filter(f => f !== 'call' && f !== 'rst'));
        if (fields.some(f => !C.FIELDS[f])) bad.push(k.id + ': unknown field');
        if (!k.template && !/^[A-Z0-9-]+$/.test(k.cabrillo)) bad.push(k.id + ': no Cabrillo name');
        if (k.template && k.cabrillo) bad.push(k.id + ': a template names no contest');
        if (['band', 'band-mode', 'once'].indexOf(k.dupe) < 0) bad.push(k.id + ': dupe rule');
        if (!k.rcvd.length) bad.push(k.id + ': no received exchange');
        // A free-text field anywhere but last would swallow what follows.
        for (const alt of k.rcvd.concat([k.sent])) if (alt.slice(0, -1).some(f => C.FIELDS[f].greedy)) bad.push(k.id + ': greedy field not last');
    }
    check(bad.length === 0, 'every contest is well formed' + (bad.length ? ': ' + bad.join('; ') : ''));
    check(C.contestById('nope').id === 'generic' && C.knownContest('ARRL-160') && !C.knownContest('nope'), 'an unknown id falls back to generic');
    check(C.ARRL_SECTIONS.length === 85 && new Set(C.ARRL_SECTIONS).size === 85, C.ARRL_SECTIONS.length + ' ARRL / RAC sections, none twice');
}

// ---- received exchanges ----------------------------------------------------------
{
    const p = (id, t) => C.parseExchange(id, t);
    check(p('ARRL-160', 'ema').valid && p('ARRL-160', 'ema').canonical === 'EMA', 'ARRL 160: a section');
    check(p('ARRL-160', 'DX').valid, 'ARRL 160: DX for a station outside W/VE');
    check(!p('ARRL-160', 'XX').valid && !p('ARRL-160', '').valid && !p('ARRL-160', 'EMA CT').valid, 'ARRL 160: not a section, empty, two words');
    check(p('ARRL-160', 'GH').valid && p('ARRL-160', 'TER').valid && !p('ARRL-160', 'ON').valid && !p('ARRL-160', 'NT').valid, 'ARRL 160: the current Canadian sections');
    const ss = p('ARRL-SS-CW', '123 a 72 ct');
    check(ss.valid && eq(ss.fields, { serial: '123', precedence: 'A', check: '72', section: 'CT' }) && ss.canonical === '123 A 72 CT', 'Sweepstakes: nr prec ck sec');
    check(!p('ARRL-SS-CW', '123 A CT').valid && !p('ARRL-SS-CW', '123 X 72 CT').valid, 'Sweepstakes: a missing check, a bad precedence');
    check(p('ARRL-DX-CW', 'KW').valid && p('ARRL-DX-CW', '100').fields.power === '100' && p('ARRL-DX-CW', 'MA').fields.state === 'MA', 'ARRL DX: power from DX, a state from W/VE');
    check(p('ARRL-10', 'MA').order[0] === 'state' && p('ARRL-10', '0042').fields.serial === '42', 'ARRL 10: a state or a serial, leading zeros gone');
    check(p('CQ-WW-CW', '5').canonical === '05' && !p('CQ-WW-CW', '41').valid && !p('CQ-WW-CW', 'A5').valid, 'CQ WW: zone 1-40, written 05');
    check(p('CQ-160-CW', 'ON').valid && p('CQ-160-CW', '14').fields.cqzone === '14', 'CQ 160: a province or a zone');
    check(p('IARU-HF', '28').fields.ituzone === '28' && p('IARU-HF', 'ARRL').fields.word === 'ARRL', 'IARU: a zone or a society');
    check(p('NAQP-CW', 'ALAIN MA').valid && p('NAQP-CW', 'JOSE').valid && !p('NAQP-CW', '').valid, 'NAQP: name and QTH, name alone from DX');
    check(p('NA-SPRINT-CW', '17 al ma').canonical === '17 AL MA', 'Sprint: nr name QTH');
    check(p('ARRL-FD', '2a ema').canonical === '2A EMA' && !p('ARRL-FD', 'EMA').valid, 'Field Day: class and section');
    check(p('WFD', '1H ENY').valid && !p('WFD', '1A ENY').valid, 'Winter Field Day: its own classes');
    check(p('ARRL-VHF-JUN', 'fn42').valid && p('ARRL-VHF-JUN', 'FN42ab').valid && !p('ARRL-VHF-JUN', 'FN4').valid, 'VHF: a grid');
    check(p('generic', 'anything at all').valid && p('generic', 'anything at all').fields.text === 'ANYTHING AT ALL' && !p('generic', '').valid, 'generic: free text, not empty');
    check(p('qsoparty', 'MIDD').valid && p('qsoparty', '12 MA').valid, 'QSO party: a county, or number and state');
    check(/section/i.test(C.exchangeHint('ARRL-160')) && C.exchangeHint('ARRL-DX-CW').indexOf('|') > 0, 'the hint names the fields, both sides');
}

// ---- sent exchanges ---------------------------------------------------------------
{
    check(C.checkSent('ARRL-160', { section: 'ema' }).valid && C.checkSent('ARRL-160', { section: 'ema' }).fields.section === 'EMA', 'sent: a section is accepted, upper case');
    check(!C.checkSent('ARRL-160', {}).valid && !C.checkSent('ARRL-160', { section: 'ZZ' }).valid, 'sent: missing or wrong is refused');
    check(C.checkSent('CQ-WPX-CW', {}).valid, 'sent: a serial needs nothing typed');
    check(C.sentExchangeText('ARRL-SS-CW', { precedence: 'A', check: '72', section: 'EMA' }) === '# A 72 EMA', 'sent text: # where the serial goes');
    check(C.sentExchangeLogged('ARRL-SS-CW', { precedence: 'A', check: '72', section: 'EMA' }, 7) === '7 A 72 EMA', 'logged: the serial filled in');
    check(C.sentExchangeText('CQ-WW-CW', { cqzone: '05' }) === '05' && C.sentExchangeText('ARRL-160', { section: 'ema' }) === 'EMA', 'sent text: zone, section');
}

// ---- dupes --------------------------------------------------------------------------
{
    const log = [{ call: 'W1AW', band: '160M', mode: 'CW' }, { call: 'K1ABC', band: '20M', mode: 'USB' }];
    const idx160 = C.dupeIndex('ARRL-160', log);
    check(idx160.has(C.dupeKey('ARRL-160', 'w1aw', '160M', 'CW-R')) && !idx160.has(C.dupeKey('ARRL-160', 'W1AW', '80M', 'CW')), 'per band: same band is a dupe, another is not');
    const idx10 = C.dupeIndex('ARRL-10', [{ call: 'W1AW', band: '10M', mode: 'CW' }]);
    check(!idx10.has(C.dupeKey('ARRL-10', 'W1AW', '10M', 'USB')) && idx10.has(C.dupeKey('ARRL-10', 'W1AW', '10M', 'CW')), 'per band and mode: phone after CW is new');
    const idxSS = C.dupeIndex('ARRL-SS-CW', log);
    check(idxSS.has(C.dupeKey('ARRL-SS-CW', 'W1AW', '20M', 'CW')), 'once: any band is a dupe');
    check(C.modeFamily('LSB') === 'PH' && C.modeFamily('FM') === 'PH' && C.modeFamily('RTTY') === 'DG' && C.modeFamily('CW-R') === 'CW', 'mode families');
}

// ---- Cabrillo ------------------------------------------------------------------------
{
    const session = { id: 's1', contest: 'ARRL-160', title: 'ARRL 160 2026', callsign: 'w1aw', sent: { section: 'CT' },
        cabrillo: { operator: 'SINGLE-OP', band: '160M', mode: 'CW', power: 'LOW', assisted: 'NON-ASSISTED', location: 'CT',
                    name: 'Hiram P. Maxim', address: '225 Main St\nNewington, CT 06111', email: 'hq@example.org', club: 'Example Club', soapbox: 'Fun.\nSecond line.' } };
    const qsos = [
        { date: '20261206', time: '000512', call: 'k1abc', freq: 1825300, band: '160M', mode: 'CW', rstSent: '599', rstRcvd: '599', sentExch: 'CT', exch: 'EMA' },
        { date: '20261205', time: '223001', call: 'DL1XYZ', freq: 1830000, band: '160M', mode: 'CW-R', rstSent: '599', rstRcvd: '579', sentExch: 'CT', exch: 'DX' }
    ];
    const text = X.toCabrillo(session, qsos, { version: '0.9.6' });
    const lines = text.split('\r\n');
    check(lines[0] === 'START-OF-LOG: 3.0' && lines[1] === 'CONTEST: ARRL-160' && lines[2] === 'CALLSIGN: W1AW', 'Cabrillo: header opens with version, contest, call');
    check(lines.indexOf('CATEGORY-OPERATOR: SINGLE-OP') > 0 && lines.indexOf('CATEGORY-POWER: LOW') > 0 && lines.indexOf('LOCATION: CT') > 0, 'Cabrillo: category lines');
    check(lines.indexOf('ADDRESS: 225 Main St') > 0 && lines.indexOf('ADDRESS: Newington, CT 06111') > 0 && lines.indexOf('SOAPBOX: Second line.') > 0, 'Cabrillo: one ADDRESS / SOAPBOX line per line typed');
    check(lines.indexOf('CREATED-BY: wfweb 0.9.6') > 0 && lines[lines.length - 2] === 'END-OF-LOG:' && lines[lines.length - 1] === '', 'Cabrillo: created-by, end of log, final CRLF');
    const q = lines.filter(l => l.indexOf('QSO:') === 0);
    check(q.length === 2 && q[0] === 'QSO:  1830 CW 2026-12-05 2230 W1AW          599 CT  DL1XYZ        579 DX', 'Cabrillo: QSOs in time order, DX as a section: ' + JSON.stringify(q[0]));
    check(q[1] === 'QSO:  1825 CW 2026-12-06 0005 W1AW          599 CT  K1ABC         599 EMA', 'Cabrillo: kHz, date, time, calls upper case: ' + JSON.stringify(q[1]));
    check(lines.every(l => !/\s$/.test(l)), 'Cabrillo: no trailing blanks');

    const ss = { contest: 'ARRL-SS-CW', callsign: 'N5KO', sent: { precedence: 'B', check: '74', section: 'STX' }, cabrillo: {} };
    const sq = { date: '19971101', time: '210100', call: 'K9ZO', freq: 21042000, band: '15M', mode: 'CW', sentExch: '3 B 74 STX', stx: 3, exch: '2 A 69 IL' };
    check(X.cabrilloQsoLine(ss, sq) === 'QSO: 21042 CW 1997-11-01 2101 N5KO          3    B 74 STX K9ZO          2    A 69 IL',
        'Cabrillo: Sweepstakes is nr prec ck sec, no report, the call not repeated: ' + JSON.stringify(X.cabrilloQsoLine(ss, sq)));

    const ww = { contest: 'CQ-WW-SSB', callsign: 'K1FM', sent: { cqzone: '05' }, cabrillo: {} };
    check(X.cabrilloQsoLine(ww, { date: '20261024', time: '120000', call: 'IK1ABC', freq: 14250000, mode: 'USB', rstSent: '59', rstRcvd: '59', sentExch: '05', exch: '15' })
        === 'QSO: 14250 PH 2026-10-24 1200 K1FM          59  05 IK1ABC        59  15', 'Cabrillo: phone is PH, zones');
    const vhf = { contest: 'ARRL-VHF-JUN', callsign: 'K1FM', sent: { grid: 'FN42' }, cabrillo: {} };
    check(X.cabrilloQsoLine(vhf, { date: '20260613', time: '180000', call: 'W1XX', freq: 144200000, mode: 'USB', sentExch: 'FN42', exch: 'FN41' })
        === 'QSO:   144 PH 2026-06-13 1800 K1FM          FN42   W1XX          FN41', 'Cabrillo: a VHF band by name, no report');
    // RTTY: RY, CQ WW RTTY's state column says DX for a station outside W/VE.
    const wwr = { contest: 'CQ-WW-RTTY', callsign: 'K1FM', sent: { cqzone: '05', stdx: 'CT' }, cabrillo: {} };
    const wl = (exch) => X.cabrilloQsoLine(wwr, { date: '20260926', time: '000100', call: 'DL1ABC', freq: 14085000, mode: 'RTTY', rstSent: '599', rstRcvd: '599', sentExch: '05 CT', exch });
    check(wl('14') === 'QSO: 14085 RY 2026-09-26 0001 K1FM          599 05 CT  DL1ABC        599 14 DX', 'Cabrillo: CQ WW RTTY, a DX station: ' + JSON.stringify(wl('14')));
    check(wl('05 ma') === 'QSO: 14085 RY 2026-09-26 0001 K1FM          599 05 CT  DL1ABC        599 05 MA', 'Cabrillo: CQ WW RTTY, W/VE: ' + JSON.stringify(wl('05 ma')));
    check(C.sentExchangeText('CQ-WW-RTTY', { cqzone: '14', stdx: 'DX' }) === '14' && C.sentExchangeLogged('CQ-WW-RTTY', { cqzone: '14', stdx: 'DX' }) === '14 DX', 'CQ WW RTTY from DX: the zone is sent, DX is only logged');
    const ru = { contest: 'ARRL-RTTY', callsign: 'DL1ABC', sent: { stser: '#' }, cabrillo: {} };
    const rl = X.cabrilloQsoLine(ru, { date: '20260103', time: '180000', call: 'K1FM', freq: 7080000, mode: 'RTTY', rstSent: '599', rstRcvd: '599', sentExch: '12', stx: 12, exch: 'CT' });
    check(rl === 'QSO:  7080 RY 2026-01-03 1800 DL1ABC        599 12   K1FM          599 CT', 'Cabrillo: Roundup from DX, a serial sent, a state received: ' + JSON.stringify(rl));
    check(C.sendsSerial('ARRL-RTTY', { stser: '#' }) && !C.sendsSerial('ARRL-RTTY', { stser: 'CT' }) && C.sendsSerial('CQ-WPX-RTTY', {}) && C.checkSent('ARRL-RTTY', { stser: 'CT' }).valid && !C.checkSent('ARRL-RTTY', { stser: '12' }).valid,
          'Roundup: a state, or # for the serial');
    check(X.cabrilloFreq(432100000) === '432' && X.cabrilloFreq(50125000) === '50' && X.cabrilloFreq(1296100000) === '1.2G' && X.cabrilloFreq(7030400) === '7030', 'Cabrillo: band names above 30 MHz');
    check(X.cabrilloMode('FM') === 'FM' && X.cabrilloMode('RTTY') === 'RY' && X.cabrilloMode('LSB') === 'PH' && X.cabrilloMode('FT8') === 'DG', 'Cabrillo: modes');
    // A received exchange that does not parse is still written.
    check(/599 \?\?\? WHAT$/.test(X.cabrilloQsoLine(session, Object.assign({}, qsos[0], { exch: '??? what' }))), 'Cabrillo: an exchange that does not parse is kept as typed');
    // The generic templates take the contest name from the session.
    const gen = X.toCabrillo({ contest: 'qsoparty', callsign: 'K1FM', cabrillo: { contest: 'ma-qso-party' } }, []);
    check(gen.indexOf('CONTEST: MA-QSO-PARTY\r\n') > 0, 'Cabrillo: a template uses the name typed in the session');
    // The call a QSO was logged under wins over the session's (a call changed mid-contest).
    check(/ K1FM\/1 /.test(X.cabrilloQsoLine(session, Object.assign({}, qsos[0], { stationCall: 'K1FM/1' }))), 'Cabrillo: the call stamped on the QSO');

    // ---- ADIF ----
    const adif = X.toAdif(session, qsos, { version: '0.9.6' });
    check(adif.indexOf('<ADIF_VER:5>3.1.4') > 0 && (adif.match(/<EOR>/g) || []).length === 2, 'ADIF: header and two records');
    check(adif.indexOf('<CONTEST_ID:8>ARRL-160 ') > 0 && adif.indexOf('<STATION_CALLSIGN:4>W1AW ') > 0, 'ADIF: contest id and station call');
    check(adif.indexOf('<SRX_STRING:3>EMA ') > 0 && adif.indexOf('<STX_STRING:2>CT ') > 0 && adif.indexOf('<ARRL_SECT:3>EMA ') > 0 && adif.indexOf('<ARRL_SECT:2>DX') < 0, 'ADIF: exchanges, the section as its own field, DX is not one');
    check(adif.indexOf('<FREQ:8>1.825300 ') > 0 && adif.indexOf('<MODE:2>CW ') > 0 && adif.indexOf('CW-R') < 0, 'ADIF: MHz, CW-R is CW');
    const ssAdif = X.toAdif(ss, [sq]);
    check(ssAdif.indexOf('<STX:1>3 ') > 0 && ssAdif.indexOf('<SRX:1>2 ') > 0 && ssAdif.indexOf('<PRECEDENCE:1>A ') > 0 && ssAdif.indexOf('<CHECK:2>69 ') > 0, 'ADIF: Sweepstakes serials, precedence, check');
    const usb = X.toAdif(ww, [{ date: '20261024', time: '120000', call: 'IK1ABC', freq: 14250000, band: '20M', mode: 'USB', rstSent: '59', rstRcvd: '59', sentExch: '05', exch: '15' }]);
    check(usb.indexOf('<MODE:3>SSB ') > 0 && usb.indexOf('<SUBMODE:3>USB ') > 0 && usb.indexOf('<CQZ:2>15 ') > 0, 'ADIF: USB is SSB with a submode, the zone');
    check(X.adifField('NAME', 'José') === '<NAME:5>José ', 'ADIF: lengths are UTF-8 bytes');
}

console.log(failures ? failures + ' FAILED' : 'all passed');
process.exit(failures ? 1 : 0);
