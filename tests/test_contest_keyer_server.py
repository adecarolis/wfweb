"""Server side of the contest keyer: one configuration for every browser.

Persisted under [Contest] in the settings file, served and merged over REST
(``/api/v1/contest/keyer``), merged from the browser with ``setContestKeyer``
over the WebSocket and pushed to every client as ``contestKeyerChanged``;
``rigInfo`` carries it.  The logbook part: a QSO logged with a contest
exchange (``stx`` / ``srx`` / ``exch``) comes back in the ADIF as ``STX``,
``SRX`` and ``SRX_STRING``.
"""

import json

import pytest
import requests

from conftest import ws_connect as _ws_connect


KEYS = ["voice", "cw", "rtty", "cutNumbers", "voiceName",
        "voiceUrl", "rate", "esm", "bigGun", "workDupes", "clips", "repeatMs", "numbers"]

EMPTY_SET = {"run": [""] * 12, "sp": [""] * 12}

DEFAULTS = {"voice": EMPTY_SET, "cw": EMPTY_SET, "rtty": EMPTY_SET,
            "cutNumbers": "none", "voiceName": "en_US-lessac-low", "voiceUrl": "",
            "rate": 100, "esm": True, "bigGun": False, "workDupes": True, "clips": True, "repeatMs": 3000,
            "numbers": "digits"}


def _url(rest_url):
    return rest_url.removesuffix("/radio") + "/contest/keyer"


def _get(rest_url):
    r = requests.get(_url(rest_url), timeout=5)
    assert r.status_code == 200
    return r.json()["keyer"]


def _put(rest_url, body):
    r = requests.put(_url(rest_url), json=body, timeout=5)
    assert r.status_code == 200
    return r.json()["keyer"]


def _recv_type(ws, wanted, tries=40):
    """Skip the status / meter stream until a message of the wanted type."""
    for _ in range(tries):
        msg = ws.recv(timeout=5)
        if isinstance(msg, bytes):
            continue
        obj = json.loads(msg)
        if obj.get("type") == wanted:
            return obj
    pytest.fail(f"no {wanted} message received")


def test_contest_keyer_defaults_and_shape(rest_url):
    # The test server's settings file outlives one pytest run (HOME is
    # /tmp/wfweb-test), so the shape is checked on whatever is stored and
    # the defaults by writing them back: an empty voice name / contest /
    # cut-number style falls back to the server's default.
    k = _get(rest_url)
    assert sorted(k) == sorted(KEYS)
    for group in ("voice", "cw", "rtty"):
        assert sorted(k[group]) == ["run", "sp"]
        assert len(k[group]["run"]) == 12 and len(k[group]["sp"]) == 12
        assert all(isinstance(m, str) for m in k[group]["run"] + k[group]["sp"])
    assert isinstance(k["repeatMs"], int) and k["repeatMs"] >= 500
    assert "serialNext" not in k and "contest" not in k, "the contest itself is a session, not the keyer's"
    for key in ("esm", "bigGun", "workDupes"):
        assert isinstance(k[key], bool), key

    k = _put(rest_url, {**DEFAULTS, "voiceName": "", "cutNumbers": ""})
    assert k == DEFAULTS
    assert _get(rest_url) == DEFAULTS


def test_contest_keyer_put_get_round_trip(rest_url):
    voice_run = ["F1 Cq,CQ contest {MYCALL} {MYCALL} contest", "F2 Exch,{EXCH}", "F3 Tu,thanks {MYCALL}"]
    cw_sp = ["", "F2 Exch,5NN {EXCH}", "", "F4 Mycall,{MYCALL}"]
    body = {"voice": {"run": voice_run, "sp": ["", "F2 Exch,{EXCH}"]},
            "cw": {"sp": cw_sp},
            "cutNumbers": "tn",
            "voiceName": "en_GB-alan-medium", "voiceUrl": "https://example.test/voices/",
            "rate": 110, "esm": False, "bigGun": True, "workDupes": False, "clips": False, "repeatMs": 2500,
            "numbers": "natural"}
    _put(rest_url, DEFAULTS)
    k = _put(rest_url, {"keyer": body})
    assert k["voice"]["run"] == voice_run + [""] * 9           # padded to twelve entries
    assert k["voice"]["sp"] == ["", "F2 Exch,{EXCH}"] + [""] * 10
    assert k["cw"]["sp"] == cw_sp + [""] * 8
    assert k["cw"]["run"] == [""] * 12                         # not in the body: kept
    assert k["cutNumbers"] == "TN"                             # style is upper-cased
    for key in KEYS:
        if key not in ("voice", "cw", "rtty", "cutNumbers"):
            assert k[key] == body[key], key
    assert _get(rest_url) == k

    # A partial PUT merges: only the keys sent change, and a partial message
    # set replaces only the arrays it carries.
    k2 = _put(rest_url, {"repeatMs": 4000, "numbers": "bogus", "cutNumbers": "x",
                         "cw": {"run": ["F1 Cq,CQ TEST {MYCALL}"]}})
    assert k2["repeatMs"] == 4000
    assert k2["numbers"] == "digits" and k2["cutNumbers"] == "none"   # unknown styles fall back
    assert k2["cw"]["run"] == ["F1 Cq,CQ TEST {MYCALL}"] + [""] * 11
    assert k2["cw"]["sp"] == k["cw"]["sp"] and k2["voice"] == k["voice"]
    assert k2["voiceName"] == "en_GB-alan-medium" and k2["rate"] == 110

    # Out-of-range numbers are clamped, wrong types ignored.
    k3 = _put(rest_url, {"serialNext": 5, "rate": 10000, "esm": "yes", "voice": "nonsense"})
    assert "serialNext" not in k3 and k3["rate"] == 400 and k3["esm"] is False
    assert k3["voice"] == k2["voice"]

    info = requests.get(rest_url + "/info", timeout=5).json()
    info = info.get("info", info)
    assert info["contestKeyer"] == k3


def test_contest_keyer_ws_set_broadcasts(wfweb_instance, rest_url):
    pytest.importorskip("websockets")
    _, web_port = wfweb_instance

    listener = _ws_connect(web_port)
    editor = _ws_connect(web_port)
    try:
        # rigInfo carries the configuration on connect.
        info = _recv_type(listener, "rigInfo")
        assert "contestKeyer" in info and len(info["contestKeyer"]["voice"]["run"]) == 12

        before = _get(rest_url)
        editor.send(json.dumps({"cmd": "setContestKeyer",
                                "keyer": {"rate": 100 if before["rate"] != 100 else 120,
                                          "voice": {"sp": ["F1 Mycall,{MYCALL}"]}}}))
        changed = _recv_type(listener, "contestKeyerChanged")
        k = changed["keyer"]
        assert k["rate"] != before["rate"]
        assert k["voice"]["sp"][0] == "F1 Mycall,{MYCALL}" and len(k["voice"]["sp"]) == 12
        assert k["voice"]["run"] == before["voice"]["run"]   # untouched arrays kept
        assert k["cw"] == before["cw"]
        assert _get(rest_url) == k                           # and persisted
    finally:
        listener.close()
        editor.close()


def test_contest_keyer_survives_in_settings_file(rest_url):
    """The configuration is in the settings file, not in memory only."""
    import configparser
    from pathlib import Path

    marker = "F4 Mycall,{MYCALL} persisted"
    cw_marker = "F7 Agn,AGN?"
    rtty_marker = "F2 Exch,{SENTRST} {EXCH} {EXCH}"
    _put(rest_url, {"voice": {"run": [""] * 3 + [marker]}, "cw": {"sp": [""] * 6 + [cw_marker]},
                    "rtty": {"run": ["", rtty_marker]},
                    "repeatMs": 12300, "cutNumbers": "ATN"})
    # The test server runs with HOME=/tmp/wfweb-test (conftest) and the default
    # settings location: under XDG_CONFIG_HOME when that is set (GitHub's
    # runners set it), else under HOME.  macOS keeps the default settings in a
    # property list, not an .ini file: the REST round trip above is its check.
    import os, sys
    if sys.platform == "darwin":
        pytest.skip("default settings are a property list on macOS")
    roots = [Path("/tmp/wfweb-test")]
    if os.environ.get("XDG_CONFIG_HOME"):
        roots.insert(0, Path(os.environ["XDG_CONFIG_HOME"]) / "wfweb")
    files = [p for r in roots if r.is_dir() for p in r.rglob("*.conf")
             if marker in p.read_text(errors="replace")]
    assert files, f"no settings file with the stored message under {roots}"
    cfg = configparser.RawConfigParser(strict=False)
    cfg.optionxform = str
    cfg.read(files[0])
    assert cfg.get("Contest", "VoiceRun4").strip('"') == marker
    assert cfg.get("Contest", "CwSP7").strip('"') == cw_marker
    assert cfg.get("Contest", "RttyRun2").strip('"') == rtty_marker
    assert cfg.get("Contest", "RepeatMs") == "12300"
    assert cfg.get("Contest", "CutNumbers") == "ATN"
    assert cfg.get("Contest", "Voice")


def test_qso_exchange_fields_in_adif(rest_url):
    base = rest_url.removesuffix("/radio") + "/logbook"
    qso = {"date": "20261024", "time": "180000", "call": "W1AW", "freq": 14250000, "band": "20M",
           "mode": "SSB", "rstSent": "59", "rstRcvd": "59", "stx": 42, "srx": 7, "exch": "CT"}
    created = requests.post(base, json=qso, timeout=5)
    assert created.status_code == 202
    entry = created.json()
    assert entry["stx"] == "42" and entry["srx"] == "7" and entry["exch"] == "CT"

    adif = requests.get(f"{base}/adif", timeout=5).text
    rec = [r for r in adif.split("<EOR>") if entry["id"] in r][0]
    assert "<STX:2>42" in rec and "<SRX:1>7" in rec and "<SRX_STRING:2>CT" in rec

    # A text-only exchange: no SRX, the text in SRX_STRING; reload through GET keeps it.
    created = requests.post(base, json={**qso, "time": "180100", "stx": "003", "srx": "", "exch": "Bob NH"}, timeout=5)
    e2 = created.json()
    got = requests.get(f"{base}/{e2['id']}", timeout=5)
    if got.status_code == 200:
        assert got.json()["exch"] == "Bob NH" and "srx" not in got.json()
    adif = requests.get(f"{base}/adif", timeout=5).text
    rec = [r for r in adif.split("<EOR>") if e2["id"] in r][0]
    assert "<STX:3>003" in rec and "<SRX_STRING:6>Bob NH" in rec and "<SRX:" not in rec

    # The keyer logs a numeric exchange as both srx and exch: SRX only, no
    # duplicate SRX_STRING, and exch reads back from SRX.
    created = requests.post(base, json={**qso, "time": "180200", "srx": 12, "exch": "12"}, timeout=5)
    e3 = created.json()
    adif = requests.get(f"{base}/adif", timeout=5).text
    rec = [r for r in adif.split("<EOR>") if e3["id"] in r][0]
    assert "<SRX:2>12" in rec and "SRX_STRING" not in rec

    for e in (entry, e2, e3):
        requests.delete(f"{base}/{e['id']}", timeout=5)
