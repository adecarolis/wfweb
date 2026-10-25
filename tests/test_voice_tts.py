"""Piper text-to-speech bridge (resources/web-shared/voice-tts.mjs + piper/).

tests/voice_tts_smoke.mjs runs the bridge in a headless Chromium: the Blob
worker loads onnxruntime-web and piper_phonemize from piper/ next to the
module, en_US-lessac-low is fetched through setBaseUrl from a local mirror
(filled once from Hugging Face, ~/.cache/wfweb-tests/piper) into Cache
Storage, and "CQ contest Kilo One Foxtrot Mike" comes back as Float32 PCM at
12 kHz of plausible length and level; the LRU, warm(), the rate mapping,
the phoneme ids and deleteVoice are checked on the way.  It needs node,
playwright-core and a Chromium (see the script's findBrowser) and, the first
time, the network — all three are a skip, not a failure.

tests/voice_tts_resample.mjs lifts the resampler out of the worker source
and checks it under node: unity passband to 5 kHz, tones above 6 kHz
suppressed by 40 dB (so nothing folds back), length and speed.

The other tests need nothing but the checked-in files.
"""

import json
import shutil
import subprocess
from pathlib import Path

import pytest


ROOT = Path(__file__).resolve().parents[1]
PIPER = ROOT / "resources" / "web-shared" / "piper"


def test_piper_runtime_vendored():
    """tools/vendor-piper.sh left the runtime, its licenses and the catalog."""
    for name in (
        "ort.wasm.min.js", "ort-wasm-simd-threaded.mjs", "ort-wasm-simd-threaded.wasm",
        "piper_phonemize.js", "piper_phonemize.wasm", "piper_phonemize.data",
        "LICENSE.onnxruntime", "LICENSE.piper-phonemize", "COPYING.espeak-ng",
        "voices.json", "README-vendoring.md",
    ):
        assert (PIPER / name).stat().st_size > 0, name
    assert (PIPER / "ort-wasm-simd-threaded.wasm").read_bytes()[:4] == b"\0asm"
    assert (PIPER / "piper_phonemize.wasm").read_bytes()[:4] == b"\0asm"


def test_voice_catalog_shape():
    voices = json.loads((PIPER / "voices.json").read_text(encoding="utf-8"))
    assert len(voices) >= 100
    keys = {v["key"] for v in voices}
    assert len(keys) == len(voices)
    assert "en_US-lessac-low" in keys
    for v in voices:
        assert v["quality"] in ("x_low", "low", "medium"), v["key"]
        assert v["sampleRate"] in (16000, 22050, 44100), v["key"]
        assert v["sizeBytes"] > 1_000_000, v["key"]
        assert v["numSpeakers"] >= 1, v["key"]
        assert v["path"].endswith("/" + v["quality"]), v["key"]
        assert set(v["language"]) == {"code", "name_english", "country_english"}, v["key"]


def test_voice_tts_resampler():
    if not shutil.which("node"):
        pytest.skip("node unavailable")
    result = subprocess.run(["node", str(ROOT / "tests" / "voice_tts_resample.mjs")], check=False, capture_output=True, text=True)
    assert result.returncode == 0, result.stdout + result.stderr


def test_voice_tts_smoke():
    if not shutil.which("node"):
        pytest.skip("node unavailable")
    script = ROOT / "tests" / "voice_tts_smoke.mjs"
    probe = subprocess.run(["node", str(script), "--probe"], capture_output=True, text=True)
    if probe.returncode != 0:
        pytest.skip("no playwright-core / Chromium: " + probe.stdout.strip())
    result = subprocess.run(["node", str(script)], check=False, capture_output=True, text=True, timeout=900)
    if result.returncode == 3:
        pytest.skip(result.stdout.strip().splitlines()[-1] if result.stdout.strip() else "smoke test skipped")
    assert result.returncode == 0, result.stdout + result.stderr
