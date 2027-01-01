# wfweb

**Control your Icom radio from any browser — phone, tablet, or desktop.**

wfweb turns your transceiver into a web-accessible station. Waterfall, SSB, CW decoding, RTTY, JTTY keyboard QSOs, SSTV pictures, FT8/FT4, JS8 messaging, a contest keyer for CW, phone and RTTY, digital voice ([RADE V2](https://freedv.org/), Mondrian, NORA, PACE), and AX.25 packet (APRS, connected QSOs, file transfer) — all in the browser, no client software required.

More than one person at the station? **[Shared Station](#shared-station--accounts-access-levels-and-one-operators-seat)** (`--shared`) adds accounts, access levels, a single operator's seat with a schedule, and an audit log of who transmitted.

This README is the overview. The **[wiki](https://github.com/adecarolis/wfweb/wiki)** is the manual: installation, which rigs are known to work, the radio menus that matter, troubleshooting, and a page per mode.

![SSB mode](ssb.png)

**SSB** — spectrum scope and waterfall, with the browser's own microphone keying the rig.

![FT8 digital mode panel](ft8.png)

**FT8 / FT4** — decode, call and log without leaving the page; every decode is marked on the waterfall and tagged with its DXCC entity, with stars for new ones.

![JS8 messenger panel](js8.png)

**JS8** — keyboard-to-keyboard messaging, with stations heard and their signal reports, a tab per QSO, and submodes from Slow down to JS8 60.

![CW mode with decoder](cw.png)

**CW** — built-in decoder and keyer, ten labelled macro keys on F1-F10, break-in, a paddle through a MIDI controller or USB keyboard adapter, and one-click QSO logging.

![RTTY bar — a station decoded, with the macros and the passband tuning strip](rtty.png)

**RTTY** — a neural decoder with a passband waterfall and one-click auto-tune; type-ahead AFSK transmit through the rig's data input, with macros.

![JTTY bar — a contact under way, our own over going out character by character](jtty.png)

**JTTY** — the keyboard mode of WSJT-X 3.2 and later: every station in the passband decoded at once, type-ahead transmit, macro keys.

![Contest entry line in the CW bar — CQ WW CW, a caller copied by the decoder and entered](contest.png)

**Contesting** — an N1MM-style entry line for CW, phone and RTTY: function-key messages, Enter sends message, a voice keyer, a log per contest and Cabrillo export.

![SSTV panel — a Martin 2 picture received, a Scottie 2 picture with a text overlay ready to send](sstv.png)

**SSTV** — receive and send pictures in 18 modes, with a camera or file as the source, a text overlay, and a gallery every device sees.

![Digital voice — RADE V2 locked on a station, with its callsign, SNR and the receiver in use](voice.png)

**Digital voice** — RADE V2 (FreeDV), Mondrian, NORA and PACE: neural speech in an SSB channel, with the other station's callsign sent along.

![AX.25 packet — connected session with a BBS, YAPP file transfer available](packet.png)

**Packet** — AX.25 connected mode at 300, 1200 and 9600 baud: BBS sessions, frame monitor, and YAPP file transfer.

![APRS station map — live positions decoded from received beacons](aprs.png)

**APRS** — received beacons plotted live on the map, drawn with the real APRS symbol set.

---

## What wfweb adds over wfview

wfweb is a fork of [wfview](https://gitlab.com/eliggett/wfview), the outstanding open-source front-end for Icom, Kenwood, and Yaesu transceivers by Elliott H. Liggett W6EL, Phil E. Taylor M0VSE, and contributors.

wfweb keeps wfview's radio engine and replaces the desktop GUI with a built-in web interface:

| Feature | wfview | wfweb |
|---|:---:|:---:|
| Desktop GUI (Qt) | ✓ | — |
| Full radio control (CI-V, LAN) | ✓ | ✓ |
| Waterfall display | ✓ | ✓ |
| Audio over LAN | ✓ | ✓ |
| Built-in HTTP/WebSocket server | — | ✓ |
| Browser-based remote control | — | ✓ |
| Browser RX audio streaming | — | ✓ |
| Browser TX audio (mic to rig) | — | ✓ |
| CW decoder (DeepCW neural model in-browser; ggmorse fallback) | — | ✓ |
| RTTY decoder (DeepRTTY neural model in-browser; classic FSK fallback) + AFSK keying | — | ✓ |
| JTTY (WSJT-X's keyboard mode in-browser: the whole passband decoded, type-ahead transmit, macros) | — | ✓ |
| SSTV (18 modes in-browser, picture gallery shared across devices) | — | ✓ |
| CW paddle input (MIDI controller or USB keyboard adapter) | — | ✓ |
| MIDI controller (CTR2-MIDI presets, MIDI learn) | — | ✓ |
| FT8/FT4 DIGI panel (full QSO) | — | ✓ |
| Contest keyer (N1MM-style entry line for CW, phone and RTTY; a log per contest, Cabrillo export) | — | ✓ |
| JS8 messenger (chat-style, QSO tabs) | — | ✓ |
| Digital voice: FreeDV RADE V2, Mondrian, Mondrian Lite, NORA V1, NORA V2, PACE V1 | — | ✓ |
| AX.25 packet — 300/1200/9600, APRS, terminal, YAPP | — | ✓ |
| Server-side ADIF logbook, remote logging (GridTracker, JTAlert, Log4OM…) | — | ✓ |
| Recording — MP3 audio, or video of the waterfall with frequency and settings | — | ✓ |
| Mobile-responsive UI, touch key lock and latching PTT | — | ✓ |
| Shared Station: accounts, access levels, one operator's seat, reservations, audit log | — | ✓ |
| Headless / no-display operation | — | ✓ |

---

## Getting started

wfweb ships in two flavours. Both run in the browser; they differ in what drives the rig.

- **Standalone** — a pure-browser build that controls the rig directly over Web Serial. No server process at all. Easiest if you have a USB Icom and a Chromium-family browser.
- **Server** — the native binary. Connects to the rig over USB or LAN and serves the UI to any browser.

| | Standalone | Server |
|---|:---:|:---:|
| USB-attached rig | ✓ (Icom) | ✓ |
| LAN-attached rig | — | ✓ |
| Browser | Chromium-family only | any |
| Headless / multi-user / unattended | — | ✓ |
| FT8/FT4, JS8, CW, RTTY, JTTY, SSTV, AX.25 packet | ✓ | ✓ |
| Contest keyer and contest logs | ✓ | ✓ |
| Digital voice (RADE V2, Mondrian, NORA, PACE) | ✓ | ✓ |
| PSK Reporter / FreeDV Reporter / hamdv.rfcake.com spotting | — | ✓ |
| Accounts and access control (Shared Station) | — | ✓ |

### Standalone — no install, no server

1. Plug your Icom into your computer via USB.
2. Open **[https://wfweb.k1fm.us](https://wfweb.k1fm.us)** in Chrome, Edge, or another Chromium-family browser (Brave, Arc, Opera).
3. Press **PAIR USB RIG** on the start screen and pick the rig's USB serial port from the browser's picker. wfweb auto-probes baud rates and identifies the rig from its CI-V address.

Frequency, mode, filter, audio, FT8/FT4, JS8, CW, RTTY, JTTY, SSTV, the contest keyer, AX.25 packet, and digital voice (RADE V2, Mondrian, NORA, PACE) all run in the browser. On later visits the button reads **CLICK TO START** and reconnects to the same port — no picker on return.

If you'd rather not depend on a third-party host, build the static bundle yourself and serve it from any HTTPS site — see [Self-hosting Standalone](#self-hosting-standalone) below.

**Limitations.** USB Icom rigs only, and Chromium-family browsers only (no Firefox, no Safari). See the table above for the features that need the Server build.

### Server — three ways to run it

1. [**Native build, USB radio**](#1-native-build--usb-radio) — any supported Icom connected by USB cable (most common)
2. [**Native build, LAN radio**](#2-native-build--lan-radio) — radios with built-in Ethernet (e.g. IC-7300 Mk2, IC-9700) or a LAN accessory
3. [**Docker**](#3-docker) — zero-install, multi-arch image for either USB or LAN radios

In every case, once wfweb is running you open `https://<host>:8080` in your browser and accept the self-signed certificate warning.

> **Who can reach that port can transmit.** Out of the box the page has no login, which is right for a home LAN and nowhere else. For a station reached by other people, start the server with `--shared` — see [Shared Station](#shared-station--accounts-access-levels-and-one-operators-seat). Either way, keep wfweb on your local network or behind a VPN: do not forward its ports to the internet.

### 1. Native build — USB radio

Download a pre-built binary from [GitHub Releases](../../releases) for your platform (see [Downloads](#downloads) — on Linux, a `.deb` for Debian/Ubuntu or an `.AppImage` for any other distro), plug in your radio, and run:

```bash
./wfweb
```

With the AppImage, make it executable first and run the file itself:

```bash
chmod +x wfweb_*.AppImage
./wfweb_*.AppImage
```

That's it — any supported Icom (IC-7300, IC-7300 Mk2, IC-7610, IC-705, IC-9700, IC-7100, IC-7410) is auto-detected over USB at its default CI-V address.

If you've changed your radio's CI-V address to something non-standard, pass it explicitly:

```bash
./wfweb --civ 0x94   # hex (as shown on the radio), or decimal (148)
```

### 2. Native build — LAN radio

For Icoms with a built-in Ethernet port (IC-7300 Mk2, IC-9700, IC-7610, …) or a LAN accessory, specify the IP and credentials on the command line:

```bash
./wfweb --lan 192.168.1.100 --lan-user admin --lan-pass secret
```

Replace the IP and credentials with your radio's settings. If your radio uses a non-default CI-V address, add `--civ 0x<addr>`.

### 3. Docker

No build, no dependencies. The image `k1fm/wfweb` is multi-arch (`linux/amd64` and `linux/arm64`) — it runs on x86 servers, Raspberry Pi, and everything in between.

Always mount a volume at `/data`: it holds your settings, the TLS certificate, the QSO logbook, the contest logs, the SSTV gallery and, with `--shared`, the accounts and the audit log. Without one, all of that disappears with the container (wfweb warns about it in its log and in the web UI's log panel).

**LAN radio (e.g. IC-7300 Mk2 via Ethernet):**

```bash
docker run --rm -it \
  -v wfweb-data:/data \
  -p 8080:8080 -p 8081:8081 \
  k1fm/wfweb --lan 192.168.1.100 --lan-user admin --lan-pass secret
```

To keep a container (re)start from grabbing the radio — handy when other
clients share the rig — add `-e WFWEB_NO_AUTOCONNECT=1` (or the
`--no-autoconnect` flag): wfweb starts with the LAN session closed and you
connect on demand with the web UI's **Reconnect** button.

**USB radio** (share the serial device and sound subsystem with the container):

```bash
docker run --rm -it \
  -v wfweb-data:/data \
  --device /dev/ttyUSB0 \
  --device /dev/snd --group-add audio \
  -p 8080:8080 -p 8081:8081 \
  k1fm/wfweb
```

> **Upgrading from v0.9.0 or earlier?** Settings used to live at `/root/.config/wfweb/wfweb.conf`. If you mounted a volume there, copy the file to `/data/wfweb/wfweb.conf` in the new volume (or re-enter your settings in the web UI once). See [DOCKER.md](DOCKER.md) for details.

See [Docker details](#docker-details) below for USB audio, custom serial ports, and building the image locally.

---

## Downloads

Pre-built binaries are published on [GitHub Releases](../../releases):

| Platform | Package | Distro |
|---|---|---|
| **Linux x86_64** | `.deb` (ubuntu2404) | Ubuntu 24.04 Noble |
| **Linux x86_64** | `.deb` (debian12) | Debian 12 Bookworm |
| **Linux x86_64** | `.deb` (debian13) | Debian 13 Trixie |
| **Linux ARM64 / Raspberry Pi** | `.deb` (ubuntu2404) | Ubuntu 24.04 Noble |
| **Linux ARM64 / Raspberry Pi** | `.deb` (debian12) | Raspberry Pi OS Bookworm / Debian 12 |
| **Linux ARM64 / Raspberry Pi** | `.deb` (debian13) | Raspberry Pi OS Trixie / Debian 13 |
| **Linux x86_64** | `.AppImage` | Any distro with glibc 2.36 or newer (Debian 12+, Ubuntu 24.04+, Fedora 37+, Arch, openSUSE...) |
| **Linux ARM64 / Raspberry Pi** | `.AppImage` | Any 64-bit distro with glibc 2.36 or newer |
| **macOS** | zip | Apple Silicon |
| **Windows** | zip | x86_64 |

> **Which `.deb` do I need?** The tag in the filename tells you:
> **ubuntu2404** for Ubuntu 24.04,
> **debian12** for Debian 12 Bookworm and Raspberry Pi OS Bookworm,
> **debian13** for Debian 13 Trixie and Raspberry Pi OS Trixie.
> Each is built natively on its target distro so the library dependencies match.

> **Not on Debian or Ubuntu?** Use the `.AppImage`: `chmod +x` it and run it. It
> bundles Qt, RADE and everything else above glibc. The host only needs
> glibc 2.36 or newer, the ALSA library (`libasound2`) and OpenSSL 3 (library
> plus the `openssl` command, used to create the certificate on first start).
> If it complains about FUSE, run it with `--appimage-extract-and-run`. To start
> it at boot, point a systemd unit's `ExecStart` at the file (see
> `systemd/README`).

> **Windows:** unzip and run `wfweb-launcher.exe`. It is a small window that
> picks the serial port or LAN rig, the audio device and the web port, starts
> `wfweb.exe` with the matching command-line flags, shows its log and opens the
> browser once the server answers. Its Server options dialog covers the rest
> (rigctld, Shared Station, remote logging, certificate, data folders), saved
> and applied on every start. `wfweb.exe` itself is unchanged: run it
> from a console with the flags below whenever you prefer. Details in
> [`launcher/README.md`](launcher/README.md).

> **macOS:** unzip, then in Terminal run `./wfweb` from the unzipped folder
> (with the flags below). It needs no Homebrew: Qt, OpenSSL and the other
> libraries ship in its `lib/` folder. The build is not signed with an Apple
> Developer ID, so macOS blocks the files of a downloaded copy ("cannot be
> opened", or `library load disallowed by system policy`). Clear the download
> flag on the folder once before the first start:
>
> ```bash
> xattr -dr com.apple.quarantine ~/Downloads/wfweb-macos-arm64
> ```

---

## Digital voice — RADE V2, Mondrian, NORA and PACE

wfweb has [FreeDV](https://freedv.org/) digital voice built in: press **DIGI VOICE** in the MODE grid, key up, and talk — no additional software on the client side. The mode is **RADE V2** (Radio Autoencoder), the mode of FreeDV 3.x: a neural speech codec and modem that puts good-quality voice in an SSB channel. wfweb uses FreeDV's own C library ([rade_c](https://github.com/freedv/rade_c)), so it works FreeDV 3.x stations and they work it.

On the Server build the modem runs **server-side**: the server encodes and decodes the modem signal in real time, so browser clients send and receive normal speech audio while the radio transmits and receives RADE over SSB. Standalone runs the same modem in the browser (WebAssembly).

```
RX:  Radio (modem signal) → RADE V2 decode → speech audio → browser
TX:  Browser (speech) → RADE V2 encode → modem signal → radio (SSB)
```

- **Tuning.** RADE V2 follows a signal that is within about 30 Hz of your dial, further with the RADE2-RX receiver. With the original receiver, while it cannot lock, the indicator says which way to tune (`TUNE UP ▲` / `TUNE DOWN ▼`), and with digital voice on a click or drag on the scope moves in 10 Hz steps.
- **Receiver.** RADE V2 can be heard with two receivers: **RADE2-RX**, by Pieter Ibelings N4IP ([RADE2-RX](https://github.com/ibelinp/RADE2-RX)), which is the default, locks further off frequency and on weaker signals; **ORIGINAL**, FreeDV's own, takes a third to a fifth of the processor. The indicator shows the one in use after the mode's name, and a press on it goes to the other. It changes while you listen, so you can compare them on the same station (pressed while you transmit, it changes when you let go of the key). It is only a matter of how you hear: what you transmit is the same, and the other station need not know. On the Server build the modem is one for everybody, so the choice is the station's and every browser shows it; Standalone remembers it in the browser and downloads RADE2-RX's 12.6 MB of weights once. If RADE2-RX cannot start, wfweb says why and never changes to the other receiver on its own. With RADE2-RX there is no `TUNE UP` / `TUNE DOWN` hint: it knows the offset only once it has locked.
- **Callsign.** Your callsign is sent all through the over; the other station's appears a few seconds after the signal locks and stays while it lasts. A callsign may hold letters, digits and `/`; anything else (`K1FM-7`) cannot be carried, the indicator says `ID NOT SENT`, and the over still goes out.
- **Level.** Entering the mode puts the MIC slider at the level the modem is sent at, and leaving it puts your voice level back.
- **Keying.** The modem signal is made while wfweb keys the rig (the PTT button, the space bar, rigctld). The rig's own PTT key sends no modem signal.
- **Audio rate.** The speech is coded at 16 kHz: use a rig audio rate of 16 kHz or more (the default is 48 kHz).

RADE V1 and the classic FreeDV modes (700D, 700E, 1600) are gone, as they are in FreeDV 3.0. RADE V1 and V2 cannot hear each other: a station still on FreeDV 2.x needs to update.

### Mondrian, NORA and PACE

Five more neural voice modes, all by Pieter Ibelings (N4IP), sit next to RADE V2 in the same place: **DIGI VOICE** in the MODE grid, then **Mondrian / NORA / PACE**, opens the five. While one is on, its name in the indicator opens them again.

| Mode | What it is |
|---|---|
| **Mondrian** | Neural voice in an SSB channel, from [mondrian-vocoder](https://github.com/ibelinp/mondrian-vocoder) |
| **Mondrian Lite** | The same signal on the air with a network a fifth the size: Mondrian and Mondrian Lite stations work each other, and it costs a fifth of the processor |
| **NORA V1** | From [nora-vocoder](https://github.com/ibelinp/nora-vocoder) |
| **NORA V2** | A different signal from NORA V1 (the two do not hear each other), with a start frame and an end-of-over frame |
| **PACE V1** | For weak signals, in 600 Hz of bandwidth, from [pace-vocoder](https://github.com/ibelinp/pace-vocoder) |

wfweb uses the author's own C libraries and trained weights, unmodified, so it works the stations that run his programs and they work it. None of these modes hears another, or RADE V2: both ends pick the same one (Mondrian and Mondrian Lite count as one).

What differs from RADE V2:

- **Station ID in Mondrian and NORA.** These modes send your **grid** (its first four characters) with the callsign, and show the other station's. Their ID packs a callsign the way FT8 does, so it holds a standard callsign only: one with a stroke (`F/K1FM`, `K1FM/P`) or a four-letter suffix cannot be carried, the indicator says `ID NOT SENT`, and the over still goes out. Mondrian and NORA V1 send the ID every 4.8 s; NORA V2 sends it in the pauses of your speech and as the over ends, so the other station's callsign appears when they stop talking.
- **Station ID in PACE V1.** It carries callsigns of 3 to 8 letters, digits and `/` (`F/K1FM`, `K1FM/P`, `EA8/K1FM`), and sends yours at the start and end of the over and in the pauses, so it appears as the signal locks. The grid only takes its turn in a pause of a long over (about half a minute in): most overs show a callsign alone.
- **Tuning.** There is no `TUNE UP` / `TUNE DOWN` hint; the indicator shows the frequency offset while locked.
- **Spotting.** The FreeDV Reporter is for FreeDV's modes: it is disconnected while one of these is on. Mondrian, NORA and PACE stations have a live map of their own, [hamdv.rfcake.com](https://hamdv.rfcake.com), and the Server build can put yours on it: tick **hamdv.rfcake.com map** in the station settings (the `RPT` button of the digital voice indicator). It is off until you do, whatever the FreeDV Reporter is set to. The map is public: it shows your callsign, locator and frequency while one of these modes is on, when you transmit, and the stations you hear. It needs a callsign and a locator; leaving the mode, or unticking the box, takes you off it.
- **Log.** A QSO logged while one of them is on gets the mode `DIGITALVOICE` (RADE V2: `FREEDV`).

On the Server build the weights files (3 to 15 MB a mode) are inside the binary and are written once to the cache directory (`~/.cache/wfweb/wfweb/dv` on Linux). Standalone downloads the file of the mode you start, once, and keeps it in the browser.

### Performance

RADE V2 runs neural networks in real time. On the server, one receiver or transmitter takes about 2 % of one core of an Apple M4 (9 s of audio in under 0.2 s); expect more on a small machine. That is the original receiver; RADE2-RX, the default, takes more: 13 % of one core of a 2020 laptop (Intel i5-10310U), on the server and in the browser alike, where the original takes 3 % and 5 %. It has not been tried on a Raspberry Pi: if speech breaks up there, switch to ORIGINAL.

The other modes, as a share of one core of a 2020 laptop (Intel i5-10310U), server / Standalone in the browser: Mondrian receive 21 % / 23 %, transmit 7 % / 9 %; Mondrian Lite and NORA V1 receive 4-5 % / 5-6 %, transmit 2 %; NORA V2 receive 9 % / 13 %, transmit 8 % / 9 %; PACE V1 about the same as NORA V2. On a small machine (a Raspberry Pi) prefer Mondrian Lite to Mondrian.

---

## AX.25 packet — APRS, connected QSOs, and file transfer

A complete browser-based packet station: AX.25 frame monitor, connected-mode QSOs, APRS, and YAPP file transfer — no separate TNC, KISS bridge, or APRS client.

### What's included

| Capability | Details |
|------------|---------|
| **Demodulators** | 300 baud AFSK • 1200 baud AFSK • 9600 baud G3RUH FSK |
| **Monitor** | Live AX.25 decode with sender, receiver, digipeater path, control field, and PID |
| **APRS** | Heard-stations table and beacon compose |
| **Terminal** | Connected-mode QSO to a peer station — chat, message-on-Enter |
| **File transfer** | YAPP send/receive over an established AX.25 connection |
| **Waterfall** | Live RX spectrogram (FT8-style palette) with TX bursts marked in red |

### How it works

```
RX:  Radio (audio) → Direwolf demod → AX.25 stack → frames to browser
TX:  Browser (frame, beacon, file) → AX.25 → Direwolf modem → SSB/FM mic to radio
```

On the Server build packet runs entirely server-side using a built-in [Direwolf](https://github.com/wb2osz/direwolf) modem; the browser renders the waterfall, displays the monitor, and exposes the APRS / Terminal tabs. Standalone runs the same modem and AX.25 stack in the browser (WebAssembly). Either way the radio just sees a normal voice carrier.

Tune to a packet frequency in a voice mode (LSB/USB/FM/AM), open the **Packet** panel, pick the demodulator, and frames stream into the monitor as they decode. To open a connected QSO type the peer call, optional digipeater path, and press **Connect** — once `CONNECTED` shows you can send messages or push files via YAPP.

The shared station callsign (gear dialog) is reused across CW, RTTY, JTTY, SSTV, FT8/FT4, JS8, FreeDV reporter, APRS, the AX.25 link and the logbook, so you set it once and every mode uses it. On the Server build it is kept on the server, so every browser sees the same one.

---

## JS8 — keyboard-to-keyboard messaging

JS8 brings JS8Call-style weak-signal messaging into the browser: a chat-style panel with per-station QSO tabs, a live "Heard" list, group / @ALLCALL channels, automatic heartbeats, and one-click ADIF logging. Like FT8/FT4, the codec runs entirely in the browser (WebAssembly), so JS8 works in **both** the Standalone and Server builds.

### What's included

| Capability | Details |
|------------|---------|
| **Submodes** | JS8 Slow (30 s) • Normal (15 s) • Fast (10 s) • JS8 40 (6 s) • JS8 60 (4 s) |
| **Chat UI** | Per-callsign QSO tabs, message bubbles, Enter-to-open / Send |
| **Heard list** | Live S-bar of decoded stations with SNR |
| **Groups** | @ALLCALL and group tabs; directed, broadcast, and relay messages |
| **Heartbeat** | JS8Call 3.0 HB / ACK rules with auto-reply |
| **Logging** | Per-tab LOG button writes QSOs to the shared ADIF log |
| **Waterfall** | Shared RX spectrogram with the JS8 decode region marked |

Open the **JS8** panel, pick a submode, and decodes stream into the Heard list as they arrive. Type a callsign to open a QSO tab and start messaging. The shared station callsign (gear dialog) is used here too.

---

## CW keyer, paddle and MIDI controller

All of this works in either build, entirely in the browser.

**Keyer.** Text typed in the CW bar or sent from a macro is keyed by the radio's own keyer. The ten macro keys answer to F1-F10 while the bar is up; each has a label and a message, with `[CALL]` and `[QSO]` filled in when sent, and a stock set (CQ, ANSWER, RST, 73…) is there until you change it. **EDIT** then a key, a right click or a long press on a key, edits that key as one `label,message` line; **DEFAULT** puts its stock message back. On the Server build the macros are kept on the server, so every browser has the same set. A callsign in the decoder's text can be pressed to put it in the CALL field. **BK-IN** in the CW bar is the radio's break-in key (OFF / semi / full), and **TONE** is a sidetone made in the browser (see [Troubleshooting](#troubleshooting) for when to use the radio's own instead).

**Paddle.** Icom's CI-V has no key-down command, so wfweb treats a paddle as text entry: the built-in keyer (iambic A or B, paddles swappable, or a straight key with an adaptive speed) sounds through TONE at once, decodes your elements into characters and hands them to the radio's keyer a word at a time, which sends them one word behind your fist with the spacing of the radio's own keyer. A slip goes out as its nearest character instead of a gap. The radio's own sidetone, which comes back late in the RX audio, is muted while you send. Paddle input is ignored outside CW / CW-R.

The **PADDLE** button at the end of the CW bar's CALL/QSO row opens the paddle settings, with a lamp for each contact to check the wiring. A paddle reaches wfweb through:
- **a USB keyboard adapter** (VBand, Vail adapter in keyboard mode), whose contacts are the left and right Ctrl keys. It works in every browser, phones included. Switch it on with **USB KEYS**: while it is on and a contact is down in CW, other keys are held back.
- **a MIDI controller's paddle jack** (below).

**MIDI controller** (Chrome, Edge and other Chromium browsers; Firefox asks for a site permission; no Safari). FUNC › **MIDI** shows while a controller is plugged in and sets it up: presets for the CTR2-MIDI (normal and Extended BTN mode) or MIDI learn for any other controller. The knob tunes (fine and coarse); knobs, sliders and buttons can also drive AF / RF gain, squelch, TX power, CW speed, band, mode, span, P.AMP/ATT, NB, NR, notch, tuner, BK-IN, CW stop and PTT. Until the browser has been given MIDI access once, the window is reached from **PADDLE › MIDI…**. A controller unplugged in the middle of a transmission unkeys the radio.

---

## RTTY — DeepRTTY decoder and AFSK keyboard

Put the rig in **RTTY** (MODE › RTTY; press it again for RTTY-R) and the RTTY bar opens under the scope, as the CW bar does. Everything runs in the browser, in both builds.

| Capability | Details |
|------------|---------|
| **Decoder** | [DeepRTTY](https://github.com/e04/DeepRTTY) neural model, 45.45 Bd / 170 Hz shift. The newest characters show dim and may still change; older ones are committed. A classic FSK demodulator takes over on browsers without WebAssembly SIMD or too slow for the model (a CLASSIC tag says so) |
| **Tuning** | A waterfall of the whole passband with the mark / space pair marked; click a signal to tune onto it, **AUTOTUNE** finds the strongest RTTY pair and moves the dial, **ZOOM** narrows the strip to the pair, **REV** swaps mark and space |
| **Transmit** | AFSK through the rig's data input on LSB (2125 / 2295 Hz): the rig's own RTTY mode keys FSK from its key jack, which CI-V cannot drive. On by default; the top bar reads `RTTY - LSB` while it runs |
| **Keyboard** | **TX** keys up and sends what you type as you type it, with idle diddles in between; **TX** again ends the over once everything has gone out. Backspace takes back a character not sent yet, Escape or **STOP** cuts at once. **SEND** sends one line as one over |
| **Macros** | Ten keys, each with a label and a message, with `[CALL]`, `[QSO]` and `[RST]` filled in; edited one key at a time like the CW bar's (**EDIT** then a key). A macro ending in `[HOLD]` leaves the transmitter on so you can keep typing |
| **Logging** | CALL / QSO / RST fields and **LOG QSO** into the shared logbook |

Closing the bar puts the rig back in the mode it was in before RTTY. The model (about 6 MB) loads on first use and stays in the browser's cache.

---

## JTTY — keyboard QSOs in WSJT-X's new mode

JTTY is the keyboard-to-keyboard mode that came with WSJT-X 3.2: four tones 125 Hz wide, short frames that start whenever you key, operated like RTTY (type, the other station reads it a word or two behind) with FT8-class error correction. **MODE › JTTY** opens the JTTY bar under the scope, as the CW and RTTY bars do. Everything runs in the browser, in both builds.

| Capability | Details |
|------------|---------|
| **Decoder** | Every station in the passband at once, nothing to tune: one row a message, growing as its frames arrive, with time, audio frequency and signal report. Copies down to about -14 dB (2500 Hz) |
| **Strip** | The passband from 200 to 2900 Hz with the calls heard over their signals. Click a signal, or its row, to put the RX and TX markers on it; **HOLD TX** keeps the transmit frequency where it is; **QSO** shows only the station on the RX marker and your own overs |
| **Keyboard** | **TX** keys up and sends what you type a word at a time, with filler frames while you think; **TX** again ends the over once everything has gone out. Enter ends a message, Backspace takes back what has not gone out, Escape or **STOP** cuts at once. **SEND** sends one line as one over. After a minute with nothing typed the transmitter drops by itself |
| **Macros** | Ten keys, each with a label and a message, with `[CALL]`, `[QSO]`, `[RST]` and `[NR]` (a serial number) filled in; edited one key at a time (**EDIT** then a key). The usual contest exchanges take one or two frames: `CQ K1ABC CQ` is one, `K1ABC 599 001` two. A macro ending in `[HOLD]` leaves the transmitter on so you can keep typing |
| **Bands** | The frequencies WSJT-X lists for JTTY (14.090, 7.078, 3.572 MHz…), USB |
| **Logging** | CALL / QSO / RST / NR fields and **LOG QSO** into the shared logbook as mode `JTTY`, the name WSJT-X logs it under (ADIF has no entry for it yet, so some logging programs will not know it) |

The bar puts the rig on USB and its close button puts frequency and mode back. A pressed callsign in the text is the station to work. The contest entry line does not key JTTY yet: use the macro keys.

---

## SSTV — pictures, with a gallery every device sees

**MODE › SSTV** opens the SSTV panel. The codec (the [sstv](https://github.com/unexcellent/sstv) Rust crate, compiled to WebAssembly) runs in the browser, in both builds. The panel keeps the rig's voice mode (USB, LSB, FM for 2 m and the ISS, AM) and otherwise sets USB; the BAND list tunes the usual SSTV frequencies, and closing the panel puts the VFO back.

| Capability | Details |
|------------|---------|
| **Modes** | 18: Robot 36 / 72, Scottie 1 / 2 / DX, Martin 1 / 2, PD 50 / 90 / 120 / 160 / 180 / 240 / 290, Pasokon P3 / P5 / P7, Wraase SC2-180 |
| **Receive** | **AUTO** reads the VIS header, down to about -3 dB SNR; a pinned mode also locks on the sync pulses alone. **START** catches a picture whose header was missed: it names the mode from the line spacing and keeps the lines already heard. A dropped audio frame costs a few rows, not the rest of the picture |
| **Transmit** | A file (**IMAGE**), the **CAMERA**, or a gallery picture, **FIT** (letterboxed) or **FILL** (cropped). A **TEXT** overlay (your callsign by default, up to four lines, size, position, colour, a dark **BOX** behind it) and a **PIP** picture in a corner. A line sweeps down the picture as it goes out |
| **Tuning** | Spectrum strip from 1000 to 2500 Hz with 1200, 1500, 1900 and 2300 Hz marked; a click on a sideband puts the signal on 1900 Hz |
| **Gallery** | RECEIVED and LOADED pictures, each with **TO TX**, **PIP**, **SAVE** and **DELETE**. Server build: kept on the server (`--sstv-dir`), every browser sees a new picture arrive. Standalone: kept in this browser |
| **Logging** | **LOG** opens the QSO entry in SSTV mode |

Every received picture goes to the gallery, finished or not (an ISS pass often ends mid-picture).

---

## Contesting — an entry line for CW, phone and RTTY

A contest keyer modelled on N1MM Logger+'s Entry window, in the browser, in both builds. It follows the rig's mode: the radio's CW keyer in CW, a voice in SSB / AM / FM, AFSK through the RTTY bar in RTTY.

It starts in the **LOG** window: the selector at its top lists the station log and your contests, and **New contest…** makes one. A contest has its own callsign, its sent exchange, a serial counter and **a log of its own**, apart from the station log. While one is selected, a **CONTEST** tag over the spectrum opens the entry line; in CW and RTTY the entry line sits inside the CW or RTTY bar, so the decoder, the tuning strip and the transcript stay.

| Capability | Details |
|------------|---------|
| **Contests** | Forty by name, each with its exchange and dupe rule: CQ WW, CQ WPX, CQ 160, ARRL DX, Sweepstakes, 160, 10, RTTY Roundup, Field Day, Winter Field Day, the ARRL VHF contests, IARU HF, NAQP, Sprint, CWT, SST, Stew Perry, WAE, Russian DX, SAC, ARI, All Asian, JIDX, Oceania DX, and generic templates (serial, state QSO party…) for the rest. Scores and multipliers are not counted |
| **Entry line** | CALL, SNT, RCVD and one EXCH box checked against the contest's exchange (`123 A 72 CT`), a DUPE flag, the next serial. A callsign in the CW or RTTY decoder's text, pressed, fills CALL |
| **Messages** | F1-F12 for Run and for Search & Pounce (Shift shows the other set), in N1MM's `Label,text` form with its macros (`*`, `!`, `#`, `{EXCH}`, `{SENTRST}`…); one set each for CW, voice and RTTY. **EDIT** then a key edits it |
| **Enter sends message** | ESM as in N1MM: Enter sends the CQ, the exchange, or TU and logs, depending on what is filled in. `;` and `'` send and log, `=` repeats, repeat CQ with an interval, Ctrl+K types straight to the air, Esc stops, Alt+W wipes |
| **CW** | Through the radio's keyer, with cut numbers (T, TN, ATN) and `5NN`; PgUp / PgDn change the speed |
| **Voice** | Messages, callsigns and serials are spoken from recorded clips in one voice: a shipped English set (NATO phonetics, numbers, the contest vocabulary), or clips you record yourself in **SETUP › CLIPS**, including whole words such as your own callsign. With clips off, or in another language, a [Piper](https://github.com/rhasspy/piper) text-to-speech voice says everything; it is downloaded on first use |
| **RTTY** | Sent through the RTTY bar's AFSK channel; a stack of messages is one over |
| **The log** | The contest's contacts with the exchange sent and received, edited in place; **CABRILLO** and **ADIF** export; **COPY TO STATION LOG** when the contest is over. Server build: sessions and logs are kept on the server (`--contest-dir`) and every browser sees them. Standalone: in this browser |

Under [Shared Station](#shared-station--accounts-access-levels-and-one-operators-seat) a contest and its callsign are the admin's to set up, logging in it needs the seat, and visitors see none of it.

---

## Phones and tablets

On a touch screen the operating controls change; a desktop keeps its five soft keys and hold-to-talk.
- **Key lock** — the padlock in the scope's bottom-right corner locks every control but PTT, as on a handheld. Tap to lock, hold about a second to unlock.
- **PTT** — in voice modes, a full-width row under the soft keys (double width in landscape). Hold it to talk, or hold, slide up into the lock and release to keep the radio keyed: the button shows a timer, and a tap stops it (3 minutes at most). The radio is also unkeyed if the page is hidden or, on the Server build, if the browser that keyed it disconnects.

---

## Screen readers — the accessible page (server build)

`https://<host>:8080/accessible.html` is a second page on the same server for blind and low-vision operators using a screen reader (NVDA, JAWS, VoiceOver). It drives the same radio with plain, labelled controls: frequency as text and a box to type one, tuning step, VFO A/B and split, mode and filter, transmit, receive audio and microphone, the main levels, the meters, and Shared Station sign-in and seat. Changes are spoken (frequency, mode, transmit and receive), and `Alt+Shift` shortcuts read the frequency and meters and key the radio; plain keys are left to the screen reader. The start screen of the standard page links to it. **[ACCESSIBILITY.md](ACCESSIBILITY.md)** has what it covers so far, what it does not yet, and how to keep it in step with new features.

---

## Shared Station — accounts, access levels and one operator's seat

For a server that more than one person reaches: a club station, a remote shared with friends, a receiver anyone may listen to. Server build only, and off unless you ask for it:

```bash
wfweb --shared
```

The first start prints a setup code on the console and in the log; the first browser to enter it creates the admin account (there is no default password). Accounts, rules and the schedule are then managed from the page.

| Capability | Details |
|------------|---------|
| **Accounts** | A user name, a password, a callsign and a level: `listen` (hear, see, run the decoders), `control` (tune), `operate` (transmit, log) or `admin`. Every command, TX audio frame and REST write is checked on the server. Visitors without a login are refused, or let in to listen or to tune, as the admin decides; never to transmit |
| **The seat** | One person drives the radio at a time; everyone else hears and sees the same radio and may ask for it. The holder hands over or declines, those who wait stand in line, a reload or a dropped connection keeps the seat for 30 s, and 10 minutes without touching the radio free it. A strip under the top bar says whose seat it is and who you are |
| **Schedule** | The admin reserves the seat for an account: once, every day or every week |
| **Transmit safeguards** | TX inhibit for everything or for chosen bands (the band the rig transmits on, in split too), holding for rigctld and the packet link layer as for a browser; a TX time-out (10 minutes by default), a cap on connections, and an audit log with every login, seat change and key-down (account, address, frequency, mode, duration), which admins read in the page |
| **Callsigns and the log** | Every QSO records who made it (`OPERATOR`) next to the call it was made under (`STATION_CALLSIGN`). An account can be set to transmit under its own callsign while it holds the seat; those QSOs are its own, not the club's |
| **Scripts** | API tokens for the REST API (`Authorization: Bearer`): a script reads the station and logs, and an admin's can set the rules (TX inhibit). The radio itself is operated from the page only (over REST it is read-only), and accounts are managed from a logged-in browser only |

`--shared` needs HTTPS: wfweb's own certificate, yours with `--cert` / `--key`, or a TLS-terminating proxy named with `--trust-proxy`. **Shared Station is for a club or multi-operator station reached on its local network or over a VPN** (Tailscale, WireGuard, the club's own), **not for the public internet**: no port forward, no public address. An identity-aware proxy that admits only your members (Cloudflare Access) plays the part of the VPN. **[SHARED_STATION.md](SHARED_STATION.md)** has the setup, the deployment options, the settings, the files and the REST routes; the wiki's [Shared Station](https://github.com/adecarolis/wfweb/wiki/Shared-Station) page is for the people using such a station, with pictures.

The station licensee stays responsible for what the station transmits. Give `operate` to licensed people you know.

---

## Logbook and remote logging

Every QSO logged from FT8/FT4, JS8, CW, RTTY, JTTY, SSTV or by hand goes into one ADIF logbook. Contest contacts are the exception: each contest keeps a log of its own, copied into this one only when you ask (see [Contesting](#contesting--an-entry-line-for-cw-phone-and-rtty)).

- **Server build:** the log is a file on the server (`logbook.adi` in wfweb's data directory — `~/.local/share/wfweb/wfweb/` on Linux, `/data/wfweb/wfweb/` in Docker; `--logbook <file>` puts it elsewhere), shared by every browser and sized for a lifetime log. The log panel's **Log management** menu downloads the QSOs not yet exported (plain ADIF, ready for LoTW, QRZ, Club Log…), downloads the full logbook, or imports an ADIF file with duplicates skipped. Each QSO carries your station callsign (`STATION_CALLSIGN`); under [Shared Station](#shared-station--accounts-access-levels-and-one-operators-seat) also the operator who made it (`OPERATOR`), and each account sees the club log plus its own QSOs.
- **Standalone:** the log is kept in the browser.
- **Remote logging (server build):** `--remote-log <host[:port]>` sends every logged QSO to GridTracker, JTAlert, Log4OM or any other program that listens for the WSJT-X UDP protocol (port 2237 if omitted); add `--remote-log-decodes` to forward FT8/FT4 decodes as well. It is set on the server only — the command line or `[RemoteLog]` in the settings file — never from a browser.
- **Worked-before hints:** FT8/FT4 decodes show the sender's DXCC entity, a gold star for an entity never worked, a silver star for one not yet worked on this band, and dim stations already worked on this band. Both can be switched off in Station Settings.

The logbook is also reachable over REST (paged listing, ADIF import/export, station callsign) — see [REST_API.md](REST_API.md).

---

## Recording

The **REC** button in the top bar records what you hear, in either build. Pick a type from its menu; tap the button again to stop, and the file downloads to the device you are operating from.

- **Audio** — an MP3 of the received audio, with your own transmit audio (mic, CW sidetone, FT8/FT4, JS8, RTTY, JTTY, SSTV, packet) in its place while you transmit.
- **Video** — the same audio under a 1280×720 picture: frequency, mode, filter bandwidth, VFO, RX/TX state, meter, rig name, callsign and UTC time above the live spectrum and waterfall. Saved as MP4 where the browser can write it, WebM otherwise (Firefox).
  - **CW:** with the decoder on (or once you have keyed something), a panel under the waterfall shows the decoder's tone waterfall and the contact as a conversation — what you copied and what you sent, turn by turn.
  - **RTTY:** with the RTTY bar open, the decoder's tuning strip and the contact as a conversation, the copy and your own overs.
  - **JTTY:** with the JTTY bar open, its passband strip with the RX marker and the messages, yours and theirs, a row each.
  - **SSTV:** with the SSTV panel open, the picture being received as it fills in and the picture being sent, with a line sweeping down it as it goes out.
  - **FT8/FT4:** with the DIGI panel open, the picture becomes the FT8 audio waterfall with its callsign labels, the band activity list, and your own QSO (messages to you, your transmissions, logged contacts).
  - **JS8:** with the JS8 panel open, the JS8 audio waterfall, the stations heard, and the message feed — messages to you and your own messages highlighted, with their send progress.
  - **Packet:** with the packet panel open, the modem spectrogram, the frame monitor, and either the terminal session as a conversation or the APRS stations heard, whichever tab you have selected.
  - **Digital voice:** a panel under the waterfall with sync state, SNR, a one-minute timeline of received overs and your own transmissions, and the callsigns heard during the recording.

Recording happens entirely in the browser, so it stops if the tab is closed or the device sleeps, and the video frame rate drops while the tab is in the background. A video stops and saves itself after 30 minutes, an audio recording after 6 hours.

---

## Command-line options

All settings can be passed as CLI flags. Run `wfweb --help` for the full list.

| Flag | Description | Default |
|---|---|---|
| `-s --settings <file>` | Settings .ini file | `~/.config/wfweb/wfweb.conf` |
| `-p --port <port>` | Web server HTTPS port | `8080` |
| `-S --no-web` | Disable web server, enable rig server | web server enabled |
| `--lan <ip>` | Connect via LAN/UDP (enables LAN mode) | USB serial |
| `--lan-control <port>` | LAN control port | `50001` |
| `--lan-serial <port>` | LAN serial/CI-V port | `50002` |
| `--lan-audio <port>` | LAN audio port | `50003` |
| `--lan-user <user>` | LAN username | (empty) |
| `--lan-pass <pass>` | LAN password | (empty) |
| `--civ <addr>` | CI-V address (hex `0x94` or decimal `148`) | auto-detect (USB only) |
| `--manufacturer <id>` | 0=Icom, 1=Kenwood, 2=Yaesu | `0` (Icom) |
| `--serial-port <path>` | Serial port device (`/dev/ttyUSB0`, `COM5`) | first Icom port found |
| `--audio-system <id>` | Server audio backend: 0=Qt, 1=PortAudio, 2=RtAudio | `0` (Qt) |
| `--audio-device <name>` | Rig audio device by name prefix or substring (`'USB Audio CODEC'`); `--audio-device list` prints the devices | a USB CODEC device if present |
| `-l --logfile <file>` | Log to file | `/tmp/wfweb-*.log` |
| `-b --background` | Run as daemon (Linux/macOS) | foreground |
| `-c --clearconfig CONFIRM` | Reset all saved settings and exit | — |
| `-d --debug [file]` | Enable verbose debug logging (optionally to file) | off |
| `--rigctld-port <port>` | Enable Hamlib rigctld TCP server (server build) | disabled |
| `--rigctld-bind-all` | Bind rigctld to all interfaces instead of localhost | localhost only |
| `--no-rigctld` | Disable rigctld even if enabled in settings | — |
| `-n --name <tag>` | Name shown in the web UI top bar and browser tab (handy with several instances) | rig model |
| `--logbook <file>` | ADIF logbook the server keeps (see REST_API.md) | `<data dir>/logbook.adi` |
| `--remote-log <host[:port]>` | Send every logged QSO to an external logging program (GridTracker, JTAlert, Log4OM… via the WSJT-X UDP protocol) | off |
| `--no-remote-log` | Disable remote logging even if enabled in settings | — |
| `--remote-log-decodes` | Also forward FT8/FT4 decodes to the remote logger | — |
| `--sstv-dir <dir>` | Where the server keeps the SSTV gallery (received and loaded pictures) | `<data dir>/sstv` |
| `--contest-dir <dir>` | Where the server keeps the contest sessions and their logs | `<data dir>/contests` |
| `--no-autoconnect` | Start without connecting to the rig (LAN only; connect via web UI Reconnect). Env: `WFWEB_NO_AUTOCONNECT=1` | autoconnect |
| `--no-tui` | Print the plain log on an interactive terminal instead of the status page. Env: `WFWEB_NO_TUI=1` | status page on a terminal |
| `--cert <file> --key <file>` | Serve HTTPS with your own certificate and private key (PEM, unencrypted; the certificate file may carry its chain) | generated self-signed certificate |
| `--shared` | [Shared Station](#shared-station--accounts-access-levels-and-one-operators-seat): accounts, login and access control (not with `--no-web`) | off (no login) |
| `--shared-dir <dir>` | Where the accounts, sessions and audit log are kept | `<data dir>/shared` |
| `--shared-reset-admin` | Print a setup code that resets or creates an admin account | — |
| `--trust-proxy <cidr>` | Reverse proxy address(es), comma separated, whose `X-Forwarded-For` / `X-Forwarded-Proto` are believed | none |
| `-v --version` | Show the version; a build that is not a tagged release reads `X.Y.Z+dev.<commit>` | — |

### Terminal status page

Started from an interactive terminal, wfweb shows a status page instead of the scrolling log: the URL to open for each network address, the rig and its connection, frequency and mode, connected browsers, the access mode (open, or Shared Station, with the setup code while no admin exists), a warning when a client connects from a public internet address or the host has one (wfweb belongs on a LAN or behind a VPN), the REST and rigctld ports, the log file and the last warning. It redraws to fit any terminal size.

- **`l`** switches to the live log (same format as before, with the last 500 lines replayed) and back.
- **`q`** or Ctrl-C quits.
- `-d` starts in the log view.

Nothing changes when wfweb is not on a terminal — systemd, `-b`, Docker, or output piped to a file or another program all get the plain log. `--no-tui` or `WFWEB_NO_TUI=1` forces the plain log on a terminal too. The full log is always written to the log file as well (`-l`).

### About `--settings`

Most users never need this flag. wfweb normally stores **your** preferences (serial port, audio device, web-server port, LAN address and credentials, per-radio config, etc.) in the OS default location under your user profile. `--settings` just lets you point it somewhere else instead.

The file is created and managed by wfweb — you don't hand-write it. You edit settings through the web UI and wfweb persists them to whichever file you named.

**Common reasons to use `--settings`:**

- **Running multiple wfweb instances in parallel, one per radio.** Give each its own `--settings` file so they don't overwrite each other's config.
- **Docker or systemd deployments** where the default per-user location is inconvenient. Mount or install a config at a fixed, predictable path (e.g. `/etc/wfweb/station.ini`).
- **Named profiles** you can switch between or back up: `home.ini`, `contest.ini`, `portable.ini`, etc.

To create a fresh settings file, just run:

```bash
wfweb -s ./my-profile.ini
```

wfweb writes a file with sensible defaults on first run. After that, open the web UI and configure as usual — your changes are saved back to that file.

If all you need is to talk to a rig on a non-default CI-V address or a different manufacturer, you don't need `--settings` at all — use `--civ <addr>` and `--manufacturer <id>` directly.

> **Note:** `--settings` does **not** take `.rig` files. Those are CI-V command dictionaries for specific radio models that wfweb already loads automatically from its install's `rigs/` directory based on the radio it detects on the bus. You should never pass one on the command line.

### Debug logging

When reporting a bug, run wfweb with `--debug` and a log file to capture verbose diagnostics:

```bash
wfweb --debug /tmp/wfweb-debug.log --lan 192.168.1.100 --lan-user myuser --lan-pass mypass
```

This produces detailed, timestamped logs covering power on/off state transitions, VFO/split routing decisions, CI-V command traffic, and cache updates. Reproduce the issue, then attach the log file to your bug report — either on the [issue tracker](https://github.com/adecarolis/wfweb/issues) or by email (see [Bugs, questions and feature requests](#bugs-questions-and-feature-requests)).

Without the filename argument, `--debug` writes to the default log location (`/tmp/wfweb-*.log`).

### Hamlib rigctld (server build)

The Server build can expose a Hamlib `rigctld` TCP interface so external tools — WSJT-X, fldigi, gpredict, POTACAT, and anything else that speaks the Hamlib net protocol — can drive the rig. Pat (Winlink) works through it as well. It's disabled by default; enable it on the standard port with:

```bash
wfweb --rigctld-port 4532
```

Point your Hamlib client at "Hamlib NET rigctl" (`rigctl -m 2 -r 127.0.0.1:4532`). PTT requests route through the same path the web UI uses, so the digital voice modem and packet TX coordination stay intact. The listener binds to `127.0.0.1` only — the Hamlib protocol is unauthenticated, so `--rigctld-bind-all` (which exposes PTT to your whole LAN) is opt-in. `set_powerstat` switches the rig on and off as the page's power button does, `set_clock` / `get_clock` set and read the rig's clock, and while the rig is off a command that would set it is refused (`RPRT -20`) instead of being queued for when it comes back. See [REST_API.md](REST_API.md) for details. Standalone has no rigctld (browsers can't open TCP listeners).

---

## Jump-to-spot links (URL parameters)

The web UI accepts a frequency and mode in the URL, so you can build hyperlinks that tune the radio when opened — handy for DX-cluster spots:

```
https://your-server:8080/?f=14250&m=USB
https://your-server:8080/?f=7024.5&m=CW
```

- `f` — frequency in **kHz** (decimals allowed, DX-cluster convention)
- `m` — either a rig mode (`USB`, `LSB`, `CW`, `CW-R`, `AM`, `FM`, `RTTY`, …, case-insensitive, matched against the modes your rig supports) or an app mode: `FT8`, `FT4`, `JS8`, `JTTY`, `RADEV2` (digital voice; `RADE` means the same; also `MONDRIAN`, `MONDRIANLITE`, `NORAV1`, `NORAV2`, `PACEV1`), `PKT`, or `CONTEST` (the contest entry line, when a contest is selected) — which opens that panel just like tapping its button, including switching the rig to the mode the app needs

Both parameters are optional and work on the Server and Standalone builds alike (Standalone tunes after you connect the rig). The jump happens once per page load — reconnects don't re-tune the radio. App panels open after your first click on the page (browsers require a gesture before audio can start).

This makes "click to operate" links possible — for example, publish `https://wfweb.k1fm.us/?f=14236&m=RADE` with the instructions *"1) plug your radio in via USB, 2) click the link, 3) connect"* and the reader lands in RADE mode on frequency.

---

## Docker details

The [Getting started](#3-docker) section covers the common cases. These are extras.

### Custom serial port

```bash
docker run --rm -it \
  --device /dev/ttyUSB1 \
  -p 8080:8080 -p 8081:8081 \
  k1fm/wfweb --serial-port /dev/ttyUSB1
```

### IC-7300 (original) via USB on Linux with radio USB audio

The original IC-7300 connects via USB, which provides both a serial port and a USB audio codec. To route TX/RX audio through the radio, pass the serial device, the sound subsystem, and the `--audio-device` flag:

```bash
docker run --rm -it \
  --device /dev/ttyUSB1 \
  --device /dev/snd --group-add audio \
  -p 8080:8080 -p 8081:8081 \
  k1fm/wfweb --serial-port /dev/ttyUSB1 --audio-device 'USB Audio CODEC'
```

Adjust `/dev/ttyUSB1` to match your system (`ls /dev/ttyUSB*` to find it).

### Building the image locally

```bash
docker build -f docker/Dockerfile -t wfweb .
docker run --rm -it --device /dev/ttyUSB0 -p 8080:8080 -p 8081:8081 wfweb
```

---

## Self-hosting Standalone

The Standalone bundle is a directory of static files — drop it onto any HTTPS static host (GitHub Pages, Netlify, Cloudflare Pages, your own nginx) and you're done. Build it from a checkout:

```bash
tools/build-static.sh dist/
```

Test locally before publishing:

```bash
tools/serve-static.py
# open http://localhost:8000 in Chrome or Edge
```

`serve-static.py` takes no arguments — it always serves the repo's `dist/` directory on port 8000 with `Cache-Control: no-store`. Localhost is treated as a secure context, so Web Serial works without HTTPS during local testing. Public hosting requires HTTPS — Web Serial refuses to operate on plain HTTP.

The pre-built RADE, Mondrian / NORA / PACE, Direwolf, JS8, JTTY and SSTV WebAssembly modules are committed under `resources/web-standalone/wasm/`, so `build-static.sh` produces a working bundle out of the box (the weights files of Mondrian, NORA, PACE and the RADE2-RX receiver are copied from their submodules, so check those out). Rebuilding the modules from source (only needed when that source changes) is a separate step: Emscripten for the C/C++ modems (`tools/build-direwolf-wasm.sh`, `tools/build-rade-wasm.sh`, `tools/build-vocoder-wasm.sh`, `tools/build-js8-wasm.sh`, `tools/build-jtty-wasm.sh`), Rust and `wasm-opt` for SSTV (`tools/build-sstv-wasm.sh`).

---

## Configuration file

For persistent configuration, create an `.ini` file and pass it with `-s`.
A hand-written file can use the flat `[Radio]` section shown here: wfweb reads
it on the first run and moves it into a `[Radios]` array, which is what it
reads from then on (so after the first run, edit `Radios\1\...` rather than
`[Radio]`).

```ini
[General]
Manufacturer=0
WebServerPort=8080

[Radio]
RigCIVuInt=130
SerialPortRadio=auto
SerialPortBaud=115200
```

For LAN connections:

```ini
[General]
Manufacturer=0

[LAN]
EnableLAN=true
IPAddress=192.168.1.100
ControlLANPort=50001
SerialLANPort=50002
AudioLANPort=50003
Username=admin
Password=
```

### Key configuration parameters

| Key | Section | Description | Example |
|---|---|---|---|
| `Manufacturer` | `[General]` (or `[Radio]` on first run) | 0=Icom, 1=Kenwood, 2=Yaesu | `0` |
| `WebServerPort` | `[General]` | Web UI port; the REST API is on the next port up; 0 disables the web server | `8080` |
| `RigCIVuInt` | `[Radio]` on first run, then `Radios\1` | CI-V address (decimal); 0 = auto-detect | `148` |
| `SerialPortRadio` | `[Radio]` on first run, then `Radios\1` | Serial port, or `auto` (first Icom found) | `/dev/ttyUSB0` |
| `SerialPortBaud` | `[Radio]` on first run, then `Radios\1` | Baud rate | `115200` |
| `AudioInput` / `AudioOutput` | `Radios\1` | Local server audio devices; `default` prefers a USB CODEC device | `hw:CARD=CODEC,DEV=0` |
| `EnableLAN`, `IPAddress`, `Username`, `Password`, `ControlLANPort`, `SerialLANPort`, `AudioLANPort` | `[LAN]` | LAN rig connection (only read when `EnableLAN=true`) | see above |
| `Callsign` / `Grid` | `[Station]` | Station callsign and locator (also set from the web UI) | `K1ABC` / `FN42` |
| `Macro1` … `Macro10`, `Label1` … `Label10` | `[CW]` | CW keyer macros (F1-F10) and the labels on their keys, shared by every browser (also set from the CW bar's EDIT; `[CALL]` and `[QSO]` are filled in when sent) | `CQ CQ DE [CALL] [CALL] K` / `CQ` |
| `Logbook` | `[General]` | ADIF logbook path; relative paths resolve next to the settings file | `station.adi` |
| `SstvDir` | `[General]` | SSTV gallery directory; relative paths resolve next to the settings file | `sstv` |
| `ContestDir` | `[General]` | Contest sessions and their logs; relative paths resolve next to the settings file | `contests` |
| `VoiceRun1` …, `CwRun1` …, `RttyRun1` …, `Esm`, `CutNumbers`, … | `[Contest]` | The contest keyer's messages and options, set from the page (SETUP in the entry line); the list is in [REST_API.md](REST_API.md#contest-keyer) | |
| `Enabled` / `Target` / `Decodes` | `[RemoteLog]` | Remote logging (see [Logbook](#logbook-and-remote-logging)) | `true` / `127.0.0.1:2237` / `false` |
| `CertFile` / `KeyFile` | `[Web]` | Your own HTTPS certificate and key (same as `--cert` / `--key`) | `/etc/wfweb/fullchain.pem` / `/etc/wfweb/privkey.pem` |
| `Enabled`, `Dir`, `Anonymous`, `TxInhibit`, `Seat`, … | `[Shared]` | Shared Station; the full list is in [SHARED_STATION.md](SHARED_STATION.md#settings) and most of it is set from the page | `true` |

> Audio streams directly between the radio and the browser — no server-side audio configuration is needed for web operation.

---

## Building from source

See **[BUILDING.md](BUILDING.md)** for platform-specific prerequisites and build instructions (Linux, macOS, Windows).

---

## Troubleshooting

**Squelch makes no difference to what I hear.** The GAIN panel's **SQL** slider sets the radio's squelch, and an **SQL n%** tile on the spectrum shows it whenever it is above 0. The radio squelches its own speaker, but the audio it sends over USB, which is what wfweb plays in the browser, is squelched only if the radio is set up for it: on the IC-7300 that is **MENU › SET › Connectors › ACC/USB AF SQL** ON (other Icoms have a similar USB AF SQL setting). It ships OFF (OPEN).

**COMP goes off while I transmit FT8 (or JS8, RTTY, JTTY, SSTV, FreeDV…).** That is on purpose. wfweb's digital modes (FT8/FT4, JS8, RTTY, JTTY, SSTV, TUNE, FreeDV / RADE, packet) transmit in plain USB / LSB, where the radio keeps the speech compressor in the path and distorts the signal, so wfweb switches COMP off just before it keys for one of them and back on after; the **COMP n** tile on the spectrum disappears for that time. It never switches COMP on if it was off, and pressing FUNC › **COMP** during the transmission takes over. GAIN › **COMP** sets the level (0-10, as on the radio). On the rigs that have an SSB transmit bandwidth setting (FUNC › **TBW**: IC-7300, IC-705, IC-7610, IC-9700 and their relatives), the same transmissions hold it at WIDE and put your setting back after: on MID or NAR a tone near the edge of the passband left the radio with next to no power.

**TUNE in the top bar comes and goes as I change band.** The IC-7300 keeps the antenna tuner on or off per band (SET › Function › Tuner › [TUNER] Switch = Auto, its default), and the **TUNE** tag shows what the radio has for the band you are on: grey off, red on, blinking while it tunes. Tap it to switch the tuner, hold it half a second to tune, as with the radio's own key.

**The CW sidetone is late, or I hear every element twice.** The CW bar's **TONE** button (on by default) plays a sidetone made in the browser, at the radio's CW pitch and at the VOL level, in step with the text as it is keyed and with a paddle connected to wfweb. Over LAN it is the only sidetone there is. Its delay is that of the audio output: through Bluetooth headphones it is too late to send a paddle by ear, and TONE turns amber to say so. A paddle plugged into the radio's own key jack is not heard through TONE. For true full break-in with that paddle on a USB-connected radio, switch TONE off and let the radio send its own sidetone over the audio channel: on the IC-7300 and other USB-connected Icoms that is **MENU › SET › Connectors › ACC/USB AF Beep/Speech… Output** ON (it ships OFF; the radio's beeps come along too). You then hear the sidetone exactly as the radio keys it, paddle included, with the received signal between the elements, delayed only by the RX audio buffer. Keep just one of the two on, or you hear every element twice.

---

## Bugs, questions and feature requests

Questions, setups, rig reports and ideas go to **[Discussions](https://github.com/adecarolis/wfweb/discussions)**; the [wiki](https://github.com/adecarolis/wfweb/wiki) has a [troubleshooting page](https://github.com/adecarolis/wfweb/wiki/Troubleshooting-and-FAQ) and a [rig compatibility table](https://github.com/adecarolis/wfweb/wiki/Rig-Compatibility) anyone can edit.

Two ways to report a bug:

- **Open a [GitHub issue](https://github.com/adecarolis/wfweb/issues)** — preferred, and lets others find and follow the report.
- **Email [wfweb@k1fm.us](mailto:wfweb@k1fm.us)** — no GitHub account needed; it goes straight to the maintainer. Log files and screenshots are welcome as attachments.

---

## Upstream relationship

wfweb tracks upstream wfview `master`. The delta is kept small — changes are limited to the web server, web frontend, headless build config, and this README. See the [wfview project](https://gitlab.com/eliggett/wfview) for the core radio engine.

---

## Credits

Full credit for the radio control engine, audio subsystem, waterfall, and everything else that makes this work goes to the wfview authors and contributors:

- Elliott H. Liggett, W6EL
- Phil E. Taylor, M0VSE
- Roeland Jansen, PA3MET
- Jim Nijkamp, PA8E
- And the entire wfview community

Please support the original project at **https://wfview.org** and **https://www.patreon.com/wfview**.

The FT8/FT4 DIGI panel is powered by [ft8ts](https://github.com/e04/ft8ts) by e04.
JS8 weak-signal messaging uses a WebAssembly build of [JS8Call-improved](https://github.com/JS8Call-improved/JS8Call-improved), itself a fork of JS8Call by Jordan Sherer KN4CRD.
The CW decoder runs the [DeepCW](https://github.com/e04/deepcw-engine) neural model by e04 (AGPL-3.0) on [ONNX Runtime Web](https://github.com/microsoft/onnxruntime) in the browser, and falls back to [ggmorse](https://github.com/ggerganov/ggmorse) by Georgi Gerganov where that cannot run (no WebAssembly SIMD, or a browser too slow to keep up).

The RTTY decoder runs the [DeepRTTY](https://github.com/e04/DeepRTTY) neural model by e04 (MIT) on the same runtime, with a classic FSK demodulator as the fallback.
JTTY uses the modem of the [OpenX6100](https://github.com/OpenX6100/x6100_gui) firmware by Kris SP2KMO (GPL-3.0-or-later), compiled to WebAssembly with one small patch; JTTY itself is the keyboard mode of [WSJT-X](https://wsjt.sourceforge.io/) 3.2 and later.
SSTV encoding and decoding use the [sstv](https://github.com/unexcellent/sstv) Rust crate (MIT), the engine behind [slowscan.space](https://slowscan.space), compiled to WebAssembly (vendored with two small patches: one re-locks on the sync pulses after a timing jump in the audio, the other makes a mode's line layout public).
FreeDV digital voice is [RADE](https://github.com/drowe67/radae), the Radio Autoencoder by David Rowe VK5DGR, in the FreeDV project's C implementation [rade_c](https://github.com/freedv/rade_c) (begun as radae_nopy by Peter Marks VK5APM), with the callsign code of the [FreeDV backend](https://github.com/freedv/freedv-backend) by Mooneer Salem and the neural speech coding of [Opus](https://opus-codec.org). The second RADE V2 receiver is [RADE2-RX](https://github.com/ibelinp/RADE2-RX) by Pieter Ibelings (N4IP), after rade_c's (BSD-2-Clause). Mondrian, NORA and PACE, also by Pieter Ibelings: [mondrian-vocoder](https://github.com/ibelinp/mondrian-vocoder), [nora-vocoder](https://github.com/ibelinp/nora-vocoder), [pace-vocoder](https://github.com/ibelinp/pace-vocoder).
AX.25 packet — modems, framing, link control, APRS, and YAPP — is powered by [Direwolf](https://github.com/wb2osz/direwolf) by John Langner WB2OSZ.
The contest keyer's text-to-speech is [Piper](https://github.com/rhasspy/piper) by Michael Hansen (MIT), with [piper-phonemize](https://github.com/rhasspy/piper-phonemize) and [espeak-ng](https://github.com/espeak-ng/espeak-ng) (GPLv3) compiled to WebAssembly, on ONNX Runtime Web; its shipped voice clips were made with [Kokoro-82M](https://huggingface.co/hexgrad/Kokoro-82M) (Apache-2.0). Its keys and messages follow [N1MM Logger+](https://n1mmwp.hamdocs.com), with which wfweb is not affiliated.
MP3 recording uses [lamejs](https://github.com/zhuker/lamejs), a JavaScript port of the [LAME](https://lame.sourceforge.io) encoder (LGPL).

---

## License

GNU General Public License v3.0 — see [LICENSE](LICENSE).

All third-party components retain their original licenses — see [THIRD_PARTY_LICENSES](THIRD_PARTY_LICENSES) for the full text of each.

---

## Disclaimer

This software is provided "as is", without warranty of any kind. It is intended for use by licensed amateur radio operators in compliance with their country's regulations. The authors accept no liability for unlicensed or non-compliant use.
