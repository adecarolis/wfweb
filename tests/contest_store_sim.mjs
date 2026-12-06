// The contest session stores (resources/web-shared/contest-store.mjs) under
// node: the Server store against a small imitation of the server's REST and
// WebSocket contract, the Standalone store against an in-memory IndexedDB.
// Run by tests/test_contest_keyer.py.

import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const { createServerStore, createIdbStore } = await import(path.join(here, '../resources/web-shared/contest-store.mjs'));

let failures = 0;
function check(cond, what) { if (!cond) { failures++; console.log('FAIL ' + what); } else console.log('ok   ' + what); }
const tick = (ms) => new Promise(r => setTimeout(r, ms || 5));
const qso = (call, time, extra) => Object.assign({ call, date: '20261206', time, freq: 1825000, band: '160M', mode: 'CW', rstSent: '599', rstRcvd: '599' }, extra);

// ---- an imitation of the server ------------------------------------------------
function fakeServer() {
    const srv = { sessions: new Map(), logs: new Map(), active: '', stores: [], station: [], n: 0 };
    const json = (s) => Object.assign({}, s, { count: (srv.logs.get(s.id) || []).length });
    const list = () => ({ type: 'contestSessions', sessions: [...srv.sessions.values()].map(json).reverse(), active: srv.active, available: true });
    const push = (msg) => { for (const st of srv.stores) setTimeout(() => st.onMessage(JSON.parse(JSON.stringify(msg))), 1); };
    srv.fetch = async (url, o) => {
        const method = (o && o.method) || 'GET', body = o && o.body ? JSON.parse(o.body) : {};
        const p = url.replace('/api/v1/contest', '');
        const answer = (status, j) => ({ ok: status < 400, status, json: async () => j });
        if (p === '/active' && method === 'PUT') { srv.active = srv.sessions.has(body.id) ? body.id : ''; push(list()); return answer(200, { active: srv.active }); }
        if (p === '/sessions' && method === 'POST') {
            if (!body.contest) return answer(400, { error: 'contest: missing' });
            const s = Object.assign({ title: body.contest, callsign: '', sent: {}, cabrillo: {}, serialNext: 1 }, body, { id: 'sess' + String(++srv.n).padStart(4, '0') + 'ab', created: new Date(Date.now() + srv.n).toISOString() });
            srv.sessions.set(s.id, s); srv.logs.set(s.id, []); push(list());
            return answer(201, { session: json(s) });
        }
        const m = /^\/sessions\/([a-z0-9]+)(\/log|\/merge)?$/.exec(p);
        if (!m || !srv.sessions.has(m[1])) return answer(404, { error: 'No such contest' });
        const s = srv.sessions.get(m[1]), log = srv.logs.get(m[1]);
        if (m[2] === '/log') return answer(200, { session: json(s), entries: log.slice() });
        if (m[2] === '/merge') { const added = log.filter(q => !srv.station.some(x => x.id === q.id)); srv.station.push(...added); return answer(200, { added: added.length, skipped: log.length - added.length }); }
        if (method === 'PUT') {
            if (body.contest && body.contest !== s.contest && log.length) return answer(409, { error: 'This log has contacts: its contest cannot be changed' });
            Object.assign(s, body); push(list()); return answer(200, { session: json(s) });
        }
        if (method === 'DELETE') { srv.sessions.delete(m[1]); if (srv.active === m[1]) srv.active = ''; push(list()); return answer(200, {}); }
        return answer(405, { error: 'Method not allowed' });
    };
    srv.send = (cmd) => {
        const s = srv.sessions.get(cmd.contest), log = srv.logs.get(cmd.contest);
        if (!s) return true;
        if (cmd.cmd === 'qsoLogged') {
            const q = Object.assign({}, cmd.qso, { id: 'q' + (++srv.n), stationCall: s.callsign });
            log.push(q);
            const n = parseInt(q.stx, 10); if (n >= s.serialNext) s.serialNext = n + 1;
            push({ type: 'contestQsoAdded', contest: s.id, qso: q, count: log.length, serialNext: s.serialNext });
        } else if (cmd.cmd === 'updateQso') {
            const i = log.findIndex(x => x.id === cmd.id); if (i < 0) return true;
            log[i] = Object.assign({}, log[i], cmd.qso, { id: cmd.id, stationCall: s.callsign });
            push({ type: 'contestQsoUpdated', contest: s.id, qso: log[i] });
        } else if (cmd.cmd === 'deleteQso') {
            const i = log.findIndex(x => x.id === cmd.id); if (i < 0) return true;
            log.splice(i, 1);
            push({ type: 'contestQsoDeleted', contest: s.id, id: cmd.id, count: log.length });
        }
        return true;
    };
    srv.store = () => { const st = createServerStore({ fetch: srv.fetch, send: srv.send }); srv.stores.push(st); st.adopt(list()); return st; };
    return srv;
}

// ---- an in-memory IndexedDB: just what the store uses ------------------------------
function fakeIndexedDB() {
    const dbs = new Map();
    const request = (fn) => { const r = {}; queueMicrotask(() => { try { r.result = fn(); r.onsuccess && r.onsuccess(); } catch (e) { r.error = e; r.onerror && r.onerror(); } }); return r; };
    const clone = (v) => v === undefined ? undefined : JSON.parse(JSON.stringify(v));
    return {
        open(name) {
            const r = {};
            queueMicrotask(() => {
                let data = dbs.get(name);
                const fresh = !data;
                if (fresh) { data = { stores: new Map() }; dbs.set(name, data); }
                const db = {
                    objectStoreNames: { contains: (n) => data.stores.has(n) },
                    createObjectStore(n, o) { const s = { keyPath: o.keyPath, rows: new Map(), indexes: {} }; data.stores.set(n, s);
                                              return { createIndex: (iname, key) => { s.indexes[iname] = key; } }; },
                    transaction(names) {
                        const t = {};
                        let pending = 0, closed = false;
                        const settle = () => { if (!pending && !closed) { closed = true; setTimeout(() => t.oncomplete && t.oncomplete(), 0); } };
                        const req = (fn) => { pending++; const q = request(fn); const s = q.onsuccess; queueMicrotask(() => queueMicrotask(() => { pending--; settle(); })); return q; };
                        t.objectStore = (n) => {
                            const s = data.stores.get(n);
                            return {
                                put: (row) => req(() => { s.rows.set(row[s.keyPath], clone(row)); }),
                                get: (k) => req(() => clone(s.rows.get(k))),
                                delete: (k) => req(() => { s.rows.delete(k); }),
                                getAll: () => req(() => [...s.rows.values()].map(clone)),
                                index: (iname) => ({
                                    getAll: (v) => req(() => [...s.rows.values()].filter(x => x[s.indexes[iname]] === v).map(clone)),
                                    count: (v) => req(() => [...s.rows.values()].filter(x => x[s.indexes[iname]] === v).length)
                                })
                            };
                        };
                        setTimeout(settle, 0);
                        return t;
                    }
                };
                r.result = db;
                if (fresh && r.onupgradeneeded) r.onupgradeneeded();
                r.onsuccess && r.onsuccess();
            });
            return r;
        }
    };
}
function fakeStorage() { const m = new Map(); return { getItem: (k) => m.has(k) ? m.get(k) : null, setItem: (k, v) => m.set(k, String(v)), removeItem: (k) => m.delete(k) }; }
function fakeChannels() {
    const all = new Set();
    return class { constructor() { all.add(this); } postMessage(m) { for (const c of all) if (c !== this && c.onmessage) setTimeout(() => c.onmessage({ data: m }), 1); } };
}

// ---- the same story on both stores ---------------------------------------------
async function story(name, make) {
    console.log('--- ' + name);
    const a = await make(), b = await make();
    const events = [];
    a.on((what) => events.push(what));
    check(a.sessions().length === 0 && a.active() === null && a.log().length === 0, 'empty at first');

    const s = await a.create({ contest: 'ARRL-160', title: 'ARRL 160', callsign: 'w1aw/1', sent: { section: 'CT' } });
    await tick(20);
    check(s && s.id && a.sessions().length === 1 && a.session(s.id).callsign.toUpperCase() === 'W1AW/1', 'a session is created');
    check(b.sessions().length === 1, 'and the other page sees it');
    const z = await a.create({ contest: 'CQ-WPX-CW', title: 'WPX', callsign: 'AA1A' });
    await tick(20);
    check(a.sessions().length === 2 && a.sessions()[0].id === z.id, 'newest first');
    check(a.addQso(qso('K1ZZ', '010000')) === false, 'no active session: nothing is logged here');

    await a.setActive(s.id); await tick(20);
    check(a.active() && a.active().id === s.id && a.logLoaded() && b.active() && b.active().id === s.id, 'active in both pages');
    check(events.indexOf('sessions') >= 0, 'listeners are told');

    check(a.addQso(qso('k1zz', '010000', { sentExch: 'CT', exch: 'EMA' })) === true, 'a QSO goes in');
    await tick(20);
    check(a.log().length === 1 && a.log()[0].stationCall.toUpperCase() === 'W1AW/1' && a.active().count === 1, 'in the log, under the contest call');
    check(b.log().length === 1, 'the other page has it too');
    check(a.isDupe('K1ZZ', '160M', 'CW') && a.isDupe('k1zz', '160M', 'USB') && !a.isDupe('K1ZZ', '80M', 'CW') && !a.isDupe('K1ZY', '160M', 'CW'),
          'dupes by the contest rule (ARRL 160: once per band)');
    a.addQso(qso('W1XX', '005900', { sentExch: 'CT', exch: 'NH' })); await tick(20);
    check(a.log().map(q => q.call).join() === 'W1XX,K1ZZ' || a.log().map(q => q.call.toUpperCase()).join() === 'W1XX,K1ZZ', 'the log is in time order');

    const id = a.log()[1].id;
    a.updateQso(s.id, id, qso('K1ZY', '010000', { sentExch: 'CT', exch: 'EMA' })); await tick(20);
    check(a.isDupe('K1ZY', '160M', 'CW') && !a.isDupe('K1ZZ', '160M', 'CW') && b.log().some(q => q.call === 'K1ZY'), 'an edit moves the dupe with it');
    a.deleteQso(s.id, id); await tick(20);
    check(a.log().length === 1 && !a.isDupe('K1ZY', '160M', 'CW') && a.active().count === 1 && b.log().length === 1, 'a delete takes it out');

    // The other session: a serial contest, dupes by band and mode there.
    await a.setActive(z.id); await tick(20);
    check(a.log().length === 0 && !a.isDupe('W1XX', '160M', 'CW'), 'another contest has its own log and its own dupes');
    a.addQso(qso('DL1ABC', '020000', { stx: 1, sentExch: '1', exch: '33', band: '20M', freq: 14030000 })); await tick(20);
    a.addQso(qso('G4XYZ', '020100', { stx: 7, sentExch: '7', exch: '12', band: '20M', freq: 14030000 })); await tick(20);
    check(a.active().serialNext === 8 && b.session(z.id).serialNext === 8, 'the next serial follows the ones logged');
    check((await a.fetchLog(s.id)).length === 1 && (await a.fetchLog(z.id)).length === 2, 'a log that is not the active one can be read');

    let refused = '';
    try { await a.update(z.id, { contest: 'CQ-WW-CW' }); } catch (e) { refused = e.message; }
    check(/contacts/.test(refused), 'the contest of a log with contacts is not changed');
    await a.update(z.id, { title: 'WPX CW', serialNext: 20 }); await tick(20);
    check(a.session(z.id).title === 'WPX CW' && a.active().serialNext === 20 && a.log().length === 2, 'the rest is: ' + a.session(z.id).title);

    const merged = await a.mergeIntoStationLog(z.id);
    check(merged.added === 2 && merged.skipped === 0, 'copied to the station log');
    check((await a.mergeIntoStationLog(z.id)).added === 0, 'once');

    await a.setActive(''); await tick(20);
    check(a.active() === null && a.log().length === 0 && !a.isDupe('DL1ABC', '20M', 'CW') && b.active() === null, 'back to the station log');
    await a.remove(s.id); await tick(20);
    check(a.sessions().length === 1 && b.sessions().length === 1, 'a session removed is gone from the list');
    return { a, b, z };
}

{
    const srv = fakeServer();
    await story('server store', async () => srv.store());
    const late = srv.store(); await tick(20);
    check(late.sessions().length === 1 && late.kind === 'server', 'a page that connects later adopts what rigInfo carries');
}
{
    const idb = fakeIndexedDB(), ls = fakeStorage(), BC = fakeChannels(), station = [];
    const mergeStation = (entries) => { const added = entries.filter(q => !station.some(x => x.id === q.id)); station.push(...added); return { added: added.length, skipped: entries.length - added.length }; };
    const make = async () => { const st = createIdbStore({ indexedDB: idb, localStorage: ls, BroadcastChannel: BC, mergeStation }); await st.ready; return st; };
    const { z } = await story('IndexedDB store', make);
    // A reload: everything is still there.
    const again = await make();
    check(again.sessions().length === 1 && again.sessions()[0].id === z.id && again.sessions()[0].count === 2 && again.sessions()[0].serialNext === 20,
          'a reload finds the session, its count and its serial');
    await again.setActive(z.id); await tick(20);
    check(again.log().length === 2 && again.isDupe('G4XYZ', '20M', 'CW') && !again.isDupe('G4XYZ', '15M', 'CW'), 'and its log, with its dupes');
    const none = createIdbStore({ indexedDB: null, localStorage: ls, BroadcastChannel: null });
    await none.ready;
    check(none.available === false && none.sessions().length === 0, 'no IndexedDB: unavailable, not broken');
}

console.log(failures ? `\n${failures} check(s) FAILED` : '\nall checks passed');
process.exit(failures ? 1 : 0);
