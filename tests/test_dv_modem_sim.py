"""Digital voice in the Standalone build: the worker, its host and the
session both browser transports use, under node (tests/dv_modem_sim.mjs).

The first test runs them around a stand-in for the codec module and needs
nothing but node: message order, audio that overflows the transfer buffer,
the over's begin and end, the unkey delay, the TX gain, MON, the station ID,
the status messages the page reads.

The second runs the real WebAssembly module (resources/web-standalone/wasm/
rade.mjs + rade.wasm, built by tools/build-rade-wasm.sh from the sources the
server compiles) and puts it back to back with the server's modem
(`wfweb --dv-file`) and with the mode's reference programs, as
test_dv_interop.py does for the server:

  browser transmitter -> server receiver       lock, the station ID
  browser transmitter -> reference receiver    their program's verdict
  browser transmitter vs server transmitter    same level for the same speech
  reference transmitter -> browser receiver    lock held to the end, speech
  browser -> browser                           the ID, two overs, the tail

It also checks that the decoder keeps real time with room to spare, and
that the module has not grown past what a page should download.

The same for Mondrian, Mondrian Lite, NORA V1, NORA V2 and PACE V1, whose module is
vocoder.mjs + vocoder.wasm (tools/build-vocoder-wasm.sh) and whose networks
are weights files the worker fetches and checks.

The third is the page itself: tests/dv_browser.mjs on two Standalone
virtual rigs in Chromium, speech from its fake microphone (A to B and back
with the callsign shown, MON, ID NOT SENT, off when the rig leaves the voice
modes; then the list of six modes, an over in Mondrian / Mondrian Lite,
NORA V1 and NORA V2 with callsign and grid, a switch from one mode to
another, the phone's mode tile, ?m=<id>, the weights kept in the browser).
"""

import json
import shutil
import subprocess

import pytest

import test_dv_vocoder_interop as vocoder
from conftest import PROJECT_ROOT
from test_dv_interop import (FRAME_S, SPEECH, db, dv_file, events, reference_rx,
                             reference_tx, wav_info)

SIM = PROJECT_ROOT / "tests" / "dv_modem_sim.mjs"
WASM_DIR = PROJECT_ROOT / "resources" / "web-standalone" / "wasm"


def _node(*args, timeout=900):
    if not shutil.which("node"):
        pytest.skip("node unavailable")
    return subprocess.run(["node", str(SIM), *[str(a) for a in args]],
                          capture_output=True, text=True, timeout=timeout)


def _module_is_v2(name="rade.wasm"):
    """True when the committed module is the digital voice engine's build
    (it exports wfweb_dv_open), not one from before RADE V2."""
    wasm = WASM_DIR / name
    if not wasm.exists() or not shutil.which("node"):
        return False
    script = ("const fs=require('fs');"
              "const m=new WebAssembly.Module(fs.readFileSync(process.argv[1]));"
              "console.log(WebAssembly.Module.exports(m).some(e=>e.name==='wfweb_dv_open'));")
    out = subprocess.run(["node", "-e", script, str(wasm)], capture_output=True, text=True, timeout=120)
    return out.stdout.strip() == "true"


def test_worker_host_and_session_plumbing():
    r = _node()
    assert r.returncode == 0, r.stdout[-4000:] + r.stderr[-2000:]
    assert "all passed" in r.stdout


def test_committed_module_is_the_rade_v2_build():
    """The page's worker calls the engine's exports; a rade.wasm from before
    RADE V2 has none of them and digital voice cannot start."""
    if not shutil.which("node"):
        pytest.skip("node unavailable")
    assert _module_is_v2(), "resources/web-standalone/wasm/rade.wasm is not the RADE V2 build: run tools/build-rade-wasm.sh"


@pytest.mark.parametrize("receiver", ["original", "rade2rx"])
def test_real_module_against_server_and_reference(tmp_path, receiver):
    if not _module_is_v2():
        pytest.skip("rade.wasm is not the RADE V2 build (tools/build-rade-wasm.sh)")
    if not SPEECH.exists():
        pytest.skip(f"no speech sample at {SPEECH}")
    shutil.copy(SPEECH, tmp_path / "speech.wav")
    reference_tx(tmp_path)                      # tmp_path / ref_tx.wav, 8 kHz

    if receiver == "rade2rx" and not (PROJECT_ROOT / "resources/rade2-rx/voice.bin").exists():
        pytest.skip("resources/rade2-rx not checked out")
    r = _node("--real", tmp_path, "--receiver", receiver)
    assert r.returncode == 0, r.stdout[-6000:] + r.stderr[-2000:]
    lines = [l for l in r.stdout.splitlines() if l.startswith("REPORT ")]
    assert lines, r.stdout[-2000:]
    report = json.loads(lines[-1][len("REPORT "):])
    print(json.dumps(report, indent=1))

    # Real time with room to spare on the machine that runs the tests; a
    # browser on a slower one has the margin.
    assert report["rxOwn"]["cpuPerSecond"] < 0.5, f"decoding takes {report['rxOwn']['cpuPerSecond']:.2f} s per second of audio"
    assert report["txSecondsPerSecond"] < 0.5, f"encoding takes {report['txSecondsPerSecond']:.2f} s per second of audio"
    assert report["wasmBytes"] < 40_000_000, f"rade.wasm is {report['wasmBytes']} bytes"

    # The browser's signal in the server's receiver.
    ours = tmp_path / "wasm_tx.wav"
    seconds = wav_info(ours)["seconds"]
    rx = dv_file("RADEV2", "rx", ours, tmp_path / "server_speech.wav", "--rate", 48000)
    locks, losses = events(rx, "lock"), events(rx, "lost")
    assert len(locks) == 1 and locks[0]["t"] < 1.0, rx["events"]
    assert len(losses) == 1 and losses[0]["t"] > seconds - 0.3, rx["events"]
    assert rx["offsetMaxHz"] < 2.0 and rx["snrDb"] > 10.0
    ids = events(rx, "id")
    assert ids and all(e["call"] == "F/K1FM/P" for e in ids), rx["events"]

    # ... and in the reference receiver.
    ref = reference_rx(tmp_path, tmp_path / "wasm_tx_8k.wav")
    frames = int(wav_info(tmp_path / "speech.wav")["seconds"] / FRAME_S)
    assert ref["eoo"], "the reference receiver found no end of over in the browser's signal"
    assert ref["valid"] >= frames - 12, f"{ref['valid']} valid frames of {frames}"
    assert ref["mistuned"] == 0 and ref["snr"] > 10.0

    # Same speech, same level as the server's transmitter (both without the
    # mode's TX gain, which the page and the server apply after the modem).
    server = dv_file("RADEV2", "tx", tmp_path / "speech.wav", tmp_path / "server_tx.wav", "--rate", 48000)
    theirs, mine = wav_info(tmp_path / "server_tx.wav"), wav_info(tmp_path / "wasm_tx_8k.wav")
    assert abs(db(mine["rms"], theirs["rms"])) < 1.0, f"browser {mine['rms']:.0f} vs server {theirs['rms']:.0f} rms"
    assert abs(mine["seconds"] - theirs["seconds"]) < 0.05
    assert server["tailMs"] == report["tailMs"][:1]


def test_committed_vocoder_module_is_the_engine_build():
    """Mondrian, NORA and PACE on the Standalone page need wasm/vocoder.wasm."""
    if not shutil.which("node"):
        pytest.skip("node unavailable")
    assert _module_is_v2("vocoder.wasm"), \
        "resources/web-standalone/wasm/vocoder.wasm is missing or not the engine's build: run tools/build-vocoder-wasm.sh"
    # Code only: the networks are fetched as files.
    assert (WASM_DIR / "vocoder.wasm").stat().st_size < 2_000_000


def test_rade2rx_decodes_the_same_in_the_browser_module_and_the_server(tmp_path):
    """The project's own weak recording (three stretches of signal) at the
    rig's rate, through rade.wasm and through the server's build."""
    received = PROJECT_ROOT / "resources" / "rade2-rx" / "test" / "received.wav"
    if not received.exists():
        pytest.skip("resources/rade2-rx not checked out")
    r = _node("--decode", "RADEV2", "rade2rx", received, tmp_path / "wasm.wav")
    assert r.returncode == 0, r.stdout[-3000:] + r.stderr[-2000:]
    report = json.loads([l for l in r.stdout.splitlines() if l.startswith("REPORT ")][-1][len("REPORT "):])
    server = dv_file("RADEV2", "rx", received, tmp_path / "server.wav", "--rate", 8000, "--receiver", "rade2rx")
    assert report["locks"] == len(events(server, "lock")) == 3
    a, b = wav_info(tmp_path / "wasm.wav"), wav_info(tmp_path / "server.wav")
    assert abs(a["seconds"] - server["outSeconds"]) < 0.02 and a["seconds"] > 6
    # 8 kHz against 16 kHz files: the levels differ by what lies above 4 kHz.
    assert -2.0 < db(a["rms"], b["rms"]) < 0.5
    assert report["cpuPerSecond"] < 0.6


@pytest.mark.parametrize("mode", vocoder.ALL)
def test_real_vocoder_module_against_server_and_reference(tmp_path, mode):
    if not _module_is_v2("vocoder.wasm"):
        pytest.skip("vocoder.wasm is not built (tools/build-vocoder-wasm.sh)")
    if not SPEECH.exists():
        pytest.skip(f"no speech sample at {SPEECH}")
    shutil.copy(SPEECH, tmp_path / "speech.wav")
    vocoder.reference_tx(mode, tmp_path)        # tmp_path / ref_tx.wav, 8 kHz, K1FM FN30

    r = _node("--real", tmp_path, "--mode", mode)
    assert r.returncode == 0, r.stdout[-6000:] + r.stderr[-2000:]
    lines = [l for l in r.stdout.splitlines() if l.startswith("REPORT ")]
    assert lines, r.stdout[-2000:]
    report = json.loads(lines[-1][len("REPORT "):])
    print(json.dumps(report, indent=1))

    # Real time with room to spare on the machine that runs the tests.
    # Mondrian's receiver is the heaviest of the five (0.23 s per second of
    # audio on a laptop).
    assert report["rxOwn"]["cpuPerSecond"] < 0.7, f"decoding takes {report['rxOwn']['cpuPerSecond']:.2f} s per second of audio"
    assert report["txSecondsPerSecond"] < 0.5, f"encoding takes {report['txSecondsPerSecond']:.2f} s per second of audio"

    spec = vocoder.MODES[mode]
    # The browser's signal in the server's receiver.
    ours = tmp_path / "wasm_tx.wav"
    seconds = wav_info(ours)["seconds"]
    rx = dv_file(mode, "rx", ours, tmp_path / "server_speech.wav", "--rate", 48000)
    locks, losses = events(rx, "lock"), events(rx, "lost")
    assert len(locks) == 1 and locks[0]["t"] < spec["lock_s"], rx["events"]
    assert len(losses) == 1 and losses[0]["t"] > seconds - 0.6, rx["events"]
    assert rx["offsetMaxHz"] < 2.0 and rx["snrDb"] > spec.get("min_snr", 10.0)
    ids = events(rx, "id")
    assert ids and all((e["call"], e["grid"]) == ("K1FM", vocoder.grid_read(mode, "FN30")) for e in ids), rx["events"]

    # ... and in the reference receiver.
    ref = vocoder.reference_rx(mode, tmp_path, tmp_path / "wasm_tx_8k.wav")
    assert ref["locks"] == 1, ref
    assert (ref["call"], ref["grid"]) == ("K1FM", vocoder.grid_read(mode, "FN30")), ref
    assert abs(ref["offset"]) < 2.0 and ref["snr"] > spec.get("min_snr", 10.0), ref

    # Same speech, same level and length as the server's transmitter (both
    # without the mode's TX gain, which the page and the server apply after
    # the modem), and the same tail to wait for.
    server = dv_file(mode, "tx", tmp_path / "speech.wav", tmp_path / "server_tx.wav",
                     "--call", "K1FM", "--grid", "FN30", "--rate", 48000)
    theirs, mine = wav_info(tmp_path / "server_tx.wav"), wav_info(tmp_path / "wasm_tx_8k.wav")
    assert abs(db(mine["rms"], theirs["rms"])) < 1.0, f"browser {mine['rms']:.0f} vs server {theirs['rms']:.0f} rms"
    assert abs(mine["seconds"] - theirs["seconds"]) < 0.05
    assert server["tailMs"] == report["tailMs"][:1] == [spec["tail_ms"]]


def test_dv_browser():
    """Digital voice on the Standalone page, two virtual rigs sharing the
    browser air bus: STARTING then the indicator, an over each way with real
    speech and the callsign shown, the key held for the end of over, MON
    giving the page the channel untouched, ID NOT SENT for a callsign the ID
    cannot carry; the receiver of RADE V2 (damaged weights told, RADE2-RX
    chosen, changed twice during an over, remembered); off when the rig goes to CW; then the other modes: the
    MODE grid's list, overs in Mondrian / Mondrian Lite, NORA V1, NORA V2 and PACE V1
    with callsign and grid, nothing left of the mode before after a switch,
    the short name on a phone's mode tile, ?m=NORAV1, the weights files
    downloaded once (dv_browser.mjs).  Needs playwright-core and a Chromium;
    skipped without them."""
    if not _module_is_v2():
        pytest.skip("rade.wasm is not the RADE V2 build (tools/build-rade-wasm.sh)")
    if not _module_is_v2("vocoder.wasm"):
        pytest.skip("vocoder.wasm is not built (tools/build-vocoder-wasm.sh)")
    script = str(PROJECT_ROOT / "tests" / "dv_browser.mjs")
    probe = subprocess.run(["node", script, "--probe"], check=False, capture_output=True, text=True, timeout=60)
    if probe.returncode != 0:
        pytest.skip("no playwright-core / Chromium / speech sample: " + probe.stdout.strip())
    result = subprocess.run(["node", script], check=False, capture_output=True, text=True, timeout=900)
    assert result.returncode == 0, result.stdout + result.stderr
