"""VFO A and B on a Kenwood rig.

FA and FB name the two VFOs, while wfweb asks for the selected and the
unselected one. With VFO B in use, setting the frequency retuned VFO A and the
page said B had moved; and a rig already on B at start-up (or put there from
its front panel) was reported on A. Seen on a TS-590SG.
"""

import os
import subprocess
import time

import pytest
import requests

from conftest import WFWEB_BIN, _find_free_port, _stop_wfweb
from mock_kenwood_radio import KenwoodMockRadio


def _wait(predicate, timeout=10, step=0.2):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if value := predicate():
            return value
        time.sleep(step)
    return predicate()


@pytest.fixture
def ts590(tmp_path):
    if not WFWEB_BIN.exists():
        pytest.skip(f"wfweb binary not found at {WFWEB_BIN}")
    mock = KenwoodMockRadio()
    mock.selected = "B"                 # left on VFO B before wfweb starts
    mock.start()
    port = _find_free_port()
    proc = subprocess.Popen(
        [str(WFWEB_BIN), "-p", str(port), "--serial-port", mock.port_path, "--manufacturer", "1",
         "--no-rigctld", "-l", str(tmp_path / "wfweb.log")],
        stdout=subprocess.DEVNULL, stderr=subprocess.STDOUT,
        env=dict(os.environ, HOME=str(tmp_path), WFWEB_NO_TUI="1"))
    proc.output_path = str(tmp_path / "wfweb.log")
    api = f"http://127.0.0.1:{port + 1}/api/v1/radio"

    def status():
        try:
            r = requests.get(api + "/status", timeout=2)
            return r.json() if r.status_code == 200 else {}
        except (requests.ConnectionError, ValueError):
            return {}

    yield mock, api, status
    _stop_wfweb(proc)
    mock.stop()


def _shows(status, **want):
    return _wait(lambda: all(status().get(k) == v for k, v in want.items()))


def test_vfo_b_is_the_one_that_is_reported_and_tuned(ts590):
    mock, api, status = ts590
    assert _wait(lambda: status().get("frequency"), 30), "the TS-590SG mock never came up"

    # Found on B at start-up.
    assert _shows(status, selectedVfo="B", frequency=7_200_000,
                  vfoAFrequency=14_250_000, vfoBFrequency=7_200_000), status()

    # Tuning moves B, and only B.
    requests.put(api + "/frequency", json={"hz": 7_210_000}, timeout=5).raise_for_status()
    assert _wait(lambda: mock.vfo["B"] == 7_210_000), mock.vfo
    assert mock.vfo["A"] == 14_250_000
    assert _shows(status, frequency=7_210_000, vfoAFrequency=14_250_000, vfoBFrequency=7_210_000), status()

    # Back to A over the API, tune, and B stays where it was.
    requests.put(api + "/vfo", json={"active": "A"}, timeout=5).raise_for_status()
    assert _wait(lambda: mock.selected == "A")
    requests.put(api + "/frequency", json={"hz": 14_260_000}, timeout=5).raise_for_status()
    assert _wait(lambda: mock.vfo["A"] == 14_260_000), mock.vfo
    assert mock.vfo["B"] == 7_210_000
    assert _shows(status, selectedVfo="A", frequency=14_260_000, vfoBFrequency=7_210_000), status()

    # Someone turns to B on the front panel.
    mock.selected = "B"
    assert _shows(status, selectedVfo="B", frequency=7_210_000, vfoAFrequency=14_260_000), status()
