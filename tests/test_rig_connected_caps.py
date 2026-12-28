"""The radio connecting after the page is told what a page that loads later is.

A page that is open before the radio answers gets a `rigInfo` with
`connected: false` and then `rigConnected`, which the server builds apart
from `rigInfo`. What the VFO buttons of the accessible page go by
(`hasVfoSwap`, `hasVfoEqual`, `hasSplit`) was in the first only, so on a
radio without swap or split the buttons the page had hidden came back when
the radio connected, or connected again.

The LAN mock is deaf until a WebSocket client is in, so the client sees the
radio arrive.
"""

import json
import os
import subprocess
import time

import pytest
import requests

from conftest import (WFWEB_BIN, _ensure_loop_thread, _find_free_port, _run_on_loop,
                      _stop_wfweb, _wait_for_rest, wfweb_output_tail, ws_connect)
from mock_radio import MockIcomRadio

VFO_CAPS = ("hasVfoSwap", "hasVfoEqual", "hasSplit")


def _next(ws, kind, timeout):
    """The next JSON message of that type, or None."""
    end = time.monotonic() + timeout
    while time.monotonic() < end:
        try:
            raw = ws.recv(timeout=max(0.1, end - time.monotonic()))
        except TimeoutError:
            return None
        if not isinstance(raw, str):
            continue
        msg = json.loads(raw)
        if msg.get("type") == kind:
            return msg
    return None


def test_rig_connected_says_what_rig_info_says(event_loop, tmp_path):
    if not WFWEB_BIN.exists():
        pytest.skip(f"wfweb binary not found at {WFWEB_BIN}")
    pytest.importorskip("websockets")

    mock = MockIcomRadio(radio_addr=0x94)   # IC-7300: swap, copy and split
    mock.deaf = True
    _run_on_loop(event_loop, mock.start())
    _ensure_loop_thread(event_loop)

    web_port = _find_free_port()
    home = str(tmp_path / "home")
    os.makedirs(home, exist_ok=True)
    log = os.path.join(home, "wfweb.log")
    proc = subprocess.Popen(
        [str(WFWEB_BIN), "-p", str(web_port), "--lan", "127.0.0.1",
         "--lan-control", str(mock.control_port), "--lan-user", "testuser",
         "--lan-pass", "testpass",
         "--rigctld-port", str(_find_free_port()), "-l", log],
        stdout=subprocess.DEVNULL, stderr=subprocess.STDOUT,
        env={**os.environ, "HOME": home})
    proc.output_path = log
    ws = None
    try:
        info_url = f"http://127.0.0.1:{web_port + 1}/api/v1/radio/info"
        assert _wait_for_rest(info_url), "no REST answer\n" + wfweb_output_tail(proc)
        ws = ws_connect(web_port, proc)
        first = _next(ws, "rigInfo", 10)
        assert first is not None and not first.get("connected"), \
            f"the page should be in before the radio: {first}"

        mock.deaf = False
        connected = _next(ws, "rigConnected", 30)
        assert connected is not None, "no rigConnected\n" + wfweb_output_tail(proc)

        info = requests.get(info_url, timeout=5).json()
        info = info.get("info", info)
        for key in VFO_CAPS:
            assert connected.get(key) is True, f"rigConnected {key}: {connected.get(key)!r}"
            assert info.get(key) is True, f"rigInfo {key}: {info.get(key)!r}"
    finally:
        if ws is not None:
            ws.close()
        _stop_wfweb(proc)
        _run_on_loop(event_loop, mock.stop())
