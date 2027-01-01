"""Mondrian, Mondrian Lite, NORA V1, NORA V2 and PACE V1: the server's modem
plumbing against the reference tools.

The same questions as tests/test_dv_interop.py asks of RADE V2, put to the
five modes of N4IP.  `wfweb --dv-file` runs the server's own DvModem on WAV
files; the other end is the command-line program each library ships
(`mondrian`, `nora`, `nora2`: `<tool> tx WEIGHTS speech.wav modem.wav [CALL
[GRID]]`, `<tool> rx WEIGHTS modem.wav speech.wav`; PACE's `pace` takes the same with
options), compiled here from the
submodule's own sources into the test cache, once per pin.

What is tested is that samples, rates, levels, the station ID and the end
of the over travel through our code as each mode expects, on clean files.
How well a mode copies on a poor channel is its author's business and is
not measured here.

The station ID of these modes is a callsign in FT8's 28-bit packing (up to
two characters, a digit, up to three letters) and a four-character grid:
no "/", no four-letter suffix.  PACE V1 carries those too, up to eight
characters.  A callsign that does not pack is not sent
cut short: nothing is sent, and the report says so.
"""

import hashlib
import os
import re
import shutil
import struct
import subprocess
import sys
import wave
from pathlib import Path

import pytest

from conftest import PROJECT_ROOT
from test_dv_interop import SPEECH, _wfweb, db, dv_file, events, wav_info

MONDRIAN = PROJECT_ROOT / "resources" / "mondrian-vocoder"
NORA = PROJECT_ROOT / "resources" / "nora-vocoder"
PACE = PROJECT_ROOT / "resources" / "pace-vocoder"

# id -> the reference tool's sources, its weights, and what an over looks
# like: how long the receiver takes to lock on a clean file, and the tail
# the transmitter adds when the key is released (what the web server waits
# for before it unkeys), which is the library's own end of over plus the
# 11 ms that flush our resampler.
MODES = {
    "MONDRIAN": dict(tool="mondrian", src=MONDRIAN / "c", weights=MONDRIAN / "weights" / "mondrian.bin",
                     lock_s=0.6, tail_ms=91, id_at_end=False),
    "MONDRIANLITE": dict(tool="mondrian", src=MONDRIAN / "c", weights=MONDRIAN / "weights" / "mondrian_lite.bin",
                         lock_s=0.6, tail_ms=91, id_at_end=False),
    "NORAV1": dict(tool="nora", src=NORA / "c", weights=NORA / "weights" / "nora.bin",
                   lock_s=0.6, tail_ms=91, id_at_end=False),
    # NORA V2 opens an over with a start frame and closes it with half a
    # second of callsign frames and an end marker.
    "NORAV2": dict(tool="nora2", src=NORA / "v2" / "c", weights=NORA / "v2" / "weights" / "nora2.bin",
                   lock_s=1.5, tail_ms=503, id_at_end=True),
    # PACE V1 sends the callsign as an over starts and ends; the grid only
    # takes its turn in a pause, at most every 10 s, and is not in an over
    # this short (test_pace_sends_the_grid_in_a_long_over).  Its tail holds
    # the speech that waited meanwhile, so it depends on the over: this is
    # the one of the test speech.  An over that starts a second after
    # another is locked halfway, two seconds in, by the reference receiver
    # as by ours.  The SNR it gives sinks from 20 to 5 dB in the course of
    # this clean file, in its own program too.
    "PACEV1": dict(tool="pace", src=PACE / "c", weights=PACE / "weights" / "pace.bin",
                   lock_s=1.5, tail_ms=1210, id_at_end=True, grid_read=False, second_lock_s=1.3, min_snr=5.0, snr_margin=3.0,
                   carries=("F/K1FM", "K1FM/P", "K1ABCD"), refuses=("K1FM-7", "EA8/K1FM/P")),
}
REFUSED = ("F/K1FM", "K1FM/P", "K1ABCD", "K1FM-7")
ALL = list(MODES)


def grid_read(mode, grid):
    """The grid a receiver has from one over of the test speech."""
    return grid if MODES[mode].get("grid_read", True) else ""


def voice_of(path):
    """wav_info of a speech file without the silence at its ends: PACE's
    program writes silence while it hears nothing, ours writes nothing."""
    with wave.open(str(path), "rb") as w:
        rate, n = w.getframerate(), w.getnframes()
        x = struct.unpack(f"<{n}h", w.readframes(n))
    on = [i for i, v in enumerate(x) if abs(v) > 1]
    x = x[on[0]:on[-1] + 1] if on else ()
    return {"rate": rate, "seconds": len(x) / rate,
            "rms": (sum(v * v for v in x) / max(1, len(x))) ** 0.5}


def _tool(mode):
    """The reference program for a mode, built from the submodule once."""
    m = MODES[mode]
    src, name = m["src"], m["tool"]
    # The flags each library's own Makefile uses.
    flags = ["-O3", "-ffast-math", "-std=c99"]
    sources = [src / f"{name}_cli.c", src / f"{name}.c"]
    if name == "pace":
        flags = ["-O3", "-std=c99"]
        sources = [src / "main.c", src / "pace.c", src / "net.c"]
    if not all(s.exists() for s in sources) or not m["weights"].exists():
        pytest.skip(f"{name}: submodule not checked out ({src})")
    cc = shutil.which("cc") or shutil.which("gcc") or shutil.which("clang")
    if not cc:
        pytest.skip("no C compiler to build the reference tools with")
    # One build per state of the sources: a moved pin builds again.
    h = hashlib.sha256()
    for s in sorted(src.glob("*.[ch]")) + sorted(src.glob("*.inc")):
        h.update(s.name.encode())
        h.update(s.read_bytes())
    out = Path.home() / ".cache" / "wfweb-tests" / "vocoder-ref" / h.hexdigest()[:16] / name
    if not out.exists():
        out.parent.mkdir(parents=True, exist_ok=True)
        tmp = out.with_suffix(f".{os.getpid()}")
        p = subprocess.run([cc, *flags, "-o", str(tmp),
                            *map(str, sources), "-lm"],
                           capture_output=True, text=True, timeout=300)
        assert p.returncode == 0, f"building {name}:\n{p.stderr[-2000:]}"
        tmp.replace(out)
    return str(out)


def reference_tx(mode, tmp_path, call="K1FM", grid="FN30"):
    out = tmp_path / "ref_tx.wav"
    cmd = [_tool(mode), "tx", str(MODES[mode]["weights"]), str(SPEECH), str(out)]
    if call:
        cmd += [call] + ([grid] if grid else [])
    if mode == "PACEV1":
        cmd = [_tool(mode), "tx", "-w", str(MODES[mode]["weights"]), "-c", call, "-g", grid, str(SPEECH), str(out)]
    p = subprocess.run(cmd, capture_output=True, text=True, timeout=120)
    assert p.returncode == 0, (p.stdout + p.stderr)[-1000:]
    return out


def reference_rx(mode, tmp_path, modem_wav):
    """The reference receiver's own account of a modem file."""
    out = tmp_path / "ref_rx.wav"
    if mode == "PACEV1":
        return _pace_rx(out, modem_wav)
    p = subprocess.run([_tool(mode), "rx", str(MODES[mode]["weights"]), str(modem_wav), str(out)],
                       capture_output=True, text=True, timeout=120)
    text = p.stdout + p.stderr
    assert p.returncode == 0, text[-1000:]
    m = re.search(r"mean SNR while locked\s+(\S+) dB, last offset\s+(\S+) Hz, station\s*(.*)", text)
    assert m, f"no summary from the reference receiver:\n{text[-1000:]}"
    station = m.group(3).split()
    if station[:1] == ["(none)"]:
        station = []
    return {
        "locks": len(re.findall(r"\blocked\b\s+offset", text)),
        "snr": float(m.group(1)),
        "offset": float(m.group(2)),
        "call": station[0] if station else "",
        "grid": station[1] if len(station) > 1 else "",
        "speech": wav_info(out),
    }


def _pace_rx(out, modem_wav):
    """The same account from PACE's program, which writes another log."""
    p = subprocess.run([_tool("PACEV1"), "rx", "-v", "-w", str(MODES["PACEV1"]["weights"]), str(modem_wav), str(out)],
                       capture_output=True, text=True, timeout=120)
    text = p.stdout + p.stderr
    assert p.returncode == 0, text[-1000:]
    seconds = re.findall(r"s  (-?[\d.]+) dB, (-?[\d.]+) Hz, ", text)
    assert seconds, f"the reference receiver followed nothing:\n{text[-1000:]}"
    told = [h.split() for h in re.findall(r"heard (.*?) at ", text)]
    return {
        "locks": len(re.findall(r"\blocked, ", text)),
        "snr": sum(float(s) for s, _ in seconds) / len(seconds),
        "offset": float(seconds[-1][1]),
        "call": told[-1][0] if told else "",
        "grid": told[-1][1] if told and len(told[-1]) > 1 else "",
        "speech": voice_of(out),
    }


# ---------------------------------------------------------------------------
# against the reference programs
# ---------------------------------------------------------------------------

@pytest.mark.parametrize("rate", [48000, 8000])
@pytest.mark.parametrize("mode", ALL)
def test_reference_transmitter_decodes_in_our_receiver(tmp_path, mode, rate):
    modem = reference_tx(mode, tmp_path)
    seconds = wav_info(modem)["seconds"]
    theirs = reference_rx(mode, tmp_path, modem)
    r = dv_file(mode, "rx", modem, tmp_path / "speech.wav", "--rate", rate)

    locks, losses = events(r, "lock"), events(r, "lost")
    assert len(locks) == 1 and locks[0]["t"] < MODES[mode]["lock_s"], f"lock: {r['events']}"
    # One loss, at the end of the over: a gap or a slipped block on the way
    # in drops the lock in the middle.
    assert len(losses) == 1 and losses[0]["t"] > seconds - 0.6, f"lost mid-file: {r['events']}"
    # A wrong sample rate or passband reads as an offset.
    assert r["offsetMaxHz"] < 2.0, f"frequency offset up to {r['offsetMaxHz']:.2f} Hz on a clean file"
    # The same signal quality as their own receiver finds in it.
    assert abs(r["snrDb"] - theirs["snr"]) < 1.5, f"SNR {r['snrDb']:.1f} dB, the reference's {theirs['snr']:.1f}"
    ids = events(r, "id")
    assert ids and all((e["call"], e["grid"]) == ("K1FM", grid_read(mode, "FN30")) for e in ids), r["events"]

    # The speech their receiver makes of it: as long, as loud.
    out = wav_info(tmp_path / "speech.wav")
    if mode == "PACEV1":
        out = voice_of(tmp_path / "speech.wav")
    assert out["rate"] == 16000
    assert abs(out["seconds"] - theirs["speech"]["seconds"]) < 0.05, \
        f"{out['seconds']:.3f} s of speech, the reference's {theirs['speech']['seconds']:.3f}"
    assert abs(db(out["rms"], theirs["speech"]["rms"])) < 1.0, \
        f"speech rms {out['rms']:.0f}, the reference's {theirs['speech']['rms']:.0f}"


@pytest.mark.parametrize("rate", [48000, 16000, 8000])
@pytest.mark.parametrize("mode", ALL)
def test_our_transmitter_decodes_in_the_reference_receiver(tmp_path, mode, rate):
    modem = tmp_path / "our_tx.wav"
    t = dv_file(mode, "tx", SPEECH, modem, "--call", "K1FM", "--grid", "FN30", "--rate", rate)
    assert t["idSent"] is True
    assert wav_info(modem)["rate"] == 8000
    r = reference_rx(mode, tmp_path, modem)
    # What their receiver makes of their own transmitter, for comparison.
    ref = reference_rx(mode, tmp_path, reference_tx(mode, tmp_path))
    assert r["locks"] == 1, f"the reference receiver locked {r['locks']} time(s) on one over"
    assert (r["call"], r["grid"]) == ("K1FM", grid_read(mode, "FN30")), f"station read as {r['call']!r} {r['grid']!r}"
    assert abs(r["offset"]) < 2.0, f"the reference receiver finds our signal {r['offset']} Hz off"
    # (PACE's reading depends on when it sinks, which the speech decides, and
    # at 8 kHz the encoder is given other speech.)
    assert r["snr"] > ref["snr"] - MODES[mode].get("snr_margin", 1.5), f"SNR {r['snr']} dB, their own transmitter's {ref['snr']}"
    # A hole in our signal would cost speech.
    assert abs(r["speech"]["seconds"] - ref["speech"]["seconds"]) < 0.15, \
        f"{r['speech']['seconds']:.2f} s of speech, {ref['speech']['seconds']:.2f} from their transmitter"
    if rate >= 16000:
        assert abs(db(r["speech"]["rms"], ref["speech"]["rms"])) < 1.5
    else:
        # Rig audio at 8 kHz gives the encoder speech limited to 4 kHz, which
        # comes out about 2 dB quieter than the whole band their transmitter
        # was given.
        assert r["speech"]["rms"] > 300


@pytest.mark.parametrize("mode", ALL)
def test_our_level_is_the_reference_level(tmp_path, mode):
    ours = tmp_path / "our_tx.wav"
    dv_file(mode, "tx", SPEECH, ours, "--call", "K1FM", "--grid", "FN30")
    a, b = wav_info(ours), wav_info(reference_tx(mode, tmp_path))
    assert abs(db(a["rms"], b["rms"])) < 1.0, f"rms {a['rms']:.0f} vs the reference's {b['rms']:.0f}"
    assert abs(db(a["peak"], b["peak"])) < 1.0, f"peak {a['peak']} vs the reference's {b['peak']}"
    assert abs(a["seconds"] - b["seconds"]) < 0.05, f"{a['seconds']:.3f} s vs the reference's {b['seconds']:.3f} s"


@pytest.mark.parametrize("call,grid", [("W1AW", ""), ("EA8ABC", "IL18"), ("9A1A", "JN75")])
@pytest.mark.parametrize("mode", ALL)
def test_station_id_reaches_both_receivers(tmp_path, mode, call, grid):
    modem = tmp_path / "tx.wav"
    args = ["--call", call] + (["--grid", grid] if grid else [])
    t = dv_file(mode, "tx", SPEECH, modem, *args)
    assert t["idSent"] is True
    theirs = reference_rx(mode, tmp_path, modem)
    grid = grid_read(mode, grid)
    assert (theirs["call"], theirs["grid"]) == (call, grid), theirs
    r = dv_file(mode, "rx", modem, tmp_path / "rx.wav")
    ids = events(r, "id")
    assert ids, f"no station ID decoded: {r['events']}"
    assert all((e["call"], e["grid"]) == (call, grid) for e in ids), ids
    lock, lost = events(r, "lock")[0]["t"], events(r, "lost")[0]["t"]
    if MODES[mode]["id_at_end"]:
        # Sent in the pauses of the voice and at the end of the over.
        assert ids[-1]["t"] <= lost + 0.5, r["events"]
    else:
        # One block of the ID takes 4.8 s: the first is in by 6 s.
        assert ids[0]["t"] - lock < 6.0, r["events"]


@pytest.mark.parametrize("call", MODES["PACEV1"]["carries"])
def test_pace_carries_longer_callsigns(tmp_path, call):
    # In two halves, read by both receivers.
    modem = tmp_path / "tx.wav"
    assert dv_file("PACEV1", "tx", SPEECH, modem, "--call", call)["idSent"] is True
    assert reference_rx("PACEV1", tmp_path, modem)["call"] == call
    ids = events(dv_file("PACEV1", "rx", modem, tmp_path / "rx.wav"), "id")
    assert ids and all(e["call"] == call for e in ids), ids


def test_pace_sends_the_grid_in_a_long_over(tmp_path):
    # Callsign, callsign, grid: one of them in a pause of the speech, at most
    # every 10 s, so the grid is in after half a minute.  It is told with the
    # callsign it belongs to.
    with wave.open(str(SPEECH), "rb") as w:
        speech = w.readframes(w.getnframes())
    talk, modem = tmp_path / "talk.wav", tmp_path / "tx.wav"
    with wave.open(str(talk), "wb") as w:
        w.setnchannels(1); w.setsampwidth(2); w.setframerate(16000)
        w.writeframes((speech + bytes(2 * 24000)) * 4)
    dv_file("PACEV1", "tx", talk, modem, "--call", "K1FM", "--grid", "FN30")
    r = dv_file("PACEV1", "rx", modem, tmp_path / "rx.wav")
    assert len(events(r, "lock")) == 1, r["events"]
    told = [(e["call"], e["grid"]) for e in events(r, "id")]
    assert told == [("K1FM", ""), ("K1FM", "FN30")], r["events"]


@pytest.mark.parametrize("mode,call", [(m, c) for m in ALL for c in MODES[m].get("refuses", REFUSED)])
def test_callsign_the_mode_cannot_carry_is_not_sent(tmp_path, mode, call):
    # Not cut down to something that packs (K1FM for K1FM/P would be another
    # station's call).  The over still goes out and is copied.
    modem = tmp_path / "tx.wav"
    t = dv_file(mode, "tx", SPEECH, modem, "--call", call, "--grid", "FN30")
    assert t["idSent"] is False
    theirs = reference_rx(mode, tmp_path, modem)
    assert theirs["locks"] == 1 and theirs["call"] == "", theirs
    r = dv_file(mode, "rx", modem, tmp_path / "rx.wav")
    assert len(events(r, "lock")) == 1
    assert events(r, "id") == []


@pytest.mark.parametrize("mode", ALL)
def test_end_of_over_and_a_second_over(tmp_path, mode):
    modem = tmp_path / "tx.wav"
    t = dv_file(mode, "tx", SPEECH, modem, "--call", "K1FM", "--grid", "FN30", "--overs", 2)
    tail = MODES[mode]["tail_ms"]
    # What the web server waits for before it unkeys.
    assert t["tailMs"] == [tail, tail]
    expect = 2 * (t["inSeconds"] + tail / 1000) + 1.0        # 1 s unkeyed between them
    assert abs(t["outSeconds"] - expect) < 0.05, f"{t['outSeconds']:.3f} s, expected {expect:.3f}"

    # Their receiver hears two overs, each from its start.
    assert reference_rx(mode, tmp_path, modem)["locks"] == 2

    r = dv_file(mode, "rx", modem, tmp_path / "rx.wav")
    locks, losses, ids = events(r, "lock"), events(r, "lost"), events(r, "id")
    assert len(locks) == 2 and len(losses) == 2, r["events"]
    # The second over is a whole over of its own: it locks as fast.
    assert abs((locks[1]["t"] - losses[0]["t"] - 1.0) - locks[0]["t"]) < MODES[mode].get("second_lock_s", 0.3), r["events"]
    first = [e for e in ids if e["t"] <= losses[0]["t"] + 0.5]
    assert first and first[0]["call"] == "K1FM", ids
    if MODES[mode]["id_at_end"]:
        # NORA V2 and PACE V1 start each over's ID afresh.
        second = [e for e in ids if e["t"] > locks[1]["t"]]
        assert second and second[0]["call"] == "K1FM", ids
    # Mondrian and NORA V1: the library keeps the station it last read until
    # its receiver is reset, and gives the same one again in the second
    # over.  Whether that is told a second time is not settled, so nothing
    # is asserted about it here.


def test_mondrian_and_mondrian_lite_are_one_signal(tmp_path):
    # Two sizes of network for the same signal: each copies the other.
    for tx, rx in (("MONDRIAN", "MONDRIANLITE"), ("MONDRIANLITE", "MONDRIAN")):
        modem = tmp_path / f"{tx}.wav"
        dv_file(tx, "tx", SPEECH, modem, "--call", "K1FM", "--grid", "FN30")
        r = dv_file(rx, "rx", modem, tmp_path / "rx.wav")
        assert len(events(r, "lock")) == 1 and len(events(r, "lost")) == 1, r["events"]
        ids = events(r, "id")
        assert ids and ids[0]["call"] == "K1FM" and ids[0]["grid"] == "FN30", r["events"]
        assert wav_info(tmp_path / "rx.wav")["rms"] > 300


def test_modes_do_not_hear_each_other(tmp_path):
    # NORA V1, NORA V2, Mondrian and PACE V1 are four signals.  A receiver
    # that locked on another mode's over would show its station under the
    # wrong mode.
    for tx, rxs in (("NORAV1", ("NORAV2", "MONDRIAN", "PACEV1")), ("PACEV1", ("NORAV1", "NORAV2", "MONDRIAN")),
                    ("NORAV2", ("PACEV1",)), ("MONDRIAN", ("PACEV1",))):
        modem = tmp_path / f"{tx}.wav"
        dv_file(tx, "tx", SPEECH, modem, "--call", "K1FM", "--grid", "FN30")
        for rx in rxs:
            r = dv_file(rx, "rx", modem, tmp_path / "rx.wav")
            assert events(r, "id") == [], f"{rx} read a station from a {tx} over: {r['events']}"


# ---------------------------------------------------------------------------
# the weights files
# ---------------------------------------------------------------------------

def _cache_env(tmp_path):
    env = dict(os.environ)
    env["XDG_CACHE_HOME"] = str(tmp_path / "cache")
    return env


def _weights_in(cache):
    return sorted(Path(cache).rglob("*.bin"))


@pytest.mark.skipif(not sys.platform.startswith("linux"), reason="the cache directory is moved with XDG_CACHE_HOME (Linux)")
def test_weights_are_written_once_and_a_damaged_copy_is_replaced(tmp_path):
    exe = _wfweb()
    env = _cache_env(tmp_path)

    def run():
        p = subprocess.run([exe, "--dv-file", "NORAV1", "tx", str(SPEECH), str(tmp_path / "x.wav"),
                            "--call", "K1FM"], capture_output=True, text=True, timeout=120, env=env)
        assert p.returncode == 0, p.stderr[-1500:]
        return wav_info(tmp_path / "x.wav")

    first = run()
    files = _weights_in(env["XDG_CACHE_HOME"])
    # Only the mode that was opened: the others stay inside the binary.
    assert [f.name for f in files] == ["nora.bin"], files
    good = hashlib.sha256(files[0].read_bytes()).hexdigest()
    assert good == hashlib.sha256(MODES["NORAV1"]["weights"].read_bytes()).hexdigest()
    stamp = files[0].stat().st_mtime_ns

    run()
    assert files[0].stat().st_mtime_ns == stamp, "a good copy was written again"

    # A copy that is not the file the mode was added with is never loaded:
    # same length, one byte changed in the middle of the network.
    data = bytearray(files[0].read_bytes())
    data[len(data) // 2] ^= 0xFF
    files[0].write_bytes(data)
    again = run()
    assert hashlib.sha256(files[0].read_bytes()).hexdigest() == good, "the damaged copy was left in place"
    assert again["rms"] == pytest.approx(first["rms"]), "the over made from the replaced copy differs"


def test_weights_hashes_in_the_source_are_the_submodules(tmp_path):
    # The server (src/dvweights.cpp) and the Standalone worker
    # (dv-modem-worker.js) each name every file's SHA-256, and the worker
    # its length; a moved pin with new weights must change both, or no mode
    # opens.
    src = (PROJECT_ROOT / "src" / "dvweights.cpp").read_text()
    server = dict(re.findall(r'\{\s*"([\w.]+\.bin)",\s*"([0-9a-f]{64})"', src))
    js = (PROJECT_ROOT / "resources" / "web-standalone" / "wasm" / "dv-modem-worker.js").read_text()
    worker = {name: (int(size), sha) for name, size, sha in re.findall(
        r"'([\w.]+\.bin)':\s*\{[^}]*?bytes:\s*(\d+),\s*sha256:\s*'([0-9a-f]{64})'", js, re.S)}
    # rade2rx.bin is the second receiver of RADE V2: test_rade2rx.py.
    names = {m["weights"].name for m in MODES.values()} | {"rade2rx.bin"}
    assert set(server) == names, server
    assert set(worker) == names, worker
    for m in MODES.values():
        f = m["weights"]
        if not f.exists():
            pytest.skip("submodules not checked out")
        data = f.read_bytes()
        sha = hashlib.sha256(data).hexdigest()
        assert server[f.name] == sha, f"{f.name}: the hash in dvweights.cpp is not the submodule's file"
        assert worker[f.name] == (len(data), sha), f"{f.name}: the worker's table is not the submodule's file"


def test_mode_tables_agree():
    # The server's table (src/dvmodes.cpp), the pages' (dv-modes.js), the
    # Standalone session's list and the worker's modules name the same modes,
    # with the same TX gain where both have one.
    cpp = (PROJECT_ROOT / "src" / "dvmodes.cpp").read_text()
    server = {i: float(g) for i, g in re.findall(
        r'\{\s*"(\w+)",\s*"[^"]+",\s*"\w*",\s*"\w*",\s*([\d.]+)f', cpp)}
    js = (PROJECT_ROOT / "resources" / "web-shared" / "dv-modes.js").read_text()
    pages = {i: float(g) for i, g in re.findall(r"\{\s*id:\s*'(\w+)'[^}]*?txGain:\s*([\d.]+)", js, re.S)}
    assert server == pages, f"server {server}\npages  {pages}"
    # ... and the same spotting service: the page's reporter dot follows it.
    service = dict(re.findall(r'\{\s*"(\w+)",\s*"[^"]+",\s*"(\w*)"', cpp))
    told = dict(re.findall(r"\{\s*id:\s*'(\w+)',\s*reporter:\s*'(\w*)'", js))
    assert service == told, f"server {service}\npages  {told}"
    assert set(ALL) < set(server)
    for i in re.findall(r"short:\s*'([^']*)'", js):
        assert 0 < len(i) <= 4, f"short name {i!r} is longer than the phone's mode tile holds"
    session = (PROJECT_ROOT / "resources" / "web-standalone" / "transport" / "dv-session.js").read_text()
    listed = re.search(r"WfDvSession\.MODES = \[([^\]]*)\]", session).group(1)
    assert set(re.findall(r"'(\w+)'", listed)) == set(server), listed
    worker = (PROJECT_ROOT / "resources" / "web-standalone" / "wasm" / "dv-modem-worker.js").read_text()
    modules = re.search(r"const MODULES = \{(.*?)\n\};", worker, re.S).group(1)
    assert set(re.findall(r"^\s*(\w+):\s*\{", modules, re.M)) == set(server), modules
