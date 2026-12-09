#!/bin/sh
# Vendor the browser-side Piper text-to-speech runtime into
# resources/web-shared/piper/ (both builds load it from there; the voice
# models themselves are *not* vendored — voice-tts.mjs downloads them on
# demand from Hugging Face and keeps them in Cache Storage).
#
# Re-runnable: downloads into a temp dir, verifies every tarball against the
# pinned checksum, then replaces the files in the destination. No submodule —
# bump the pins below, re-run, commit the result, and update
# resources/web-shared/piper/README-vendoring.md.
#
# Usage:
#   tools/vendor-piper.sh            # runtime + licenses + voices.json
#   tools/vendor-piper.sh --catalog  # only regenerate voices.json
#
# Needs: curl, tar, sha256sum, python3 (catalog), xargs.

set -eu

REPO_ROOT="$(cd "$(dirname "$0")/.." && pwd)"
DEST="$REPO_ROOT/resources/web-shared/piper"

# ---- pins -------------------------------------------------------------------
# onnxruntime-web: npm tarball. Since 1.19 ORT ships one wasm artifact for both
# threaded and single-threaded use; without SharedArrayBuffer (the page is not
# cross-origin isolated) the loader falls back to one thread by itself.
ORT_VERSION="1.30.0"                                   # tag v1.30.0 = f2c39fe2f838cf35ce7da92824f5a5e3ee6e88a7
ORT_TARBALL="https://registry.npmjs.org/onnxruntime-web/-/onnxruntime-web-${ORT_VERSION}.tgz"
ORT_SHA256="d2228df7e4616bc3348bf504ee888f3bec43789a273f0a63f3e68d203ce3bf71"
ORT_LICENSE="https://raw.githubusercontent.com/microsoft/onnxruntime/v${ORT_VERSION}/LICENSE"

# piper_phonemize (espeak-ng inside) compiled to WASM: the @diffusionstudio
# npm package is the published output of the wide-video/piper-wasm recipe
# (emsdk 3.1.47, wide-video/piper-phonemize + rhasspy/espeak-ng, see README).
PIPER_WASM_VERSION="1.0.0"                             # gitHead 69522c832bd52d7c16389e9a8aee568065027689
PIPER_WASM_TARBALL="https://registry.npmjs.org/@diffusionstudio/piper-wasm/-/piper-wasm-${PIPER_WASM_VERSION}.tgz"
PIPER_WASM_SHA256="e5be7f15b3ec42b09fca3616db2ce3e2cf83faacc9c291c400ccf48a9d85c803"
PIPER_PHONEMIZE_COMMIT="cfff8e52ebaea37c7e953ae2d06b174acb827ac4"   # wide-video/piper-phonemize, 2024-04-02
PIPER_PHONEMIZE_LICENSE="https://raw.githubusercontent.com/wide-video/piper-phonemize/${PIPER_PHONEMIZE_COMMIT}/LICENSE.md"
ESPEAK_NG_COMMIT="8593723f10cfd9befd50de447f14bf0a9d2a14a4"         # rhasspy/espeak-ng, 2023-11-27
ESPEAK_NG_LICENSE="https://raw.githubusercontent.com/rhasspy/espeak-ng/${ESPEAK_NG_COMMIT}/COPYING"

# Voice catalog: the Piper voices release the bridge downloads from.
PIPER_VOICES_BASE="https://huggingface.co/rhasspy/piper-voices/resolve/v1.0.0/"
# -----------------------------------------------------------------------------

WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT INT TERM

fetch() { # url dest
    echo "  fetch $1"
    curl -fsSL --retry 3 -o "$2" "$1"
}
verify() { # file sha256
    echo "$2  $1" | sha256sum -c --quiet - || { echo "ERROR: checksum mismatch for $1" >&2; exit 1; }
}

mkdir -p "$DEST"

if [ "${1:-}" != "--catalog" ]; then
    echo "== onnxruntime-web ${ORT_VERSION}"
    fetch "$ORT_TARBALL" "$WORK/ort.tgz"
    verify "$WORK/ort.tgz" "$ORT_SHA256"
    mkdir -p "$WORK/ort"
    tar xzf "$WORK/ort.tgz" -C "$WORK/ort" \
        package/dist/ort.wasm.min.js \
        package/dist/ort-wasm-simd-threaded.mjs \
        package/dist/ort-wasm-simd-threaded.wasm
    fetch "$ORT_LICENSE" "$WORK/LICENSE.onnxruntime"

    echo "== @diffusionstudio/piper-wasm ${PIPER_WASM_VERSION}"
    fetch "$PIPER_WASM_TARBALL" "$WORK/piper.tgz"
    verify "$WORK/piper.tgz" "$PIPER_WASM_SHA256"
    mkdir -p "$WORK/piper"
    tar xzf "$WORK/piper.tgz" -C "$WORK/piper" \
        package/build/piper_phonemize.js \
        package/build/piper_phonemize.wasm \
        package/build/piper_phonemize.data
    fetch "$PIPER_PHONEMIZE_LICENSE" "$WORK/LICENSE.piper-phonemize"
    fetch "$ESPEAK_NG_LICENSE" "$WORK/COPYING.espeak-ng"

    cp "$WORK"/ort/package/dist/ort.wasm.min.js \
       "$WORK"/ort/package/dist/ort-wasm-simd-threaded.mjs \
       "$WORK"/ort/package/dist/ort-wasm-simd-threaded.wasm \
       "$WORK"/piper/package/build/piper_phonemize.js \
       "$WORK"/piper/package/build/piper_phonemize.wasm \
       "$WORK"/piper/package/build/piper_phonemize.data \
       "$WORK"/LICENSE.onnxruntime "$WORK"/LICENSE.piper-phonemize "$WORK"/COPYING.espeak-ng \
       "$DEST/"
fi

echo "== voice catalog"
fetch "${PIPER_VOICES_BASE}voices.json" "$WORK/voices.json"
# Keep x_low / low / medium (high is 60-120 MB per voice and no better on a
# 2.4 kHz SSB channel). The catalog does not carry the sample rate; it is in
# each voice's .onnx.json, so fetch those (small) and fold it in.
python3 - "$WORK/voices.json" "$WORK/configs.txt" <<'EOF'
import json, sys
cat = json.load(open(sys.argv[1]))
keep = [v for v in cat.values() if v["quality"] in ("x_low", "low", "medium")]
with open(sys.argv[2], "w") as f:
    for v in keep:
        onnx = next(p for p in v["files"] if p.endswith(".onnx"))
        f.write(onnx + ".json\n")
EOF
mkdir -p "$WORK/cfg"
# one request per voice config, 8 in flight, saved under the catalog path
( cd "$WORK/cfg" && xargs -P 8 -I{} sh -c 'mkdir -p "$(dirname "{}")" && curl -fsSL --retry 3 -o "{}" "'"$PIPER_VOICES_BASE"'{}"' < "$WORK/configs.txt" )
python3 - "$WORK/voices.json" "$WORK/cfg" "$DEST/voices.json" <<'EOF'
import json, os, sys
cat = json.load(open(sys.argv[1]))
cfgdir, out = sys.argv[2], sys.argv[3]
voices = []
for v in cat.values():
    if v["quality"] not in ("x_low", "low", "medium"):
        continue
    onnx = next(p for p in v["files"] if p.endswith(".onnx"))
    cfg = json.load(open(os.path.join(cfgdir, onnx + ".json")))
    lang = v["language"]
    voices.append({
        "key": v["key"],
        "name": v["name"],
        "language": {"code": lang["code"], "name_english": lang["name_english"], "country_english": lang["country_english"]},
        "quality": v["quality"],
        "path": os.path.dirname(onnx),
        "sizeBytes": v["files"][onnx]["size_bytes"],
        "sampleRate": cfg["audio"]["sample_rate"],
        "numSpeakers": v["num_speakers"],
    })
order = {"medium": 0, "low": 1, "x_low": 2}
voices.sort(key=lambda v: (v["language"]["code"], v["name"], order[v["quality"]]))
with open(out, "w") as f:
    json.dump(voices, f, separators=(",", ":"), ensure_ascii=False)
    f.write("\n")
print(f"  {len(voices)} voices -> {out}")
EOF

echo "== done: $DEST"
ls -la "$DEST"
