"""The digital voice line's gauges: what they say for given numbers
(tests/dv_gauges_sim.mjs), and that the server page carries them."""
import pathlib
import shutil
import subprocess

import pytest

ROOT = pathlib.Path(__file__).resolve().parents[1]


def test_what_the_gauges_say():
    if not shutil.which("node"):
        pytest.skip("node unavailable")
    subprocess.run(["node", str(ROOT / "tests/dv_gauges_sim.mjs")], check=True, timeout=60)


def test_the_module_is_served():
    assert "web-shared/dv-gauges.js" in (ROOT / "resources/web.qrc").read_text()
    assert "dv-gauges.js" in (ROOT / "tools/build-static.sh").read_text()
    assert '<script src="dv-gauges.js">' in (ROOT / "resources/web/index.html").read_text()
