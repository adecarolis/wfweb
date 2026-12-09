// wfweb contest sessions: where a contest's setup and its own log are kept.
//
// A SESSION is one contest being worked:
//   { id, contest (catalogue id), title, callsign, sent {field: value},
//     serialNext, cabrillo {operator, power, club, name, ...}, created, count }
// It owns a log, apart from the station log.  At most one session is ACTIVE:
// the one the Entry window keys for and logs into; '' = the station log.
//
// One interface, two stores (the SSTV gallery pattern):
//   createServerStore(deps)   Server build: files on the server, every browser
//                             sees the same sessions and the same log
//                             (REST /api/v1/contest/sessions, WebSocket
//                             qsoLogged {contest} / contestQsoAdded ...)
//   createIdbStore(deps)      Standalone: IndexedDB `wfweb-contest` in this
//                             browser, BroadcastChannel between its tabs
//
// The store keeps the active session's whole log in memory (a contest log is
// a weekend's contacts) and answers the dupe question from it, by the
// catalogue's rule for that contest.  No DOM; tests/contest_store_sim.mjs
// drives both stores under node with fakes.
//
// A QSO: { id, date 'YYYYMMDD', time 'HHMMSS', call, freq, band, mode, rstSent,
//          rstRcvd, sentExch, exch, stx, srx, stationCall, operator }.

import { contestById, dupeIndex, dupeKey } from './contest-catalog.mjs';

class StoreBase {
    constructor() {
        this.list = [];            // sessions, newest first
        this.activeId = '';
        this.available = true;
        this.qsos = [];            // the active session's log, oldest first
        this.logFor = '';          // which session this.qsos belongs to
        this.dupes = new Set();
        this.listeners = new Set();
        this.loading = null;
    }
    on(fn) { this.listeners.add(fn); return () => this.listeners.delete(fn); }
    _emit(what) { for (const fn of this.listeners) { try { fn(what); } catch (e) { console.error('[contest-store]', e); } } }

    sessions() { return this.list.slice(); }
    session(id) { return this.list.find(s => s.id === id) || null; }
    active() { return this.activeId ? this.session(this.activeId) : null; }
    log() { return this.logFor === this.activeId ? this.qsos : []; }
    logLoaded() { return !this.activeId || this.logFor === this.activeId; }

    isDupe(call, band, mode) {
        const s = this.active();
        if (!s || !call) return false;
        return this.dupes.has(dupeKey(contestById(s.contest), call, band, mode));
    }
    _reindex() {
        const s = this.session(this.logFor);
        this.dupes = s ? dupeIndex(contestById(s.contest), this.qsos) : new Set();
    }
    _sortLog() { this.qsos.sort((a, b) => (String(a.date) + String(a.time)).localeCompare(String(b.date) + String(b.time))); }
    _setLog(id, qsos) {
        this.logFor = id; this.qsos = (qsos || []).slice(); this._sortLog(); this._reindex();
        const s = this.session(id); if (s) s.count = this.qsos.length;
        this._emit('log');
    }
    _setSessions(list, activeId) {
        this.list = (list || []).slice();
        const was = this.activeId;
        this.activeId = this.session(activeId) ? activeId : '';
        if (this.activeId !== was || (this.activeId && this.logFor !== this.activeId)) this._ensureLog();
        else this._reindex();                    // the contest of the active session may have changed
        this._emit('sessions');
    }
    // The active session's log, fetched once per activation.
    _ensureLog() {
        const id = this.activeId;
        if (!id) { this.logFor = ''; this.qsos = []; this.dupes = new Set(); this._emit('log'); return Promise.resolve(); }
        if (this.logFor === id) return Promise.resolve();
        const p = this.loading = this._fetchLog(id).then((qsos) => {
            if (this.loading !== p || this.activeId !== id) return;   // superseded
            this._setLog(id, qsos);
        }).catch((e) => { console.error('[contest-store] log of ' + id + ': ' + (e && e.message || e)); });
        return p;
    }
    // A log that is not the active one (the LOG window looking at an old contest).
    fetchLog(id) { return id === this.logFor ? Promise.resolve(this.qsos.slice()) : this._fetchLog(id); }

    _applyAdded(id, q, serialNext) {
        const s = this.session(id);
        if (s) { if (serialNext) s.serialNext = serialNext; s.count = (s.count || 0) + (this.logFor === id ? 0 : 1); }
        if (this.logFor === id && !this.qsos.some(x => x.id === q.id)) {
            this.qsos.push(q); this._sortLog(); this._reindex();
            if (s) s.count = this.qsos.length;
        }
        this._emit('log');
    }
    _applyUpdated(id, q) {
        if (this.logFor !== id) return;
        const i = this.qsos.findIndex(x => x.id === q.id);
        if (i >= 0) this.qsos[i] = q; else this.qsos.push(q);
        this._sortLog(); this._reindex(); this._emit('log');
    }
    _applyDeleted(id, qsoId) {
        const s = this.session(id);
        if (this.logFor === id) {
            this.qsos = this.qsos.filter(x => x.id !== qsoId); this._reindex();
            if (s) s.count = this.qsos.length;
        } else if (s && s.count) s.count--;
        this._emit('log');
    }
}

// ---------------------------------------------------------------------------
// Server build
// ---------------------------------------------------------------------------
// deps: fetch(url, opts), send(cmd) (the page's WebSocket command channel;
// false = refused, Shared Station).  The page hands what the server pushes to
// adopt() ('rigInfo' / 'contestSessions') and onMessage() (contestQso*).
export function createServerStore(deps) {
    const d = Object.assign({ fetch: (u, o) => fetch(u, o), send: () => false }, deps || {});
    const base = '/api/v1/contest';
    const call = async (method, path, body) => {
        const r = await d.fetch(base + path, { method, headers: body === undefined ? {} : { 'Content-Type': 'application/json' },
                                               body: body === undefined ? undefined : JSON.stringify(body), credentials: 'same-origin' });
        let j = {};
        try { j = await r.json(); } catch (e) { /* an empty or non-JSON answer */ }
        if (!r.ok) throw new Error(j.error || ('HTTP ' + r.status));
        return j;
    };
    const st = new StoreBase();
    st.kind = 'server';
    st._fetchLog = async (id) => (await call('GET', '/sessions/' + id + '/log')).entries || [];
    st.adopt = (msg) => {
        if (!msg) return;
        if (msg.available !== undefined) st.available = !!msg.available;
        st._setSessions(msg.sessions || [], msg.active || '');
    };
    st.onMessage = (msg) => {
        if (!msg) return false;
        if (msg.type === 'contestSessions') { st.adopt(msg); return true; }
        if (msg.type === 'contestQsoAdded') { st._applyAdded(msg.contest, msg.qso, msg.serialNext); return true; }
        if (msg.type === 'contestQsoUpdated') { st._applyUpdated(msg.contest, msg.qso); return true; }
        if (msg.type === 'contestQsoDeleted') { st._applyDeleted(msg.contest, msg.id); return true; }
        return false;
    };
    // The server's contestSessions broadcast is what changes the list here.
    st.create = async (session) => (await call('POST', '/sessions', session)).session;
    st.update = async (id, patch) => (await call('PUT', '/sessions/' + id, patch)).session;
    st.remove = async (id) => { await call('DELETE', '/sessions/' + id); };
    st.setActive = async (id) => { await call('PUT', '/active', { id: id || '' }); };
    st.mergeIntoStationLog = (id) => call('POST', '/sessions/' + id + '/merge', {});
    st.addQso = (qso) => st.activeId ? d.send({ cmd: 'qsoLogged', contest: st.activeId, qso }) !== false : false;
    st.updateQso = (sessionId, id, qso) => d.send({ cmd: 'updateQso', contest: sessionId, id, qso }) !== false;
    st.deleteQso = (sessionId, id) => d.send({ cmd: 'deleteQso', contest: sessionId, id }) !== false;
    return st;
}

// ---------------------------------------------------------------------------
// Standalone
// ---------------------------------------------------------------------------
// deps: indexedDB, localStorage, BroadcastChannel (all optional, for tests),
// mergeStation(entries) -> {added, skipped} (the page's station log),
// myCall() for a session created without one, suffix (virtual rig id).
const DB_NAME = 'wfweb-contest';
function reqP(r) { return new Promise((res, rej) => { r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); }); }
function newId() {
    const c = globalThis.crypto;
    if (c && c.randomUUID) return c.randomUUID();
    return 'q' + Date.now().toString(36) + Math.random().toString(36).slice(2, 10);
}

export function createIdbStore(deps) {
    const d = Object.assign({ indexedDB: globalThis.indexedDB, localStorage: globalThis.localStorage,
                              BroadcastChannel: globalThis.BroadcastChannel, mergeStation: () => ({ added: 0, skipped: 0 }), suffix: '' }, deps || {});
    const st = new StoreBase();
    st.kind = 'idb';
    const ACTIVE_KEY = 'wfContestActive' + (d.suffix || '');
    let dbP = null;
    const db = () => {
        if (dbP) return dbP;
        if (!d.indexedDB) { st.available = false; return (dbP = Promise.reject(new Error('IndexedDB is unavailable in this browser'))); }
        dbP = new Promise((res, rej) => {
            const r = d.indexedDB.open(DB_NAME, 1);
            r.onupgradeneeded = () => {
                const x = r.result;
                if (!x.objectStoreNames.contains('sessions')) x.createObjectStore('sessions', { keyPath: 'id' });
                if (!x.objectStoreNames.contains('qsos')) x.createObjectStore('qsos', { keyPath: 'id' }).createIndex('session', 'session');
            };
            r.onsuccess = () => res(r.result);
            r.onerror = () => { st.available = false; rej(r.error); };
        });
        return dbP;
    };
    const tx = async (stores, mode) => (await db()).transaction(stores, mode);
    const done = (t) => new Promise((res, rej) => { t.oncomplete = () => res(); t.onerror = () => rej(t.error); t.onabort = () => rej(t.error); });

    let chan = null;
    try { if (d.BroadcastChannel) { chan = new d.BroadcastChannel(DB_NAME); chan.onmessage = () => { st.logFor = '\u0000'; reload(); }; } } catch (e) { chan = null; }
    const tell = () => { try { if (chan) chan.postMessage('changed'); } catch (e) { /* closed */ } };

    const readActive = () => { try { return d.localStorage ? (d.localStorage.getItem(ACTIVE_KEY) || '') : ''; } catch (e) { return ''; } };
    const writeActive = (id) => { try { if (d.localStorage) { if (id) d.localStorage.setItem(ACTIVE_KEY, id); else d.localStorage.removeItem(ACTIVE_KEY); } } catch (e) { /* private mode */ } };

    async function reload() {
        const t = await tx(['sessions', 'qsos'], 'readonly');
        const list = await reqP(t.objectStore('sessions').getAll());
        const idx = t.objectStore('qsos').index('session');
        for (const s of list) s.count = await reqP(idx.count(s.id));
        list.sort((a, b) => String(b.created).localeCompare(String(a.created)));
        st._setSessions(list, readActive());
    }
    st.ready = reload().catch((e) => { st.available = false; console.warn('[contest-store] ' + (e && e.message || e)); });

    st._fetchLog = async (id) => {
        const t = await tx(['qsos'], 'readonly');
        const rows = await reqP(t.objectStore('qsos').index('session').getAll(id));
        return rows.map(r => r.qso);
    };
    const putSession = async (s) => {
        const t = await tx(['sessions'], 'readwrite');
        const row = Object.assign({}, s); delete row.count;
        t.objectStore('sessions').put(row);
        await done(t);
    };
    st.create = async (session) => {
        const s = Object.assign({ title: '', callsign: '', sent: {}, cabrillo: {}, serialNext: 1 }, session,
                                { id: newId().replace(/-/g, '').slice(0, 12), created: new Date().toISOString() });
        if (!s.contest) throw new Error('contest: missing');
        if (!s.title) s.title = s.contest;
        s.callsign = String(s.callsign || '').toUpperCase().replace(/[^A-Z0-9/]/g, '');
        await putSession(s);
        await reload(); tell();
        return st.session(s.id);
    };
    st.update = async (id, patch) => {
        const cur = st.session(id);
        if (!cur) throw new Error('No such contest');
        if (patch.contest && patch.contest !== cur.contest && cur.count > 0) throw new Error('This log has contacts: its contest cannot be changed');
        const s = Object.assign({}, cur, patch, { id, created: cur.created });
        if (s.callsign !== undefined) s.callsign = String(s.callsign || '').toUpperCase().replace(/[^A-Z0-9/]/g, '');
        await putSession(s);
        await reload(); tell();
        return st.session(id);
    };
    // Never discards a log: the session is taken off the list, its contacts
    // stay in the database under a "removed" mark.
    st.remove = async (id) => {
        const t = await tx(['sessions'], 'readwrite');
        const s = await reqP(t.objectStore('sessions').get(id));
        t.objectStore('sessions').delete(id);
        await done(t);
        if (s) { try { d.localStorage && d.localStorage.setItem('wfContestRemoved.' + id, JSON.stringify(s)); } catch (e) { /* full */ } }
        if (readActive() === id) writeActive('');
        await reload(); tell();
    };
    st.setActive = async (id) => { writeActive(st.session(id) ? id : ''); st._setSessions(st.list, readActive()); tell(); await st._ensureLog(); };
    st.addQso = (qso) => {
        const id = st.activeId, s = st.active();
        if (!id || !s) return false;
        const q = Object.assign({}, qso, { id: newId(), stationCall: s.callsign || qso.stationCall || '' });
        const n = parseInt(q.stx, 10);
        const serialNext = (n >= (s.serialNext || 1)) ? n + 1 : (s.serialNext || 1);
        // Decided now: _applyAdded below moves s.serialNext before the write runs.
        const row = serialNext !== s.serialNext ? Object.assign({}, s, { serialNext }) : null;
        if (row) delete row.count;
        (async () => {
            const t = await tx(['qsos', 'sessions'], 'readwrite');
            t.objectStore('qsos').put({ id: q.id, session: id, qso: q });
            if (row) t.objectStore('sessions').put(row);
            await done(t); tell();
        })().catch((e) => console.error('[contest-store] QSO not stored: ' + (e && e.message || e)));
        st._applyAdded(id, q, serialNext);
        return true;
    };
    st.updateQso = (sessionId, id, qso) => {
        const old = st.logFor === sessionId ? st.qsos.find(x => x.id === id) : null;
        const q = Object.assign({}, old || {}, qso, { id });
        (async () => { const t = await tx(['qsos'], 'readwrite'); t.objectStore('qsos').put({ id, session: sessionId, qso: q }); await done(t); tell(); })()
            .catch((e) => console.error('[contest-store] QSO not stored: ' + (e && e.message || e)));
        st._applyUpdated(sessionId, q);
        return true;
    };
    st.deleteQso = (sessionId, id) => {
        (async () => { const t = await tx(['qsos'], 'readwrite'); t.objectStore('qsos').delete(id); await done(t); tell(); })()
            .catch((e) => console.error('[contest-store] QSO not removed: ' + (e && e.message || e)));
        st._applyDeleted(sessionId, id);
        return true;
    };
    st.mergeIntoStationLog = async (id) => d.mergeStation(await st.fetchLog(id));
    st.adopt = () => {};
    st.onMessage = () => false;
    return st;
}
