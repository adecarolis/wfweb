"""The Standalone Web Serial connect, once as every rig in rig-caps.js
(tests/serial_connect_sim.mjs, under node, never a real radio)."""

import shutil
import subprocess
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[1]


def test_connect_survives_every_rigs_replies():
    if not shutil.which("node"):
        pytest.skip("node unavailable")
    result = subprocess.run(["node", str(ROOT / "tests" / "serial_connect_sim.mjs")],
                            check=False, capture_output=True, text=True, timeout=120)
    assert result.returncode == 0, result.stdout + result.stderr
