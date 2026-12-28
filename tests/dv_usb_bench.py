#!/usr/bin/env python3
"""Digital voice to a USB rig, by hand: is the modem signal whole at the
sound device?

The USB path writes the modem's audio to a sound device (the rig's codec),
which no mock stands in for.  This bench gives the server a loopback device
as the rig's codec -- what it plays comes back as the "receiver" audio -- and
looks at what the device played:

    macOS    BlackHole 2ch            (brew install blackhole-2ch)
    Linux    a PulseAudio / PipeWire null sink and its monitor, or snd-aloop

    python3 tests/dv_usb_bench.py --device "BlackHole 2ch" [--mode NORAV2]
                                  [--overs 3] [--burst 80] [--wfweb ./wfweb]

A serial mock is the rig (nothing is keyed, nothing is on the air).  The
microphone is real speech, held back for --burst ms twice a second as a
network does.  With MON on, the server hands the device's audio back
untouched; the bench keeps it and reports, per over:

  - holes: runs of silence inside the signal (a loopback is exact: a hole is
    samples of zero).  One of 10 ms costs a NORA V2 receiver 1.5 to 4.5 s
    of speech;
  - what `wfweb --dv-file <mode> rx` makes of the recording: one lock per
    over, lost at its end.  A loss that comes seconds after the signal
    stopped is an over whose end-of-over frame was cut off by the unkey.
    The receiver is given the recording with noise 20 dB under the signal
    added: in the loopback's digital silence the modem's own guard would
    let go of such an over within 0.6 s and hide it;
  - the server's own account ("USB modem TX - ..." in its log).

Exit status 0 when every over is whole.  A --burst longer than the pacer's
cushion (150 ms) is expected to put one hole in an over while the cushion
grows: the server's summary then says "encoder ran dry 1 time(s)" and a
larger "cushion".
"""

import argparse
import array
import json
import os
import random
import re
import struct
import subprocess
import sys
import tempfile
import threading
import time
import wave
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))

from mock_serial_radio import SerialMockRadio      # noqa: E402

ap = argparse.ArgumentParser()
ap.add_argument("--device", required=True, help="loopback audio device, as `wfweb --audio-device list` names it")
ap.add_argument("--mode", default="NORAV2")
ap.add_argument("--overs", type=int, default=3)
ap.add_argument("--seconds", type=float, default=6.0, help="length of an over")
ap.add_argument("--burst", type=int, default=80, help="ms the microphone is held back, twice a second")
ap.add_argument("--wfweb", default=str(HERE.parent / "wfweb"))
ap.add_argument("--wav", default=str(HERE.parent / "resources" / "rade_c" / "wav" / "peter.wav"))
ap.add_argument("--keep", help="directory for the recording and the server log")
args = ap.parse_args()

RATE = 48000
FRAME = 128


def speech_48k(path):
    with wave.open(path, "rb") as w:
        assert w.getframerate() == 16000 and w.getnchannels() == 1, "16 kHz mono speech expected"
        n = w.getnframes()
        s = struct.unpack(f"<{n}h", w.readframes(n))
    out = []
    for i in range(n - 1):
        a, b = s[i], s[i + 1]
        out += [a, (2 * a + b) // 3, (a + 2 * b) // 3]
    return out


def free_port():
    import socket
    for port in range(21000, 29000, 7):
        ok = True
        for p in (port, port + 1):
            with socket.socket() as s:
                try:
                    s.bind(("127.0.0.1", p))
                except OSError:
                    ok = False
        if ok:
            return port
    raise RuntimeError("no free port")


def connect(port):
    import ssl
    from websockets.sync.client import connect as ws_connect
    ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_CLIENT)
    ctx.check_hostname = False
    ctx.verify_mode = ssl.CERT_NONE
    ctx.maximum_version = ssl.TLSVersion.TLSv1_2    # as ws_tls_context() in conftest.py
    try:
        return ws_connect(f"wss://127.0.0.1:{port}", ssl=ctx, open_timeout=10, max_size=None)
    except (ssl.SSLError, OSError):
        return ws_connect(f"ws://127.0.0.1:{port + 1}", open_timeout=10, max_size=None)


def main():
    import urllib.request
    work = Path(args.keep) if args.keep else Path(tempfile.mkdtemp(prefix="dv-usb-bench-"))
    work.mkdir(parents=True, exist_ok=True)
    log = work / "wfweb.log"
    if log.exists():
        log.unlink()
    radio = SerialMockRadio()
    radio.start()
    port = free_port()
    env = dict(os.environ, HOME=str(work / "home"))
    (work / "home").mkdir(exist_ok=True)
    proc = subprocess.Popen([args.wfweb, "-p", str(port), "--serial-port", radio.port_path, "--civ", "0x98",
                             "--audio-device", args.device, "-l", str(log)],
                            stdout=subprocess.DEVNULL, stderr=subprocess.STDOUT, env=env)
    rx = []                 # the device's audio as the server hands it back
    try:
        for _ in range(150):
            try:
                with urllib.request.urlopen(f"http://127.0.0.1:{port + 1}/api/v1/radio/info", timeout=1) as r:
                    if json.load(r).get("connected"):
                        break
            except Exception:
                pass
            time.sleep(0.1)
        else:
            sys.exit("the server did not connect to the serial mock; see " + str(log))

        speech = speech_48k(args.wav)
        ws = connect(port).__enter__()
        stop = threading.Event()
        rate = [RATE]

        def reader():
            while not stop.is_set():
                try:
                    m = ws.recv(timeout=0.2)
                except TimeoutError:
                    continue
                except Exception:
                    return
                if isinstance(m, (bytes, bytearray)) and len(m) > 6 and m[0] == 0x02:
                    rate[0] = struct.unpack_from("<H", m, 4)[0] * 1000
                    rx.append(bytes(m[6:]))

        threading.Thread(target=reader, daemon=True).start()
        ws.send(json.dumps({"cmd": "enableAudio", "value": True}))
        ws.send(json.dumps({"cmd": "setFreeDV", "enabled": True, "mode": args.mode}))
        time.sleep(2.0)
        ws.send(json.dumps({"cmd": "setFreeDVMonitor", "value": True}))
        ws.send(json.dumps({"cmd": "enableMic", "value": True, "device": "bench"}))

        start = time.monotonic()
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
                if args.burst:
                    half = int(due * 2) / 2 + 0.5
                    if due > half - args.burst / 1000:
                        due = half
                d = due - time.monotonic()
                if d > 0:
                    time.sleep(d)

        stream(1.0)
        for _ in range(args.overs):
            ws.send(json.dumps({"cmd": "setPTT", "value": True}))
            stream(args.seconds)
            ws.send(json.dumps({"cmd": "setPTT", "value": False}))
            stream(3.0)
        ws.send(json.dumps({"cmd": "enableMic", "value": False}))
        time.sleep(1.0)
        stop.set()
        ws.close()
    finally:
        proc.terminate()
        try:
            proc.wait(timeout=10)
        except subprocess.TimeoutExpired:
            proc.kill()
        radio.stop()

    pcm = array.array("h")
    pcm.frombytes(b"".join(rx))
    r = rate[0]
    if not pcm or max(abs(v) for v in pcm) < 100:
        sys.exit(f"nothing came back from '{args.device}': is it a loopback device? ({len(pcm) / r:.1f} s recorded)")
    rec = work / "device.wav"
    with wave.open(str(rec), "wb") as w:
        w.setnchannels(1); w.setsampwidth(2); w.setframerate(r)
        w.writeframes(pcm.tobytes())

    # The overs: stretches of signal with less than 0.3 s of silence inside.
    overs, a, quiet, i = [], None, 0, 0
    for i, v in enumerate(pcm):
        if v:
            if a is None:
                a = i
            last, quiet = i, 0
        elif a is not None:
            quiet += 1
            if quiet > 0.3 * r:
                overs.append((a, last))
                a = None
    if a is not None:
        overs.append((a, last))
    overs = [(a, b) for a, b in overs if b - a > r]     # a click is no over

    ok = len(overs) == args.overs
    print(f"{args.mode} through '{args.device}' at {r} Hz, microphone in bursts of {args.burst} ms: "
          f"{len(overs)} over(s) of {args.overs}")
    for n, (a, b) in enumerate(overs):
        holes, run = [], 0
        for i in range(a, b + 1):
            if pcm[i] == 0:
                run += 1
            else:
                if run >= r // 500:                     # 2 ms
                    holes.append((round((i - run - a) / r, 2), round(run * 1000 / r)))
                run = 0
        print(f"  over {n + 1}: {(b - a) / r:.2f} s of signal, "
              + (f"{len(holes)} hole(s): " + ", ".join(f"{ms} ms at {t} s" for t, ms in holes[:12]) if holes else "no holes"))
        ok = ok and not holes

    # The receiver is given the recording with a band's noise in it, 20 dB
    # under the signal: in the device's digital silence the modem's own
    # guard lets go of a signal that fell away, which would hide an over
    # that lost its end.
    level = (sum(v * v for a, b in overs for v in pcm[a:b]) / max(1, sum(b - a for a, b in overs))) ** 0.5
    rng = random.Random(1)
    noisy = array.array("h", (max(-32768, min(32767, int(v + rng.gauss(0, level / 10)))) for v in pcm))
    rec = work / "device_noise.wav"
    with wave.open(str(rec), "wb") as w:
        w.setnchannels(1); w.setsampwidth(2); w.setframerate(r)
        w.writeframes(noisy.tobytes())
    out = subprocess.run([args.wfweb, "--dv-file", args.mode, "rx", str(rec), str(work / "speech.wav")],
                         capture_output=True, text=True, timeout=300)
    report = json.loads([l for l in out.stdout.splitlines() if l.startswith("{")][-1])
    ev = [(e["event"], round(e["t"], 2)) for e in report["events"] if e["event"] in ("lock", "lost")]
    locks = [t for e, t in ev if e == "lock"]
    losses = [t for e, t in ev if e == "lost"]
    print(f"  receiver: {len(locks)} lock(s), {len(losses)} loss(es)")
    for n, (a, b) in enumerate(overs):
        until = overs[n + 1][0] / r - 0.5 if n + 1 < len(overs) else b / r + 8
        mine = [(e, t) for e, t in ev if a / r - 0.5 <= t < until]
        lk = [t for e, t in mine if e == "lock"]
        ls = [t for e, t in mine if e == "lost"]
        if len(lk) == 1 and len(ls) == 1:
            after = ls[0] - b / r
            print(f"  over {n + 1}: locked {lk[0] - a / r:.2f} s after its start, let go {after:+.2f} s from its end")
            ok = ok and lk[0] - a / r < 1.5 and after < 0.5
        else:
            print(f"  over {n + 1}: {len(lk)} lock(s), {len(ls)} loss(es): {mine}")
            ok = False
    text = log.read_text(errors="replace")
    for line in re.findall(r"Web: (USB modem TX.*|digital voice end-of-over.*)", text):
        print("  server: " + line)
    print(("PASS" if ok else "FAIL") + f"   (recording and log in {work})")
    return 0 if ok else 1


if __name__ == "__main__":
    sys.exit(main())
