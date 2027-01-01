#!/bin/sh
# Build the Standalone build's modem for Mondrian, Mondrian Lite, NORA V1,
# NORA V2 and PACE V1: the digital voice engine (src/dvengine.cpp + src/dvcodecs.cpp +
# src/mondriancodec.cpp, the same sources the server compiles), the four
# libraries of the three submodules (plain C99) and the speex
# resampler, as one WebAssembly ES module.
#
# Output: resources/web-standalone/wasm/vocoder.mjs + vocoder.wasm
# (committed).  Loaded by resources/web-standalone/wasm/dv-modem-worker.js.
#
# Code only: the networks' weights (3 to 15 MB a mode) are not in the module.
# tools/build-static.sh copies them from the submodules to dist/models/ and
# the worker fetches the one a mode needs when it is first switched on,
# checks its SHA-256 and writes it into the module's in-memory file system,
# where src/mondriancodec.cpp opens it (Dv::weightsFile in resources/dv-shim).
#
# Requires: emcc on PATH, and the three submodules:
#   git submodule update --init resources/mondrian-vocoder resources/nora-vocoder resources/pace-vocoder

set -e

REPO_ROOT="$(cd "$(dirname "$0")/.." && pwd)"
MONDRIAN_DIR="${MONDRIAN_DIR:-$REPO_ROOT/resources/mondrian-vocoder}"
NORA_DIR="${NORA_DIR:-$REPO_ROOT/resources/nora-vocoder}"
PACE_DIR="${PACE_DIR:-$REPO_ROOT/resources/pace-vocoder}"
SHIM="$REPO_ROOT/resources/dv-shim/wfweb_dv_wasm.cpp"
OBJ_DIR="$REPO_ROOT/build-wasm/vocoder/obj"
OUT_DIR="$REPO_ROOT/resources/web-standalone/wasm"
OUT_MJS="$OUT_DIR/vocoder.mjs"
# -msse4.1 with -msimd128: the libraries' vector code (GCC / clang vector
# extensions) and the compiler's own vectorizer come out as WebAssembly SIMD.
WASM_CFLAGS="${WASM_CFLAGS:--O3 -msimd128 -msse4.1}"

if ! command -v emcc >/dev/null 2>&1; then
    echo "ERROR: emcc not on PATH - install Emscripten first." >&2
    echo "  https://emscripten.org/docs/getting_started/downloads.html" >&2
    exit 1
fi
for f in "$MONDRIAN_DIR/c/mondrian.c" "$NORA_DIR/c/nora.c" "$NORA_DIR/v2/c/nora2.c" "$PACE_DIR/c/pace.c"; do
    if [ ! -f "$f" ]; then
        echo "ERROR: $f not found - run: git submodule update --init resources/mondrian-vocoder resources/nora-vocoder resources/pace-vocoder" >&2
        exit 1
    fi
done

mkdir -p "$OUT_DIR" "$OBJ_DIR"

# The libraries, with the flags their author builds and tests them with
# (-O3 -ffast-math; they are theirs alone, as in wfweb.pro).
echo "==> Compiling mondrian, nora, nora2"
OBJS=""
for f in "$MONDRIAN_DIR/c/mondrian.c" "$NORA_DIR/c/nora.c" "$NORA_DIR/v2/c/nora2.c"; do
    o="$OBJ_DIR/$(basename "${f%.c}").o"
    emcc $WASM_CFLAGS -ffast-math -std=c99 -c "$f" -o "$o"
    OBJS="$OBJS $o"
done

# PACE: two files, and its author's flags have no -ffast-math.
echo "==> Compiling pace"
for f in "$PACE_DIR/c/pace.c" "$PACE_DIR/c/net.c"; do
    o="$OBJ_DIR/pace_$(basename "${f%.c}").o"
    emcc $WASM_CFLAGS -std=c99 -c "$f" -o "$o"
    OBJS="$OBJS $o"
done

echo "==> Compiling the resampler, the engine and the shim"
emcc $WASM_CFLAGS -I"$REPO_ROOT/src/audio/resampler" \
    -DOUTSIDE_SPEEX=1 -DRANDOM_PREFIX=wf -DFLOATING_POINT=1 -DEXPORT= \
    -c "$REPO_ROOT/src/audio/resampler/resample.c" -o "$OBJ_DIR/resample.o"
OBJS="$OBJS $OBJ_DIR/resample.o"

CXX_INC="-I$REPO_ROOT/include -I$REPO_ROOT/src -I$REPO_ROOT/src/audio/resampler -I$MONDRIAN_DIR/c -I$NORA_DIR/c -I$NORA_DIR/v2/c -I$PACE_DIR/c"
# RADE V2 is a module of its own (tools/build-rade-wasm.sh).
CXX_DEFS="-DOUTSIDE_SPEEX=1 -DRANDOM_PREFIX=wf -DWFWEB_DV_WITHOUT_RADE"
for f in \
    "$REPO_ROOT/src/dvengine.cpp" \
    "$REPO_ROOT/src/dvcodecs.cpp" \
    "$REPO_ROOT/src/mondriancodec.cpp" \
    "$SHIM"; do
    o="$OBJ_DIR/$(basename "${f%.cpp}").o"
    em++ $WASM_CFLAGS -std=c++17 -fno-exceptions -fno-rtti $CXX_INC $CXX_DEFS -c "$f" -o "$o"
    OBJS="$OBJS $o"
done

# node is in ENVIRONMENT for tests/dv_modem_sim.mjs, which runs the real
# worker and this module under node.  FS is how the worker hands the module
# a weights file.  Linked at -O2 for the reason given in build-rade-wasm.sh:
# the exports keep their names.
echo "==> Linking $OUT_MJS"
em++ $WASM_CFLAGS -O2 \
    -s MODULARIZE=1 \
    -s EXPORT_ES6=1 \
    -s ENVIRONMENT=web,worker,node \
    -s ALLOW_MEMORY_GROWTH=1 \
    -s INITIAL_MEMORY=67108864 \
    -s STACK_SIZE=4194304 \
    -s FORCE_FILESYSTEM=1 \
    -s EXPORTED_FUNCTIONS='["_malloc","_free"]' \
    -s EXPORTED_RUNTIME_METHODS='["cwrap","HEAP16","FS"]' \
    -o "$OUT_MJS" \
    $OBJS

echo
echo "Built: $OUT_MJS"
ls -lh "$OUT_MJS" "${OUT_MJS%.mjs}.wasm" 2>/dev/null | awk '{print "  "$NF": "$5}'
