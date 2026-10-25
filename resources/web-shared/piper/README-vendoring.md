# Piper TTS runtime — vendored subset

The browser-side text-to-speech engine behind the voice keyer
(`resources/web-shared/voice-tts.mjs`, both builds). Everything in this
directory is fetched and pinned by `tools/vendor-piper.sh`; nothing here is
edited by hand. The voice models are **not** vendored: the bridge downloads
them on demand from Hugging Face (or a mirror set with `setBaseUrl`) and
keeps them in Cache Storage (`wf-piper-voices`).

Re-vendor with `tools/vendor-piper.sh` (everything) or
`tools/vendor-piper.sh --catalog` (only `voices.json`). To update, bump the
pins at the top of the script, re-run, commit the result and update the
table below.

## onnxruntime-web 1.30.0 (MIT)

| File | Size | Role |
|------|------|------|
| `ort.wasm.min.js` | 50 KB | WASM-only ORT entry, classic script (`importScripts` in the Blob worker) |
| `ort-wasm-simd-threaded.mjs` | 24 KB | Emscripten glue, loaded by the entry via `import()` from `env.wasm.wasmPaths.mjs` |
| `ort-wasm-simd-threaded.wasm` | 14.2 MB | The runtime (SIMD) |
| `LICENSE.onnxruntime` | | MIT, from the `v1.30.0` tag |

Source: npm tarball `onnxruntime-web-1.30.0.tgz`, sha256
`d2228df7e4616bc3348bf504ee888f3bec43789a273f0a63f3e68d203ce3bf71`
(git tag `v1.30.0` = `f2c39fe2f838cf35ce7da92824f5a5e3ee6e88a7`).

Since ORT 1.19 there is no separate single-threaded artifact: the one
`*-threaded.wasm` serves both cases and the loader runs it on one thread
when `SharedArrayBuffer` is unavailable, which is always the case for wfweb
(the page is not cross-origin isolated). `voice-tts.mjs` sets
`env.wasm.numThreads = 1` explicitly so the loader does not warn. Verified
in headless Chromium without COOP/COEP headers (`tests/voice_tts_smoke.mjs`).

## piper_phonemize + espeak-ng, compiled to WASM

| File | Size | Role |
|------|------|------|
| `piper_phonemize.js` | 121 KB | Emscripten glue, `MODULARIZE`, factory `createPiperPhonemize`, classic script |
| `piper_phonemize.wasm` | 635 KB | piper_phonemize CLI + espeak-ng |
| `piper_phonemize.data` | 18.1 MB | espeak-ng-data (all languages' dictionaries and voices), preloaded at `/espeak-ng-data` |
| `LICENSE.piper-phonemize` | | MIT (Michael Hansen) |
| `COPYING.espeak-ng` | | GPLv3 — fine inside GPLv3 wfweb |

Source: npm tarball `@diffusionstudio/piper-wasm@1.0.0`, sha256
`e5be7f15b3ec42b09fca3616db2ce3e2cf83faacc9c291c400ccf48a9d85c803`
(gitHead `69522c832bd52d7c16389e9a8aee568065027689`, 2024-07-05). That package
is the published build of the
[wide-video/piper-wasm](https://github.com/wide-video/piper-wasm) recipe
(the same binaries ship in `piper-wasm@0.1.4` and power `@diffusionstudio/vits-web`):

- emsdk 3.1.47, `-O3 -s INVOKE_RUN=0 -s MODULARIZE=1 -s EXPORT_NAME=createPiperPhonemize -s EXPORTED_FUNCTIONS=[_main] -s EXPORTED_RUNTIME_METHODS=[callMain,FS] --preload-file espeak-ng-data@/espeak-ng-data`
- [wide-video/piper-phonemize](https://github.com/wide-video/piper-phonemize)
  @ `cfff8e52ebaea37c7e953ae2d06b174acb827ac4` (2024-04-02): rhasspy/piper-phonemize
  with the `--input` JSON argument and the Emscripten fixes; its `main()` is
  what the bridge drives with `callMain([...])`, one JSON line per input on stdout
- [rhasspy/espeak-ng](https://github.com/rhasspy/espeak-ng)
  @ `8593723f10cfd9befd50de447f14bf0a9d2a14a4` (2023-11-27), Piper's espeak-ng fork

The CLI is invoked per synthesis as
`-l <espeak.voice> --input [{"text": ...}] --espeak_data /espeak-ng-data --allow_missing_phonemes`;
the output's `phonemes` are mapped to ids with the model's own
`phoneme_id_map`, its `phoneme_ids` only tell the bridge where the sentences
end.

Rebuilding from source instead (if the npm package ever disappears) is the
recipe in the piper-wasm README linked above; it needs autotools for the
native espeak-ng pass that generates `espeak-ng-data`, then the Emscripten
pass. Drop the three outputs here and record the new hashes.

## voices.json — the Piper catalog, trimmed

Generated from `https://huggingface.co/rhasspy/piper-voices/resolve/v1.0.0/voices.json`
(the release the bridge downloads from, `PIPER_VOICES_URL`) keeping the
`x_low`, `low` and `medium` voices (133 of 142; `high` is 60–120 MB per voice
and no better on a 2.4 kHz SSB channel). One object per voice:

```
{ key, name, language: {code, name_english, country_english}, quality,
  path, sizeBytes, sampleRate, numSpeakers }
```

`path` is the directory under the release (`<base>/<path>/<key>.onnx` and
`.onnx.json`); `sampleRate` comes from each voice's `.onnx.json` (the upstream
catalog does not carry it: 16 kHz for x_low/low, 22.05 kHz for medium, one
medium voice at 44.1 kHz) — the bridge resamples everything to the page's
12 kHz TX rate. `numSpeakers > 1` voices need a `sid`; `synth(text,
{speaker})` picks one, default 0.
