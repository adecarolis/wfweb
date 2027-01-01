"""The reporter for hamdv.rfcake.com, the map of Mondrian, NORA and PACE stations.

Its protocol is the FreeDV Reporter's (Socket.IO 4 over a WebSocket,
resources/nora-vocoder/docs/reporting.md), so the server runs the same client
for both, each with its own address, sign-on role and rules.  Nobody is to
try a program against the live maps, so the server under test is given two
services of ours (WFWEB_HAMDV_URL, WFWEB_FREEDV_REPORTER_URL) and what is
checked is what it says to each:

- nothing at all until the operator switches this map on: the FreeDV
  Reporter being on is not consent for it;
- the sign-on, then the frequency with its sideband and a tx_report, which is
  what puts the station on the map; the mode under the map's own name
  (Mondrian and Mondrian Lite are both MONDRIAN1);
- keying and unkeying, a change of frequency, a change of mode, the ping;
- a mode is told to its own service only: RADE V2 never reaches this map and
  Mondrian / NORA never reach the FreeDV Reporter;
- leaving is closing the connection: digital voice off, another service's
  mode, the switch off;
- a refused sign-on is shown to the page and not tried again until the
  station changes; a connection lost is made again with the state resent.

What is heard (rx_report) needs a signal: tests/rade_lan_bench.py --reporter
checks it on the two-rig bench.
"""

import json
import threading
import time

import pytest

from conftest import (_find_free_port, _launch_wfweb, _run_on_loop, _stop_wfweb,
                      ws_connect)
from mock_reporter import MockMap
from test_rade_lan_overs import AudioRadio

pytest.importorskip("websockets")


class Page:
    """A browser's WebSocket: commands out, the messages of interest kept."""

    def __init__(self, port, proc):
        self._cm = ws_connect(port, proc)
        self.ws = self._cm.__enter__()
        self.msgs = []
        self.lock = threading.Lock()
        self._stop = threading.Event()
        self._thread = threading.Thread(target=self._read, daemon=True)
        self._thread.start()

    def _read(self):
        while not self._stop.is_set():
            try:
                raw = self.ws.recv(timeout=0.2)
            except TimeoutError:
                continue
            except Exception:
                return
            if isinstance(raw, str):
                try:
                    msg = json.loads(raw)
                except ValueError:
                    continue
                if msg.get("type") in ("hamdvReporterStatus", "reporterStatus", "freedvStatus", "status"):
                    with self.lock:
                        self.msgs.append(msg)

    def send(self, **cmd):
        self.ws.send(json.dumps(cmd))

    def wait(self, pred, what, timeout=10.0):
        until = time.monotonic() + timeout
        while time.monotonic() < until:
            with self.lock:
                for m in reversed(self.msgs):
                    if pred(m):
                        return m
            time.sleep(0.05)
        with self.lock:
            tail = [m for m in self.msgs if m.get("type") == "hamdvReporterStatus"][-4:]
        raise AssertionError(f"{what}: no such message within {timeout} s; last hamdv statuses {tail}")

    def hamdv(self, state, what, **more):
        def pred(m):
            return (m.get("type") == "hamdvReporterStatus" and m.get("state") == state
                    and all(m.get(k) == v for k, v in more.items()))
        return self.wait(pred, what)

    def dv(self, mode, what):
        return self.wait(lambda m: m.get("type") == "freedvStatus" and m.get("enabled")
                         and m.get("freedvMode") == mode, what)

    def clear(self):
        with self.lock:
            self.msgs.clear()

    def close(self):
        self._stop.set()
        try:
            self._cm.__exit__(None, None, None)
        except Exception:
            pass


@pytest.fixture
def maps():
    hamdv, freedv = MockMap(_find_free_port()), MockMap(_find_free_port())
    yield hamdv, freedv
    hamdv.stop()
    freedv.stop()


@pytest.fixture
def station(event_loop, tmp_path, maps, monkeypatch):
    hamdv, freedv = maps
    # Both, always: a test of ours must never reach a live map.
    monkeypatch.setenv("WFWEB_HAMDV_URL", hamdv.url)
    monkeypatch.setenv("WFWEB_FREEDV_REPORTER_URL", freedv.url)
    radio = AudioRadio()
    _run_on_loop(event_loop, radio.start())
    proc = None
    page = None
    try:
        proc, port = _launch_wfweb(radio, event_loop, _find_free_port(), "0x98",
                                   str(tmp_path / "home"))
        page = Page(port, proc)
        yield page, hamdv, freedv, proc
    finally:
        if page is not None:
            page.close()
        if proc is not None:
            _stop_wfweb(proc)
        _run_on_loop(event_loop, radio.stop())


def _quiet(mock, seconds, what):
    """Nothing connects to this service for a while."""
    n = mock.count()
    time.sleep(seconds)
    assert mock.count() == n, f"{what}: {mock.count() - n} connection(s) were made"


def tx(mode, transmitting):
    return lambda name, data: name == "tx_report" and data == {"mode": mode, "transmitting": transmitting}


def test_the_map_is_told_only_what_the_operator_switched_on(station):
    page, hamdv, freedv, proc = station

    # --- no consent, no report ------------------------------------------
    page.send(cmd="setStationCallsign", callsign="W1AAA", grid="FN42")
    page.send(cmd="setFreeDV", enabled=True, mode="NORAV1")
    page.dv("NORAV1", "NORA V1 is on")
    _quiet(hamdv, 1.5, "NORA V1 on, the map never switched on")

    # The FreeDV Reporter switched on is not this map switched on, and a
    # NORA station is none of the FreeDV Reporter's business.
    page.send(cmd="setReporter", freedvEnabled=True)
    _quiet(hamdv, 1.5, "only the FreeDV Reporter switched on")
    assert freedv.count() == 0, "the FreeDV Reporter was contacted in NORA V1"
    page.send(cmd="setReporter", freedvEnabled=False)

    # --- switched on: the sign-on, then what puts the station on the map --
    page.send(cmd="setReporter", hamdvEnabled=True)
    conn = hamdv.wait_conn(1)
    assert conn["path"] == "/socket.io/?EIO=4&transport=websocket"
    s = conn["signon"]
    assert s["role"] == "report_wo" and s["callsign"] == "W1AAA" and s["grid_square"] == "FN42"
    assert s["rx_only"] is False and s["protocol_version"] == 2 and s["os"]
    assert s["version"].startswith("wfweb "), s["version"]

    i, f = hamdv.wait_event(conn, lambda n, d: n == "freq_change", "the frequency")
    assert isinstance(f["freq"], int) and f["freq"] > 100000, f
    assert f["sideband"] in ("USB", "LSB", ""), f
    hamdv.wait_event(conn, tx("NORAV1", False), "the first tx_report, in NORA V1")
    page.hamdv("connected", "the page is told the station is on the map", enabled=True)
    assert freedv.count() == 0

    # --- the ping --------------------------------------------------------
    conn["ws"].send("2")
    until = time.monotonic() + 5
    while conn["pongs"] == 0 and time.monotonic() < until:
        time.sleep(0.05)
    assert conn["pongs"] == 1, "the ping was not answered"

    # --- the key ---------------------------------------------------------
    page.send(cmd="enableMic", value=True, device="test")
    page.send(cmd="setPTT", value=True)
    hamdv.wait_event(conn, tx("NORAV1", True), "keying")
    page.send(cmd="setPTT", value=False)
    hamdv.wait_event(conn, tx("NORAV1", False), "unkeying", start=i + 2)
    page.send(cmd="enableMic", value=False)

    # --- the dial --------------------------------------------------------
    page.send(cmd="setFrequency", value=14236000)
    hamdv.wait_event(conn, lambda n, d: n == "freq_change" and d["freq"] == 14236000,
                     "the new frequency")

    # --- another mode of this map: said on the same connection -----------
    page.send(cmd="setFreeDV", enabled=True, mode="MONDRIAN")
    hamdv.wait_event(conn, tx("MONDRIAN1", False), "Mondrian, under the map's name")
    page.send(cmd="setFreeDV", enabled=True, mode="MONDRIANLITE")
    page.dv("MONDRIANLITE", "Mondrian Lite is on")
    page.send(cmd="setFreeDV", enabled=True, mode="NORAV2")
    hamdv.wait_event(conn, tx("NORAV2", False), "NORA V2")
    page.send(cmd="setFreeDV", enabled=True, mode="PACEV1")
    hamdv.wait_event(conn, tx("PACEV1", False), "PACE V1")
    with hamdv.lock:
        modes = [d["mode"] for n, d in conn["events"] if n == "tx_report"]
    assert set(modes) == {"NORAV1", "MONDRIAN1", "NORAV2", "PACEV1"}, modes
    assert conn["open"] and hamdv.count() == 1, "the mode change dropped the connection"

    # --- a FreeDV mode: off this map, and not told to it -------------------
    before = len(conn["events"])
    page.send(cmd="setFreeDV", enabled=True, mode="RADEV2")
    hamdv.wait_closed(conn, "RADE V2 on")
    assert len(conn["events"]) == before, f"RADE V2 was told to hamdv: {conn['events'][before:]}"
    page.hamdv("waiting", "the page says the map waits for one of its modes")
    assert freedv.count() == 0, "the FreeDV Reporter was contacted without being switched on"

    # The FreeDV Reporter, switched on, gets RADE V2 and nothing of the rest.
    page.send(cmd="setReporter", freedvEnabled=True, hamdvEnabled=True)
    fconn = freedv.wait_conn(1)
    assert fconn["signon"]["role"] == "report" and fconn["signon"]["callsign"] == "W1AAA"
    freedv.wait_event(fconn, tx("RADEV2", False), "RADE V2 at the FreeDV Reporter")
    assert hamdv.count() == 1

    # --- back to NORA: the two change places -------------------------------
    page.send(cmd="setFreeDV", enabled=True, mode="NORAV1")
    conn2 = hamdv.wait_conn(2)
    hamdv.wait_event(conn2, tx("NORAV1", False), "NORA V1 again")
    freedv.wait_closed(fconn, "NORA V1 on")
    with freedv.lock:
        fmodes = {d["mode"] for n, d in fconn["events"] if n in ("tx_report", "rx_report")}
    assert fmodes == {"RADEV2"}, f"the FreeDV Reporter was told {fmodes}"

    # --- a connection lost is made again, with the state -------------------
    conn2["ws"].close()
    conn3 = hamdv.wait_conn(3, timeout=15)
    hamdv.wait_event(conn3, lambda n, d: n == "freq_change" and d["freq"] == 14236000,
                     "the frequency after the reconnect")
    hamdv.wait_event(conn3, tx("NORAV1", False), "the tx_report after the reconnect")

    # --- the switch off, and digital voice off -----------------------------
    page.send(cmd="setReporter", freedvEnabled=True, hamdvEnabled=False)
    hamdv.wait_closed(conn3, "the map switched off")
    page.hamdv("disconnected", "the page is told", enabled=False)
    page.send(cmd="setReporter", freedvEnabled=False, hamdvEnabled=True)
    conn4 = hamdv.wait_conn(4)
    page.send(cmd="setFreeDV", enabled=False)
    hamdv.wait_closed(conn4, "digital voice off")
    _quiet(hamdv, 3.0, "digital voice off")


def test_a_station_the_map_will_not_take(station):
    page, hamdv, freedv, proc = station

    # No locator: nothing is sent, and the page says what is missing.
    page.send(cmd="setReporter", hamdvEnabled=True)
    page.send(cmd="setFreeDV", enabled=True, mode="MONDRIAN")
    page.dv("MONDRIAN", "Mondrian is on")
    m = page.wait(lambda m: m.get("type") == "hamdvReporterStatus" and m.get("refused"),
                  "the page is told a callsign and a locator are needed")
    assert "locator" in m["refused"], m
    _quiet(hamdv, 1.5, "no callsign, no locator")

    # The map's own refusal: shown, and not tried again.
    hamdv.refuse = "a callsign needs a digit"
    page.clear()
    page.send(cmd="setStationCallsign", callsign="NODIGIT", grid="FN42")
    conn = hamdv.wait_conn(1)
    assert conn["signon"]["callsign"] == "NODIGIT"
    m = page.wait(lambda m: m.get("type") == "hamdvReporterStatus" and m.get("state") == "error"
                  and m.get("refused"), "the page is told the sign-on was refused")
    assert m["refused"] == "a callsign needs a digit", m
    _quiet(hamdv, 5.0, "after a refusal (the reconnect would come after 2 s)")

    # Another callsign is another sign-on.
    hamdv.refuse = None
    page.send(cmd="setStationCallsign", callsign="W1AAA", grid="FN42")
    conn2 = hamdv.wait_conn(2)
    assert conn2["signon"]["callsign"] == "W1AAA"
    hamdv.wait_event(conn2, tx("MONDRIAN1", False), "the tx_report of the station that was let in")
    page.hamdv("connected", "the page says so")
    assert freedv.count() == 0
