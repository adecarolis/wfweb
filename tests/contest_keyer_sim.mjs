// Drives resources/web-shared/contest-keyer.mjs under node with a virtual
// clock, a fake synthesizer and a recording TX, and checks the N1MM
// behaviour it mirrors: the .mc message file, macros and phonetics, the ESM
// tables for Run and S&P (Big Gun, dupes, corrected call), stacking under
// one PTT, Esc, '=' ';' "'", repeat CQ, wipe/undo, serial numbers and the
// Ctrl+K box.  Exit code 1 on the first failed check.
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const M = await import(path.join(here, '../resources/web-shared/contest-keyer.mjs'));
const { ContestKeyer, parseMc, formatMc, numberWords, isCallsign, cutNumber, plainSpoken, WORD_GAP_MS } = M;
// The voice form carries spelled elements as clip groups (⁅K 1 F M⁆); the
// checks below read them as the words the TTS fallback would say.
const plain = (t, lang) => plainSpoken(t, lang || 'en');
const phoneticize = (t, o) => plain(M.phoneticize(t, o), o && o.lang);
const spellCallsign = (c, l, a) => plain(M.spellCallsign(c, l, a), l);
const expandMessage = (t, c, d) => { const r = M.expandMessage(t, c, d); if (c.form !== 'cw') r.spoken = plain(r.spoken, c.lang); return r; };

let failures = 0;
function check(ok, msg) { console.log((ok ? 'PASS ' : 'FAIL ') + msg); if (!ok) failures++; }
const eq = (a, b) => JSON.stringify(a) === JSON.stringify(b);

// ---- virtual clock, promise-aware -------------------------------------------
class Clock {
    constructor() { this.t = 0; this.timers = []; this.id = 0; }
    now() { return this.t; }
    setTimeout(fn, ms) { const id = ++this.id; this.timers.push({ id, at: this.t + Math.max(0, ms), fn }); return id; }
    clearTimeout(id) { this.timers = this.timers.filter(x => x.id !== id); }
    async settle() { for (let i = 0; i < 20; i++) await new Promise(r => setImmediate(r)); }
    async advance(ms) {
        const until = this.t + ms;
        await this.settle();
        for (;;) {
            this.timers.sort((a, b) => a.at - b.at || a.id - b.id);
            if (!this.timers.length || this.timers[0].at > until) break;
            const x = this.timers.shift(); this.t = x.at; x.fn();
            await this.settle();
        }
        this.t = until;
        await this.settle();
    }
}

// ---- fake synth + recording TX --------------------------------------------------
// Speech lasts 60 ms per word at rate 100 %; the TX "plays" it on the clock.
function makeRig(clock) {
    const rig = { events: [], synths: [], begins: 0, ends: 0, stops: 0, holds: 0 };
    rig.lang = 'en';
    rig.synth = (marked, rate) => {
        const text = plainSpoken(marked, rig.lang);
        rig.synths.push({ text, rate, marked });
        const words = text.split(/\s+/).filter(Boolean).length;
        const ms = Math.round(words * 60 * 100 / rate);
        const pcm = new Float32Array(Math.max(1, ms * 12));
        pcm.text = text; pcm.rate = rate;
        return Promise.resolve(pcm);
    };
    rig.tx = {
        begin: () => { rig.begins++; rig.events.push({ t: clock.now(), k: 'begin' }); },
        play: (pcm) => new Promise(res => { const ms = pcm.length / 12; rig.events.push({ t: clock.now(), k: 'play', ms, text: pcm.text, rate: pcm.rate }); clock.setTimeout(res, ms); }),
        gap: (ms) => new Promise(res => { rig.events.push({ t: clock.now(), k: 'gap', ms }); clock.setTimeout(res, ms); }),
        end: () => { rig.ends++; rig.events.push({ t: clock.now(), k: 'end' }); },
        stop: () => { rig.stops++; rig.events.push({ t: clock.now(), k: 'stop' }); },
        hold: () => { rig.holds++; }
    };
    // CW keyer: records what was keyed, "done" after 50 ms per character on the clock
    rig.cw = { sent: [], stops: 0, holds: 0, speed: 20 };
    rig.cw.send = (text) => new Promise(res => { rig.cw.sent.push(text); clock.setTimeout(res, text.length * 50); });
    rig.cw.stop = () => { rig.cw.stops++; };
    rig.cw.hold = () => { rig.cw.holds++; };
    rig.cw.setWpm = (n) => { rig.cw.speed = Math.max(6, Math.min(48, n)); };
    rig.cw.wpm = () => rig.cw.speed;
    // RTTY channel: records each over's text, "done" after 150 ms per character (45.45 baud)
    rig.rtty = { sent: [], stops: 0, holds: 0 };
    rig.rtty.send = (text) => new Promise(res => { rig.rtty.sent.push(text); clock.setTimeout(res, text.length * 150); });
    rig.rtty.stop = () => { rig.rtty.stops++; };
    rig.rtty.hold = () => { rig.rtty.holds++; };
    rig.spoken = () => rig.events.filter(e => e.k === 'play').length;
    rig.texts = () => rig.events.filter(e => e.k === 'play').map(e => e.text);   // what went on the air
    rig.reset = () => { rig.events.length = 0; rig.synths.length = 0; rig.begins = rig.ends = rig.stops = rig.holds = 0; };
    return rig;
}

function makeKeyer(clock, rig, extra) {
    const logged = [];
    const cfgs = [];
    const warns = [];
    const k = new ContestKeyer(Object.assign({
        now: () => clock.now(), setTimeout: (f, ms) => clock.setTimeout(f, ms), clearTimeout: (id) => clock.clearTimeout(id),
        synth: rig.synth, tx: rig.tx, cw: rig.cw, rtty: rig.rtty, keyer: () => (rig.kind === undefined ? 'voice' : rig.kind),
        station: { call: () => 'K1FM', grid: () => 'FN42' },
        isDupe: () => false,
        log: (e) => logged.push(e), onConfig: (c) => cfgs.push(c), warn: (w) => warns.push(w)
    }, extra || {}));
    k._logged = logged; k._cfgs = cfgs; k._warns = warns;
    return k;
}

// =============================================================================
console.log('--- .mc message file');
{
    const r = parseMc(M.DEFAULT_MC);
    check(r.run.length === 12 && r.sp.length === 12 && !r.warnings.length, 'default file: 12 Run + 12 S&P, no warnings');
    check(M.splitMcLine(r.run[0]).label === 'F1 Cq', 'labels kept: ' + M.splitMcLine(r.run[0]).label);
    const n1mm = `# N1MM sample, with blank lines and comments

F1 Cq,cq test * * test
F2 Exch,{SENTRSTCUT} {EXCH}
F3 Tu,tu * test
F4 *,*
F5 His Call,!
F6 Repeat,{SENTRSTCUT} {EXCH} {EXCH}
F7 Empty,
F8 Agn?,agn?
F9 Nr?,nr?
F10 Call?,cl?
F11 Empty,
F12 Wipe,{WIPE}
# S&P
F1 Qrl?,qrl? de *
F2 Exch,{SENTRSTCUT} {EXCH}
F3 Tu,tu
F4 *,*
F5 His Call,!
F6 Repeat,{SENTRSTCUT} {EXCH} {EXCH}
F7 Empty,
F8 Agn?,agn?
F9 Nr?,nr?
F10 Call?,cl?
F11 Empty,
F12 Wipe,{WIPE}
`;
    const p = parseMc(n1mm);
    check(M.splitMcLine(p.sp[0]).text === 'qrl? de *', 'positional assignment: 13th line is S&P F1');
    check(!p.warnings.length, 'comments and blank lines are not messages');
    const rt = parseMc(formatMc(p.run, p.sp));
    check(eq(rt.run, p.run) && eq(rt.sp, p.sp), 'formatMc → parseMc round-trips');
    const bad = parseMc('F1 Cq,a\nno comma here\n' + 'x,y\n'.repeat(30));
    check(bad.warnings.length === 2, 'warnings for a comma-less line and for lines beyond S&P F12: ' + bad.warnings.join(' | '));
}

console.log('--- phonetics');
{
    check(spellCallsign('K1FM') === 'Kilo one, Foxtrot Mike', 'K1FM → ' + spellCallsign('K1FM'));
    check(spellCallsign('K1FM', 'en', true) === 'Kilowatt one, Florida Mexico' && spellCallsign('W1AW', 'en', true) === 'Whiskey one, America Whiskey' && spellCallsign('IZ8XYZ', 'it', true) === 'Italy Zanzibar otto, X-ray Yokohama Zanzibar', 'alternates only for the listed letters: ' + spellCallsign('W1AW', 'en', true));
    check(spellCallsign('W1AW/7') === 'Whiskey one, Alfa Whiskey stroke seven', 'portable suffix spoken as stroke');
    check(isCallsign('IZ8XYZ') && isCallsign('4U1ITU') && isCallsign('VP2E/K1FM') && !isCallsign('TEST') && !isCallsign('59') && !isCallsign('A1'), 'callsign pattern');
    check(phoneticize('CQ contest K1FM contest') === 'C Q contest Kilo one, Foxtrot Mike, contest', 'CQ and callsigns in free text');
    check(phoneticize('K1FM K1FM W1AW K1FM') === 'Kilo one, Foxtrot Mike, Kilowatt one, Florida Mexico, Whiskey one, Alfa Whiskey, Kilo one, Foxtrot Mike', 'a repeated call alternates alphabets, a different call starts fresh, calls separated by a pause');
    check(phoneticize('59 007') === 'five nine zero zero seven', 'digit groups digit by digit');
    check(phoneticize('123', { numbers: 'natural' }) === 'one hundred twenty-three', 'natural numbers on request');
    check(phoneticize('007', { numbers: 'natural' }) === 'zero zero seven', 'leading zero keeps digits even in natural mode');
    check(phoneticize('QSO before, again?') === 'Q S O before, again?', 'short capitals spelled, punctuation kept');
    check(phoneticize('K1FM? K1FM.') === 'Kilo one, Foxtrot Mike? Kilowatt one, Florida Mexico.', 'punctuation after a call replaces its closing pause');
    check(M.phoneticize('K1FM 59 W1AW W1AW') === '\u2045K 1 F M\u2046 \u20455 9\u2046 \u2045W 1 A W\u2046 \u2045W 1 A+ W\u2046', 'the voice form carries clip groups: ' + M.phoneticize('K1FM 59 W1AW W1AW'));
    check(M.clipWord('K+', 'en') === 'Kilowatt' && M.clipWord('B+', 'en') === 'Bravo' && M.clipWord('7', 'it') === 'sette' && M.clipWord('/', 'en') === 'stroke', 'clipWord per key and language');
    check(phoneticize('tu agn? nr? cl? de 73') === 'thanks again? number? call? from seventy-three', 'N1MM CW abbreviations spoken as phone operators say them');
    check(phoneticize('De Tu') === 'De Tu', 'capitalised words are words, not abbreviations');
    check(phoneticize('[qrz] please') === 'Q R Z please', 'brackets spell a word');
    check(numberWords(1021, 'it') === 'milleventuno' && numberWords(88, 'it') === 'ottantotto' && numberWords(2000, 'it') === 'duemila', 'Italian numbers');
    check(phoneticize('59', { lang: 'it' }) === 'cinque nove', 'Italian digits');
}

console.log('--- macros');
{
    const ctx = { form: 'voice', myCall: 'K1FM', hisCall: 'W1AW', callAtQueue: 'W1AW', lastLoggedCall: 'N1MM', serial: () => 7,
        sentExchange: '#', sentRst: '59', grid: 'FN42', numbers: 'digits', lang: 'en', keyText: (n) => n === 4 ? '{MYCALL}' : '' };
    let r = expandMessage('{SENTRST} {EXCH}', ctx);
    check(r.spoken === 'five nine zero seven' && r.usedSerial, '{SENTRST} {EXCH} with # in the sent exchange → ' + r.spoken);
    r = expandMessage('cq test * * test', ctx);
    check(r.spoken === 'C Q test Kilo one, Foxtrot Mike, Kilowatt one, Florida Mexico, test', '* twice: NATO then the alternates → ' + r.spoken);
    r = expandMessage('!', Object.assign({}, ctx, { hisCall: '' }));
    check(r.spoken === 'November one, Mike Mike', '! with an empty Call box is the last logged call');
    r = expandMessage('{CALL} {F4} {GRID}', ctx);
    check(r.spoken === 'Whiskey one, Alfa Whiskey, Kilo one, Foxtrot Mike, Foxtrot November four, two', '{CALL}, inline {F4}, {GRID} → ' + r.spoken);
    r = expandMessage('tu {WIPE} {LOGTHENPOP} {FOO}', ctx);
    check(r.spoken === 'thanks' && eq(r.actions, ['wipe']) && r.warnings.length === 2, 'actions collected, unsupported and unknown macros warned: ' + r.warnings.join(' | '));
    r = expandMessage('{SENTRSTCUT}', ctx);
    check(r.spoken === 'five nine', '{SENTRSTCUT} is plain digits in voice');
    r = expandMessage('#', Object.assign({}, ctx, { numbers: 'natural', serial: () => 123 }));
    check(r.spoken === 'one hundred twenty-three', 'natural serial');
}

console.log('--- ESM, Run mode');
{
    const clock = new Clock(), rig = makeRig(clock), k = makeKeyer(clock, rig);
    let st = k.getState();
    check(st.highlight === 1 && st.running && st.esm, 'empty Call → F1 highlighted');
    k.enter(); await clock.advance(5000);
    check(rig.texts()[0] === 'C Q contest Kilo one, Foxtrot Mike, Kilowatt one, Florida Mexico, contest' && rig.begins === 1 && rig.ends === 1, 'Enter sends F1 (CQ) in one transmission: ' + rig.texts()[0]);
    k.setField('call', 'w1aw');
    st = k.getState();
    check(st.fields.call === 'W1AW' && st.highlight === 5, 'call typed (upper-cased) → F5 highlighted');
    rig.reset(); k.enter(); await clock.advance(10);
    check(k.getState().focus === 'exch', 'after Enter the cursor is in the Exch box');
    await clock.advance(5000);
    const kinds = rig.events.map(e => e.k);
    check(eq(kinds, ['begin', 'play', 'gap', 'play', 'end']) && rig.events[2].ms === WORD_GAP_MS, 'F5 + F2 stacked under one PTT with a word gap: ' + kinds.join(','));
    check(rig.texts()[0] === 'Whiskey one, Alfa Whiskey' && rig.texts()[1] === 'five nine', 'his call, then the exchange');
    check(k.getState().highlight === 8, 'exchange still empty → F8 (again?) highlighted');
    rig.reset(); k.enter(); await clock.advance(5000);
    check(rig.texts()[0] === 'again???' , 'Enter with an empty exchange asks again');
    k.setField('exch', '001');
    st = k.getState();
    check(st.highlight === 3 && st.willLog, 'exchange typed → F3 + Log It');
    rig.reset(); k.enter(); await clock.advance(10);
    check(k._logged.length === 1 && k._logged[0].call === 'W1AW' && k._logged[0].exch === '001' && k._logged[0].srx === 1 && k._logged[0].rstSent === '59', 'QSO logged at once: ' + JSON.stringify(k._logged[0]));
    check(k._logged[0].stx === undefined, 'no serial in the log when # was never sent');
    st = k.getState();
    check(st.fields.call === '' && st.highlight === 1 && st.focus === 'call', 'fields wiped, back to F1');
    await clock.advance(5000);
    check(rig.texts()[0] === 'thanks Kilo one, Foxtrot Mike, contest', 'F3 (TU) spoken after logging; ! would now be the logged call');
}

console.log('--- serial numbers and corrected call');
{
    const clock = new Clock(), rig = makeRig(clock), k = makeKeyer(clock, rig);
    k.setSession({ id: 's1', contest: 'serial', callsign: '', sent: {}, serialNext: 41 });
    k.setField('call', 'W1AW'); k.enter(); await clock.advance(5000);
    check(rig.texts()[1] === 'five nine four one' && k.getState().serialReserved, '# gives this QSO its number and reserves it');
    k.setField('call', 'W1AWX');            // heard it wrong the first time
    k.setField('exch', '12');
    const next = k.esmNext();
    check(eq(next.keys, [3]) && next.prefixCall, 'call changed after F5 → F3 is prefixed with the corrected call');
    rig.reset(); k.enter(); await clock.advance(5000);
    check(rig.texts()[0].startsWith('Whiskey one, Alfa Whiskey X-ray, thanks'), 'the corrected call is spoken before TU: ' + rig.texts()[0]);
    check(k._logged[0].stx === 41 && k._logged[0].call === 'W1AWX' && k.getState().serialNext === 42, 'logged with STX 41, next serial 42');
    check(k._logged[0].sentExch === '41' && k._logged[0].srx === 12 && k._logged[0].exch === '12', 'the log entry carries the exchange sent and received');
    // The store echoes the session back: an older value on its way never takes the number back, an edit does.
    k.setSession({ id: 's1', contest: 'serial', callsign: '', sent: {}, serialNext: 41 });
    check(k.getState().serialNext === 42, 'a stale echo of the session leaves the next serial alone');
    k.setSession({ id: 's1', contest: 'serial', callsign: '', sent: {}, serialNext: 7 }, { reset: true });
    check(k.getState().serialNext === 7, 'the operator setting it does');
    k.setSession({ id: 's1', contest: 'serial', callsign: '', sent: {}, serialNext: 42 }, { reset: true });
    // '#' with an empty Call box repeats the previous QSO's number
    rig.reset(); k.sendKey(2); await clock.advance(5000);
    check(rig.texts()[0] === 'five nine four one' && !k.getState().serialReserved, 'F2 with no call speaks the previous number and reserves nothing: ' + rig.texts()[0]);
    // Ctrl+W releases a reserved number
    k.setField('call', 'N1MM'); k.sendKey(2); await clock.advance(5000);
    check(k.getState().serialReserved, 'reserved again for N1MM');
    k.wipe({ hard: true });
    check(!k.getState().serialReserved && k.getState().serialNext === 42, 'Ctrl+W releases it');
}

console.log('--- dupes');
{
    const clock = new Clock(), rig = makeRig(clock);
    const k = makeKeyer(clock, rig, { isDupe: (c) => c === 'W1AW' });
    k.configure({ workDupes: false });
    k.setField('call', 'W1AW');
    check(k.getState().dupe && k.getState().highlight === 6, 'Run, dupe, no work-dupes → F6 (QSO B4)');
    k.enter(); await clock.advance(5000);
    check(rig.texts()[0] === 'Whiskey one, Alfa Whiskey, Q S O before, thanks', 'F6 spoken: ' + rig.texts()[0]);
    k.configure({ workDupes: true });
    check(k.getState().highlight === 5, 'work dupes → the normal F5+F2 sequence');
    k.setRun(false);
    check(k.getState().highlight === null, 'S&P: a dupe does nothing until an exchange is in');
    k.setField('exch', '5');
    check(k.getState().highlight === 2, 'S&P dupe with exchange → F2 + log');
}

console.log('--- ESM, S&P mode');
{
    const clock = new Clock(), rig = makeRig(clock), k = makeKeyer(clock, rig);
    k.setRun(false);
    check(k.getState().highlight === null, 'S&P with empty Call: nothing to send');
    k.setField('call', 'W1AW');
    check(k.getState().highlight === 4, 'call typed → F4 (my call)');
    k.enter(); await clock.advance(5000);
    check(rig.texts()[0] === 'Kilo one, Foxtrot Mike' && k.getState().highlight === 4 && k.getState().focus === 'call', 'F4 sent, Enter again would repeat it');
    k.space();
    check(k.getState().focus === 'exch' && k.getState().highlight === 8, 'Space → Exch box, F8 until an exchange is typed');
    k.setField('exch', '14');
    check(k.getState().highlight === 2 && k.getState().willLog, 'exchange → F2 + log');
    rig.reset(); k.enter(); await clock.advance(5000);
    check(rig.texts()[0] === 'five nine' && k._logged.length === 1 && k.getState().highlight === null, 'F2 spoken, QSO logged, Call empty again');
    // Big Gun
    k.configure({ bigGun: true });
    k.setField('call', 'N1MM');
    rig.reset(); k.enter(); await clock.advance(10);
    check(k.getState().focus === 'exch' && k.getState().highlight === 8, 'Big Gun: F4 once, cursor straight to Exch');
    k.setField('exch', '3');
    check(k.getState().highlight === 2, 'valid exchange → F2');
    // F1 in S&P switches to Run
    await clock.advance(5000);
    rig.reset(); k.sendKey(1);
    check(k.getState().running, 'F1 pressed in S&P → Run mode');
    await clock.advance(5000);
    check(rig.texts()[0] === 'is the frequency in use? Kilo one, Foxtrot Mike', 'and it speaks the S&P F1 text (QRL?)');
    // Shift+Fx sends the other set's message
    k.setRun(false); rig.reset();
    k.sendKey(3, { otherSet: true }); await clock.advance(5000);
    check(rig.texts()[0] === 'thanks Kilo one, Foxtrot Mike, contest', 'Shift+F3 in S&P speaks the Run F3');
}

console.log('--- stacking, Esc, = ; \'');
{
    const clock = new Clock(), rig = makeRig(clock), k = makeKeyer(clock, rig);
    k.sendKey(1); k.sendKey(4); k.sendKey(3);
    await clock.advance(10);
    check(k.getState().sending && k.getState().queued === 2, 'three keys in quick succession: one playing, two queued');
    await clock.advance(10000);
    check(rig.begins === 1 && rig.ends === 1 && rig.spoken() === 3 && rig.events.filter(e => e.k === 'gap').length === 2, 'played in order under one PTT with two gaps');
    check(eq(rig.texts().map(t => t.split(/[ ,]/)[0]), ['C', 'Kilo', 'thanks']), 'order kept: ' + rig.texts().map(t => t.split(/[ ,]/)[0]).join(','));
    // Esc mid-message
    rig.reset(); k.sendKey(1); k.sendKey(1); await clock.advance(50);
    check(k.stop() === true && rig.stops === 1 && rig.ends === 0 && k.getState().queued === 0 && !k.getState().sending, 'Esc: TX stopped at once, queue cleared, no normal end');
    await clock.advance(10000);
    check(rig.spoken() === 1 && rig.ends === 0, 'nothing more plays after Esc');
    // '=' resends the last message
    rig.reset(); k.sendKey(8); await clock.advance(5000); k.resend(); await clock.advance(5000);
    check(rig.texts().length === 2 && rig.texts()[1] === 'again???', '= repeats F8');
    // ';' = his call + exchange, "'" = TU + log
    k.setField('call', 'W1AW'); rig.reset(); k.hisCallAndExch(); await clock.advance(5000);
    check(eq(rig.texts(), ['Whiskey one, Alfa Whiskey', 'five nine']) && k.getState().focus === 'exch', '; sends F5 + F2');
    k.setField('exch', '2'); rig.reset(); k.tuAndLog(); await clock.advance(5000);
    check(rig.texts()[0].startsWith('thanks') && k._logged.length === 1, "' sends F3 and logs");
    // Alt+Enter logs without sending
    k.setField('call', 'N1MM'); k.setField('exch', '9'); rig.reset(); k.enter({ alt: true }); await clock.advance(1000);
    check(k._logged.length === 2 && rig.texts().length === 0, 'Alt+Enter logs silently');
    // Ctrl+Alt+Enter forces a log with no exchange
    k.setField('call', 'N2MM'); k.enter({ alt: true, ctrl: true });
    check(k._logged.length === 3 && k._logged[2].exch === '', 'Ctrl+Alt+Enter logs without an exchange');
    // Enter without ESM is Log It
    k.toggleEsm(); k.setField('call', 'N3MM'); k.setField('exch', '1'); rig.reset(); k.enter(); await clock.advance(1000);
    check(k._logged.length === 4 && rig.texts().length === 0, 'ESM off: Enter logs, sends nothing');
}

console.log('--- repeat CQ');
{
    const clock = new Clock(), rig = makeRig(clock), k = makeKeyer(clock, rig);
    k.setRepeatMs(2000);
    k.toggleRepeat();
    await clock.advance(10);
    check(k.getState().repeat && rig.spoken() === 1, 'Alt+R with an empty Call sends CQ at once');
    const cqMs = rig.events.find(e => e.k === 'play').ms;
    await clock.advance(cqMs + 1980);
    check(rig.spoken() === 1 && k.getState().repeatArmed, 'armed, not yet repeated 10 ms before the interval');
    await clock.advance(30);
    check(rig.spoken() === 2 && rig.begins === 2, 'CQ repeats after the interval with its own PTT');
    await clock.advance(cqMs + 100);
    k.setField('call', 'W');
    await clock.advance(10000);
    check(rig.spoken() === 2 && !k.getState().repeatArmed && k.getState().repeat, 'typing a call pauses repeat (still on)');
    k.wipe();
    await clock.advance(2010);
    check(rig.spoken() === 3, 'wiping the call resumes it');
    await clock.advance(cqMs + 100);
    k.stop();
    await clock.advance(10000);
    check(rig.spoken() === 3 && !k.getState().repeat, 'Esc turns repeat off');
    // a logged QSO resumes repeat
    k.toggleRepeat(); await clock.advance(10); rig.reset();
    await clock.advance(cqMs + 100);
    k.setField('call', 'W1AW'); k.enter(); await clock.advance(10000);
    k.setField('exch', '1'); k.enter(); await clock.advance(10000);
    check(k._logged.length === 1 && rig.texts().some(t => t.startsWith('C Q')), 'after the QSO is logged the CQ comes back by itself');
}

console.log('--- wipe and undo');
{
    const clock = new Clock(), rig = makeRig(clock), k = makeKeyer(clock, rig);
    k.setField('call', 'W1AW'); k.setField('exch', '7');
    check(k.wipe() === 'wiped' && k.getState().fields.call === '', 'Alt+W wipes');
    check(k.wipe() === 'restored' && k.getState().fields.call === 'W1AW' && k.getState().fields.exch === '7', 'Alt+W again on blank fields restores the contact');
    k.wipe({ hard: true });
    check(k.wipe({ hard: true }) === 'wiped' && k.getState().fields.call === '', 'Ctrl+W has no undo');
}

console.log('--- Ctrl+K ad-lib box');
{
    const clock = new Clock(), rig = makeRig(clock), k = makeKeyer(clock, rig);
    k.kbOpen();
    k.kbInput('hello');
    await clock.advance(10);
    check(rig.spoken() === 0, 'an unfinished word is not spoken');
    k.kbInput('hello from ');
    await clock.advance(10);
    check(rig.spoken() === 1 && rig.texts()[0] === 'hello from', 'completed words go out at once, merged into one utterance');
    k.kbInput('hello from K1FM in ');
    k.kbInput('hello from K1FM in Boston');
    k.kbEnter();
    await clock.advance(20000);
    check(rig.texts().length === 2 && rig.texts()[1] === 'Kilo one, Foxtrot Mike, in Boston' && rig.begins === 1 && !k.getState().kbOpen, 'Enter speaks the rest and closes the box; words queued while one plays merge, all under one PTT: ' + rig.texts().join(' | '));
    k.kbOpen(); k.kbInput('never mind this '); k.stop();
    check(k.kb.text === '' && k.getState().queued === 0, 'Esc clears the box and the queue');
}

console.log('--- rate, config, warnings');
{
    const clock = new Clock(), rig = makeRig(clock), k = makeKeyer(clock, rig);
    check(k.rateStep(10) === 110 && k.rateStep(-5) === 105, 'PgUp/PgDn steps');
    for (let i = 0; i < 20; i++) k.rateStep(10);
    check(k.getState().rate === 200 && k.rateStep(-500) === 50, 'clamped to 50..200');
    rig.reset(); k.sendKey(8); await clock.advance(5000);
    check(rig.events.find(e => e.k === 'play').rate === 50, 'rate reaches the synthesizer');
    k.configure({ voiceName: 'it_IT-paola-medium' }); rig.lang = 'it';
    rig.reset(); k.setField('call', 'IZ8XYZ'); k.sendKey(2); await clock.advance(5000);
    check(rig.texts()[0] === 'cinque nove', 'an Italian voice reads the report in Italian');
    const w = k.setMessagesMc('F1 Cq,cq {LOGTHENPOP} *\nF2 X,{NOPE}');
    check(w.length === 2 && k.keyLabel(1) === 'F1 Cq' && k.keyLabel(3) === 'F3', 'editor reports unsupported/unknown macros, missing keys get plain labels: ' + w.join(' | '));
    check(k.keyPreview(1) === 'C Q Kilo uno, Foxtrot Mike', 'tooltip preview (Italian voice): ' + k.keyPreview(1));
    const cfg = k.getConfig();
    check(cfg.voice.run.length === 12 && cfg.cw.sp.length === 12 && cfg.voiceName === 'it_IT-paola-medium' && cfg.contest === undefined && cfg.serialNext === undefined,
          'getConfig is the persisted shape: the keys and the voice, nothing of the contest');
    // a server that never stored messages sends twelve empty strings: not a wish for a silent keyer
    const k2 = makeKeyer(clock, rig);
    k2.configure({ voice: { run: Array(12).fill(''), sp: Array(12).fill('') }, rate: 90 });
    check(k2.keyText(1) === 'CQ contest {MYCALL} {MYCALL} contest' && k2.getConfig().rate === 90, 'all-empty run/sp from the server keeps the default messages, other fields apply');
    k2.configure({ voice: { run: ['F1 X,hello'].concat(Array(11).fill('')) } });
    check(k2.keyText(1) === 'hello' && k2.keyText(2) === '', 'a set with any text replaces the whole set');
}


console.log('--- CW form');
{
    const ctx = { form: 'cw', myCall: 'K1FM', hisCall: 'W1AW', callAtQueue: 'W1AW', lastLoggedCall: 'N1MM', serial: () => 7,
        sentExchange: '#', sentRst: '599', grid: 'FN42', numbers: 'digits', lang: 'en', cutNumbers: 'TN', keyText: (n) => n === 4 ? '*' : '' };
    let r = expandMessage('cq test * * test', ctx);
    check(r.spoken === 'CQ TEST K1FM K1FM TEST', 'CW: text for the keyer, upper case, no phonetics → ' + r.spoken);
    r = expandMessage('{SENTRSTCUT} {EXCH}', ctx);
    check(r.spoken === '5NN TT7' && r.usedSerial, 'CW: 5NN and a cut serial → ' + r.spoken);
    r = expandMessage('{SENTRST} #', Object.assign({}, ctx, { cutNumbers: 'none' }));
    check(r.spoken === '599 007', 'CW: full numbers when cut numbers are off → ' + r.spoken);
    r = expandMessage('#', Object.assign({}, ctx, { cutNumbers: 'ATN', serial: () => 19 }));
    check(r.spoken === 'TAN', 'CW: ATN style → ' + r.spoken);
    r = expandMessage('tu ! {F4} {GRID} [agn] ~ <', ctx);
    check(r.spoken === 'TU W1AW K1FM FN42 AGN' && r.warnings.length === 1, 'CW: ! {F4} {GRID} [brackets], ~ dropped, < warned → ' + r.spoken + ' | ' + r.warnings.join());
    check(cutNumber('1090', 'TN') === '1TNT' && cutNumber('1090', 'ATN') === 'ATNT' && cutNumber('1090', 'none') === '1090', 'cutNumber styles');
}

console.log('--- CW keyer behind the window');
{
    const clock = new Clock(), rig = makeRig(clock); rig.kind = 'cw';
    const k = makeKeyer(clock, rig);
    k.setSession({ id: 's1', contest: 'serial', callsign: '', sent: {}, serialNext: 1 });
    k.configure({ cutNumbers: 'TN' });
    check(k.getState().keyer === 'cw' && k.getState().fields.snt === '599' && k.keyLabel(1) === 'F1 Cq', 'CW mode: the CW set, 599 reports');
    k.enter(); await clock.advance(5000);
    check(eq(rig.cw.sent, ['CQ TEST K1FM K1FM TEST']) && rig.begins === 0, 'Enter → CQ keyed through the CW keyer, no voice PTT');
    k.setField('call', 'W1AW'); k.enter();
    await clock.advance(10);
    check(k.getState().sending && rig.cw.sent.length === 2, 'F5 handed to the keyer at once');
    await clock.advance(5000);
    check(eq(rig.cw.sent.slice(1), ['W1AW', '5NN TT1']), 'his call then 5NN and the cut serial: ' + rig.cw.sent.slice(1).join(' | '));
    k.setField('exch', '14'); k.enter(); await clock.advance(5000);
    check(k._logged[0].stx === 1 && k._logged[0].rstSent === '599' && rig.cw.sent[3] === 'TU K1FM TEST', 'logged with STX 1 and 599, TU keyed');
    // Esc cuts the keyer
    k.sendKey(1); await clock.advance(100);
    check(k.stop() && rig.cw.stops === 1 && rig.stops === 0, 'Esc → cw.stop(), not the voice path');
    // speed: PgUp/PgDn step the rig's WPM in CW, the voice rate otherwise
    check(k.speedStep(1) === 22 && k.speedStep(-1, true) === 21 && k.getState().wpm === 21 && k.getState().rate === 100, 'PgUp = +2 WPM, Shift+PgDn = −1 WPM, voice rate untouched');
    rig.kind = 'voice';
    check(k.speedStep(1) === 110 && k.getState().kind === 'voice' && k.keyLabel(3) === 'F3 Tu' && k.keyText(1) === 'CQ contest {MYCALL} {MYCALL} contest', 'phone mode: the voice set and the voice rate');
    // a message queued in one mode is dropped when the mode changes
    rig.kind = 'cw'; rig.reset(); rig.cw.sent.length = 0;
    k.sendKey(1); k.sendKey(4); rig.kind = 'voice';
    await clock.advance(5000);
    check(rig.cw.sent.length === 1 && rig.spoken() === 0 && k._warns.some(w => /mode changed/.test(w)), 'mode changed mid-stack: the queued F4 is dropped');
    rig.kind = null;
    k.sendKey(1); await clock.advance(1000);
    check(k.getState().keyer === null && k._warns.some(w => /no keyer/.test(w)), 'no keyer for the mode: nothing sent, warned');
    // {TX} in CW holds PTT through the cw sender
    rig.kind = 'cw'; k.setMessagesMc('F1 Tx,{TX}', 'cw'); k.sendKey(1, { allowEmpty: true }); await clock.advance(100);
    check(rig.cw.holds === 1 && k.getState().holding, '{TX} in CW holds through the CW sender');
    k.stop();
    check(rig.cw.stops === 2 && !k.getState().holding, 'Esc releases it');
    // Ctrl+G cycles cut numbers
    check(k.cycleCutNumbers() === 'ATN' && k.cycleCutNumbers() === 'none', 'Ctrl+G cycles the cut-number style');
}

console.log('--- RTTY');
{
    const clock = new Clock(), rig = makeRig(clock); rig.kind = 'rtty';
    const k = makeKeyer(clock, rig);
    k.setSession({ id: 'r', contest: 'CQ-WW-RTTY', title: 'CQ WW RTTY', callsign: '', sent: { cqzone: '05', stdx: 'CT' }, serialNext: 1 });
    k.configure({ cutNumbers: 'TN' });
    const st = k.getState();
    check(st.keyer === 'rtty' && st.fields.snt === '599' && k.keyText(1) === 'cq test * * cq', 'RTTY mode: the RTTY set, 599 reports');
    k.enter(); await clock.advance(10000);
    check(eq(rig.rtty.sent, ['CQ TEST K1FM K1FM CQ']) && rig.cw.sent.length === 0 && rig.begins === 0, 'Enter -> CQ through the RTTY channel, nothing to the CW keyer or the voice');
    k.setField('call', 'W1AW'); k.enter(); await clock.advance(20000);
    check(eq(rig.rtty.sent.slice(1), ['W1AW', '599 05 CT 05 CT']), 'his call once (F5), then the report and the exchange twice, never 5NN or a cut number: ' + rig.rtty.sent.slice(1).join(' | '));
    k.setField('exch', 'ma');
    check(!k.getState().exchValid, 'a state without the zone is no exchange');
    k.setField('exch', '05 ma');
    check(k.getState().exchValid && k.getState().willLog, 'zone and state');
    k.enter(); await clock.advance(20000);
    check(k._logged[0].exch === '05 MA' && k._logged[0].sentExch === '05 CT' && k._logged[0].rstSent === '599' && rig.rtty.sent[3] === 'TU K1FM TEST', 'logged, TU sent: ' + JSON.stringify(k._logged[0]));
    // a DX station: zone alone, DX is logged in the state column but never sent
    k.setSession({ id: 'r2', contest: 'CQ-WW-RTTY', callsign: '', sent: { cqzone: '14', stdx: 'DX' }, serialNext: 1 });
    check(k.sentExchange() === '14' && k.validExch('5'), 'DX sends the zone alone (DX is not keyed); a DX zone alone is valid');
    // the Roundup: state from W/VE, a serial from DX
    k.setSession({ id: 'r3', contest: 'ARRL-RTTY', callsign: '', sent: { stser: '#' }, serialNext: 7 });
    check(k.getState().usesSerial && k.validExch('ct') && k.validExch('12') && !k.validExch('ct 12'), 'Roundup: # in the state field sends a serial; state or serial received');
    rig.rtty.sent.length = 0;
    k.setField('call', 'K1ZZ'); k.enter(); await clock.advance(20000);
    check(rig.rtty.sent[1] === '599 007 007', 'the serial is keyed with three digits, not cut: ' + rig.rtty.sent[1]);
    k.setField('exch', 'ct'); k.enter(); await clock.advance(20000);
    check(k._logged[1].stx === 7 && k._logged[1].sentExch === '7', 'the serial is logged as sent: ' + JSON.stringify(k._logged[1]));
    // S&P F2 carries his call (no F5 goes ahead of it there)
    k.setRun(false); rig.rtty.sent.length = 0;
    k.setField('call', 'N1MM'); k.sendKey(2); await clock.advance(20000);
    check(/^N1MM 599 008 008$/.test(rig.rtty.sent[0]), 'S&P F2: ' + rig.rtty.sent[0]);
    k.setRun(true);
    // Esc, {TX}, speed
    k.sendKey(1); await clock.advance(100);
    check(k.stop() && rig.rtty.stops === 1 && rig.cw.stops === 0 && rig.stops === 0, 'Esc stops the RTTY channel only');
    check(k.speedStep(1) === null && k.getState().rate === 100 && k.getState().wpm === 20, 'PgUp in RTTY changes nothing');
    k.setMessagesMc('F1 Tx,{TX}', 'rtty'); k.sendKey(1, { allowEmpty: true }); await clock.advance(100);
    check(rig.rtty.holds === 1 && k.getState().holding, '{TX} holds the RTTY channel');
    k.stop();
    check(rig.rtty.stops === 2, 'Esc releases it');
    check(k.defaultMessagesMc('rtty') === M.DEFAULT_MC_RTTY && k.defaultMessagesMc('cw') === M.DEFAULT_MC_CW, 'DEFAULT gives each mode its own set');
    // mode change rtty -> voice swaps 599 -> 59, and back
    rig.kind = 'voice';
    check(k.getState().fields.snt === '59', 'RTTY -> phone: 59');
    rig.kind = 'rtty';
    check(k.getState().fields.snt === '599', 'and back: 599');
}

console.log('--- contest sessions');
{
    const clock = new Clock(), rig = makeRig(clock), k = makeKeyer(clock, rig);
    k.setSession({ id: 'z', contest: 'CQ-WW-SSB', title: 'CQ WW 2026', callsign: '', sent: { cqzone: '05' }, serialNext: 1 });
    check(k.getState().contestName === 'CQ WW 2026' && k.sentExchange() === '05', 'the session names the contest and the exchange sent');
    k.setField('call', 'W1AW'); k.enter(); await clock.advance(5000);
    k.setField('exch', '41');
    check(k.getState().highlight === 8 && !k.getState().exchValid, 'zone 41 is not valid → F8');
    k.setField('exch', '5');
    check(k.getState().highlight === 3 && k.getState().willLog, 'zone 5 is valid → F3 + log');
    k.enter(); await clock.advance(5000);
    check(k._logged[0].exch === '05' && k._logged[0].sentExch === '05' && k._logged[0].stx === undefined && k._logged[0].contest === 'CQ-WW-SSB',
          'logged with the zone as the contest writes it, no serial: ' + JSON.stringify(k._logged[0]));
    k.setSession({ id: 'g', contest: 'grid', sent: { grid: 'FN42' } });
    check(k.validExch('FN42') && k.validExch('jn45xk') && !k.validExch('FN4'), 'grid: 4 or 6 characters');
    k.setSession({ id: 'f', contest: 'ARRL-FD', sent: { fdclass: '1D', section: 'ENY' } });
    check(k.validExch('1D ENY') && !k.validExch('ENY') && k.sentExchange() === '1D ENY', 'Field Day: class and section');
    check(k.getState().rst === false && k.getState().fields.snt === '', 'Field Day has no report');
    {   // the exchange is given in phonetics, never as letter names or CW abbreviations
        const said = plainSpoken(k.keyMarked(2, false, 'voice'), 'en');
        check(said === 'one, Delta, Echo November Yankee', 'Field Day exchange in phonetics: ' + said);
        k.setSession({ id: 's', contest: 'section', sent: { section: 'AR' } });
        check(/Alfa Romeo$/.test(plainSpoken(k.keyMarked(2, false, 'voice'), 'en')), 'section AR is Alfa Romeo, not the prosign: ' + plainSpoken(k.keyMarked(2, false, 'voice'), 'en'));
        k.setSession({ id: 't', contest: 'generic', sent: { text: 'ENY' } });
        check(/Echo November Yankee$/.test(plainSpoken(k.keyMarked(2, false, 'voice'), 'en')), 'a generic exchange of three letters too: ' + plainSpoken(k.keyMarked(2, false, 'voice'), 'en'));
        check(/ ENY$/.test(k.keyPreview(2, false, 'cw')), 'CW keys it as written: ' + k.keyPreview(2, false, 'cw'));
        k.setSession({ id: 'f', contest: 'ARRL-FD', sent: { fdclass: '1D', section: 'ENY' } });
    }
    k.setSession({ id: 'x', contest: 'no-such-contest', sent: { text: 'HELLO' } });
    check(k.getState().contest === 'generic' && k.validExch('anything'), 'an unknown contest is worked as a generic one');
    k.setSession(null);
    check(k.getState().session === '' && k.getState().contest === 'generic', 'no session: nothing set');
}

console.log('--- a contest callsign, ARRL 160');
{
    const clock = new Clock(), rig = makeRig(clock); rig.kind = 'cw';
    const k = makeKeyer(clock, rig);
    k.setSession({ id: 'a', contest: 'ARRL-160', title: 'ARRL 160', callsign: 'w1aw/1', sent: { section: 'CT' }, serialNext: 1 });
    check(k.getState().myCall === 'W1AW/1', 'the session call, not MY CALL');
    k.enter(); await clock.advance(5000);
    check(eq(rig.cw.sent, ['CQ TEST W1AW/1 W1AW/1 TEST']), 'F1 keys the contest call: ' + rig.cw.sent[0]);
    // A W/VE station: report and section.
    k.setField('call', 'K1ZZ'); k.enter(); await clock.advance(5000);
    check(rig.cw.sent[1] === 'K1ZZ' && rig.cw.sent[2] === '5NN CT', 'the exchange sent is the report and the section: ' + rig.cw.sent[2]);
    k.setField('exch', 'XX');
    check(!k.getState().exchValid, 'XX is no section');
    k.setField('exch', 'ema');
    check(k.getState().exchValid && k.getState().willLog, 'EMA is');
    k.enter(); await clock.advance(5000);
    check(k._logged[0].exch === 'EMA' && k._logged[0].sentExch === 'CT' && k._logged[0].rstSent === '599', 'logged: ' + JSON.stringify(k._logged[0]));
    // A DX station sends the report alone: it is logged as section DX.
    k.setField('call', 'DL1ABC'); k.enter(); await clock.advance(5000);
    check(!k.getState().willLog, 'an empty box is not an exchange here');
    k.setField('exch', 'dx');
    check(k.getState().exchValid && k.getState().willLog, 'DX is');
    k.enter(); await clock.advance(5000);
    check(k._logged.length === 2 && k._logged[1].call === 'DL1ABC' && k._logged[1].exch === 'DX', 'DX logged');
}

console.log('--- {TX} hold');
{
    const clock = new Clock(), rig = makeRig(clock), k = makeKeyer(clock, rig);
    k.setMessagesMc('F1 Tx,{TX}');
    k.sendKey(1, { allowEmpty: true }); await clock.advance(1000);
    check(rig.begins === 1 && rig.holds === 1 && rig.ends === 0 && k.getState().holding, '{TX} keys the rig and holds it');
    k.stop();
    check(rig.stops === 1 && !k.getState().holding, 'Esc releases it');
}

console.log('--- words recorded whole');
{
    const clock = new Clock(), rig = makeRig(clock), k = makeKeyer(clock, rig);
    const marks = (m) => (m.match(/\u2045=[^|]+\|/g) || []).map(x => x.slice(2, -1));
    const all = () => Array.from(new Set(rig.synths.map(x => x.marked))).join(' ');      // the keyer asks twice: at queue time and to send
    k.enter(); await clock.advance(5000);
    check(marks(rig.synths[rig.synths.length - 1].marked).length === 0, 'no word clips: nothing is marked as a word');
    const plain = rig.texts()[0];
    rig.reset();
    k.setWordClips(['k1fm', '59', 'CQ']);
    k.enter(); await clock.advance(5000);
    const m1 = rig.synths[rig.synths.length - 1].marked;
    check(JSON.stringify(marks(m1)) === JSON.stringify(['CQ', 'K1FM', 'K1FM']), 'F1 with clips for CQ and my call: ' + marks(m1).join(' '));
    check(rig.texts()[0] === plain, 'and it reads the same with the clips off: ' + rig.texts()[0]);
    rig.reset();
    k.setField('call', 'w1aw'); k.enter(); await clock.advance(5000);
    const m2 = all();
    check(JSON.stringify(marks(m2)) === JSON.stringify(['59']) && /\u2045W 1 A W\u2046/.test(m2), 'his call is spelled, the report is the word: ' + m2);
    rig.reset();
    k.sendText('cq 59 Contest'); await clock.advance(5000);
    const m3 = rig.synths[rig.synths.length - 1].marked;
    check(JSON.stringify(marks(m3)) === JSON.stringify(['CQ', '59']), 'typed text uses them too, whatever the case: ' + m3);
    rig.reset();
    k.setWordClips(['W1AW']);
    k.setField('call', 'w1aw'); k.sendKey(5, { allowEmpty: true }); await clock.advance(5000);
    check(marks(all()).join() === 'W1AW', 'a clip for the station being worked is used for "!": ' + all());
    k.setWordClips([]);
    rig.reset(); k.setField('call', 'w1aw'); k.sendKey(5, { allowEmpty: true }); await clock.advance(5000);
    check(marks(all()).length === 0 && /\u2045W 1 A W\u2046/.test(all()), 'a word clip removed: spelled again: ' + all());
    rig.kind = 'cw'; k.setWordClips(['K1FM', 'CQ']);
    rig.reset(); k.sendKey(1, { allowEmpty: true }); await clock.advance(20000);
    check(rig.cw.sent.length && rig.cw.sent.every(t => t.indexOf('\u2045') < 0), 'the CW keyer never sees a word marker: ' + rig.cw.sent[0]);
}

console.log(failures ? `\n${failures} check(s) FAILED` : '\nall checks passed');
process.exit(failures ? 1 : 0);
