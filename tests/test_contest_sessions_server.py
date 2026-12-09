"""Contest sessions on the server (src/webserver.cpp, /api/v1/contest/sessions).

A session is a contest being worked: which contest, the callsign used in it,
the exchange sent, the next serial number, the Cabrillo header, and a log of
its own (<id>.json + <id>.adi under --contest-dir).  At most one is active;
"" is the station log.  A QSO goes into a session's log over the WebSocket
(`qsoLogged` with `contest: <id>`), is stamped with the session's callsign
and contest id whatever the page sent, never reaches the station log on its
own, and is copied there by POST .../merge.  Runs on the session's wfweb
(default contest dir under the test HOME).
"""

import json
import time

import pytest
import requests

from conftest import ws_connect


def _api(web_port):
    return f"http://127.0.0.1:{web_port + 1}/api/v1"


def _qso(call, hhmmss, **extra):
    q = {"call": call, "date": "20261206", "time": hhmmss, "freq": 1825000, "band": "160M", "mode": "CW",
         "rstSent": "599", "rstRcvd": "599"}
    q.update(extra)
    return q


def _wipe(api):
    requests.put(f"{api}/contest/active", json={"id": ""}, timeout=5)
    for s in requests.get(f"{api}/contest/sessions", timeout=5).json()["sessions"]:
        requests.delete(f"{api}/contest/sessions/{s['id']}", timeout=5)


@pytest.fixture
def api(wfweb_instance):
    _, web_port = wfweb_instance
    a = _api(web_port)
    _wipe(a)
    yield a
    _wipe(a)


def _new(api, **over):
    body = {"contest": "ARRL-160", "title": "ARRL 160 2026", "callsign": "w1aw/1", "sent": {"section": "CT"},
            "cabrillo": {"operator": "SINGLE-OP", "power": "LOW", "soapbox": "line one\nline two"}}
    body.update(over)
    r = requests.post(f"{api}/contest/sessions", json=body, timeout=5)
    assert r.status_code == 201, r.text
    return r.json()["session"]


def _wait_for(ws, kind, timeout=5.0):
    end = time.time() + timeout
    while time.time() < end:
        try:
            raw = ws.recv(timeout=max(0.05, end - time.time()))
        except TimeoutError:
            break
        if isinstance(raw, (bytes, bytearray)):
            continue
        msg = json.loads(raw)
        if msg.get("type") == kind:
            return msg
    pytest.fail(f"no {kind} message within {timeout} s")


def test_session_crud(api):
    empty = requests.get(f"{api}/contest/sessions", timeout=5).json()
    assert empty["sessions"] == [] and empty["active"] == "" and empty["available"] is True

    s = _new(api)
    assert s["id"] and s["contest"] == "ARRL-160" and s["title"] == "ARRL 160 2026"
    assert s["callsign"] == "W1AW/1", "the callsign is upper-cased and keeps its /"
    assert s["sent"] == {"section": "CT"} and s["serialNext"] == 1 and s["count"] == 0 and s["created"]
    assert s["cabrillo"]["soapbox"] == "line one\nline two", "the soapbox keeps its lines"

    listed = requests.get(f"{api}/contest/sessions", timeout=5).json()
    assert [x["id"] for x in listed["sessions"]] == [s["id"]]
    assert requests.get(f"{api}/contest/sessions/{s['id']}", timeout=5).json()["session"] == s

    # An edit merges: fields left out stay.
    r = requests.put(f"{api}/contest/sessions/{s['id']}", json={"callsign": "K1FM", "serialNext": 12}, timeout=5)
    assert r.status_code == 200, r.text
    e = r.json()["session"]
    assert e["callsign"] == "K1FM" and e["serialNext"] == 12 and e["title"] == s["title"] and e["sent"] == s["sent"]

    assert requests.delete(f"{api}/contest/sessions/{s['id']}", timeout=5).status_code == 200
    assert requests.get(f"{api}/contest/sessions/{s['id']}", timeout=5).status_code == 404
    assert requests.get(f"{api}/contest/sessions", timeout=5).json()["sessions"] == []


@pytest.mark.parametrize("body", [
    {},                                              # no contest
    {"contest": "not a contest id"},
    {"contest": 5},
    {"contest": "ARRL-160", "callsign": "W1AW;DROP"},
    {"contest": "ARRL-160", "callsign": 7},
    {"contest": "ARRL-160", "serialNext": "3"},
    {"contest": "ARRL-160", "sent": "CT"},
    {"contest": "ARRL-160", "sent": {"Bad Key": "x"}},
    {"contest": "ARRL-160", "cabrillo": {"power": ["LOW"]}},
])
def test_bad_session_is_refused(api, body):
    r = requests.post(f"{api}/contest/sessions", json=body, timeout=5)
    assert r.status_code == 400 and r.json()["error"], r.text
    assert requests.get(f"{api}/contest/sessions", timeout=5).json()["sessions"] == []


def test_body_and_ids(api):
    r = requests.post(f"{api}/contest/sessions", data="[1,2]", headers={"Content-Type": "application/json"}, timeout=5)
    assert r.status_code == 400
    for bad in ("nosuchsession", "..%2f..%2fetc", "UPPERCASE123", "abc"):
        assert requests.get(f"{api}/contest/sessions/{bad}", timeout=5).status_code == 404, bad
        assert requests.delete(f"{api}/contest/sessions/{bad}", timeout=5).status_code == 404, bad
    s = _new(api)
    assert requests.get(f"{api}/contest/sessions/{s['id']}/nothing", timeout=5).status_code == 404
    assert requests.post(f"{api}/contest/sessions/{s['id']}/log", json={}, timeout=5).status_code == 405


def test_active_session(api, wfweb_instance):
    proc, web_port = wfweb_instance
    a, b = _new(api), _new(api, contest="CQ-WW-CW", title="CQ WW", sent={"cqzone": "5"})
    assert requests.get(f"{api}/contest/active", timeout=5).json() == {"active": ""}
    with ws_connect(web_port, proc) as ws:
        r = requests.put(f"{api}/contest/active", json={"id": a["id"]}, timeout=5)
        assert r.status_code == 200 and r.json() == {"active": a["id"]}
        msg = _wait_for(ws, "contestSessions")
        assert msg["active"] == a["id"] and {x["id"] for x in msg["sessions"]} == {a["id"], b["id"]}
    assert requests.put(f"{api}/contest/active", json={"id": "nosuchsession"}, timeout=5).status_code == 404
    assert requests.put(f"{api}/contest/active", json={"id": 3}, timeout=5).status_code == 400
    assert requests.get(f"{api}/contest/active", timeout=5).json() == {"active": a["id"]}, "a refused switch changes nothing"

    # A fresh page learns it from rigInfo.
    with ws_connect(web_port, proc) as ws:
        info = _wait_for(ws, "rigInfo")
        assert info["contestActive"] == a["id"] and len(info["contestSessions"]) == 2

    # Removing the active session ends the contest.
    assert requests.delete(f"{api}/contest/sessions/{a['id']}", timeout=5).status_code == 200
    assert requests.get(f"{api}/contest/active", timeout=5).json() == {"active": ""}
    requests.put(f"{api}/contest/active", json={"id": b["id"]}, timeout=5)
    assert requests.put(f"{api}/contest/active", json={"id": ""}, timeout=5).json() == {"active": ""}


def test_contest_log_is_its_own(api, wfweb_instance):
    proc, web_port = wfweb_instance
    station = f"{api}/logbook"
    requests.delete(station, timeout=5)
    s = _new(api, contest="CQ-WPX-CW", title="WPX", callsign="AA1A", sent={})
    sid = s["id"]
    with ws_connect(web_port, proc) as ws:
        _wait_for(ws, "rigInfo")
        ws.send(json.dumps({"cmd": "qsoLogged", "contest": sid,
                            "qso": _qso("dl1abc", "010000", stx="1", sentExch="1", exch="33", srx="33",
                                        stationCall="EVIL1", contestId="SOMETHING-ELSE")}))
        added = _wait_for(ws, "contestQsoAdded")
        assert added["contest"] == sid and added["count"] == 1 and added["serialNext"] == 2
        q = added["qso"]
        assert q["call"] == "DL1ABC" and q["stationCall"] == "AA1A", "stamped with the contest's call"
        assert q["contestId"] == "CQ-WPX-CW" and q["sentExch"] == "1" and q["exch"] == "33"

        # The serial sent moves the session's counter past it, never back.
        ws.send(json.dumps({"cmd": "qsoLogged", "contest": sid, "qso": _qso("G4XYZ", "010100", stx="7", sentExch="7", exch="12")}))
        assert _wait_for(ws, "contestQsoAdded")["serialNext"] == 8
        ws.send(json.dumps({"cmd": "qsoLogged", "contest": sid, "qso": _qso("F5ABC", "010200", stx="3", sentExch="3", exch="4")}))
        third = _wait_for(ws, "contestQsoAdded")
        assert third["serialNext"] == 8 and third["count"] == 3

        # A session that does not exist takes nothing.
        ws.send(json.dumps({"cmd": "qsoLogged", "contest": "nosuchsession", "qso": _qso("I1AAA", "010300")}))
        denied = _wait_for(ws, "denied")
        assert denied["cmd"] == "qsoLogged" and denied["need"] == "contest"

        # Edit and delete in the contest log.
        fid = third["qso"]["id"]
        ws.send(json.dumps({"cmd": "updateQso", "contest": sid, "id": fid, "qso": _qso("F5ABD", "010200", stx="3", sentExch="3", exch="5")}))
        upd = _wait_for(ws, "contestQsoUpdated")
        assert upd["contest"] == sid and upd["qso"]["call"] == "F5ABD" and upd["qso"]["exch"] == "5"
        assert upd["qso"]["stationCall"] == "AA1A" and upd["qso"]["contestId"] == "CQ-WPX-CW", "an edit keeps the stamp"
        ws.send(json.dumps({"cmd": "deleteQso", "contest": sid, "id": fid}))
        gone = _wait_for(ws, "contestQsoDeleted")
        assert gone == {"type": "contestQsoDeleted", "contest": sid, "id": fid, "count": 2}

    log = requests.get(f"{api}/contest/sessions/{sid}/log", timeout=5).json()
    assert sorted(e["call"] for e in log["entries"]) == ["DL1ABC", "G4XYZ"]
    assert log["session"]["count"] == 2 and log["session"]["serialNext"] == 8
    assert requests.get(station, timeout=5).json()["total"] == 0, "a contest QSO is not in the station log"

    adif = requests.get(f"{api}/contest/sessions/{sid}/adif", timeout=5).text
    assert adif.count("<EOR>") == 2 and "<CONTEST_ID:9>CQ-WPX-CW" in adif and "<STATION_CALLSIGN:4>AA1A" in adif
    assert adif.count("<EOH>") == 1
    assert "<STX:1>1 <STX_STRING:1>1 <SRX:2>33 <EOR>" in adif, "a numeric exchange is the serial, once"
    assert "<STX:1>7 <STX_STRING:1>7 <SRX_STRING:2>12 <EOR>" in adif

    # The contest of a log with contacts stays; the rest can change.
    r = requests.put(f"{api}/contest/sessions/{sid}", json={"contest": "CQ-WW-CW"}, timeout=5)
    assert r.status_code == 409 and "contacts" in r.json()["error"]
    assert requests.put(f"{api}/contest/sessions/{sid}", json={"title": "WPX CW 2026"}, timeout=5).status_code == 200

    # Copy to the station log: once.
    r = requests.post(f"{api}/contest/sessions/{sid}/merge", timeout=5)
    assert r.status_code == 200 and r.json() == {"added": 2, "skipped": 0}
    listed = requests.get(station, timeout=5).json()
    assert listed["total"] == 2 and {e["stationCall"] for e in listed["entries"]} == {"AA1A"}
    assert requests.post(f"{api}/contest/sessions/{sid}/merge", timeout=5).json() == {"added": 0, "skipped": 2}
    requests.delete(station, timeout=5)


def test_files_and_removal(api, wfweb_instance):
    proc, web_port = wfweb_instance
    s = _new(api)
    sid = s["id"]
    with ws_connect(web_port, proc) as ws:
        _wait_for(ws, "rigInfo")
        ws.send(json.dumps({"cmd": "qsoLogged", "contest": sid, "qso": _qso("K1ZZ", "020000", sentExch="CT", exch="CT")}))
        _wait_for(ws, "contestQsoAdded")
    from pathlib import Path
    info = requests.get(f"{api}/radio/info", timeout=5).json()
    folder = Path(info.get("info", info)["logbookPath"]).parent / "contests"
    assert (folder / f"{sid}.json").is_file() and (folder / f"{sid}.adi").read_text().count("<EOR>") == 1
    assert json.loads((folder / f"{sid}.json").read_text())["callsign"] == "W1AW/1"

    assert requests.delete(f"{api}/contest/sessions/{sid}", timeout=5).status_code == 200
    assert not (folder / f"{sid}.json").exists() and not (folder / f"{sid}.adi").exists()
    kept = list(folder.glob(f"{sid}.adi.*.bak")) + list(folder.glob(f"{sid}*.bak"))
    assert kept and any(p.read_text().count("<EOR>") == 1 for p in kept), "a removed contest's contacts are kept as a .bak"


def test_contest_in_the_server_page(wfweb_7300_instance):
    """The same story as tests/contest_browser.mjs tells on Standalone, on the
    Server build's page: the sessions and logs are the server's files, the
    page learns them from rigInfo and the contest* messages."""
    import os
    import shutil
    import subprocess
    from pathlib import Path
    if not shutil.which("node"):
        pytest.skip("node unavailable")
    script = str(Path(__file__).resolve().parent / "contest_browser.mjs")
    probe = subprocess.run(["node", script, "--probe"], check=False, capture_output=True, text=True, timeout=60)
    if probe.returncode != 0:
        pytest.skip("no playwright-core / Chromium: " + probe.stdout.strip())
    _, web_port = wfweb_7300_instance
    result = subprocess.run(["node", script], check=False, capture_output=True, text=True, timeout=600,
                            env={**os.environ, "WFWEB_CONTEST_URL": f"https://127.0.0.1:{web_port}/"})
    assert result.returncode == 0, result.stdout + result.stderr
