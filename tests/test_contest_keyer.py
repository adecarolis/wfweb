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
              "contest-panel.mjs", "contest-panel.css", "voice-tts.mjs", "clip-bench.mjs"):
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


def test_contest_rtty_browser():
    """The contest keyer in RTTY on two Standalone virtual rigs: the entry
    line in the RTTY bar, A's CQ / call + exchange / TU decoded by B, F5 + F2
    as one over, a decoded call pressed into CALL, the QSO logged as RTTY,
    Esc, the Ctrl+K box (contest_rtty_browser.mjs).  Needs playwright-core
    and a Chromium; skipped without them."""
    if not shutil.which("node"):
        pytest.skip("node unavailable")
    script = str(ROOT / "tests" / "contest_rtty_browser.mjs")
    probe = subprocess.run(["node", script, "--probe"], check=False, capture_output=True, text=True, timeout=60)
    if probe.returncode != 0:
        pytest.skip("no playwright-core / Chromium: " + probe.stdout.strip())
    result = subprocess.run(["node", script], check=False, capture_output=True, text=True, timeout=900)
    assert result.returncode == 0, result.stdout + result.stderr


def test_clip_bench_browser():
    """The clip bench of the CLIPS tab on the Standalone virtual rig with
    Chromium's fake microphone: one microphone session for several takes, RX
    held and given back, the trim handles, SAVE to the next word, IMPORT,
    word clips on the air in place of the spelling (clip_bench_browser.mjs).
    Needs playwright-core and a Chromium; skipped without them."""
    if not shutil.which("node"):
        pytest.skip("node unavailable")
    script = str(ROOT / "tests" / "clip_bench_browser.mjs")
    probe = subprocess.run(["node", script, "--probe"], check=False, capture_output=True, text=True, timeout=60)
    if probe.returncode != 0:
        pytest.skip("no playwright-core / Chromium: " + probe.stdout.strip())
    result = subprocess.run(["node", script], check=False, capture_output=True, text=True, timeout=600)
    assert result.returncode == 0, result.stdout + result.stderr


def test_default_letter_clips_are_shipped():
    """The default letters set (resources/web-shared/contest-letters, made by
    tools/build-contest-letters.py): one 12 kHz mono 16 bit WAV per clip key
    of contest-clips.mjs, each listed in web.qrc and copied by the static
    build.  And the wording of the default messages, spoken by the same
    voice (phrases.json)."""
    import wave
    d = ROOT / "resources" / "web-shared" / "contest-letters"
    alts = "AFGHIJKMOPRUXYZ"                      # ALT_LETTERS in contest-clips.mjs
    src = (ROOT / "resources" / "web-shared" / "contest-clips.mjs").read_text(encoding="utf-8")
    assert f"ALT_LETTERS = '{alts}'" in src
    names = [chr(c) for c in range(65, 91)] + [a + "_alt" for a in alts] + [str(i) for i in range(10)] + ["stroke"]
    qrc = (ROOT / "resources" / "web.qrc").read_text(encoding="utf-8")
    for n in names:
        f = d / (n + ".wav")
        assert f.exists(), n
        with wave.open(str(f)) as w:
            assert (w.getframerate(), w.getnchannels(), w.getsampwidth()) == (12000, 1, 2), n
            ms = w.getnframes() / 12
            assert 250 <= ms <= 1300, f"{n}: {ms:.0f} ms"
        assert f'alias="contest-letters/{n}.wav"' in qrc, n
    import json
    phrases = json.loads((d / "phrases.json").read_text(encoding="utf-8"))
    assert phrases and 'alias="contest-letters/phrases.json"' in qrc
    files = set()
    for table in ("phrases", "words", "ask", "letters", "digits"):
        for key, f in phrases[table].items():
            assert key == key.lower().strip() and (d / f).exists() and f'alias="contest-letters/{f}"' in qrc, (table, key)
            files.add(f)
    for f in files:
        with wave.open(str(d / f)) as w:
            assert (w.getframerate(), w.getnchannels(), w.getsampwidth()) == (12000, 1, 2), f
    assert sorted(p.name for p in d.glob("*.wav")) == sorted(set([n + ".wav" for n in names]) | files)
    assert "contest-letters" in (ROOT / "tools" / "build-static.sh").read_text(encoding="utf-8")
