#!/bin/sh
# Compile the vendored JTTY modem to a WASM ES module. JTTY is browser-side
# in both wfweb builds (like JS8 and SSTV): the module runs in
# web-shared/jtty-worker.js for receive and on the page for the packer.
#
# Output: resources/web-standalone/wasm/jtty.mjs (wasm inlined, committed)
#
# Requires: emcc on PATH (emsdk: `. ~/emsdk/emsdk_env.sh`).
#
# Scope: the OpenX6100 JTTY modem (frame search, soft-decision tail-biting
# decoder, source grammar, text packer, 4-GFSK modulator) behind the flat
# C API of resources/jtty-src/wfweb_jtty_wasm.c. The receiver's worker
# thread is never started (no pthreads in the page: it would need
# SharedArrayBuffer); its mutex calls link against Emscripten's
# single-thread stubs. See resources/jtty-src/README-vendoring.md.

set -e

REPO_ROOT="$(cd "$(dirname "$0")/.." && pwd)"
SRC="$REPO_ROOT/resources/jtty-src"
OUT_DIR="$REPO_ROOT/resources/web-standalone/wasm"
OUT_MJS="$OUT_DIR/jtty.mjs"

if ! command -v emcc >/dev/null 2>&1; then
    echo "ERROR: emcc not on PATH — install Emscripten first." >&2
    echo "  https://emscripten.org/docs/getting_started/downloads.html" >&2
    exit 1
fi

mkdir -p "$OUT_DIR"

SOURCES="
    $SRC/src/jtty_proto.c
    $SRC/src/jtty_source.c
    $SRC/src/jtty_pack.c
    $SRC/src/jtty_mod.c
    $SRC/src/jtty_fec.c
    $SRC/src/jtty_demod.c
    $SRC/src/jtty_rx.c
    $SRC/wfweb_jtty_wasm.c
"

# Called from JS (web-shared/jtty.mjs). tests/test_jtty.py checks the list.
EXPORTED_FUNCS='[
  "_wfj_rx_init",
  "_wfj_rx_band",
  "_wfj_rx_psd",
  "_wfj_rx_reset",
  "_wfj_rx_input",
  "_wfj_rx_feed",
  "_wfj_rx_pop",
  "_wfj_psd_pop",
  "_wfj_psd_bins",
  "_wfj_pack_text",
  "_wfj_pack_macro",
  "_wfj_source_decode",
  "_wfj_frame_tones",
  "_wfj_mod_length",
  "_wfj_mod_wave",
  "_malloc",
  "_free"
]'

EXPORTED_RUNTIME='[
  "HEAPU8",
  "HEAPU32",
  "HEAP32",
  "HEAPF32"
]'

# The frame search keeps its work arrays on the stack: 1 MB, as the native
# default is far above Emscripten's 64 KB.
emcc \
    -O3 \
    -I"$SRC/src" \
    -s MODULARIZE=1 \
    -s EXPORT_ES6=1 \
    -s EXPORT_NAME=createJtty \
    -s ENVIRONMENT=web,worker,node \
    -s SINGLE_FILE=1 \
    -s ALLOW_MEMORY_GROWTH=1 \
    -s INITIAL_MEMORY=16777216 \
    -s STACK_SIZE=1048576 \
    -s EXPORTED_FUNCTIONS="$EXPORTED_FUNCS" \
    -s EXPORTED_RUNTIME_METHODS="$EXPORTED_RUNTIME" \
    -o "$OUT_MJS" \
    $SOURCES

echo
echo "Built: $OUT_MJS"
ls -lh "$OUT_MJS" | awk '{print "  size: "$5}'
