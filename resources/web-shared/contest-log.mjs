// wfweb contest sessions in the page — shared by both builds.
//
// Contesting is something few operators do here, so nothing of it shows until
// it is asked for.  The way in is the LOG window: its header gets a log
// selector, "Station log" plus one entry per contest session and "New
// contest...".  Choosing a session makes it the ACTIVE one: the LOG window
// then shows that contest's own log (with Cabrillo / ADIF export and a copy
// into the station log) and an ENTRY WINDOW button, the spectrum gets a
// CONTEST tag and the CW bar a CONTEST button, both of which open the Entry
// window (contest-panel.mjs).  Back on "Station log" all of it goes away.
//
// This module owns the store (contest-store.mjs: the server's files on the
// Server build, IndexedDB on Standalone), the selector, the contest log view
// and the session form.  contest-panel.mjs imports `sessions` from here.
//
// What it reads off the host page:
//   send(cmd)                     Server build: the WebSocket command channel
//   contestKeyerPersist           its presence says "Server build"
//   contestMergeStation(entries)  Standalone: copy QSOs into the station log
//   openLogModal(), layoutScopeTags(), qsoMayChange(q), App.callsign.get()
// and what the Server page hands it:
//   window.contestSessionsAdopt(msg)    rigInfo / contestSessions
//   window.contestSessionsMessage(msg)  contestQsoAdded / Updated / Deleted
import { createServerStore, createIdbStore } from '/contest-store.mjs';
import { CONTESTS, FIELDS, contestById, checkSent, exchangeHint } from '/contest-catalog.mjs';
import { toCabrillo, toAdif, CABRILLO_CHOICES } from '/contest-export.mjs';

const $ = (id) => document.getElementById(id);
const host = (name) => (typeof window[name] === 'function' ? window[name] : null);
const esc = (s) => String(s === undefined || s === null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const isServer = typeof window.contestKeyerPersist === 'function';
const shared = () => document.body.classList.contains('shared-on');
const admin = () => !shared() || document.body.classList.contains('access-admin');
const stationCall = () => { try { return (window.App && window.App.callsign && window.App.callsign.get()) || ''; } catch (e) { return ''; } };

// ---- the store ---------------------------------------------------------------
function makeStore() {
    if (isServer) {
        return createServerStore({ send: (cmd) => { const f = host('send'); return f ? f(cmd) : false; } });
    }
    let suffix = '';
    try { const q = new URLSearchParams(location.search); if (q.get('virtual')) suffix = '.v' + (q.get('id') || '1'); } catch (e) { /* no URL */ }
    return createIdbStore({ suffix, mergeStation: (entries) => { const f = host('contestMergeStation'); return f ? f(entries) : { added: 0, skipped: entries.length }; } });
}
export const sessions = makeStore();
window.contestSessions = sessions;                       // benches, the recorder
window.contestSessionsAdopt = (msg) => sessions.adopt(msg);
window.contestSessionsMessage = (msg) => sessions.onMessage(msg);
if (window.pendingContestSessions) { sessions.adopt(window.pendingContestSessions); window.pendingContestSessions = null; }

// The Entry window registers itself here (contest-panel.mjs loads this module).
let entryWindow = null;
export function setEntryWindow(fn) { entryWindow = fn; }
function openEntry() { closeLogWindow(); if (entryWindow) entryWindow(); }
function closeLogWindow() { const m = $('digiLogModal'); if (m) m.classList.remove('visible'); }

// ---- markup --------------------------------------------------------------------
const BAR = `
    <div id="contestLogBar" class="contest-log-bar mode-contest">
        <select id="contestLogSel" class="wf-field" title="Which log: the station log, or a contest's own"></select>
        <span id="contestLogInfo" class="contest-log-info"></span>
        <span class="spacer"></span>
        <button id="contestLogEntryBtn" class="wf-btn active" title="The N1MM-style Entry window for this contest">ENTRY WINDOW</button>
    </div>
    <div id="contestLogMsg" class="contest-log-msg mode-contest" hidden></div>
    <div id="contestLogView" class="contest-log-view mode-contest">
        <div class="contest-log-scroll">
            <div class="contest-log-row header"><span>Date</span><span>UTC</span><span>Call</span><span>Band</span><span>Mode</span><span>Sent</span><span>Received</span><span class="op">Op</span><span></span><span></span></div>
            <div id="contestLogRows"></div>
        </div>
        <div class="contest-log-actions">
            <button id="contestLogCabBtn" class="wf-btn" title="The log as a Cabrillo file, for the contest's robot">CABRILLO</button>
            <button id="contestLogAdifBtn" class="wf-btn" title="The log as an ADIF file">ADIF</button>
            <button id="contestLogMergeBtn" class="wf-btn" title="Copy these contacts into the station log; the ones already there are skipped">COPY TO STATION LOG</button>
            <span class="spacer"></span>
            <button id="contestLogEditBtn" class="wf-btn" title="Contest, callsign, exchange, Cabrillo header">EDIT CONTEST</button>
        </div>
    </div>`;

const FORM = `
    <div id="contestSessionForm" class="contest-editor contest-session-form mode-contest">
        <div class="editor-dialog">
            <div class="editor-title" id="contestSfTitle">New contest</div>
            <div class="editor-row">
                <label style="flex:1">CONTEST <input id="contestSfFind" class="wf-field" placeholder="type to search: 160, wpx, sweepstakes..." autocomplete="off" spellcheck="false" style="flex:1"></label>
            </div>
            <select id="contestSfContest" class="wf-field contest-sf-list" size="7"></select>
            <div class="editor-hint" id="contestSfHint"></div>
            <div class="editor-row">
                <label>NAME <input id="contestSfName" class="wf-field" maxlength="64" size="24" placeholder="ARRL 160 2026"></label>
                <label>CALLSIGN <input id="contestSfCall" class="wf-field" maxlength="16" size="12" autocapitalize="characters" spellcheck="false"></label>
            </div>
            <div class="editor-hint">The callsign is the one this contest is worked under: the Entry window keys it and the contest's log carries it. Nothing else changes call.</div>
            <div class="editor-row" id="contestSfSent"></div>
            <details class="contest-sf-cab">
                <summary>Cabrillo header</summary>
                <div class="editor-row" id="contestSfCab"></div>
                <div class="editor-row">
                    <label>CLUB <input class="wf-field" data-cab="club" maxlength="64" size="18"></label>
                    <label>LOCATION <input class="wf-field" data-cab="location" maxlength="16" size="6" placeholder="CT"></label>
                    <label>GRID <input class="wf-field" data-cab="grid" maxlength="8" size="7"></label>
                    <label>OPERATORS <input class="wf-field" data-cab="operators" maxlength="120" size="18" placeholder="K1FM W1AW"></label>
                </div>
                <div class="editor-row">
                    <label>NAME <input class="wf-field" data-cab="name" maxlength="64" size="18"></label>
                    <label>EMAIL <input class="wf-field" data-cab="email" maxlength="64" size="20"></label>
                    <label id="contestSfCabContestRow">CONTEST NAME <input class="wf-field" data-cab="contest" maxlength="32" size="14" placeholder="as the sponsor asks"></label>
                </div>
                <div class="editor-row">
                    <label style="flex:1">ADDRESS <textarea class="wf-field" data-cab="address" rows="2"></textarea></label>
                    <label style="flex:1">SOAPBOX <textarea class="wf-field" data-cab="soapbox" rows="2"></textarea></label>
                </div>
            </details>
            <div class="editor-warn" id="contestSfWarn"></div>
            <div class="editor-buttons">
                <button id="contestSfSave" class="wf-btn active">SAVE</button>
                <button id="contestSfRemove" class="wf-btn danger">REMOVE</button>
                <button id="contestSfCancel" class="wf-btn">CANCEL</button>
            </div>
        </div>
    </div>`;

// ---- the LOG window ------------------------------------------------------------
const L = { editing: '', confirmDelete: '', showAll: false, msgTimer: null };
const ROWS_SHOWN = 200;

function message(text, kind) {
    const el = $('contestLogMsg'); if (!el) return;
    clearTimeout(L.msgTimer);
    el.textContent = text || '';
    el.hidden = !text;
    el.classList.toggle('warn', kind === 'warn');
    if (text) L.msgTimer = setTimeout(() => { el.hidden = true; }, kind === 'warn' ? 8000 : 4000);
}

function renderSelector() {
    const sel = $('contestLogSel'); if (!sel) return;
    const active = sessions.active();
    let html = '<option value="">Station log</option>';
    for (const s of sessions.sessions())
        html += '<option value="' + esc(s.id) + '">' + esc(s.title || s.contest) + (s.callsign ? ' · ' + esc(s.callsign) : '') + ' (' + (s.count || 0) + ')</option>';
    if (admin() && sessions.available) html += '<option value="+">New contest…</option>';
    sel.innerHTML = html;
    sel.value = active ? active.id : '';
    const modal = $('digiLogModal');
    if (modal) modal.classList.toggle('contest-log-on', !!active);
    $('contestLogEntryBtn').hidden = !active;
    const info = $('contestLogInfo');
    if (active) {
        const k = contestById(active.contest);
        info.textContent = (active.callsign || stationCall() || 'no callsign') + ' · ' + (active.count || 0) + ' QSO' + ((active.count || 0) === 1 ? '' : 's')
            + (k.sent.indexOf('serial') >= 0 ? ' · next nr ' + (active.serialNext || 1) : '');
    } else info.textContent = sessions.sessions().length ? '' : 'contests keep a log of their own';
    $('contestLogEditBtn').hidden = !admin();
    $('contestLogMergeBtn').hidden = !admin();
}

function fmtDate(d) { d = String(d || ''); return d.length === 8 ? d.slice(0, 4) + '-' + d.slice(4, 6) + '-' + d.slice(6, 8) : d; }
function fmtTime(t) { t = String(t || ''); return t.length >= 4 ? t.slice(0, 2) + ':' + t.slice(2, 4) : t; }
function mayChange(q) { const f = host('qsoMayChange'); return f ? !!f(q) : true; }

function rowHtml(q) {
    const sent = [q.rstSent, q.sentExch].filter(Boolean).join(' '), rcvd = [q.rstRcvd, q.exch].filter(Boolean).join(' ');
    const head = '<span>' + esc(fmtDate(q.date)) + '</span><span>' + esc(fmtTime(q.time)) + '</span>';
    if (L.editing === q.id) {
        return '<div class="contest-log-row editing" data-id="' + esc(q.id) + '">' + head
            + '<span><input class="wf-field" data-f="call" value="' + esc(q.call) + '" maxlength="14"></span>'
            + '<span>' + esc(q.band) + '</span><span>' + esc(q.mode) + '</span>'
            + '<span><input class="wf-field" data-f="rstSent" value="' + esc(q.rstSent) + '" maxlength="3" size="3"><input class="wf-field" data-f="sentExch" value="' + esc(q.sentExch) + '" maxlength="32"></span>'
            + '<span><input class="wf-field" data-f="rstRcvd" value="' + esc(q.rstRcvd) + '" maxlength="3" size="3"><input class="wf-field" data-f="exch" value="' + esc(q.exch) + '" maxlength="32"></span>'
            + '<span class="op">' + esc(q.operator || '') + '</span>'
            + '<span><button class="wf-btn sq" data-act="save" title="Save">✓</button></span><span><button class="wf-btn sq" data-act="cancel" title="Cancel">✕</button></span></div>';
    }
    const can = mayChange(q);
    const del = L.confirmDelete === q.id;
    return '<div class="contest-log-row" data-id="' + esc(q.id) + '">' + head
        + '<span class="call">' + esc(q.call) + '</span><span>' + esc(q.band) + '</span><span>' + esc(q.mode) + '</span>'
        + '<span>' + esc(sent) + '</span><span>' + esc(rcvd) + '</span><span class="op">' + esc(q.operator || '') + '</span>'
        + '<span>' + (can ? '<button class="wf-btn sq" data-act="edit" title="Edit">✎</button>' : '') + '</span>'
        + '<span>' + (can ? '<button class="wf-btn sq' + (del ? ' danger' : '') + '" data-act="delete" title="' + (del ? 'Press again to delete' : 'Delete') + '">' + (del ? '!' : '✕') + '</button>' : '') + '</span></div>';
}

function renderRows() {
    const box = $('contestLogRows'); if (!box) return;
    const active = sessions.active();
    if (!active) { box.innerHTML = ''; return; }
    if (!sessions.logLoaded()) { box.innerHTML = '<div class="contest-log-empty">loading…</div>'; return; }
    const log = sessions.log().slice().reverse();          // newest first
    if (!log.length) { box.innerHTML = '<div class="contest-log-empty">No contacts yet. ENTRY WINDOW is where they are made.</div>'; return; }
    const shown = L.showAll ? log : log.slice(0, ROWS_SHOWN);
    let html = shown.map(rowHtml).join('');
    if (shown.length < log.length) html += '<div class="contest-log-empty"><button class="wf-btn" data-act="all">show all ' + log.length + '</button></div>';
    box.innerHTML = html;
    const view = $('contestLogView');
    if (view) view.classList.toggle('has-ops', log.some(q => q.operator));
}

function render() { renderSelector(); renderRows(); renderEntryPoints(); }

function onRowClick(e) {
    const btn = e.target.closest('button[data-act]'); if (!btn) return;
    const act = btn.dataset.act;
    if (act === 'all') { L.showAll = true; renderRows(); return; }
    const row = btn.closest('.contest-log-row'); if (!row) return;
    const id = row.dataset.id, sid = sessions.activeId;
    const q = sessions.log().find(x => x.id === id);
    if (!q) return;
    if (act === 'edit') { L.editing = id; L.confirmDelete = ''; renderRows(); const i = $('contestLogRows').querySelector('.editing input'); if (i) i.focus(); return; }
    if (act === 'cancel') { L.editing = ''; renderRows(); return; }
    if (act === 'save') {
        const next = Object.assign({}, q);
        row.querySelectorAll('input[data-f]').forEach(i => { next[i.dataset.f] = i.value.trim().toUpperCase(); });
        if (!next.call) { message('A contact needs a callsign', 'warn'); return; }
        L.editing = '';
        if (!sessions.updateQso(sid, id, next)) message('Not changed: refused', 'warn');
        renderRows();
        return;
    }
    if (act === 'delete') {
        // Two presses, never a confirm(): a modal dialog stalls the page's audio.
        if (L.confirmDelete !== id) { L.confirmDelete = id; renderRows(); setTimeout(() => { if (L.confirmDelete === id) { L.confirmDelete = ''; renderRows(); } }, 4000); return; }
        L.confirmDelete = '';
        if (!sessions.deleteQso(sid, id)) message('Not deleted: refused', 'warn');
    }
}

function download(name, text, type) {
    const a = document.createElement('a');
    const url = URL.createObjectURL(new Blob([text], { type: type || 'text/plain' }));
    a.href = url; a.download = name;
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 5000);
}
function fileStem(s) {
    return (String(s.callsign || stationCall() || 'log').replace(/[^A-Za-z0-9]+/g, '_') + '-' + String(s.title || s.contest).replace(/[^A-Za-z0-9]+/g, '-')).replace(/-+$/, '');
}
// The session as exported: a session without a call of its own is the station's.
function exportSession(s) { return Object.assign({}, s, { callsign: s.callsign || stationCall() }); }
function version() { const el = document.querySelector('.start-foot'); const m = el && /wfweb\s+v?([0-9][^\s·]*)/i.exec(el.textContent || ''); return m ? m[1] : ''; }

async function onSelect() {
    const sel = $('contestLogSel'), v = sel.value;
    if (v === '+') { sel.value = sessions.activeId || ''; openSessionForm(null); return; }
    try {
        await sessions.setActive(v);
        L.editing = ''; L.confirmDelete = ''; L.showAll = false;
    } catch (e) {
        message('Not switched: ' + (e && e.message || e), 'warn');
    }
    render();
}

function buildLogWindow() {
    const modal = $('digiLogModal');
    if (!modal || $('contestLogBar')) return;
    const title = modal.querySelector('.digi-log-modal-title');
    if (!title) return;
    title.insertAdjacentHTML('afterend', BAR);
    $('contestLogSel').addEventListener('change', onSelect);
    $('contestLogEntryBtn').addEventListener('click', openEntry);
    $('contestLogRows').addEventListener('click', onRowClick);
    $('contestLogEditBtn').addEventListener('click', () => { const s = sessions.active(); if (s) openSessionForm(s.id); });
    $('contestLogCabBtn').addEventListener('click', () => {
        const s = sessions.active(); if (!s) return;
        const k = contestById(s.contest);
        if (!k.cabrillo && !(s.cabrillo && s.cabrillo.contest)) message('No Cabrillo contest name set: EDIT CONTEST > Cabrillo header. The file is written with the session\'s name.', 'warn');
        download(fileStem(s) + '.log', toCabrillo(exportSession(s), sessions.log(), { version: version() }));
    });
    $('contestLogAdifBtn').addEventListener('click', () => {
        const s = sessions.active(); if (!s) return;
        download(fileStem(s) + '.adi', toAdif(exportSession(s), sessions.log(), { version: version() }));
    });
    let mergeArmed = 0;
    $('contestLogMergeBtn').addEventListener('click', async (e) => {
        const s = sessions.active(); if (!s) return;
        const btn = e.currentTarget;
        if (Date.now() - mergeArmed > 4000) {          // two presses, like every other one-way action here
            mergeArmed = Date.now(); btn.textContent = 'COPY ' + (s.count || 0) + ' QSOs? PRESS AGAIN';
            setTimeout(() => { btn.textContent = 'COPY TO STATION LOG'; }, 4000);
            return;
        }
        mergeArmed = 0; btn.textContent = 'COPY TO STATION LOG';
        try {
            const r = await sessions.mergeIntoStationLog(s.id);
            message(r.added + ' copied to the station log' + (r.skipped ? ', ' + r.skipped + ' already there' : '') + (r.note ? '. ' + r.note : ''));
        } catch (err) { message('Not copied: ' + (err && err.message || err), 'warn'); }
    });
}

// ---- the session form ----------------------------------------------------------
const F = { id: '', removeArmed: 0 };
const CAB_SELECTS = [['operator', 'OPERATOR'], ['assisted', 'ASSISTED'], ['band', 'BAND'], ['mode', 'MODE'], ['power', 'POWER'], ['station', 'STATION'], ['transmitter', 'TRANSMITTER']];

function fillContestList(filter, keep) {
    const sel = $('contestSfContest');
    const words = String(filter || '').toLowerCase().split(/\s+/).filter(Boolean);
    const match = (k) => { const hay = (k.id + ' ' + k.name + ' ' + (k.cabrillo || '')).toLowerCase(); return words.every(w => hay.indexOf(w) >= 0); };
    const list = CONTESTS.filter(k => match(k) || k.id === keep);
    sel.innerHTML = list.map(k => '<option value="' + esc(k.id) + '">' + esc(k.name) + (k.template ? '' : ' — ' + esc(k.modes.join(' / '))) + '</option>').join('');
    if (keep && list.some(k => k.id === keep)) sel.value = keep;
    else if (list.length) sel.value = list[0].id;
}
function sentInputs(values) {
    const k = contestById($('contestSfContest').value);
    const box = $('contestSfSent');
    const fields = k.sent.filter(f => f !== 'serial');
    let html = fields.map(f => '<label>SENT ' + esc(FIELDS[f].label.toUpperCase()) + ' <input class="wf-field" data-sent="' + f + '" maxlength="32" size="' + Math.max(5, FIELDS[f].width + 2)
        + '" placeholder="' + esc(FIELDS[f].hint) + '" value="' + esc((values && values[f]) || '') + '" autocapitalize="characters" spellcheck="false"></label>').join('');
    if (k.sent.indexOf('serial') >= 0)
        html += '<label>NEXT SERIAL <input id="contestSfSerial" class="wf-field" type="number" min="1" max="99999" value="' + esc((values && values.__serial) || 1) + '"></label>';
    if (!html) html = '<span class="editor-progress">nothing to send but the report</span>';
    box.innerHTML = html;
    $('contestSfHint').textContent = (k.rst === false ? 'No report. ' : 'Report, then ') + 'you send: ' + (k.sent.map(f => FIELDS[f].label.toLowerCase()).join(' + ') || 'nothing more')
        + '.  You receive: ' + exchangeHint(k) + '.  Dupes: ' + (k.dupe === 'once' ? 'once' : k.dupe === 'band' ? 'once per band' : 'once per band and mode') + '.';
    $('contestSfCabContestRow').hidden = !!k.cabrillo;
}
function currentSent() {
    const out = {};
    document.querySelectorAll('#contestSfSent input[data-sent]').forEach(i => { out[i.dataset.sent] = i.value.trim().toUpperCase(); });
    return out;
}

export function openSessionForm(id) {
    buildForm();
    const s = id ? sessions.session(id) : null;
    F.id = s ? s.id : ''; F.removeArmed = 0;
    $('contestSfTitle').textContent = s ? 'Edit contest' : 'New contest';
    $('contestSfFind').value = '';
    fillContestList('', s ? s.contest : '');
    if (s) $('contestSfContest').value = s.contest;
    $('contestSfContest').disabled = !!(s && s.count > 0);     // the contacts made belong to the contest they were made in
    $('contestSfFind').disabled = $('contestSfContest').disabled;
    $('contestSfName').value = s ? s.title : '';
    $('contestSfCall').value = s ? s.callsign : stationCall();
    sentInputs(s ? Object.assign({ __serial: s.serialNext }, s.sent) : null);
    const cab = (s && s.cabrillo) || {};
    document.querySelectorAll('#contestSessionForm [data-cab]').forEach(el => { el.value = cab[el.dataset.cab] || ''; });
    $('contestSfRemove').hidden = !s;
    $('contestSfRemove').textContent = 'REMOVE';
    $('contestSfWarn').textContent = '';
    $('contestSessionForm').classList.add('visible');
    (s ? $('contestSfName') : $('contestSfFind')).focus();
}
function closeSessionForm() { const f = $('contestSessionForm'); if (f) f.classList.remove('visible'); }

async function saveSessionForm() {
    const warn = $('contestSfWarn');
    const contest = $('contestSfContest').value;
    if (!contest) { warn.textContent = 'Pick a contest.'; return; }
    const k = contestById(contest);
    const sent = currentSent();
    const chk = checkSent(k, sent);
    if (!chk.valid) { warn.textContent = 'Sent exchange: ' + Object.keys(chk.errors).map(f => FIELDS[f].label + ' (' + chk.errors[f] + ')').join(', '); return; }
    const callsign = $('contestSfCall').value.trim().toUpperCase();
    if (callsign && !/^[A-Z0-9/]{3,16}$/.test(callsign)) { warn.textContent = 'Callsign: letters, digits and / only.'; return; }
    const cabrillo = {};
    document.querySelectorAll('#contestSessionForm [data-cab]').forEach(el => { const v = el.value.trim(); if (v) cabrillo[el.dataset.cab] = v; });
    const body = { contest, title: $('contestSfName').value.trim() || (k.name + ' ' + new Date().getUTCFullYear()), callsign, sent: chk.fields, cabrillo };
    const serial = $('contestSfSerial');
    if (serial) body.serialNext = Math.max(1, parseInt(serial.value, 10) || 1);
    warn.textContent = '';
    try {
        if (F.id) {
            const was = sessions.session(F.id);
            if (was && was.count > 0) delete body.contest;
            await sessions.update(F.id, body);
            if (serial && formListeners.onSerialSet) formListeners.onSerialSet(F.id);
        } else {
            const made = await sessions.create(body);
            if (made && made.id) await sessions.setActive(made.id);     // a contest just set up is the one being worked
        }
        closeSessionForm();
        render();
    } catch (e) { warn.textContent = 'Not saved: ' + (e && e.message || e); }
}
// contest-panel.mjs: a serial the operator set in the form replaces the keyer's own count.
export const formListeners = { onSerialSet: null };

function buildForm() {
    if ($('contestSessionForm')) return;
    document.body.insertAdjacentHTML('beforeend', FORM);
    $('contestSfCab').innerHTML = CAB_SELECTS.map(([key, label]) => '<label>' + label + ' <select class="wf-field" data-cab="' + key + '"><option value=""></option>'
        + CABRILLO_CHOICES[key].map(v => '<option>' + v + '</option>').join('') + '</select></label>').join('');
    $('contestSfFind').addEventListener('input', (e) => { fillContestList(e.target.value, ''); sentInputs(currentSent()); });
    $('contestSfFind').addEventListener('keydown', (e) => { if (e.key === 'ArrowDown') { e.preventDefault(); $('contestSfContest').focus(); } });
    $('contestSfContest').addEventListener('change', () => sentInputs(currentSent()));
    $('contestSfSave').addEventListener('click', saveSessionForm);
    $('contestSfCancel').addEventListener('click', closeSessionForm);
    $('contestSfRemove').addEventListener('click', async (e) => {
        if (!F.id) return;
        if (Date.now() - F.removeArmed > 4000) { F.removeArmed = Date.now(); e.currentTarget.textContent = 'REMOVE IT AND ITS LOG? PRESS AGAIN'; return; }
        try { await sessions.remove(F.id); closeSessionForm(); render(); }
        catch (err) { $('contestSfWarn').textContent = 'Not removed: ' + (err && err.message || err); }
    });
    // Keys typed in the form are the form's: the page's shortcuts stay out.
    $('contestSessionForm').addEventListener('keydown', (e) => {
        if (e.key === 'Escape') { e.preventDefault(); closeSessionForm(); }
        else if (e.key === 'Enter' && e.target.tagName !== 'TEXTAREA' && e.target.tagName !== 'BUTTON') { e.preventDefault(); saveSessionForm(); }
        e.stopPropagation();
    });
    $('contestSessionForm').addEventListener('keyup', (e) => e.stopPropagation());
}

// ---- the two ways in while a contest is on: spectrum tag, CW bar button ----------
function renderEntryPoints() {
    const active = sessions.active();
    const tags = $('scopeTags');
    let tag = $('contestTag');
    if (tags && !tag) {
        tag = document.createElement('div');
        tag.id = 'contestTag'; tag.className = 'spectrum-warning contest-tag'; tag.style.display = 'none';
        tag.title = 'A contest is being worked: open its Entry window';
        tag.addEventListener('click', openEntry);
        tags.appendChild(tag);
    }
    if (tag) {
        const was = tag.style.display, text = active ? 'CONTEST · ' + (active.title || active.contest) : '';
        tag.textContent = text;
        tag.style.display = active ? '' : 'none';
        if (was !== tag.style.display) { const f = host('layoutScopeTags'); if (f) f(); }
    }
    const paddle = $('cwPaddleBtn');
    let btn = $('cwContestBtn');
    if (paddle && !btn) {
        btn = document.createElement('button');
        btn.id = 'cwContestBtn'; btn.className = 'wf-btn mode-contest cw-contest-btn'; btn.textContent = 'CONTEST'; btn.hidden = true;
        btn.addEventListener('click', openEntry);
        paddle.insertAdjacentElement('afterend', btn);
    }
    if (btn) { btn.hidden = !active; btn.title = active ? 'Entry window: ' + (active.title || active.contest) : ''; }
    document.body.classList.toggle('contest-on', !!active);
}

function init() {
    buildLogWindow();
    sessions.on(render);
    render();
    // The roles arrive after the page (Shared Station): the admin-only entries follow them.
    let wasAdmin = admin();
    new MutationObserver(() => { if (admin() !== wasAdmin) { wasAdmin = admin(); renderSelector(); renderRows(); } })
        .observe(document.body, { attributes: true, attributeFilter: ['class'] });
}
if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init); else init();
