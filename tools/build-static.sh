#!/bin/sh
# Build wfweb Standalone — the static, browser-only build of the wfweb
# frontend. The output is a directory containing index.html, the
# transport / CI-V JS modules, the FT8/FT4 module, and the client-side
# helpers (CW decoder + DeepCW model + ONNX Runtime, packet UI). It runs without the
# wfweb Server binary — host it on any HTTPS static host (GitHub Pages,
# Netlify, …) or serve locally with `python3 -m http.server` (localhost
# is treated as a secure context for Web Serial).
#
# Usage:
#   tools/build-static.sh [output-dir]
#
# Default output: ./dist

set -e

REPO_ROOT="$(cd "$(dirname "$0")/.." && pwd)"
SRC="$REPO_ROOT/resources/web-standalone"
SHARED="$REPO_ROOT/resources/web-shared"
FT8="$REPO_ROOT/resources/ft8ts/dist"
DIST="${1:-$REPO_ROOT/dist}"

if [ ! -d "$SRC" ]; then
    echo "ERROR: source dir $SRC does not exist" >&2
    exit 1
fi
if [ ! -d "$SHARED" ]; then
    echo "ERROR: shared dir $SHARED does not exist" >&2
    exit 1
fi

# Make / refresh output dir. Clear contents in place rather than rm -rf
# the directory itself — a long-running serve-static.py that chdir'd in
# would otherwise be left with a "(deleted)" cwd and refuse all requests.
mkdir -p "$DIST"
find "$DIST" -mindepth 1 -delete
mkdir -p "$DIST/transport" "$DIST/civ" "$DIST/models" "$DIST/digits" "$DIST/wasm"

# Standalone-only files (index + serial transport + CI-V).
cp "$SRC/index.html"     "$DIST/"
cp "$SRC"/transport/*.js "$DIST/transport/"
cp "$SRC"/civ/*.js       "$DIST/civ/"

# Shared assets (CW decoder family, sprites, models, packet UI,
# rig-transport base class).
cp "$SHARED/digits-sprite.png" "$SHARED/favicon.svg" "$DIST/"
for f in cw-decoder.js cw-decoder-stft.js cw-decoder-utils.js cw-decoder-worker.js \
         cw-decoder-worker-ggmorse.js ggmorse-wasm.js packet.js reporters.js airbus.js wf-canvas.js urltune.js \
         ctcss.js dxcc.js recorder.js needle-meter.js rx-jitter.js cw-keyer.js macro-lines.js \
         cw-paddle.js midi.js paddle-panel.js \
         theme.css js8-panel.css js8-panel.mjs js8.mjs \
         digi-msg.js dv-modes.js dv-gauges.js rtty.js rtty-panel.js rtty-panel.css rtty-decoder-worker.js \
         sstv-panel.js sstv-panel.css sstv-worker.js \
         jtty.mjs jtty-worker.js jtty-panel.mjs jtty-panel.css \
         contest-keyer.mjs contest-clips.mjs clip-bench.mjs contest-catalog.mjs contest-export.mjs contest-store.mjs \
         contest-panel.mjs contest-log.mjs contest-panel.css voice-tts.mjs; do
    cp "$SHARED/$f" "$DIST/"
done
cp "$SHARED"/transport/*.js "$DIST/transport/"
# CW decoder: DeepCW model + metadata (AGPL-3.0, e04/deepcw-engine) and the
# ONNX Runtime Web wasm backend it runs on (MIT), both loaded lazily by
# cw-decoder-worker.js the first time DECODE is pressed.
cp "$SHARED"/models/deepcw.onnx "$SHARED"/models/deepcw.onnx.json "$SHARED"/models/deepcw-LICENSE "$DIST/models/"
# RTTY decoder: DeepRTTY model + metadata (MIT, e04/DeepRTTY), same runtime,
# loaded lazily by rtty-decoder-worker.js when the RTTY bar opens.
cp "$SHARED"/models/deeprtty.onnx "$SHARED"/models/deeprtty.onnx.json "$SHARED"/models/deeprtty-LICENSE "$DIST/models/"
mkdir -p "$DIST/ort"
cp "$SHARED"/ort/* "$DIST/ort/"
cp "$SHARED"/digits/*.png   "$DIST/digits/"
# APRS map: vendored Leaflet + hessu/aprs-symbols sprite sheets
# (lazy-loaded by packet.js when the map pane is expanded).
mkdir -p "$DIST/leaflet" "$DIST/aprs-symbols"
cp "$SHARED"/leaflet/leaflet.js "$SHARED"/leaflet/leaflet.css "$SHARED"/leaflet/LICENSE "$DIST/leaflet/"
cp "$SHARED"/aprs-symbols/*.png "$SHARED"/aprs-symbols/COPYRIGHT.md "$DIST/aprs-symbols/"
# Recorder: vendored lamejs MP3 encoder (loaded by recorder.js in a worker).
mkdir -p "$DIST/lamejs"
cp "$SHARED"/lamejs/lame.min.js "$SHARED"/lamejs/LICENSE "$DIST/lamejs/"

# Contest keyer voice: vendored Piper TTS runtime (onnxruntime-web + piper_phonemize),
# loaded by voice-tts.mjs in a worker; voices are fetched at run time.
mkdir -p "$DIST/piper"
cp "$SHARED"/piper/*.js "$SHARED"/piper/*.mjs "$SHARED"/piper/*.wasm "$SHARED"/piper/*.data \
   "$SHARED"/piper/voices.json "$SHARED"/piper/LICENSE.* "$SHARED"/piper/COPYING.* "$DIST/piper/"
# Contest keyer: the default letter clips (tools/build-contest-letters.py).
mkdir -p "$DIST/contest-letters"
cp "$SHARED"/contest-letters/*.wav "$SHARED"/contest-letters/phrases.json "$SHARED"/contest-letters/README.md "$DIST/contest-letters/"
# WASM modem(s) — only included if already built. tools/build-direwolf-wasm.sh
# is a separate one-off step (requires Emscripten); a missing dist/wasm/* is
# treated as "this build doesn't include packet" rather than a hard error.
if ls "$SRC"/wasm/*.mjs >/dev/null 2>&1; then
    cp "$SRC"/wasm/*.mjs   "$DIST/wasm/"
fi
if ls "$SRC"/wasm/*.html >/dev/null 2>&1; then
    cp "$SRC"/wasm/*.html  "$DIST/wasm/"
fi
# The modems' JS hosts and workers (direwolf-modem.js, dv-modem.js,
# dv-modem-worker.js).
if ls "$SRC"/wasm/*.js >/dev/null 2>&1; then
    cp "$SRC"/wasm/*.js "$DIST/wasm/"
fi
# RADE emits a separate .wasm payload (not SINGLE_FILE) so the browser can
# cache the modem binary independently from the loader.
if ls "$SRC"/wasm/*.wasm >/dev/null 2>&1; then
    cp "$SRC"/wasm/*.wasm "$DIST/wasm/"
fi
# MIT notice of the sstv crate compiled into sstv.wasm.
cp "$SRC"/wasm/sstv-LICENSE "$DIST/wasm/"

# Digital voice: the networks of Mondrian, Mondrian Lite, NORA V1, NORA V2 and
# PACE V1 (N4IP, MIT), straight from the three submodules.  wasm/vocoder.wasm is code
# only; wasm/dv-modem-worker.js fetches the one file a mode needs when it is
# first switched on and checks its SHA-256.  Without the submodules the
# bundle is built without them and those modes say why they cannot start.
MONDRIAN_DIR="$REPO_ROOT/resources/mondrian-vocoder"
NORA_DIR="$REPO_ROOT/resources/nora-vocoder"
if [ -f "$MONDRIAN_DIR/weights/mondrian.bin" ] && [ -f "$NORA_DIR/v2/weights/nora2.bin" ]; then
    cp "$MONDRIAN_DIR/weights/mondrian.bin" "$MONDRIAN_DIR/weights/mondrian_lite.bin" "$DIST/models/"
    cp "$NORA_DIR/weights/nora.bin" "$NORA_DIR/v2/weights/nora2.bin" "$DIST/models/"
    cp "$MONDRIAN_DIR/LICENSE" "$DIST/models/mondrian-LICENSE"
    cp "$NORA_DIR/LICENSE" "$DIST/models/nora-LICENSE"
else
    echo "WARNING: resources/mondrian-vocoder or resources/nora-vocoder is not checked out:" >&2
    echo "  the bundle has no weights for Mondrian and NORA.  Run:" >&2
    echo "  git submodule update --init resources/mondrian-vocoder resources/nora-vocoder" >&2
fi

PACE_DIR="$REPO_ROOT/resources/pace-vocoder"
if [ -f "$PACE_DIR/weights/pace.bin" ]; then
    cp "$PACE_DIR/weights/pace.bin" "$DIST/models/"
    cp "$PACE_DIR/LICENSE" "$DIST/models/pace-LICENSE"
else
    echo "WARNING: resources/pace-vocoder is not checked out: the bundle has no weights" >&2
    echo "  for PACE V1.  Run: git submodule update --init resources/pace-vocoder" >&2
fi

# The weights of RADE2-RX (N4IP, BSD-2-Clause), the second receiver of RADE
# V2, in the same way: its code is in wasm/rade.wasm, the file is fetched by
# those who choose it.
RADE2RX_DIR="$REPO_ROOT/resources/rade2-rx"
if [ -f "$RADE2RX_DIR/voice.bin" ]; then
    cp "$RADE2RX_DIR/voice.bin" "$DIST/models/rade2rx.bin"
    cp "$RADE2RX_DIR/LICENSE"   "$DIST/models/rade2rx-LICENSE"
else
    echo "WARNING: resources/rade2-rx is not checked out: the bundle has no weights for" >&2
    echo "  the RADE2-RX receiver.  Run: git submodule update --init resources/rade2-rx" >&2
fi

# FT8/FT4 module + sourcemap (the index.html imports it from /ft8ts.mjs)
cp "$FT8/ft8ts.mjs"     "$DIST/"
cp "$FT8/ft8ts.mjs.map" "$DIST/"

# Optional: GitHub Pages custom-domain marker. Drop a CNAME file into
# resources/web-standalone/ once you've picked the domain, and every build
# (CI included) will publish with it.
if [ -f "$SRC/CNAME" ]; then
    cp "$SRC/CNAME" "$DIST/"
fi

# Tiny README
cat > "$DIST/README.md" <<'EOF'
# wfweb Standalone

This is the fully self-contained browser-only build of the wfweb
frontend. It controls an Icom transceiver directly over Web Serial — no
server process required. (For LAN-attached rigs, FreeDV 700D/700E/1600,
or unattended-server features, use **wfweb Server** instead.)

## Local testing

```
../tools/serve-static.py
```

Open `http://localhost:8000` in Chrome or Edge. Localhost is a secure
context, so Web Serial works without HTTPS. The bundled serve-static.py
sends `Cache-Control: no-store` to avoid browser-cache surprises during
iterative development. Plain `python3 -m http.server` works too but
caches aggressively.

Click the dot in the top-right corner → **Connect rig**. Pick the rig's
USB serial port from the OS picker. wfweb auto-probes common baud rates
(19200, 115200, 9600, …) and identifies the rig from its CI-V address;
no manual selection needed.

Subsequent visits auto-reconnect to the same port without a picker.

## Public hosting

Drop this directory onto any HTTPS static host (GitHub Pages, Netlify,
Cloudflare Pages, …). HTTPS is required by the Web Serial API on
non-localhost origins.

## Browser support

Web Serial is implemented in Chromium-family browsers (Chrome, Edge,
Opera, Brave, Arc). Firefox / Safari users can't use this build.

## What works in this build

- Full CI-V control: VFOs, mode + filter, PTT, gains, scope / waterfall,
  memories, P.AMP / ATT, AGC, NB / NR / NOTCH, MON, …
- RX and TX audio (mic via getUserMedia, RX via PCM stream from the rig)
- FT8 / FT4 decode and reply
- CW decode (DeepCW neural decoder on in-browser ONNX Runtime, ggmorse fallback) and CW keying
- RTTY decode (DeepRTTY neural decoder, same runtime, classic FSK fallback) and AFSK keying
- AX.25 packet — 300 / 1200 / 9600 baud — including APRS heard-stations,
  beacon scheduler, connected-mode terminal, and YAPP file transfer
- FreeDV RADE V2 digital voice (browser-side WebAssembly modem)

## Use the Server build for

- LAN-attached rigs (IC-7300 Mk2, IC-9700, IC-7610 LAN, …)
- PSK Reporter / FreeDV Reporter spotting
- Multi-user, headless, or unattended deployments
- Non-Chromium browsers (Firefox, Safari, …)
EOF

# Single source of truth for the user-facing version: include/wfweb_version.h.
# Server (C++) reads it via #include; Standalone reads it here so both builds
# report the same number.
WFWEB_SEMVER="$(grep -E '#define WFWEB_VERSION' "$REPO_ROOT/include/wfweb_version.h" | grep -oE '[0-9]+\.[0-9]+\.[0-9]+' | head -1)"
if [ -z "$WFWEB_SEMVER" ]; then
    echo "ERROR: could not extract WFWEB_VERSION from $REPO_ROOT/include/wfweb_version.h" >&2
    exit 1
fi

# Cache-bust every local asset URL with ?v=<...>. WFWEB_BUILD_VERSION lets
# CI override with a clean commit SHA (see .github/workflows/pages.yml). For
# local builds we always tack on a timestamp so iterative rebuilds bust the
# cache even when HEAD hasn't moved.
if [ -z "${WFWEB_BUILD_VERSION:-}" ]; then
    SHA="$(git -C "$REPO_ROOT" rev-parse --short=12 HEAD 2>/dev/null || echo dev)"
    WFWEB_BUILD_VERSION="${WFWEB_SEMVER}-${SHA}-$(date -u +%s)"
fi

# What the page shows: the release number, or <version>+dev.<commit> when this
# is not the tagged release (same rules as the server, tools/build-id.sh).
WFWEB_SHOWN_VERSION="$("$REPO_ROOT/tools/build-id.sh")"
"$REPO_ROOT/tools/fingerprint-static.py" "$DIST" "$WFWEB_BUILD_VERSION" "$WFWEB_SHOWN_VERSION"

echo
echo "Static bundle written to: $DIST"
echo
echo "  ls $DIST"
ls "$DIST"
echo
echo "Test locally:"
echo "  $REPO_ROOT/tools/serve-static.py"
echo "  → open http://localhost:8000 in Chrome/Edge"
