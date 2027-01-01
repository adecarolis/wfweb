"""The Standalone Web Serial connect, once as every rig in rig-caps.js
(tests/serial_connect_sim.mjs, under node), and the audio output TX goes to
(tests/serial_audio_browser.mjs). Never a real radio."""

import shutil
import subprocess
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[1]


def _node(script, *args):
    return subprocess.run(["node", str(ROOT / "tests" / script), *args],
                          check=False, capture_output=True, text=True, timeout=120)


def test_connect_survives_every_rigs_replies():
    if not shutil.which("node"):
        pytest.skip("node unavailable")
    result = _node("serial_connect_sim.mjs")
    assert result.returncode == 0, result.stdout + result.stderr


def test_tx_audio_goes_to_the_rig_we_receive_from():
    if not shutil.which("node"):
        pytest.skip("node unavailable")
    probe = _node("serial_audio_browser.mjs", "--probe")
    if probe.returncode != 0:
        pytest.skip("no playwright-core / Chromium: " + probe.stdout.strip())
    result = _node("serial_audio_browser.mjs")
    assert result.returncode == 0, result.stdout + result.stderr
