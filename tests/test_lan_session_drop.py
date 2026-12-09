"""A LAN rig that drops our CI-V / audio streams gets them back.

On a lossy WLAN an IC-705 gave up on the streams of a running session: it
sent the connection-info packet that says the radio is free ("Busy: 0"), kept
the control channel up, and went silent on CI-V and audio.  The server took no
notice -- the re-request for that case was commented out -- and stayed on its
dead streams for good: the page keyed, logged overs and showed stale values
while nothing reached the rig (2026-11-28, 21:10:11 in the session log).

The mock does the same: it confirms the session as busy when the streams are
requested, later announces the radio free and stops answering the CI-V stream
it had.  The server has to ask for the streams again, and CI-V has to flow.
"""

import struct
import time

import pytest
import requests

from conftest import _find_free_port, _launch_wfweb, _run_on_loop, _stop_wfweb
from mock_radio import _HEADER_SIZE, _PT_ARE_YOU_THERE, MockIcomRadio


class DroppingRadio(MockIcomRadio):
    """MockIcomRadio that reports the session busy / free like a real rig and
    can drop the streams it gave out."""

    def __init__(self):
        super().__init__()
        self.stream_requests = 0
        self._civ_dropped = False
        self._ctrl = None           # (proto, addr, client id) of the control channel

    def _on_packet(self, data, addr, label, proto):
        if label == "civ" and self._civ_dropped:
            # A stream the rig has dropped answers nothing, until a new one
            # is opened on the port: that starts with "are you there".  (The
            # server reuses its local port, so the client id is the same.)
            if len(data) != _HEADER_SIZE or struct.unpack_from("<H", data, 4)[0] != _PT_ARE_YOU_THERE:
                return
            self._civ_dropped = False
        super()._on_packet(data, addr, label, proto)

    def _handle_ctrl(self, data, addr, ptype, sender_id, proto):
        self._ctrl = (proto, addr, sender_id)
        super()._handle_ctrl(data, addr, ptype, sender_id, proto)
        if len(data) == 0x90 and data[0x15] == 0x03:
            self.stream_requests += 1
            proto.send(self._usage_packet(sender_id, busy=True), addr)

    def _usage_packet(self, sender_id, busy):
        pkt = bytearray(self._conninfo_packet(sender_id))
        struct.pack_into("<I", pkt, 0x60, 1 if busy else 0)
        if busy:
            pkt[0x64:0x6C] = b"testhost"
            struct.pack_into("<I", pkt, 0x84, 0x0100007F)
        return bytes(pkt)

    async def drop_streams(self):
        """What the IC-705 did: the radio is free again, the old CI-V stream
        is gone, the control channel stays."""
        proto, addr, client = self._ctrl
        self._civ_dropped = True
        proto.send(self._usage_packet(client, busy=False), addr)


@pytest.fixture
def dropping_server(event_loop, tmp_path):
    radio = DroppingRadio()
    _run_on_loop(event_loop, radio.start())
    proc = None
    try:
        proc, port = _launch_wfweb(radio, event_loop, _find_free_port(), "0x98",
                                   str(tmp_path / "home"))
        yield radio, f"http://127.0.0.1:{port + 1}/api/v1/radio"
    finally:
        if proc is not None:
            _stop_wfweb(proc)
        _run_on_loop(event_loop, radio.stop())


def _wait_frequency(rest, hz, timeout):
    deadline = time.monotonic() + timeout
    seen = None
    while time.monotonic() < deadline:
        try:
            seen = requests.get(f"{rest}/frequency", timeout=2).json().get("hz")
        except (requests.ConnectionError, requests.JSONDecodeError):
            seen = None
        if seen == hz:
            return True, seen
        time.sleep(0.2)
    return False, seen


def test_streams_dropped_by_the_rig_are_requested_again(dropping_server, event_loop):
    radio, rest = dropping_server

    # CI-V is live: a frequency set at the rig shows up.
    radio.set_frequency(7_074_000)
    ok, seen = _wait_frequency(rest, 7_074_000, 15)
    assert ok, f"CI-V never came up: frequency is {seen}"
    assert radio.stream_requests == 1

    _run_on_loop(event_loop, radio.drop_streams())
    radio.set_frequency(3_573_000)

    ok, seen = _wait_frequency(rest, 3_573_000, 20)
    assert radio.stream_requests >= 2, \
        "the rig announced the radio free and the server never asked for its streams again"
    assert ok, f"streams were requested again but CI-V did not resume: frequency is {seen}"
