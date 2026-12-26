#!/bin/sh
# Build the Standalone build's RADE V2 modem: the digital voice engine
# (src/dvengine.cpp + src/dvcodecs.cpp + src/radev2codec.cpp, the same
# sources the server compiles), freedv/rade_c 2.x, N4IP's RADE2-RX (the
# second receiver, resources/rade2-rx), FreeDV's rade_text, the speex resampler and
# RADE's patched Opus (LPCNet, FARGAN, OSCE), as one WebAssembly ES module.
#
# Output: resources/web-standalone/wasm/rade.mjs + rade.wasm (committed).
# Loaded by resources/web-standalone/wasm/dv-modem-worker.js.
#
# NOT SINGLE_FILE: the .wasm carries the model weights; as a file of its own
# the browser caches it and it is fetched only when digital voice is first
# switched on.  The weights of RADE2-RX are not in it: the worker fetches
# models/rade2rx.bin when that receiver is chosen.
#
# Requires: emcc on PATH (Emscripten 3.1.25 or later), and the native build
# of the submodule, which fetches and patches Opus:
#   cmake -S resources/rade_c -B resources/rade_c/build -DCMAKE_BUILD_TYPE=Release
#   cmake --build resources/rade_c/build
#
# Everything of Opus that the modem does not call (SILK, CELT's codec, the
# encoder) sits in libopus.a and is left out by the linker.

set -e

REPO_ROOT="$(cd "$(dirname "$0")/.." && pwd)"
RADE_DIR="${RADE_DIR:-$REPO_ROOT/resources/rade_c}"
SRC="$RADE_DIR/src"
RADE2RX_DIR="$REPO_ROOT/resources/rade2-rx"
RADE2RX_SHIM="$REPO_ROOT/resources/rade2-rx-shim"
SHIM="$REPO_ROOT/resources/dv-shim/wfweb_dv_wasm.cpp"
# The WASM build tree stays outside the submodule, or the parent repository
# would report it as untracked content there.
WASM_BUILD_DIR="$REPO_ROOT/build-wasm/rade"
OBJ_DIR="$WASM_BUILD_DIR/obj"
OPUS_NATIVE_SRC="$RADE_DIR/build/build_opus-prefix/src/build_opus"
OPUS_WASM_SRC="$WASM_BUILD_DIR/build_opus"
OPUS_WASM_LIB="$OPUS_WASM_SRC/.libs/libopus.a"
OUT_DIR="$REPO_ROOT/resources/web-standalone/wasm"
OUT_MJS="$OUT_DIR/rade.mjs"
JOBS="$(getconf _NPROCESSORS_ONLN 2>/dev/null || echo 4)"
# Flags for Opus and for our own C / C++ alike.  -msse4.1 lets Opus's
# neural code (dnn/vec_avx.h) take its SSE path, which Emscripten maps onto
# WebAssembly SIMD (already required by -msimd128); without it that code is
# scalar ("Compiling without any vectorization") and the receiver costs 3.5
# times as much (0.15 against 0.045 s per second of audio under node on a
# laptop, 2026-12-25).
WASM_CFLAGS="${WASM_CFLAGS:--O3 -msimd128 -msse4.1}"

if ! command -v emcc >/dev/null 2>&1; then
    echo "ERROR: emcc not on PATH - install Emscripten first." >&2
    echo "  https://emscripten.org/docs/getting_started/downloads.html" >&2
    exit 1
fi
if [ ! -f "$SRC/rade_speech.h" ]; then
    echo "ERROR: $RADE_DIR is not rade_c 2.x - run: git submodule update --init resources/rade_c" >&2
    exit 1
fi
if [ ! -f "$RADE2RX_DIR/c/rx2.c" ]; then
    echo "ERROR: $RADE2RX_DIR is empty - run: git submodule update --init resources/rade2-rx" >&2
    exit 1
fi
if [ ! -d "$OPUS_NATIVE_SRC" ]; then
    echo "ERROR: Opus source not found at $OPUS_NATIVE_SRC" >&2
    echo "  Build the submodule natively first, so that CMake fetches and patches Opus:" >&2
    echo "    cmake -S $RADE_DIR -B $RADE_DIR/build -DCMAKE_BUILD_TYPE=Release && cmake --build $RADE_DIR/build" >&2
    exit 1
fi

mkdir -p "$OUT_DIR" "$WASM_BUILD_DIR"

# The cached Opus belongs to one pin of the submodule and one set of flags.
# A tree left from another pin still links, and gives a module that aborts
# in the receiver (an Opus built for RADE V1 under the RADE V2 sources:
# "assertion failed: layer->nb_inputs <= MAX_CONV_INPUTS_ALL", 2026-12-25).
STAMP="$WASM_BUILD_DIR/.built-for"
WANT="$(git -C "$RADE_DIR" rev-parse HEAD 2>/dev/null || echo unknown) $WASM_CFLAGS"
if [ "$(cat "$STAMP" 2>/dev/null)" != "$WANT" ]; then
    if [ -d "$OPUS_WASM_SRC" ] || [ -d "$OBJ_DIR" ]; then
        echo "==> $WASM_BUILD_DIR was built for another pin or other flags: starting over"
    fi
    rm -rf "$OPUS_WASM_SRC" "$OBJ_DIR"
fi
mkdir -p "$OBJ_DIR"

# -----------------------------------------------------------------------------
# Step 1: libopus.a for WASM (cached for the submodule's pin and
# WASM_CFLAGS; delete build-wasm/rade to redo it by hand)
# -----------------------------------------------------------------------------
if [ ! -f "$OPUS_WASM_LIB" ]; then
    echo "==> Building Opus (LPCNet, FARGAN, OSCE) for WASM"
    if [ ! -d "$OPUS_WASM_SRC" ]; then
        echo "    copying the patched Opus source tree"
        cp -a "$OPUS_NATIVE_SRC" "$OPUS_WASM_SRC"
        # The native build's objects came along.
        ( cd "$OPUS_WASM_SRC" && make distclean >/dev/null 2>&1 || true )
    fi
    cd "$OPUS_WASM_SRC"
    if [ ! -f Makefile ]; then
        # The flags of the submodule's own build (cmake/BuildOpus.cmake);
        # --host says we cross-compile, so configure does not try to run
        # what it builds; no assembly and no run-time CPU detection on wasm.
        emconfigure ./configure \
            --host=wasm32-unknown-emscripten \
            --disable-maintainer-mode \
            --with-pic \
            --enable-osce \
            --enable-dred \
            --disable-shared \
            --disable-doc \
            --disable-extra-programs \
            --disable-asm \
            --disable-rtcd \
            CFLAGS="$WASM_CFLAGS"
    fi
    emmake make -j"$JOBS"
    cd "$REPO_ROOT"
fi
if [ ! -f "$OPUS_WASM_LIB" ]; then
    echo "ERROR: the Opus WASM build did not produce $OPUS_WASM_LIB" >&2
    exit 1
fi
printf '%s\n' "$WANT" > "$STAMP"
ls -lh "$OPUS_WASM_LIB" | awk '{print "    libopus.a (wasm): "$5}'

# -----------------------------------------------------------------------------
# Step 2: compile.  The library's sources are upstream's rade_objects list
# (src/CMakeLists.txt), the one wfweb.pro compiles on macOS and Windows:
# rade_api.c serves V1 and V2 from one context, so the V1 files are needed
# to link although only V2 is opened.
# -----------------------------------------------------------------------------
RADE_C="
    rade_api.c rade_speech.c
    rade_enc.c rade_dec.c rade_enc_data.c rade_dec_data.c
    rade_dsp.c rade_ofdm.c rade_bpf.c rade_acq.c rade_tx.c rade_rx.c
    rade_enc_v2.c rade_dec_v2.c rade_sync.c
    rade_enc_v2_data.c rade_dec_v2_data.c rade_sync_data.c
    rade_v2_ofdm.c rade_tx_v2.c rade_rx_v2.c
"
# Opus's internals ahead of the library's own directory, as in upstream's
# build: both have a kiss_fft.h and Opus's headers need Opus's.
RADE_INC="-I$OPUS_WASM_SRC/dnn -I$OPUS_WASM_SRC/celt -I$OPUS_WASM_SRC/include -I$OPUS_WASM_SRC -I$OPUS_WASM_SRC/silk -I$SRC"

echo "==> Compiling rade_c"
OBJS=""
for f in $RADE_C; do
    o="$OBJ_DIR/${f%.c}.o"
    emcc $WASM_CFLAGS $RADE_INC -DIS_BUILDING_RADE_API=1 \
        -Wno-unused-parameter -c "$SRC/$f" -o "$o"
    OBJS="$OBJS $o"
done

# RADE2-RX has files and functions of the same names as rade_c's: objects of
# their own names, only its own include directories, and rename.h over its
# functions (as in wfweb.pro).  No -ffast-math: the sources refuse it.
echo "==> Compiling RADE2-RX"
for f in c/rx2.c c/voice.c c/text.c \
         rx/src/rade_rx_v2.c rx/src/rade_v2_ofdm.c rx/src/rade_dsp.c rx/src/rade_bpf.c; do
    o="$OBJ_DIR/r2x_$(basename "${f%.c}").o"
    emcc $WASM_CFLAGS -std=c11 -DRADE_NO_OPUS -include "$RADE2RX_SHIM/rename.h" \
        -I"$RADE2RX_DIR/rx/src" -I"$RADE2RX_DIR/c" -c "$RADE2RX_DIR/$f" -o "$o"
    OBJS="$OBJS $o"
done

echo "==> Compiling the resampler, rade_text, the engine and the shim"
emcc $WASM_CFLAGS -I"$REPO_ROOT/src/audio/resampler" \
    -DOUTSIDE_SPEEX=1 -DRANDOM_PREFIX=wf -DFLOATING_POINT=1 -DEXPORT= \
    -c "$REPO_ROOT/src/audio/resampler/resample.c" -o "$OBJ_DIR/resample.o"
OBJS="$OBJS $OBJ_DIR/resample.o"

CXX_INC="-I$REPO_ROOT/include -I$REPO_ROOT/src -I$REPO_ROOT/src/audio/resampler -I$REPO_ROOT/resources/rade-text -I$RADE2RX_SHIM -I$SRC"
# The other digital voice modes are a module of their own
# (tools/build-vocoder-wasm.sh).
CXX_DEFS="-DOUTSIDE_SPEEX=1 -DRANDOM_PREFIX=wf -DWFWEB_DV_WITHOUT_VOCODERS"
for f in \
    "$REPO_ROOT/resources/rade-text/pipeline/rade_text.cpp" \
    "$REPO_ROOT/src/dvengine.cpp" \
    "$REPO_ROOT/src/dvcodecs.cpp" \
    "$REPO_ROOT/src/radev2codec.cpp" \
    "$SHIM"; do
    o="$OBJ_DIR/$(basename "${f%.cpp}").o"
    em++ $WASM_CFLAGS -std=c++17 -fno-exceptions -fno-rtti $CXX_INC $CXX_DEFS -c "$f" -o "$o"
    OBJS="$OBJS $o"
done

# -----------------------------------------------------------------------------
# Step 3: link.  node is in ENVIRONMENT for tests/dv_modem_sim.mjs, which
# runs the real worker and this module under node.  FS is how the worker
# hands the module the weights of RADE2-RX.
# -----------------------------------------------------------------------------
echo "==> Linking $OUT_MJS"
# Linked at -O2 (the objects stay at WASM_CFLAGS): from -O3 up the link
# renames the wasm's exports to "a", "b", ..., and DECLARE_ASM_MODULE_EXPORTS=0,
# which would keep them, is refused with MODULARIZE.  The names are how
# tests/test_dv_modem_sim.py tells this build from an older module.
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
    $OBJS \
    "$OPUS_WASM_LIB"

echo
echo "Built: $OUT_MJS"
ls -lh "$OUT_MJS" "${OUT_MJS%.mjs}.wasm" 2>/dev/null | awk '{print "  "$NF": "$5}'
