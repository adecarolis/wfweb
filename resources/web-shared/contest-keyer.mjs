// Contest keyer core — the N1MM Logger+ Entry window behind two keyers.
// Shared by both builds (web.qrc alias / build-static.sh copy), driven by
// contest-panel.mjs in the browser and by tests/contest_keyer_sim.mjs under node.
//
// The rig's mode picks the keyer: CW / CW-R → the rig's CW keyer through the
// page's WfCwKeyer model (cw-keyer.js), phone modes → a synthetic voice
// (voice-tts.mjs), RTTY → AFSK through the RTTY bar's open channel
// (rtty-panel.js).  Each has its own message set, as N1MM keeps one .mc file
// per mode; everything else — the ESM state tables, stacking, repeat CQ,
// wipe/undo, serial numbers, the Ctrl+K box — is one.  Which contest is being
// worked (its exchange, its callsign, its next serial) is the SESSION, set
// with setSession(); the contests themselves are contest-catalog.mjs.
//
// No DOM, no audio, no timers of its own: everything is injected (deps).
//
// deps = {
//   now(), setTimeout(fn, ms), clearTimeout(id)
//   keyer()                     'cw' | 'voice' | 'rtty' | null  (null: no keyer for the rig's mode)
//   synth(text, ratePercent)    Promise<Float32Array>  voice PCM
//   tx: { begin(), play(pcm) Promise, gap(ms) Promise, end(), stop(), hold() }   voice TX
//   cw: { send(text) Promise, stop(), hold(), wpm(), setWpm(n) }                  CW keyer
//   rtty: { send(text) Promise, stop(), hold() }                                  RTTY (AFSK) keyer
//   station: { call(), grid() }
//   isDupe(call)                host checks the logbook (band + mode family)
//   log(entry)                  host adds freq/band/mode and commits
//   onState(state), onConfig(cfg), warn(msg)
// }

import { contestById, parseExchange, exchangeHint, sentExchangeText, sentExchangeParts, sentExchangeLogged, sendsSerial } from './contest-catalog.mjs';

export const VOICE_KEYS = 12;
export const WORD_GAP_MS = 250;        // silence between stacked voice messages
export const RATE_MIN = 50, RATE_MAX = 200, RATE_STEP = 10, RATE_FINE = 5;   // voice rate %
export const WPM_STEP = 2, WPM_FINE = 1;                                       // N1MM primary / secondary step

// N1MM .mc text: one message per line, "Label,text", first 12 lines Run,
// next 12 S&P, '#' lines are comments.  N1MM assigns by position.
export const DEFAULT_MC_VOICE = `# Run
F1 Cq,CQ contest {MYCALL} {MYCALL} contest
F2 Exch,{SENTRST} {EXCH}
F3 Tu,thanks {MYCALL} contest
F4 {MYCALL},{MYCALL}
F5 His Call,!
F6 QSO B4,! QSO before, thanks
F7 Empty,
F8 Agn?,again???
F9 Nr?,your number again???
F10 Call?,your call again???
F11 Empty,
F12 Wipe,{WIPE}
# S&P
F1 Qrl?,is the frequency in use? {MYCALL}
F2 Exch,{SENTRST} {EXCH}
F3 Tu,thanks
F4 {MYCALL},{MYCALL}
F5 His Call,!
F6 Repeat,{SENTRST} {EXCH} {EXCH}
F7 Empty,
F8 Agn?,again???
F9 Nr?,your number again???
F10 Call?,your call again???
F11 Empty,
F12 Wipe,{WIPE}
`;
export const DEFAULT_MC = DEFAULT_MC_VOICE;

// The N1MM generic CW file.
export const DEFAULT_MC_CW = `# Run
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

// RTTY, as RTTY contesters send: the exchange twice, his call with it from
// S&P (no F5 goes ahead of the S&P F2), a full report (599, never 5NN: the
// N would shift ITA2 to letters and back for nothing), the serial with three
// digits.  Run F2 has no call in it: Enter sends F5 + F2, F5 being the call.
export const DEFAULT_MC_RTTY = `# Run
F1 Cq,cq test * * cq
F2 Exch,{SENTRST} {EXCH} {EXCH}
F3 Tu,tu * test
F4 *,* *
F5 His Call,!
F6 Repeat,{SENTRST} {EXCH} {EXCH}
F7 Empty,
F8 Agn?,agn agn
F9 Nr?,nr? nr?
F10 Call?,cl? cl?
F11 Empty,
F12 Wipe,{WIPE}
# S&P
F1 Qrl?,qrl? de *
F2 Exch,! {SENTRST} {EXCH} {EXCH}
F3 Tu,tu
F4 *,* *
F5 His Call,!
F6 Repeat,{SENTRST} {EXCH} {EXCH}
F7 Empty,
F8 Agn?,agn agn
F9 Nr?,nr? nr?
F10 Call?,cl? cl?
F11 Empty,
F12 Wipe,{WIPE}
`;

export function splitMcLine(line) {
    const s = String(line || '');
    const i = s.indexOf(',');
    if (i < 0) return { label: s.trim(), text: '' };
    return { label: s.slice(0, i).trim(), text: s.slice(i + 1).trim() };
}
export function joinMcLine(label, text) {
    return (label || '').trim() + ',' + (text || '').trim();
}

// → { run: [12 "Label,text"], sp: [12], warnings: [] }
export function parseMc(text) {
    const lines = String(text || '').split(/\r?\n/);
    const msgs = [];
    const warnings = [];
    for (const raw of lines) {
        const line = raw.trim();
        if (!line || line.startsWith('#')) continue;
        if (line.indexOf(',') < 0) warnings.push('no comma, treated as a label only: ' + line);
        msgs.push(line);
    }
    if (msgs.length > 2 * VOICE_KEYS) warnings.push((msgs.length - 2 * VOICE_KEYS) + ' line(s) beyond F12 of S&P ignored');
    const pad = (arr) => { const out = arr.slice(0, VOICE_KEYS); while (out.length < VOICE_KEYS) out.push(''); return out; };
    return { run: pad(msgs.slice(0, VOICE_KEYS)), sp: pad(msgs.slice(VOICE_KEYS, 2 * VOICE_KEYS)), warnings };
}

export function formatMc(run, sp) {
    const block = (arr) => Array.from({ length: VOICE_KEYS }, (_, i) => {
        const m = splitMcLine((arr || [])[i] || '');
        return joinMcLine(m.label || ('F' + (i + 1)), m.text);
    }).join('\n');
    return '# Run\n' + block(run) + '\n# S&P\n' + block(sp) + '\n';
}

// CW cut numbers (N1MM styles): T for 0, N for 9, A for 1.
export function cutNumber(s, style) {
    const map = { none: {}, T: { '0': 'T' }, TN: { '0': 'T', '9': 'N' }, ATN: { '0': 'T', '9': 'N', '1': 'A' } }[style] || {};
    return String(s).replace(/[0-9]/g, (d) => map[d] || d);
}
export const CUT_STYLES = ['none', 'T', 'TN', 'ATN'];

// ---------------------------------------------------------------------------
// Phonetics (voice form)
// ---------------------------------------------------------------------------

export const NATO = {
    A: 'Alfa', B: 'Bravo', C: 'Charlie', D: 'Delta', E: 'Echo', F: 'Foxtrot', G: 'Golf',
    H: 'Hotel', I: 'India', J: 'Juliett', K: 'Kilo', L: 'Lima', M: 'Mike', N: 'November',
    O: 'Oscar', P: 'Papa', Q: 'Quebec', R: 'Romeo', S: 'Sierra', T: 'Tango', U: 'Uniform',
    V: 'Victor', W: 'Whiskey', X: 'X-ray', Y: 'Yankee', Z: 'Zulu'
};
// The alternates a contest operator falls back to when a call goes out a
// second time ("Kilo one Foxtrot Mike, Kilowatt one Florida Mike"); letters
// not listed keep their NATO word.
export const ALT_PHONETICS = {
    A: 'America', F: 'Florida', G: 'Germany', H: 'Honolulu', I: 'Italy', J: 'Japan', K: 'Kilowatt', M: 'Mexico',
    O: 'Ontario', P: 'Portugal', R: 'Radio', U: 'United', X: 'X-ray', Y: 'Yokohama', Z: 'Zanzibar'
};

const WORDS = {
    en: {
        digits: ['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine'],
        stroke: 'stroke', point: 'point', query: 'query',
        teens: ['ten', 'eleven', 'twelve', 'thirteen', 'fourteen', 'fifteen', 'sixteen', 'seventeen', 'eighteen', 'nineteen'],
        tens: ['', '', 'twenty', 'thirty', 'forty', 'fifty', 'sixty', 'seventy', 'eighty', 'ninety'],
        hundred: 'hundred', thousand: 'thousand'
    },
    it: {
        digits: ['zero', 'uno', 'due', 'tre', 'quattro', 'cinque', 'sei', 'sette', 'otto', 'nove'],
        stroke: 'barra', point: 'punto', query: 'interrogativo',
        teens: ['dieci', 'undici', 'dodici', 'tredici', 'quattordici', 'quindici', 'sedici', 'diciassette', 'diciotto', 'diciannove'],
        tens: ['', '', 'venti', 'trenta', 'quaranta', 'cinquanta', 'sessanta', 'settanta', 'ottanta', 'novanta'],
        hundred: 'cento', thousand: 'mila'
    }
};
export function langWords(lang) { return WORDS[(lang || 'en').slice(0, 2).toLowerCase()] || WORDS.en; }

// CW abbreviations as they appear in N1MM CW message files, spoken the way
// a phone operator says them.  Applied to a token written entirely in one
// case ("cq", "AGN"), never to a capitalised word.
export const CW_ABBREV = {
    en: { cq: 'C Q', tu: 'thanks', tnx: 'thanks', tks: 'thanks', agn: 'again', nr: 'number', cl: 'call', de: 'from',
          ur: 'your', pse: 'please', hw: 'how copy', '5nn': 'five nine nine', qrz: 'Q R Z', qrl: 'is the frequency in use',
          r: 'roger', es: 'and', gl: 'good luck', '73': 'seventy-three', dr: 'dear', om: 'old man', rst: 'R S T',
          bk: 'break', fb: 'fine business', k: '', kn: '', sk: '', ar: '' },
    it: { cq: 'C Q', tu: 'grazie', tnx: 'grazie', tks: 'grazie', agn: 'ancora', nr: 'numero', cl: 'nominativo', de: 'da',
          ur: 'il tuo', pse: 'per favore', hw: 'come copi', '5nn': 'cinque nove nove', qrz: 'Q R Z', qrl: 'la frequenza è occupata',
          r: 'roger', es: 'e', gl: 'buona fortuna', '73': 'settantatré', dr: 'caro', om: 'old man', rst: 'R S T',
          bk: 'break', fb: 'fine business', k: '', kn: '', sk: '', ar: '' }
};

// Spelled elements travel as marked clip groups: ⁅K 1 F M⁆ (a call, keys
// are letters, `X+` for the alternate word, digits, `/`), ⁅5 9⁆ (a number).
// contest-clips.mjs splices them from per-word clips with its own gaps;
// plainSpoken() turns them back into words for the TTS fallback, the
// tooltips and the tests.
export const CLIP_OPEN = '\u2045', CLIP_CLOSE = '\u2046';
const CLIP_GROUP_RE = /\u2045([^\u2046]*)\u2046/g;
export function clipWord(key, lang) {
    const w = langWords(lang);
    if (key === '/') return w.stroke;
    if (key.length === 1 && key >= '0' && key <= '9') return w.digits[key.charCodeAt(0) - 48];
    if (key.endsWith('+')) return ALT_PHONETICS[key[0]] || NATO[key[0]] || '';
    return NATO[key] || '';
}
// Words for a group: a call gets a comma after each digit and one after the
// group (the letters flow, the digit lands, two calls stay apart); a plain
// number is just its digits.
export function clipGroupWords(keys, lang) {
    const isCall = keys.some(k => /^[A-Z]/.test(k));
    const words = keys.map(k => clipWord(k, lang) + (isCall && /^[0-9]$/.test(k) ? ',' : ''));
    return words.join(' ') + (isCall ? ',' : '');
}
function plainRaw(text, lang) {
    return String(text || '').replace(CLIP_GROUP_RE, (m, body) => {
        if (body[0] === '=') { const bar = body.indexOf('|'); return bar < 0 ? '' : body.slice(bar + 1); }
        return clipGroupWords(body.trim().split(/\s+/).filter(Boolean), lang);
    });
}
export function plainSpoken(text, lang) { return tidySpoken(plainRaw(text, lang)); }

// A word the operator has recorded whole ("K1FM", "59", "CQ": the word
// clips of contest-clips.mjs) travels as ⁅=K1FM|Kilo one, Foxtrot Mike,⁆:
// the clip to play, and after the bar what to say where there is none
// (clips off, a tooltip, a clip that does not load).  `words` is the set of
// recorded words, in capitals; `say` builds the ordinary spoken form.
export function wordGroup(word, say) {
    return CLIP_OPEN + '=' + word + '|' + String(say || '').replace(/[\u2045\u2046|]/g, ' ').trim() + CLIP_CLOSE;
}
function wordOr(raw, words, lang, say) {
    const key = String(raw || '').toUpperCase();
    if (!words || !key || !words.has(key)) return say();
    return wordGroup(key, plainRaw(say(), lang));       // untidied: a call keeps its closing comma
}

export function digitWords(s, lang) {
    s = String(s);
    if (/^[0-9]+$/.test(s)) return CLIP_OPEN + s.split('').join(' ') + CLIP_CLOSE;
    const w = langWords(lang);
    return s.split('').map(ch => (ch >= '0' && ch <= '9') ? w.digits[ch.charCodeAt(0) - 48]
        : ch === '/' ? w.stroke : ch === '.' ? w.point : ch === '?' ? w.query : ch).join(' ');
}

// Natural numbers 0..9999 in English or Italian.
export function numberWords(n, lang) {
    n = Math.floor(Number(n));
    if (!isFinite(n) || n < 0) return '';
    const w = langWords(lang);
    const it = w === WORDS.it;
    if (n >= 10000) return digitWords(String(n), lang);
    const below100 = (x) => {
        if (x < 10) return w.digits[x];
        if (x < 20) return w.teens[x - 10];
        const t = Math.floor(x / 10), u = x % 10;
        if (!it) return w.tens[t] + (u ? '-' + w.digits[u] : '');
        let tens = w.tens[t];
        if (u === 1 || u === 8) tens = tens.slice(0, -1);   // ventuno, ventotto
        return tens + (u ? (u === 3 ? 'tré' : w.digits[u]) : '');
    };
    const below1000 = (x) => {
        if (x < 100) return below100(x);
        const h = Math.floor(x / 100), r = x % 100;
        const head = it ? (h === 1 ? '' : w.digits[h]) + w.hundred : w.digits[h] + ' ' + w.hundred;
        if (!r) return head;
        return head + (it ? below100(r) : ' ' + below100(r));
    };
    if (n < 1000) return below1000(n);
    const k = Math.floor(n / 1000), r = n % 1000;
    const head = it ? (k === 1 ? 'mille' : w.digits[k] + w.thousand) : w.digits[k] + ' ' + w.thousand;
    return r ? head + (it ? below1000(r) : ' ' + below1000(r)) : head;
}

// K1FM, IZ8XYZ, W1AW/7, 4U1ITU, VP2E/K1FM — at least one digit and one
// letter, 3+ characters, upper case, optional /suffix or prefix/.
const CALL_RE = /^(?:[A-Z0-9]{1,4}\/)?[A-Z0-9]{1,3}[0-9][A-Z0-9]{0,4}(?:\/[A-Z0-9]{1,4})?$/;
export function isCallsign(tok) {
    const t = String(tok || '');
    return t.length >= 3 && CALL_RE.test(t) && /[A-Z]/.test(t) && /[0-9]/.test(t) && !/^[0-9]+$/.test(t.replace(/\//g, ''));
}

// A callsign as a clip group: ⁅K 1 F M⁆, or with the alternates ⁅K+ 1 F+ M+⁆
// for a call that goes out a second time (plainSpoken: "Kilo one, Foxtrot
// Mike," / "Kilowatt one, Florida Mexico,").
export function spellCallsign(call, lang, alt) {
    const keys = [];
    for (const ch of String(call || '').toUpperCase()) {
        if (ch >= '0' && ch <= '9') keys.push(ch);
        else if (ch === '/') keys.push('/');
        else if (NATO[ch]) keys.push(alt && ALT_PHONETICS[ch] ? ch + '+' : ch);
    }
    return keys.length ? CLIP_OPEN + keys.join(' ') + CLIP_CLOSE : '';
}

// Repeated callsigns alternate alphabets (opts.calls, a Map call → times
// spoken so far, lives for one message).
function spellCallsignCounted(call, lang, calls) {
    const key = String(call || '').toUpperCase();
    const n = calls ? (calls.get(key) || 0) : 0;
    if (calls) calls.set(key, n + 1);
    return spellCallsign(call, lang, n % 2 === 1);
}

// "Q S O", "F N four two" — plain letters, digits as words.
export function spellLetters(word, lang) {
    const w = langWords(lang);
    return String(word || '').toUpperCase().split('').map(ch =>
        (ch >= 'A' && ch <= 'Z') ? ch : (ch >= '0' && ch <= '9') ? w.digits[ch.charCodeAt(0) - 48] : ch === '/' ? w.stroke : ch === '?' ? w.query : ''
    ).filter(Boolean).join(' ');
}

// Free text for the voice: callsigns → NATO, [brackets] and 2–3 letter
// capitals → spelled, CW abbreviations → phone words, digit groups → digits
// (or natural numbers with opts.numbers = 'natural'), the rest as written.
// opts.words: the recorded words (wordGroup above).
export function phoneticize(text, opts) {
    opts = opts || {};
    const lang = opts.lang || 'en';
    const calls = opts.calls || new Map();
    const outText = String(text || '').replace(/\[([^\]]*)\]|\S+/g, (tok, bracket) => {
        if (bracket !== undefined) return spellLetters(bracket, lang);
        const m = /^(.*?)([.,;:!?]*)$/.exec(tok);
        const core = m[1], punct = m[2];
        if (!core) return tok;
        // a word recorded whole goes out as its clip, whatever it would be otherwise
        if (opts.words && opts.words.has(core.toUpperCase()))
            return wordOr(core, opts.words, lang, () => phoneticize(core, { lang, numbers: opts.numbers, raw: true })) + punct;
        const low = core.toLowerCase();
        const abbr = (CW_ABBREV[(lang || 'en').slice(0, 2).toLowerCase()] || CW_ABBREV.en)[low];
        if (abbr !== undefined && (core === low || core === core.toUpperCase())) return abbr + punct;
        if (isCallsign(core)) return spellCallsignCounted(core, lang, calls) + punct;
        if (/^[0-9]+$/.test(core)) {
            if (opts.numbers === 'natural' && !/^0/.test(core)) return numberWords(core, lang) + punct;
            return digitWords(core, lang) + punct;
        }
        if (/^[A-Z]{2,3}$/.test(core)) return spellLetters(core, lang) + punct;
        return tok;
    });
    return opts.raw ? outText : tidySpoken(outText);
}

// One field of the sent exchange, spoken.  An exchange is given in
// phonetics on phone: a section, a state, a class, a grid ("ENY" is Echo
// November Yankee, "1D" one Delta), so a token of one to three letters, or
// of letters and digits, is spelled like a call, never read as letter names
// and never as a CW abbreviation (AR, SK and DE are sections).  A name is a
// word, K / KW of power is "Kilowatt", digits and longer words go the way of
// free text.  A word the operator recorded whole wins over all of it.
export function speakExchangeField(field, value, opts) {
    opts = opts || {};
    const lang = opts.lang || 'en', words = opts.words;
    const v = String(value || '').toUpperCase().trim();
    if (!v) return '';
    if (field === 'name') return wordOr(v, words, lang, () => v[0] + v.slice(1).toLowerCase());
    if (field === 'power' && /^KW?$/.test(v)) return wordOr(v, words, lang, () => CLIP_OPEN + 'K+' + CLIP_CLOSE);
    return v.split(/\s+/).map(tok => {
        const m = /^(.*?)([.,;:!?]*)$/.exec(tok), core = m[1];
        const letters = /^[A-Z]{1,3}$/.test(core), mixed = /^[A-Z0-9/]+$/.test(core) && /[A-Z]/.test(core) && /[0-9]/.test(core);
        if (letters || mixed) return wordOr(core, words, lang, () => spellCallsign(core, lang, false)) + m[2];
        return phoneticize(tok, { lang, numbers: opts.numbers, words, raw: true });
    }).join(' ');
}

// ---------------------------------------------------------------------------
// Macro expansion, in voice form (spoken words) or CW form (text for the
// rig's keyer)
// ---------------------------------------------------------------------------

const UNSUPPORTED = new Set(['OPERATOR', 'WAVDIR', 'LOGTHENPOP', 'LOGTHENGRAB', 'STACKANOTHER', 'CLRSTACK',
    'SOCALLSTACK', 'CLEARRIT', 'RITCLEAR', 'RX', 'ENTER', 'ESM', 'ESMONLY', 'CALLCORRECTED', 'STATE', 'COUNTY']);
const ACTIONS = { LOG: 'log', WIPE: 'wipe', RUN: 'run', 'S&P': 'sp', TX: 'tx', SPACE: 'space', CTRLHOME: 'ctrlhome' };

// Collapse the commas the callsigns leave behind: none doubled, none
// before other punctuation, none at the end of the message.
export function tidySpoken(text) {
    return String(text || '').replace(/\s+/g, ' ').replace(/\s*,(\s*,)+/g, ',').replace(/\s+,/g, ',')
        .replace(/,\s*([.;:!?])/g, '$1').replace(/,\s*$/, '').trim();
}

// ctx = { form: 'voice'|'cw'|'rtty' (rtty: text like CW, no cut numbers, no 5NN), words (Set of recorded words), myCall, hisCall, callAtQueue, lastLoggedCall, serial(),
//         sentExchange, sentParts ([{field, value}], the voice's), sentRst, grid, numbers, lang, cutNumbers, keyText(n) }
// → { spoken, actions: ['log', ...], warnings: [], usedSerial, usedHisCall }
export function expandMessage(template, ctx, depth) {
    depth = depth || 0;
    const rtty = ctx.form === 'rtty';
    const cw = ctx.form === 'cw' || rtty;                // keyed text, not speech
    const out = { spoken: '', actions: [], warnings: [], usedSerial: false, usedHisCall: false };
    const lang = ctx.lang || 'en';
    if (!ctx.calls) ctx = Object.assign({}, ctx, { calls: new Map() });   // one counter per message, shared with nested expansions
    const words = cw ? null : ctx.words;
    const whole = (raw, say) => wordOr(raw, words, lang, say);       // the recorded word, or the spoken form
    const call = (c) => cw ? String(c || '').toUpperCase() : whole(c, () => spellCallsignCounted(c, lang, ctx.calls));
    const parts = [];
    const re = /\{([^}]*)\}|\*|!|#|~|<|>|\[[^\]]*\]|[^\s{}*!#~<>\[]+|\s+/g;
    let m;
    while ((m = re.exec(String(template || ''))) !== null) {
        const tok = m[0];
        if (/^\s+$/.test(tok)) { parts.push(' '); continue; }
        if (tok === '*') { parts.push(call(ctx.myCall)); continue; }
        if (tok === '!') { out.usedHisCall = true; parts.push(call(ctx.hisCall || ctx.lastLoggedCall)); continue; }
        if (tok === '#') {
            out.usedSerial = true;
            const n = ctx.serial();
            // keyed with three digits (001, TT1 cut); spoken with two: "zero one", not "zero zero one"
            const padded = String(n).padStart(cw ? 3 : 2, '0');
            if (cw) parts.push(rtty ? padded : cutNumber(padded, ctx.cutNumbers));
            else {
                const say = () => ctx.numbers === 'natural' ? numberWords(n, lang) : digitWords(padded, lang);
                const p3 = String(n).padStart(3, '0');                // a number recorded as 01, 001 or 1
                parts.push(words && words.has(padded) ? whole(padded, say) : words && words.has(p3) ? whole(p3, say) : whole(String(n), say));
            }
            continue;
        }
        if (tok === '~') continue;                                   // N1MM half space: the rig's keyer has none
        if (tok === '<' || tok === '>') { if (cw && !rtty) out.warnings.push("'" + tok + "' speed change inside a message is not supported"); continue; }
        if (tok[0] === '[') { parts.push(cw ? tok.slice(1, -1).toUpperCase() : spellLetters(tok.slice(1, -1), lang)); continue; }
        if (m[1] !== undefined) {
            const name = m[1].trim().toUpperCase();
            if (name === 'MYCALL') { parts.push(call(ctx.myCall)); continue; }
            if (name === 'CALL') { parts.push(call(ctx.callAtQueue || ctx.lastLoggedCall)); continue; }
            if (name === 'EXCH' && !cw && ctx.sentParts) {
                parts.push(ctx.sentParts.map(p => {
                    if (p.value !== '#') return speakExchangeField(p.field, p.value, { lang, numbers: ctx.numbers, words });
                    const sub = expandMessage('#', ctx, depth + 1);
                    out.usedSerial = out.usedSerial || sub.usedSerial;
                    return sub.spoken;
                }).join(' '));
                continue;
            }
            if (name === 'EXCH') {
                const sub = expandMessage(ctx.sentExchange || '', ctx, depth + 1);
                parts.push(sub.spoken); out.usedSerial = out.usedSerial || sub.usedSerial;
                continue;
            }
            if (name === 'SENTRST') { parts.push(cw ? String(ctx.sentRst || '').toUpperCase() : whole(ctx.sentRst, () => digitWords(ctx.sentRst || '', lang))); continue; }
            if (name === 'SENTRSTCUT') { parts.push(rtty ? String(ctx.sentRst || '').toUpperCase() : cw ? cutNumber(ctx.sentRst || '', 'TN') : whole(ctx.sentRst, () => digitWords(ctx.sentRst || '', lang))); continue; }
            if (name === 'GRID') { parts.push(cw ? String(ctx.grid || '').toUpperCase() : whole(ctx.grid, () => spellCallsign(ctx.grid || '', lang, false))); continue; }
            if (ACTIONS[name]) { out.actions.push(ACTIONS[name]); continue; }
            const fk = /^F([1-9]|1[0-2])$/.exec(name);
            if (fk) {
                if (depth < 3 && typeof ctx.keyText === 'function') {
                    const sub = expandMessage(ctx.keyText(Number(fk[1])), ctx, depth + 1);
                    parts.push(sub.spoken);
                    out.actions.push(...sub.actions);
                    out.warnings.push(...sub.warnings);
                    out.usedSerial = out.usedSerial || sub.usedSerial;
                    out.usedHisCall = out.usedHisCall || sub.usedHisCall;
                } else out.warnings.push('{' + name + '} nested too deep');
                continue;
            }
            if (UNSUPPORTED.has(name) || /^(CTRL|ALT)F\d+$/.test(name)) { out.warnings.push('{' + name + '} is not supported here and was skipped'); continue; }
            out.warnings.push('unknown macro {' + name + '}');
            continue;
        }
        parts.push(cw ? tok.toUpperCase() : phoneticize(tok, { lang, numbers: ctx.numbers, calls: ctx.calls, words, raw: true }));
    }
    out.spoken = depth ? parts.join('') : tidySpoken(parts.join(''));   // tidy once, at the top: a nested call keeps its closing pause
    return out;
}

// ---------------------------------------------------------------------------
// The keyer
// ---------------------------------------------------------------------------

export const DEFAULT_CONFIG = Object.freeze({
    voice: Object.freeze({ run: parseMc(DEFAULT_MC_VOICE).run, sp: parseMc(DEFAULT_MC_VOICE).sp }),
    cw: Object.freeze({ run: parseMc(DEFAULT_MC_CW).run, sp: parseMc(DEFAULT_MC_CW).sp }),
    rtty: Object.freeze({ run: parseMc(DEFAULT_MC_RTTY).run, sp: parseMc(DEFAULT_MC_RTTY).sp }),
    cutNumbers: 'none',
    voiceName: 'en_US-lessac-low', voiceUrl: '',
    rate: 100, esm: true, bigGun: false, workDupes: true, repeatMs: 3000, numbers: 'digits',
    clips: true                     // spell calls and numbers from the clip library (contest-clips.mjs)
});
const SET_KINDS = ['voice', 'cw', 'rtty'];
const DEFAULT_SETS = { voice: () => DEFAULT_MC_VOICE, cw: () => DEFAULT_MC_CW, rtty: () => DEFAULT_MC_RTTY };
// The keyers that send text (the rig's CW keyer, the RTTY channel) and the one that speaks.
const keyed = (kind) => kind === 'cw' || kind === 'rtty';
const rstFor = (kind) => kind === 'voice' ? '59' : '599';
const SCALARS = ['cutNumbers', 'voiceName', 'voiceUrl', 'rate', 'esm', 'bigGun', 'workDupes', 'repeatMs', 'numbers', 'clips'];

export class ContestKeyer {
    constructor(deps) {
        const noop = () => {};
        this.d = Object.assign({
            now: () => Date.now(),
            setTimeout: (fn, ms) => setTimeout(fn, ms),
            clearTimeout: (id) => clearTimeout(id),
            keyer: () => 'voice',
            synth: () => Promise.resolve(new Float32Array(0)),
            tx: { begin: noop, play: () => Promise.resolve(), gap: () => Promise.resolve(), end: noop, stop: noop, hold: noop },
            cw: { send: () => Promise.resolve(), stop: noop, hold: noop, wpm: () => 20, setWpm: noop },
            rtty: { send: () => Promise.resolve(), stop: noop, hold: noop },
            station: { call: () => '', grid: () => '' },
            isDupe: () => false, log: noop, onState: noop, onConfig: noop, warn: noop
        }, deps || {});
        this.cfg = this._freshConfig();
        this.lang = 'en';
        this.lastKind = 'voice';
        this.fields = { call: '', snt: '', rcvd: '', exch: '' };
        this.focus = 'call';
        this.running = true;
        this.repeat = false;
        this.queue = [];
        this.pumping = false;
        this.txOpen = false;
        this.cwBusy = false;
        this.holding = false;
        this.gen = 0;
        this.lastSent = null;        // for '='
        this.sentHisCall = null;     // the call as it was when F5 went out (Run)
        this.f4Sent = false;         // S&P: my call has been sent for this QSO
        this.serialReserved = false;
        this.lastLoggedCall = '';
        this.words = new Set();          // words recorded whole (setWordClips)
        this.undo = null;
        this.repeatTimer = null;
        this.kb = { open: false, text: '', sent: 0 };
        this.session = null;         // the contest being worked (setSession)
        this.k = contestById('generic');
        this.serialNext = 1;
        this._resetFields();
    }
    _freshConfig() {
        const c = Object.assign({}, DEFAULT_CONFIG);
        for (const k of SET_KINDS) c[k] = { run: DEFAULT_CONFIG[k].run.slice(), sp: DEFAULT_CONFIG[k].sp.slice() };
        return c;
    }

    // ---- which keyer ------------------------------------------------------------
    keyerKind() {
        const k = this.d.keyer();
        if (k && k !== this.lastKind) {
            // The rig changed mode: 59 ↔ 599 unless the operator typed a report.
            const was = this.lastKind;
            this.lastKind = k;
            const old = rstFor(was), now = this.defaultRst();
            if (this.fields && this.fields.snt === old) this.fields.snt = now;
            if (this.fields && this.fields.rcvd === old) this.fields.rcvd = now;
        } else if (k) this.lastKind = k;
        return k;
    }
    // The message set in use: the keyer's, or the last one when the rig sits
    // in a mode without a keyer (labels stay readable).
    kind() { return this.keyerKind() || this.lastKind; }
    defaultRst() { return rstFor(this.kind()); }
    // The text keyer of a kind: the rig's CW keyer or the RTTY channel.
    _textKeyer(kind) { return kind === 'rtty' ? this.d.rtty : this.d.cw; }
    // A contest without a report (Sweepstakes, Field Day, NAQP...) has none to send or log.
    _rst() { return this.k && this.k.rst === false ? '' : this.defaultRst(); }
    _resetFields() { this.fields = { call: '', snt: this._rst(), rcvd: this._rst(), exch: '' }; }

    // ---- configuration ------------------------------------------------------------
    configure(partial, silent) {
        const p = partial || {};
        for (const k of SET_KINDS) {
            if (!p[k] || typeof p[k] !== 'object') continue;
            for (const set of ['run', 'sp']) {
                if (p[k][set] === undefined) continue;
                // Twelve empty keys is "not set" (a server that has never
                // stored any), not a wish for a silent keyer: keep the defaults.
                const arr = this._pad(p[k][set]);
                if (arr.some(Boolean)) this.cfg[k][set] = arr;
            }
        }
        for (const k of SCALARS) if (p[k] !== undefined) this.cfg[k] = p[k];
        this.cfg.rate = Math.min(RATE_MAX, Math.max(RATE_MIN, Number(this.cfg.rate) || 100));
        if (CUT_STYLES.indexOf(this.cfg.cutNumbers) < 0) this.cfg.cutNumbers = 'none';
        if (p.lang) this.lang = p.lang;
        else if (p.voiceName) this.lang = String(p.voiceName).slice(0, 2).toLowerCase();
        if (!silent) this._state();
    }
    _pad(arr) { const out = (arr || []).slice(0, VOICE_KEYS).map(s => String(s || '')); while (out.length < VOICE_KEYS) out.push(''); return out; }
    getConfig() {
        const c = Object.assign({}, this.cfg);
        for (const k of SET_KINDS) c[k] = { run: this.cfg[k].run.slice(), sp: this.cfg[k].sp.slice() };
        return c;
    }
    _persist() { this.d.onConfig(this.getConfig()); }

    // The contest being worked: { id, contest, title, callsign, sent {field:
    // value}, serialNext }, or null.  Called again whenever the store says the
    // session changed; the serial of a QSO in hand is never taken back by a
    // message that was already on its way (opts.reset: the operator set it).
    setSession(sess, opts) {
        const same = !!(sess && this.session && sess.id === this.session.id);
        const next = Math.max(1, Number(sess && sess.serialNext) || 1);
        this.serialNext = (same && !(opts && opts.reset)) ? Math.max(this.serialNext, next) : next;
        if (!same) { this.serialReserved = false; this.lastLoggedCall = ''; }
        this.session = sess ? { id: sess.id, contest: sess.contest, title: sess.title || '', callsign: String(sess.callsign || '').toUpperCase(),
                                sent: Object.assign({}, sess.sent) } : null;
        this.k = contestById(sess ? sess.contest : 'generic');
        if (!this.k.rst) { this.fields.snt = ''; this.fields.rcvd = ''; }
        else { if (!this.fields.snt) this.fields.snt = this.defaultRst(); if (!this.fields.rcvd) this.fields.rcvd = this.defaultRst(); }
        this._state();
    }
    validExch(text) { return parseExchange(this.k, text).valid; }
    myCall() { return ((this.session && this.session.callsign) || this.d.station.call() || '').toUpperCase(); }
    sentExchange() { return sentExchangeText(this.k, this.session ? this.session.sent : {}); }
    cycleCutNumbers() {
        this.cfg.cutNumbers = CUT_STYLES[(CUT_STYLES.indexOf(this.cfg.cutNumbers) + 1) % CUT_STYLES.length];
        this._persist(); this._state();
        return this.cfg.cutNumbers;
    }

    setMessagesMc(text, kind) {
        kind = kind || this.kind();
        const r = parseMc(text);
        this.cfg[kind].run = r.run; this.cfg[kind].sp = r.sp;
        this._persist(); this._state();
        return r.warnings.concat(this._macroWarnings(kind));
    }
    getMessagesMc(kind) { kind = kind || this.kind(); return formatMc(this.cfg[kind].run, this.cfg[kind].sp); }
    defaultMessagesMc(kind) { return (DEFAULT_SETS[kind || this.kind()] || DEFAULT_SETS.voice)(); }
    _macroWarnings(kind) {
        const w = [];
        const ctx = this._ctx(null, false, kind);
        [['Run', this.cfg[kind].run], ['S&P', this.cfg[kind].sp]].forEach(([set, arr]) => arr.forEach((line, i) => {
            const t = splitMcLine(line).text;
            if (!t) return;
            expandMessage(t, Object.assign({}, ctx, { keyText: (n) => splitMcLine(arr[n - 1]).text }), 0).warnings
                .forEach(x => w.push(set + ' F' + (i + 1) + ': ' + x));
        }));
        return w;
    }

    activeSet(other, kind) { const c = this.cfg[kind || this.kind()]; return (this.running !== !!other) ? c.run : c.sp; }
    keyLabel(n, other, kind) { const m = splitMcLine(this.activeSet(other, kind)[n - 1]); return m.label || ('F' + n); }
    keyText(n, other, kind) { return splitMcLine(this.activeSet(other, kind)[n - 1]).text; }
    // What a key would say right now (button tooltips).
    // The marked voice form of a key (clip groups intact), for prewarming.
    // A message not stored yet, expanded as key text would be (the editor checks it before SAVE).
    markedText(text, other, kind) { kind = kind || this.kind(); return expandMessage(text, this._ctx(null, other, kind)).spoken; }
    keyMarked(n, other, kind) { kind = kind || this.kind(); return expandMessage(this.keyText(n, other, kind), this._ctx(null, other, kind)).spoken; }
    keyPreview(n, other, kind) { kind = kind || this.kind(); const t = expandMessage(this.keyText(n, other, kind), this._ctx(null, other, kind)).spoken; return keyed(kind) ? t : plainSpoken(t, this.lang); }

    // ---- fields ---------------------------------------------------------------
    setField(name, value) {
        if (!(name in this.fields)) return;
        const v = String(value || '');
        const was = this.fields[name];
        this.fields[name] = (name === 'call') ? v.toUpperCase().replace(/\s+/g, '') : (name === 'exch' ? v.toUpperCase() : v);
        if (name === 'call' && this.fields.call !== was) {
            if (this.fields.call) this._cancelRepeat();     // typing a call pauses repeat CQ
            else this._scheduleRepeat();
        }
        this._state();
    }
    setFocus(name) { if (name in this.fields) { this.focus = name; this._state(); } }
    // Space: Call ↔ Exch, filling the report defaults like N1MM.
    space() {
        if (!this.fields.snt) this.fields.snt = this.defaultRst();
        if (!this.fields.rcvd) this.fields.rcvd = this.defaultRst();
        this.focus = (this.focus === 'call') ? 'exch' : 'call';
        this._state();
        return this.focus;
    }

    // ---- state ------------------------------------------------------------------
    _exchState() {
        const e = this.fields.exch.trim();
        // A contest whose other side sends a report and nothing else (ARRL 160
        // from DX) is complete with the box empty, once there is a call.
        if (!e) return (this.fields.call.trim() && (this.running ? this.sentHisCall !== null : this.f4Sent) && this.validExch('')) ? 'valid' : 'empty';
        return this.validExch(e) ? 'valid' : 'invalid';
    }
    isDupe() { const c = this.fields.call.trim(); return !!c && !!this.d.isDupe(c); }

    // The ESM table: what Enter sends from here.
    esmNext() {
        const call = this.fields.call.trim();
        const ex = this._exchState();
        const dupe = this.isDupe();
        const none = { keys: [] };
        if (this.running) {
            if (!call) return { keys: [1] };
            if (dupe && !this.cfg.workDupes && ex !== 'valid') return { keys: [6] };
            if (ex === 'valid') return { keys: [3], log: true, prefixCall: !!(this.sentHisCall && this.sentHisCall !== call) };
            if (ex === 'invalid') return { keys: [8] };
            if (!this.sentHisCall) return { keys: [5, 2], thenFocus: 'exch', markHisCall: true };
            return { keys: [8] };
        }
        if (!call) return none;
        if (dupe && ex !== 'valid') return none;
        if (ex === 'valid') return { keys: [2], log: true };
        if (ex === 'invalid') return { keys: [8] };
        if (this.cfg.bigGun) return this.f4Sent ? { keys: [8] } : { keys: [4], thenFocus: 'exch', markF4: true };
        return (this.focus === 'exch') ? { keys: [8] } : { keys: [4], markF4: true };
    }

    getState() {
        const next = this.cfg.esm ? this.esmNext() : { keys: [] };
        const kind = this.kind();
        return {
            keyer: this.keyerKind(), kind, wpm: this.d.cw.wpm(), cutNumbers: this.cfg.cutNumbers,
            session: this.session ? this.session.id : '', contest: this.k.id, contestName: (this.session && this.session.title) || this.k.name,
            exchHint: exchangeHint(this.k), rst: this.k.rst !== false, myCall: this.myCall(), usesSerial: sendsSerial(this.k, this.session ? this.session.sent : {}),
            running: this.running, esm: this.cfg.esm, repeat: this.repeat, repeatArmed: !!this.repeatTimer,
            rate: this.cfg.rate, sending: this.pumping || this.txOpen || this.cwBusy, queued: this.queue.length,
            highlight: next.keys.length ? next.keys[0] : null, willLog: !!next.log,
            dupe: this.isDupe(), serialNext: this.serialNext, serialReserved: this.serialReserved,
            fields: Object.assign({}, this.fields), focus: this.focus, exchValid: this._exchState() === 'valid',
            lastSent: this.lastSent ? this._itemLabel(this.lastSent) : '',
            kbOpen: this.kb.open, holding: this.holding,
            labels: { run: this.cfg[kind].run.map(splitMcLine).map(m => m.label), sp: this.cfg[kind].sp.map(splitMcLine).map(m => m.label) }
        };
    }
    _state() { this.d.onState(this.getState()); }
    _itemLabel(it) { return it.kind === 'key' ? (it.set === 'run' ? '' : 'S&P ') + 'F' + it.n : 'text'; }

    // ---- sending ------------------------------------------------------------------
    _ctx(item, other, kind) {
        kind = kind || (item ? item.msgKind : this.kind());
        const set = item ? item.set : (((this.running !== !!other)) ? 'run' : 'sp');
        const arr = this.cfg[kind][set];
        return {
            form: kind,
            myCall: this.myCall(),
            hisCall: this.fields.call.trim(),
            callAtQueue: item ? item.callAtQueue : this.fields.call.trim(),
            lastLoggedCall: this.lastLoggedCall,
            serial: () => this._serialForQso(),
            sentExchange: this.sentExchange(), sentParts: sentExchangeParts(this.k, this.session ? this.session.sent : {}), sentRst: this.k.rst === false ? '' : (this.fields.snt || this.defaultRst()),
            grid: this.d.station.grid() || '', numbers: this.cfg.numbers, lang: this.lang, cutNumbers: this.cfg.cutNumbers,
            words: this.words,
            keyText: (n) => splitMcLine(arr[n - 1]).text
        };
    }
    // The words that have a clip of their own (the panel tells us as the
    // library changes): spoken from that clip instead of being spelled.
    setWordClips(list) {
        this.words = new Set(Array.from(list || [], w => String(w).toUpperCase()));
    }
    // '#': this QSO's number (reserved on first use); the previous QSO's when
    // the Call box is empty, as N1MM does: the station just logged asks for
    // the number again.  So right after a contact the exchange still says the
    // number just given while the NR pill shows the next one; that is meant
    // (taken for a stuck serial and changed for an hour, 2026-12-07).
    _serialForQso() {
        if (!this.fields.call.trim()) return Math.max(1, this.serialNext - 1);
        this.serialReserved = true;
        return this.serialNext;
    }

    _enqueue(item) {
        item.callAtQueue = this.fields.call.trim();
        this.queue.push(item);
        // Prefetch the voice: the expansion that is most likely to be the final one.
        if (this.keyerKind() === 'voice') {
            try {
                const pre = this._expand(item);
                if (pre.spoken) this.d.synth(pre.spoken, this.cfg.rate).catch(() => {});
            } catch (e) { /* prefetch only */ }
        }
        this._cancelRepeat();
        this._pump();
        this._state();
    }
    _expand(item) {
        if (item.kind === 'text') {
            const spoken = keyed(item.msgKind) ? String(item.text).toUpperCase() : phoneticize(item.text, { lang: this.lang, numbers: this.cfg.numbers, words: this.words });
            return { spoken, actions: [], warnings: [] };
        }
        const arr = this.cfg[item.msgKind][item.set];                 // the set the key was pressed in
        const text = splitMcLine(arr[item.n - 1]).text;
        const r = expandMessage(text, this._ctx(item), 0);
        if (item.prefixCall) {
            const c = this.fields.call.trim();
            r.spoken = keyed(item.msgKind) ? (c.toUpperCase() + ' ' + r.spoken).trim() : tidySpoken(wordOr(c, this.words, this.lang, () => spellCallsign(c, this.lang, false)) + ' ' + r.spoken);
        }
        return r;
    }

    // Fx.  F1 always switches to Run (N1MM: "Sends CQ and switches to Run mode").
    sendKey(n, opts) {
        opts = opts || {};
        n = Number(n);
        if (!(n >= 1 && n <= VOICE_KEYS)) return false;
        const other = !!opts.otherSet;
        const set = (this.running !== other) ? 'run' : 'sp';
        const msgKind = this.kind();
        const item = { kind: 'key', n, set, msgKind, prefixCall: !!opts.prefixCall };
        if (!this.keyText(n, other, msgKind) && !opts.allowEmpty) { this._state(); return false; }
        this._enqueue(item);
        if (opts.markHisCall) this.sentHisCall = this.fields.call.trim();
        if (opts.markF4) this.f4Sent = true;
        // "F1: sends CQ and switches to Run mode" — the S&P F1 text goes out,
        // then the mode flips; an {S&P} at the end of that message flips back.
        if (n === 1 && !other && !this.running) this.setRun(true);
        return true;
    }
    // Ad-lib text (Ctrl+K box and macros that speak plain text).
    sendText(text) {
        const t = String(text || '').trim();
        if (!t) return false;
        this._enqueue({ kind: 'text', text: t, msgKind: this.kind() });
        return true;
    }

    async _pump() {
        if (this.pumping) return;
        this.pumping = true;
        const gen = this.gen;
        try {
            while (this.queue.length && gen === this.gen) {
                let item = this.queue.shift();
                // Consecutive ad-lib words become one utterance: same order,
                // better prosody.
                if (item.kind === 'text') {
                    const words = [item.text];
                    while (this.queue.length && this.queue[0].kind === 'text') words.push(this.queue.shift().text);
                    item = { kind: 'text', text: words.join(' '), msgKind: item.msgKind };
                }
                const k = this.keyerKind();
                if (!k) { this.d.warn('no keyer for this mode'); continue; }
                if (k !== item.msgKind) { this.d.warn('mode changed, message dropped'); continue; }
                const ex = this._expand(item);
                ex.warnings.forEach(w => this.d.warn(w));
                if (ex.spoken) {
                    if (keyed(k)) {
                        this.cwBusy = true;
                        this._state();
                        try { await this._textKeyer(k).send(ex.spoken); }
                        catch (e) { this.d.warn((k === 'rtty' ? 'RTTY' : 'CW keyer') + ': ' + (e && e.message || e)); }
                        this.cwBusy = false;
                        if (gen !== this.gen) break;
                    } else {
                        let pcm = null;
                        try { pcm = await this.d.synth(ex.spoken, this.cfg.rate); }
                        catch (e) { this.d.warn('speech failed: ' + (e && e.message || e)); }
                        if (gen !== this.gen) break;
                        if (pcm && pcm.length) {
                            if (!this.txOpen) { this.d.tx.begin(); this.txOpen = true; }
                            else await this.d.tx.gap(WORD_GAP_MS);
                            if (gen !== this.gen) break;
                            this._state();
                            await this.d.tx.play(pcm);
                            if (gen !== this.gen) break;
                        }
                    }
                }
                this.lastSent = item;
                for (const a of ex.actions) this._action(a, k);
                this._state();
            }
        } finally {
            if (gen === this.gen) {
                if (this.txOpen && !this.holding) { this.d.tx.end(); this.txOpen = false; }
                this.pumping = false;
                this._scheduleRepeat();
                this._state();
            }
        }
    }
    _action(a, k) {
        switch (a) {
            case 'log': this.logQso(); break;
            case 'wipe': this.wipe(); break;
            case 'run': this.setRun(true); break;
            case 'sp': this.setRun(false); break;
            case 'space': this.space(); break;
            case 'ctrlhome': this.setFocus('call'); break;
            case 'tx':
                if (keyed(k)) this._textKeyer(k).hold();
                else { if (!this.txOpen) { this.d.tx.begin(); this.txOpen = true; } this.d.tx.hold(); }
                this.holding = true;
                break;
        }
    }

    // Esc: everything stops now.
    stop() {
        this.gen++;
        this.queue.length = 0;
        const voiceOn = this.txOpen, cwOn = this.cwBusy;
        const wasOn = voiceOn || cwOn || this.pumping || this.holding;
        this.txOpen = false; this.pumping = false; this.cwBusy = false;
        if (voiceOn || (this.holding && !keyed(this.lastKind))) this.d.tx.stop();
        if (cwOn || (this.holding && keyed(this.lastKind))) this._textKeyer(this.lastKind).stop();
        this.holding = false;
        this.repeat = false; this._cancelRepeat();
        this.kb.text = ''; this.kb.sent = 0;
        this._state();
        return wasOn;
    }

    // Enter.  mods: { alt, ctrl }
    enter(mods) {
        mods = mods || {};
        if (mods.alt && mods.ctrl) return this.logQso({ force: true });
        if (mods.alt) return this.logQso();
        if (!this.cfg.esm) return this.logQso();
        const next = this.esmNext();
        if (!next.keys.length) return false;
        next.keys.forEach((k, i) => this.sendKey(k, {
            prefixCall: next.prefixCall && k === 3,
            markHisCall: next.markHisCall && i === 0,
            markF4: next.markF4 && i === 0,
            allowEmpty: false
        }));
        if (next.thenFocus) this.focus = next.thenFocus;
        if (next.log) this.logQso();
        this._state();
        return true;
    }
    resend() { if (!this.lastSent) return false; const it = Object.assign({}, this.lastSent); this._enqueue(it); return true; }
    // ';' / Insert
    hisCallAndExch() { this.sendKey(5, { markHisCall: true }); this.sendKey(2); this.focus = 'exch'; this._state(); }
    // "'"
    tuAndLog() { const next = this.esmNext(); this.sendKey(3, { prefixCall: !!next.prefixCall }); this.logQso(); }

    // ---- Run / S&P, ESM, repeat, speed ---------------------------------------------
    setRun(on) { on = !!on; if (this.running === on) return; this.running = on; this._state(); }
    toggleRun() { this.setRun(!this.running); return this.running; }
    toggleEsm() { this.cfg.esm = !this.cfg.esm; this._persist(); this._state(); return this.cfg.esm; }
    setRepeatMs(ms) { this.cfg.repeatMs = Math.max(200, Number(ms) || 3000); this._persist(); this._state(); }
    toggleRepeat() {
        this.repeat = !this.repeat;
        if (this.repeat) {
            if (!this.fields.call.trim() && !this.pumping && !this.queue.length) this.sendKey(1);
        } else this._cancelRepeat();
        this._state();
        return this.repeat;
    }
    _scheduleRepeat() {
        this._cancelRepeat();
        if (!this.repeat || this.fields.call.trim() || this.pumping || this.queue.length) return;
        this.repeatTimer = this.d.setTimeout(() => { this.repeatTimer = null; if (this.repeat && !this.fields.call.trim()) this.sendKey(1); }, this.cfg.repeatMs);
    }
    _cancelRepeat() { if (this.repeatTimer) { this.d.clearTimeout(this.repeatTimer); this.repeatTimer = null; } }
    // PgUp / PgDn: voice rate in percent, or the rig's keyer speed in CW.
    rateStep(delta) {
        this.cfg.rate = Math.min(RATE_MAX, Math.max(RATE_MIN, this.cfg.rate + delta));
        this._persist(); this._state();
        return this.cfg.rate;
    }
    wpmStep(delta) { this.d.cw.setWpm(this.d.cw.wpm() + delta); this._state(); return this.d.cw.wpm(); }
    // RTTY has no speed to change (45.45 baud): nothing.
    speedStep(dir, fine) {
        if (this.kind() === 'rtty') return null;
        if (this.kind() === 'cw') return this.wpmStep(dir * (fine ? WPM_FINE : WPM_STEP));
        return this.rateStep(dir * (fine ? RATE_FINE : RATE_STEP));
    }

    // ---- wipe / log -------------------------------------------------------------------
    // Alt+W: wipe; a second Alt+W on blank fields brings the contact back.
    // Ctrl+W (hard): no undo, and a reserved serial number is released.
    wipe(opts) {
        opts = opts || {};
        const blank = !this.fields.call && !this.fields.exch;
        if (blank && !opts.hard && this.undo) {
            this.fields = Object.assign({}, this.undo.fields);
            this.sentHisCall = this.undo.sentHisCall; this.f4Sent = this.undo.f4Sent;
            this.undo = null;
            this._cancelRepeat();
            this._state();
            return 'restored';
        }
        this.undo = opts.hard ? null : { fields: Object.assign({}, this.fields), sentHisCall: this.sentHisCall, f4Sent: this.f4Sent };
        this._resetFields();
        this.sentHisCall = null; this.f4Sent = false; this.focus = 'call';
        if (opts.hard) this.serialReserved = false;
        this._scheduleRepeat();
        this._state();
        return 'wiped';
    }

    logQso(opts) {
        opts = opts || {};
        const call = this.fields.call.trim();
        if (!call) return false;
        const ex = this._exchState();
        if (ex !== 'valid' && !opts.force) {
            if (this.cfg.esm) return false;          // ESM: Enter was a send, not a log
        }
        // The exchange as the contest reads it (zones padded, sections upper
        // case); one that does not parse is logged as typed (Ctrl+Enter).
        const parsed = parseExchange(this.k, this.fields.exch);
        const rst = this.k.rst !== false;
        const entry = { call, rstSent: rst ? (this.fields.snt || this.defaultRst()) : '', rstRcvd: rst ? (this.fields.rcvd || this.defaultRst()) : '',
                        exch: parsed.canonical, fields: parsed.fields, contest: this.k.id };
        if (parsed.valid && parsed.fields.serial) entry.srx = Number(parsed.fields.serial);
        else if (parsed.valid && /^\d+$/.test(parsed.fields.text || '')) entry.srx = Number(parsed.fields.text);   // a generic contest: a number is a serial
        // A contest that sends a serial uses one for every QSO, sent by a key or not.
        const serial = (this.serialReserved || sendsSerial(this.k, this.session ? this.session.sent : {})) ? this.serialNext : 0;
        if (serial) entry.stx = serial;
        entry.sentExch = sentExchangeLogged(this.k, this.session ? this.session.sent : {}, serial);
        this.d.log(entry);
        if (serial) { this.serialNext++; this.serialReserved = false; }
        this.lastLoggedCall = call;
        this.undo = null;
        this._resetFields();
        this.sentHisCall = null; this.f4Sent = false; this.focus = 'call';
        this._scheduleRepeat();
        this._state();
        return true;
    }

    // ---- Ctrl+K ad-lib box (voice: completed words; the CW panel keys characters itself) -----
    kbOpen() { this.kb.open = true; this.kb.text = ''; this.kb.sent = 0; this._state(); }
    kbInput(text) {
        this.kb.text = String(text || '');
        if (this.kb.text.length < this.kb.sent) this.kb.sent = this.kb.text.length;  // edited back: nothing to unsay
        const pending = this.kb.text.slice(this.kb.sent);
        let cut = -1;                                   // up to the last whitespace run
        for (let i = pending.length - 1; i >= 0; i--) if (/\s/.test(pending[i])) { cut = i; break; }
        if (cut < 0) return false;
        const done = pending.slice(0, cut + 1);
        this.kb.sent += done.length;
        return this.sendText(done);
    }
    kbEnter() {
        const rest = this.kb.text.slice(this.kb.sent);
        this.kb.open = false; this.kb.text = ''; this.kb.sent = 0;
        const sent = this.sendText(rest);
        this._state();
        return sent;
    }
    kbClose() { this.kb.open = false; this.kb.text = ''; this.kb.sent = 0; this._state(); }
}
export { ContestKeyer as VoiceKeyer };
