#!/usr/bin/env python3
"""Digital voice between two real radios, one wfweb server each (by hand).

One over per call: real speech goes in as the mic of the transmitting
server, the receiving server is in the same mode, and what its decoder did
is recorded: when it locked, how much of the over it held, SNR, the station
ID, and the decoded voice as a WAV file to listen to.

IT KEYS A REAL TRANSMITTER.  It refuses unless both rigs are on --freq, in
USB, and the transmitting rig's RF power reads back 0 after being set to 0.
Dummy loads, a clear frequency, and the operator's word.

    uv run --with websockets --with numpy tests/dv_onair.py \
        --tx 8080 --rx 8090 --mode RADEV2 --out /some/dir --tag 7300-to-705

--rx-only records the receiving side for --seconds without keying anything
(the transmitter is something else, a Standalone page for one).

Prints one JSON line with the measurements.
"""
import argparse, json, os, ssl, struct, sys, threading, time, wave
import numpy as np
from websockets.sync.client import connect

HERE = os.path.dirname(os.path.abspath(__file__))
ap = argparse.ArgumentParser()
ap.add_argument('--tx', type=int, default=0, help='web port of the transmitting server')
ap.add_argument('--rx', type=int, default=0, help='web port of the receiving server (0: none, the receiver is something else)')
ap.add_argument('--mode', default='RADEV2')
ap.add_argument('--rx-mode', default='')
ap.add_argument('--seconds', type=float, default=11.0, help='length of the over (keyed time)')
ap.add_argument('--freq', type=int, default=28100000)
ap.add_argument('--mod-level', type=int, default=192, help='mod level held during the over, as the page does')
ap.add_argument('--out', default='.')
ap.add_argument('--tag', default='over')
ap.add_argument('--rx-only', action='store_true')
ap.add_argument('--raw', action='store_true', help='receiver on plain SSB: record the modem signal itself')
ap.add_argument('--wav', default=os.path.join(HERE, '..', 'resources', 'rade_c', 'wav', 'peter.wav'))
args = ap.parse_args()
RX_MODE = args.rx_mode or args.mode
RATE = 48000


def tls():
    ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_CLIENT)
    ctx.check_hostname = False
    ctx.verify_mode = ssl.CERT_NONE
    ctx.maximum_version = ssl.TLSVersion.TLSv1_2
    return ctx


def load_speech(path):
    w = wave.open(path, 'rb')
    raw = np.frombuffer(w.readframes(w.getnframes()), dtype='<i2').astype(np.float64)
    if w.getnchannels() == 2:
        raw = raw[::2]
    x = np.arange(0, len(raw) - 1, w.getframerate() / RATE)
    s = np.interp(x, np.arange(len(raw)), raw)
    return s / max(1.0, np.abs(s).max()) * 0.8 * 32767


SPEECH = load_speech(args.wav)


def mic_frame(seq):
    n = RATE // 50
    idx = (seq * n + np.arange(n)) % len(SPEECH)
    return struct.pack('<BBHH', 0x03, 0x00, seq & 0xffff, 0) + SPEECH[idx].astype('<i2').tobytes()


class Rig:
    def __init__(self, port):
        self.port = port
        self.ws = connect(f"wss://127.0.0.1:{port}", ssl=tls(), open_timeout=10, max_size=None)
        self.audio = []          # (time, rate, int16)
        self.calls = []          # (time, call, grid)
        self.meters = []         # (time, dict)
        self.state = {}          # the last value of every status field
        self.dv = {}
        self.denied = []
        self.stop = threading.Event()
        threading.Thread(target=self._read, daemon=True).start()

    def _read(self):
        while not self.stop.is_set():
            try:
                m = self.ws.recv(timeout=0.5)
            except TimeoutError:
                continue
            except Exception:
                return
            now = time.monotonic()
            if isinstance(m, (bytes, bytearray)):
                if len(m) > 6 and m[0] == 0x02:
                    rate = struct.unpack_from('<H', m, 4)[0] * 1000
                    self.audio.append((now, rate, np.frombuffer(m[6:], dtype='<i2').copy()))
                continue
            try:
                j = json.loads(m)
            except ValueError:
                continue
            t = j.get('type')
            if t == 'radeCallsign':
                self.calls.append((now, j.get('callsign', ''), j.get('grid', '')))
            elif t == 'freedvStatus':
                self.dv = j
            elif t == 'meters':
                self.meters.append((now, j))
            elif t == 'denied':
                self.denied.append(j)
            if t in ('status', 'update', 'meters'):
                self.state.update(j)

    def send(self, **cmd):
        self.ws.send(json.dumps(cmd))

    def wait_for(self, fn, timeout=6.0):
        end = time.monotonic() + timeout
        while time.monotonic() < end:
            if fn():
                return True
            time.sleep(0.05)
        return False


def die(msg, *rigs):
    print(json.dumps({'tag': args.tag, 'error': msg}))
    for r in rigs:
        r.stop.set()
    sys.exit(2)


rx = Rig(args.rx) if args.rx else None
tx = None if args.rx_only else Rig(args.tx)
rigs = [r for r in (rx, tx) if r]
for r in rigs:
    if not r.wait_for(lambda: 'frequency' in r.state and 'mode' in r.state, 8):
        die(f"no status from the server on {r.port}", *rigs)

# ---- the rules for keying: the frequency, the mode, the power
for r in rigs:
    if r.state.get('frequency') != args.freq:
        die(f"server {r.port} is on {r.state.get('frequency')} Hz, not {args.freq}", *rigs)
    if r.state.get('mode') != 'USB':
        die(f"server {r.port} is in {r.state.get('mode')}, not USB", *rigs)
    if r.state.get('transmitting'):
        die(f"server {r.port} is transmitting already", *rigs)
saved_mod = None
if tx:
    tx.send(cmd='setRfPower', value=0)
    time.sleep(1.2)
    if not tx.wait_for(lambda: tx.state.get('rfPower') == 0, 6):
        die(f"transmitter's RF power reads {tx.state.get('rfPower')}, not 0", *rigs)
    saved_mod = tx.state.get('micGain')
    tx.send(cmd='setFreeDV', enabled=True, mode=args.mode)
    tx.send(cmd='setMicGain', value=args.mod_level)
if rx and args.raw:
    rx.send(cmd='setFreeDV', enabled=False)
elif rx:
    rx.send(cmd='setFreeDV', enabled=True, mode=RX_MODE)
if rx:
    rx.send(cmd='enableAudio', value=True)
time.sleep(2.5)
if tx and not (tx.dv.get('enabled') and tx.dv.get('freedvMode') == args.mode):
    die(f"transmitter is not in {args.mode}: {tx.dv}", *rigs)
if rx and not args.raw and not (rx.dv.get('enabled') and rx.dv.get('freedvMode') == RX_MODE):
    die(f"receiver is not in {RX_MODE}: {rx.dv}", *rigs)

if rx:
    rx.audio.clear(); rx.calls.clear(); rx.meters.clear()
time.sleep(1.5)                      # the receiver's idle state
t_key = t_unkey = None
if tx:
    tx.meters.clear()
    tx.send(cmd='enableMic', value=True, device='onair')
    start = time.monotonic()
    seq = 0

    def stream(until):
        global seq
        while time.monotonic() < until:
            tx.ws.send(mic_frame(seq))
            seq += 1
            d = start + seq * 0.020 - time.monotonic()
            if d > 0:
                time.sleep(d)

    try:
        stream(start + 1.0)
        # Once more, right before the key.
        if tx.state.get('frequency') != args.freq or tx.state.get('rfPower') != 0:
            die("frequency or power moved before the key", *rigs)
        t_key = time.monotonic()
        tx.send(cmd='setPTT', value=True)
        stream(t_key + args.seconds)
    finally:
        t_unkey = time.monotonic()
        tx.send(cmd='setPTT', value=False)
    stream(t_unkey + 1.5)
    tx.send(cmd='enableMic', value=False)
    time.sleep(2.5)                  # the ID that comes as the over ends, loss of lock
    unkeyed = tx.wait_for(lambda: tx.state.get('transmitting') is False, 5)
else:
    t_key = time.monotonic()
    time.sleep(args.seconds)
    t_unkey = time.monotonic()
    unkeyed = None

# ---- what happened
res = {'tag': args.tag, 'mode': args.mode, 'rxMode': RX_MODE, 'keyed': round(t_unkey - t_key, 2)}
if tx:
    on = [(t, m) for t, m in tx.meters if t_key + 0.5 <= t <= t_unkey]
    res['txPo'] = round(float(np.median([m.get('powerMeter', 0) for _, m in on])), 2) if on else None
    res['txPoMax'] = round(float(max([m.get('powerMeter', 0) for _, m in on])), 2) if on else None
    res['txAlc'] = round(float(np.median([m.get('alcMeter', 0) for _, m in on])), 2) if on else None
    res['txSawKey'] = any(m.get('transmitting') for _, m in on)
    res['txUnkeyed'] = unkeyed
    res['txIdSent'] = tx.dv.get('freedvIdSent')
    res['txDenied'] = tx.denied
    late = [t for t, m in tx.meters if m.get('transmitting') and t > t_unkey]
    res['unkeyDelay'] = round(max(late) - t_unkey, 2) if late else 0.0

if rx:
    idle = [m.get('sMeter') for t, m in rx.meters if t < t_key and 'sMeter' in m]
    over = [(t, m) for t, m in rx.meters if t_key + 0.3 <= t <= t_unkey]
    res['rxSIdle'] = round(float(np.median(idle)), 1) if idle else None
    res['rxSOver'] = round(float(np.median([m.get('sMeter', -999) for _, m in over])), 1) if over else None
    if not args.raw:
        sync = [(t, bool(m.get('freedvSync'))) for t, m in rx.meters if 'freedvSync' in m]
        first = next((t for t, s in sync if s and t >= t_key), None)
        res['lockAfter'] = round(first - t_key, 2) if first else None
        held = [s for t, s in sync if first and first <= t <= t_unkey]
        res['syncHeld'] = round(sum(held) / len(held), 3) if held else 0.0
        drops = 0
        prev = False
        for t, s in sync:
            if t_key <= t <= t_unkey and prev and not s:
                drops += 1
            prev = s
        res['drops'] = drops
        snr = [m.get('freedvSNR') for t, m in over if m.get('freedvSync')]
        res['snr'] = round(float(np.median(snr)), 1) if snr else None
        fo = [m.get('freedvFreqOffset') for t, m in over if m.get('freedvSync') and 'freedvFreqOffset' in m]
        res['offset'] = round(float(np.median(fo)), 1) if fo else None
        falseSync = sum(1 for t, s in sync if s and t < t_key)
        res['syncBeforeKey'] = falseSync
        ids = [(round(t - t_key, 1), c, g) for t, c, g in rx.calls if c]
        res['ids'] = ids[:4]
        lost = next((t for t, s in sync if not s and t > t_unkey), None)
        res['lostAfterUnkey'] = round(lost - t_unkey, 2) if lost else None

    frames = [(t, r, p) for t, r, p in rx.audio if t >= t_key - 0.5]
    if frames:
        rate = frames[0][1]
        pcm = np.concatenate([p for _, _, p in frames])
        span = frames[-1][0] - frames[0][0]
        res['rxAudioSec'] = round(len(pcm) / rate, 2)
        res['rxAudioWall'] = round(span, 2)
        gaps = np.diff([t for t, _, _ in frames])
        res['rxFrameGapMax'] = round(float(gaps.max()), 3) if len(gaps) else None
        f = pcm.astype(np.float64) / 32768.0
        res['rxRms'] = round(float(np.sqrt(np.mean(f ** 2))), 4)
        res['rxPeak'] = round(float(np.abs(f).max()), 3)
        os.makedirs(args.out, exist_ok=True)
        path = os.path.join(args.out, args.tag + '.wav')
        w = wave.open(path, 'wb')
        w.setnchannels(1); w.setsampwidth(2); w.setframerate(rate)
        w.writeframes(pcm.astype('<i2').tobytes())
        w.close()
        res['wav'] = path
        # How well the decoded voice follows the speech that went in: the 20 ms
        # energy envelopes, at the best delay.  Stutter and dropouts lower it.
        if not args.raw:
            def env(x, r):
                n = r // 50
                k = len(x) // n
                return np.log10(np.sqrt(np.mean(x[:k * n].reshape(k, n) ** 2, axis=1)) + 1e-4)
            e_rx = env(f, rate)
            src = SPEECH / 32768.0
            e_src = env(np.tile(src, 1 + int((args.seconds + 4) * RATE / len(src)) + 1), RATE)
            best = -1.0
            n = int(args.seconds * 50) - 50
            for off_rx in range(0, max(1, len(e_rx) - n), 1):
                a = e_rx[off_rx:off_rx + n]
                if len(a) < n or a.std() < 1e-6:
                    continue
                for off_src in range(0, 150, 1):
                    b = e_src[off_src:off_src + n]
                    c = float(np.corrcoef(a, b)[0, 1])
                    if c > best:
                        best = c
                if off_rx > 200:
                    break
            res['envCorr'] = round(best, 3)
    else:
        res['rxAudioSec'] = 0

# ---- leave the rigs as they were found
if tx:
    if saved_mod is not None:
        tx.send(cmd='setMicGain', value=int(saved_mod))
time.sleep(0.3)
print(json.dumps(res))
for r in rigs:
    r.stop.set()
