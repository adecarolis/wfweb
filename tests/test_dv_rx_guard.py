"""A receiver must not stay in sync on a signal that is not there any more.

The receivers tell a signal that has gone by the noise that follows it.  With
little or none they stay in sync: NORA V2, after an over that ended without
its end-of-over signal, for 6 s with the noise 30 dB under the signal, 10 s
at 60 dB, 19 s to for good in digital silence (#187, 2026-12-28).  That is a
strong station whose over was cut, a rig that mutes its receiver while it
transmits, a squelch that closes.  DvEngine::rx lets go of a signal whose
audio has fallen 30 dB under what it was, or to nothing, for 0.6 s.

Here: `wfweb --dv-file <mode> rx` (the real DvModem) on files made from the
mode's own transmitter:

  * an over cut 0.6 s before its end, then digital silence or noise 45 dB
    under it: let go within a second (every mode);
  * the same with the noise 20 dB under the signal: that is a band, and the
    receiver is left to its own judgement;
  * a whole over is decoded to its end with 0.3 s of silence inside it (lost
    audio) and through a 25 dB fade of 2 s: the guard must not cut a signal
    that is still there.
"""

import math
import random
import struct
import wave

import pytest

from test_dv_interop import SPEECH, dv_file, events

RATE = 8000
# (mode, receiver, seconds within which it must have let go).  RADE V2's
# original receiver has no reset that ends its sync; it lets go by itself
# two seconds into silence, which is no fault.
MODES = [("NORAV2", None, 1.0), ("NORAV1", None, 1.0), ("MONDRIAN", None, 1.0),
         ("PACEV1", None, 1.0),
         ("RADEV2", "rade2rx", 1.0), ("RADEV2", "original", 2.5)]


def read(path):
    with wave.open(str(path), "rb") as w:
        assert w.getframerate() == RATE and w.getnchannels() == 1
        n = w.getnframes()
        return list(struct.unpack(f"<{n}h", w.readframes(n)))


def write(path, samples):
    with wave.open(str(path), "wb") as w:
        w.setnchannels(1); w.setsampwidth(2); w.setframerate(RATE)
        w.writeframes(struct.pack(f"<{len(samples)}h",
                                  *[max(-32768, min(32767, int(round(v)))) for v in samples]))


def rms(samples):
    return math.sqrt(sum(v * v for v in samples) / len(samples))


def with_noise(samples, sigma, seed=1):
    rng = random.Random(seed)
    return [v + rng.gauss(0, sigma) for v in samples]


@pytest.fixture(scope="module")
def overs(tmp_path_factory):
    """Each mode's own signal for the speech sample, at the modem rate."""
    d = tmp_path_factory.mktemp("guard")
    out = {}

    def get(mode):
        if mode not in out:
            path = d / f"{mode}.wav"
            dv_file(mode, "tx", SPEECH, path, "--call", "K1FM", "--grid", "FN30")
            out[mode] = read(path)
        return out[mode]
    return get


def receive(mode, samples, tmp_path, receiver=None):
    path = tmp_path / "in.wav"
    write(path, samples)
    more = ["--receiver", receiver] if receiver else []
    r = dv_file(mode, "rx", path, tmp_path / "speech.wav", "--rate", RATE, *more)
    return r, events(r, "lock"), events(r, "lost")


LEAD = 2 * RATE     # silence ahead of the signal


@pytest.mark.parametrize("mode,receiver,within", MODES, ids=[f"{m[0]}-{m[1]}" if m[1] else m[0] for m in MODES])
@pytest.mark.parametrize("after", ["silence", "faint noise"])
def test_a_signal_that_falls_away_is_let_go(overs, tmp_path, mode, receiver, within, after):
    sig = overs(mode)
    cut = sig[: len(sig) - int(0.6 * RATE)]
    x = [0] * LEAD + cut + [0] * (25 * RATE)
    if after == "faint noise":
        x = with_noise(x, rms(cut) / 10 ** (45 / 20))
    end = (LEAD + len(cut)) / RATE
    r, locks, losses = receive(mode, x, tmp_path, receiver)
    assert len(locks) == 1, f"{mode}: {r['events']}"
    assert losses and losses[0]["t"] < end + within, \
        f"{mode}: still in sync {('%.1f s' % (losses[0]['t'] - end)) if losses else 'to the end of the file'} " \
        f"after the signal fell away: {r['events']}"
    assert len(losses) == 1, f"{mode}: {r['events']}"


def test_a_band_is_left_to_the_receiver(overs, tmp_path):
    """Noise 20 dB under the signal is what follows an over on the air: the
    guard does not act there, and the receiver's own time applies."""
    sig = overs("NORAV2")
    cut = sig[: len(sig) - int(0.6 * RATE)]
    x = with_noise([0] * LEAD + cut + [0] * (25 * RATE), rms(cut) / 10)
    end = (LEAD + len(cut)) / RATE
    r, locks, losses = receive("NORAV2", x, tmp_path)
    assert len(locks) == 1 and len(losses) == 1, r["events"]
    assert losses[0]["t"] > end + 2.0, f"let go by the guard with the band's noise still there: {r['events']}"


@pytest.mark.parametrize("mode", ["NORAV2", "RADEV2"])
def test_lost_audio_inside_an_over_does_not_end_it(overs, tmp_path, mode):
    sig = list(overs(mode))
    at = 4 * RATE
    sig[at: at + int(0.3 * RATE)] = [0] * int(0.3 * RATE)
    x = [0] * LEAD + sig + [0] * (5 * RATE)
    end = (LEAD + len(sig)) / RATE
    r, locks, losses = receive(mode, x, tmp_path)
    assert losses, r["events"]
    # In sync at the end of the over, and let go there.
    assert end - 1.0 < losses[-1]["t"] < end + 1.0, f"{mode}: {r['events']}"
    # RADE V2 may drop and find the signal again at the hole; nobody cut it
    # for good 0.6 s into it.
    assert not any(at / RATE + 2.0 + 0.5 < e["t"] < at / RATE + 2.0 + 1.0 for e in losses[:-1]), \
        f"{mode}: let go at the hole: {r['events']}"


def test_a_fade_does_not_end_an_over(overs, tmp_path):
    sig = list(overs("NORAV2"))
    a, b = 3 * RATE, 5 * RATE
    g = 10 ** (-25 / 20)
    faded = sig[:a] + [v * g for v in sig[a:b]] + sig[b:]
    x = with_noise([0] * LEAD + faded + [0] * (5 * RATE), rms(sig) / 10 ** (30 / 20))
    end = (LEAD + len(sig)) / RATE
    r, locks, losses = receive("NORAV2", x, tmp_path)
    assert len(locks) == 1 and len(losses) == 1, f"the fade cost the lock: {r['events']}"
    assert end - 1.0 < losses[0]["t"] < end + 0.5, r["events"]
