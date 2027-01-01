"""Digital voice to a LAN rig: the modem signal reaches the rig whole.

These modes are OFDM frames on a fixed clock.  A receiver finds the frame
timing once, at the start of the over, and is told the over has ended by its
last frame.  Measured on files with NORA V2 (2026-12-28):

- 10 ms of silence put into the stream costs 1.5 to 4.5 s of speech (the
  decoder goes on with the old timing and gives noises until the receiver
  has found the new one), 10 ms dropped the rest of the over;
- an over whose last half second is missing keeps the receiver in sync, and
  decoding noise, for 4.6 to 6 s after it.

So the audio between the encoder and the rig may neither pause nor lose its
end.  The encoder hands over a whole frame at a time (120 ms in NORA and
Mondrian) and is fed by a microphone that arrives over a network, in bursts;
the pacer (ModemTxPacer) sends it on at the rig's rate, a cushion behind.

Here the mock rig keeps the TX audio it is sent.  Two overs of real speech
go out in NORA V2 with the microphone arriving in bursts, as over Wi-Fi, and
what the rig got is decoded by `wfweb --dv-file`: each over locks once, is
decoded whole and ends on its end-of-over frame.
"""

import json
import math
import random
import re
import struct
import threading
import time
import wave

import pytest

from conftest import (_find_free_port, _launch_wfweb, _run_on_loop, _stop_wfweb,
                      ws_connect)
from mock_radio import (_HEADER_SIZE, _PT_ARE_YOU_THERE, _PT_DATA, _PT_I_AM_HERE,
                        MockIcomRadio)
from test_dv_interop import SPEECH, dv_file, events

RATE = 48000
FRAME = 128             # samples per mic frame, as the page's worklet sends
AUDIO_HEADER = 0x18
OVER_S = 6.0
LEAD_S = 0.7                # the microphone before the first key
KEY_PHASE_S = 0.05          # the key goes down this far into a burst cycle
RIG_BUFFER_S = 0.150    # what the rig holds before it plays (our TX latency setting)


class CaptureRadio(MockIcomRadio):
    """MockIcomRadio that answers on the audio port and keeps the TX audio."""

    def __init__(self, *a, **kw):
        super().__init__(*a, **kw)
        self.tx = []            # (arrival, send sequence, PCM bytes)

    def _on_packet(self, data, addr, label, proto):
        super()._on_packet(data, addr, label, proto)
        if label != "audio":
            return
        ptype = struct.unpack_from("<H", data, 4)[0]
        if len(data) == _HEADER_SIZE and ptype == _PT_ARE_YOU_THERE:
            sender = struct.unpack_from("<I", data, 8)[0]
            proto.send(self._ctrl_pkt(_PT_I_AM_HERE, 0, sender), addr)
        elif len(data) > AUDIO_HEADER and ptype == _PT_DATA:
            n = struct.unpack_from(">H", data, 0x16)[0]
            if n == len(data) - AUDIO_HEADER:
                seq = struct.unpack_from(">H", data, 0x12)[0]
                self.tx.append((time.monotonic(), seq, bytes(data[AUDIO_HEADER:])))


def on_the_air(packets):
    """The overs a rig would have sent: audio played at 48 kHz from
    RIG_BUFFER_S after the first packet; a packet that comes after the rig
    ran out leaves a hole as long as it was late.  Returns a list of
    (int16 bytes, holes in ms)."""
    overs, pcm, holes, end = [], bytearray(), [], None
    seen = set()
    for t, seq, data in packets:
        if seq in seen:         # a retransmission
            continue
        seen.add(seq)
        if end is None or t - end > 0.4:
            if pcm:
                overs.append((bytes(pcm), holes))
            pcm, holes, end = bytearray(), [], t + RIG_BUFFER_S
        elif t > end:
            late = t - end
            holes.append(round(late * 1000))
            pcm += bytes(2 * int(late * RATE))
            end = t
        pcm += data
        end += len(data) / 2 / RATE
    if pcm:
        overs.append((bytes(pcm), holes))
    return overs


def speech_48k():
    """The test speech at the microphone's rate (linear interpolation: it is
    a voice for an encoder, not a measurement)."""
    with wave.open(str(SPEECH), "rb") as w:
        assert w.getframerate() == 16000 and w.getnchannels() == 1
        n = w.getnframes()
        s = struct.unpack(f"<{n}h", w.readframes(n))
    out = []
    for i in range(n - 1):
        a, b = s[i], s[i + 1]
        out += [a, (2 * a + b) // 3, (a + 2 * b) // 3]
    return out


@pytest.fixture
def lan_rig(event_loop, tmp_path):
    if not SPEECH.exists():
        pytest.skip(f"no speech sample at {SPEECH} (rade_c submodule not checked out)")
    radio = CaptureRadio()
    _run_on_loop(event_loop, radio.start())
    proc = None
    try:
        proc, port = _launch_wfweb(radio, event_loop, _find_free_port(), "0x98",
                                   str(tmp_path / "home"))
        yield radio, proc, port
    finally:
        if proc is not None:
            _stop_wfweb(proc)
        _run_on_loop(event_loop, radio.stop())


def run_overs(proc, port, mode, overs, burst_ms):
    """Key `overs` overs of speech in `mode`.  The microphone is held back
    for burst_ms twice a second and then arrives at once."""
    speech = speech_48k()
    with ws_connect(port, proc) as ws:
        stop = threading.Event()

        def drain():            # the server talks a lot; keep the socket read
            while not stop.is_set():
                try:
                    ws.recv(timeout=0.2)
                except TimeoutError:
                    continue
                except Exception:
                    return

        threading.Thread(target=drain, daemon=True).start()
        ws.send(json.dumps({"cmd": "setFreeDV", "enabled": True, "mode": mode}))
        time.sleep(1.5)
        ws.send(json.dumps({"cmd": "enableMic", "value": True, "device": "test"}))

        # The key goes down early in the half second the bursts come in, so
        # that the encoder's first frame (120 ms of microphone) is on time.
        # Left to chance that frame was often a held one itself: the pacer's
        # clock then started late, and no later burst was late against it.
        start = time.monotonic()
        if burst_ms:
            start = math.ceil((start + LEAD_S) * 2) / 2 + KEY_PHASE_S - LEAD_S
            time.sleep(max(0.0, start - time.monotonic()))
        seq = 0

        def stream(seconds):
            nonlocal seq
            until = time.monotonic() + seconds
            while time.monotonic() < until:
                at = (seq * FRAME) % (len(speech) - FRAME)
                ws.send(struct.pack("<BBHH", 0x03, 0, seq & 0xFFFF, 0)
                        + struct.pack(f"<{FRAME}h", *speech[at:at + FRAME]))
                seq += 1
                due = start + seq * FRAME / RATE
                if burst_ms:
                    # The frames of the last burst_ms of every half second
                    # wait for its end.
                    half = int(due * 2) / 2 + 0.5
                    if due > half - burst_ms / 1000:
                        due = half
                d = due - time.monotonic()
                if d > 0:
                    time.sleep(d)

        stream(LEAD_S)
        for _ in range(overs):
            ws.send(json.dumps({"cmd": "setPTT", "value": True}))
            stream(OVER_S)
            ws.send(json.dumps({"cmd": "setPTT", "value": False}))
            stream(2.5)         # covers the delayed unkey, mic still on
        ws.send(json.dumps({"cmd": "enableMic", "value": False}))
        time.sleep(0.5)
        stop.set()


def with_band_noise(padded, signal, down_db=20):
    """`padded` (int16 bytes) with noise `down_db` under `signal`'s level."""
    sig = struct.unpack(f"<{len(signal) // 2}h", signal)
    sigma = math.sqrt(sum(v * v for v in sig) / len(sig)) / 10 ** (down_db / 20)
    rng = random.Random(1)
    x = struct.unpack(f"<{len(padded) // 2}h", padded)
    return struct.pack(f"<{len(x)}h", *[max(-32768, min(32767, int(v + rng.gauss(0, sigma)))) for v in x])


def pacer_log(proc):
    with open(proc.output_path, encoding="utf-8", errors="replace") as f:
        text = f.read()
    return re.findall(r"LAN modem TX - .*", text), [int(n) for n in re.findall(r"ran dry (\d+) time", text)]


# PACE V1 has the longest end of over (its tail is 0.7 to 1.8 s: the speech
# that waited, the callsign, the closing chirps).
@pytest.mark.parametrize("mode,tail_s", [("NORAV2", 1.2), ("PACEV1", 1.9)])
@pytest.mark.parametrize("burst_ms", [0, 80])
def test_over_reaches_the_rig_whole(lan_rig, tmp_path, burst_ms, mode, tail_s):
    radio, proc, port = lan_rig
    run_overs(proc, port, mode, overs=2, burst_ms=burst_ms)
    lines, dry = pacer_log(proc)
    overs = on_the_air(radio.tx)
    assert len(overs) == 2, f"{len(overs)} burst(s) of TX audio for 2 overs; pacer: {lines}"

    for i, (pcm, holes) in enumerate(overs):
        seconds = len(pcm) / 2 / RATE
        # The over, its last frame and the end-of-over signal (NORA V2: 0.5 s).
        assert OVER_S < seconds < OVER_S + tail_s, f"over {i + 1}: {seconds:.2f} s of audio reached the rig"
        assert not holes, f"over {i + 1}: the rig ran out of audio, hole(s) of {holes} ms; pacer: {lines}"

        path = tmp_path / f"over{i + 1}.wav"
        with wave.open(str(path), "wb") as w:
            w.setnchannels(1); w.setsampwidth(2); w.setframerate(RATE)
            # A second of a band's noise before and after, 20 dB under the
            # signal, as a receiver hears it.  Not silence: a signal that
            # falls away to nothing is let go by the modem's own guard
            # (test_dv_rx_guard.py), which would hide a lost end of over.
            w.writeframes(with_band_noise(bytes(2 * RATE) + pcm + bytes(2 * RATE), pcm))
        r = dv_file(mode, "rx", path, tmp_path / f"over{i + 1}_speech.wav")
        locks, losses = events(r, "lock"), events(r, "lost")
        assert len(locks) == 1 and len(losses) == 1, \
            f"over {i + 1}: the receiver lost the signal on the way: {r['events']}; pacer: {lines}"
        assert locks[0]["t"] < 1.0 + 1.0, f"over {i + 1}: locked late: {r['events']}"
        # Let go at the end-of-over frame, not seconds of noise later.
        assert losses[0]["t"] < 1.0 + seconds + 0.5, \
            f"over {i + 1}: the end of the over did not reach the rig: {r['events']}; pacer: {lines}"
        # Decoded from start to end: the speech is about as long as the over.
        assert r["outSeconds"] > OVER_S - 1.0, \
            f"over {i + 1}: {r['outSeconds']:.2f} s of speech decoded from {seconds:.2f} s; {r['events']}"

    assert dry and all(n == 0 for n in dry), f"the pacer ran out of audio in an over: {lines}"

    # Each over is reported: what the rig's meters made of the signal and
    # the level of the input it went in by.
    with open(proc.output_path, encoding="utf-8", errors="replace") as f:
        reports = re.findall(r"digital voice over - power meter peak [\d.]+, ALC meter peak [\d.]+, (?:LAN|USB) mod level .*", f.read())
    assert len(reports) == 2, f"one report per over: {reports}"


def test_cushion_grows_with_a_microphone_that_comes_in_long_bursts(lan_rig):
    """A link that holds the microphone back for a quarter of a second at a
    time: longer than the cushion an over starts with.  The first burst is a
    hole; the cushion then grows by how late it was, and the second over,
    with the same bursts, has none."""
    radio, proc, port = lan_rig
    run_overs(proc, port, "NORAV2", overs=2, burst_ms=250)
    lines, dry = pacer_log(proc)
    assert len(dry) == 2, f"two overs, {len(dry)} pacer summaries: {lines}"
    assert 1 <= dry[0] <= 2, f"first over: the pacer ran dry {dry[0]} time(s); {lines}"
    assert dry[1] == 0, f"second over: the cushion did not learn the bursts; {lines}"
    cushion = [int(n) for n in re.findall(r"cushion (\d+) ms", "\n".join(lines))]
    assert cushion and 150 < cushion[-1] <= 400, f"cushion after the bursts: {cushion}; {lines}"
