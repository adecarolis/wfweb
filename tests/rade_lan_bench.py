#!/usr/bin/env python3
"""RADE over LAN, on the two-rig bench (issue #158).

The voice modems hand a LAN rig their audio through a pacer (20 ms slices
in real time, `modemTxQueue` in webserver.cpp).  This drives one RADE
over from rig A with real speech as the mic and checks, at rig B:

  1. B on plain SSB: the modem signal arrives whole, no quiet 20 ms window
     in the voice part of the over, and as long as the over was;
  2. B in RADE V2: A's callsign is decoded.  It is streamed all over long
     (a block takes about 4.5 s), so it shows the over's frames arrived in
     order with none missing.

--mode takes any digital voice mode of the server (RADEV2, MONDRIAN,
MONDRIANLITE, NORAV1, NORAV2, PACEV1).  The modes of N4IP carry a grid with the
callsign, and B must show both; NORA V2 sends them in pauses of the voice
and as the over ends.  --rx-mode puts B in another mode than A (MONDRIAN
and MONDRIANLITE are one signal).  --receiver original has B hear RADE V2
with the receiver of rade_c instead of RADE2-RX, the default.

The virtual rig takes TX audio in any shape, so this cannot show what a
real IC-705 does with a burst; it shows the paced audio is intact and in
real time.  A's log has the pacer's own account at the end of each mic
session ("LAN modem TX - 15.0 s sent in 751 slices, encoder ran dry 0
time(s)").

    scripts/testrig.sh up 2
    uv run --with websockets --with numpy tests/rade_lan_bench.py [--mode NORAV1]
    scripts/testrig.sh down

--reporter PORT also checks what the two stations tell their spotting
service (the FreeDV Reporter for RADE V2, hamdv.rfcake.com for the others):
A's keying, and at B what is heard, first without a callsign and then with
A's.  It serves a stand-in for the service on PORT, never the live map, so
the bench servers must have been started pointing at it:

    U="ws://127.0.0.1:9199/socket.io/?EIO=4&transport=websocket"
    WFWEB_HAMDV_URL=$U WFWEB_FREEDV_REPORTER_URL=$U scripts/testrig.sh up 2
    uv run --with websockets --with numpy tests/rade_lan_bench.py --mode NORAV2 --reporter 9199

Speech and not a tone: the encoder is a speech model.
"""
import argparse, json, math, os, ssl, struct, sys, threading, time
import numpy as np
from websockets.sync.client import connect

RATE = 48000
HERE = os.path.dirname(os.path.abspath(__file__))

ap = argparse.ArgumentParser()
ap.add_argument('--a', type=int, default=9080, help='web port of the transmitting rig')
ap.add_argument('--b', type=int, default=9090, help='web port of the receiving rig')
ap.add_argument('--seconds', type=float, default=12.0)
ap.add_argument('--call', default='W1AAA')
ap.add_argument('--grid', default='FN42')
ap.add_argument('--mode', default='RADEV2', help='digital voice mode of the transmitting rig')
ap.add_argument('--rx-mode', default='', help='mode of the receiving rig (default: the same)')
ap.add_argument('--receiver', default='rade2rx', choices=['original', 'rade2rx'],
                help='what the receiving rig hears RADE V2 with')
ap.add_argument('--reporter', type=int, default=0,
                help='serve a stand-in spotting service on this port and check the reports')
ap.add_argument('--wav', default=os.path.join(HERE, '..', 'resources', 'rade_c', 'wav', 'peter.wav'))
args = ap.parse_args()
RX_MODE = args.rx_mode or args.mode
# RADE V2's ID is the callsign alone; PACE V1 sends the grid only in the
# pauses of a long over.
GRID = '' if args.mode in ('RADEV2', 'PACEV1') else args.grid[:4].upper()
# The mode's spotting service and its name there (include/dvmodes.h).
HAMDV = {'MONDRIAN': 'MONDRIAN1', 'MONDRIANLITE': 'MONDRIAN1', 'NORAV1': 'NORAV1', 'NORAV2': 'NORAV2', 'PACEV1': 'PACEV1'}
SERVICE = 'hamdv' if args.mode in HAMDV else 'freedv'
SPOT_MODE = HAMDV.get(args.mode, args.mode)
B_CALL, B_GRID = 'W1BBB', 'FN43'


def tls():
    ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_CLIENT)
    ctx.check_hostname = False
    ctx.verify_mode = ssl.CERT_NONE
    ctx.maximum_version = ssl.TLSVersion.TLSv1_2    # as ws_tls_context() in conftest.py
    return ctx


def load_speech(path):
    import wave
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
        self.ws = connect(f"wss://127.0.0.1:{port}", ssl=tls(), open_timeout=10, max_size=None)
        self.audio = []          # (monotonic time, int16 array) of 0x02 frames
        self.calls = []          # station IDs decoded: (callsign, grid)
        self.status = {}         # the last freedvStatus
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
            if isinstance(m, (bytes, bytearray)):
                if len(m) > 6 and m[0] == 0x02:
                    self.audio.append((time.monotonic(), np.frombuffer(m[6:], dtype='<i2').copy()))
            else:
                try:
                    j = json.loads(m)
                except ValueError:
                    continue
                if j.get('type') == 'radeCallsign' and j.get('callsign'):
                    self.calls.append((j['callsign'], j.get('grid', '')))
                if j.get('type') == 'freedvStatus':
                    self.status = j

    def send(self, **cmd):
        self.ws.send(json.dumps(cmd))


def one_over(a, seconds):
    """Key A for `seconds` with the mic streaming in real time, as the page
    does: before the key, through the over, and on after the release."""
    a.send(cmd='enableMic', value=True, device='bench')
    start = time.monotonic()
    seq = 0

    def stream(until):
        nonlocal seq
        while time.monotonic() < until:
            a.ws.send(mic_frame(seq))
            seq += 1
            d = start + seq * 0.020 - time.monotonic()
            if d > 0:
                time.sleep(d)

    stream(start + 1.0)
    t_key = time.monotonic()
    a.send(cmd='setPTT', value=True)
    stream(t_key + seconds)
    t_unkey = time.monotonic()
    a.send(cmd='setPTT', value=False)
    stream(t_unkey + 1.5)
    a.send(cmd='enableMic', value=False)
    return t_key, t_unkey


fails = 0


def check(ok, msg):
    global fails
    print(('PASS ' if ok else 'FAIL ') + msg)
    if not ok:
        fails += 1


spots = None
if args.reporter:
    sys.path.insert(0, HERE)
    from mock_reporter import MockMap
    spots = MockMap(args.reporter)

a, b = Rig(args.a), Rig(args.b)
a.send(cmd='setStationCallsign', callsign=args.call, grid=args.grid)
if spots:
    b.send(cmd='setStationCallsign', callsign=B_CALL, grid=B_GRID)
    for rig in (a, b):
        rig.send(cmd='setReporter', freedvEnabled=SERVICE == 'freedv', hamdvEnabled=SERVICE == 'hamdv')
a.send(cmd='setFreeDV', enabled=True, mode=args.mode)
b.send(cmd='setFreeDV', enabled=False)
b.send(cmd='enableAudio', value=True)
time.sleep(2.0)
check(a.status.get('enabled') is True and a.status.get('freedvMode') == args.mode,
      f"A is in {args.mode}: {json.dumps({k: a.status.get(k) for k in ('enabled', 'freedvMode', 'freedvIdSent', 'error')})}")

# ---- 1. the modem signal as B's receiver hears it
b.audio.clear()
time.sleep(0.5)
t_key, t_unkey = one_over(a, args.seconds)
time.sleep(1.0)
frames = list(b.audio)
pcm = np.concatenate([p for _, p in frames]).astype(np.float64) / 32768.0
t_end = frames[-1][0]


def at(t):                      # sample index of a monotonic time
    return int(max(0, min(len(pcm), len(pcm) - (t_end - t) * RATE)))


win = RATE // 50
rms = np.array([math.sqrt(np.mean(pcm[i:i + win] ** 2) + 1e-12) for i in range(0, len(pcm) - win, win)])
idle = rms[max(0, at(t_key) // win - 40): max(1, at(t_key) // win - 5)]
thr = max(float(np.median(idle)) * 4 if len(idle) else 0.0, 0.003)
k0, k1 = at(t_key) // win, at(t_unkey) // win
loud = np.where(rms[k0:] > thr)[0]
check(len(loud) > 0, "B hears A's over")
if len(loud):
    first = k0 + int(loud[0])
    last = k0 + int(loud[-1])
    # The voice part only, up to just before the release.  There the server
    # sends nothing for some 25 ms while the encoder makes the end-of-over
    # signal: a rig's buffer (150 ms) covers that, the virtual rig has none
    # and B gets a silent window.  tests/test_dv_lan_stream.py has a buffer
    # and checks the signal over the release.
    voice = rms[first:k1 - 3]
    quiet = int(np.sum(voice <= thr))
    check(quiet == 0, f"no quiet 20 ms window in {len(voice) * 0.02:.1f} s of modem signal "
                      f"(found {quiet}; rms median {np.median(voice):.4f}, min {voice.min():.4f})")
    heard = (last - first + 1) * 0.02
    check(abs(heard - (t_unkey - t_key)) < 1.0,
          f"over heard for {heard:.2f} s, keyed for {t_unkey - t_key:.2f} s")

# ---- 2. the station ID sent with the over, B in the mode
b.send(cmd='setDvReceiver', value=args.receiver)
b.send(cmd='setFreeDV', enabled=True, mode=RX_MODE)
time.sleep(2.0)
check(b.status.get('enabled') is True and b.status.get('freedvMode') == RX_MODE, f"B is in {RX_MODE}")
got = False
for attempt in range(3):
    b.calls.clear()
    t_key2, t_unkey2 = one_over(a, args.seconds)
    time.sleep(1.5)
    if (args.call, GRID) in b.calls:
        got = True
        break
check(got, f"B decoded the station ID {args.call} {GRID} (attempt {attempt + 1} of 3; heard {sorted(set(b.calls))})")

# ---- 3. what the two stations told their spotting service
if spots:
    time.sleep(2.5)             # B's last reports, and the ID that comes as the over ends
    role = 'report_wo' if SERVICE == 'hamdv' else 'report'
    with spots.lock:
        conns = [c for c in spots.conns if c['signon']]
        ca = [c for c in conns if c['signon']['callsign'] == args.call]
        cb = [c for c in conns if c['signon']['callsign'] == B_CALL]
        ev = lambda cs, name: [(t, d) for c in cs for (n, d), t in zip(c['events'], c['times']) if n == name]
        a_tx, a_rx, b_rx, b_tx = ev(ca, 'tx_report'), ev(ca, 'rx_report'), ev(cb, 'rx_report'), ev(cb, 'tx_report')
        roles = sorted({c['signon']['role'] for c in conns})
        grids = sorted({c['signon']['grid_square'] for c in cb})
    check(bool(ca) and bool(cb), f"both stations signed on ({len(ca)} connection(s) as {args.call}, {len(cb)} as {B_CALL})")
    check(roles == [role], f"signed on as {role}, the role of {SERVICE} (got {roles})")
    check(grids == [B_GRID], f"B gave its locator {B_GRID} (got {grids})")
    told = sorted({d['mode'] for _, d in a_tx + a_rx + b_rx + b_tx})
    check(told == [SPOT_MODE], f"every report names the mode {SPOT_MODE} (got {told})")
    # The last over, as A told it: keyed, then unkeyed.
    keys = [d['transmitting'] for t, d in a_tx if t >= t_key2 - 0.5]
    check(keys == [True, False], f"A reported its key down and up ({keys})")
    heard = [(t, d) for t, d in b_rx if t >= t_key2]
    named = [d for _, d in heard if d['callsign'] == args.call]
    check(len(heard) > 0 and heard[0][1]['callsign'] == '',
          f"B reported a signal before it knew whose ({len(heard)} report(s), the first for '{heard[0][1]['callsign'] if heard else None}')")
    check(len(named) > 0, f"B reported hearing {args.call} ({len(named)} of {len(heard)} report(s))")
    check(all(d['callsign'] in ('', args.call) for _, d in heard),
          f"B reported nobody else ({sorted({d['callsign'] for _, d in heard})})")
    snrs = [d['snr'] for _, d in heard]
    if SERVICE == 'hamdv':
        check(all(isinstance(x, (int, float)) and abs(x * 10 - round(x * 10)) < 1e-6 for x in snrs),
              f"SNR in tenths of a dB ({snrs[:6]})")
        per_s = len(heard) / max(1.0, t_unkey2 - t_key2)
        check(0.5 <= per_s <= 1.6, f"about one report a second while receiving ({len(heard)} in {t_unkey2 - t_key2:.1f} s)")
    else:
        check(all(isinstance(x, int) for x in snrs), f"SNR in whole dB ({snrs[:6]})")
    late = [t - t_unkey2 for t, _ in heard if t > t_unkey2 + 4.0]
    check(not late, f"nothing reported once the signal was gone ({[round(x, 1) for x in late]} s after the unkey)")
    mine = [round(t - t_key2, 1) for t, _ in a_rx if t_key2 <= t <= t_unkey2 + 2.0]
    check(not mine, f"A reported nothing heard while it transmitted or for 2 s after ({mine})")
    for rig in (a, b):
        rig.send(cmd='setReporter', freedvEnabled=False, hamdvEnabled=False)
    time.sleep(1.0)
    check(not any(c['open'] for c in conns), "both stations left the map when the reporting was switched off")

a.send(cmd='setFreeDV', enabled=False)
b.send(cmd='setFreeDV', enabled=False)
time.sleep(0.5)
a.stop.set(); b.stop.set()
sys.exit(1 if fails else 0)
