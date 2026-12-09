# JTTY modem — vendored from OpenX6100

Upstream: https://github.com/OpenX6100/x6100_gui (`src/jtty/`)
Commit:   23bfdcf6733998e294f761cc8cc915a75fc39e6b
Imported: 2026-12-09
License:  GPL-3.0-or-later (SPDX header in every file; Copyright (c) 2026
          Kris SP2KMO, part of OpenX6100)

JTTY is the keyboard-to-keyboard mode of WSJT-X 3.2+ (4-GFSK, 31.25 baud,
1.888 s frames, a 34-bit source atom behind a CRC-12 and a K=10 tail-biting
convolutional code). This modem was written by its author from the protocol
description in WSJT-X (`lib/jtty/jtty_source_encoding.txt`, `jtty_design.md`):
it contains no WSJT-X code. wfweb compiles it to WebAssembly
(`tools/build-jtty-wasm.sh` -> `resources/web-standalone/wasm/jtty.mjs`) for
both builds; there is no C++ server component.

## Files

`src/` is upstream's `src/jtty/` as it is, all fourteen files:

- `jtty_proto.{c,h}`  constants, CRC-12, convolutional encoder, sync, frame tones
- `jtty_source.{c,h}` the source grammar: atoms to text and back
- `jtty_pack.{c,h}`   text into the fewest atoms; the native F1-F8 forms
- `jtty_mod.{c,h}`    4-GFSK waveform (one-shot)
- `jtty_fec.{c,h}`    soft-decision tail-biting list decoder
- `jtty_demod.{c,h}`  frame search and demodulation
- `jtty_rx.{c,h}`     streaming receiver: a pass every 0.5 s over 4 s of audio

Not from upstream: `wfweb_jtty_wasm.c`, the flat C API the JavaScript side
calls (`resources/web-shared/jtty.mjs`).

## Local patches

One, kept next to the sources as `wfweb-rx-rollover.patch`:

- `src/jtty_rx.c`, `take_frame()`: a message whose text has no room left for
  the next frame is closed and the frame starts a new message in its place.
  Upstream cuts the text at 80 characters (the spec's display limit) and the
  rest of the message is lost. A typed over from WSJT-X carries no EOM until
  PTT drops and runs on for minutes, filler frames included.

No patch is needed for the browser. The receiver's worker thread is never
started (`jtty_rx_start` is not called): `wfweb_jtty_wasm.c` feeds the audio
and calls `jtty_rx_poll()`, which runs the passes that are due on the caller.
The mutex and condition-variable calls link against Emscripten's
single-thread stubs.

## Updating

1. Copy upstream's `src/jtty/*.{c,h}` over `src/`.
2. `patch -p1 < wfweb-rx-rollover.patch` in this directory (or re-make the
   change by hand and refresh the patch with `diff -u`).
3. Update the commit above and in `THIRD_PARTY_LICENSES`.
4. `tools/build-jtty-wasm.sh` (needs Emscripten), commit the new `jtty.mjs`.
5. `pytest tests/test_jtty.py`; `node tests/jtty_codec_sim.mjs --sweep` and
   `--noise 60` say whether the decoder got better or worse.

## What it does not do (2026-12-09)

Measured in `tests/jtty_codec_sim.mjs` and on the WSJT-X sample recording:
half the single frames are copied at about -14.4 dB (2500 Hz), all of them
at -12 dB; WSJT-X's own decoder is better in fades (two frames of the sample
that it copies fail here in the FEC). A false frame passes the CRC and the
grammar about once in an hour or two of noise. A signal 10 dB weaker than
another within two signal widths is dropped as its ghost. The filler
("diddle") frame `<<<<<` is not known to the modem: `jtty.mjs` takes it out.
