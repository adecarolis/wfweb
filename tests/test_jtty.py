"""JTTY: the OpenX6100 modem (resources/jtty-src/) as WebAssembly behind
resources/web-shared/jtty.mjs and jtty-worker.js.

tests/jtty_codec_sim.mjs runs the bridge and the real module worker under
node with the wasm both builds ship: the spec's vectors, the packer's frame
counts, the over model (typed text released a word at a time, filler, the
80-character message limit), the streaming synthesizer against the modem's
one-shot waveform, and the worker on our own overs at 12 / 48 / 8 / 16 kHz,
at -10 and -12 dB, two stations at once, a typed over with filler in it, a
long over without EOM, noise, and a gap.

With the network (once: the file is kept in ~/.cache/wfweb-tests/jtty) the
same worker also decodes the sample recording WSJT-X ships.
"""

import hashlib
import json
import shutil
import subprocess
import urllib.request
from pathlib import Path

import pytest


ROOT = Path(__file__).resolve().parents[1]
SHARED = ROOT / "resources" / "web-shared"
WASM = ROOT / "resources" / "web-standalone" / "wasm" / "jtty.mjs"

# WSJT-X's own JTTY recording (48 s, 12 kHz), at the tag the modem was
# checked against.
SAMPLE_URL = "https://raw.githubusercontent.com/WSJTX/wsjtx/v3.3.0-beta13/samples/JTTY/261105_101915_567.wav"
SAMPLE_SHA256 = "e910669198dba72e237059411bd1036eb8d9e419a6632794458f4a0373b66157"


def _sim(*args, timeout=600):
    return subprocess.run(["node", str(ROOT / "tests" / "jtty_codec_sim.mjs"), *args],
                          check=False, capture_output=True, text=True, timeout=timeout)


def _sample():
    """The sample recording from the cache, fetched once; None offline."""
    path = Path.home() / ".cache" / "wfweb-tests" / "jtty" / "261105_101915_567.wav"
    if not path.exists():
        try:
            with urllib.request.urlopen(SAMPLE_URL, timeout=30) as r:
                data = r.read()
        except OSError:
            return None
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(data)
    if hashlib.sha256(path.read_bytes()).hexdigest() != SAMPLE_SHA256:
        path.unlink()
        pytest.fail("the JTTY sample recording does not have the pinned hash; removed from the cache")
    return path


def test_jtty_codec_sim():
    if not shutil.which("node"):
        pytest.skip("node unavailable")
    result = _sim()
    assert result.returncode == 0, result.stdout + result.stderr


def test_jtty_wsjtx_sample_recording():
    if not shutil.which("node"):
        pytest.skip("node unavailable")
    sample = _sample()
    if sample is None:
        pytest.skip("no network for the WSJT-X sample recording")
    result = _sim("--sample", str(sample))
    assert result.returncode == 0, result.stdout + result.stderr


def test_jtty_wasm_exports_and_size():
    """The committed module has the functions jtty.mjs calls, runs under
    node (the sim) as well as in a page and a worker, and stays small."""
    assert WASM.exists(), "run tools/build-jtty-wasm.sh"
    assert WASM.stat().st_size < 400_000, "jtty.mjs grew past 400 KB; check the build flags"
    text = WASM.read_text(encoding="utf-8")
    build = (ROOT / "tools" / "build-jtty-wasm.sh").read_text(encoding="utf-8")
    bridge = (SHARED / "jtty.mjs").read_text(encoding="utf-8")
    import re
    called = set(re.findall(r"M\._(wfj_\w+)\(", bridge))
    assert called, "jtty.mjs calls no modem function?"
    for name in sorted(called):
        assert f'"_{name}"' in build, f"{name} is called by jtty.mjs but not exported by build-jtty-wasm.sh"
        assert f"_{name}" in text, f"{name} missing from the committed wasm module: rebuild it"
    if not shutil.which("node"):
        pytest.skip("node unavailable")
    script = """
const m = await (await import(process.argv[1])).default();
const names = JSON.parse(process.argv[2]);
console.log(JSON.stringify(names.filter(n => typeof m['_' + n] !== 'function')));
"""
    out = subprocess.run(["node", "--input-type=module", "-e", script, WASM.as_uri(), json.dumps(sorted(called))],
                         check=True, capture_output=True, text=True, timeout=60).stdout
    assert json.loads(out) == [], "not exported by the committed module: " + out


def test_jtty_codec_assets_wired_into_both_builds():
    """Bridge, worker and the wasm reach both builds, by URLs the
    fingerprinter rewrites."""
    qrc = (ROOT / "resources" / "web.qrc").read_text(encoding="utf-8")
    static = (ROOT / "tools" / "build-static.sh").read_text(encoding="utf-8")
    for name in ("jtty.mjs", "jtty-worker.js"):
        assert (SHARED / name).exists(), name
        assert f'alias="{name}">web-shared/{name}<' in qrc, name + " missing from web.qrc"
        assert f" {name} " in static, name + " missing from build-static.sh's web-shared list"
    assert 'alias="wasm/jtty.mjs">web-standalone/wasm/jtty.mjs<' in qrc
    # build-static.sh copies web-standalone/wasm/*.mjs wholesale.
    assert "*.mjs" in static
    bridge = (SHARED / "jtty.mjs").read_text(encoding="utf-8")
    assert 'import("./wasm/jtty.mjs")' in bridge, "the fingerprinter rewrites this literal"
    worker = (SHARED / "jtty-worker.js").read_text(encoding="utf-8")
    assert 'from "./jtty.mjs"' in worker, "the fingerprinter rewrites this literal"


def test_jtty_vendored_source_matches_its_notes():
    """The pinned commit is named in both places, and the one local patch is
    in the tree as applied."""
    src = ROOT / "resources" / "jtty-src"
    notes = (src / "README-vendoring.md").read_text(encoding="utf-8")
    commit = "23bfdcf6733998e294f761cc8cc915a75fc39e6b"
    assert commit in notes
    assert "resources/jtty-src/" in (ROOT / "THIRD_PARTY_LICENSES").read_text(encoding="utf-8")
    assert len(list((src / "src").glob("jtty_*.[ch]"))) == 14
    patch = (src / "wfweb-rx-rollover.patch").read_text(encoding="utf-8")
    rx = (src / "src" / "jtty_rx.c").read_text(encoding="utf-8")
    added = [line[1:] for line in patch.splitlines() if line.startswith("+") and not line.startswith("+++")]
    assert added and all(line in rx for line in added if line.strip()), "wfweb-rx-rollover.patch is not applied to src/jtty_rx.c"
    build = (ROOT / "tools" / "build-jtty-wasm.sh").read_text(encoding="utf-8")
    for c in sorted((src / "src").glob("jtty_*.c")):
        assert f"src/{c.name}" in build, c.name + " is not compiled by build-jtty-wasm.sh"
