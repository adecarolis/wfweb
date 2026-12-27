---
name: freedv-test
description: Run an end-to-end FreeDV RADE V2 digital voice over between two virtual wfweb rigs. Boots the testrig bench, puts both rigs in RADE V2, transmits real speech from one through the server's modem, and verifies the other locks and decodes the transmitting station's callsign. Use when the user asks to test FreeDV, test RADE, test digital voice, or verify the DV TX/RX path of the Server build.
---

Run an end-to-end **RADE V2 over** between two virtual rigs: A transmits speech through the server's digital voice modem, B must lock and decode A's **callsign**. Bench-only (virtual rigs, no hardware, no real RF).

RADE V2 runs **server-side (C++)**, so the browser is not needed to drive it: `tests/rade_lan_bench.py` talks to both servers over their WebSockets. It streams a speech recording as the mic (0x03 frames, the frame type the page's mic worklet sends), keys with `setPTT`, and reads B's `freedvStatus` / `radeCallsign` messages.

What changed with V2, if you remember the V1 test:
- The callsign is **streamed all through the over** (one block takes about 4.5 s), not sent in the end-of-over frame. An over shorter than ~6 s carries no decodable callsign.
- B shows the callsign **while the signal is locked** (`radeCallsign {callsign, grid}`, held until sync is lost), not as a 5 s flash.
- The modem encodes the mic **only while wfweb keys the rig** (`setPTT true` ... `setPTT false`).
- Use **real speech**. The encoder is a speech model: tones and noise give a signal that does not lock. `resources/rade_c/wav/peter.wav` (9 s, 16 kHz) is the sample; the bench loops it.

## Prerequisites (verify before starting; fix and stop if missing)

1. `./wfweb` and `./tools/virtualrig/virtualrig` are built (`qmake wfweb.pro && make -j$(nproc)`; `cd tools/virtualrig && qmake && make -j$(nproc)`). The virtual rig needs PulseAudio's headers and does not build on macOS: this bench is Linux-only.
2. `resources/rade_c` is checked out (the speech sample lives there).
3. Python with `websockets` and `numpy`: `uv run --with websockets --with numpy ...`, or a venv that has them.

Without the bench (macOS, or a quick check of the modem alone) run `pytest tests/test_dv_interop.py`: the same `DvModem` class on files, against FreeDV's reference programs.

## Run

```
./scripts/testrig.sh up 2
uv run --with websockets --with numpy tests/rade_lan_bench.py
./scripts/testrig.sh down
```

- A → https://127.0.0.1:9080  (log `.testrig/wfweb_0.log`)
- B → https://127.0.0.1:9090  (log `.testrig/wfweb_1.log`)

Both rigs come up on 14.074 USB. The script runs two overs from A:
1. **B on plain SSB**: the modem signal arrives whole (no quiet 20 ms window in the voice part) and is as long as the over.
2. **B in RADE V2**: B locks and decodes A's callsign (`--call`, default `W1AAA`). The script gives this up to three overs.

`--seconds` sets the over's length (default 12; keep it above 8), `--a` / `--b` the web ports.

## Evidence

PASS = the script's own verdict, backed by the logs:

```
grep 'DV: RADEV2' .testrig/wfweb_1.log                    # "locked, ...", "station ID received: W1AAA", "lost the signal"
grep 'digital voice station ID' .testrig/wfweb_1.log      # the web server passing it to the pages
grep 'LAN modem TX' .testrig/wfweb_0.log                  # the pacer's account of each over
```

A's pacer summary must say `encoder ran dry 0 time(s)` and no backlog drop. On B, one `locked` and one `lost the signal` per over: a second pair in the middle of an over is a hole in the audio.

## In a browser (optional, for the page side)

With the bench up, open both rigs with Playwright (`--ignore-https-errors`), press `#startBtn`, then on each tab:

- `App.callsign.set('W1AAA')` and `sendReporterConfig()` (A: `W1AAA`, B: `W1BBB`) **before** entering the mode;
- `dvStart('RADEV2')` (the MODE grid's DIGI VOICE button does the same); confirm `freedvEnabled === true`, `freedvModeName === 'RADEV2'`, the mode tile reads `USB | RADE V2`.

Run the bench script for the over (a headless browser has no microphone). On B's page while A transmits: `#freedvSyncEl` reads SYNC, `#freedvCallsign` shows `W1AAA` a few seconds in and stays while the signal lasts and for 10 s after, `#freedvFoEl` shows the offset (or `TUNE UP ▲` / `TUNE DOWN ▼` while it cannot lock). State on `window`: `freedvSync`, `freedvSNR`, `freedvFreqOffset`, `freedvMistune`, `radeRxCallsign`, `radeRxGrid`, `freedvIdSent`.

Screenshots go to `.playwright-mcp/` in the project directory.

## Pitfalls

- **No callsign on a short over.** One block of the ID is ~4.5 s after lock; give the over 8 s or more.
- **Callsign set after the mode was entered** still works (`setTxId` restarts the stream), but an over already on the air keeps the old one until its next block.
- **A callsign the mode cannot carry** (anything but letters, digits and `/`) is not sent: A's page shows `ID NOT SENT`, B locks and shows no callsign. That is the designed behaviour, not a failure of the test.
- **Both rigs on the same frequency and sideband**, or B hears nothing. RADE V2 follows about ±30 Hz; further off, B reports `freedvMistune` and does not lock.
- **Rig audio below 16 kHz** narrows the speech and makes receivers drop out (the server log warns at start). The bench runs at 48 kHz.
- **One transmitter at a time** on the bench.
- **Never transmit on a physically connected rig** — virtual bench only.

## Teardown and report

`./scripts/testrig.sh down` (and `browser_close` if a browser was used). Report PASS / FAIL with the script's output and the log lines above.
