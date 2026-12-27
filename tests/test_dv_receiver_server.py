"""The receiver of RADE V2 on the Server build: setDvReceiver.

The modem is one for every browser, so the choice is the station's.  Two
pages on one server (LAN mock radio): what one chooses both are told, with
RADE V2 on (the modem changes over while it runs) and off; the choice is
still there after a restart; a receiver whose weights cannot be written
leaves the one before in use, or the mode off, and says why, never the other
receiver in its place.  Who may choose is in test_access_roles.py, the
decoding in test_rade2rx.py.
"""

import json
import sys
import threading
import time

import pytest

from conftest import (PROJECT_ROOT, _find_free_port, _launch_wfweb, _run_on_loop,
                      _stop_wfweb, ws_connect)
from test_rade_lan_overs import AudioRadio

pytest.importorskip("websockets")


class Page:
    def __init__(self, port, proc):
        self._cm = ws_connect(port, proc)
        self.ws = self._cm.__enter__()
        self.msgs, self.lock = [], threading.Lock()
        self.stop = False
        threading.Thread(target=self._read, daemon=True).start()

    def _read(self):
        while not self.stop:
            try:
                raw = self.ws.recv(timeout=0.2)
            except TimeoutError:
                continue
            except Exception:
                return
            if isinstance(raw, str):
                m = json.loads(raw)
                if m.get("type") in ("dvReceiver", "freedvStatus", "rigInfo", "status"):
                    with self.lock:
                        self.msgs.append(m)

    def send(self, **cmd):
        self.ws.send(json.dumps(cmd))

    def mark(self):
        with self.lock:
            return len(self.msgs)

    def wait(self, pred, what, since=0, timeout=10.0):
        until = time.monotonic() + timeout
        while time.monotonic() < until:
            with self.lock:
                for m in self.msgs[since:]:
                    if pred(m):
                        return m
            time.sleep(0.03)
        with self.lock:
            seen = [m for m in self.msgs[since:] if m["type"] in ("dvReceiver", "freedvStatus")]
        raise AssertionError(f"{what}: not within {timeout} s; seen {seen[-6:]}")

    def receiver(self, name, since, what, **more):
        """The answer: in use, nothing pending."""
        return self.wait(lambda m: m["type"] == "dvReceiver" and m["dvReceiver"] == name and "pending" not in m
                         and all(m.get(k) == v for k, v in more.items()), what, since)

    def dv(self, on, since, what):
        return self.wait(lambda m: m["type"] == "freedvStatus" and m["enabled"] is on, what, since)

    def close(self):
        self.stop = True
        try:
            self._cm.__exit__(None, None, None)
        except Exception:
            pass


class Station:
    def __init__(self, radio, loop, home):
        self.radio, self.loop, self.home = radio, loop, home
        self.pages, self.proc = [], None

    def start(self):
        self.proc, self.port = _launch_wfweb(self.radio, self.loop, _find_free_port(), "0x98", str(self.home))

    def page(self):
        p = Page(self.port, self.proc)
        self.pages.append(p)
        return p

    def stop(self):
        for p in self.pages:
            p.close()
        self.pages = []
        if self.proc:
            _stop_wfweb(self.proc)
        self.proc = None

    def log(self):
        return (self.home / "wfweb.log").read_text(errors="replace")


@pytest.fixture
def station(event_loop, tmp_path, monkeypatch):
    if not (PROJECT_ROOT / "resources" / "rade2-rx" / "voice.bin").exists():
        pytest.skip("resources/rade2-rx not checked out")
    # Its own settings and cache, and no temporary directory to fall back
    # on: the weights have one place to go, which a test can take away.
    nowhere = tmp_path / "nowhere"
    nowhere.write_text("")
    monkeypatch.setenv("XDG_CONFIG_HOME", str(tmp_path / "config"))
    monkeypatch.setenv("XDG_CACHE_HOME", str(tmp_path / "cache"))
    monkeypatch.setenv("TMPDIR", str(nowhere))
    radio = AudioRadio()
    _run_on_loop(event_loop, radio.start())
    st = Station(radio, event_loop, tmp_path / "home")
    st.cache = tmp_path / "cache"
    try:
        st.start()
        yield st
    finally:
        st.stop()
        _run_on_loop(event_loop, radio.stop())


def first_word(page):
    return page.wait(lambda m: m["type"] == "rigInfo" and "dvReceiver" in m, "rigInfo with the receiver")["dvReceiver"]


def test_the_choice_is_the_stations(station):
    a, b = station.page(), station.page()
    assert first_word(a) == first_word(b) == "rade2rx", "RADE2-RX is the default"
    k = b.mark()
    a.send(cmd="setDvReceiver", value="original")
    b.receiver("original", k, "the original chosen")

    # --- RADE V2 off: chosen, told to both, nothing loaded ------------------
    n, k = a.mark(), b.mark()
    a.send(cmd="setDvReceiver", value="rade2rx")
    a.receiver("rade2rx", n, "the page that chose")
    b.receiver("rade2rx", k, "the other page")
    assert not list(station.cache.rglob("rade2rx.bin")), "the weights are written when the receiver starts"
    n, k = a.mark(), b.mark()
    b.send(cmd="setDvReceiver", value="no-such-receiver")
    b.receiver("rade2rx", k, "an unknown name changes nothing")

    # --- on: the receiver chosen starts --------------------------------------
    n, k = a.mark(), b.mark()
    a.send(cmd="setFreeDV", enabled=True, mode="RADEV2")
    b.dv(True, k, "RADE V2 on")
    until = time.monotonic() + 10
    # Logged once the receiver chosen is open.
    while "DV: RADEV2 ready" not in station.log() and time.monotonic() < until:
        time.sleep(0.05)
    assert "DV: RADEV2 ready" in station.log(), "RADE2-RX did not start"
    # XDG_CACHE_HOME moves the cache directory on Linux only.
    if sys.platform.startswith("linux"):
        assert list(station.cache.rglob("rade2rx.bin")), "the weights are not where the receiver found them"

    # --- changed while it runs, from the other page ---------------------------
    for name in ("original", "rade2rx"):
        n, k = a.mark(), b.mark()
        b.send(cmd="setDvReceiver", value=name)
        a.wait(lambda m: m["type"] == "dvReceiver" and m.get("pending") == name, "asked for", n)
        a.receiver(name, n, "in use")
        b.receiver(name, k, "in use, the page that chose")
        assert f"DV: RADEV2 receiver: {name}" in station.log()

    # --- during an over it waits for the unkey: starting a receiver holds up
    # the thread that makes the signal.  Of two the last counts.
    a.send(cmd="enableMic", value=True, device="test")
    a.send(cmd="setPTT", value=True)
    time.sleep(0.5)
    n, k = a.mark(), b.mark()
    a.send(cmd="setDvReceiver", value="original")
    a.wait(lambda m: m["type"] == "dvReceiver" and m.get("pending") == "original", "asked for in the over", n)
    b.send(cmd="setDvReceiver", value="rade2rx")
    b.send(cmd="setDvReceiver", value="original")
    time.sleep(0.8)
    with b.lock:
        told = [m for m in b.msgs[k:] if m["type"] == "dvReceiver"]
    assert told and all("pending" in m and m["dvReceiver"] == "rade2rx" for m in told), told
    k = b.mark()
    a.send(cmd="setPTT", value=False)
    b.receiver("original", k, "in use once the over has ended")
    a.send(cmd="enableMic", value=False)
    k = b.mark()
    b.send(cmd="setDvReceiver", value="rade2rx")
    b.receiver("rade2rx", k, "and back")

    # A page that comes later is told as it connects.
    c = station.page()
    assert first_word(c) == "rade2rx"

    # --- remembered -------------------------------------------------------------
    time.sleep(0.3)
    station.stop()
    station.start()
    assert first_word(station.page()) == "rade2rx", "the choice did not survive a restart"


@pytest.mark.skipif(not sys.platform.startswith("linux"), reason="the cache directory is moved with XDG_CACHE_HOME (Linux)")
def test_weights_that_cannot_be_had(station):
    # A file where the cache directory should be.
    station.cache.write_text("")
    a, b = station.page(), station.page()
    first_word(b)
    k = b.mark()
    a.send(cmd="setDvReceiver", value="original")
    b.receiver("original", k, "the original chosen")

    # While the original receives: it goes on, and both pages are told why.
    k = b.mark()
    a.send(cmd="setFreeDV", enabled=True, mode="RADEV2")
    b.dv(True, k, "RADE V2 on with the original")
    n, k = a.mark(), b.mark()
    a.send(cmd="setDvReceiver", value="rade2rx")
    for page, since in ((a, n), (b, k)):
        m = page.wait(lambda m: m["type"] == "dvReceiver" and "error" in m, "the reason", since)
        assert m["dvReceiver"] == "original" and "pending" not in m, m
        assert "RADE2-RX" in m["error"] and "rade2rx.bin" in m["error"], m
    k = b.mark()
    a.send(cmd="setFreeDV", enabled=False)
    b.dv(False, k, "off")

    # Chosen while off: the mode does not start, and nothing takes its place.
    k = b.mark()
    a.send(cmd="setDvReceiver", value="rade2rx")
    b.receiver("rade2rx", k, "chosen")
    k = b.mark()
    a.send(cmd="setFreeDV", enabled=True, mode="RADEV2")
    m = b.wait(lambda m: m["type"] == "freedvStatus" and not m["enabled"] and "error" in m, "off with the reason", k)
    assert "RADE2-RX" in m["error"], m
    with b.lock:
        assert not any(m["type"] == "dvReceiver" for m in b.msgs[k:]), "the receiver was changed behind the page's back"

    # The place is there again: it starts.
    station.cache.unlink()
    k = b.mark()
    a.send(cmd="setFreeDV", enabled=True, mode="RADEV2")
    b.dv(True, k, "RADE V2 on")
    time.sleep(1.0)
    with b.lock:
        assert not any("error" in m for m in b.msgs[k:]), b.msgs[k:]
    assert list(station.cache.rglob("rade2rx.bin"))
