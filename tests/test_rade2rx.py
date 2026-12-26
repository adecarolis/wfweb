"""RADE2-RX (resources/rade2-rx, N4IP), the second receiver of RADE V2.

What is tested is our side of it: that the codec hands the receiver what the
project's own program hands it (the same samples come out), that a reset and
a change of receiver do what they say, that a weights file that is missing or
damaged is told and never covered up, that a build links its functions and
rade_c's of the same names side by side.  How well either receiver copies a
poor channel is upstream's business.

The Standalone module is put next to the server in test_dv_modem_sim.py, the
page in dv_browser.mjs, the server's command and what every browser is shown
in test_dv_receiver_server.py.
"""

import hashlib
import json
import os
import re
import shutil
import subprocess
import sys
import wave
from pathlib import Path

import pytest

from conftest import PROJECT_ROOT
from test_dv_interop import SPEECH, _wfweb, db, dv_file, events, reference_tx, wav_info

RADE2RX = PROJECT_ROOT / "resources" / "rade2-rx"
SHIM = PROJECT_ROOT / "resources" / "rade2-rx-shim"
RADE_C = PROJECT_ROOT / "resources" / "rade_c"
VOICE = RADE2RX / "voice.bin"
LIB = [RADE2RX / p for p in ("c/rx2.c", "c/voice.c", "c/text.c", "rx/src/rade_rx_v2.c",
                             "rx/src/rade_v2_ofdm.c", "rx/src/rade_dsp.c", "rx/src/rade_bpf.c")]
# The flags of wfweb.pro, less the ones of our own build.
CFLAGS = ["-O3", "-std=c11", "-DRADE_NO_OPUS", f"-I{RADE2RX / 'rx/src'}", f"-I{RADE2RX / 'c'}"]
RECEIVED = RADE2RX / "test" / "received.wav"      # the project's own sample: weak, two gaps


def _cc():
    if not VOICE.exists():
        pytest.skip("resources/rade2-rx not checked out")
    cc = shutil.which("cc") or shutil.which("gcc") or shutil.which("clang")
    if not cc:
        pytest.skip("no C compiler")
    return cc


def _build(cmd):
    p = subprocess.run([str(c) for c in cmd], capture_output=True, text=True, timeout=300)
    assert p.returncode == 0, p.stderr[-3000:]


@pytest.fixture(scope="session")
def reference(tmp_path_factory):
    """The project's own receiver program."""
    out = tmp_path_factory.mktemp("rade2rx-ref") / "rade2_rx"
    _build([_cc(), *CFLAGS, RADE2RX / "c/rade2_rx.c", *LIB, "-o", out, "-lm"])
    return out


def _pcm(path):
    with wave.open(str(path), "rb") as w:
        assert w.getnchannels() == 1 and w.getsampwidth() == 2
        return w.getframerate(), w.readframes(w.getnframes())


def _reference_rx(reference, modem, out):
    p = subprocess.run([str(reference), "-v", str(VOICE), str(modem), str(out)],
                       capture_output=True, text=True, timeout=120)
    assert p.returncode == 0, p.stderr
    return p.stderr


def _without_padding(ref, ours):
    """The reference program writes silence where nothing is received; ours
    is the speech alone.  True when `ref` is `ours` with zeros put in."""
    at = 0
    for i in range(0, len(ours), 1280):         # a frame's 640 samples
        frame = ours[i:i + 1280]
        while ref[at:at + len(frame)] != frame:
            if ref[at:at + 2] != b"\0\0":
                return False
            at += 2
            if at >= len(ref):
                return False
        at += len(frame)
    return not ref[at:].strip(b"\0")


@pytest.mark.skipif(not sys.platform.startswith("linux"), reason="links rade_c's shared library, which wfweb uses on Linux")
def test_codec_reset_switch_and_missing_weights(tmp_path, reference):
    cc = _cc()
    lib = RADE_C / "build" / "src"
    if not (lib / "librade.so").exists() or not shutil.which("g++"):
        pytest.skip("rade_c is not built")
    objs = []
    for src in LIB:
        o = tmp_path / f"r2x_{src.stem}.o"
        _build([cc, *CFLAGS, "-include", SHIM / "rename.h", "-c", src, "-o", o])
        objs.append(o)
    exe = tmp_path / "rade2rx_test"
    text = PROJECT_ROOT / "resources" / "rade-text"
    _build(["g++", "-std=c++17", "-O2", "-DWFWEB_DV_WITHOUT_VOCODERS",
            f"-I{PROJECT_ROOT / 'include'}", f"-I{SHIM}", f"-I{RADE_C / 'src'}", f"-I{text}",
            PROJECT_ROOT / "tests/rade2rx_test.cpp", PROJECT_ROOT / "src/radev2codec.cpp",
            PROJECT_ROOT / "src/dvcodecs.cpp", text / "pipeline/rade_text.cpp", *objs,
            f"-L{lib}", "-lrade", f"-Wl,-rpath,{lib}", "-lm", "-o", exe])
    raw, out = tmp_path / "in.raw", tmp_path / "out.raw"
    raw.write_bytes(_pcm(RECEIVED)[1])
    p = subprocess.run([str(exe), str(VOICE), str(raw), str(out)], capture_output=True, text=True, timeout=300)
    print(p.stdout)
    assert p.returncode == 0, p.stdout + p.stderr[-1000:]

    # The same receiver fed the same samples: the project's program, to the
    # last bit.
    _reference_rx(reference, RECEIVED, tmp_path / "ref.wav")
    assert _without_padding(_pcm(tmp_path / "ref.wav")[1], out.read_bytes()), "not the reference program's speech"


def test_no_function_is_shared_with_rade_c(tmp_path):
    """Every global function of RADE2-RX is in rename.h or is rx2_*.  On
    Linux one that is missing links without a word and takes the place of
    librade's."""
    cc, nm = _cc(), shutil.which("nm")
    if not nm or sys.platform == "win32":
        pytest.skip("no nm")
    for src in LIB:
        o = tmp_path / f"r2x_{src.stem}.o"
        _build([cc, *CFLAGS, "-include", SHIM / "rename.h", "-c", src, "-o", o])
        names = subprocess.run([nm, "-g", "-P", str(o)], capture_output=True, text=True, check=True).stdout
        for line in names.splitlines():
            name, kind = line.split()[:2]
            if kind == "U":
                continue
            assert re.match(r"_?(r2x_|rx2_)", name), f"{src.name}: {name} is not renamed (rename.h)"


@pytest.mark.parametrize("rate", [48000, 16000, 8000])
def test_server_receives_what_the_reference_program_receives(tmp_path, reference, rate):
    """Through the whole modem, resamplers included."""
    modem = reference_tx(tmp_path)
    log = _reference_rx(reference, modem, tmp_path / "ref.wav")
    assert log.count("receiving") == 1
    lock = float(re.search(r"([\d.]+) s\s+receiving", log).group(1))
    gone = float(re.search(r"([\d.]+) s\s+signal gone", log).group(1))
    r = dv_file("RADEV2", "rx", modem, tmp_path / "speech.wav", "--rate", rate, "--receiver", "rade2rx")
    locks, losses = events(r, "lock"), events(r, "lost")
    assert len(locks) == 1 and abs(locks[0]["t"] - lock) < 0.1, (r["events"], log)
    assert len(losses) == 1 and abs(losses[0]["t"] - gone) < 0.1, (r["events"], log)
    assert r["offsetMaxHz"] < 2.0 and r["snrDb"] > 10.0, r
    a, b = wav_info(tmp_path / "speech.wav"), wav_info(tmp_path / "ref.wav")
    assert a["rate"] == b["rate"] == 16000
    # The reference's file has silence up to the lock.
    speech = a["seconds"]
    assert abs(speech - (gone - lock)) < 0.4, (speech, lock, gone)
    if rate >= 16000:
        rms = b["rms"] * (b["seconds"] / speech) ** 0.5
        assert abs(db(a["rms"], rms)) < 0.5, f"rms {a['rms']:.0f}, the reference's {rms:.0f}"


def test_two_overs_each_with_its_callsign(tmp_path):
    modem = tmp_path / "tx.wav"
    dv_file("RADEV2", "tx", SPEECH, modem, "--call", "F/K1FM/P", "--overs", 2)
    r = dv_file("RADEV2", "rx", modem, tmp_path / "rx.wav", "--receiver", "rade2rx")
    locks, losses, ids = events(r, "lock"), events(r, "lost"), events(r, "id")
    assert len(locks) == 2 and len(losses) == 2, r["events"]
    assert ids and all(e["call"] == "F/K1FM/P" for e in ids), ids
    for lock, lost in zip(locks, losses):
        mine = [e for e in ids if lock["t"] < e["t"] <= lost["t"]]
        # One block of the ID takes about 4.5 s.
        assert mine and mine[0]["t"] - lock["t"] < 6.0, (lock, ids)


def test_locks_far_off_frequency_and_gives_no_tuning_hint(tmp_path):
    """The reason it has no TUNE UP / DOWN: it tunes itself.  The original
    receiver does not lock at 60 Hz."""
    import cmath
    import struct
    modem = reference_tx(tmp_path)
    rate, data = _pcm(modem)
    x = struct.unpack(f"<{len(data) // 2}h", data)
    # Shift the band up by 60 Hz: the analytic signal by a Hilbert FIR.
    import math
    taps = 129
    mid = taps // 2
    h = [0.0 if (n - mid) % 2 == 0 else 2 / (math.pi * (n - mid)) * (0.54 - 0.46 * math.cos(2 * math.pi * n / (taps - 1)))
         for n in range(taps)]
    odd = [(k, v) for k, v in enumerate(h) if v]
    n = min(len(x), 8000 * 8)
    out = []
    for i in range(mid, n - mid):
        q = sum(v * x[i + mid - k] for k, v in odd)
        s = complex(x[i], q) * cmath.exp(2j * math.pi * 60 * i / rate)
        out.append(int(max(-32767, min(32767, s.real))))
    shifted = tmp_path / "off60.wav"
    with wave.open(str(shifted), "wb") as w:
        w.setnchannels(1); w.setsampwidth(2); w.setframerate(rate)
        w.writeframes(struct.pack(f"<{len(out)}h", *out))
    r = dv_file("RADEV2", "rx", shifted, tmp_path / "a.wav", "--receiver", "rade2rx")
    assert events(r, "lock") and abs(r["offsetHz"] - 60) < 5, r
    o = dv_file("RADEV2", "rx", shifted, tmp_path / "b.wav", "--receiver", "original")
    assert not events(o, "lock"), o["events"]


def test_original_is_the_default(tmp_path):
    modem = reference_tx(tmp_path)
    a, b, c = (tmp_path / f"{n}.wav" for n in "abc")
    dv_file("RADEV2", "rx", modem, a)
    dv_file("RADEV2", "rx", modem, b, "--receiver", "original")
    dv_file("RADEV2", "rx", modem, c, "--receiver", "rade2rx")
    assert a.read_bytes() == b.read_bytes() != c.read_bytes()


def test_switching_while_a_signal_is_received(tmp_path):
    """Both ways in one over: the new receiver locks on the signal that is
    there and reads the callsign."""
    modem = tmp_path / "tx.wav"
    dv_file("RADEV2", "tx", SPEECH, modem, "--call", "K1FM", "--overs", 3)
    r = dv_file("RADEV2", "rx", modem, tmp_path / "rx.wav", "--receiver", "original,rade2rx,original", "--switch-every", 9)
    changes = events(r, "receiver")
    assert [e["receiver"] for e in changes] == ["original", "rade2rx", "original"], changes
    assert not any("error" in e for e in changes)
    for e in changes[1:]:
        after = [l["t"] for l in events(r, "lock") if l["t"] > e["t"]]
        assert after and after[0] - e["t"] < 2.5, r["events"]
        assert [i for i in events(r, "id") if i["t"] > e["t"]], r["events"]


@pytest.mark.skipif(not sys.platform.startswith("linux"), reason="the cache directory is moved with XDG_CACHE_HOME (Linux)")
def test_weights_only_when_chosen_and_a_damaged_copy_is_replaced(tmp_path):
    env = dict(os.environ, XDG_CACHE_HOME=str(tmp_path / "cache"))
    modem = reference_tx(tmp_path)

    def run(receiver):
        p = subprocess.run([_wfweb(), "--dv-file", "RADEV2", "rx", str(modem), str(tmp_path / "x.wav"),
                            "--receiver", receiver], capture_output=True, text=True, timeout=120, env=env)
        assert p.returncode == 0, p.stderr[-1500:]
        return (tmp_path / "x.wav").read_bytes()

    run("original")
    assert not list((tmp_path / "cache").rglob("*.bin")), "the original receiver needs no weights file"
    first = run("rade2rx")
    files = list((tmp_path / "cache").rglob("*.bin"))
    assert [f.name for f in files] == ["rade2rx.bin"]
    assert files[0].read_bytes() == VOICE.read_bytes()

    data = bytearray(files[0].read_bytes())
    data[len(data) // 2] ^= 0xFF
    files[0].write_bytes(data)
    assert run("rade2rx") == first
    assert files[0].read_bytes() == VOICE.read_bytes(), "the damaged copy was left in place"
    files[0].write_bytes(VOICE.read_bytes()[:5000])
    assert run("rade2rx") == first
    assert files[0].read_bytes() == VOICE.read_bytes(), "the cut copy was left in place"


@pytest.mark.skipif(not sys.platform.startswith("linux"), reason="the cache directory is moved with XDG_CACHE_HOME (Linux)")
def test_no_place_for_the_weights_is_an_error_not_the_original(tmp_path):
    """No cache directory and no temporary one that can be written to."""
    nowhere = tmp_path / "file"
    nowhere.write_text("not a directory")
    env = dict(os.environ, XDG_CACHE_HOME=str(nowhere), TMPDIR=str(nowhere))
    modem = reference_tx(tmp_path)
    out = tmp_path / "x.wav"
    p = subprocess.run([_wfweb(), "--dv-file", "RADEV2", "rx", str(modem), str(out), "--receiver", "rade2rx"],
                       capture_output=True, text=True, timeout=120, env=env)
    assert p.returncode == 1 and not out.exists()
    assert "RADE2-RX: could not write rade2rx.bin" in p.stderr, p.stderr[-1500:]
    # Asked for while the original receives: it goes on, and says so.
    p = subprocess.run([_wfweb(), "--dv-file", "RADEV2", "rx", str(modem), str(out), "--receiver", "original,rade2rx"],
                       capture_output=True, text=True, timeout=120, env=env)
    assert p.returncode == 0
    r = json.loads([l for l in p.stdout.splitlines() if l.startswith("{")][-1])
    change = events(r, "receiver")[-1]
    assert change["receiver"] == "original" and "could not write" in change["error"], r["events"]
    dv_file("RADEV2", "rx", modem, tmp_path / "plain.wav")
    assert out.read_bytes() == (tmp_path / "plain.wav").read_bytes()


def test_receiver_option_is_checked(tmp_path):
    for args in (["RADEV2", "rx", "--receiver", "best"], ["NORAV1", "rx", "--receiver", "rade2rx"],
                 ["RADEV2", "tx", "--receiver", "rade2rx"]):
        p = subprocess.run([_wfweb(), "--dv-file", args[0], args[1], str(SPEECH), str(tmp_path / "x.wav"), *args[2:]],
                           capture_output=True, text=True, timeout=60)
        assert p.returncode == 2 and "--receiver" in p.stderr


def test_weights_table_and_pin():
    """The server's and the worker's hash of the weights are the submodule's
    file."""
    if not VOICE.exists():
        pytest.skip("resources/rade2-rx not checked out")
    data = VOICE.read_bytes()
    sha = hashlib.sha256(data).hexdigest()
    assert f'"rade2rx.bin",       "{sha}"' in (PROJECT_ROOT / "src/dvweights.cpp").read_text()
    js = (PROJECT_ROOT / "resources/web-standalone/wasm/dv-modem-worker.js").read_text()
    assert re.search(r"'rade2rx\.bin':\s*\{[^}]*?bytes:\s*%d,\s*sha256:\s*'%s'" % (len(data), sha), js, re.S)


def test_receiver_names_agree():
    """dvcodec.h, the pages' table and the Standalone session."""
    h = (PROJECT_ROOT / "include/dvcodec.h").read_text()
    server = re.findall(r'kReceiver\w+ = "(\w+)"', h)
    js = (PROJECT_ROOT / "resources/web-shared/dv-modes.js").read_text()
    table = re.search(r"var RECEIVERS = \[(.*?)\];", js, re.S).group(1)
    assert re.findall(r"id: '(\w+)'", table) == ["rade2rx", "original"], "the first is what the pages start with"
    assert sorted(server) == ["original", "rade2rx"] and "kReceiverDefault = kReceiverRade2Rx;" in h
    cpp = (PROJECT_ROOT / "src/dvmodes.cpp").read_text()
    choice = re.findall(r'\{\s*"(\w+)",.*(true|false)\s*\},', cpp)
    assert [i for i, v in choice if v == "true"] == re.findall(r"id: '(\w+)'[^}]*?hasReceivers: true", js, re.S)
