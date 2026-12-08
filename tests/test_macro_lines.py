"""CW / RTTY macro keys as text (resources/web-shared/macro-lines.js).

tests/macro_lines_sim.mjs checks the line format under node: label,message
split at the first comma, no-comma and ,message lines, blank keys, and a
format / parse round trip.
"""

import shutil
import subprocess
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[1]


def test_macro_lines_sim():
    if not shutil.which("node"):
        pytest.skip("node unavailable")
    result = subprocess.run(
        ["node", str(ROOT / "tests" / "macro_lines_sim.mjs")],
        check=False, capture_output=True, text=True,
    )
    assert result.returncode == 0, result.stdout + result.stderr
