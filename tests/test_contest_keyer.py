"""Contest keyer core (resources/web-shared/contest-keyer.mjs).

tests/contest_keyer_sim.mjs drives the module under node with a virtual clock,
a fake synthesizer and a recording TX: the N1MM .mc message file, macros and
phonetics, the ESM tables for Run and S&P (Big Gun, dupes, corrected call),
stacking under one PTT, Esc, '=' ';' "'", repeat CQ, wipe/undo, serial
numbers and the Ctrl+K ad-lib box.
"""

import shutil
import subprocess
from pathlib import Path

import pytest


ROOT = Path(__file__).resolve().parents[1]


def test_contest_keyer_sim():
    if not shutil.which("node"):
        pytest.skip("node unavailable")
    result = subprocess.run(
        ["node", str(ROOT / "tests" / "contest_keyer_sim.mjs")],
        check=False,
        capture_output=True,
        text=True,
    )
    assert result.returncode == 0, result.stdout + result.stderr


def test_contest_clips_sim():
    """Clip library: keys, WAV codec, trim/normalise, resampler, marker parser,
    splicer gaps, server store against a fake fetch (contest-clips.mjs)."""
    if not shutil.which("node"):
        pytest.skip("node unavailable")
    result = subprocess.run(
        ["node", str(ROOT / "tests" / "contest_clips_sim.mjs")],
        check=False,
        capture_output=True,
        text=True,
    )
    assert result.returncode == 0, result.stdout + result.stderr


def test_contest_catalog_sim():
    """Contest catalogue and export: the table, received exchanges from both
    sides, dupe rules, Cabrillo and ADIF (contest-catalog.mjs, contest-export.mjs)."""
    if not shutil.which("node"):
        pytest.skip("node unavailable")
    result = subprocess.run(
        ["node", str(ROOT / "tests" / "contest_catalog_sim.mjs")],
        check=False,
        capture_output=True,
        text=True,
    )
    assert result.returncode == 0, result.stdout + result.stderr


def test_both_pages_load_contest_panel():
    """Both forks load the shared panel module and its stylesheet."""
    for fork in ("web", "web-standalone"):
        page = (ROOT / "resources" / fork / "index.html").read_text(encoding="utf-8")
        assert '<script type="module" src="contest-panel.mjs"></script>' in page, fork
        assert '<link rel="stylesheet" href="contest-panel.css">' in page, fork
        assert "window.contestKeyerVisible" in page, fork + " does not close the contest keyer with the other panels"


def test_build_plumbing_lists_contest_files():
    qrc = (ROOT / "resources" / "web.qrc").read_text(encoding="utf-8")
    static = (ROOT / "tools" / "build-static.sh").read_text(encoding="utf-8")
    for f in ("contest-keyer.mjs", "contest-clips.mjs", "contest-catalog.mjs", "contest-export.mjs", "contest-store.mjs", "contest-log.mjs",
              "contest-panel.mjs", "contest-panel.css", "voice-tts.mjs"):
        assert f'alias="{f}"' in qrc, f
        assert f in static, f


def test_contest_store_sim():
    """Contest session stores: the Server store against an imitation of the
    server's contract and the Standalone store on an in-memory IndexedDB
    (contest-store.mjs)."""
    if not shutil.which("node"):
        pytest.skip("node unavailable")
    result = subprocess.run(
        ["node", str(ROOT / "tests" / "contest_store_sim.mjs")],
        check=False,
        capture_output=True,
        text=True,
    )
    assert result.returncode == 0, result.stdout + result.stderr


def test_contest_browser():
    """Contest sessions in a real browser on the Standalone virtual rig: the
    way in through the LOG window, a contest callsign, the contest's own
    log, dupes, Cabrillo, the copy into the station log (contest_browser.mjs).
    Needs playwright-core and a Chromium; skipped without them."""
    if not shutil.which("node"):
        pytest.skip("node unavailable")
    script = str(ROOT / "tests" / "contest_browser.mjs")
    probe = subprocess.run(["node", script, "--probe"], check=False, capture_output=True, text=True, timeout=60)
    if probe.returncode != 0:
        pytest.skip("no playwright-core / Chromium: " + probe.stdout.strip())
    result = subprocess.run(["node", script], check=False, capture_output=True, text=True, timeout=600)
    assert result.returncode == 0, result.stdout + result.stderr
