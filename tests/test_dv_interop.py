"""Digital voice: the server's modem plumbing against the reference tools.

`wfweb --dv-file` runs the server's own DvModem (the class the web server
feeds, resamplers included) on WAV files with no rig and no browser.  These
tests put it back to back with the command-line programs each mode's authors
ship, on clean files:

  reference transmitter -> our receiver    it locks, stays locked to the
                                           end, gives speech of the right
                                           length, reads no offset
  our transmitter -> reference receiver    the same, judged by their program
  our transmitter vs theirs                same level for the same speech
  our transmitter -> our receiver          the station ID, the end of the
                                           over, two overs in one run

What is tested is that samples, rates, levels, frames and the station ID
travel through our code as the mode expects.  How well a mode copies on a
poor channel is its authors' business and is not measured here.

RADE V2's reference programs are rade_tx_wav / rade_rx_wav of the rade_c
submodule (resources/rade_c/build/src, built with the library).  They have
no station ID: the ID is FreeDV's rade_text, vendored unchanged under
resources/rade-text, so it is checked between our two ends.
"""

import json
import math
import os
import re
import struct
import subprocess
import sys
import wave

import pytest

from conftest import PROJECT_ROOT, WFWEB_BIN

RADE_C = PROJECT_ROOT / "resources" / "rade_c"
RADE_TOOLS = RADE_C / "build" / "src"
SPEECH = RADE_C / "wav" / "peter.wav"          # 9 s of speech, 16 kHz

FRAME_S = 0.040             # one RADE V2 modem frame
TAIL_MS = 130               # the end-of-over frame (120 ms) + 10 ms of silence


def _wfweb():
    exe = WFWEB_BIN.with_suffix(".exe") if sys.platform == "win32" else WFWEB_BIN
    if not exe.exists():
        pytest.skip(f"wfweb binary not found at {exe}")
    if not SPEECH.exists():
        pytest.skip(f"no speech sample at {SPEECH} (rade_c submodule not checked out)")
    return str(exe)


def _tool(name):
    path = RADE_TOOLS / name
    if not path.exists():
        pytest.skip(f"reference tool {name} not built ({path})")
    return str(path)


def dv_file(*args):
    """Run wfweb --dv-file; return the report it prints (one JSON line)."""
    p = subprocess.run([_wfweb(), "--dv-file", *[str(a) for a in args]],
                       capture_output=True, text=True, timeout=120)
    assert p.returncode == 0, f"wfweb --dv-file {' '.join(map(str, args))} failed:\n{p.stderr[-2000:]}"
    lines = [l for l in p.stdout.splitlines() if l.startswith("{")]
    assert lines, f"no report on stdout:\n{p.stdout[-500:]}\n{p.stderr[-1000:]}"
    return json.loads(lines[-1])


def wav_info(path):
    with wave.open(str(path), "rb") as w:
        assert w.getnchannels() == 1 and w.getsampwidth() == 2, f"{path}: not 16-bit mono"
        n = w.getnframes()
        data = struct.unpack(f"<{n}h", w.readframes(n))
        rate = w.getframerate()
    rms = math.sqrt(sum(v * v for v in data) / max(1, n))
    return {"rate": rate, "seconds": n / rate, "rms": rms, "peak": max(abs(v) for v in data)}


def db(a, b):
    return 20 * math.log10(a / b)


def events(report, kind):
    return [e for e in report["events"] if e["event"] == kind]


def reference_tx(tmp_path):
    out = tmp_path / "ref_tx.wav"
    p = subprocess.run([_tool("rade_tx_wav"), "--v2", str(SPEECH), str(out)],
                       capture_output=True, text=True, timeout=120)
    assert p.returncode == 0, p.stderr[-1000:]
    return out


def reference_rx(tmp_path, modem_wav):
    """The reference receiver's own account of a modem file."""
    out = tmp_path / "ref_rx.wav"
    p = subprocess.run([_tool("rade_rx_wav"), "--v2", str(modem_wav), str(out)],
                       capture_output=True, text=True, timeout=120)
    text = p.stdout + p.stderr
    assert p.returncode == 0, text[-1000:]
    m = re.search(r"Input OFDM symbols:\s*(\d+)\s+valid:\s*(\d+)\s+SNR:\s*(-?[\d.]+) dB", text)
    assert m, f"no summary from rade_rx_wav:\n{text[-1000:]}"
    tune = re.search(r"mistune: symbols \+1:\s*(\d+).*-1:\s*(\d+)", text)
    return {
        "eoo": "End-of-over" in text,
        "valid": int(m.group(2)),
        "snr": float(m.group(3)),
        "mistuned": (int(tune.group(1)) + int(tune.group(2))) if tune else 0,
        "speech": wav_info(out),
    }


# ---------------------------------------------------------------------------
# against the reference programs
# ---------------------------------------------------------------------------

@pytest.mark.parametrize("rate", [48000, 8000])
def test_reference_transmitter_decodes_in_our_receiver(tmp_path, rate):
    modem = reference_tx(tmp_path)
    seconds = wav_info(modem)["seconds"]
    r = dv_file("RADEV2", "rx", modem, tmp_path / "speech.wav", "--rate", rate)

    locks, losses = events(r, "lock"), events(r, "lost")
    assert len(locks) == 1 and locks[0]["t"] < 1.0, f"lock: {r['events']}"
    # One loss, at the end of the over: a gap or a slipped frame on the way
    # in drops the lock in the middle.
    assert len(losses) == 1 and losses[0]["t"] > seconds - 0.3, f"lost mid-file: {r['events']}"
    # A wrong sample rate or passband reads as an offset.
    assert r["offsetMaxHz"] < 2.0, f"frequency offset up to {r['offsetMaxHz']:.2f} Hz on a clean file"
    assert r["snrDb"] > 10.0
    out = wav_info(tmp_path / "speech.wav")
    assert out["rate"] == 16000
    # Speech for all of the over but the half second it takes to lock.
    assert seconds - 0.6 < out["seconds"] <= seconds + 0.1, f"{out['seconds']:.2f} s of speech from {seconds:.2f} s"
    assert out["rms"] > 300, "the decoded speech is silent"


# Not at 8000: a rig audio rate of 8 kHz gives the encoder speech limited to
# 4 kHz, and on such speech the reference receiver reports ends of over that
# are not there, with the reference transmitter as much as with ours
# (2026-12-25: rade_tx_wav on this sample band-limited, end-of-over at symbols
# 168 and 452 of 456).  A property of the model, not of the path under test.
@pytest.mark.parametrize("rate", [48000, 16000])
def test_our_transmitter_decodes_in_the_reference_receiver(tmp_path, rate):
    modem = tmp_path / "our_tx.wav"
    t = dv_file("RADEV2", "tx", SPEECH, modem, "--call", "K1FM", "--rate", rate)
    assert wav_info(modem)["rate"] == 8000
    r = reference_rx(tmp_path, modem)
    frames = int(t["inSeconds"] / FRAME_S)
    # Their receiver needs a few frames to lock; a hole in our signal would
    # cost it many more.
    assert r["valid"] >= frames - 12, f"{r['valid']} valid frames of {frames}"
    assert r["eoo"], "the reference receiver found no end-of-over frame"
    assert r["mistuned"] == 0, "the reference receiver finds our signal off frequency"
    assert r["snr"] > 10.0
    assert r["speech"]["rms"] > 300


def test_our_level_is_the_reference_level(tmp_path):
    ours = tmp_path / "our_tx.wav"
    dv_file("RADEV2", "tx", SPEECH, ours)
    a, b = wav_info(ours), wav_info(reference_tx(tmp_path))
    assert abs(db(a["rms"], b["rms"])) < 1.0, f"rms {a['rms']:.0f} vs the reference's {b['rms']:.0f}"
    assert abs(db(a["peak"], b["peak"])) < 1.0, f"peak {a['peak']} vs the reference's {b['peak']}"
    assert abs(a["seconds"] - b["seconds"]) < 0.05, f"{a['seconds']:.3f} s vs the reference's {b['seconds']:.3f} s"


# ---------------------------------------------------------------------------
# between our two ends (runs wherever the server builds)
# ---------------------------------------------------------------------------

@pytest.mark.parametrize("call", ["K1FM", "F/K1FM/P", "W1AW/KH6"])
def test_station_id_round_trip(tmp_path, call):
    modem = tmp_path / "tx.wav"
    t = dv_file("RADEV2", "tx", SPEECH, modem, "--call", call)
    assert t["idSent"] is True
    r = dv_file("RADEV2", "rx", modem, tmp_path / "rx.wav")
    ids = events(r, "id")
    assert ids, f"no station ID decoded: {r['events']}"
    assert all(e["call"] == call for e in ids), ids
    # One block of the ID takes about 4.5 s: the first is in by 6 s.
    assert ids[0]["t"] - events(r, "lock")[0]["t"] < 6.0, ids


def test_callsign_the_mode_cannot_carry_is_not_sent(tmp_path):
    # The ID's alphabet is 0-9, A-Z and "/".  The over still goes out.
    modem = tmp_path / "tx.wav"
    t = dv_file("RADEV2", "tx", SPEECH, modem, "--call", "K1FM-7")
    assert t["idSent"] is False
    r = dv_file("RADEV2", "rx", modem, tmp_path / "rx.wav")
    assert len(events(r, "lock")) == 1
    assert events(r, "id") == []


def test_end_of_over_and_a_second_over(tmp_path):
    modem = tmp_path / "tx.wav"
    t = dv_file("RADEV2", "tx", SPEECH, modem, "--call", "K1FM", "--overs", 2)
    # What the web server waits for before it unkeys.
    assert t["tailMs"] == [TAIL_MS, TAIL_MS]
    voice = int(t["inSeconds"] / FRAME_S) * FRAME_S
    expect = 2 * (voice + TAIL_MS / 1000) + 1.0        # 1 s unkeyed between them
    assert abs(t["outSeconds"] - expect) < 0.05, f"{t['outSeconds']:.3f} s, expected {expect:.3f}"

    r = dv_file("RADEV2", "rx", modem, tmp_path / "rx.wav")
    locks, losses, ids = events(r, "lock"), events(r, "lost"), events(r, "id")
    assert len(locks) == 2 and len(losses) == 2, r["events"]
    # The second over is a whole over of its own: it starts its ID from the
    # first block, so it is decoded as soon as in the first.
    first = [e for e in ids if e["t"] < losses[0]["t"]]
    second = [e for e in ids if e["t"] > locks[1]["t"]]
    assert first and second, ids
    assert abs((second[0]["t"] - locks[1]["t"]) - (first[0]["t"] - locks[0]["t"])) < 0.5, ids


def test_unknown_mode_is_refused(tmp_path):
    p = subprocess.run([_wfweb(), "--dv-file", "RADEV1", "tx", str(SPEECH), str(tmp_path / "x.wav")],
                       capture_output=True, text=True, timeout=60)
    assert p.returncode == 2
    assert "RADEV2" in p.stderr          # the usage names the modes there are
