"""RADE over LAN: the pacer's delay does not grow from over to over (#167).

The page keeps the mic streaming across overs.  With RADE V1 the modem
encoded all of it, so the LAN pacer (modemLanTxQueue in webserver.cpp) never
ran dry and its clock never restarted: at every PTT-off the end-of-over
frame went into it on top of the voice and, the drain being real time,
stayed there.  Each over started a frame later than the one before, and
after six or so the backlog cap began dropping audio -- garbled, delayed
speech on the receiver.

The modem now encodes the microphone only while the key is down (DvModem
beginOver / endOver) and the pacer is emptied at every unkey.  The delayed
unkey is sized from what the pacer still holds ("unkey in N ms" = pending +
cushion + the end-of-over signal + 150), so the log line measures the
backlog at every PTT-off.  With the mic on throughout, five overs must all
see about the same delay, and the tail must be the mode's: RADE V2's
end-of-over frame is 120 ms, sent with 10 ms of silence behind it.
"""

import json
import math
import re
import struct
import threading
import time

import pytest

from conftest import (_find_free_port, _launch_wfweb, _run_on_loop, _stop_wfweb,
                      ws_connect)
from mock_radio import (_HEADER_SIZE, _PT_ARE_YOU_THERE, _PT_I_AM_HERE,
                        MockIcomRadio)

RATE = 48000
FRAME = 128            # samples per mic frame, as the page's worklet sends
OVERS = 5
EOO_MS = 130


class AudioRadio(MockIcomRadio):
    """MockIcomRadio that also answers on the audio port, so the server sets
    up its LAN TX audio path."""

    def _on_packet(self, data, addr, label, proto):
        super()._on_packet(data, addr, label, proto)
        if label == "audio" and len(data) == _HEADER_SIZE:
            if struct.unpack_from("<H", data, 4)[0] == _PT_ARE_YOU_THERE:
                sender = struct.unpack_from("<I", data, 8)[0]
                proto.send(self._ctrl_pkt(_PT_I_AM_HERE, 0, sender), addr)


@pytest.fixture
def lan_server(event_loop, tmp_path):
    radio = AudioRadio()
    _run_on_loop(event_loop, radio.start())
    proc = None
    try:
        proc, port = _launch_wfweb(radio, event_loop, _find_free_port(), "0x98",
                                   str(tmp_path / "home"))
        yield proc, port
    finally:
        if proc is not None:
            _stop_wfweb(proc)
        _run_on_loop(event_loop, radio.stop())


def _unkey_delays(proc):
    with open(proc.output_path, encoding="utf-8", errors="replace") as f:
        text = f.read()
    return ([int(m) for m in re.findall(r"unkey in (\d+) ms", text)],
            [int(m) for m in re.findall(r"end-of-over queued \( (\d+) ms \)", text)],
            text.count("dropping the oldest audio"),
            re.findall(r"LAN modem TX - [\d.]+ s sent in \d+ slices, encoder ran dry \d+ time\(s\), "
                       r"longest tick gap (\d+) ms, at most (\d+) ms behind the clock, (\d+) slow tick\(s\)",
                       text))


def test_mic_left_on_across_overs_keeps_the_delay(lan_server):
    proc, port = lan_server
    # What the mic carries does not matter to the pacer: a 375 Hz tone, one
    # period per frame, so every frame is the same bytes.
    tone = struct.pack(f"<{FRAME}h", *(int(0.3 * 32767 * math.sin(2 * math.pi * i / FRAME))
                                       for i in range(FRAME)))

    with ws_connect(port, proc) as ws:
        stop = threading.Event()

        def drain():            # the server talks a lot; keep the socket read
            while not stop.is_set():
                try:
                    ws.recv(timeout=0.2)
                except TimeoutError:
                    continue
                except Exception:
                    return

        reader = threading.Thread(target=drain, daemon=True)
        reader.start()
        ws.send(json.dumps({"cmd": "setFreeDV", "enabled": True, "mode": "RADEV2"}))
        time.sleep(1.0)
        ws.send(json.dumps({"cmd": "enableMic", "value": True, "device": "test"}))

        start = time.monotonic()
        seq = 0

        def stream(seconds):
            nonlocal seq
            until = time.monotonic() + seconds
            while time.monotonic() < until:
                ws.send(struct.pack("<BBHH", 0x03, 0, seq & 0xFFFF, 0) + tone)
                seq += 1
                d = start + seq * FRAME / RATE - time.monotonic()
                if d > 0:
                    time.sleep(d)

        stream(1.0)
        for _ in range(OVERS):
            ws.send(json.dumps({"cmd": "setPTT", "value": True}))
            stream(2.0)
            ws.send(json.dumps({"cmd": "setPTT", "value": False}))
            stream(2.0)         # covers the delayed unkey, mic still on
        ws.send(json.dumps({"cmd": "enableMic", "value": False}))
        time.sleep(0.5)
        stop.set()

    delays, tails, drops, pacer = _unkey_delays(proc)
    assert len(delays) == OVERS, f"expected {OVERS} RADE unkeys, log has {delays}"
    assert tails == [EOO_MS] * OVERS, f"end-of-over signal of each over, ms: {tails}"
    # Within an over the backlog moves by up to a modem frame (40 ms); the
    # bug added a whole end-of-over frame per over, four of them by the fifth.
    assert max(delays) - min(delays) < 2 * EOO_MS, \
        f"the pacer's delay grows from over to over: unkey delays {delays} ms"
    assert drops == 0, f"the pacer dropped audio {drops} time(s); unkey delays {delays} ms"
    # Each over ends with the pacer's own timing (#167), what a report from
    # a slow machine is read by.  Values are the runner's, so not asserted.
    # The mic going off adds none: nothing is encoded between overs.
    assert len(pacer) == OVERS, f"expected {OVERS} pacer summaries with timing, got {pacer}"
