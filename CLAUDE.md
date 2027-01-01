# wfview / wfweb Development Guide

## Project Overview
Headless app for controlling amateur radio transceivers (Icom, Kenwood, Yaesu).
The only user interface is web-based (browser). There is no desktop GUI.

There are two builds, both browser-driven:
- **Server** — Qt5 C++ binary built from `wfweb.pro`. Connects to the rig over
  USB or LAN and exposes HTTP + WebSocket. Required for LAN rigs, reporter
  spotting, and unattended deployments.
- **Standalone** — pure-browser SPA, no C++ in the loop. Drives a USB Icom
  directly via Web Serial. Built by `tools/build-static.sh` into a static
  `dist/` directory (published to https://wfweb.k1fm.us by
  `.github/workflows/pages.yml`).

Both builds share the SPA frontend (see "Frontend layout — three forks" below).

---

## Build

```bash
# Server build — Linux. ALWAYS use wfweb.pro, NOT wfview.pro
qmake wfweb.pro && make -j$(nproc)

# Server flags: -b (daemon), -l (logfile), -s (settings file), -n (top-bar name tag),
#   --shared (accounts + access control, SHARED_STATION.md), --cert/--key (own TLS cert)

# Windows GUI launcher (separate exe, Qt Widgets) — build.bat and the Windows
# CI job build it after the server; standalone:  cd launcher && qmake && nmake release

# Standalone build — pure browser bundle, no C++ toolchain needed
tools/build-static.sh dist/
tools/serve-static.py              # local test on port 8000 (fixed), always serves <repo>/dist (no-store)
```

See `BUILDING.md` for platform-specific prerequisites (Linux/Windows/macOS) and
more on the Standalone bundle.

---

## Architecture

### Core Signal Chain
```
Server build:
  Browser (WebSocket commands)
      -> cachingQueue (deduplication, prioritization)
      -> rigCommander (command encoding, CI-V protocol)
      -> serial port (USB) or icomUdpHandler (LAN)
      -> radio

Standalone build:
  Browser
      -> SerialRigTransport (resources/web-standalone/transport/serial-transport.js)
      -> in-browser CI-V codec (resources/web-standalone/civ/icom.js)
      -> Web Serial port
      -> radio
```

### Key Components
| Component | Role |
|-----------|------|
| `servermain` | Main app logic, web server init |
| `cachingQueue` | Command queue with dedup and priority |
| `rigCommander` | CI-V command encoding/decoding |
| `webServer` | HTTP + WebSocket server (separate QThread) |
| `rigCtlD` | Hamlib rigctld TCP server (port 4532, lives on webThread) |
| `ConsoleStatus` | Terminal status page (URLs, rig, ports) shown instead of the log on an interactive TTY; main thread |
| `audioConverter` | Codec conversion (rig format <-> PCM) |
| `icomUdpHandler` | LAN UDP transport (3 channels) |
| `DvModem` | Digital voice modem host: one mode's codec (`DvCodec`), resampling, its own QThread (RADE V2, Mondrian, Mondrian Lite, NORA V1, NORA V2, PACE V1) |
| `freedvReporter` | Socket.IO client for FreeDV Reporter (qso.freedv.org); a second instance (`hamdvReporter`) is the station on hamdv.rfcake.com, the map of Mondrian and NORA stations |
| `resources/rade-text/` | FreeDV's `rade_text` (the callsign channel of RADE V2), vendored unchanged |
| `direwolfProcessor` | Vendored Direwolf modem (300/1200/9600 baud, AFSK + G3RUH FSK) |
| `ax25LinkProcessor` | AX.25 connected-mode link state machine (own dispatch thread for DLQ) |
| `aprsProcessor` | APRS frame parser, station db, beacon scheduler (lives in webserver thread) |

### Web Server
- HTTP/HTTPS on port 8080, WebSocket on 8081 (configurable via `WebServerPort` in prefs)
- Set port to 0 to disable; enabled by default
- Frontend: vanilla JS SPA, bundled via Qt resources (`resources/web.qrc`)
- Backend: `src/webserver.cpp`, `include/webserver.h`
- REST API documented in `REST_API.md`

### Frontend layout — three forks
The browser SPA lives in three sibling directories. **Each build pulls from a
specific subset; deleting or breaking a file in one fork cannot affect the
other.** No Direct/Server runtime gates: each `index.html` is single-purpose.

| Dir | Used by | Contents |
|-----|---------|----------|
| `resources/web/` | C++ server build (`wfweb.pro`) | Server-only `index.html`, `transport/websocket-transport.js` |
| `resources/web-standalone/` | Static bundle (`tools/build-static.sh`) | Standalone `index.html`, `transport/serial-transport.js`, `civ/`, `wasm/` |
| `resources/web-shared/` | Both | `index.html`-side modules and pure assets: `favicon.svg`, `theme.css` (design tokens + `.wf-*` kit), `packet.js`, `recorder.js` (+ vendored `lamejs/`), `needle-meter.js`, `rx-jitter.js`, `digi-msg.js`, `cw-keyer.js`, `cw-paddle.js`, `midi.js`, `paddle-panel.js`, `transport/rig-transport.js` (base class), CW decoder JS family (+ `ort/` ONNX Runtime Web and `models/deepcw.onnx`), JS8 family (`js8.mjs`, `js8-panel.mjs`, `js8-panel.css`), JTTY family (`jtty.mjs`, `jtty-worker.js`, `jtty-panel.mjs`, `jtty-panel.css`), contest keyer family (`contest-keyer.mjs`, `contest-clips.mjs`, `clip-bench.mjs`, `contest-panel.mjs`, `contest-panel.css`, `voice-tts.mjs`, `piper/`, `contest-letters/`), `models/`, `digits/`, `digits-sprite.png` |

The CW decoder is the DeepCW neural model (`resources/web-shared/models/deepcw.onnx`
+ `.json` metadata, AGPL-3.0, from e04/deepcw-engine) run by ONNX Runtime Web
(`resources/web-shared/ort/`, vendored from the `onnxruntime-web` npm package,
no CDN) inside `cw-decoder-worker.js`, an ES module worker. The model is a
window CTC decoder with context on both sides, not a streaming one: the
worker keeps a 12 s sliding window, decodes all of it every tick (~50 ms per
second of audio single-threaded on a laptop) and puts every label on an
absolute sample timeline. Labels younger than 3 s are the pending text (dim,
redrawn every tick, free to correct itself); a word older than that which the
model closed with a space, or followed with 1.5 s of silence, is committed
once by position and never revisited. **Never cut the audio on an energy
guess** — the first version did, and QSB fades read as key-up gaps, so the
windows started mid-character and whole words came out wrong (2026-10-22).
Both files are fetched lazily on the first DECODE press (~27 MB, cached by
the browser). `tests/cw_decoder_sim.mjs` (via `tests/test_cw_decoder.py`)
runs the real worker under node on synthesized CW at clean / -6 dB / -10 dB
and checks the committed text; **ggmorse stays as the fallback engine** (`cw-decoder-worker-ggmorse.js`,
a classic worker that upsamples the 3200 Hz tap to the 4000 Hz ggmorse needs):
the page probes WebAssembly SIMD before downloading anything (ONNX Runtime
ships SIMD builds only — Safari < 16.4, Firefox < 114, Chromium < 91 have
none), falls back when the DeepCW worker fails or times out loading, and when
`SLOW_TICKS` passes average more than `slowTickMs` (2.5 s; a Pi-class browser).
`localStorage wfCwDecoder` = `deepcw` | `ggmorse` pins an engine
(`CWDecoder.preferEngine()`); a GGMORSE tag on the text line says the fallback
is in use. Server side, `/models/` and `/ort/` are the only resources not sent
`no-store`: they carry a version+size ETag and answer 304 to `If-None-Match`
(`serveStaticFile`), otherwise every CW page load would fetch 27 MB again.
That is not enough on its own: Chrome keeps nothing in its HTTP cache for an
origin whose certificate it was told to accept -- any wfweb server on its
self-signed certificate re-downloaded all 27 MB on every DECODE press
(2026-10-25). So the worker keeps both files in Cache Storage
(`wfweb-cw-model`, `cachedFetch`) with the ETag they came with and asks with
`If-None-Match` on each load: 304 = use the stored copy, 200 = replace it,
unreachable server = the stored copy.
`COMPARE_GGMORSE` in `cw-decoder.js` is off (91e673f7): set to true, it also
runs ggmorse next to DeepCW and shows its copy on a second GGMORSE line for an
on-air comparison. Run `tests/test_cw_decoder.py` after any change to the
worker's streaming logic.

Build mechanics:
- **Server**: `web.qrc` aliases keep runtime URLs at `/web/...` regardless of
  whether the file lives under `web/` or `web-shared/`. C++ never sees the
  source-dir distinction.
- **Standalone**: `tools/build-static.sh` copies `web-standalone/` and then
  `web-shared/` into the same `dist/` layout (no collisions today; if there
  ever are, standalone wins because it's copied first).

When you want to share a file between both builds:
1. `git mv resources/web/<file> resources/web-shared/<file>`
2. Delete the duplicate from `resources/web-standalone/`
3. Update its `web.qrc` `<file alias=...>` line so the source path is `web-shared/<file>` (the alias stays the same — no C++ code changes)
4. Add it to the explicit file list in `tools/build-static.sh` — top-level `web-shared/` files are copied by name, not by glob (only its subdirectories are copied wholesale)

### RTTY bar and the DeepRTTY decoder
RTTY mirrors CW: the rig's RTTY / RTTY-R mode opens `#rttyBar`
(`resources/web-shared/rtty-panel.js` builds it next to `#cwBar`, docked at
the bottom like the CW bar; `rtty-panel.css`, `.mode-rtty` in `theme.css`),
`updateMode` -> `RttyPanel.onModeChange`, and leaving the mode closes it.
Decoding is the DeepRTTY model (`models/deeprtty.onnx` + `.json`, MIT, from
e04/DeepRTTY) on the same ONNX Runtime Web as DeepCW, in
`rtty-decoder-worker.js` (ES module worker). Unlike the CW decoder it taps
the rig's raw RX PCM in `handleAudioData` (`RttyPanel.feedRx`, Int16 at
`audioSampleRate`), not the playback graph: `WfRttyTranslator` in `rtty.js`
mixes the tone pair at MARK / MARK + 170 Hz down, decimates with a
triangular window (box squared: a single box or a ramp folds the alias
bands in at -27 / -11 dB and costs the model a dB at -10 dB SNR), low-passes
and remodulates at 800 Hz on 3200 Hz, mark low -- the model's training
layout (mark 715 / space 885). Polarity comes from the mode: mark is the
lower tone on LSB and in RTTY / RTTY-R (Icom demodulates RTTY as LSB and
keeps the mark on its MARK FREQUENCY setting), the upper one on USB; REV
flips it. The worker keeps a 12 s window, decodes it per second of new
audio (~100 ms on a laptop; the model is 5.7 MB), puts each CTC spike on
the absolute sample timeline, commits characters older than 2 s once by
position and shows the younger ones as the pending tail; the committed
codes go through one stateful `Ita2Decoder` (LTRS / FIGS, USOS) and the
pending ones through a copy of it. The tuning strip is a waterfall of the
*input* audio over the whole passband (300-3000 Hz, ~8 Hz bins, ten
columns a second, posted by the worker with `lowHz` / `binHz`; the input
is box-decimated to ~8 kHz first), ZOOM narrows it to the pair +/- 250 Hz;
a click moves the dial so the clicked signal lands on the pair (sign flips
on USB / RTTY-R, like CW-R). It must show the passband, not just the pair:
on an IC-7300 in RTTY mode the dial is the mark frequency and the audio
mark sits at the MARK FREQUENCY setting (2125 Hz, LSB sense: a signal
670 Hz above the dial came out at 1455 Hz audio, 2026-10-31), so a station
a few hundred Hz off the dial is nowhere near the pair and a +/- 250 Hz
strip showed nothing but noise. AUTOTUNE (same look and states as the CW
one) averages the strip for 1.5 s, scores every centre in the passband by
the *weaker* of its two tones 170 Hz apart (a lone carrier has one tone at
the floor), and moves the dial onto the best pair; the strip's levels are
relative to a slow peak AGC, so the no-signal test is "weaker tone less
than 6 dB above the band median", not an absolute level like CW's. Fallback: `ClassicFsk` in the same worker (one-bit correlators
at 715 / 885 Hz, UART-style start-bit sync), chosen when there is no WASM
SIMD, the model fails or times out loading, or the ticks average more than
2.5 s; `localStorage wfRttyDecoder` = `deeprtty` | `classic` pins one; a
CLASSIC tag on the strip says it is in use. Model + wasm live in Cache
Storage `wfweb-rtty-model` with their ETag (same reasons as the CW model).
**TX is AFSK through the FT8 path** (`WfRttySynth` at 12 kHz ->
`streamDigiAudio`, `setPTT {digital: true}`): the rig's RTTY mode keys FSK
from its key jack, which CI-V cannot drive, so AFSK puts the rig on LSB
(standard 2125 / 2295) and sets the mod level like FT8 does. AFSK is on by
default: the bar engages it as it opens (`wfRttyAfsk`; the AFSK button
turns it off and that choice is remembered), the top-bar mode tile reads
`RTTY - LSB` while it runs (`updateModeBtnLabel`), and the bar's close
button puts the rig back in the mode it was in *before RTTY* (`beforeRtty`,
noted on a fresh entry into RTTY; the AFSK button alone goes back to the
rig's RTTY). A sideband the user leaves by hand closes the bar without
restoring; going back to the rig's RTTY by hand just ends AFSK. While we key, the worker gets a
silence `gap` of the same length so the timeline stays whole. The over is
bracketed with `enableMic` (see the COMP section); proven on the IC-7300
on 40 m, 2026-10-31. **The over is an open channel**, as RTTY is operated:
`openDigiStream()` in both `index.html` (the FT8 pacer worklet in a
queued mode next to its one-buffer mode, same 0x03 frames, PTT after
100 ms, `haltDigiTx` hook; `digiTxFrame()` builds the frame for both
paths; `null` without the AudioWorklet, i.e. an insecure origin, where
the bar falls back to one `streamDigiAudio` buffer per line). The panel
(`openChannel` / `topUp` / `endChannel` in `rtty-panel.js`) renders audio
a character at a time with the streaming `WfRttySynth` (`renderCodes` /
`renderMark`, phase and fractional bit edge carried over, so the piecewise
over is sample for sample the one-shot one) and a stateful `Ita2Encoder`
(the LTRS / FIGS shift persists across characters), keeps ~300 ms pushed
ahead of the rig (`onProgress` counts what went out), sends LTRS
"diddles" while the queue is empty, and on END a LTRS + 0.2 s of mark
before the key drops. The TX button in the compose row opens the channel
(type-ahead: the input's `input` event queues the text and clears the
box, Enter = CR LF, Backspace takes back a character not yet rendered,
Escape = STOP); pressed again it reads END and drains. The TX line in the
text area is the progress display, every character `.rtty-ch` pending /
sending / sent like the CW transcript, with a cursor; STOP cuts at once
and drops what had not gone out from the line too. A macro or a SEND
line while the channel is closed opens it, sends and ends; while it is
open it appends (no preamble) and ends the over unless it carries
`[HOLD]` at the end (`splitHold`), which leaves the channel open --
"[QSO] DE [CALL] [HOLD]" is default slot 9, shown with a trailing
ellipsis and a dashed border. Macros are laid out and edited like the CW
bar's: ten keys F1-F10 in two rows, a key shows its label or else its
text with `[CALL]` `[QSO]` `[RST]` filled in, and EDIT at the end of the
CALL row then a key opens the page's message editor on that key
(`label,message`, see "Macro keys" below; DEFAULT puts the stock macro
back, the bar fades out under it); `wfRttyMacros` (`{slot: text}`) and `wfRttyMacroLabels` are
localStorage in both builds. The RTTY bar has no F-key handler. LOG QSO -> `addQsoLogEntry({mode: 'RTTY'})`; `defaultLogMode()`
says RTTY while the bar is open. The recorder draws the bar's lines under
the scope (`rttyView` / `drawRttyPanel`). Tests:
`tests/rtty_decoder_sim.mjs` (via `tests/test_rtty_decoder.py`) runs the
real worker under node on AFSK from the page's own synthesizer at 12 and
48 kHz, both polarities, clean / -6 / -10 dB, the classic engine, and a
typed over (pieces with idle diddles between them) from the streaming
synthesizer -- run it after any change to `rtty.js` or the worker.

### JTTY bar and the OpenX6100 modem
JTTY is the keyboard mode of WSJT-X 3.2+: 4-GFSK (BT 2) at 31.25 baud, 125 Hz
wide, frames of 59 symbols (13 sync `0223003213120` + 46 data, 1.888 s) that
start at any time, each one 34-bit source "atom" (a call action, a typed
exchange / control phrase, or five characters from a 64-character alphabet)
behind a CRC-12 and a K=10 tail-biting code. Operated like RTTY. ft8ts will
not add it. Browser-side in both builds, no C++, no WebSocket command.
**Codec**: the modem of the OpenX6100 firmware (`src/jtty/`, GPL-3.0-or-later,
written from the protocol description, no WSJT-X code), **vendored** under
`resources/jtty-src/src/` at the commit in `README-vendoring.md`, compiled by
`tools/build-jtty-wasm.sh` (Emscripten, `SINGLE_FILE`) into
`resources/web-standalone/wasm/jtty.mjs` (committed, ~82 KB) behind our flat
C API `wfweb_jtty_wasm.c` (`wfj_*`). The receiver's own thread is never
started: `wfj_rx_feed` feeds and calls `jtty_rx_poll()` (a pass every 0.5 s
of audio over the last 4 s, the whole passband, up to 24 messages). One local
patch, `wfweb-rx-rollover.patch`: a message whose 80 characters are full is
closed and the frame starts a new one (upstream cut the text there; a typed
over from WSJT-X has no EOM until PTT drops and runs for minutes).
**Bridge** `resources/web-shared/jtty.mjs`: `jttyInit()` -> `JttyCodec`
(pack, decode an atom, frame tones, the receiver), `JttySynth` (streaming
4-GFSK at 12 kHz, a symbol at a time, held two symbols back until `end()`:
sample for sample the modem's one-shot `jtty_mod_wave`), `stripFiller`
(WSJT-X's rule for the `<<<<<` diddle frames: a run of them with the blanks
around is one space; the modem does not know filler), `JTTY_BANDS` (WSJT-X
3.3's dial list) and **`JttyOver`, the rules of an open over**, WSJT-X's where
it has one (`mainwindow_jtty.cpp`, `JttyLiveEntry.hpp` at v3.3.0-beta13):
one frame is decided per `nextFrame()`; typed text is released in complete
words with **no hold-back** (WSJT-X holds three words back only for macro
text), the word in hand waits for its space, for `flush()` (Enter, a macro,
END) or for `settle()` (the panel calls it 1.5 s after the last key,
`IDLE_FLUSH_MS`); at a token start the best atom of the released text
(`599 001` is the native serial struct, one frame), inside a word raw TEXT5,
and the rest of a word begun on the air is locked against Backspace; nothing
to release = one filler frame, 32 of them in a row (`FILLER_LIMIT_FRAMES`,
a minute) and the panel drops the key. **A receiver keeps 80 characters of a
message** (the spec's display limit, and X6100 radios cut there), filler
included, so the over closes its message with EOM at a word boundary past 55
characters, or wherever it stands past 75; a flushed message that still fits
is never split. **A message whose text has all gone out is closed by a
frame of its own**: Enter or END after the pause released the last word
finds nothing to put the EOM on, so `flush()` sets `eomDue` and the next
frame is a filler carrying it (`finished` waits for it); without it a
receiver ran the next message into this one and closed the over's last row
by time-out. `line()` (a macro) after text already sent continues that
message instead, EOM on its last atom, no frame spent. The stream is exact:
atoms rendered by the spec's rule (a compact atom and one space, TEXT5
verbatim) are the typed text.
**Frame counts are the protocol's**: `CQ K1ABC CQ` one frame, `K1ABC 599 001`
two (the call, then report + serial), `K1ABC DE W1AW` three (no atom for DE).
**Worker** `jtty-worker.js` (module): `config {rate, band, strip}` / `pcm` /
`gap` / `reset` in, `ready` / `msg {id, freq, snr, frames, gap, done, raw,
text}` (again each time the message grows; `freq` = its lowest tone) /
`spectrum {line, lowHz, binHz}` out; a Kaiser windowed-sinc resampler takes
any input rate to 12 kHz (a plain decimation of 48 kHz folds everything above
6 kHz onto the passband). The first `gap` resets the receiver.
**Bar** `jtty-panel.mjs` (a module script, so `window.JttyPanel` exists only
after the page has parsed: every page hook is guarded) + `jtty-panel.css`,
`.mode-jtty`. It is **docked like the CW / RTTY bars** (the scope stays above;
`resizeCanvases` counts `jttyBar`) but **opened like SSTV**, since JTTY is not
a rig mode: MODE grid `JTTY` -> `toggleJttyBar()`, `closeOtherModes('jtty')`,
`saveVfoSnapshot`, USB, mic level to `DIGI_MOD_LEVEL`, `wfJttyOpen`; none of
that for somebody only watching a shared station (`sendRefused('setMode')`),
who gets the decoder alone (`S.owner` false: that bar does not follow the
rig's mode either, else it closed itself on the next status). The close
button restores; `onModeChange` closes
the bar without restoring when the rig reports anything but USB (3 s of
grace after our own switch, `modePending`, because the old mode is still
reported meanwhile), and so does another panel opening
(`hide({restore: false})` in `closeOtherModesInner`). **`dropVfoSnapshot()`**
(both pages) is what "without restoring" means: a snapshot left behind
blocked the next `saveVfoSnapshot`; under a hand-over (`'jtty'` is in the
`vfoSnapshotHandoff` list with digi / js8 / sstv) it is kept for the panel
opening. The mode tile reads `JTTY - USB`, `JTTY` alone below 600 px: the
longer label pushed the top bar 32 px past a 390 px phone (**`RTTY - LSB`
does the same today**, not fixed here). Receive: nothing is tuned, the
decoder has the whole passband; rows `UTC Hz dB text`, dim until closed, a
row with only filler is not shown; the strip (200-2900 Hz, frequency across,
time down) has the RX / TX markers (`wfJttyRxHz` / `wfJttyTxHz`, a signal's
lowest tone; HOLD TX), and the calls heard over their signals for 60 s
(`senderOf`: `CQ X`, `DE X`, a call alone; recomputed as the message grows,
since a first frame `K1ABC` that becomes `K1ABC 599 001` was the other
station's call); a click on the strip or a row moves the markers, a call
pressed (`pointerdown`) fills QSO; QSO filters to the RX marker +/- 35 Hz.
A dial that moves resets the decoder. **Transmit** is the RTTY bar's recipe
(`openDigiStream`, `enableMic true` first, `setPTT {digital: true}` on the
first chunk, `gap` to the worker meanwhile, no `confirm()` / `prompt()`):
`topUp` keeps 300 ms ahead of the rig; **a frame's 13 sync symbols are pushed
first and its atom is chosen only when the synthesizer has run out of them**
(`tx.inSync`), so a word typed during the sync still makes that frame.
**`stopTx()` unkeys in the same task** (`stream.abort()` then
`channelDone`): the stream reports back a task later, and the bar closing
goes on to `restoreVfoSnapshot`, which retuned the rig while it was still
keyed. `armTxCtx()` makes and resumes `digiTxCtx` in the key press that
transmits, never in `show()`: the bar reopens at page load, outside a
gesture, and a stream on a suspended context never plays, keys or ends
(the contest panel's rule). An exception in the progress callback stops
the over. The
TX row draws every character typed / sending / sent by frame
(`JttyOver.chars`, `eol` marks a message's end), the header `TX sent/total
+waiting`. Macros F1-F10 like the RTTY bar's (`wfJttyMacros`,
`wfJttyMacroLabels`; `[CALL] [QSO] [RST] [NR] [HOLD]`; a `[HOLD]` macro is
typed, not flushed, so what follows continues its message); no F-key
handler. Without the AudioWorklet one `streamDigiAudio` buffer per line
(`renderOver`). LOG QSO -> `addQsoLogEntry({mode: 'JTTY', stx})` and bumps NR
(`wfJttyNr`); `JTTY` is what WSJT-X logs (not an ADIF enumeration yet);
`modeFamily` counts it digital. The contest keyer has **no keyer while the
bar is open** (`keyerForMode`: the rig is on USB and the voice keyer would
answer); a `jtty` keyer is not written. Recorder: `jttyView` /
`drawJttyPanel`. `?m=JTTY` (`urltune.js`). **Measured** (sim, 2500 Hz SNR):
single frames 6/6 at -10 dB, 8/8 at -12 dB, half at about -14.4; WSJT-X's own
decoder is better in fades (two frames of its sample recording that it
copies fail here in the FEC); a false frame passes CRC and grammar about
once in an hour or two of noise (one `TU 3X8BHW CQ` in 65 minutes), nothing
done about it; a station 10 dB weaker within two signal widths of another is
dropped as its ghost. **Not proven**: our overs have not been decoded by
WSJT-X itself, and nothing has been sent on the air
(`node tests/jtty_codec_sim.mjs --wav out.wav "TEXT" [f0]` writes one for
WSJT-X's File > Open). Tests: `tests/test_jtty.py` runs
`tests/jtty_codec_sim.mjs` (spec vectors, frame counts, 300 random typed
overs through the over model, the synthesizer against the modem, the real
worker at 12 / 48 / 8 / 16 kHz and at -10 / -12 dB, two stations, a typed
over with filler, a 150-character over without EOM, 5 minutes of noise on a
pinned seed, a gap; `--sweep`, `--noise <minutes>`), the WSJT-X sample
recording (fetched once to `~/.cache/wfweb-tests/jtty`, pinned by hash,
skipped offline), the wasm exports, the wiring of both pages, and
`tests/jtty_browser.mjs` (two Standalone virtual rigs; `WFWEB_JTTY_URLS` for
the C++ bench; the listening page is fed quiet noise between overs, as in
the RTTY contest test, since the modem works on the audio it is given; ends
with the hand-over to SSTV, `?m=JTTY` and a phone viewport) and
`tests/jtty_server_browser.mjs` (the Server page on the IC-7300 mock: the
qrc serves the modem, an over of the page's own synthesizer fed as RX is a
row, the CQ key sends `enableMic`, a digital key, tagged 0x03 frames and the
unkey, close restores the mode). Run
them after any change to the modem, the bridge, the worker or the bar. The
wasm rebuild needs Emscripten (`. ~/emsdk/emsdk_env.sh`).

### SSTV panel, codec and gallery
SSTV is browser-side in both builds (no C++ for the radio side). MODE grid
`SSTV` -> `window.toggleSstvBar()` opens `#sstvBar`
(`resources/web-shared/sstv-panel.js`, `sstv-panel.css`, `.mode-sstv` in
`theme.css`), an overlay peer of the DIGI bar and JS8 inside `#scopeArea`
(`body.sstv-open`, `closeOtherModes('sstv')`, VFO snapshot on open /
restore on close, mic level to `DIGI_MOD_LEVEL` like `toggleDigiBar`). It
keeps the rig's voice mode (USB / LSB / FM / AM: SSTV on 2 m is FM) and
otherwise sets USB; the BAND select tunes the usual frequencies and sets
their mode; `setMode()` to a non-voice mode closes it.
**Codec**: the `sstv` Rust crate (MIT, 18 modes, the engine behind
slowscan.space) behind a plain C ABI in `resources/sstv-shim/`, built by
`tools/build-sstv-wasm.sh` into `resources/web-standalone/wasm/sstv.wasm`
(committed, ~74 KB; needs rustup + `wasm32-unknown-unknown` + `wasm-opt`).
The crate is **vendored** under `resources/sstv-shim/vendor/sstv/` (v0.3.1,
commit in `README-vendoring.md`) with two patches applied.
`sstv-layout-api.patch` only makes a mode's sequence layout public (sync
spacing, control tones), which the shim exports as `sstv_mode_layout` /
`sstv_mode_vis` for the worker's own image search. `sstv-relock.patch`: upstream
re-anchors a timing sequence only when its sync pulse lands within one
pulse length of nominal timing, so one audio frame dropped or stalled on
the way (the bench put a 20 ms silent frame in the air from a TX underrun,
2026-10-31; a lost packet or sound-card underrun in the field does the
same) moved every later sync off the window and the rest of the picture
came out as garbage — first swapped colours, then wrong brightness, which
looked like a Robot 36 line-pair slip. The patch marks the timing lost on
a cut without its sync and re-acquires with the crate's own `SyncLock`
(three pulses one line apart, the Robot 36 pair aligned by its separator
tones), keeping one extra sequence of estimates meanwhile; two to four rows
stay garbled. `sstv_rx_decode(rate, pin, headerless)` is always called
headerless and pinned (the crate's `without_header()`): **the worker finds
the picture, not the crate** (see below).
The crate's decoder *pulls* samples from an iterator, which cannot wait for
audio inside WebAssembly, so the build runs Binaryen **Asyncify** on it:
`RingIter` calls the imported `sstv_await_samples()` when its ring runs dry,
the JS glue (`wasm/asyncify.mjs`, our own: the GoogleChromeLabs library
parks its unwind buffer in the first KB of memory, too small for the
decoder's call chain) unwinds the stack into a 64 KB buffer and returns a
Promise, and rewinds when `sstv_rx_push` has delivered more. SharedArrayBuffer
+ Atomics.wait would do without Asyncify but needs COOP/COEP headers, which
Pages cannot send and which break the APRS map tiles. Note the crate's
`no_std` build at this commit calls `f64::round` (upstream gap): we build
with its default `std` feature, fine on wasm32. `wasm/sstv-codec.mjs` is
the loader (`new URL('./sstv.wasm', import.meta.url)`, fingerprinted).
**Worker** `resources/web-shared/sstv-worker.js` (module worker) owns the
codec: `config {rate, pinMode}` / `start {pinMode}` / `pcm` / `gap` /
`reset` / `encode` in, `ready {modes}` / `image {mode, w, h, via}` / `row`
/ `done` / `spectrum` / `encoded {int16, seconds, headerSeconds}` out
(contract in the file header). The crate measures frequency by midline
crossings and needs a tone to hold within +/-50 Hz for 3 ms: raw receiver
audio fails that from ~27 dB SNR down, so the worker demodulates first (mix
to 1900 Hz, 4th-order Butterworth I/Q low-pass at 900 Hz, phase difference,
0.6 ms moving average, re-synthesized as a clean tone). Even so the crate's
own VIS / sync detection gave up below +12 dB SNR (2.5 kHz) and missed
starts on the air (2026-10-31), so **the worker runs its own image search**
and the crate only ever decodes from a start it is handed: the VIS is read
from coherent DFT energies of the raw audio at 1100 / 1200 / 1300 / 1900 Hz
over each bit's middle 20 ms, in a bank of five tuning offsets (+/-60 Hz),
with the leader, the framing bits, a 3 dB margin per bit and even parity
(reads the header down to -3 dB; the crate's splitter never saw a bit as a
tone below +12); sync pulses are runs of the 0.5 ms frequency track below
1350 Hz, three of them one line apart (within 2.5 ms) name the mode from
the spacing table -- the smallest that fits, so a Robot 36 pair is not read
as Robot 72 -- and the sequence's other control tones pick the alignment
(the Robot 36 line pair). What the crate eats waits in a 4 s delay buffer,
so a picture found 300 ms (VIS) or two lines (sync) after it began is
decoded from its first sample. A VIS heard while a picture decodes cuts it
short (`done` incomplete) and starts the new one, so a station that stops
early or a START on noise never leaves the decoder deaf for a mode's
duration. Picture *quality* is the limit now: the pixel error is ~40 at
+6 dB and the picture is mush at 0 dB, where the header still reads. The
sweep table is in the file (`tests/sstv_codec_sim.mjs --sweep`). Each
start / `config` / `reset` bumps a generation so the suspended decode
aborts cleanly; rows of an aborted generation are dropped.
**RX** taps the rig's raw PCM in `handleAudioData` (`SstvPanel.feedRx`,
silence `gap` while we transmit), paints rows with `putImageData`, and
on `done` (complete or not: ISS passes end mid-image) PNG-encodes the
canvas into the **gallery**. START (`S.rxForce`, worker `start`) is for a
picture whose VIS was missed: the worker locks on the next three line
sync pulses, in the pinned RX mode or, under AUTO, in the mode their
spacing names, and begins the picture at the first of them out of its
delay buffer, so the lines heard before the press are kept and the
picture comes out shifted up by the lines gone before; that picture's
`done` or DISCARD puts the worker back on the RX setting. With a mode
pinned the worker locks on sync pulses without a START, as the crate did. **TX**: file / camera / gallery picture ->
canvas at the mode's resolution (FIT letterbox / FILL crop, a text
overlay defaulting to the callsign: a one-row textarea that grows to four
lines on Shift+Enter like the RTTY compose box, with a style row -- size
S/M/L as a fraction of the picture height, TOP / MIDDLE / BOTTOM, LEFT /
CENTER / RIGHT, a colour swatch cycle, BOX for a dark band behind it --
in `wfSstvOverlayStyle`, `drawOverlayText`; an optional PIP: a gallery picture in a
corner, `S.pip` / `S.pipCorner`, the PIP button walks the corners then
off) -> worker `encode` at 12 kHz -> the RTTY/FT8 recipe (`enableMic
true`, `streamDigiAudio`, `setPTT {digital: true}`, `digiTxActive` for
the ALC loop); while it goes out `#sstvTxSweep` (a line at the row going
out, the rest dimmed, placed over the object-fit canvas by `setSweep`) is
the progress display, starting after `headerSeconds`. The RX / TX canvases
fill their cards (`object-fit: contain`). Tuning strip: the worker's
1000-2500 Hz spectrum with marks at 1200 / 1500 / 1900 / 2300; a click
puts the signal on 1900 Hz on a sideband (FM / AM: no-op). Desktop shows
RX and TX side by side or, behind the GALLERY header button, the gallery
alone (`data-pane`); phones keep the RX / TX / GALLERY pane tabs. No
`confirm()` / `prompt()` anywhere in the panel: a modal dialog stalls the
page and with it the audio and the decoder (DELETE is two presses, LOG
QSO opens the log modal with `addDigiQso()`).
**Gallery** (`SstvPanel` stores, one interface; two sections, RECEIVED
= `kind: 'rx'` and LOADED = `kind: 'tx'`, every picture picked for TX is
filed there at 640 px at most with its file `name`; the viewer offers
TO TX, PIP, SAVE, DELETE): the Server build keeps pictures on the server
so every device sees them — `ServerStore` over `/api/v1/sstv/images`
(REST_API.md; `<id>.png` + `<id>.json` under `--sstv-dir` / `SstvDir=` /
`<data dir>/sstv`, `handleSstvRequest` in `webserver.cpp`, every change
broadcast as `{type: 'sstvGallery'}` which the page routes to
`SstvPanel.onGalleryChanged()`); Standalone uses `IdbStore` (IndexedDB
`wfweb-sstv`, BroadcastChannel between tabs; both virtual-rig tabs share
it, being one origin).
`scripts/testrig.sh` passes `--sstv-dir .testrig/sstv_<i>` so bench
pictures stay out of the operator's data dir. The HTTP reader now caps any
request at 16 MB (413), a picture at 4 MB. The recorder draws the panel
(`sstvView` / `drawSstvBody`) with the same sweep over the TX picture and
no progress bars: the RX picture filling row by row is its own progress,
so the panel has no RX bar either. **Tests**: `tests/test_sstv.py` runs
`tests/sstv_codec_sim.mjs` (the real worker under node: clean / 8 kHz /
clock error / back to back / reset / pinned / a 20 ms frame inserted and
dropped / START mid-picture with the mode from the sync spacing and a
header cutting that decode short / +12, +15, +6 and +3 dB, sweep mode for
tuning), the wasm export
check, the wiring check and `tests/sstv_browser.mjs` (two Standalone
virtual rigs: A sends, B decodes and files, TO TX, PIP, a START
mid-flight on a second picture, the two-press DELETE, the sweep; with `WFWEB_SSTV_URLS` the same on the C++
bench with a second browser on B watching the shared gallery; a wrong
picture dumps B's 48 kHz PCM next to the screenshots, which the sim's
machinery replays); `tests/test_sstv_gallery.py` covers the REST store.
Run them after any change to the worker, the shim, the vendored crate or
the panel.

### Shared Station (`--shared`): accounts and the gate
Server build only; off by default and then nothing changes. **Scope: a club
or multi-operator station reached on its LAN or over a VPN, never exposed
to the public internet** (no port forward, no public address; an
identity-aware proxy that admits only members counts as the VPN; the user's
decision, 2026-11-22, in SHARED_STATION.md and the README). The server
says when it is reachable anyway, open mode too: `notePublicPeer` (every
HTTP accept and WS connection; `AccessControl::publicAddress`, the host's
own IPv6 prefixes and `--trust-proxy` peers exempt) and
`checkPublicInterfaces` (a public IPv4 on an interface; never IPv6, which
every home host has) feed `webServer::exposure()` -> the console page's
`Internet` row and a `Network:` log warning. Warning only, never refused.
`AccessControl`
(`include/access.h`, `src/access.cpp`) owns accounts, sessions, API tokens,
the setup code, the lockout and `audit.log` in `<data dir>/shared`
(`--shared-dir`); it is Qt5Core + QtNetwork only (`QPasswordDigestor`), no
sockets, so `tests/access_test.cpp` links it alone. Passwords are
PBKDF2-HMAC-SHA256 with the round count in the hash; the rounds run through
libcrypto's `PKCS5_PBKDF2_HMAC` resolved at runtime with `QLibrary` (Qt
already loads libcrypto for TLS; ten times faster than Qt's own, no build
dependency) and fall back to Qt. **Never hash or verify on the web thread**:
`hashPasswordAsync` / `verifyPasswordAsync` run it on a `std::thread` and
come back by `QMetaObject::invokeMethod`, else a login stalls every
listener's audio for the duration. Login is three steps for that reason
(`loginPrecheck` -> verify -> `loginFinish`), with a decoy hash for unknown
names so the timing does not say which names exist.
`webServer` maps HTTP onto it: `requestContext()` resolves the
`wfweb_session` cookie or `Authorization: Bearer` on every `/api/v1/`
request, `handleAuthRequest` (`/api/v1/auth/*`) and
`handleSharedUsersRequest` (`/api/v1/shared/users`, admins with a browser session, never a token) are the routes,
(an account's `notes`, the admins' free text, is in `AccessUser::toJson`, which
only those admin routes send: never put it in the principal or `userJson`),
and `onWsNewConnection` reads the cookie off `QWebSocket::request()`: no
session -> `{type:'authRequired'}` then close 4401 before any state is sent;
with one -> `{type:'access', user}` first, then `sendCurrentState`.
Roles `listen < control < operate < admin` are enforced by one table,
`Access::commandCapability` in `access.cpp` (View / Control / Tx / Admin;
**a command not in the table is Admin-only**, so classify every new
WebSocket command there; `tests/test_access_table.py` checks
`handleCommand` against it, after `setTsqlFreq` was found missing and
refused to every member, 2026-11-17) and `Access::restCapability` (every GET is View,
the other writes by route: the log, the SSTV gallery, station
configuration). **Over REST the radio is read-only on a shared station**:
`Access::restReadOnly` is true for any write under `/api/v1/radio` and the
gate in `onHttpReadyRead` answers it 403 for every account, admins
included, before it looks at the level: no tuning, no key, no keyer, no
tuner, no memory recall. The radio is operated from the page by whoever
has the seat; a token has no expiry and nobody at it, cannot be asked for
the seat and is not in the connection list, and every rule made for a
browser needed a second, weaker copy for it (the 2026-11-20 audit found a
REST key with no audit or time-out, a REST tune past TX inhibit, a REST
key left down when the seat was taken, and REST tuning in the grace /
offer / reserved-slot windows; the user's decision, 2026-11-21). **Do not
add a REST route that sets the radio outside `/api/v1/radio/`**, and do
not bring per-route levels for radio writes back. rigctld (localhost) is
the door for local programs and still keys. Open mode is unchanged.
`handleCommand` asks it first for any browser (`client`
non-null; nullptr is rigctld / REST, gated earlier), `onWsBinaryMessage`
drops 0x03 frames from anyone below operate (one `denied` per stream), and
the REST gate in `onHttpReadyRead` answers 403 `{need}`. A refused command
gets `{type:'denied', cmd, need, reason}`; the `access` message carries
`role`, `can`, `denied` (cmd -> level, so the page's `send()` refuses locally
with a toast, `accessToast`) and `policy`. Policy lives in the settings file
(`Shared/Anonymous` none|listen|control, `Shared/TxInhibit`,
`Shared/TxTimeoutSecs` 600, `Shared/MaxClients` 20), changed by
`PUT /api/v1/shared/policy` (`applyPolicy`, broadcast as `sharedPolicy`).
Visitors (no session) get the anonymous role as an unauthenticated
principal (`via: "anonymous"`), re-roled in place or cut (4401) when the
policy changes; one past `maxClients` gets `stationFull` + 4503 (admins
always get in). `Shared/TxInhibitBands` (policy `txInhibitBands`, rig-file
band names) closes bands to transmitting for everyone, admins included:
`inhibitedBand()` matches the transmit frequency (`txFrequencyHz()`: the other VFO in split) against `rigCaps->bands`,
`txBlockedReason()` is the one text for both inhibits; refused in `setPTT`,
for the on-air commands in the gate (`sendCW`, `packetTx`, `aprsTxBeacon`,
`termConnect` / `termSend` / `termFileSend` / `termXferAccept`, `setTuner 2`:
**a new command that transmits goes in that set**; the log and the mic are
not refused; the same set gets a `tx <who> <kind> <freq mode>` audit line, written by each handler where it takes the command (`onAirAudit`),
`auditOnAir`, one a minute per account and kind, since only `setPTT` has a
key-down of its own; the global inhibit lets `Access::txInhibitExempt`
through: the log and `stopCW`); `seatTick`
releases a key held while tuning onto one. Page: `rigBandTable`,
`txInhibitBand()`, `updateTxInhibitUi()` (the strip's `TX INHIBIT · 20m`,
re-run as the VFO moves), band buttons in the RULES tab. The user list
travels as a file: `AccessControl::exportUsers()` / `importUser()` (hash
included, no ids / sessions / tokens; an import only adds, never replaces),
`GET /api/v1/shared/users/export`, `POST .../import` (a plain `password` is
hashed off the web thread, one entry at a time), EXPORT / IMPORT at the
bottom of the ACCOUNTS tab. TX inhibit holds in `setPTT` for every caller and releases
a held key (`forceUnkey`); `pttAccounting` writes key-down (freq + mode)
and key-up (duration) to the audit log and runs the time-out timer; a
key with no browser behind it is rigctld's. **A route that keys
the rig calls `handleCommand(nullptr, setPTT)`**, as `onRigCtlPtt` and
`PUT /radio/ptt` do (the latter in open mode only: under `--shared` the gate refuses it): queued straight
to the rig, a REST key had no compressor hold and no RADE EOO, and under
`--shared` no audit line, time-out or release under TX inhibit (2026-11-20). The page
(`resources/web/index.html` only) shows `#loginOverlay` on `authRequired` /
close 4401 (setup variant when `setupRequired`; a visitor opens it from the
LOG IN button and may put it away), holds the auto-reconnect while it is up,
and has the **station strip** (`#stationStrip`, `body.shared-on`): a 24 px
row under the top bar, `SEAT <whose> [action]` on the left, `#txInhibitTag`
in the middle, `YOU <name · role>` (`#userTag`) on the right, whose menu has
SCHEDULE, CHANGE PASSWORD (`#passwordOverlay`, `POST /api/v1/auth/password`),
STATION SETTINGS (admins) and LOG OUT. The strip shares the grid's
first row with `#topBar` (`--station-h` added to the first track of every
`#radio` row template; a new template must carry it), so nothing of Shared
Station sits in the top bar: the two tiles there overflowed a phone
(451 px on a 390 px screen, 2026-11-14) and did not say which name was the
seat's. Body classes `access-listen` / `access-notx` / `access-admin` /
`tx-inhibit` dim PTT etc. STATION SETTINGS opens `#sharedOverlay`
(`renderSharedOverlay`, no FUNC tile any more), five tabs
(`sharedView.tab`): NOW (seat card with TAKE IT / CLEAR, TX inhibit, the
connection list with KICK, `/api/v1/shared/connections`), ACCOUNTS,
SCHEDULE (reservations), RULES (the policy: one labelled row per knob with
a line saying what it does, applied on change), AUDIT (below). Only NOW is redrawn by the
seat's one-second countdown; the other tabs hold forms. `--shared` without TLS is refused unless
`--trust-proxy <cidr>` names the proxy whose `X-Forwarded-For/-Proto` to
believe; logins are refused on the plain REST port. The client address is
the rightmost `X-Forwarded-For` entry not in the trusted set
(`AccessControl::forwardedClient`, both `requestContext` and the WS
upgrade): Cloudflare and nginx append to a list the client may start, so
the first entry was the client's to choose, which defeated the per-address
lockout and forged the audit log (2026-11-07; `tests/test_access_forwarded.py`). The console status page
shows the setup code while no admin exists and "open - anyone who reaches
this port can transmit" without `--shared`. HTTP hygiene that came with it,
flag or not: header-read timeout 10 s, a 30 s stall cut on a request body
(`kHttpBodyStallMs`; the 10 s used to run to the response, so any upload
slower than that was dropped, and a whole request now waits for our answer
however long we take), 128-connection cap, a 60 s drain
stall cut (`sweepHttpConnections`), the `Origin`/`Host` check on the WSS
upgrade (`hostOf`), `nosniff` / `Referrer-Policy`, HSTS only with a user
certificate (`--cert/--key`, `Web/CertFile`; chain and EC keys accepted).
A sanitizer fuzz pass over the parser and the WS handlers (2026-11-07,
`tests/fuzz_webserver.py`, run short by `tests/test_fuzz_webserver.py`;
`--duration 900` by hand) found no memory bug in the parser but four ways
to hold the server's memory from a client before login, all fixed in
`webserver.cpp`: one request per connection (bytes after the response are
dropped, every response is `Connection: close`), a 128 MB cap on unsent
response data across connections (`kHttpMaxPendingWriteBytes`, 503 past
it), a WebSocket client with 8 MB unread is cut and spectrum / audio frames
are skipped for one 2 MB behind (`sweepWsClients`, `kWsBinaryPendingBytes`;
Qt's incoming frame / message limit set to 16 MB), and `serveStaticFile`
takes the literal path only (the resource engine cleaned `..`).  **Pending
bytes on a QSslSocket are `encryptedBytesToWrite()`**, not
`bytesToWrite()` (which the drain-stall cut used to read, so it never fired
on TLS): `pendingWriteBytes()`, and `wsRawSocket_` keeps the socket a
QWebSocket was upgraded from for the same reason.  The pass also caught a
use-after-free in `cachingQueue::del` (a reference into the node being
erased; `setPTT false`).  Build for it: `qmake wfweb.pro CONFIG+=debug
"QMAKE_CXXFLAGS+=-fsanitize=address,undefined,float-cast-overflow -g1 -O1"
"QMAKE_LFLAGS+=-fsanitize=address,undefined"`, `ASAN_OPTIONS=detect_leaks=0`;
the radio side prints UBSan "load of value ... not a valid value" for
uninitialised enums at start-up (`rigidentities.h`, `icomudpbase.h`,
`audioconverter.h`), not the parser's, so never set `halt_on_error`.
**The seat** (phase 3, `Seat seat_` in webserver.h): one socket holds it;
Control / Tx commands need it unless `Access::seatExempt` (decoder
bookkeeping, the seat commands) -- `seatRequired` in the gate, the 0x03
path, and the REST gate for what REST still writes at those levels, a QSO
into the log and a picture into the gallery (409 unless the seat is free or
held by the token's own account; rigctld is never held to it). `seatCommand` handles
`seatTake` (free: take, or the offer / grace; held: request, `force` for
admins), `seatRelease`, `seatHandover {accept}`, `seatCancel`,
`seatAccept`, `seatPrivate`, `seatClear`; `seatTick` (1 s) runs grace
expiry (`seatGraceSecs_`, a dropped holder's session gets it back in
`seatOnConnect`), the offer down the queue (`seatOfferNext`, 30 s each),
the unanswered-request grant (`seatRequestSecs_`, never while the holder
keys), idle release and the max-time-while-others-wait release, with a
`seatNotice` a minute before. `seatGive` / `seatFree` force-unkey a keyed
previous holder and audit `seat-take` / `seat-release` / `seat-request` /
`seat-declined` / `seat-grace` / `seat-private`. `seatHides(client)` keeps
audio (`sendBinaryToAudioClients`) and spectrum (`sendBinaryToAll`) from
non-holders when the holder is private or listen-in is off; admins always
see. State goes out per socket as `seat` (`seatJson`: holder, mine, queue,
position, request / requested / offer / grace with seconds), `seatLost`,
`seatNotice`. Page: `seatState`, in the station strip `#seatWho` (whose
seat, in words) and the `#seatTag` button next to it (the one action that
applies: TAKE / ASK / WITHDRAW / LEAVE LINE / OPTIONS, hidden when there is
none), `#seatPrompt` (above the start, power-off and login screens: a
holder who reloaded sits on CLICK TO START with the seat back) (HAND OVER / DECLINE or TAKE
IT / PASS), `#seatMenu` (release, private), `body.seat-watch` dimming, `body.seat-hidden` + `#seatHiddenBanner` over
`#scopeArea` while `seatHides` keeps audio and scope from us (private
session or listen-in off; set in `updateSeatUi` from `privateNow`),
`send()` refuses `needsSeat` commands locally. With the seat free that
refusal also blinks TAKE (`seatTagNudge`). A command the page sends on its
own must not go through that path: `scopeRigAssert` (scope settings on
connect) returns early when it would be refused, else a non-holder got the
toast before touching anything. Policy knobs `Shared/Seat`,
`SeatIdleSecs`, `SeatRequestSecs`, `SeatMaxSecs`, `SeatPreemptHigher`,
`ListenIn`, `AllowPrivate` in the SHARED window's RULES tab.
Tests: `tests/access_test.cpp` (unit, the capability table included),
`tests/test_access.py` (the real server with `--shared`: setup, cookie on
the WS upgrade, tokens on the plain port, account management, lockout last
since it locks 127.0.0.1), `tests/test_access_roles.py` (its own server
with the seat OFF: the command / 0x03 / REST gates per role, visitors, TX
inhibit, time-out, the cap, KICK, the audit lines; `launch_shared_wfweb`
and `SharedServer` in conftest), `tests/test_access_seat.py` (the seat:
gate, request / decline / hand-over, queue and offers, grace, the clocks
at 2 s, admin take and clear, TX following the seat, REST 409, private and
listen-in, seat off), `tests/test_http_hardening.py`. Docs:
`SHARED_STATION.md`.
**Reservations** (phase 4): `Reservation` / `Occurrence` / `Reservations`
in access.h (pure: `expand` steps a day or a week from the first start
and skips straight to the window, `add` refuses an overlap on any run in
the next year naming the other slot, `activeAt` / `nextAfter`;
`reservations.json` in the shared dir; unit-tested with fixed dates).
`webServer::seatTick` makes the seat follow it: at a slot's start the
owner is given the seat if connected (`seatResKey_` marks the run so it
happens once; never mid-transmission), else the holder is told; five
minutes before, a non-owner holder is warned (`seatResWarnKey_`); a free
seat waits for the owner for `kReservationHoldSecs` (15 min); the owner's
`seatTake` while someone else holds it is immediate; the unanswered-request
grant and the max-time release skip a holder who owns the running slot.
`seatJson` carries `reservation` (with `mine`, `holdUntil`) and `next`.
REST `/api/v1/shared/reservations` (GET any account, POST / DELETE admin,
409 `{conflict}`); removing an account removes its slots. Page: the
SCHEDULE tab of the SHARED window (datetime-local in the browser's
zone -> ISO UTC), the SCHEDULE entry of the user menu (`#scheduleOverlay`,
`renderSchedule`) for everyone, the strip's `reserved for name` / `TAKE`
states and tooltip. Tests: `tests/test_access_reservations.py` (REST
rules, owner priority with the owner away then arriving, hand-over at the
start, the holder told when the owner is absent, a weekly slot a week old
running now, account removal, audit).
**Callsigns and the log** (phase 6): ADIF `STATION_CALLSIGN` is the call
used on the air, `OPERATOR` the person. `QsoRecord` has `operatorCall`
(`OPERATOR`, kept by `toAdif(false)`) and `userId` (`APP_WFWEB_USER`,
dropped by it like the other `APP_WFWEB_*`; `fromJson` never reads it).
`AccessUser.onAirOwn` (JSON `onAir`: `station` | `own`, `setOnAir`, own
needs a callsign; both are the admin's to set) rides on `AccessPrincipal`.
**The on-air call follows the seat**: `webServer::onAirCall()` is the
holder's callsign while an `own` account holds the seat (`onAirHolder()`),
else the configured station call `reporterCallsign`, which alone is
persisted; with the seat off it is always the station call.
`applyOnAirCall()` is the one place a change is applied (the digital voice
modem's `setTxId`, the FreeDV / PSK reporters, `stationChanged`, the `onair`
audit line), called from `seatGive`, `seatFree`, `seatOnDisconnect`,
`applyStationCallsign`, `refreshUserClients` (an account's role, callsign
or `onAir` edited: its sockets get a new `access`, a holder left without a
callsign loses the seat; a role lowered below Tx releases its key, below
Control frees its seat -- a socket used to keep the role it connected
with, so a demoted operator kept transmitting until a reload, 2026-11-20)
and a seat policy change. **Read `onAirCall()`,
never `reporterCallsign`, for anything that identifies the station on the
air**; `reporterCallsign` is the station call (what the club log is, the
settings file, `PUT /api/v1/station`). `stationChanged` / `rigInfo` carry
the on-air call in the old field plus, in shared mode only, `clubCallsign`,
`onAirOwn`, `onAirOperator`. `seatEligible` refuses `seatTake` /
`seatAccept` from an `own` account without a callsign; `onAirDenies` holds
`aprsTxBeacon`'s `src` and `termConnect` / `termRegister`'s `ownCall` to
the on-air call, any SSID (`denied`, need `callsign`); audio modes cannot
be checked, the page follows the on-air call. The log: `logbookAdd` /
`logbookUpdate` / `logbookRemove` take the principal (`wsInfo` for a
socket, `restPrincipal_` for REST, nullptr = rigctld / internal / no
`--shared`); `logbookAdd` stamps `stationCall` = `onAirCall()`,
`operatorCall`, `userId` over what the client sent, `logbookUpdate` keeps
the stored three. Three predicates decide everything: `logSees` (admins
all; an account the club log = `isClubCall(stationCall)`, empty included,
plus its own records; visitors nothing), `logMayChange` (admins; the
account that logged it; ownerless = admin), `logMayExport` (admins the
club log; an account its QSOs under its own call). Every route filters
with them (`Logbook::Filter` on `page` / `toAdif` / `workedCalls` /
`unexportedIds` / `markExported`; `/worked` answers for the call the
viewer transmits as) and `logbookSend` sends `qsoAdded` / `qsoUpdated` /
`qsoDeleted` / the summary per socket, only to those who may see the
record, with that viewer's own counts (`logCounts`, from `Logbook::tally`:
counts per (account, station call) kept as records change, never a scan
per socket). Clear, ADIF import and `mergeLogbook` are Admin in the
capability tables; `updateQso` / `deleteQso` are seat-exempt and the REST
gate skips the seat for `/api/v1/logbook/<...>` (not for `POST
/api/v1/logbook`, which is stamped with the call on the air).
`wsjtxSendQso` only for station-call QSOs. Audit: `onair`, `qso-edit`,
`qso-delete`, `log-import`, `log-clear`, `log-merge`. Page:
`stationInfo` / `applyStationInfo`, `App.callsign.setGuard(callsignGuard)`
(a panel's edit is refused for non-admins, and for admins while a member
is on the air under their own call), `updateCallsignUi` (MY CALL
read-only; for an admin it shows and edits the station call,
`stationCallEdited`), the strip's `#seatWho` (`yours · F/K1FM`), `qsoMayChange`, the
`has-ops` columns of the log, the callsign field and STATION / OWN button
on the ACCOUNTS tab's rows; no `mergeLogbook` in shared mode.
Tests: `tests/test_shared_logbook.py` (its own server with a UDP socket as
the remote logger), the `onAir` and tally parts of `access_test.cpp` /
`logbook_test.cpp`. Next: proxy identity (phase 5).
**The audit log in the page, and an account's activity** (#162).
`AccessControl::auditPage` reads `audit.log` backwards from a byte offset
(`before` / `next`), at most `kAuditScanBytes` (512 KB) a call whether the
lines match or not: it runs on the web thread and the file has no size
limit, so a filtered page may be short or empty with more to come, and the
page's `auditLoad` goes on by itself, `AUDIT_STEPS` requests a press. Only
pruning shortens the file; a `before` past its end means the end.
`GET /api/v1/shared/audit` is for admins with `via == "session"`, never a
token. **A new audit event** goes in SHARED_STATION.md's table and needs a
family (the word before its first `-`) in `kAuditFamilies`, which gives it
its `kind`, the AUDIT tab's filter; `tests/test_access_audit.py` checks both
against the source. The page shows event names as they are in the file and
folds a key-up into its key-down (`auditRows`), in UTC.
`AccessUser` has `lastSeen` (`noteSeen`: a page connecting or going, a
request with the session cookie, once a minute for the pages that are open;
never a token; kept to 5 min unless exact), `lastTx` and `lastTxOn`
(`noteTx`: the key-down in `pttAccounting`, and `auditOnAir` ahead of its
one-a-minute throttle, for CW / packet / APRS / a tune). Like `notes` they
are in `AccessUser::toJson`, so admins only, never in the principal or the
export. They are written by the `expireSessions()` sweep and by `~webServer`;
a `users.json` without the `lastTx` key is an older server's and is filled
once from the sessions and the log (`seedActivity`). `sharedUsersJson()`
adds `connected`. The seeding fills only the accounts with no `lastTx`.
**A new account goes through `AccessControl::nameAllowed()`**, not
`validName` alone (the form, the setup, the import): it refuses `anonymous`
and `rigctld`, the audit log's names for a visitor and a local program,
which an account of that name could not be told from. Login keeps
`validName`, so an account that already has such a name still gets in.
`_find_free_port()` in `tests/conftest.py` hands out web ports between
20000 and 30000, with the next one (the plain REST port) free too.
**Never pick a server port with `bind(0)`**: Linux gives it odd ports and
gives outgoing connections even ones from the same range, and a listener
cannot bind a port a live connection is on, so web port + 1 was where the
test run's own connections sat and the server ran without its plain port
("Connection refused" in `test_schedule_rest`, one run in seven and on the
Ubuntu runner, 2026-11-26).
**The 2026-11-21 audit** (five reviews of the gate, the seat, the accounts
code, the auth handlers and the page, then the fixes; the rules that came
out of it, each from a defect found):
- *One spelling per route.* `onHttpReadyRead` takes the trailing slash off
  an `/api/v1/` path **before** the gate; `handleRestRequest` must not
  normalize again. The router used to chop it after the gate had read the
  path with it, so `DELETE /api/v1/logbook/` was a QSO-level route to the
  gate and "clear the log" to the router: an operate account cleared and
  imported the log. `restCapability` strips slashes too.
- *What a token may not do.* `/api/v1/shared/users*`, `/api/v1/shared/audit`,
  `/auth/password` and `/auth/tokens` need `ctx.who.via == "session"`: a token has no expiry
  and is taken on the plain port, and an admin's made itself an admin
  account and exported the hashes. Policy, connections and the seat stay
  open to an admin's token (the documented way for a script to set TX
  inhibit). An admin-set password and a recovery clear the account's
  tokens (`clearTokens`).
- *A write with the cookie comes from our page*: in shared mode a
  non-GET with a session cookie and an `Origin` of another host is 403
  (a sibling host passes SameSite=Strict). The WS upgrade peeks 16 KB and
  refuses a header block that does not end in it.
- *Refuse before buffering*: the pre-gate in `onHttpReadyRead`
  (`HttpConn::preGated`) resolves the caller from the headers, answers 401
  before the body and caps `Content-Length` per route. The guard at the
  top also tests `requestComplete`, so a connection waiting for its
  password check takes no second request.
- *Password hashing is a queue* (`pwJob` / `pwPump`, two threads, sixteen
  waiting, `pwBusy()` answers 503). **Call `pwBusy(socket)` before
  `hashPasswordAsync` / `verifyPasswordAsync`**, and count a failed guess
  even when the socket has gone (`loginFinish` in the continuation).
- *Lockout keys* (`access.cpp`): `name:<lower>|<addr>` and `ip:<addr>`
  (an IPv6 /64, `ipKey()`) at five, `name:<lower>` at fifty; a login name
  that fails `validName` is a miss for the address only and is written to
  the audit log as `?`. `audit()` cleans its `who` (`auditField`): never
  hand it raw request text and assume a line is a line. `failures_` is
  pruned in `expireSessions()`.
- *Everything that transmits asks `txBlockedReason()`*: `setPTT`, the gate's
  on-air set, `onAprsBeaconRequested`, **`onPacketTxReady`** (the AX.25
  link layer's own frames, which keyed the rig under TX inhibit) and
  `onRigCtlCw` (rigctld's `send_morse` now comes through the web server:
  `rigCtlD::cwRequested`, `routeCw`). TX inhibit switched on also calls
  `stopCwKeyer()`.
- *The on-air call moving ends what was set up under the old one*:
  `applyOnAirCall` -> `termFollowOnAirCall()` disconnects AX.25 sessions
  and unregisters listeners whose call is not `onAirCallIs()`. `packetTx`'s
  `src` is held to the on-air call like the beacon's; `termConnect` /
  `termRegister` take AX.25 addresses only (`ax25CallOk`).
- *The seat is given only to who may hold it*: `seatMayHold()` before every
  `seatGive` that is not the holder's own `seatTake` (reserved slot,
  unanswered request, hand-over, offer, grace). *A socket the server ends
  goes through `cutClient()`* (kick, logout, disabled, removed, password
  reset, expiry, visitors refused): the seat frees with no grace, the
  level drops to None at once, `abort()` follows `close()` after 2 s.
  `seatOfferNext()` respects the reserved slot's 15-minute hold; the grace
  keeps `sinceMs` and the pending request; seat-exempt commands do not
  count as the holder's activity; a holder's own key-up, and the mic
  client's own `enableMic false`, are never refused (seat or inhibit);
  switching the seat on unkeys. A request made within a minute of a
  decline gets its deadline counted from the end of that minute, never no
  deadline at all (one without kept everyone behind it waiting).
- *`onWsDisconnected` tears down TX only for the socket that owned it*
  (`wasKeyer` / `wasMic`): the FreeDV and packet blocks ran for any socket
  that closed, so a listener leaving stopped the drain that unkeys a
  packet burst.
- *Times in a text for a page are UTC and say so* (`hhmmUtc`).
- *Input is typed*: `applyPolicy`'s caller and the users PUT answer 400 to
  a value of the wrong type (`"true"` read as false switched TX inhibit
  off), and the users PUT validates every field before applying any.
- *The page*: `escapeHtml` escapes quotes (both forks, and the copies in
  `packet.js`, `cw-decoder.js`, `rtty-panel.js`): the log's edit row puts
  QSO fields in `value="..."` and a member's QSO ran script in an admin's
  page. `logbook.cpp` cleans the short QSO fields as a second fence.
  `sendQuiet()` / `sendRefused()` are for what the page sends on its own
  (never `send()` from an automatic path: every watcher got the toast);
  `resetSharedUi()` clears the seat state and the admin / password /
  schedule overlays when the login sheet comes up or the socket goes;
  `seatLost` and a denied `setPTT` drop the PTT latch and the mic.
- *macOS*: the TLS proxy records each connection's real client
  (`TlsProxyWorker::clientOf`, keyed by the proxy's local port) and
  `webServer::clientAddress()` reads it; without it every client was
  127.0.0.1 (one lockout for all, `--trust-proxy 127.0.0.1` trusting
  everyone). Compile-checked on Linux only: the macOS runner is its test.
- `main.cpp` refuses `--shared --no-web`; `servermain` warns about
  `--rigctld-bind-all` under `--shared`.
- Patching `webserver.cpp` by script: a bare `s.index()` on an anchor that
  also matches a forward declaration duplicated 1400 lines of it. Anchors
  must be unique and in order.

### Shared theme + component kit (`theme.css`)
`resources/web-shared/theme.css` is the single source of UI styling for both
builds (linked from each `index.html`, aliased in `web.qrc`, copied by
`build-static.sh` — same plumbing as `js8-panel.css`). Two layers:
- **Design tokens** (`:root`) — colors, type scale, spacing. Use these vars
  instead of hardcoded hex/px.
- **Component kit** (`.wf-*`) — one button / tab / field / progress shape for
  every mode panel. Each panel keeps its identity by setting `--mode-accent`
  via a `.mode-*` helper (`.mode-cw`, `.mode-digi`, `.mode-js8`, `.mode-packet`,
  …); the `.wf-*` components inherit that tint through `var()`.

Design intent is "one component kit, tinted per mode". Do **not** reintroduce
per-panel button/tab/input styling — set a `--mode-accent` and reuse `.wf-*`.

### BAND picker
The BAND overlay recalls the rig's band stacking register like the front-panel
key: the page sends `setBand {bsr, reg, save}` (CI-V `1A 01`), the transport
applies freq + mode + filter (`applyMemoryToVfo` on the server, the `1A 01`
branch of `serial-transport.js` on Standalone) and the normal readback
confirms. `bsr` comes per band in `rigInfo.bands[]` (rig-file `Bands\N\BSR`,
exported by `extract-rig-caps.py`; 0 = no register) and those bands fall back
to `setFrequency` with the page's `bandLastFreq`. Icom only: the Kenwood/Yaesu
rig files list band codes under the same "Band Stacking Reg" label, but their
commanders turn it into a native band-select (`BD`/`BU0`/`BS`) with no readable
record, so `addBandCaps` reports `bsr: 0` for them and the virtual rig. Data mode from the register is intentionally not applied
(wfweb owns data mode).

**The rig never stores the VFO into a register on CI-V tuning** — only its own
BAND key does (IC-7300 bench, 2026-10-09). So `save` names the register being
left (its `bsr` + the slot the page last recalled there, `bsrReg`) and the
transport stores the current VFO in it first, read-modify-write: a write
without the data/tone bytes gets NG, so the reply's bytes after the filter are
echoed back verbatim (`bandStackType.tail` / `parseBandStackReply().tail`),
which also keeps tones and sidesteps the per-rig layout of those bytes. On the
server, `queue->add()` echoes both the read and the write through
`receiveCache()` synchronously with the queue mutex held: the read echo has
freq 0, the write echo is flagged by `bsrWriteEchoPending` — touching the queue
on either deadlocks the server.

### FT8 / FT4 message forms (`digi-msg.js`)
A message holds two plain calls only when both are standard (`digiStdCall`,
WSJT-X `stdCall`); a nonstandard one (AO40EUDXF, VE3/W9XYZ) needs a hashed form,
or `encodeFT8` falls back to 13 characters of free text without a word: "AO40EUDXF
VA2BBW FN35" went out as "AO40EUDXF VA2" and pskreporter spotted "VA2" (#153).
`digiQsoTexts()` / `digiCqText()` build every TX line and follow `genStdMsgs` in
WSJT-X: Type 1 `<NONSTD> STD grid/report`, Type 4 `NONSTD <STD> RR73/73` and
`CQ NONSTD` with no grid. **Never build a TX line by concatenating calls.** ft8ts
matches `ft8code` bit for bit on these forms, so a fault is on the page's side.
Decodes reach the QSO logic through `digiStdMsg` / `digiSplitMulti`, which take
the brackets off, so the sequencer only ever compares plain calls; an unresolved
`<...>` stays and a click on one is refused. The worker saves our call and the DX
into its `HashCallBook` on every decode (`digiHashCalls`), as WSJT-X always
resolves those two: `<VA2BBW> AO40EUDXF RR73` is otherwise `<...> AO40EUDXF RR73`
and never reads as addressed to us. The module loads *ahead of* the page script,
whose start-up builds the rows. Two nonstandard calls, or a /P or /R call next to
a hash, cannot carry a report at all (protocol limit, same in WSJT-X). Field Day
keeps plain calls. Tests: `tests/test_ft8_msg.py` (`ft8_msg_sim.mjs` through the
real codec; `ft8_msg_browser.mjs`, whole FT4 QSOs on two Standalone virtual rigs,
or on the C++ bench with `WFWEB_FT8_URLS`).

### FT8 / FT4: a click while our own over is on the air
The decode of a station answering our CQ lands at the top of our next slot,
as the auto-CQ starts, so the operator's click on it comes a moment late. A
click on a decode (single or double: `digiRowClick` = `digiRowSelect` +
`digiTakeOverTx`, both forks) that arms a different message for *this* slot,
less than `digiLateStartLimit()` into it (FT8 4 s, FT4 1 s), cuts the over
and sends the new message at once: `executeDigiTx` drops its opening so the
rest stays on the slot's timeline. **A late-started over decodes** (ft8ts,
SNR in 2.5 kHz: FT8 with 4 s gone 12/12 at -15 dB, FT4 with 1 s gone 12/12
at -15 dB); the #74 fix assumed it could not and kept the slot silent, so the
answer went out a cycle late. The key stays down across the switch;
`digiTxOnAir` names the over that owns the TX state, so the cut over's late
`onDone` only closes its row. Past the limit a single click leaves the over
on the air (it counts as no try at the new message) and a double click cuts
it and skips the slot (`digiSwitchAbortedSlot`). Test:
`tests/test_ft8_takeover.py` (`ft8_takeover_browser.mjs`, FT8 on two
Standalone virtual rigs, or the C++ bench with `WFWEB_FT8_URLS`). Under
Shared Station: `TESTRIG_SHARED=1 scripts/testrig.sh up 2` starts the bench
servers with `--shared` (accounts in `.testrig/shared_<i>`, setup code in
the log) and `WFWEB_FT8_LOGIN=name:password` makes each page log in, take
the seat and work under the call the server puts on the air; it releases
the seat at the end, since a holder that vanishes keeps it for the 30 s
grace. Passed as admin, as a member on the station call and as one on
their own call (2026-11-17).

### FT8 / FT4: CQ: NONE / FIRST / MAX DIST
By default a station answering our CQ is answered by the operator's click
(WSJT-X's `CQ: None`). The `#digiCqAnswerBtn` button next to TX EVEN / CALL CQ
steps NONE -> FIRST -> MAX DIST (`digiCqAnswer` = `none` | `first` | `dist`,
`localStorage wfDigiCqAnswer`, none unless chosen), WSJT-X's `CQ: First` (the
old "Call 1st") and `CQ: Max Dist`. While the message in hand is our CQ,
`digiCqAutoAnswer()` runs at the top of `handleDigiAutoQso` over the whole
batch of decodes: the callers are the decodes addressed to us with a grid or
nothing after the calls (`digiCqCallerOk`), FIRST takes the first decoded,
MAX DIST the one whose grid is farthest from ours (`digiGridKm` in
`digi-msg.js`, square centres; a caller without a grid ranks last, the first
decoded wins a tie). It is followed by `digiTakeOverTx()` like a click, and
differs from a click in one thing: the TX offset stays on the CQ, only the RX
marker moves. A station the sequencer logged within `DIGI_SAME_QSO_MS` is not
answered again. **CQ is not called again after the QSO, on purpose**: WSJT-X
de-activates Enable Tx at the end of each QSO ("an operator aid, not an
operator replacement"), and a loop would run a station, a shared one
included, with nobody at it (asked for by a Shared Station tester,
2026-11-18). Identical in both forks. Test: the fourth part of
`tests/test_ft8_takeover.py`.

### FT8 / FT4: when a QSO is logged
Search and pounce: when their RR73 / RRR is decoded (`EXCHANGE` / `REPORT`
-> `LOGGED`), before our 73 goes out. **CQ side: when our RR73 has gone out**,
as WSJT-X does, not when their 73 comes in. `executeDigiTx` notes the QSO on
the over as it starts (`over.qso`: call, both reports, audio offset, taken in
state `RREPORT` for a text ending in RR73 / RRR) and its `onDone` logs it when
the over ran to its end; a cut over (Halt, take-over, double click) logs
nothing. The note is taken at the start because a click on the next caller
while the RR73 is on the air changes `digiQsoPartner` and the reports before
it ends. Waiting for the 73 with that station still the partner lost every
QSO of a pile-up run: no LOGGED row, nothing sent to the server (2026-11-16);
many stations send no 73 after an RR73 at all. `logDigiQsoOnce` keeps it to
one entry: the RR73 repeated for a station that did not copy it and the 73
that answers it are the same QSO (same call, band and mode within
`DIGI_SAME_QSO_MS`, 5 min). The LOG QSO button calls `logDigiQso` directly
and always logs. Field Day has its own rule (`logDigiFdQso`, on the exchange).
Identical in both forks. Test: the third part of `tests/test_ft8_takeover.py`.

### Mode panels put the VFO back
FT8/FT4 and JS8 force USB and retune to their dial frequency on open. Both
`index.html` snapshot frequency + mode + filter first (`saveVfoSnapshot`) and
restore it on close (`restoreVfoSnapshot`) — skipped when the band was changed
inside the panel, and handed over instead of restored when one panel opens
straight over the other (`vfoSnapshotHandoff` in `closeOtherModes`). The
restore sends `setMode {value, filter}` as one command on purpose: a trailing
`setFilter` rebuilds from the server's mode cache before the mode reply is
back and would undo the mode. Packet and FreeDV do not use this.

### Speech compressor: COMP controls and the digital-TX hold (#147)
FUNC has a COMP tile (CI-V `16 44`, `setCompressor`, `compressor` in status /
update, gated on `hasCompressor`) and GAIN a COMP row (`14 0E`,
`setCompLevel`, `compLevel`, shown 0-10 like the radio, gated on
`hasCompLevel`). wfweb's digital modes transmit in plain USB / LSB, where
Icom keeps the voice COMP in the path (the older rigs force it off only in
the SSB data modes, IC-7600/7100/9100/785x manuals; the IC-7300-generation
manuals state no such rule, so even USB-D would not reliably take it out),
so every key wfweb modulates itself is flagged
`setPTT {value: true, digital: true}` (FT8/FT4, JS8, TUNE; FreeDV / RADE and
packet are known to the backend) and the backend switches COMP off before
the key and back on after the unkey: `holdCompressorForDigitalTx` /
`releaseCompressorHold` on the server (every unkey site calls the release,
including the vanished-client and shutdown paths), `_holdCompressor` /
`_releaseCompressor` in `serial-transport.js` (`_takeCompressorRestore`
on close, below) and its mirror in `virtual-transport.js`. SSB only, never on an
unread state, never switched on if it was off, and a `setCompressor` during
the over wins. A new digital TX path must send `digital: true`, and must
bracket the over with `enableMic true` / `false` like FT8 does: that is
what sets up the TX audio chain and the rig's MOD input (the RTTY bar
keyed the IC-7300 with 0 W out without it, 2026-10-31).
Tests: `tests/test_compressor.py` (server, IC-7300 mock) and
`tests/comp_browser.mjs` (Standalone virtual rig).

**The same hold puts the rig's SSB transmit filter (TBW) on WIDE.** Plain
USB / LSB keeps that filter in the path too (FUNCTION > TBW: WIDE 100-2900,
MID 300-2700, NAR 500-2500 Hz by default; CI-V `16 58` = 0 / 1 / 2, rig-file
"SSB TX Bandwidth", `hasTxBandwidth` in `rig-caps.js`; nine rig files:
IC-7300, 7300MK2, 705, 7610, 7760, 785x, 905, 9100, 9700; no other rig has
the command). On NAR an FT8 tone below
500 or above 2500 Hz left the IC-7300 with next to no power, and the ALC
loop cannot make up for a filter: its gain is capped (2026-11-16). The rig
keeps **one TBW setting with COMP on and another with COMP off**, so the
hold reads it after the COMP switch: the reply is the setting of the state
the over runs in and lands a few tens of ms after the key. Not WIDE:
remembered, WIDE set; the release puts it back *before* COMP returns (unkey,
TBW, COMP). `holdTxBandwidth` / `tbwHoldPoll` / `releaseTxBandwidth` on the
server, called from the two COMP functions so every keying and unkey site
has it; `_holdTxBandwidth` / `_onTxBandwidth` / `_releaseTxBandwidth` in
`serial-transport.js`, mirrored on two slots in `virtual-transport.js`.
**The read must be one sent after the COMP set went out.** The FUNC TBW tile
reads the filter too, and a read queued or on the wire from before the
switch answers for the other setting; behind a busy queue (a server just
started) it came seconds late, the hold set WIDE from the COMP-on setting
and wrote that one into the COMP-off slot (caught by the mock, 2026-11-17).
So `tbwHoldPoll` waits until no COMP set is left in the queue
(`getQueueItems`), 100 ms more, asks, and accepts the cache only when the
read's `req` (stamped as it goes out) is at or after that and its `reply`
after the `req`; `cacheUpdated` fires only on a changed value, hence the
polling, for as long as the over lasts. **It waits whether or not the hold
switched COMP itself**: an immediate set is in the cache as it is queued, so
after the operator's own `setCompressor` the hold finds COMP "off" while the
rig still has it on (two TBW tests on the macOS runner, behind its slower
queue, 2026-11-17; `test_comp_switched_just_before_the_key_reads_the_right_filter`).
Standalone does the same on its
key queue (`_queue.indexOf('setCompressor')`, `_tbwAsked`). A
`setCompressor` during the over puts the held filter back first and holds
the other one. Confirmed by the operator on the IC-7300 (2026-11-17, before
the tile): the rig takes the set while keyed and the power
is back outside 500-2500 Hz. Tests: the TBW cases of
`tests/test_compressor.py` (the mock keeps a setting per COMP state) and
`tests/tbw_browser.mjs` (Web Serial transport against a fake IC-7300).

**Standalone `close()` writes the rig back itself** (`_close()` in
`serial-transport.js`): the unkey when the rig is keyed or a key / unkey is
still queued, the held filter, COMP, then both mod inputs as read at connect
(never a WLAN / LAN value), straight to the port, each write under
`withDeadline`. What to write is settled before the first await and the
command queue is dropped with it; `_closing` then keeps `sendCommand` and
`_enqueue` out. Until 2026-11-26 none of it ran: `withDeadline` was called
and never defined (it came from the unmerged multi-rig branch), the
ReferenceError went into a best-effort `catch`, and the rig was left on USB
inputs, COMP off and WIDE. With the helper in, the queue still drained
while `close()` awaited: a key queued as the port closed went out behind
the restore and left the rig on transmit, and an unkey's queued filter /
COMP restore was dropped with the queue. **A setting the transport changes
on the rig for its own use needs its way back in `_close()`**, and a test
in `tests/tbw_browser.mjs` that closes the port and reads what the fake rig
received. Not done there: the scope output stays on (the server leaves it
on too), and a tab closed or reloaded runs no `close()` at all.

**FUNC TBW tile** (after COMP, both forks, SSB only like the rig's key): the
setting in use, WIDE / MID / NAR, a press steps to the next
(`setTxBandwidth {value}`, `txBandwidth` in the WebSocket status / update,
`hasTxBandwidth` in rigInfo; Control level in `access.cpp`). It shows and
writes the setting of the current COMP state, so it changes when COMP does:
the server re-reads `16 58` 200 ms after any COMP change (`receiveCache`,
deferred) and the status build asks for it in SSB only (`getCache`, which is
all the polling there is: the rig does not announce its own TBW key).
Standalone reads it at connect, on the 5 s slow tick, on a mode change and
after a COMP change. During a digital over the tile says WIDE; a press then
is the operator's word: `tbwRestore` is dropped and the end of the over
leaves it.

### FUNC AGC tile
The AGC tile (ahead of NOTCH) steps through the rig's settings like its AGC
key, sending `setAGC {value}` (CI-V `16 12`, Kenwood `GC`; `agc` in status /
update). **The values differ per rig**: IC-7300 and most Icoms 1 FAST /
2 MID / 3 SLOW, IC-7600 0-2 FAST-SLOW, IC-785x and IC-7200 with 0 = OFF,
TS-590SG / TS-890S 0 OFF then SLOW upward. So the rig file names them in an
`AGC\N\Num` / `Name` list (after `Preamps`; `rigCaps.agcModes`, `agcModes`
+ `hasAgc` in rigInfo and in `rig-caps.js`) and its "AGC Status" command
carries the real Min / Max (the commander refuses a value outside them; the
IC-7300 file said 0-2, so SLOW never reached the radio). Values are from the
CI-V references and Kenwood PC command guides; a rig without a verified
source (IC-746, IC-746PRO, IC-706MKIIG, DEFAULT-KENWOOD) has no list and no
tile. OFF, where the rig has it in that command, comes last in the cycle
(the radio puts it behind a long press). The set is read back (in FM the
Icoms keep FAST and NG the set), AGC is read on the 5 s slow tick and after
every mode change (the rig keeps it per mode): `agcFollowMode` sits ahead of
`receiveCache`'s no-clients shortcut because `cacheUpdated` fires only when
a value changes, so a mode change seen with no browser connected is never
reported again. Standalone does the same in `serial-transport.js` (connect,
slow tick, mode reply, `setMode`). rigctld's `AGC` level maps hamlib's
`agc_level_e` (OFF 0, FAST 2, SLOW 3, MEDIUM 5) through the same names. The
server page's `send()` returns `false` when Shared Station refuses a command
locally, so the tile only shows a setting that went out. Tests:
`tests/test_agc.py` (IC-7300 mock, rigctld) and `tests/agc_browser.mjs`
(virtual rig, and the Web Serial transport against a fake IC-7300).

### TUNE tag and the TUNER tile (#156)
The top-bar `#tuneLabel` is both the tuner's indicator and its button. It
shows on every rig with `hasTuner` and is **never hidden by its state**:
grey OFF, red ON (`.active`), blinking while it tunes (`.tuning`). Hiding it
when OFF left nothing to tap. A tap toggles the tuner; a 500 ms hold sends
`setTuner 2` (a tune, from OFF too, like the radio's TUNER key). FUNC >
TUNER behaves the same through `bindTunerPress`, which keeps the pending
hold outside the element because the FUNC grid is rebuilt mid-press.
Identical in both forks. The IC-7300 keeps the tuner ON / OFF per band
(SET > Function > Tuner > [TUNER] Switch = Auto, the default), so the tag
changes with the band. The server reads it on the rig file's periodic poll
(the 5 s slow tick on rigs without one). Standalone reads it every second
while tuning, after a move of more than 1 %, and on the 5 s slow tick; the
virtual rig ends a tune with the tuner ON after 2 s. Tests:
`tests/tuner_browser.mjs` via `tests/test_tuner.py`.

### MODE grid: reverse modes fold into their base button
`renderModeOverlay` (identical in both forks) shows the rig's mode list
minus the `-R` variants whose base is also listed: CW-R and RTTY-R live
behind the CW and RTTY buttons. A press selects the base; a press while
already in that family flips to the other variant (`setMode`). The grid
closes on every press, so the top-bar mode tile is the readout, and the
active button names the variant you are in when the grid is reopened.
The bars follow either variant (the CW decoder and the RTTY bar flip
their dial direction on `-R`).

### Spectrum tags (`#scopeTags`)
The warnings and rig-state readouts over the spectrum (AUDIO OFF, MIC OFF,
P.AMP / ATT, DUP, TONE, RFG, VOL, SQL, COMP) are one flex column in its
top-left corner, identical in both forks. They flow: a hidden tag takes no
room and the stack is capped at the spectrum's height (`--spect-h`, set by
`resizeCanvases`). What does not fit is moved by `layoutScopeTags()` to
`#scopeTagsRight`, flush right in the top-right corner (a further column
grows leftwards); it runs on a resize and when a tag is shown or hidden, and
leaves the overflow as a second column on the left while `#freedvIndicator`
holds that corner. **A new tag goes inside `#scopeTags` with no `top` of its
own**: each used to have a fixed slot down the left edge, and on a phone's
short spectrum (or a laptop's with the CW bar open) TONE, SQL and COMP sat in
the middle of the waterfall (2026-11-15).

### Scope click-to-tune step
A click, tap or drag on the scope lands on `scopeTuneStep()` (identical in
both `index.html` forks, used by `scopeFreqFromClientX`, the drag path and
`scopeFreqFromDragDeltaX`): 1 Hz in CW/CW-R, in RTTY/RTTY-R and while the
RTTY bar is open (AFSK on a sideband), 100 Hz in every other mode. The
backends pass Hz through untouched (CI-V `05` is 1 Hz). The live click path
is the no-drag branch of `scopePointerEnd`; `scopeClick` is not wired. The
scope message carries its edges as float32 MHz, about 1 Hz at 14 MHz but
15 Hz at 144 MHz and 30 Hz at 432 MHz, which bounds a 1 Hz click up there.

### Start screen
One card for both builds, styled in `theme.css` ("START SCREEN":
`#startupOverlay`, `.start-card`, `#startBtn`, `.start-links`, `.start-foot`):
logo and wordmark, the button, the ask ("by K1FM", Star on GitHub, Tell a
friend) and a footer line with the version and the plain links as text. The
two pages differ in what the screen is for.
**Server** (`resources/web/index.html`): a translucent sheet over the live
page, not a splash. The page connects at load and draws underneath, and the
sheet is there for the one user gesture a browser needs before it plays
audio (`dismissStartScreen`: `startAudio()`, or only the AudioContext with
`audioStartPending` while the first status is not in yet). A click anywhere
on it starts (links and `#startShare` excepted), and so does a key: a
capture-phase `keydown` on `document` keeps keys from the page's shortcuts
while it is up, because under the old opaque splash Space keyed the rig and
the arrows tuned (2026-11-15). Escape gets through (the stop key); Tab,
modifiers and function keys do nothing; the handler stands aside while
`#loginOverlay` / `#powerOffOverlay` are visible and for a target in
`#seatPrompt` or a field. Shared Station's login sheet (z 10002), seat
prompt and toast (10003) sit above it (9999). `.gone` fades it out and drops
pointer events at once, `display: none` follows 260 ms later: **ask
`startScreenUp()`, not `style.display`** (`focusCwInput` does). No backdrop
blur (it would re-blur the animating scope every frame on a Pi); the scrim
is a radial gradient, the card is solid. `#startRig` names the station
(`updateStartRig`, from `updateRigTag` and the transport open / close).
**Standalone** (`.opaque`, `.start-card.wide`): the connect page. The Web
Serial picker needs a click, it is the wfweb.k1fm.us landing page and the
unsupported-browser notice, and nothing is live under it before a rig is
connected, so it stays opaque, only the button acts, and it goes with a
plain `display: none`. Its intro (`.splash-hero`, `.splash-feats`,
`.splash-req`, `.splash-unsupported`, `.splash-server-pitch`) is styled in
that page; `initStandaloneSplash()` sets the button's text and shows or
hides the parts by id (the pitch and the ask are hidden on a virtual rig).
A returning user gets the button, not the brochure: with a port already
paired, and after a disconnect (`showStartupSplash`), the card is `.compact`
(no intro, no server pitch, narrower; the ask stays). The card is hidden
until that is known (`.ready`, set when `initStandaloneSplash()` settles),
so the intro does not flash at a returning user. The intro's tiles are one
per mode this build has: add one with a new mode.
In both, "Tell a friend" hands out the project's GitHub address, **never
the station's own URL** (`navigator.share`, else the clipboard, else a
mail); the handler is the same few lines in each page. Every browser test
presses `#startBtn`. Test: `tests/test_start_screen.py`
(`start_screen_browser.mjs`, the server page on the IC-7300 mock).

### Accessible page (`accessible.html`, `accessible.js`)
A second page on the server build for screen reader users (ACCESSIBILITY.md),
served at `/accessible.html` and linked first from the start screen. It uses
the same transport, commands, messages, `rx-jitter.js` and TX audio frames as
index.html, with plain labelled HTML controls and two live regions
(`announce()`). It has no single-key shortcuts: `Alt+Shift` chords only, and
Escape unkeys. index.html is not changed by it.
- **When you add a WebSocket message or command to index.html**, either handle
  it in `accessible.js` too, or run `python3 tests/a11y_parity.py --update` and
  add the feature to "Not on this page yet" in ACCESSIBILITY.md.
  `tests/test_a11y_parity.py` fails on a message or command that is in neither.
- When a message's fields change, change the matching case in `accessible.js`
  (same `case` names as `handleMessage()`).
- Nothing on that page may key the radio but the Transmit button and
  `Alt+Shift+T`.

### Touch operating controls (#144)
Phones and touch tablets only, gated on `(pointer: coarse)` in CSS and
`touchUi` in JS; the desktop keeps five equal soft keys and hold-to-talk.
Identical in both `index.html` forks (Web Serial has no mobile browser, but
Windows touch tablets run Standalone and the phone-layout bench drives the
Standalone virtual rig).
- **Key lock** (`#uiLockBtn`, `body.ui-locked`, `localStorage wfUiLock`): the
  HT-style lock in the scope's bottom-right corner. A tap locks, a ~0.8 s
  hold unlocks (the ring fills). A capture-phase guard on `document` swallows
  every pointer/touch/click/wheel outside `.ptt-btn`, the padlock, the
  AUDIO/MIC overlay (PTT opens it when the mic is off) and the start /
  power-off overlays, and nudges the padlock with a "hold to unlock" pill.
  Locking closes the open panel. `resizeCanvases()` lifts the padlock above
  the CW bar; the FT8/JS8/packet panels hide it while unlocked (`:has()`).
- **PTT row**: in portrait `#bottomBar` wraps, the four soft keys on top and
  PTT full-width underneath, 96 px tall and 16 px off the bottom edge (on
  Android that edge is the navigation gesture and the safe-area inset is 0,
  YO3GWM in #144); in landscape PTT is double width. Only where a
  mic PTT means something (`pttApplicable()`): voice modes with no digital
  panel open. CW keeps a plain KEY soft key; RTTY and the FT8/JS8/packet
  panels get the four soft keys alone (a `MutationObserver` on `#scopeArea`
  re-renders the bar as those panels open and close, and a latched TX is
  released when its key goes away). The desktop keeps PTT in every mode.
  The button carries a `.ptt-hint` sub-label and, latched, a `.ptt-timer`.
- **PTT latch**: hold PTT, slide the finger `PTT_LATCH_SLIDE_PX` up into
  `#pttLockCap` (a child of `#radio`, not of the bar, which
  `renderBottomBar()` rebuilds mid-press) and release there. `pttLatched`
  keeps the rig keyed; the button becomes "TX LOCKED · tap to stop". A tap
  can never latch. Ends on a tap, Escape / space, `visibilitychange` hidden
  or `pagehide` (immediate unkey, no 300 ms drain), the transport closing
  (`dropPttLatch()`), or `PTT_LATCH_MAX_MS` (3 min, `.warn` pulse for the
  last 15 s). Server side, `pttClient` remembers which browser keyed the
  rig and `onWsDisconnected` unkeys it if that client vanishes
  (`tests/test_ptt.py::test_ptt_released_when_keying_client_disconnects`,
  needs the `websockets` pip package).

### Meter faces
The top-bar meter (`#meterCanvas`) has two faces, picked in `drawMeter()`:
- **Bar** — the IC-7300 tile bar, inline in each `index.html` (`drawSMeter` /
  `drawTxMeters`): Po on top, a tap-to-cycle second row (SWR/ALC/COMP/Vd/Id).
- **Needle** — `resources/web-shared/needle-meter.js`, the IC-7610 screen
  meter. One pointer: S on RX, the selected reading on TX, so `po` joins the
  tap cycle there. The face is vector, from geometry measured off the rig's
  screen (scale arcs and needle have *different* centres); each scale is a
  `[reading → needle angle]` table, so the needle points at the printed value
  on any radio. Readings arrive ~5 Hz — the spring-damper in that file is what
  makes the motion continuous; it runs on `requestAnimationFrame` only while
  the needle is moving.

FUNC > METER cycles `AUTO / BAR / NEEDLE` (`localStorage wfMeterStyle`). AUTO
is the needle on the rigs in `NEEDLE_RIGS` (radios that draw this face
themselves), the bar elsewhere. `body.meter-needle` carries the layout: the
meter row of the `#radio` grid grows and the canvas takes the face's aspect.
The backends send the Power calibration table as `poCal` in `rigInfo` /
`rigConnected`; the page derives the rig's rated power from it for the Po %
scale of both faces.

### Standalone runtime — what replaces the C++ server
Without a server, the browser does in JS / WASM what the Server does in Qt:

| Server (C++)                          | Standalone (browser) |
|---------------------------------------|----------------------|
| `cachingQueue` + `rigCommander`       | dedup FIFO + CI-V codec inside `serial-transport.js` and `civ/icom.js` |
| serial port / `icomUdpHandler`        | `transport/serial-transport.js` (Web Serial) |
| Per-rig `.rig` files in `rigs/`       | `civ/rig-caps.js` (generated from `rigs/*.rig` by `tools/extract-rig-caps.py`) |
| `DvModem` (digital voice) / `direwolfProcessor` | `wasm/{rade,vocoder,direwolf}.{mjs,wasm}` — committed in tree; rebuild only when WASM source changes via `tools/build-{rade,vocoder,direwolf}-wasm.sh` (Emscripten). `rade.wasm` (RADE V2) and `vocoder.wasm` (Mondrian, NORA) are the server's own `DvEngine` + codecs, see "Standalone" under Digital voice; the Mondrian / NORA weights are `models/*.bin` |
| `aprsProcessor` / `ax25LinkProcessor` | Browser-side AX.25 stack in `resources/web-shared/packet.js` driving the Direwolf WASM modem |
| _nothing_ (JTTY is browser-side in both) | `wasm/jtty.mjs`, the OpenX6100 modem, behind `resources/web-shared/jtty.mjs` |
| SSTV gallery (`/api/v1/sstv/images`)  | `IdbStore` in `resources/web-shared/sstv-panel.js` (IndexedDB, this browser only); the codec `wasm/sstv.wasm` is browser-side in both builds |
| `tools/virtualrig` (off-air loopback) | `resources/web-shared/airbus.js` + `transport/virtual-transport.js` (same-origin BroadcastChannel between two tabs at `/?virtual=1&id=N`) |
| PSK / FreeDV Reporter                 | _Server-only_ (disabled in Standalone UI) |

`.github/workflows/pages.yml` builds the Standalone bundle on every push and publishes it to wfweb.k1fm.us. `tools/fingerprint-static.py` rewrites every local asset URL with `?v=<sha>` so a redeploy actually busts the Pages cache.

### Audio Binary Protocol
| Direction | MsgType | Format |
|-----------|---------|--------|
| RX (rig->browser) | `0x02` | `[0x02][0x00][seq_u16LE][rateDiv_u16LE][PCM_Int16LE...]` |
| TX (browser->rig) | `0x03` | `[0x03][0x00][seq_u16LE][reserved_u16LE][PCM_Int16LE...]` |

### RX jitter buffer (`rx-jitter.js`)
RX frames go from `handleAudioData` into `WfJitterBuffer`
(`resources/web-shared/rx-jitter.js`), which runs inside the playback
AudioWorklet (its source is shipped there as text by `wfRxWorkletUrl()`, the
`recorder.js` pattern) or on the main thread for the ScriptProcessor fallback.
It sizes itself to the jitter it measures: an underrun fades out, re-buffers
and grows the target from the measured gap; every 2 s the stall budget the
period needed is recorded and the target shrinks back to the largest one seen
in the last `hold` periods (60 s, doubling on repeat underruns up to 10 min).
The depth is steered onto the target by resampling (+2 % / -0.4 %, which also
absorbs rig-vs-sound-card clock drift) and, above 250 ms excess, by a
crossfaded skip at a quiet moment; a backlog that large already present when
playback starts (frames queued before the AudioContext ran) is dropped at
once. It reports every 2 s (`onAudioJbEvent`): underruns and skips go to the
console as `[Audio] ...`, the AUDIO / TX overlay (FUNC > AUDIO, or the AUDIO
OFF warning) has a BUFFER tile (AUTO, or pinned to 50/100/200/400 ms,
`wfAudioBufLock`), and the learned size persists in `wfAudioBufMs`. `tests/rx_jitter_sim.mjs`
(via `tests/test_rx_jitter.py`) drives it under node through jitter, stalls,
drift and TX gaps — run it after any change to the class.

### Port Conventions
- 8080: HTTPS/web browser (with audio/mic support)
- 8081: HTTP REST API (scripts/microcontrollers)
- 50001-50003: UDP rig server mode

---

## Critical API Patterns (cachingQueue)

These patterns have caused bugs before. Follow them exactly:

```cpp
// ALWAYS use addUnique() for set commands (not add())
// add() creates duplicates; addUnique() deduplicates by command type
queue->addUnique(queuePriority::priorityImmediate, funcType, payload);

// Gain values MUST be QVariant::fromValue<ushort>(), NOT <uchar>()
queue->addUnique(pri, funcSetAfGain, QVariant::fromValue<ushort>(level));

// modeInfo.data MUST be explicitly set to 0 (no data mode)
// The default 0xff is INVALID and causes mode selection failures
modeInfo.data = 0;

// modeInfo.filter should default to 1 (FIL1)
modeInfo.filter = 1;

// A read never replaces a pending item of the same command: add() drops the
// new read and the pending set or read keeps its place. queueItem equality
// ignores the value, so addUnique(read) used to delete a queued set — the
// 5 Hz status read of the PTT state ate keys (#147) — and moved a pending
// read to the back of the line, so a value getCache() re-asked faster than
// the backlog drained was never read (COMP on the macOS CI runner).

// A read nobody answers is backed off like one the rig refuses: run() counts
// a read sent again with neither a value nor an NG since its last ask as a
// NAK (countUnanswered), three in a row and getCache() stops re-asking it for
// CACHE_NAK_RETRY_SECS (+ a per-command spread, so the retries do not all
// land on one status build). The test mocks ACK reads they do not implement — an
// FB to a read is no answer — and without this the ~30 of them stayed queued
// at immediate priority for the life of the server, putting every set 2 s
// behind (6 s+ on the macOS runner). Not FA in the mock: five FAs in a row
// read as "radio powered off" (consecutiveFAErrors) and polling stops.

// Among immediate items, one that carries a value (a set, or a read addressed
// by channel / register) goes out before the plain reads queued ahead of it;
// sets keep their order among themselves. The status re-asks stale values at
// immediate priority, one per tick, and a set used to wait behind them (a
// second or more on the macOS runner, test_set_is_not_held_up_by_refresh_reads).
// So never rely on a plain read queued before a set going out first: a read
// that must see the old value has to be answered before the set is queued.
// Bare actions (VFO mode select, VFO A/B/Main/Sub select, swap, equalize,
// memory to VFO) carry no value but are ordered like sets (isBareAction() in
// cachingqueue.cpp): the IC-9700 memory recall queues VFO mode before the
// freq / channel / memory-mode sets, and sent last it left the rig on VFO.

// EXCEPTION: funcMemoryContents is addressed by channel, so two of them are
// never duplicates. Use add() — addUnique() compares command+receiver only
// and would evict a queued read/write for a *different* channel (#108).
queue->add(priorityImmediate, queueItem(funcMemoryContents, QVariant::fromValue<memoryType>(mem), false, 0));
```

---

## Key Files

| File | Purpose |
|------|---------|
| `wfweb.pro` | Qt project file |
| `src/main.cpp` | Process entry / CLI parser |
| `include/wfweb_version.h` | The release number (`WFWEB_VERSION`), single source of truth |
| `tools/build-id.sh` / `buildid.pri` / `src/buildinfo.cpp` | Build id: `wfwebVersion()` = the release number, plus `+dev.<commit>` when the build is not the tagged release (see "Release Process") |
| `src/servermain.cpp` | Main app, web server + rigctld init |
| `include/servermain.h` | Main app header (contains `preferences` struct) |
| `src/webserver.cpp` | Web server backend |
| `include/webserver.h` | Web server header |
| `src/access.cpp` / `include/access.h` | Shared Station accounts, sessions, API tokens, setup code, lockout, audit log (Qt5Core + QtNetwork only; `tests/access_test.cpp`) |
| `SHARED_STATION.md` | Shared Station: setup, files, deployment behind a proxy / VPN, REST, what the hardening changed |
| `src/rigctld.cpp` | Hamlib rigctld TCP emulation (server build) |
| `include/rigctld.h` | rigctld header (signals: `pttRequested`) |
| `src/consolestatus.cpp` | Terminal status page: ANSI rendering, raw-mode keys, log ring buffer |
| `resources/web/index.html` | Server-build SPA (WebSocket transport only) |
| `resources/web-standalone/index.html` | Standalone-build SPA (Web Serial only) |
| `resources/web-standalone/civ/icom.js` | In-browser Icom CI-V codec (Standalone) |
| `resources/web-standalone/civ/rig-caps.js` | Generated per-rig caps for Standalone |
| `resources/web-standalone/transport/serial-transport.js` | Web Serial transport + dedup FIFO (Standalone) |
| `resources/web-standalone/transport/virtual-transport.js` | Browser virtual-rig transport (Standalone) |
| `resources/web-standalone/wasm/` | Committed RADE V2 + Mondrian / NORA (`vocoder`) + Direwolf + JS8 + JTTY WASM modems (used by both builds; standalone owns the dir, server aliases `wasm/js8.*` and `wasm/jtty.mjs` via web.qrc); `dv-modem.js` / `dv-modem-worker.js` host the digital voice module |
| `resources/web-standalone/transport/dv-session.js` | Digital voice for both browser transports: the page's `setFreeDV` protocol around the WASM modem |
| `include/dvengine.h` / `src/dvengine.cpp` | `DvEngine`: codec + resampling + station ID + the over, standard C++ only; the server's `DvModem` wraps it and `resources/dv-shim/` exports it to WebAssembly |
| `resources/web-shared/transport/rig-transport.js` | Transport base class (both builds) |
| `resources/web-shared/airbus.js` | Browser-side BroadcastChannel "air" for Standalone virtual rigs |
| `resources/web-shared/packet.js` | Browser-side AX.25 / APRS / YAPP stack (both builds) |
| `resources/web-shared/recorder.js` | Audio (MP3) / video recorder behind the top-bar REC button (both builds) |
| `resources/web-shared/needle-meter.js` | IC-7610-style needle meter face + needle ballistics; alternative to the tile-bar meter in `index.html` (both builds) |
| `resources/web-shared/rx-jitter.js` | Adaptive RX jitter buffer (worklet + ScriptProcessor fallback, both builds); simulated by `tests/rx_jitter_sim.mjs` |
| `resources/web-shared/digi-msg.js` | FT8/FT4 message forms: standard vs hashed calls, reading decodes (both builds); `tests/ft8_msg_sim.mjs` |
| `resources/web-shared/rtty.js` | ITA2 tables, AFSK synthesizer, RX frequency translator for the RTTY decoder (both builds) |
| `resources/web-shared/rtty-panel.js` | RTTY bar: DeepRTTY decoder control, tuning strip, text, log, AFSK macros (both builds) |
| `resources/web-shared/rtty-decoder-worker.js` | DeepRTTY on ONNX Runtime Web + classic FSK fallback (module worker, both builds); `tests/rtty_decoder_sim.mjs` |
| `resources/web-shared/jtty.mjs` | JTTY bridge over `wasm/jtty.mjs`: codec, streaming 4-GFSK synthesizer, the over model (`JttyOver`), filler rule, band list (both builds) |
| `resources/web-shared/jtty-worker.js` | JTTY decoder worker: resampler to 12 kHz + the modem's streaming receiver (module worker, both builds); `tests/jtty_codec_sim.mjs` |
| `resources/web-shared/jtty-panel.mjs` | JTTY bar: decode rows, passband strip with RX / TX markers, open TX channel, macros, log (both builds), with `jtty-panel.css`; `tests/jtty_browser.mjs` |
| `resources/jtty-src/` | Vendored OpenX6100 JTTY modem (`src/`, one patch) + our C API `wfweb_jtty_wasm.c` (`README-vendoring.md`); `tools/build-jtty-wasm.sh` builds it |
| `resources/web-shared/sstv-panel.js` | SSTV panel: RX picture, TX picture (file / camera, FIT / FILL, overlay), tuning strip, gallery with its server / IndexedDB stores (both builds) |
| `resources/web-shared/sstv-worker.js` | SSTV codec worker: quadrature front end, the Asyncified `sstv` crate wasm, spectrum for the strip (module worker, both builds); `tests/sstv_codec_sim.mjs` |
| `resources/web-standalone/wasm/sstv-codec.mjs` / `asyncify.mjs` / `sstv.wasm` | Loader, Asyncify runtime glue and the committed codec module (both builds; server aliases them via web.qrc) |
| `resources/sstv-shim/` | Rust cdylib around the `sstv` crate, vendored under `vendor/sstv/` with `sstv-relock.patch` (`README-vendoring.md`); `tools/build-sstv-wasm.sh` builds it |
| `resources/web-shared/cw-keyer.js` | CW keyer model: timing, pacing of the text to the rig's keyer, browser sidetone (both builds); `tests/cw_keyer_sim.mjs` under node, `tests/cw_bench.mjs` on the two-rig bench, both via `tests/test_cw_keyer.py` |
| `resources/web-shared/cw-paddle.js` | Paddle / straight key as CW text entry: iambic A/B keyer, element decoder, adaptive straight-key decoder (both builds); `tests/cw_paddle_sim.mjs` |
| `resources/web-shared/paddle-panel.js` | Paddle settings (keyer A/B, swap, `wfPaddleOpts`), USB keyboard paddle adapter (VBand: left / right Ctrl), the PADDLE window of the CW bar (both builds); `tests/paddle_input_sim.mjs` |
| `resources/web-shared/midi.js` | Web MIDI controller: CTR2-MIDI presets, MIDI learn, knob-tick tuner, MIDI window body (both builds); `tests/midi_sim.mjs`, `tests/midi_browser.mjs` via `tests/test_midi.py` |
| `resources/web-shared/contest-keyer.mjs` | Contest keyer core — N1MM `.mc` message sets (CW + voice), macros in CW and voice form, ESM, stacking, repeat CQ, the session being worked (both builds); `tests/contest_keyer_sim.mjs` under node via `tests/test_contest_keyer.py` |
| `resources/web-shared/contest-catalog.mjs` / `contest-export.mjs` | The contests as data (exchange fields, two-sided exchanges, dupe rules) and the Cabrillo / ADIF writers (both builds); `tests/contest_catalog_sim.mjs` |
| `resources/web-shared/contest-store.mjs` / `contest-log.mjs` | Contest sessions and their own logs: the server / IndexedDB stores, and the LOG window's selector, contest log view, session form, CONTEST tag and CW bar button (both builds); `tests/contest_store_sim.mjs`, `tests/contest_browser.mjs` |
| `resources/web-shared/contest-panel.mjs` | Contest keyer Entry window, CW sender over `cwKeyer`, RTTY sender over `RttyPanel.contest`, voice TX streamer (both builds), with `contest-panel.css` |
| `resources/web-shared/voice-tts.mjs` | Piper TTS bridge (Worker, onnxruntime-web, voice download + cache); runtime vendored in `resources/web-shared/piper/` |
| `resources/web-shared/js8-panel.mjs` | JS8 messenger panel — markup + state machine, QSO tabs, RX/TX, CMD palette (both builds) |
| `resources/web-shared/js8.mjs` | JS8 WASM codec bridge — 8-FSK synth + encode/decode wrapper (both builds) |
| `resources/web-shared/` | Files shared by both builds (CW + RTTY decoders, DeepCW / DeepRTTY models + ORT, sprites) |
| `resources/web.qrc` | Qt resource file for the server build |
| `tools/build-static.sh` | Builds the Standalone static bundle into `dist/` |
| `tools/serve-static.py` | Local HTTP server for `dist/` with `Cache-Control: no-store` |
| `tools/fingerprint-static.py` | Cache-busts local asset URLs with `?v=<sha>` |
| `tools/extract-rig-caps.py` | Generates `civ/rig-caps.js` from `rigs/*.rig` |
| `launcher/launcher.pro` | Windows GUI launcher (Qt Widgets), separate exe next to `wfweb.exe`; see "Windows launcher" below |
| `launcher/src/launchconfig.cpp` | Form fields → wfweb command line (pure Qt5Core, unit-tested) |
| `launcher/src/logparser.cpp` | Parses the server's `-l` log lines and classifies the ones the launcher reacts to (pure Qt5Core, unit-tested) |
| `launcher/src/serverprocess.cpp` | QProcess wrapper: `q` on stdin to stop, Windows Job Object, no console window |
| `tests/launcher_test.cpp` | Unit test for the two pure launcher helpers (`tests/test_cpp_units.py`, Linux CI) |
| `tools/make-launcher-icon.py` | Regenerates `launcher/res/wfweb.{png,ico}` from `resources/web-shared/favicon.svg` (resvg-py + Pillow; outputs are committed) |
| `tools/build-rade-wasm.sh` / `tools/build-direwolf-wasm.sh` / `tools/build-js8-wasm.sh` / `tools/build-jtty-wasm.sh` | Emscripten rebuilds of the browser modems (only when their C/C++ source changes) |
| `tools/build-sstv-wasm.sh` | cargo + wasm-opt (Asyncify) rebuild of the SSTV codec (only when `resources/sstv-shim/` or its vendored crate changes) |
| `.github/workflows/pages.yml` | Publishes Standalone to wfweb.k1fm.us |
| `resources/ft8ts/dist/ft8ts.mjs` | FT8/FT4 decoder module |
| `resources/js8-src/` | Vendored JS8Call-improved subset — JS8 mode codec only, compiled to WASM (see `README-vendoring.md`) |
| `include/dvmodes.h` / `src/dvmodes.cpp` | The digital voice mode table (server); `resources/web-shared/dv-modes.js` is the pages' copy |
| `include/dvcodec.h` / `src/radev2codec.cpp` | One mode's codec behind a plain C++ interface; RADE V2 on `rade_c` |
| `src/dvcodecs.cpp` / `src/mondriancodec.cpp` | `Dv::createCodec` (which codec for a mode id); Mondrian, Mondrian Lite, NORA V1 and NORA V2 on N4IP's C libraries (`VocoderCodec<Api>`) |
| `src/dvweights.cpp` / `resources/dv-weights.qrc` | Server: the vocoder weights files, embedded as Qt resources, written to the cache directory and checked by SHA-256 |
| `resources/mondrian-vocoder/`, `resources/nora-vocoder/` | Submodules `ibelinp/mondrian-vocoder` and `ibelinp/nora-vocoder` (MIT): the C libraries, their weights and their reference programs |
| `resources/rade2-rx/`, `resources/rade2-rx-shim/` | Submodule `ibelinp/RADE2-RX` (BSD-2-Clause, unmodified): RADE V2's second receiver, code and weights; the shim is our `rename.h` (its functions get an `r2x_` prefix) and the header the codec includes |
| `resources/pace-vocoder/` | Submodule `ibelinp/pace-vocoder` (MIT): PACE V1, code and weights |
| `tools/build-vocoder-wasm.sh` | Emscripten build of `wasm/vocoder.{mjs,wasm}` (Mondrian and NORA for Standalone) |
| `include/dvmodem.h` / `src/dvmodem.cpp` | `DvModem`: hosts a codec, resamples, runs in its own thread |
| `include/modemtxpacer.h` / `src/modemtxpacer.cpp` | `ModemTxPacer`: the voice modems' audio to the rig by the wall clock, a cushion behind the encoder, for a LAN rig and for the sound device (QtCore only; `tests/modemtxpacer_test.cpp`) |
| `src/dvfile.cpp` | `wfweb --dv-file`: the modem on WAV files, for `tests/test_dv_interop.py` |
| `resources/rade_c/` | Submodule `freedv/rade_c` (RADE V1 + V2 C library, builds its own Opus) |
| `resources/rade-text/` | Vendored `rade_text` from `freedv/freedv-backend` (`README-vendoring.md`) |
| `src/freedvreporter.cpp` | FreeDV Reporter Socket.IO client |
| `include/spotreporter.h` | Base class for reporter services |
| `src/direwolfprocessor.cpp` | DireWolf modem wrapper (TX/RX audio plumbing, self-test) |
| `src/ax25linkprocessor.cpp` | AX.25 connected-mode state machine wrapper |
| `src/aprsprocessor.cpp` | APRS parser, station db, beacon scheduler |
| `resources/direwolf/` | Vendored Direwolf subset (modem + AX.25 only — see `README-vendoring.md`) |
| `tests/test_packet.py` | End-to-end packet self-test (wraps `--packet-self-test`) |
| `CHANGELOG` | Release changelog |

---

## Terminal Status Page

- `ConsoleStatus` (`src/consolestatus.cpp`) replaces the scrolling log with a
  status page **only when stdin and stdout are a TTY**. Pipes, systemd, `-b`,
  `TERM=dumb`, `--no-tui` and `WFWEB_NO_TUI=1` (set in the Docker image) keep
  the plain log, byte for byte. `l` toggles page / live log, `q` quits.
- Plain ANSI escapes, no curses — it has to build on MSVC. The Windows console
  branch (`SetConsoleMode`) is compiled only by CI.
- **Never write to stdout directly** (`std::cout`, `printf`) from server code:
  it lands on top of the page. Use `qInfo`/`qWarning`; `messageHandler` in
  `main.cpp` routes the line to the log file and to `ConsoleStatus::logLine`.
- The class has **no `Q_OBJECT`** on purpose: `tests/consolestatus_test.cpp`
  links it against Qt5Core alone. `render()` is pure — layout changes are
  tested there; `tests/test_console.py` drives the real binary on a pty.
- `servermain::consoleSnapshot()` runs on the main thread. It reads the cache
  map directly, **not** `getCache()`, which re-requests stale values from the
  rig — the page must not generate rig traffic. Web-server state crosses from
  the web thread through `std::atomic` members of `webServer`.
- `ConsoleStatus::restoreTerminal()` must stay async-signal-safe (`write` +
  `tcsetattr` only): it runs from the signal handlers and `atexit`.
- The POSIX SIGINT/SIGTERM handler in `main.cpp` only restores the terminal and
  writes a byte to a pipe; a `QSocketNotifier` does the real shutdown in the
  event loop. Do not log or call Qt from the handler — it deadlocked when the
  signal landed while the main thread was inside `malloc`.

---

## systemd units and sharing the rig's audio

- Two units in `systemd/`, one to enable. `wfweb.service` is a **user** unit
  (`systemctl --user`, `lib/systemd/user`, starts at login): wfweb runs in the
  session, picks the CODEC's PipeWire entry and other programs can use the
  rig's audio at the same time. `wfweb@.service` is the system unit (boot,
  `User=%i`): no `XDG_RUNTIME_DIR`, so Qt lists no PipeWire devices, wfweb
  opens `hw:CARD=CODEC` and that device has one owner — PipeWire's CODEC
  source then fails for everyone else ("capture open failed: Device or
  resource busy", xara-monitor "no audio", 2026-11-06).
- `waitForServerCodec()` in `audiodevices.cpp` is what makes the user unit
  safe at boot. PipeWire's probe of the CODEC waits when the capture PCM is
  busy and lists the source within a second of it coming free (measured with
  `arecord` holding it 3 / 6 / 9 s while WirePlumber starts); the input is
  lost for good only when somebody keeps the raw device. That somebody was
  wfweb: started with the session, it enumerated ~100 ms after WirePlumber,
  found the CODEC's sink but not yet its source, fell back to `hw:` and held
  it (first boot with linger, 2026-11-06). Now, when a sound server socket
  exists and the CODEC is in the ALSA list, the enumeration waits up to 10 s
  for the server's entry. **Do not blame the login screen's PipeWire**
  (`gdm-greeter` runs its own WirePlumber with an ACL on `/dev/snd/*`): a
  second prober only delays the listing. Bench recipe, no reboot needed: stop
  `wireplumber`, hold the capture with `arecord -D hw:CARD=CODEC,DEV=0` for a
  few seconds, start `wireplumber` and wfweb together; the log must say
  "listed by the sound server after ... ms" and `fuser /dev/snd/pcmC1D0c`
  must name pipewire, not wfweb.
- **Lifetime.** A user unit lives with the user manager: without
  `loginctl enable-linger` it stops when the last session (desktop or SSH)
  closes, so a machine driven over SSH needs linger. Check
  `loginctl list-sessions` before assuming a desktop login.

---

## Digital voice Architecture (RADE V2, Mondrian, NORA)

RADE V1 and the classic codec2 modes (700D / 700E / 1600) are gone, as in
FreeDV 3.0; codec2 is no longer a dependency (#180, 2026-12-25). The
WebSocket names kept their `freedv` / `rade` spelling (`setFreeDV {enabled,
mode}`, `freedvStatus`, `freedvModes`, `radeCallsign`): only the mode ids
changed.

### One mode table
- `Dv::find(id)` / `Dv::ids()` (`dvmodes.h`) on the server,
  `WfDvModes` (`dv-modes.js`, loaded ahead of `urltune.js`) in the pages,
  the recorder and urltune: id, label, a `short` name of at most four
  characters for the phone's mode tile, the spotting service (`reporter`:
  `freedv`, or `hamdv`, each with its own switch) and the mode's name there,
  the fixed TX gain, whether the receiver reports an offset / a tuning hint, whether the
  ID carries a grid, the ADIF `logMode`. **Keep the two copies in step, and
  never test for a mode by name** (`== "RADE"`): ask the table. `RADE` is an
  alias of `RADEV2` for old links and settings.
- The MODE grid's button reads **DIGI VOICE**, not DV: `DV` is the D-STAR
  rig mode on the IC-705 / 9700 / 905. With one mode it toggles; with
  several it opens a picker (`renderDvPicker`, `localStorage wfDvMode`): RADE V2 and
  one button for Mondrian / NORA, which opens its four variants (`group` in
  `dv-modes.js`, `WfDvModes.groups`, `dvPickerGroup`). The mode's name in
  the indicator opens the list that mode is in.

### Server
- `DvCodec` (`dvcodec.h`) is one mode at its own rates, no Qt threads:
  `RadeV2Codec` (`radev2codec.cpp`) is `rade_open(.., RADE_MODE_V2 | C
  encoder | C decoder)`, 8 kHz modem / 16 kHz speech, 40 ms frames, the
  receiver fed `{real, 0}` (no Hilbert transform), `rade_mistune()` as the
  tuning hint. `rade_api.c` serves V1 and V2, so the V1 sources are compiled
  too where RADE is linked statically (macOS, Windows); Linux links
  `librade.so`.
- `DvEngine` (`dvengine.h`) is the modem at the rig's audio rate: one
  codec, the resampling to and from its two rates, the station ID, the
  over's begin and end. **Standard C++ only, like `DvCodec`: no Qt in
  `dvcodec.h`, `dvengine.*` or a codec's source**, because the Standalone
  build compiles the same files to WebAssembly.
- `DvModem` is the engine's place in the server, in its own QThread:
  packets in and out, the log, `rxReady` / `txReady` / `statsUpdate(snr,
  sync, offset, mistune)` / `rxCallsign(call, grid)` / `txIdStatus(sent)`.
  `webServer` keeps one (`dvModem`, `dvThread`).
- **The modem encodes the mic only between `beginOver()` and `endOver()`**,
  which `setPTT` calls (the page, REST in open mode, rigctld). A key from
  the rig's own PTT sends no modem signal. `endOver()` is invoked with
  `BlockingQueuedConnection` (do NOT use `Q_RETURN_ARG`): it emits the
  end-of-over frame through `txReady` and `tailMs()` then says how long it
  was (RADE V2: 130 = the 120 ms frame + 10 ms that flush the resampler).
  The unkey waits for it (`modemTxUnkeyMs`): what the pacer still holds +
  the tail, then what the sound device holds + 110 ms (USB) or 210 ms for
  the rig's buffer (LAN), 300 ms at least. It used to be `max(300, tail +
  160)` on USB whatever was still queued, which cut the end-of-over signal
  off (#187).
  `abortOver()` (TX inhibit, a vanished client) drops the over without it.
- **Station ID**: FreeDV's `rade_text`, one symbol per modem frame all over
  long (`rade_tx_set_data_symbol` / `rade_rx_get_data_symbol`), LDPC, a block
  about every 4.5 s; the stream restarts at each over. Alphabet 0-9, A-Z and
  `/`, up to 32 characters. A callsign outside it (`K1FM-7`) is **not sent
  cut short**: an empty text goes out, `txIdStatus(false)` reaches the pages
  as `freedvIdSent: false` and the indicator says `ID NOT SENT`. RADE V2
  carries no grid. `applyOnAirCall` -> `setTxId`.
- **RX**: the ID arrives during the over. `setDvRxStation` sends
  `radeCallsign {callsign, grid}`; it is cleared when a new signal locks and
  10 s after sync is lost. The EOO frame carries nothing in V2.
- Kept from before: untagged 0x03 frames are the mic, the compressor / TBW
  hold, the mod-level hold, the exclusion with packet. The modem's audio
  goes to the rig through one pacer for both sinks (`ModemTxPacer`, see
  "Modem audio is paced" below).
- **Microphone levelling** (`MicLevel`, `include/miclevel.h`, in
  `DvEngine::tx` at the speech rate): these modes send the loudness as data,
  so a MacBook's raw microphone peaking at -36 dBFS came out of the other
  receiver at -36 while the modem signal was at full level (IC-7300 / IC-705,
  mics swapped to prove it, 2026-12-28). Loud speech is brought to -22 dBFS
  rms (-12 to +40 dB), held through pauses and from over to over, forgotten
  at mic off. Off in the engine unless `setMicLevelling(true)`: the server's
  modem has it on, `--dv-file` only with `--level on` (the interop tests
  compare levels). Standalone's session asks for it
  (`DvModem.create(.., {levelling: true})`); without that option the module
  is flat, for the same reason. `tests/miclevel_test.cpp`; `dv_browser.mjs`
  runs with its microphone 30 dB down.
- **Rig audio below 16 kHz** gives the encoder speech limited to less than
  it was trained on; at 8 kHz receivers report ends of over that are not
  there, with the reference transmitter as much as with ours (2026-12-25).
  `DvModem::init` logs a warning.

### Standalone
- The same engine as WebAssembly: `tools/build-rade-wasm.sh` compiles
  `src/dvengine.cpp`, `src/radev2codec.cpp`, rade_c, `rade_text`, the speex
  resampler and RADE's patched Opus with the C exports of
  `resources/dv-shim/wfweb_dv_wasm.cpp` into `wasm/rade.{mjs,wasm}`
  (committed; needs Emscripten and the submodule's native build, which
  fetches and patches Opus). The signal path has no JavaScript of its own.
- `wasm/dv-modem-worker.js` (module worker) owns the module, so a decoder
  frame never stalls the page; `wasm/dv-modem.js` is its main-thread face
  with `DvModem`'s surface (`processRx`, `beginOver`, `processTx`,
  `endOver()` -> tail ms, `setTxId`; events `rxSpeech`, `txReady`,
  `statsUpdate`, `rxCallsign`, `txIdStatus`). A call's audio that does not
  fit the transfer buffer is collected in parts (`wfweb_dv_out_needed`).
- `transport/dv-session.js` (`WfDvSession`) is what `webserver.cpp` does
  around its modem, once for both transports: the page's protocol
  (`setFreeDV {enabled, mode}`, `setDvId {call, grid}`, `setFreeDVMonitor`
  in; `freedvStatus`, `dvStats`, `radeCallsign` out), the mode's `txGain`
  (from `dv-modes.js`), MON, the station held until a new signal locks or
  10 s after the signal went, the unkey delay `max(300, tail + pipeline)`.
  The transports only hand it received audio, mic frames and the key
  (`feedRx`, `feedMic`, `keyDown`, `keyUp`). **Do not put digital voice
  logic back into `serial-transport.js` / `virtual-transport.js`**: the V1
  code lived there twice and had drifted (no MON, no TX gain).
- **The modem signal is played to the rig 200 ms behind the modem**
  (`DV_TX_RESERVE_MS` in `serial-transport.js`: `_dvSendTx` posts
  `{reserve}` and the `TxPlayback` worklet holds a chunk that finds its
  ring empty that long; the unkey waits as much longer). The signal comes
  a codec frame at a time through the worker and the main thread, 30 to
  125 ms a chunk and never evenly; played from an empty ring every late
  chunk was a hole. NORA V2 from the IC-7300 had 8 holes (118 ms) in an
  11 s over, the IC-705 read 4.3 dB SNR instead of 18.3 and the voice was
  unintelligible; the other modes had 1-5 holes of 2-10 ms an over (on the
  air, 2026-12-26). With the reserve: no hole in eight overs, NORA V2 at
  18.3 dB.
- `tests/dv_modem_sim.mjs` (via `tests/test_dv_modem_sim.py`): the worker,
  the host and the session under node around a stand-in codec
  (`tests/dv_fake_module.mjs`), and with `--real` the real module back to
  back with `wfweb --dv-file` and the reference programs.
  `test_committed_module_is_the_rade_v2_build` fails while `rade.wasm` is
  not the engine's build.
- The module (22 MB, 20 MB gzipped: the weights) is built with `-msse4.1`
  next to `-msimd128`: Opus's neural code then takes its SSE path, which
  Emscripten maps onto WebAssembly SIMD; scalar it cost 3.5 times as much
  (receive 0.045 against 0.15 CPU-s per second of audio, transmit 0.018,
  under node on an i5-10310U, 2026-12-25). It is linked at `-O2`: from
  `-O3` the link renames the wasm's exports to `a`, `b`, ... and the test
  looks for `wfweb_dv_open` in `rade.wasm` itself.
- `tests/dv_browser.mjs` (via `test_dv_modem_sim.py`): the page on two
  Standalone virtual rigs, Chromium's fake microphone playing
  `rade_c/wav/peter.wav`: an over each way with the callsign shown, the key
  held for the end of over, MON giving the page the air untouched, ID NOT
  SENT, off when the rig goes to CW. The page's callsign field keeps only
  A-Z 0-9 `/` (`App.callsign.normalize`), so in Standalone only a callsign
  past 32 characters is one the ID cannot carry; the test sends `K1FM-7`
  by `setDvId`.

### `--dv-file` and the interop tests
- `wfweb --dv-file <mode> tx|rx <in.wav> <out.wav> [--call C] [--grid G]
  [--rate R] [--overs N]` runs the real `DvModem` (resamplers included, 20 ms
  chunks) on files and prints one JSON line (events `lock` / `lost` / `id`
  with times, level, `tailMs`, `idSent`, offset, SNR). TX output is at the
  modem rate and without the mode's `txGain`, so it compares with the
  reference transmitter.
- `tests/test_dv_interop.py` puts it back to back with `rade_tx_wav --v2` /
  `rade_rx_wav --v2` from the submodule's own build
  (`resources/rade_c/build/src`): both directions, level within 1 dB, the
  tail, two overs, the ID with `/`, an ID that cannot be carried. **What is
  tested is our plumbing on clean files**, not how the mode copies on a poor
  channel (the owner's decision). Run it after any change to `dvmodem.*`,
  `radev2codec.cpp` or the submodule pin.
- Windows is compile-checked by CI only: `build.bat` / the CI job fetch and
  patch Opus under MSYS2 (`make build_opus`), patch `rade_api.h` and `rade_speech.h` so
  `RADE_STATIC` empties `RADE_EXPORT`, build Opus with MSVC, and
  `wfweb.pro` compiles the RADE sources. Opus's include dirs must come
  ahead of `rade_c/src` (both have a `kiss_fft.h`).

### Mondrian, Mondrian Lite, NORA V1, NORA V2 (#180 phase 2, 2026-12-25)
Neural voice modes by Pieter Ibelings (N4IP), next to RADE V2 in both
builds. Escher, his third family, is left out (the owner's decision).
- **Libraries**: submodules `resources/mondrian-vocoder` (pin `b1d1fa26`)
  and `resources/nora-vocoder` (pin `8a752893`), MIT, code and weights.
  Three single-file C99 libraries with no dependency but libm: `c/mondrian.c`
  (`mondrian_*`; Mondrian and Mondrian Lite are one library with two weights
  files and **one signal on the air**: they work each other), `c/nora.c`
  (`nora_*`), `v2/c/nora2.c` (`nora2_*`). 16 kHz speech and 8 kHz modem,
  float. Used unmodified. NORA V1 and V2 are different signals; no mode
  hears another. Upstream nora-vocoder was seven commits past the pin on
  2026-12-28 (`7b4b3d1`: fewer false locks, narrow filters, weak and fading
  signals; signal and weights unchanged). Its NORA V2 receiver measured the
  same as the pin on a cut end of over and on slipped audio, and better on
  false locks (reference programs, 3-4 minutes of noise each: noise with two
  carriers 8 locks / 25 s in sync at the pin, 1 / 5 s upstream; noise with
  silent gaps 6 locks against 0; level steps and bursts 17-18 locks against
  4-13; plain noise none in either). Not adopted: built into the server it
  passes 73 of 74 interop and guard tests, the one failure being
  `test_end_of_over_and_a_second_over[NORAV2]` (it locks later: 1.12 s
  into the first over), and `vocoder.wasm` needs a rebuild with it.
- **Codec**: `src/mondriancodec.cpp`, one `VocoderCodec<Api>` template over
  three small traits structs. `Dv::createCodec` lives in `src/dvcodecs.cpp`
  and asks `createRadeV2Codec()` or `createVocoderCodec(id)`;
  `WFWEB_DV_WITHOUT_RADE` / `WFWEB_DV_WITHOUT_VOCODERS` leave a family out,
  which is how the two WebAssembly modules are split. Table ids `MONDRIAN`,
  `MONDRIANLITE`, `NORAV1`, `NORAV2`; `reporter` `hamdv` with the names
  `MONDRIAN1`, `NORAV1`, `NORAV2` (see "The hamdv.rfcake.com reporter"
  below; `dvOnFreedvReporter()` keeps the FreeDV Reporter disconnected
  while one of these is on). `logMode` `DIGITALVOICE`.
- **Tail** (what the unkey waits for): 91 ms for Mondrian / Lite / NORA V1,
  503 ms for NORA V2 (its end-of-over frame). The server's log line
  "end-of-over queued ( 211 ms )" can be one voice frame (120 ms) longer:
  the last, partly filled frame is flushed with it.
- **Station ID**: callsign and grid. The callsign is packed like FT8's
  28-bit field, so only a standard one fits: `F/K1FM`, `K1FM/P`, `K1ABCD`
  and `K1FM-7` make `*_tx_set_id` return -1, `setTxId` says false and the
  page shows `ID NOT SENT`; nothing cut short is sent. The grid goes as its
  first four characters; a malformed one is left out and the call still
  goes. Mondrian and NORA V1 send the ID every 4.8 s (first by about 5 s).
  **NORA V2 sends it in the pauses of the voice and as the over ends**, so
  it usually arrives with the signal already lost: `onDvRxCallsign` (server)
  and the session's `rxCallsign` handler then start the 10 s keep
  themselves (`dvKeepStationAWhile` / `_keepStationAWhile`).
- **The codec reports a station when the library's station changes.**
  Mondrian's and NORA V1's receivers keep the last station until
  `*_rx_reset()`, so a second over from the same station is locked and
  decoded but its callsign is not shown again (the display was cleared at
  the new lock). **Not settled**: clearing the library's ID state between
  overs is the owner's open decision (2026-12-25); the interop test asserts
  the second-over ID only for NORA V2. `nora2_rx_reset()` leaves the
  station in the status: `VocoderCodec::rxReset` takes it as already heard,
  else the next signal was given the previous station's callsign.
- **Loss of lock needs audio**: these receivers notice a signal gone by
  what follows it (RADE V2 is told by its end-of-over frame). A rig always
  delivers noise; the Standalone virtual rig sends nothing on a quiet air,
  so `dv_browser.mjs` feeds the listener quiet noise after the unkey.
- **From one mode straight to another** (new with several modes): the
  station the old mode heard is taken from the pages first (`setFreeDV` on
  the server: `setDvRxStation("")`; the session's `enable()`; `dvStart` in
  the pages drops SYNC and the station it shows). Before that the new
  mode's indicator kept the old callsign and SYNC.
- **Level**: `txGain` 0.165 for all four, computed from the reference
  transmitters' file peaks against RADE V2's so that the rig is fed the
  same peak. **Not measured on a rig.**
- **Weights** (name, bytes, SHA-256 in `src/dvweights.cpp` and in the
  worker's `WEIGHTS` table; `test_weights_hashes_in_the_source_are_the_submodules`
  holds both to the submodule files): `mondrian.bin` 15.5 MB,
  `mondrian_lite.bin` 3.2 MB, `nora.bin` 3.1 MB, `nora2.bin` 6.9 MB. The
  libraries open a file by path. **Server**: `resources/dv-weights.qrc`
  embeds the four (the binary grew by about 29 MB); `Dv::weightsFile`
  writes the one a mode needs to `QStandardPaths::CacheLocation/dv`
  (`~/.cache/wfweb/wfweb/dv`), verifies it, and replaces a damaged copy.
  **Standalone**: `tools/build-static.sh` copies them from the submodules
  to `dist/models/` (a warning, and no such modes, when the submodules are
  not checked out; `pages.yml` inits them); the worker fetches
  `../models/<name>`, checks length and SHA-256, keeps the file in Cache
  Storage `wfweb-dv-weights`, writes it to the module's MEMFS as
  `/dv/<name>`, opens the codec and unlinks it. `Dv::weightsFile` is the
  host's to supply: `dvweights.cpp` on the server, the shim in WebAssembly.
- **Build**: `wfweb.pro` compiles the three C files through a
  `QMAKE_EXTRA_COMPILERS` entry with the author's flags (`-O3 -ffast-math
  -std=c99`) in every configuration; they are several times slower
  without, and `-ffast-math` must not reach the rest of wfweb. The MSVC
  variant (`/O2 /fp:fast /std:c11`) compiles patched copies of the three
  files, made in `vocoder-msvc/` when qmake runs: their vector `dot()` is
  GCC's and Clang's alone, and without one Mondrian's receiver takes twice
  the CPU (`resources/vocoder-msvc/README.md`; goes when both submodule pins
  have the upstream PRs). `tools/build-vocoder-wasm.sh` makes
  `wasm/vocoder.{mjs,wasm}` (0.3 MB, all four modes, `-msimd128
  -msse4.1`); `rade.wasm` is built with `-DWFWEB_DV_WITHOUT_VOCODERS`.
  `tools/build-rade-wasm.sh` now stamps its Opus cache with the rade_c pin
  and flags (`build-wasm/rade/.built-for`): an Opus tree left from the
  RADE V1 pin linked into a module that aborted in the receiver ("nnet.c
  ... MAX_CONV_INPUTS_ALL"), 2026-12-25.
- **Cost**, CPU seconds per second of audio on an i5-10310U, TX / RX:
  native Mondrian 0.074 / 0.21, Lite 0.015 / 0.042, NORA V1 0.015 / 0.045,
  NORA V2 0.077 / 0.092; WebAssembly 0.091 / 0.23, 0.019 / 0.053, 0.019 /
  0.057, 0.092 / 0.13.
- **Tests** (our plumbing on clean files against the author's reference
  programs, as for RADE; on-air performance is upstream's business):
  `tests/test_dv_vocoder_interop.py` builds `mondrian` / `nora` / `nora2`
  from the submodules with `cc` into `~/.cache/wfweb-tests/vocoder-ref`
  and runs `wfweb --dv-file` both ways at 48 / 16 / 8 kHz (level, tail,
  IDs carried and not carried, two overs, Mondrian against Lite, modes
  deaf to each other, the weights cache, the mode tables and hashes in
  step); `tests/dv_modem_sim.mjs --real <dir> --mode <id>` and
  `test_real_vocoder_module_against_server_and_reference` do the same for
  the WebAssembly module; `tests/dv_browser.mjs` runs overs in all of them
  on the page; `tests/rade_lan_bench.py --mode <id> [--rx-mode <id>]` on
  the two-rig bench (all five modes passed, 2026-12-25). **Not proven**:
  nothing has been sent or received on the air, and no other program than
  the reference command-line tools has been worked.
- **Phones**: the tile reads `USB | MOND` / `MONL` / `NOR1` / `NOR2`. The
  Server page's top bar fits 390 px and is 3-4 px over at 360 px with any
  digital voice mode on, RADE V2 included (not fixed).

### PACE V1 (2027-01-01)
N4IP's weak-signal mode, 600 Hz wide, in both builds as `PACEV1`. Everything
under "Mondrian, NORA" above applies except:
- **Library**: submodule `resources/pace-vocoder` (v1.0.3, pin `d779651c`),
  unmodified; `c/pace.c` + `c/net.c`, `pace_*` with NORA's calls
  (`PaceApi` in `mondriancodec.cpp`). Built by its own `QMAKE_EXTRA_COMPILERS`
  rule at `-O3` **without `-ffast-math`**. Weights `pace.bin`, 6.9 MB. MSVC
  gets its scalar path, about twice the CPU; no patched copy.
- **Station ID**: 3 to 8 of `A-Z 0-9 /` (`F/K1FM`, `EA8/K1FM` go; `K1FM-7`
  does not). Read **as the signal locks**, before any speech is out: a test
  that waits for the callsign must wait again for audio. The grid only takes
  a turn in a pause, some 30 s into an over. The status is per over.
- **Tail** varies: 0.73 s without an ID, 0.85 to 1.21 s with one, 1.8 s at
  most. Making it takes 44 ms on an i5-10310U. The web thread waits for it,
  so at the release nothing is sent for ~25 ms: `ModemTxPacer::tailComing()`
  / `tailIn()` keep the drain's next tick from taking that for the end of
  the audio (on USB, silence ahead of the end-of-over signal). The virtual
  rig has no audio buffer and shows the pause as 20 ms of silence; a rig does
  not (`test_dv_lan_stream.py` models its buffer).
- `txGain` 0.176, from the reference file's peak. **Not measured on a rig.**
- Seen in the author's own program too: an over that starts about 1 s after
  another ended locks some 2 s in, and the SNR reading sinks during an over.
- **Not proven**: the air, MSVC, macOS, a Raspberry Pi, the live map.

### RADE2-RX, the second receiver of RADE V2 (2026-12-26)
N4IP's receiver, next to rade_c's inside the mode RADE V2 in both builds. A
**choice of the listener, not a mode**: one signal, one mode id, one reporter
name and log mode; the transmitter is always rade_c's. **`rade2rx` is the
default** (the owner's decision, 2026-12-26, after listening to both),
`original` the other: `Dv::kReceiverDefault` in `dvcodec.h`, the first of
`WfDvModes.receivers` in `dv-modes.js`, `hasReceivers` in both mode tables.
The codec itself, and so `--dv-file` without `--receiver`, starts with
`original`.
- **Codec**: `RadeV2Codec` keeps the transmitter in a rade context of its own
  and opens only the receiver chosen (`openReceiver`: the new one first, then
  the old one goes, so a failure changes nothing). `rx2_process` takes 8 kHz
  floats (int16 / 32768) and gives 16 kHz; a call that returns 640 samples or
  more has a text symbol for the same `rade_text` decoder. It has no reset:
  `rxReset` opens it again (about 0.15 s; `rade2rx_test.cpp` checks that what
  follows is sample for sample a new receiver's).
- **No tuning hint**: `rx2_tuning()` is exactly 0 until it has locked, so
  `mistune` is always 0 with it. It locks 60 Hz off (tested), where the
  original does not.
- **Same names as librade**: its files and functions are named like rade_c's.
  A `QMAKE_EXTRA_COMPILERS` rule of its own compiles it (only its own `-I`,
  objects `r2x_*`, `-include resources/rade2-rx-shim/rename.h`). **After
  moving the pin run `tests/test_rade2rx.py`**: on Linux a function missing
  from rename.h links without a word and takes the place of librade.so's.
  Never put `resources/rade2-rx/c` or `rx/src` on wfweb's INCLUDEPATH.
- **`-O3`, never `-ffast-math`** (the sources refuse it). GCC's `-O2` uses the
  very cheap vector cost model and leaves the matrix product scalar: 1.29 s
  against 0.88 s for the 9 s sample. That was why the prototype was slower
  native (18 %) than in WebAssembly (14 %). Now, over 19 recordings on an
  i5-10310U, CPU per second of audio: native 0.125 (original 0.025),
  WebAssembly 0.13 (0.045).
- **Weights** `rade2rx.bin` (the submodule's `voice.bin`, 12.6 MB): handled as
  Mondrian's, `dvweights.cpp` / `dv-weights.qrc` on the server, `models/` and
  the worker's `WEIGHTS` table in Standalone, fetched as RADE V2 starts with
  this receiver. The
  worker leaves the file in the module's file system while the receiver is in
  use, for `rxReset`.
- **Changing it**: `setDvReceiver {value}` (Control level, needs the seat) ->
  `dvReceiver {dvReceiver, pending?, error?}` to every page; also in rigInfo
  and the status. Server: station-wide, `DigitalVoice/RadeReceiver` in the
  settings file, `DvModem::setReceiver` -> `receiverStatus`. Standalone:
  `WfDvSession.setReceiver`, `localStorage wfDvReceiver`; the download runs
  outside the worker's message chain, so audio goes on meanwhile. **During an
  over the change waits for its end** (`heldReceivers_`, `held` in the
  worker): opening a receiver takes 0.1 s of the thread that makes our signal.
- **Never fall back silently**: a change that fails leaves the receiver that
  was in use and says so in the indicator (`#freedvNotice`); a start that
  fails (`DvModem::initFailed`, new for every mode) switches digital voice
  off with the reason, and the choice stays what the operator made it.
- Page: `#freedvRxEl`, a plain word after the mode's name in the indicator;
  a press goes to the other receiver. **Not a button of the MODE grid** (it
  was, for an afternoon: too invasive, the owner's word). A start that failed
  shows it next to the reason for 20 s, else there would be no way to the
  original: the indicator exists only while the mode is on.
- Tests: `tests/test_rade2rx.py` (against the project's own `rade2_rx`, bit
  for bit at the codec; `--dv-file ... --receiver original|rade2rx[,...]
  [--switch-every S] [--reset-at S]`), `tests/test_dv_receiver_server.py`
  (two pages, restart, no place for the weights), `receiverChecks` and
  `--decode` in `dv_modem_sim.mjs`, the receiver part of `dv_browser.mjs`,
  `rade_lan_bench.py --receiver`. Native and WebAssembly speech from
  the 19 recordings is the same to -47 dB or better. **Not proven**: MSVC and
  macOS builds (never compiled), a Raspberry Pi, a live radio through this
  build.

### Pages (both forks identical)
- `dvStart(id)` / `dvStop()` / `toggleFreeDV()`; `dvPrepareRig()` is the
  one fork-specific function. `updateModeBtnLabel()` appends the mode's
  label, its `short` name below 480 px (`dvNarrowTile`): "USB | RADE V2"
  overflowed a 360 px top bar by 20 px.
- A start is not instant in Standalone (the module is megabytes the first
  time) and can fail: `dvStart` sets `dvStarting`, the indicator's place
  says `RADE V2 STARTING` until the first `freedvStatus`, and one that
  carries `error` with `enabled: false` shows `DIGI VOICE: <why>` for 8 s
  and gives back the mod level held for the start. A press meanwhile calls
  the start off. The worker refuses a module without the engine's exports
  in words ("not a digital voice build"): a stale cached `rade.wasm`.
- `scopeTuneStep()` is 10 Hz while digital voice is on (RADE V2 corrects
  about +/-31 Hz); `dvMistuneText()` turns the hint into `TUNE UP` / `TUNE
  DOWN`, flipped on LSB.
- `defaultLogMode()` takes the table's `logMode` (`FREEDV` for RADE V2).
- No ALC loop and no `setFreeDVTxGain` any more: that was the classic modes'.

### Modem audio is paced: to a LAN rig (#158) and to the sound device (#187)
- **One pacer for both sinks**: `ModemTxPacer` (`include/modemtxpacer.h`,
  `src/modemtxpacer.cpp`; QtCore only, the caller gives it the time, so
  `tests/modemtxpacer_test.cpp` runs it on a virtual clock). `onDvTxReady`
  -> `modemTxQueue` pushes the encoder's frames, the 10 ms `modemTxDrain`
  timer takes what the **wall clock** says is due: 20 ms slices to a LAN
  rig (at most `MODEM_LAN_CATCHUP_SLICES`, six, a tick: at two the drain
  kept up only while ticks came at most 40 ms apart, #167), 10 ms slices to
  the rig's USB codec (at most twelve, and never more than `bytesFree()`
  has room for). It starts a **cushion** behind the encoder (150 ms), so
  the next frame is in before the last slice has gone; a dry spell that the
  cushion did not cover grows it by the lateness + one encoder frame (its
  shortest push, 20 to 120 ms: what was in hand when the audio stopped
  depends on where in a frame that was; with + 20 ms alone a microphone
  held back 250 ms twice a second cost a hole in each of the first three
  overs, 150 -> 195 -> 235 ms), up to 400 ms, for
  as long as the mic session lasts (`forgetCushion()` at mic off); audio
  that comes in a burst with the frame that restarts it counts as cushion;
  past 1 s of backlog the oldest audio is dropped, **never after
  `overEnds()`**: a cushion grown to 343 ms + NORA V2's 623 ms tail passed
  the cap at every release, lost 610 ms and left the other station in sync
  for 5 s (on the air, 2026-12-28). `overBegins()` /
  `overEnds()` (in `setPTT`) tell it the over, so running dry after the key
  is up is not a hole. To a LAN rig it stops when dry; to a sound device
  (`fill`) it writes silence while it holds or is dry.
- **Why the sound device needed it (#187, 2026-12-28).** The USB drain
  wrote 10 ms a timer tick from the moment the first frame came, with
  nothing in hand, and silence whenever the next 120 ms frame was not there
  yet; it counted ticks, not time; and the unkey was timed for an empty
  queue. On a loopback device (`tests/dv_usb_bench.py`) 0.9.8 put 3 to
  30 ms holes into every NORA V2 over, more with a microphone that arrives
  in bursts, and holes in the end-of-over signal. **NORA V2 does not take
  a slip**: measured on the reference receiver, 10 ms of silence inserted
  costs 1.5 to 4.5 s of garbled speech, 10 ms dropped garbles the rest of
  the over, and an over without its last 520 ms holds SYNC 4.6 s (15 dB),
  6.1 s (30 dB) or for good (digital silence) while it decodes noise.
  Whole, it locks in 0.4 s and lets go at the end. On the air that was
  "2-3 s of mumbling at the start" and "SYNC stays 4-5 s after the signal"
  (the operator, 2026-12-28). The same bench after the change: no hole,
  lock 0.4 s after the start, loss at the end, every over, all five modes.
  Standalone had the same fault and its own fix two days earlier
  (`DV_TX_RESERVE_MS`).
- **The sound device runs for an over** (`modemTxStartUsb` at its first
  frame, `modemTxReleaseUsb` from `modemTxReset` at the unkey: `reset()`,
  not a draining `stop()`, and the mic path's pre-buffer re-armed). It is
  given a reserve of silence of **two of its own periods**, 150 ms at least (50 ran empty on the air),
  two thirds of its buffer at most (`modemTxPrimeUsb`). **macOS only**
  (`#ifdef Q_OS_MACOS`, `MODEM_USB_MAC_BUFFER_MS`): the output is asked for
  a 200 ms buffer where the `QAudioOutput` is created. Qt 5's CoreAudio
  output keeps the buffer size of its first open (a later `setBufferSize`
  and restart changes nothing), its default is 8192 bytes (85 ms), and a
  Mac's loopback device takes 43 ms at a time: the level swung between
  full and empty, and an underrun stops Qt's CoreAudio unit (state Idle,
  `UnderrunError`). The drain counts those and gives the reserve again.
  What the device holds is reckoned from `bytesFree()` as it
  started (`modemTxUsbCapacity`), never from `bufferSize()`, which is not
  the same number on every backend. **Not exercised**: ALSA, PulseAudio and
  Windows backends (the bench ran on CoreAudio), a real rig's codec.
- **The log**, once per over: "USB|LAN modem TX - first frame from the
  encoder, N bytes, pacing in M byte slices, C ms behind", for USB "digital
  voice TX started, sound device buffer 213 ms, period 42 ms,
  85 ms of silence ahead", and at its end "6.6 s sent in 663 slices, encoder ran dry
  0 time(s), longest tick gap 27 ms, at most 9 ms behind the clock, 0 slow
  tick(s), cushion 150 ms, sound device ran empty 0 time(s)". A backlog
  drop says how far the drain was behind the clock. **Read a report by
  those**: behind the clock = the drain did not get the slices out (a slow
  or busy machine, or a sound device with no room); not behind = more audio
  came in than real time; ran dry = the microphone came later than the
  cushion; ran empty = a timer tick later than the device's reserve.
  DM1FL's 0.9.6 log (#167, Windows 10) hit the 1 s cap two seconds into
  the first over with the mic arriving at real time; not reproduced.
- **Why a LAN rig is sent slices at all.** The encoders emit a whole modem
  frame at a time (RADE V1 120 ms, 700D 160 ms when this was found; RADE V2
  40 ms, NORA and Mondrian 120 ms). Sent on as it came, that is a burst of
  nine UDP packets every 120 ms, and the IC-705 and IC-9700 keyed on it
  with **no modulation at all** while FT8, JS8 and TUNE worked on the same
  link (2026-11-19; reproduced on the operator's IC-705). Every LAN path
  that works sends 20 ms slices (1920 bytes at 48 kHz = 1364 + 556):
  wfview's mic, our mic path (#72, coalesced), the packet modem
  (`drainPacketLanTxBuffer`) and the voice modems. **A new TX source on
  the LAN path must reach the rig as 20 ms slices**, never as whole
  computed frames. **What the rig objected to is not known.** It was taken
  for the burst, but the IC-705 made full power on a tone delivered as six
  20 ms slices at once every 120 ms (keyed test, 2026-11-19): the timing
  of the slices is not it. What is left is the shape of the packets, one
  120 ms block cut into 1364-byte UDP packets against 20 ms blocks cut
  1364 + 556; untested.
- Tests: `tests/modemtxpacer_test.cpp` (via `tests/test_cpp_units.py`: on
  time, jitter, late frames learned, bursts, the ceiling, the fill mode,
  late ticks, the end of an over, the backlog cap, `msUntilSent`);
  `tests/test_dv_lan_stream.py` (LAN mock that keeps the TX audio: NORA V2
  overs with a steady microphone and one in 80 ms bursts reach a modelled
  rig buffer whole and `wfweb --dv-file` locks once and lets go at the end;
  0.9.8 failed the burst case; 250 ms bursts cost the first over a hole
  and the second none);
  `tests/dv_usb_bench.py --device "<loopback>"` by hand (macOS: BlackHole
  2ch; a serial mock is the rig, MON hands the device's audio back, holes
  are counted to the sample). **Run them after any change to the pacer or
  to `modemTxQueue` / `modemTxDrain` / `modemTxStartUsb`.**
- `tests/rade_lan_bench.py` (two-rig bench, by hand, Linux only: the
  virtual rig needs PulseAudio): a RADE V2 over with real speech as the mic,
  the modem signal whole at the other rig, the streamed callsign decoded.
  `tests/test_rade_lan_overs.py` runs five overs on the LAN mock and checks
  the unkey delays and the pacer's summaries. The virtual rig takes TX audio in any shape, so the
  bench shows the paced audio is intact, not what a real rig does with a
  burst. With the pacer the operator's IC-705 makes power in RADE over
  LAN, at every setting of the MIC slider (2026-11-19, same evening; the
  pacer was the only change on the LAN path, the slider being the USB mod
  level, which a LAN rig does not use). The IC-9700 of the report is not
  confirmed.

### A receiver that stays in sync, and the level readout (#187)
- **The receivers tell a signal that has gone by the noise that follows
  it.** With little or none they stay in sync, decoding nothing: after an
  over that ended without its end-of-over signal NORA V2 held 3 s with the
  noise 6 dB under the signal, 6 s at 30 dB, 8 s at 45 dB, 10 s at 60 dB and
  19 s to for good in digital silence; RADE V2 with RADE2-RX 6.5 s; NORA V1,
  Mondrian and RADE V2's original receiver 1.9 s (`wfweb --dv-file`,
  2026-12-28). On the air that is a strong station whose over was cut, a
  rig that mutes its receiver while it transmits, a squelch that closes:
  "the demodulator sometimes remains permanently engaged" (the operator).
- **`DvEngine::rx` lets go** (`codec->rxReset()`) of a signal whose audio
  has been 30 dB under what it was while in sync (`lockedPower_`, a 1 s
  average that follows a level sinking slowly), or digital silence, for
  0.6 s (`kDropRatio`, `kDropMs`). Then every mode lets go 0.6 s after the
  signal fell away (RADE V2's original receiver has no reset that ends its
  sync and keeps its own 1.9 s; `dropped_` keeps the guard from resetting
  it over and over). It does not act on a band: with the noise 20 dB under
  the signal the receiver's own time applies, 0.3 s of lost audio inside an
  over and a 25 dB fade of 2 s do not end it. In the engine, so standard
  C++ and the same in the WebAssembly modules (rebuilt 2026-12-28).
  **A change to `dvengine.*`, `miclevel.h`, `levelmeter.h`, a codec or the
  shim needs both modules rebuilt** (`tools/build-{rade,vocoder}-wasm.sh`).
- **The key going down or up resets the receiver** (`DvModem::keyed`, from
  the `funcTransceiverStatus` cache update in `webserver.cpp`, so the rig's
  own PTT counts; going down only a receiver in sync, since RADE2-RX takes
  0.15 s to start afresh in the thread that is about to make our signal).
  Standalone: `WfDvSession.keyDown` / `_rxAfresh` (100 ms after the unkey
  delay, and after `abort`).
- **Tests that judge an end of over must put a band's noise after it**, 20 dB
  under the signal, never digital silence: the guard would let go of an over
  that lost its end within 0.6 s and the test would not tell
  (`with_band_noise` in `test_dv_lan_stream.py`, `device_noise.wav` in
  `dv_usb_bench.py`).
- **Readouts.** The indicator has `IN -23 dB` (`#freedvInEl`): the rms level
  of the audio the decoder is given, dBFS over the last third of a second
  (`DvEngine::rxInputDb`, the fifth argument of `DvModem::statsUpdate`,
  `freedvInput` in the status and `freedvStatus`; Standalone computes it in
  `WfDvSession.feedRx`, `input` in `dvStats`). Amber under -55 and over
  -6 dBFS, `IN NONE` for no audio (`dvInputState()`, both forks). **The
  decoders do not care about their input level**: NORA V2, RADE V2 and
  Mondrian lock the same from -4 to -74 dBFS peak (RADE V2's station ID is
  lost at -54 and under), so a low number is a pointer to the rig's audio
  output level or the system's volume for its sound device, not a reason
  for poor copy. The server log has, per over of ours, "digital voice over
  - power meter peak P, ALC meter peak A, USB|LAN mod level N %"
  (`dvOverEnded`, the meters' peaks between key-down and unkey), per lock
  "locked, offset F Hz, input L dBFS", "let go of the signal: its audio
  fell away" when the guard acted, and "USB RX audio lost - no read for
  N ms (the device holds M ms)" when a block from the rig's codec came
  later than the device's buffer holds or the device reports an error
  (`readUsbAudio`; a receiver does not take a slip). `--dv-file rx` events
  carry `inputDb`.
- **The modem signal is written to the sound device and sent to a LAN rig
  as the same samples**: peak -17.6 dBFS in every mode, rms -24.1 (RADE V2)
  / -24.7 dBFS (loopback recordings). FT8's ALC loop starts at -12 dBFS and
  rises to -6 until the ALC moves, at the same USB mod level; digital voice
  has no loop. Whether -17.6 dBFS at 75 % makes full power on a USB IC-7300
  has **not been measured**; the over's log line is how to find out.
- Tests: `tests/test_dv_rx_guard.py` (every mode and both RADE V2 receivers
  on files: cut over then silence / faint noise, a band, lost audio inside
  an over, a fade), the session part of `dv_modem_sim.mjs` (`input`, the
  resets at the key), the over's report in `test_dv_lan_stream.py`.
  **Not proven**: on a rig, and the page's readout on the Server build in a
  browser (seen on the Standalone virtual rig).

### Mod level in digital voice (#158)
- RADE goes out at a fixed level (`DvMode::txGain`, applied in
  `onDvTxReady`; V1 had `RADE_TX_SCALE` x `RADE_TX_GAIN`) with no ALC loop, so the power depends on the rig's mod level; that used
  to be wherever the voice MIC slider was, and at a low one the IC-7300
  keyed with next to no power. `toggleFreeDV` now holds it at
  `DIGI_MOD_LEVEL` like FT8, SSTV and RTTY (`freedvHoldModLevel`) and puts
  the voice level back when the mode goes (`freedvRestoreModLevel`: on the
  toggle itself, because a panel opening over FreeDV saves the level it
  finds in that same task, and on a `freedvStatus` that switches it off
  from elsewhere). Both forks. **The hold is only where the slider starts**:
  the USB mod level is the IC-7300's input gain, so RADE's power still
  follows the slider when the operator moves it, and at zero there is none
  (operator's IC-7300, 2026-11-19). Whether 75 % is the right level for
  RADE on that rig has not been measured.
- **The MIC slider is the level of the input our TX audio goes in by**
  (`setMicGain`, REST and status `micGain`): `micLevelFunc()` in
  `webserver.cpp` is `funcLANModLevel` when the server is LAN-connected and
  the rig file has "LAN Mod Level" (IC-705, 7610, 785x, 7760, 905, 9700,
  7300MK2), else `funcUSBModLevel`. Status carries `micInput` (`LAN` | `USB`)
  and the slider's label follows it (`updateMicInput`: LAN MIC / USB MIC;
  Standalone is always USB). It used to be the USB level on every rig, which
  a LAN rig does not use: the slider and every `DIGI_MOD_LEVEL` hold did
  nothing there, and the level in force was whatever the rig's own menu had
  (operator's question, 2026-11-19). **Use `micLevelFunc()`, never
  `funcUSBModLevel`, for the mic level.** The IC-9700 file had `Max=0` on
  its three mod levels, so every set was refused, USB included (2.12).
- So on a LAN rig FT8 / JS8 / SSTV / RTTY / FreeDV now put the LAN level at
  75 % while they are open and give the operator's back after. RADE goes
  to a LAN rig at the same fixed level as on USB (the mode's `txGain` in
  `onDvTxReady`); V1 used to go 8 dB hotter. RTTY over LAN has
  no ALC loop and has not been measured.
- **IC-705 LAN input, measured** (operator's rig keyed over the WebSocket
  with his word, 1 kHz tone, RF power at 21 % = 2 W, 2026-11-19). LAN level
  99 %: -22 dBFS 1.8 W / ALC 0.1, -10 dBFS 2.0 W / 0.9, -3 dBFS 2.0 W / 1.0.
  LAN level 75 %: -9.6 dBFS (RADE without the gain) 2.0 W / 0.8, -17.6 dBFS
  (with it) 1.9 W / 0.3. The set and the read-back of the LAN level work on
  the rig. The test was a tagged 0x03 stream + `setPTT` + the `powerMeter`
  / `alcMeter` of the status messages; a keying script must check the
  frequency before every key (one run went out where the VFO had been
  moved to).
- Voice over LAN works on that rig with the mic captured raw
  (`micConstraints`: no browser AGC, no gain stage). One evening of "no
  power in SSB" there was the one browser session, not wfweb: another
  browser on the same server made power at once, and a replay of the page's
  own frame shape (untagged, 128 samples) keyed 1.8 W at -22 dBFS. **Try a
  second browser before reading a level problem into a voice report**: a
  speech-shaped test tone peaking at -20 dBFS read 0.0 W and sent the
  diagnosis after a make-up gain nobody needed.
- Bench: the default virtual rig is an IC-7300, which has no LAN mod level
  and falls back to USB; `scripts/testrig.sh up 2 0 --civ a4` gives two
  virtual IC-705. The virtual rig and the test mock keep the `1A 05 xx yy`
  registers written to them and read them back (one never written is still
  ACKed). Tests: `test_gains.py` (LAN mock: register 0090, read back) and
  `test_usb.py` (0089, never 0090).

### FreeDV Reporter
- Socket.IO Engine.IO v4 client over QWebSocket → qso.freedv.org
- Connects ONLY while a FreeDV mode is on (`dvOnFreedvReporter()`: the table's `reporter` is `freedv`); disconnects on a switch to SSB or to a mode of another service (Mondrian, NORA)
- Reporter settings (callsign, grid, enabled) are saved regardless of mode
- The mode string is the table's (`DvMode::reporterMode`, `"RADEV2"`)
- `freq_change` carries `sideband` (`"USB"`, `"LSB"`, or `""` off SSB), as
  the FreeDV 3.0 clients send it: `updateSideband()`, fed from the rig's mode

### The hamdv.rfcake.com reporter (#180 phase 3, 2026-12-26)
The live map of Mondrian and NORA stations. Its protocol is the FreeDV
Reporter's (`resources/nora-vocoder/docs/reporting.md`,
`resources/mondrian-vocoder/docs/reporting.md`: read them before changing
anything here), so `FreeDVReporter` is one client for both, built from a
`FreeDVReporter::Service` (`freedv()` / `hamdv()`: log name, address, sign-on
role `report` / `report_wo`, SNR in whole dB / tenths). Server build only.
- **A switch of its own, off until the operator turns it on**: `setReporter
  {hamdvEnabled}`, `hamdvReporterEnabled`; the FreeDV Reporter being on is
  not consent for this map (the map's own rule). The page's box
  (`#digiHamdvReporterEnable`, `localStorage digiHamdvReporterEnabled`) says
  the map is public and what it shows. The flag is not in the settings file:
  like the FreeDV one, the page says it again at connect.
- **A mode is told to its own service only**: `dvReporter()` is the reporter
  of the mode that is on (`DvMode::reporter`), never the other. RADE V2
  never reaches hamdv; Mondrian / NORA never reach the FreeDV Reporter.
  `dv-modes.js` has the same `reporter` column: the indicator's dot is that
  service's (`dvReporterOfMode`).
- `hamdvFollowMode()` is the one place it connects and leaves: signed on
  while the switch is on, one of its modes is on **and a radio is
  connected** (`dvOnHamdv()` asks `rigCaps`), gone otherwise; closing the
  connection is what takes the station off the map. Called from `setFreeDV`,
  `disableFreeDV`, `setReporter`, `receiveRigCaps` and `applyOnAirCall`. It
  sends the `tx_report` first: the station appears on the map with it, and a
  change of mode is told the same way (Mondrian and Mondrian Lite are both
  `MONDRIAN1`; `updateTx` says nothing twice).
- **What is heard**: an `rx_report` with an empty callsign as the signal
  locks, then one a second while in sync (`startReporterSnrTimer`; the
  FreeDV Reporter keeps its 4 s), with the callsign once this signal's ID
  is decoded, and one more as an ID arrives after the signal went (NORA V2
  gives it as the over ends). None while we transmit or for 2 s after
  (`dvMayReportRx()`, `rigTransmitting` / `dvUnkeyed`). The codec reports a
  station only when the library's station changes, which is the map's rule
  for Mondrian and NORA V1 (a second over from the same station is reported
  without a callsign and the map matches it by frequency).
- **A refused sign-on** (`44{"message"}`: no locator, a callsign the map
  does not take) is not tried again until the station changes or the
  reporter is connected anew (`refusal()`); the page shows the map's words
  (`hamdvReporterStatus {enabled, state, refused}`), and "needs a callsign
  and a locator" when there is none to sign on with. The on-air call is
  what signs on (`applyOnAirCall`), so under `--shared` it follows the seat.
- The ping watchdog is `pingInterval + pingTimeout` (it was `pingTimeout +
  5 s`, the FreeDV Reporter's 5 s interval written in; hamdv pings every
  25 s).
- **Never try it against the live map** (the map's rule: every test station
  is on show). `WFWEB_HAMDV_URL` / `WFWEB_FREEDV_REPORTER_URL` name another
  service; `tests/mock_reporter.py` is one, and `tests/conftest.py` points
  both at a closed port for every server a test starts.
  `tests/test_hamdv_reporter.py` (LAN mock rig, both services stood in: no
  report without the switch, the sign-on, frequency, key, mode names, ping,
  each mode to its own service, leaving, a lost connection, a refusal) and
  `tests/rade_lan_bench.py --reporter PORT` on the two-rig bench for what
  is heard (all five modes passed, 2026-12-26). **Not proven**: wfweb has
  never signed on to the live map.

### Web UI Command Flow
- `enableMic` — mic on/off (ALSA setup/teardown, DATA MOD switch)
- `setPTT` — radio TX on/off (CI-V command). The over begins and ends here (`beginOver` / `endOver`), NOT in enableMic
- These are separate commands: mic stays enabled across PTT cycles

### Digital voice gauges
- In the indicator, both pages (`resources/web-shared/dv-gauges.js`, CSS at
  the end of `theme.css`). Listening: SNR and VOICE; sending: MIC (bar = level after
  the levelling, number = what it adds) and TX (`OK` / `GAP` / `DROP` /
  `NONE`, red for the rest of the over). `IN` shows only outside its good
  range. Power and ALC stay on the main meter.
- Status fields at 5 Hz: `freedvVoice` (decoded voice, dBFS, `LevelMeter` in
  `onDvRxReady`) and `freedvTx` (`null` while listening, else `ms`, `mic`,
  `heard`, `gain`, `clip`, `out`, `fault`; from `DvModem::micStats` and the
  pacer's stats). An over is `dvOverMeters`, from the key to `dvOverEnded()`:
  **every unkey path must reach that call**, else the page stays on MIC / TX.
- VOICE goes amber under -36 dBFS (the other station's microphone), by the
  loudest of 3 s and not before 1.5 s of signal. The SNR colours (3 / 8 dB)
  are rough and the same for every mode. Tests: `tests/test_dv_gauges.py`.
- Standalone: the same `LevelMeter` / `MicLevel` through the shim's exports;
  `WfDvSession._txInfo()` is its `freedvTx`, sent as `voice` / `tx` in
  `dvStats` (every 200 ms in an over, by the clock). A gap is what the
  Web Serial playback worklet reports: a chunk in mid-over (`cont`) that
  finds its ring empty. The virtual rig cannot have one.

### Web UI Indicator Bar
- FreeDV indicator spans use stable IDs (`freedvSyncEl`, `dvGaugeSnr`, `freedvCallsign`, `freedvFoEl`, `freedvNoIdWarn`)
- The meters fast-path (`freedvRefreshStats`) updates individual spans by ID — do NOT use `nth-child` selectors
  (the callsign span shifts all positions when present/absent)

---

## Recording Architecture

- Entirely browser-side, both builds (`resources/web-shared/recorder.js`); the
  server is not involved and stores nothing.
- The host page feeds PCM at three points, identical in both `index.html`:
  `Recorder.feedRx` in `handleAudioData`, `Recorder.feedTx` in `sendTxAudio`
  (every 0x03 frame actually sent), `Recorder.feedTxPcm` on the 0x04 packet-TX
  tee. New audio paths must pass through one of these to be recorded.
- A mixer AudioWorklet in its own 48 kHz context builds one mono timeline.
  **TX replaces RX while TX audio is queued** — a rig with MONITOR on loops TX
  back into the RX stream, and summing would record it twice. Mic frames are
  only kept while `isTransmitting` (the mic streams whenever it is enabled),
  never in CW / CW-R, and not within `MODEM_HOLD_MS` (1 s) of a modem-tagged
  frame: the transports' single-writer rule keeps the mic off the air there,
  and RTTY's open channel sets no `digiTxActive`, so the page still sends it.
  The CW TONE sidetone reaches the recording as a MediaStream
  (`WfCwSidetone` `onStream` -> `Recorder.setSidetone`, a fixed-level tap
  ahead of VOL, a new stream per context), added on the mixer's input after
  the same 200 ms delay; RX is zeroed while `rxPaddleMuted`, as the page
  mutes it. `tests/recorder_browser.mjs` (via `tests/test_recorder.py`).
- Audio → MP3 via vendored `lamejs/lame.min.js` in a Blob worker. Video → a
  composited 1280×720 canvas (header + `meterCanvas` / `spectrumCanvas` /
  `waterfallCanvas`) through `MediaRecorder`; MP4 where supported, else WebM.
- The video body switches by mode: FT8, JS8 and packet replace the scope (as
  their panels do on the page); CW and FreeDV add a panel under it. `cwView()`,
  `ft8View()`, `js8View()`, `packetView()` and `freedvView()` in `recorder.js`
  are the only places that read page state for this (same pattern as
  `js8-panel.mjs` reading host helpers), so renaming any of these breaks the
  video view, not the page:
  - CW: `currentMode`, `CWDecoder.state.{enabled,textBuffer}`, `cwCharacters`,
    `cwSpeed`, `#cwScopeCanvas`, `#cwFilterBand`, `#cwQsoInput`. The RX/TX
    conversation is built per recording from the rolling decode buffer and the
    keyer's character list; text decoded while keyed is dropped (sidetone).
  - FT8/FT4: `digiBarVisible`, `digiMode`, `getDigiSlotInfo()`, `digiTxActive`,
    `digiTxFreq`/`digiRxFreq`, `#digiStatus`, `#digiDxCall`, `#digiWfCanvas`,
    `#digiWfLabelCanvas`, the two marker divs, and the **rendered rows** of
    `#digiRxPanel` / `#digiDirectedPanel` — row kind comes from the row's CSS
    classes (`cq-row`, `directed`, `highlight`, `tx-row`, `digi-tx-pending`,
    `digi-logged-row`, `digi-slot-divider`, `worked`).
  - JS8: all from the panel's DOM, since its state is module-private —
    `body.js8-open`, `#js8SubmodeSel`, `#js8ProgressBar`, `#js8Clock`,
    `#js8Status`, `#js8BandSel`, `#js8TxFreq`, `#js8WfCanvas`,
    `#js8WfTxMarker`, `#js8Stations .js8-station`, and the rows of `#js8Feed`
    (`.js8-feed-row` with `from-me` / `to-me`, `.ts` `.from` `.to` `.msg`
    `.snr` `.js8-tx-badge`).
  - Packet: `Packet.state` — `visible`, `mode`, `activeTab`, `txBusy`,
    `txActiveUntilMs`, `frames`, `terminal.{activeSid,sessions,compose}`,
    `aprs.stations` — plus `#packetScopeCanvas`.
  - Digital voice: `freedvEnabled`, `freedvModeName` (label and
    `hasFreqOffset` through `WfDvModes`), `freedvSync`, `freedvSNR`,
    `freedvFreqOffset`, `radeRxCallsign`. The page keeps only the latest
    callsign, so the heard list and the one-minute timeline are built per
    recording; the callsign is logged when it appears, never gated on sync.
- Video text uses filled tiles and light, low-saturation colours: thin
  saturated outlines smear in the encoder's chroma subsampling.
- The header meter is a copy of the page's `meterCanvas`, so the video shows
  whichever face is active. `getState().meterNeedle` only changes the layout:
  the needle face (`needle-meter.js`) takes the full header height and the top
  strip starts to its right; the bar face sits in the row under the strip.
- The worker and worklet are built from Blob URLs, so the lamejs URL carries a
  hand-appended `?v=` (`fingerprint-static.py` does not rewrite runtime URLs).

---

## Packet (AX.25 / Direwolf) Architecture

### Components
- `DireWolfProcessor` — modem only (300 AFSK, 1200 AFSK, 9600 G3RUH). Wraps the
  vendored Direwolf subset under `resources/direwolf/`. Audio I/O, PTT, IGate,
  KISS, digipeater, FX.25/IL2P are intentionally NOT vendored — wfweb supplies
  its own audio bus and PTT path.
- `AX25LinkProcessor` — connected-mode link state machine. Owns its own dispatch
  thread that drains the data-link queue (DLQ) and services link timers. Slots are
  safe to call from any thread; signals are emitted from the dispatch thread, so
  receivers connect with auto/queued connections.
- `AprsProcessor` — UI-frame filter, position parser (uncompressed/compressed/MIC-E),
  in-memory station database, beacon scheduler. Lives in the webserver thread.
  Beacons keep firing with no browser attached — that's intentional.

### Direwolf process-global state — single instance only
- Direwolf's modem uses static state. `DireWolfProcessor::active()` returns the one
  currently-active instance; the C shims in `wfweb_direwolf_stubs.c` dispatch into it.
  Don't try to run two `DireWolfProcessor`s.
- `DireWolfProcessor::ensureDlqInitialized()` wraps `dlq_init()` in `std::call_once`.
  Calling `dlq_init()` twice re-runs `pthread_mutex_init` on already-initialized
  mutexes and corrupts the queue. Both the AX.25 link processor and the standalone
  self-test path need this called before any RX.

### TX coordination
- One TX at a time across packet / FreeDV / RADE. `packetTxBusy` is claimed at the
  start of a packet TX and released on completion; an active `freedvTxActive`
  blocks `packetTx` with `packetTxFailed`. The flag must be claimed BEFORE the
  audio is queued — otherwise a second `packetTx` arriving in the same event loop
  tick races through.
- `transmitFrame(monitor)` takes a TNC-style `SRC>DST[,PATH,...]:info` string for
  one-shot UI frames. `transmitFrameBytes(chan, prio, frame)` takes a fully-formed
  AX.25 frame and is the connected-mode path.

### YAPP file transfer
- Real YAPP framing per IW3FQG spec: control-byte-typed packets. Per-kind framing
  table and the HD→RF critical detail are in memory under `yapp_protocol.md` —
  consult it before touching `yappSendFile` / `yappSendRR` / `yappAbortSend`.

### Self-test
- `./wfweb --packet-self-test` runs the modem loopback (encode → demod → verify)
  for every supported baud. `tests/test_packet.py` wraps it for CI.
- Run this after any change to `direwolfprocessor.*`, the vendored subset under
  `resources/direwolf/`, or `wfweb_direwolf_stubs.c`. Compile-clean is not enough.

### CW keyer
- The model lives in `resources/web-shared/cw-keyer.js` (`WfCwKeyer`,
  `WfCwSidetone`, `CW_MORSE`, `cwTokenDuration`), one copy for both forks;
  each `index.html` only builds the two objects (`cwKeyer`, `cwSidetone`),
  renders the transcript (`cwCharacters` is the keyer's own array, mutated
  in place, recorder.js reads it) and wires the buttons. **Do not put timing,
  pacing or sidetone logic back into the pages.** Timing follows the Icom
  keyer: 1:3, one dot between elements, three between characters, seven
  between words (a space after a character adds four, the character gap
  being counted with the character); `PARIS ` takes exactly 60000 / WPM ms.
  A 10-dot word gap once put the transcript, the pacing and the sidetone
  three dots behind the radio on every word (#141).
- **The Icom keyer does not key 1200 / WPM.** Measured off the air on the
  IC-7300 (`tests/cw_rig_capture.mjs`, BK-IN OFF so nothing is radiated): every
  dot is an odd number of 1/6 ms ticks, up to 1.3 % off the textbook value
  and not monotonic in the setting (20 WPM = 60.17 ms, 30 WPM = 39.5 ms). The
  model keys that table (`CW_ICOM_DOT_TICKS`, `cwDotMs`) when
  `rigInfo.manufacturer` is Icom, 1200 / WPM otherwise; the virtual rig keys
  the same table (`kIcomDotTicks`), so the bench stays blind to a textbook
  model — re-run the capture on the real radio when the model's timing is the
  claim. The sidetone follows the model; a measured drift of 0 at every speed
  is the acceptance test (#141).
- The Icom keyer command (CI-V `17`) takes **at most 30 bytes per frame**; a
  longer frame is NG'd and nothing is keyed, and so is one that would
  overflow the keyer's finite buffer (#141). The keyer hands text over in
  frames of at most 20 bytes (a `^XX` prosign never split), each due when the
  rig is down to 6 units of what was queued before, in CHR mode as much as
  for a long macro: the rig never holds more than ~26 bytes and never runs
  dry. `icomCommander` and `civ/icom.js` still split a longer frame at 30
  bytes as a backstop. Characters the keyer cannot send (not in `CW_MORSE`)
  are dropped before they reach the model or the radio.
- **A letter must not reach an idle keyer around the end of the letter
  before it.** The model counts the 3-dot character gap (and a word space)
  with the unit before, so it took the keyer for busy there and sent at
  once; the IC-7300 starts a letter that arrives within about half a dot of
  the last element's end without any gap ("K*BC", "K1*C" for K1ABC typed in
  CHR just behind the keyer, `tests/cw_rig_capture.mjs --chr`, 2026-11-28;
  later in the gap it keeps the full gap itself). `_gapHold` in `_pump`
  holds a frame due from shortly before that end (a dot, at least 60 ms)
  until the model's start of its own first unit; the radio then copied
  every word. The server's queue sends one item a tick (25 ms on a USB
  IC-7300, 70 ms on the LAN bench), so a frame's trip to the rig varies by
  up to a tick: the hold cannot be sharper than that.
- Stop paths: `cwKeyer.stop()` (STOP, close: nothing keyed, nothing shown),
  `cwKeyer.cut()` (Escape, Backspace in CHR mode: cut the rig and the tone,
  drop what is pending, rewind the model clock to now so the next text starts
  at once). The characters already handed to the keyer cannot be taken back.
- Server build: the CW macros live in the settings file (`[CW]`
  `Macro1..Macro10`, `applyCwMacros`), pushed as `cwMacros` in `rigInfo` and
  `cwMacrosChanged`; the browser only migrates a pre-existing localStorage
  set to a server that has none. Standalone keeps them in localStorage.
- **Macro keys F1-F10, edited one key at a time** (CW and RTTY bars and
  the contest keys alike; the contest keys are the model, the operator's
  word, 2026-12-07, after a day with a ten-line editor on the two bars):
  EDIT, at the end of the CALL / QSO row, arms the keys
  (`#cwBar.macro-editing`, `.rtty-bar.macro-editing`) and stays on until
  pressed again; a key pressed then, a right click or a 600 ms hold on a key
  (`bindMacroKeyEdit` / `macroKeyLongPressed` in both `index.html`), or an
  empty key pressed, opens the page's one message editor on that key
  (`editCwMacro`, `editMacro` in `rtty-panel.js`) as one `label,message`
  line. `resources/web-shared/macro-lines.js` (`splitMacroLine`,
  `formatMacroLine`; `tests/macro_lines_sim.mjs`) splits at the first comma,
  reads a line with no comma as a message with no label, and writes a key
  back as `label,message` (`,message` without a label), so commas in a
  message round-trip. **Stock sets**: the CW bar shows `CW_DEFAULT_MACROS`
  (CQ, ANSWER, RST, 73, MYCALL, QRZ?, AGN?, QRL?, CQ DX, TU, with labels)
  while no CW macro is stored (server: `[CW]` has none; Standalone:
  localStorage has none), and stores them with the first key edited; the
  RTTY bar's `DEFAULT_MACROS` has all ten slots and `DEFAULT_LABELS`, given
  once (`wfRttyMacroLabelsV`) to a stock macro saved without a label. All ten slots are macros (F5 sends its macro while the
  CW bar has the keyboard, the operator's choice). A key's face is its
  label, else its message filled in. **The label is stored apart from the
  text**, never as one string: macros saved before labels existed hold
  commas that are not separators. Server: `[CW] Label<n>` (24 chars),
  `labels` in `setCWMacros` / `cwMacrosChanged` / `/api/v1/cw/macros`,
  `cwMacroLabels` in `rigInfo`; a client that sends no `labels` keeps them
  (`tests/test_cw_macro_labels.py`). Standalone: `localStorage
  cwMacroLabels`.
- Two sidetones, one at a time. TONE in the CW bar (`WfCwSidetone`,
  `localStorage wfCwSidetone`, on by default) is keyed from the model's
  element times, one oscillator with a 5 ms envelope in an AudioContext of
  its own, parked only after the furthest scheduled element (a typed space
  schedules nothing); no settings of its own: pitch = the rig's CW PITCH
  (`cwPitch` in Hz in status / update messages: `funcCwPitch` on the server,
  the `0x14 0x09` read in `serial-transport.js`), level follows VOL. The
  rig's own sidetone (dffd32c9) comes back in the RX audio over USB only
  (IC-7300: ACC/USB AF Beep/Speech Output ON), never over LAN; it is the one
  that follows a paddle and gives true full break-in, with TONE off. The
  browser tone never enters the RX chain, so the CW decoder and the recorder
  do not see it.
- The tone's delay is the output device's (`baseLatency + outputLatency`):
  ~30 ms on Mac speakers, ~170 ms on AirPods, where a paddle cannot be sent
  by ear. An AudioContext keeps the latency of the device it opened on (168
  ms after the AirPods, while a fresh one on the speakers had 32 ms), so a
  change of output calls `cwSidetone.reset()`: a new context at once, which
  measures itself (deferred while keying); TONE off / on rebuilds it too.
  On a Mac the switch gives no `devicechange` and no device labels (no mic
  permission); the RX context's `outputLatency` follows it (168 -> 40 ms), so
  a jump of more than 20 ms there is the trigger, checked every second.
  `onLatency` reports the delay once a context plays; above
  `CW_TONE_SLOW_MS` (80) TONE turns amber (`.wf-btn.lag`) and says why.
- BK-IN in the CW bar header (between LN and TONE) is the radio's break-in key,
  CI-V `16 47` = `funcBreakIn`: OFF (the keyer sounds its sidetone, nothing is
  transmitted) -> BKIN (semi) -> F-BKIN (full), labels as on the radio's
  screen. `setBreakIn {value}`, `breakIn` in status / update, `hasBreakIn` in
  rigInfo (rig-file "Break-In Status"; Standalone: `hasBreakIn` in
  `civ/rig-caps.js`, read at connect and on the slow tick). The commander
  refuses a value above the rig file's `Max`, so FULL needs `Max=2` there
  (IC-7300 fixed in 2.12; several other Icom files still say 1).
- Tests: `tests/cw_keyer_sim.mjs` (node, virtual clock, fake AudioContext)
  checks timing, pacing, Backspace, unknown characters and the sidetone;
  `tests/cw_bench.mjs` runs on the two-rig bench and measures the model
  against the virtual rig's **actual keyed audio** (a bench that compares the
  tone with the page's own model cannot see a model error). The virtual rig
  emulates a 30-byte keyer buffer (`civEmulator::keyerPending`) and NGs an
  overflowing frame, so type-ahead bugs fail there; and it keys a frame that
  finds its buffer empty as the IC-7300 does (`onCwSendRequested`,
  `cwToneEndMs`): within half a dot of the last element's end at once (the
  letters run together), later in the gap after the rest of the 3-dot gap,
  reckoned from the pump's next 20 ms tick (counted from the arrival, the
  pump's padding put time the model does not know into every such gap and
  the bench drifted behind the page). It used to start every such frame at
  once, merging letters the radio keeps apart. Sections 7 (`--paddle`) and 8
  (`--chr`, `WFWEB_BENCH_NO_GAP_HOLD=1` to see the fault) of `cw_bench.mjs`
  read B's bursts by their gaps. Run both after any change to the module
  (`pytest tests/test_cw_keyer.py`).

### MIDI controller and paddle (`midi.js`, `cw-paddle.js`)
- Browser-only, both builds, no server command of its own: the controller
  drives the actions each `index.html` registers (`midi.register(name,
  {kind, fn})` — `rel` knob ticks, `abs` 0..1 levels, `btn`, `gate`), which
  call the same functions as the page's own controls (`stepBand` /
  `recallBand`, `setMode`, `setCwSpeedValue`, the GAIN sliders driven by an
  `input` event, `setSpan`, `midiPtt` = the PTT button's path). FUNC > MIDI
  opens `#midiOverlay`, whose body `WfMidiPanel` builds. The tile shows
  only while a controller is plugged in (`midi.devices`, hot-plug
  re-renders FUNC). `midi.watch()` at load sees one without switching MIDI
  on, but only where `permissions.query({name: 'midi'})` is already
  `granted` — Chrome prompts for any MIDI access, and a prompt at every
  page load is worse than no tile. Until that first grant (and in Safari /
  iOS, plain http) the window is reached from CW bar > PADDLE > MIDI...,
  which also says why there is no MIDI. Off until switched on:
  `localStorage wfMidiEnabled`, the map in `wfMidiMap`, knob options in
  `wfMidiOpts`; switched off, MIDI still lists the controllers but acts on
  no message.
- The map is a table, `[{type: 'cc'|'note', num, enc, action}]`, with
  CTR2-MIDI presets and MIDI learn. CTR2 (manual v2.01, channel 1): knob CC
  100/101 Home turn / push-turn (WheelA, 64 ± ticks, speed-sensitive ±1/10/50),
  102-107 the other knob modes (SliderA 0..127 by default); buttons NoteOn on
  release, 1-6 short / 11-16 long; paddle jack 20/21, extended paddle mode
  30/31 (straight key / PTT). **Extended BTN mode** puts buttons on 1-48 and
  moves the jack to 96-99 — hence the second preset, not one fixed table.
- Knob ticks go through `WfMidiTuner` (one `setFrequency` per 40 ms, each
  step from the last frequency sent while the readback trails): never send
  one `setFrequency` per tick from the page.
- A gate (paddle, key, PTT) is released on unplug, on disable and on a preset
  load, so a controller pulled mid-TX cannot leave the rig keyed.
- **The paddle is text entry, not keying.** Icom CI-V has no element-level
  key-down, so the iambic keyer in `cw-paddle.js` (mode A / B, swap) is heard
  through `cwSidetone` at once, its elements are decoded (character after a
  2-dot gap, word after 5; a pattern that is no character is sent as its
  longest known head, one extra element dropped (`......` -> 5) and more
  decoded as further characters (`..-.--` -> F M), so a slip never leaves
  a hole) and the text goes to `cwKeyer.sendText(text, {tone: false})` (the
  `onText` option of `WfCwPaddle`) **a word at a time**: the word and its
  space once the word space is decided, or ten characters of a run without
  one, so the rig's keyer sends it one word behind the fist. **Never hand it
  over a character at a time**: the rig keyed each letter at its own speed
  and ran dry waiting for the next, so the air carried the hand's gap plus
  the difference in the two letters' lengths (K then 1: eight dots more) and
  B copied "C Q DE K 1ABC K", "TEV" for TEST, with the paddle at the rig's
  own speed; a letter arriving as the keyer ran dry went out with no gap at
  all (found in civtop 2026-11-27, reproduced on the two-rig bench and on
  the IC-7300 2026-11-28: `tests/cw_rig_capture.mjs --paddle`, BK-IN OFF,
  keyed "C Q DE K 1* C K" and "TEST DE W 1AW 73 TU" the old way and every
  over exactly a word at a time; the real keyer runs letters together after
  running dry too). `stop()` drops the word not yet handed over. `tone: false`
  marks the units `noTone` so the text path never tones them a second time.
  Paddle input is ignored outside CW / CW-R; the first contact opens the CW
  bar.
  The radio's own sidetone (in the RX audio over USB) therefore trails the
  fist by a word: `WfCwRxMute` cuts the
  RX playback gain (`setRxPaddleMute`, `rxPlaybackGain()`) on the first
  element and restores it once the radio's keying (`cwKeyer` model end) plus
  the jitter buffer and 300 ms have passed, so only the browser tone is heard. Timing
  stays in `cw-paddle.js`, not in the pages (CW keyer rule).
- **PADDLE window** (`paddle-panel.js`, button at the end of the CW bar's
  CALL/QSO row; the CW header has no room left on a phone): the keyer
  options (iambic A / B, swap -- they moved here from the MIDI window,
  `wfMidiOpts` values carried over once into `wfPaddleOpts`) and the
  paddle's adapter. FUNC > MIDI stays the MIDI controller (knob, buttons,
  its paddle-jack notes). The **USB keyboard adapter** (VBand, Vail adapter
  in keyboard mode) is a keyboard whose paddle contacts are the left and
  right Ctrl keys (`KeyboardEvent.code` `ControlLeft` / `ControlRight`,
  LEARN for others; straight-key mode uses the left one). Keyboard events
  reach every browser, phones included, where Web MIDI does not. Opt-in
  (USB KEYS), because those are ordinary Ctrl keys: `WfKeyboardPaddle`
  listens on `window` in the capture phase, ignores key repeat, and while a
  contact is down in CW holds every other key back (no Ctrl+letter shortcut
  mid-character; the browser's own Ctrl+W / Ctrl+T on Windows and Linux
  cannot be held back by a page); a lost focus releases what is held. Every
  contact, MIDI or keyboard, goes through the page's `paddleContact()`, which
  lights the window's CHECK lamps in any mode and keys only in CW / CW-R.
- Tests: `tests/cw_paddle_sim.mjs` (decode at several speeds, A vs B squeeze,
  swap, jittery straight key, sidetone on the paddle, rig text a word at a
  time, and what a modelled rig keyer then puts on the air read back by its
  gaps), section 7 of `tests/cw_bench.mjs` (`--paddle` alone: paddle and
  straight key at 15 / 20 / 25 WPM against the rig at 20, B's received
  bursts read by their gaps must equal what A decoded), `tests/midi_sim.mjs` (encodings, presets, learn, hot-plug,
  tuner), `tests/paddle_input_sim.mjs` (keyboard adapter, settings, a CQ on
  the Ctrl keys), `tests/midi_browser.mjs` (Standalone on `?virtual=1` with a
  fake `requestMIDIAccess` and real key events; never a real radio).

### Contest keyer
The N1MM Logger+ Entry window with three keyers behind it: the rig's CW keyer
in CW / CW-R, a Piper voice in LSB / USB / AM / FM, AFSK through the RTTY
bar in RTTY, nothing in data (the panel says so). Both builds, browser-side; the server stores the
configuration and, per contest, a session and its log (next section).
**There is no FUNC tile**: the way in is the LOG window, see "Contest
sessions".
**In CW it is not a panel of its own** (the user's decision, 2026-12-06:
a separate window took the CW bar's slot and with it the decoder). While a
session is active and the rig is in CW / CW-R, `sync()` in
`contest-panel.mjs` moves `#contestBar` *inside* `#cwBar`
(`.contest-bar.docked`, `#cwBar.contest-state`, PADDLE moved into the
contest row and back): the decoder, tuning strip, WPM, BK-IN, TONE,
transcript and close button stay, and CSS takes out what the contest
replaces (macro grid, CALL / QSO row, `#cwInput` with CHR / WRD / LN, LOG
QSO, the bar's STOP). The CW bar therefore opens straight in the contest
layout, at page load too; nothing is focused under the start screen
(`startScreenUp`) or the LOG window (`modalUp`). `P.visible` then means
"the CW bar is visible" (a MutationObserver on its class); hidden under
FUNC / GAIN (`cwBarSuspended`) the keyer goes on, closed it stops. On
phone the same element stands alone at the bottom of `#scopeArea`, opened
from the CONTEST tag; a mode change in mid-contest carries it across
(`P.dockShown`, the state one 300 ms tick ago, since `updateMode` hides
the CW bar before the tick sees the new mode). `closeOtherModes('cw')`
leaves a docked panel alone (`contestKeyerDocked()`), `resizeCanvases()`
skips a docked `#contestBar` (it is counted with the CW bar), and
`focusCwInput()` hands the focus to `contestKeyerFocus()`.
**A decoded callsign pressed fills CALL** (`cw-decoder.js`: the contest
entry line's through `contestKeyerSetCall` while docked, the QSO field
otherwise). On `pointerdown`, not `click`: the text line is redrawn on
every decoder pass and a redraw between press and release leaves a click
with no span to land on. The pending tail is linked too, and a stroked
call (`W1AW/1`, `N2IC/P`, `callIn`); the call we are on the air with is
not (`ownCall`: the contest's while docked).
**One message editor.** `openMacroEditor({title, hint, text, upper,
defaultText, onSave, onClear, onClose})` in both `index.html` is
`#cwMacroEditor`, one key at a time, for the CW bar, the RTTY bar and the
contest keys. `defaultText` shows DEFAULT, which puts the key's stock
message back in the box (SAVE keeps it): the contest keys pass their line
of `DEFAULT_MC_*`, the RTTY bar its `DEFAULT_MACROS` slot, the CW bar
its line of `CW_DEFAULT_MACROS` (`macro-lines.js`, `cwDefaultMacroLine`). In the contest rows EDIT then a key (button
or F key), a right click or a long press opens it on that key of the set on
screen as one `Label,text` line (`editKey`; a voice message keeps its
case). SETUP (Alt+K) is the old editor window: voice, clips, options and a
whole set as `.mc` text (DEFAULT MESSAGES there restores the whole set).
**The regular CW bar's macros answer to the F keys**: slot n is Fn
(`data-fkey`, F1-F4 and F6-F10). Slot 5 is EDIT/SET, so **F5 stays the
browser's reload: a reload reflex must not put a message on the air**. The
handler (capture phase, `initCWHandlers`) acts only while the bar is up
outside the contest layout and the event's target is the bar or the body.
- **RTTY** (2026-12-08): `keyerForMode` says `rtty` in RTTY / RTTY-R and
  whenever the RTTY bar is open or suspended (AFSK keeps the rig on LSB).
  The rows dock in `#rttyBar` exactly as in the CW bar (`sync()` / `dockHost()`,
  `P.docked` is the host bar; `#rttyBar.contest-state` hides its CALL row,
  macro keys, compose row, LOG QSO and STOP; `closeOtherModes('rtty')` leaves
  them alone). A third message set, `rtty` (`DEFAULT_MC_RTTY`: the exchange
  twice, `!` in the S&P F2 only, since Run's Enter is F5 + F2), server
  `[Contest] RttyRun1..12` / `RttySP1..12`, an RTTY tab in SETUP. Expansion
  form `rtty`: text like CW but no cut numbers and no 5NN (an N would shift
  ITA2 for nothing), serials with three digits. It sends through
  `RttyPanel.contest` (`rtty-panel.js`): `send(text)` queues on the open
  channel (a CR LF first when it opens one) and resolves when the text's last
  character is in the audio, so a stack is one over; the channel ends 60 ms
  after the last message unless held (`{TX}`); the Ctrl+K box types into a
  held channel (`type`, `backspace`, `release` on Enter). A decoded call
  pressed in the RTTY text fills CALL (`pointerdown`, own call not linked).
  Catalogue: CQ WW RTTY (`stdx`: state from W/VE, `DX` logged and never
  sent, Cabrillo writes DX for a DX station via `rcvdFill`), CQ WPX RTTY,
  ARRL RTTY Roundup (`stser`: a state, or `#` for the DX side's serial;
  `sendsSerial()`). Test: `tests/contest_rtty_browser.mjs` (two Standalone
  virtual rigs, A works a QSO, B decodes it; the listening page is fed quiet
  noise between overs, since the virtual rig sends no audio on a quiet air
  and the decoder settles a character only with audio after it). Not yet
  proven on the air.
- `resources/web-shared/contest-keyer.mjs` is the behaviour, pure and tested
  under node (`tests/contest_keyer_sim.mjs` via `tests/test_contest_keyer.py`):
  two message stores in N1MM `.mc` text (`Label,text`, 12 Run then 12 S&P
  lines, positional like N1MM; `cw` = the N1MM generic CW file, `voice` =
  the spoken phrasing), macro expansion in two forms (`ctx.form`: `cw` =
  text for the rig's keyer, calls and numbers as written, `#` with leading
  zeros (three digits keyed, two spoken: "zero one") then cut numbers per `cutNumbers` none/T/TN/ATN, `{SENTRSTCUT}` =
  `5NN`, `~` dropped, `<` `>` warned; `voice` = phonetics: callsigns →
  NATO with a short pause after each digit and after the whole call
  ("Kilo one, Foxtrot Mike," — the letters flow, the digit lands, two calls
  in a row stay apart; `tidySpoken` collapses the commas), a call spoken a
  second time in the same message switches to the contest alternates
  (`ALT_PHONETICS`, the user's list: America Florida Germany Honolulu Italy
  Japan Kilowatt Mexico Ontario Portugal Radio United X-ray Yokohama
  Zanzibar, other letters stay NATO: "Kilowatt one, Florida Mexico"), digit
  groups digit by digit or natural, `[brackets]` spell a word,
  2–3 letter capitals spelled, the CW abbreviations of an N1MM file — `cq tu
  agn? nr? de 73` — spoken as a phone operator says them, English or Italian
  from the voice's language), the contest being worked (`setSession()`: the
  catalogue entry validates the received exchange for the ESM tables,
  `{EXCH}` is the session's sent fields (voice: field by field through
  `speakExchangeField`, **in phonetics**: a token of one to three letters
  or of letters and digits is spelled like a call, "ENY" = Echo November
  Yankee, "1D" = one Delta, never letter names and never a CW abbreviation,
  since AR, SK and DE are sections; a name is a word, K / KW is
  "Kilowatt"; `{GRID}` is in phonetics too), `{MYCALL}` its callsign, a contest
  without a report has empty `{SENTRST}` and no SNT / RCVD boxes), the
  **ESM tables** (Run: F1 / F5+F2 / F3+Log / F8 / F6 for dupes; S&P: F4 / F8
  / F2+Log, Big Gun option; the corrected call precedes F3 when the call
  changed after F5), stacking, `=` resend, `;` = F5+F2, `'` = F3+Log, repeat
  CQ (pauses while a call is typed), Alt+W wipe with undo, serial numbers
  reserved on first `#` and bumped on log (with the Call box empty `#` is the previous QSO's number, N1MM's rule, for the station just logged asking again: the exchange then trails the NR pill by one, on purpose), the Ctrl+K box (voice: each
  completed word goes out at once), `speedStep` = voice rate ±10/5 % or the
  rig's keyer ±2/1 WPM. `deps.keyer()` names the keyer for the rig's mode;
  the pump sends through `deps.cw` or `deps.tx` + `deps.synth`; a message
  queued for one keyer is dropped when the mode changes; 59 ↔ 599 defaults
  follow the mode unless typed. Every dependency is injected, nothing in it
  touches the DOM or audio.
- `contest-panel.mjs` / `contest-panel.css` are the Entry window
  (`#contestBar`, docked in the CW bar in CW and pinned to the bottom of
  `#scopeArea` on phone, see above), the keys (F1–F12, Shift shows and sends the other set,
  Alt+U Run/S&P, Ctrl+M ESM, Alt+R / Ctrl+R repeat, PgUp/PgDn speed, Ctrl+G
  cut numbers, Alt+K editor with CONTEST / CUT NUMBERS and a CW / VOICE
  message-set tab, Esc stops; Ctrl+W and F12 cannot be captured in Chromium,
  so Alt+Shift+W is the hard wipe and WIPE is a button), persistence and the
  two senders:
  - **CW**: `CwSender` wraps the page's `cwKeyer` (`WfCwKeyer`, the CW bar's
    instance, so its Icom dot table, 20-byte frames, sidetone and transcript
    are reused): `sendText(text + ' ')`, done when the model's clock reaches
    `base + nextTime`, Esc = `cut()`, `{TX}` = PTT held, WPM through
    `clampCwSpeed` + `setCWSpeed`. Ctrl+K keys every character as typed, like
    the CW bar's CHR mode. The rig keys itself (break-in), no PTT or mic.
  - **Voice**: `VoiceTx`, one persistent pacer worklet per transmission that
    posts tagged (`byte1 = 0x01`) 0x03 frames through `sendTxAudio`, keeps
    posting silence between stacked messages so the single-writer rule keeps
    the live mic muted, sends `enableMic true` first (mod input → USB/LAN, as
    TUNE and FT8 do), keys PTT after ~100 ms of buffered audio, 200 ms of
    lead silence, PTT off 300 ms after the last sample, `enableMic false`
    only if the mic was off. **The TX AudioContext must be born in a user
    gesture**: the host creates `digiTxCtx` only from the FT8/JS8/TUNE
    buttons, so the panel calls `initDigiTxCtx()` + `resume()` (`armTxCtx`)
    from every key press, pointerdown and on opening the window; a context created
    after the asynchronous synthesis stays suspended under Safari's autoplay
    policy and the pacer never runs (first bench on the IC-7300, 2026-10-24:
    mod input switched, not one frame). A watchdog stops a transmission that
    produces no chunk within 1.5 s and shows `AUDIO SUSPENDED` / `NO TX
    AUDIO`. Both register as `activeDigiTxHalt`, so Esc, the padlock and
    panel switches stop them. QSOs go through `addQsoLogEntry`, which carries
    `stx` / `srx` / `exch` for the ADIF export; dupes are same call + band +
    mode family (CW / phone / digital).
  - Breadcrumbs: the panel writes `clientLog` lines to the server log
    (`Web: client <ip> : contest: begin/end/warn ...`) so a phone or Mac on
    the LAN can be diagnosed from the log.
- `voice-tts.mjs` + `piper/`: Piper (VITS, ONNX) in a Worker on
  onnxruntime-web (single-threaded SIMD build — the page is not cross-origin
  isolated) with the piper-phonemize WASM (espeak-ng inside). The runtime is
  vendored (`tools/vendor-piper.sh`, pinned); voices are downloaded on first
  use from Hugging Face (`rhasspy/piper-voices`, overridable `voiceUrl`) and
  cached in Cache Storage. `synth(text, {rate})` returns Float32 at 12 kHz;
  a PCM cache makes repeats instant and the panel prewarms F1–F4.
  `noise` / `noiseW` override the voice's own (noiseW 0 = the same timing
  on every run). **The phonemizer is rebuilt every 40 calls** (`PHON_CALLS`,
  `newPhonemizer`) and once on a failure, then the call is retried: it is a
  `main()` program called again and again and died with "memory access out
  of bounds" after 100-200 phrases in one page (2026-12-06), which a contest
  with clips off would have reached.
- **Clips** (`contest-clips.mjs`, the CLIPS tab of SETUP): calls, reports
  and serials are spliced from one clip per letter word, like N1MM's letters
  files. The keyer marks them in the spoken form: `⁅K 1 F M⁆` is a spelled
  group, `⁅=K1FM|Kilo one, Foxtrot Mike,⁆` a **word clip** with what to say
  without it (`parseSpoken` -> `{tts}` / `{clips}` / `{word, tts}`,
  `assemble`; `plainSpoken` gives the fallback text). A word clip is a key of
  2-16 characters of `A-Z 0-9 /` (file `w_<WORD>`, `/` as `-`; at most 200 on
  the server, `kContestWordClips`), recorded or imported, never generated.
  The keyer is told the set (`setWordClips`, from the store's index) and
  emits the marker for the values of `*` / `{MYCALL}`, `!` / `{CALL}`, `#`,
  `{SENTRST}`, `{GRID}` and for every plain word of a message or of ad-lib
  text that equals one; case does not matter. **The server's clip index is
  keyed by file name** (`K_alt`, `stroke`, `w_K1FM`) and the page's by key
  (`K+`, `/`, `K1FM`): the server store translates (`clipKeyFromName` in
  `setIndex` / `adoptIndex`); before that the alternates and `/` always read
  as missing.
- **The clip bench** (`clip-bench.mjs`): one recorder above the tiles. The
  microphone is opened once per sitting (the page's `micStream` when it is
  live, else `acquireMic()`), one AudioContext serves capture and playback
  until the tab or the window is left, and RX is silent meanwhile
  (`setRxHold` in both `index.html`, a second flag in `rxPlaybackGain()`;
  the RX MUTED tag gives it back). The old recorder opened and closed the
  device on every press, which was the bumps. A take ends on a second press,
  0.7 s of silence after speech, or 6 s; the whole take is drawn with two
  handles (pointer, or S / E and the arrows), proposed by `autoTrim` (floor
  from the take's own quietest frames, speech = 30 ms above floor + 12 dB,
  so a click or steady receiver noise is not speech; the old cut at 40 dB
  under the peak found no silence with a receiver in the room). Space plays,
  Enter saves (5 ms fades at the cuts, `cutClip`), R records again; IMPORT
  takes a file; "SAVE goes to the next word" replaces RECORD ALL. Keys act
  only while the bench has focus.
- **Default letters are shipped, not generated**:
  `resources/web-shared/contest-letters/<name>.wav` (52 clips, 12 kHz, about
  0.9 MB, in `web.qrc` and `build-static.sh`), made once by
  `tools/build-contest-letters.py` with Kokoro-82M (Apache-2.0, voice
  `am_michael` at speed 1.3, model pinned by hash, downloaded to
  `~/.cache/wfweb-tests/kokoro`). `generateClip` fetches the file and stores
  it as the word's clip (`voice: letters-2`, `STOCK_LETTERS`: bump it when
  the set changes and every station's default clips are replaced; recorded
  clips never are). **Do not go back to making letters with the Piper
  voice**: a sentence-trained voice cannot say a word on its own. "Mike."
  came out in 170-335 ms and the operator heard "Life"; stretching it (the
  length is flat up to a knee of its own per word, then grows) and cutting
  it out of a carrier sentence were both tried and were no better (a local
  Whisper, `faster-whisper` small, read back 30 / 31 / 26 of the 52 words,
  45 of the Kokoro ones; it agreed with the operator's list of bad words,
  so it is a usable instrument for this, 2026-12-06). The letters are
  therefore in another voice than the free text, like an N1MM letters file.
  English only: another language (`P.keyer.lang`, from the voice name) has
  no shipped set and still gets the voice's own word.
- **Free text is spoken from shipped clips too** (same script and voice,
  `contest-letters/phrases.json`: `phrases` (the default messages' wording
  whole: `p_*.wav`), `words` (a contest vocabulary, `v_*.wav`), `ask` (a
  word ending a question, `q_*.wav`), `letters` (letter names for "C T",
  "Q S O": `l_*.wav`), `digits`). The splicer's `tts` callback asks
  `stockPhrase(text)` -> `phrasePlan(text, table)` first: a whole phrase is
  one clip, otherwise every word is its own clip (a run of single letters
  as letters, a lone `a` / `I` as the word, the last word of a question in
  its asking form, 150 ms at a comma, 250 at an end of sentence), and a
  piece with **any** word outside the vocabulary has no plan
  (`phraseMissing` / `spokenMissing` name the words). **One voice per
  station, strict** (the operator's decision, 2026-12-07: an edited message
  came out in the Piper voice, and two voices in one contest confuse the
  other end). `strict()` in `contest-panel.mjs` = clips on ("Speak from
  clips (one voice)", SETUP > CLIPS) and the shipped English set: the
  splicer's `tts` callback then never calls Piper, it throws `noClip` and
  the message is not sent (`NO CLIP: <WORD>` in the status, "speech failed"
  in the log); the key editor refuses such a message on SAVE and names the
  words (`onSave` returning a string keeps `#cwMacroEditor` open with it as
  the hint), SETUP's SAVE lists them, and the key is drawn `.nosay`. The
  ways out are the operator's: other wording, a word clip recorded for the
  word (ADD WORD), or clips off, where the Piper voice says everything,
  calls included, as one sentence. `warmVoice()` is the one place the voice
  is got ready: strict loads `phrases.json` and no Piper model at all.
  **Do not bring back a per-piece fall-back to Piper**. Another language
  has no shipped set and is the Piper voice's throughout. `phraseKey` ignores case, spacing,
  `, . ; : !` and a leading `?` (the end of a spelled call before it: "{MYCALL}?
  contest" left "? contest", which matched nothing). Speed 1.3 is the
  operator's choice (Whisper 49 / 52 on the letters at 1.3, 45 at 1.0). Some
  words alone come out clipped at 1.3 and use another speed or a "!"
  (`WORD_SPEED`, `SAY_WORD`); "are", "copied", "how", "the", "us", "thank"
  never read back right and are not in the vocabulary. Whisper on a lone
  short word is a noisy judge (homophones, function words): a miss is a
  word to listen to, not proof. **A change to `DEFAULT_MC_VOICE` needs its
  wording in `PHRASES`** (`contest_clips_sim.mjs` fails otherwise); after
  any regeneration bump `STOCK_LETTERS` and refresh the `contest-letters/`
  lines of `web.qrc` (`test_default_letter_clips_are_shipped` checks them).
  About 3.4 MB in all.
- **The model does not ask.** Whatever the punctuation or intonation mark,
  `am_michael` ends "Again?" 4 to 7 semitones below where it began, and on
  the air it was a statement (the operator, 2026-12-08). The generator
  therefore draws the rise itself (`rising()`: Praat overlap-add
  resynthesis through `praat-parselmouth`, the last 300 ms up to 1.8 times
  the median pitch) on the question phrases (`RISE_PHRASES`) and every
  `q_` word. `--only a,b` regenerates the named clips alone. The default
  voice messages ask with `again???`, `your number again???`, `your call
  again???` (F8-F10), each one shipped clip: **a default message's wording
  is a whole phrase clip, never spliced from words**. `phraseKey` folds
  `???` to `?`.
- **The speed control works on clips** (`timeStretch` in
  `contest-clips.mjs`: WSOLA, 30 ms frames, pitch kept; in `synthOnce` the
  one voice has the whole assembled message stretched, gaps included; next
  to a Piper voice only the clips and the gaps are, Piper takes the rate
  itself). Clips play as recorded at 100 %.
- Tests: `contest_clips_sim.mjs`, `contest_keyer_sim.mjs`,
  `clip_bench_browser.mjs` (Standalone virtual rig, Chromium's fake
  microphone: one mic session for four takes, RX held and restored, trim by
  keys, IMPORT, word clips on the air), all via `test_contest_keyer.py`;
  `test_contest_clips_server.py`; `voice_tts_smoke.mjs` (300 phonemize
  calls).
- Configuration (`voice: {run, sp}`, `cw: {run, sp}`, `cutNumbers`, `voiceName`, `voiceUrl`,
  `rate`, `esm`, `bigGun`, `workDupes`, `repeatMs`, `numbers`): server build
  in the settings file under `[Contest]`, pushed as `rigInfo.contestKeyer`,
  changed with `setContestKeyer` and broadcast as `contestKeyerChanged` (the
  page's `contestKeyerPersist` / `contestKeyerAdopt` hooks; a set that
  arrives before the module runs waits in `pendingContestKeyer`; twelve
  empty messages mean "never stored", the page keeps its defaults and pushes
  them); REST `GET/PUT /api/v1/contest/keyer`. Standalone: `localStorage
  wfContestKeyer`. The TX level is per browser (`wfContestTxLevel`).
- Never key the real radio from a test: the benches are the standalone
  virtual rig (CW through the virtual rig's keyer buffer, voice with
  `/voice-tts.mjs` stubbed or the real Piper) and the testrig server.
- **Shared Station**: the keyer's set is the operator's, changed as the
  contest goes, not station configuration like the CW macros: `setContestKeyer` and the REST writes (`/api/v1/contest/keyer`,
  `/contest/clips/`) are Tx level and need the seat; `setContestKeyer` is
  TX-inhibit exempt (it transmits nothing). `clientLog` is Control and
  seat-exempt, sent with `sendQuiet`, its text cleaned to one line. The
  page's automatic push of defaults goes through `contestKeyerPersist(cfg,
  auto)` -> `sendQuiet`. The panel asks before it keys: the voice path stops
  when `send({enableMic})` answers `false`, the CW path asks `sendRefused`
  (`txRefused`) before the keyer model runs; what only the server knows (TX
  inhibit, a closed band, the seat lost mid-message) comes back as `denied`
  / `seatLost`, which the page hands to `window.contestKeyerRefused()`.
  `{MYCALL}` is the session's callsign (an admin's to set), else
  `App.callsign.get()`, which under `--shared` is the on-air call. The voice key is **not** `digital: true`: it is speech, COMP and the
  rig's TX filter stay as the operator set them.

### Contest sessions: catalogue, own logs, contest callsign, the way in
Asked for on 2026-12-06 ("not even close to being ready to ship": eight
exchange *types* instead of contests, ARRL 160 impossible, QSOs into the
station log, no Cabrillo, no contest call, a FUNC tile every user saw).
- **A session is a contest being worked**: `{id, contest, title, callsign,
  sent {field: value}, serialNext, cabrillo {...}, created, count}` with a
  log of its own. At most one is **active**; `''` is the station log. Only
  the Entry window logs into the active session's log; FT8, the CW bar's LOG
  QSO and the top-bar LOG keep the station log. **Contest QSOs never go to
  the station log by themselves**: COPY TO STATION LOG (two presses) is the
  way (`/merge` on the server, `window.contestMergeStation` on Standalone,
  whose station log still keeps only its newest 500).
- **Catalogue** `resources/web-shared/contest-catalog.mjs`, data only:
  `FIELDS` (serial, cqzone, section, state, grid, power, name, check,
  precedence, fdclass...) each with a validator, a hint and a Cabrillo
  width, and `CONTESTS` (`sent` fields, `rcvd` as a list of alternatives for
  the two-sided contests, `rst: false` where no report is sent, `dupe`
  `band` | `band-mode` | `once`, `cabrillo` = the `CONTEST:` line, empty on
  the generic templates where the operator types it). `parseExchange`
  reads the one EXCH box (N1MM style, "123 A 72 CT"); ARRL 160's DX side is
  typed as section `DX`. **A new contest is one line there**; scoring and
  multipliers are not modelled. Some Cabrillo names are from memory and say
  so in the file. `contest-export.mjs` writes Cabrillo 3.0 and ADIF from a
  session and its QSOs, in the page, for both builds.
- **Store** `contest-store.mjs`, one interface, two backends (the SSTV
  gallery pattern): `createServerStore` (REST `/api/v1/contest/sessions`,
  `/active`, `.../log`, `/adif`, `/merge`; `qsoLogged` / `updateQso` /
  `deleteQso` with `contest: <id>`; `contestSessions`, `contestQsoAdded` /
  `Updated` / `Deleted` and `rigInfo.contestSessions` / `contestActive`
  routed by the page to `window.contestSessionsAdopt` /
  `contestSessionsMessage`) and `createIdbStore` (IndexedDB
  `wfweb-contest`, active id in `localStorage wfContestActive[.vN]`,
  BroadcastChannel). It keeps the active session's whole log and answers
  the dupe question by the catalogue's rule. Server: `<id>.json` +
  `<id>.adi` under `--contest-dir` / `ContestDir=` / `<data dir>/contests`
  (`scripts/testrig.sh` passes `.testrig/contest_<i>`), each log a second
  `Logbook`, opened on first use; `contestQsoAdd` stamps `stationCall` =
  the session's callsign and `contestId`, moves `serialNext` past the
  serial used; a removed session's files are renamed `.bak`. The keyer
  counts its serial locally and takes the store's value by `max()` (an echo
  on its way never takes a number back) unless the form set it
  (`setSession(s, {reset: true})`).
- **The way in** (`contest-log.mjs`, which owns the store; no markup in the
  pages, identical in both builds): the LOG window's header gets a log
  selector, `Station log` + the sessions + `New contest...`. Choosing a
  session makes it active: `#digiLogModal.contest-log-on` hides the station
  log's list and buttons and shows the contest's (rows with sent / received
  exchange, edit in place, two-press delete, CABRILLO, ADIF, COPY TO STATION
  LOG, EDIT CONTEST, ENTRY WINDOW). While a session is active, and only
  then, `#contestTag` (`CONTEST · <title>`, inside `#scopeTags`) opens the
  entry line (the CW bar in its contest layout, or the window on phone;
  the CW bar has no CONTEST button);
  `toggleContestBar()` with no session opens the LOG window instead;
  `?m=CONTEST` goes through it. The session form (`#contestSessionForm`):
  searchable contest list, name, callsign, one input per sent field, next
  serial, the Cabrillo header; the contest of a log with contacts cannot be
  changed. No `confirm()` / `prompt()` (the repeat-CQ interval is a row of
  the Entry window now).
- **Contest callsign**: the session's, used by the Entry window's keyer and
  the contest log only; MY CALL and the on-air call are untouched. Under
  `--shared` creating, editing, removing and merging a session is Admin
  (its callsign is station identity) and never needs the seat;
  `PUT /contest/active` and logging are Tx with the seat; QSOs carry the
  account (`operatorCall`, `userId`) and are changed by who logged them or
  an admin; a contest worked under a call that is not the station's is not
  forwarded to the remote logger. Audit: `contest-new` / `-edit` /
  `-remove` / `-open` / `-close` / `-merge`. **Contests are the accounts',
  never a visitor's** (`contestSees`): a visitor let in by the anonymous
  policy gets an empty session list in `rigInfo`, in `/radio/info` and from
  `GET /contest/sessions`, 403 `{need: "account"}` on a session, its log
  and its ADIF, and none of the `contestSessions` / `contestQso*`
  messages, which go out through `contestSend`, **never `sendJsonToAll`**.
  Until 2026-12-06 all of it went to every socket: the session with the
  entrant's name, address and e-mail for the Cabrillo header, and every
  contact, while the station log was already closed to visitors
  (`test_contests_are_not_for_visitors`, and the visitor page at the end
  of `contest_shared_browser.mjs`).
- Tests: `tests/contest_catalog_sim.mjs`, `contest_store_sim.mjs` (both
  stores, an in-memory IndexedDB), `contest_keyer_sim.mjs`,
  `contest_browser.mjs` (Standalone virtual rig; with `WFWEB_CONTEST_URL`
  the Server page on the IC-7300 mock) via `tests/test_contest_keyer.py`
  and `tests/test_contest_sessions_server.py`; the shared-mode rules in
  `tests/test_shared_logbook.py::test_contest_session_under_shared`.
  **Not tested in a browser under `--shared`** (the page hides the admin
  entries by `body.access-admin`), and the voice path has not been re-run
  with the real Piper since October.

### Shared station callsign
- One callsign in the gear dialog feeds CW, FT8/FT4, JS8, FreeDV Reporter, APRS, and
  the AX.25 link. Do not add per-mode callsigns — the shared one is intentional.
- `App.callsign.normalize()` keeps `/` (both forks): `F/K1FM` and `W1ABC/P`
  are callsigns. Only the export file name strips it.
- Shared Station exception: under `--shared` that one callsign is the
  *on-air* call, which follows the seat (the holder's own callsign when
  their account is set to `own`, else the station call). The pages adopt
  it from `stationChanged` / `rigInfo` and only an admin edits the station
  call. See "Callsigns and the log" in the Shared Station section.

---

## JS8 Architecture

### Browser-side, both builds
- JS8 is entirely browser-side, like FT8 — there is **no C++ server component**.
  The codec is a WASM module (`resources/web-standalone/wasm/js8.{mjs,wasm}`,
  source vendored under `resources/js8-src/`, built by `tools/build-js8-wasm.sh`).
- The panel and codec bridge live in `resources/web-shared/` (`js8-panel.mjs`,
  `js8.mjs`, `js8-panel.css`), so both the server and standalone SPAs load them.
  The server build reaches `wasm/js8.*` through a `web.qrc` alias; the standalone
  build gets it via `tools/build-static.sh`'s `web-shared/` copy step.

### Codec bridge (`js8.mjs`)
- `js8Init()` → wasm module; `encode()` → 79 tones; `newDecoder()` → push samples,
  drain decodes; `synthesize(tones)` → Float32 @ 12 kHz continuous-phase 8-FSK
  (phase accumulator MUST stay continuous across symbols or sync fails).
- Submodes mirror `JS8_Include/commons.h` and JS8Call 3.0.0 labels:
  Slow (30 s) / Normal (15 s) / Fast (10 s) / JS8 40 (6 s) / JS8 60 (4 s).

### Panel (`js8-panel.mjs`)
- Owns the full panel: markup (template literal), RX decoder loop, TX queue, CMD
  palette, QSO tab manager, group/@ALLCALL channels, HB scheduler, auto-replies,
  relay forwarding, and ADIF logging to the shared log.
- It's an **overlay peer of the FT8 DIGI bar** — opening one closes the other via
  `closeOtherModes('js8')`.
- **RX**: taps `int16` chunks via `window._js8ProcessAudioChunk`, which the host's
  audio path calls. **TX**: routes through `streamDigiAudio(...)` — the same sink
  FT8 uses (WebSocket on server, Web Serial on standalone).
- Reads host helpers off the page: `send`, `streamDigiAudio`, `haltDigiTx`,
  `initDigiTxCtx`, `startDigiTune`/`stopDigiTune`, `wfBuf`/`drawWfCanvas`,
  `closeOtherModes`. Everything else stays local to the module.

---

## Windows launcher (`launcher/`)

`wfweb-launcher.exe` is a **separate** Qt Widgets exe shipped in the Windows
zip. The server stays CLI-only: nothing under `src/`, `include/` or
`wfweb.pro` is involved, and the launcher includes only `wfweb_version.h`.
It composes the same flags a user would type and supervises `wfweb.exe` as a
child. The contract it relies on, all verified against the server source:
- **Flags model.** Fields live in `QSettings("wfweb", "launcher")` and become
  CLI flags on every start (`LaunchConfig::toArguments`). The server never
  persists CLI overrides, so its own settings are untouched.
- **Server options dialog** (#173, `launcher/src/optionsdialog.cpp`): the
  main window keeps the rig connection, web port and name tag; "Server
  options…" opens a tabbed dialog for the rest of `wfweb --help` (settings
  file, `-d`, audio system, LAN ports, `--cert/--key`, rigctld, the data
  folders, Shared Station, remote log, extra arguments) with a live preview
  of the command line. It edits a copy of `LaunchConfig`; everything that
  decides (flags, `problems()` / `optionProblems()`, `optionSummary()`,
  `resetServerOptions()`, `displayLine()` with the LAN password masked)
  is in `launchconfig.cpp` and unit-tested, the dialog only moves values.
  Options the server's settings also hold are `Tri` (`FromSettings` adds
  no flag). `-d` goes ahead of `-l`: the server takes the argument after
  `-d` as its file unless it starts with a dash. `--shared-reset-admin` is
  `sharedResetAdminOnce`: one start, never saved or loaded. **A new server
  flag gets a field there and a row in `launcher/README.md`'s table**; not
  offered: `--no-web` (the launcher waits on the web server) and `-b`.
  `LogEvent::SetupCode` repeats the Shared Station setup code in the pane.
  Built with MSVC (no warning) and run on Windows 11 (2026-12-26), the
  window driven through UI Automation at 200 % and at 100 % scaling: the
  seven tabs without a scrolling tab bar, the three Browse pickers, the
  preview with the LAN password masked, a certificate without its key
  refused with the Web tab brought up, Restore Defaults, the choices kept
  over a relaunch and the admin reset not; a start with `--rigctld-port`,
  `-n`, `--shared --shared-dir` reached `wfweb.exe`, the setup code came
  back as a launcher line, `--shared-reset-admin` went out on one start
  only, Stop was clean. Four faults found there and fixed: Restore Defaults
  reset only up to the first control that changed (**`toForm()` sets
  `m_filling`, and the controls' change handler does nothing while it is
  set**: it read the half-filled form back into the configuration); a
  Shared Station that refuses visitors answers the readiness probe with 401,
  so the launcher said "no answer on port" with the page working (see "Up
  via REST"); the notes under the fields stood in rows of four lines' height
  (`NoteLabel`: a word-wrapped QLabel's size hint is made before it knows
  its width); and `launcher.pro` now passes `/utf-8`, without which MSVC
  turned a dash or an ellipsis inside a `QStringLiteral` into three wrong
  characters (the serial port list, the status line). Not seen: the
  "ADMIN RECOVERY" line (no administrator existed), a real certificate, a
  radio connected; the preview wraps at hyphens (`--lan-` / `pass`).
- **Stop = `q` on stdin.** The keyboard thread (`src/keyboard.cpp`) reads
  stdin even on a pipe; `q` runs the full teardown. Closing stdin does *not*
  quit; `kill()` skips teardown. The launcher writes `q`, waits 10 s, then kills.
- **Log via the `-l` file, not stdout.** stdout is block-buffered on a pipe;
  the log file is flushed per line (`messageHandler`, `src/main.cpp`), format
  `yyyy-MM-dd hh:mm:ss.zzz LVL category: msg`. stdout/stderr go to the null
  device. `LogParser::classify` matches exact server strings — if you reword a
  listening / serial / LAN log line, update the parser and `tests/launcher_test.cpp`.
- **Up via REST.** A bind failure does not exit the server, so readiness is
  `GET /api/v1/radio/info` on `webPort+1` (HTTPS mode) or `webPort` (plain
  HTTP fallback); whichever answers fixes the browser scheme. Under
  `--shared` with visitors refused the answer is 401 and a JSON `error`:
  `StatusPoller` takes that for "up" too and emits `loginRequired()` in
  place of `status()` (the rig's state is for accounts).
- **Windows only, under `#ifdef Q_OS_WIN`:** `CREATE_NO_WINDOW` for the child
  and a Job Object with kill-on-close, so the server dies with the launcher.
- **Port conflicts** (`launcher/src/portowner.cpp`): the refusal dialog names the
  process listening on the web port (`GetExtendedTcpTable`, image name, command
  line read from its PEB) and offers to stop it only when it is `wfweb.exe`,
  with a warning for `--lan` instances. Never automatic, never for other programs.
- Built by `build.bat` and the Windows CI job only; the pure helpers are
  tested on Linux CI through `tests/test_cpp_units.py`. Dialog-showing paths
  must run inside the event loop (`--start` is deferred with a 0 ms timer).

## Tests: what runs on macOS

The macOS job packages first and then tests **the packaged copy**
(`WFWEB_BIN`, read by `tests/conftest.py`) with a short list in `build.yml`:
version, packet self-test, the digital voice interop on files, a serial and a
LAN rig, the TLS proxy. The whole suite ran there until v0.9.9 and kept
failing releases on the shared runner's timing, not on wfweb (the owner's
decision, 2026-12-28). **Add only what is particular to a Mac, and nothing
that depends on exact timing**; the rest is Linux's.

## Tests: never the operator's own settings

A server under test gets a `HOME` of its own, but settings, log and caches
follow `XDG_CONFIG_HOME` / `XDG_DATA_HOME` / `XDG_CACHE_HOME` where a desktop
sets them: a reporter test wrote its callsign into the operator's
`wfweb.conf` (2027-01-01). `tests/conftest.py` drops the three. Anything that
starts a server without conftest (the bench, a script) must set them itself.

## Tests: WebSocket clients are capped at TLS 1.2

Every test that opens a WebSocket with the `websockets` sync client takes its
TLS context from `ws_tls_context()` in `tests/conftest.py` (`_WS_TLS` in the
standalone `fuzz_webserver.py`). That client reads on its own thread while
the caller writes; under TLS 1.3 the server's session tickets put the reader
inside the SSL object as the upgrade request is written, and the request is
lost: "WSS upgrade unanswered for 10 s" or "did not receive a valid HTTP
response" with a server that never saw it (36 of 2000 connects on Linux, 0
capped; about one test per run on the macOS runner, 2026-11-16, first chased
in `tlsproxy.cpp`). **A context of your own brings the flake back.** The REST
tests (`requests`) still cover TLS 1.3. `wfweb_diagnosis()` in conftest adds
the server's state to a stall that is the server's (thread stacks on macOS).

`servermain::receiveRigCaps` starts polling once per connection on
`RIGCONFIG::pollingStarted`, **not** `rigAvailable`: the rig server's
`receiveRigCaps` sets that one from the same signal on its own thread, and
when it ran first a `--no-web` server never polled its rig
(`test_rig_server_meters.py`, twice in some thirty CI job runs).

**The commander's `rigCaps` is read from every thread with no lock**
(main, web, queue, pty) through the pointer `rigCapsUpdated` hands out.
Hold it as `const rigCapabilities *` (the compiler then picks the
non-detaching overloads), never copy the struct or pass it by value
(`haveRigID` / `discoveredRigID` take a const reference), and look up in the
commander with `constFind` / `value`. The rig thread's by-value
`emit haveRigID(rigCaps)` made `commands` shared for a moment, the web
thread's `rigCaps->commands[funcKeySpeed]` (cwSpeedRange) detached it and
freed the old data while the main thread's `initPeriodicPolling()` walked it:
SIGSEGV 2 s after start on the bench, once (2026-11-22, read off the core).

**`~webServer` takes the browsers' sockets off its slots before it deletes
them** (`c->disconnect(this)`): a `QWebSocket`'s destructor closes the
socket and emits `disconnected`, and `onWsDisconnected` -> `seatOnDisconnect`
-> `applyOnAirCall` reached the RADE processor, deleted a few lines up when
its thread finished (`deleteLater` on `QThread::finished` runs inside
`wait()`; the pointers are now nulled there). Every stop of a `--shared`
server with a browser connected died with SIGSEGV (three cores, 2026-11-18
and 2026-11-22; `tests/test_shutdown_clients.py`). Nothing in the destructor
may call back into the server's own slots.

**`~servermain` stops the rig server's thread before it deletes the
`RIGCONFIG`s**: `icomServer` keeps its clients' audio threads in them. The
other way round every rig server (`--no-web`) stopped with a client still
connected aborted ("QThread: Destroyed while thread is still running",
2026-12-26; `test_set_powerstat_through_a_rig_server` stops the server first
and checks its exit code). **On macOS `audioHandlerBase::init` opens one
device at a time in the whole process**: Qt 5's CoreAudio plugin corrupts the
heap when a rig's input and output are opened from their two threads at once
(the rig server died in 3 of 15 runs as a client connected; 0 in 161 with
both fixes).

## Workflow Rules

### 1. Plan First
- Enter plan mode for ANY non-trivial task (3+ steps or architectural decisions)
- If something goes sideways, STOP and re-plan immediately
- Write detailed specs upfront to reduce ambiguity

### 2. Subagent Strategy
- Use subagents liberally to keep main context window clean
- Offload research, exploration, and parallel analysis to subagents
- One task per subagent for focused execution

### 3. Self-Improvement Loop
- After ANY correction from the user: update `tasks/lessons.md` with the pattern
- Write rules for yourself that prevent the same mistake

### 4. Verification Before Done
- Never mark a task complete without proving it works
- Run the build to verify changes compile
- Ask: "Would a staff engineer approve this?"

### 5. Demand Elegance (Balanced)
- For non-trivial changes: pause and ask "is there a more elegant way?"
- Skip this for simple, obvious fixes - don't over-engineer

### 6. Autonomous Bug Fixing
- When given a bug report: just fix it. Don't ask for hand-holding
- Point at logs, errors, failing tests - then resolve them

---

## Core Principles
- **Simplicity First**: Make every change as simple as possible. Impact minimal code
- **No Laziness**: Find root causes. No temporary fixes. Senior developer standards

---

## Release Process
- When bumping the version, always update the CHANGELOG before committing
- Add a new section at the top of the CHANGELOG with the version and date
- Summarize commits since the last release into user-facing categories
- Check existing tags (`git tag -l`) to find the next available version number
- The version is set in `include/wfweb_version.h` (look for `#define WFWEB_VERSION "X.Y.Z"`).
  It moved out of `wfweb.pro` so Make's header-dependency tracking rebuilds every
  object that bakes in the version string (see the v0.7.1 reporter-version bug).
- **A build that is not the tagged release says so.** `wfwebVersion()`
  (`include/buildinfo.h`) is `0.9.5` only when HEAD is the commit tagged
  `v0.9.5` (or CI runs on a `v*` tag); any other build is
  `0.9.5+dev.<short sha>` locally and `0.9.5+dev.<date>.<sha>` from GitHub,
  the string the package file is named with. It is what `--version`, the
  console page, the page footer (`rigInfo.version`), the reporters and the
  launcher title show. `WFWEB_VERSION` stays the bare number for the `/models`
  ETag (else every dev commit re-downloads the CW model) and the WSJT-X
  heartbeat (the commit goes in its `revision` field). The rules are in
  `tools/build-id.sh`: `WFWEB_BUILD_ID` in the environment (`release`, or an
  id) overrides the detection, which is how `build.yml`, `docker.yml` (the
  context has no `.git`) and `pages.yml` (master = release: Pages publishes
  before the tag exists) name their builds; no git at all = the bare version.
  `buildid.pri` (included by `wfweb.pro` and `launcher.pro`) writes
  `wfweb_build.h` into the build directory at qmake time and refreshes it on
  every `make`, touching it only when the id changed; `src/buildinfo.cpp`
  alone includes it, so a commit recompiles one file. Windows has no shell
  under nmake: the same rules in qmake, at qmake time only.
  `tools/build-static.sh` puts the same string in the Standalone footer.
  **Do not bring back a `-D` for the commit or the id** (the old `GITSHORT`
  went stale until `main.cpp` happened to recompile). Test:
  `tests/test_build_id.py`.
