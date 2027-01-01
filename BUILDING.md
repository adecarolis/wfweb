# Building wfweb

## Linux (Ubuntu/Debian)

### Prerequisites

```bash
sudo apt-get install -y \
    qt5-qmake qtbase5-dev libqt5serialport5-dev \
    qtmultimedia5-dev libqt5multimedia5-plugins libqt5websockets5-dev \
    libqt5gamepad5-dev libqt5printsupport5 \
    libopus-dev libeigen3-dev \
    portaudio19-dev librtaudio-dev \
    libhidapi-dev libudev-dev libpulse-dev \
    libqcustomplot-dev \
    cmake autoconf automake libtool curl \
    openssl
```

`cmake`, `autoconf`, `automake`, `libtool` and `curl` are for the RADE V2
submodule, which downloads and builds the Opus it needs.

### Clone

The repository uses git submodules for the FT8/FT4 decoder (`resources/ft8ts`,
required) and the digital voice modems: RADE V2 (`resources/rade_c`), Mondrian
(`resources/mondrian-vocoder`), NORA (`resources/nora-vocoder`), PACE (`resources/pace-vocoder`) and the
second RADE V2 receiver, RADE2-RX (`resources/rade2-rx`), all
required. Make sure to initialise them when cloning:

```bash
git clone --recursive https://github.com/adecarolis/wfweb.git
```

If you already cloned without `--recursive`:

```bash
git submodule update --init
```

A clone made before 0.9.8 needs one more step first. The RADE submodule kept
its name and moved to a new address (`freedv/rade_c`), and git keeps the old
one until told otherwise; the update then stops with "not our ref":

```bash
git submodule sync
git submodule update --init
```

The old `resources/radae_nopy` directory stays behind, untracked, and can be
deleted.

### Build

RADE V2 first: the submodule's own build makes `librade.so` and the Opus
(1.6.1, with LPCNet / FARGAN) it is built on. qmake stops with the command to
run if this step was skipped.

```bash
cmake -S resources/rade_c -B resources/rade_c/build -DCMAKE_BUILD_TYPE=Release
cmake --build resources/rade_c/build -j$(nproc)
```

Then the server:

```bash
qmake wfweb.pro
make -j$(nproc)
```

The binary finds `librade.so` in `resources/rade_c/build/src` (rpath); the
packages carry it in `/usr/lib`. The same build leaves the reference programs
`rade_tx_wav` and `rade_rx_wav` there, which `tests/test_dv_interop.py` uses.

Mondrian, NORA and PACE need no step of their own: `wfweb.pro` compiles the
C files from their submodules (plain C99, no dependency) and embeds the five
weights files (about 36 MB) in the binary. At run time the weights of the
mode in use are written once to the cache directory
(`~/.cache/wfweb/wfweb/dv` on Linux), checked by SHA-256, and read from
there. `tests/test_dv_vocoder_interop.py` builds the reference programs
(`mondrian`, `nora`, `nora2`, `pace`) from the same submodules with `cc`.

RADE2-RX needs no step of its own either: `wfweb.pro` compiles its seven C
files (C11, no dependency) and embeds its weights (12.6 MB), which are
written to the same directory when RADE V2 first starts with it. Its sources have
the file and function names of `rade_c`'s, so they are compiled by a rule of
their own, with `resources/rade2-rx-shim/rename.h` giving the functions a
prefix, and at `-O3`: at GCC's `-O2` the receiver takes half as much
processor again. They refuse `-ffast-math`. `tests/test_rade2rx.py` builds
the project's own program (`rade2_rx`) with `cc` and compares.

A build from a checkout that is not the commit tagged for a release says so:
`./wfweb --version`, the terminal status page and the page footer read
`X.Y.Z+dev.<commit>` instead of the bare `X.Y.Z`. Quote that string in a bug
report.

### Install

```bash
sudo make install
```

This installs the binary, rig files, and two systemd units. Enable one of them,
not both. The user unit, as your own user:

```bash
systemctl --user enable --now wfweb
sudo loginctl enable-linger $USER
```

wfweb then shares the rig's USB CODEC with other programs through PipeWire.
Linger makes it start at boot and stay up after you log out; without it the
unit runs only while you are logged in. The system unit starts at boot too:

```bash
sudo systemctl enable --now wfweb@$USER
```

but there wfweb has no PipeWire session, opens the CODEC as a raw `hw:` device
and no other program can use the rig's audio. See `systemd/README`.

### Build a .deb package

See `.github/workflows/build.yml` for the full packaging steps.

### Build an AppImage

See the `build-linux-appimage` job in `.github/workflows/build.yml`: it builds
with `qmake wfweb.pro PREFIX=/usr` on Debian 12, installs into an `AppDir`, and
packages it with linuxdeploy and its Qt plugin, force-bundling the desktop
libraries that linuxdeploy would leave to a headless host. The binary finds its
rig files next to itself (`../share/wfview/rigs`), so the bundle is
self-contained. The job then checks that nothing the headless process loads
comes from the host except glibc and ALSA, and boots the result once.

## Windows

### Prerequisites

| Dependency | Version | Location |
|---|---|---|
| Visual Studio 2022 Build Tools | 17.x | `C:\Program Files (x86)\Microsoft Visual Studio\2022\BuildTools` |
| Qt | 5.15.2 (msvc2019_64) | `C:\Qt\5.15.2\msvc2019_64` |
| MSYS2 | latest | `C:\msys64` |
| vcpkg packages | portaudio, eigen3, hidapi, openssl | `C:\vcpkg\installed\x64-windows` |

MSYS2 is required to fetch and patch the Opus that RADE V2 is built on. The
build script installs the needed MSYS2 packages automatically.

#### vcpkg packages

```
vcpkg install eigen3:x64-windows portaudio:x64-windows hidapi:x64-windows openssl:x64-windows
```

Note: `opus` is **not** installed via vcpkg. A custom Opus build with DRED/OSCE
extensions is compiled through the `rade_c` submodule and statically linked for
RADE V2.

### Clone

```
git clone --recursive https://github.com/adecarolis/wfweb.git
```

If you already cloned without `--recursive`:

```
git submodule update --init
```

In a clone made before 0.9.8, run `git submodule sync` first (the RADE
submodule moved to a new address, see "Clone" under Linux).

#### Sibling repositories

Clone `rtaudio` alongside `wfweb/`:

```
git clone --depth 1 https://github.com/thestk/rtaudio.git ..\rtaudio
```

### Build

Open any terminal (cmd, PowerShell, Git Bash, MSYS2) and run:

```
build.bat              # Incremental release build
build.bat clean        # Clean all artifacts, then rebuild
build.bat cleanonly    # Clean all artifacts without rebuilding
```

From MSYS2/Git Bash/Claude Code, use:
```bash
cmd //c ".\\build.bat"          # runs in background from MSYS perspective
tail -f build.log               # watch progress (in another terminal or after)
```

All build output goes to `build.log`. The last line is `EXIT:0` (success) or `EXIT:1` (failure).

### What `build.bat` does

`build.bat` is self-contained and automates the full build pipeline:

1. **Opus for RADE V2** (`resources/rade_c` submodule, required):
   - Runs `cmake` + `make build_opus` inside MSYS2: downloads Opus 1.6.1,
     patches it for the RADE V2 decoder (`cmake/PatchOpus.cmake`) and
     configures it.
   - Patches `rade_api.h` for MSVC (PowerShell): with `RADE_STATIC` defined
     the export macro is empty.
   - Builds that Opus as a static `.lib` using MSVC cmake.
   - Skipped if `resources/rade_c/build/opus_msvc_build/Release/opus.lib` already exists.

   The RADE sources themselves are compiled by `wfweb.pro` into the exe.

2. **wfweb**: runs `qmake` + `nmake` for the server.

3. **launcher**: runs `qmake` + `nmake` on `launcher\launcher.pro`, the
   separate Qt Widgets window that starts the server (see
   `launcher\README.md`). It needs no dependencies beyond Qt.

4. Deploys the Qt runtime via `windeployqt` over both exes, then copies vcpkg
   DLLs, rig files, and licenses into `wfweb-release\`.

The Opus build is incremental: it only runs on the first build or after its
build directory is deleted.

### Output

The self-contained deployment directory is `wfweb-release\`, containing:
- `wfweb.exe` — the server binary (RADE V2 and its Opus statically linked)
- `wfweb-launcher.exe` — the GUI launcher; runs `wfweb.exe` as a child process
- Qt runtime DLLs and plugins (deployed via `windeployqt`)
- vcpkg DLLs (portaudio, hidapi, OpenSSL)
- `rigs\` — rig definition files

### What "clean" removes

- `Makefile`, `Makefile.Debug`, `Makefile.Release`, `.qmake.stash`
- `release/`, `debug/` (intermediate object files)
- `wfweb-release/`, `wfweb-debug/` (output directories)
- the same under `launcher/` (`Makefile*`, `.qmake.stash`, `release/`,
  `debug/`, the generated `*_resource.rc`)

Note: `build.bat clean` does **not** remove the Opus build.
To force a full rebuild of it, delete `resources\rade_c\build\opus_msvc_build\`.

### Helper scripts

These are called by `build.bat` and are not intended to be run manually:

| Script | Purpose |
|---|---|
| `build-rade-opus.sh` | MSYS2: fetch, patch and configure the Opus RADE V2 needs |

### Troubleshooting

**RADE build fails immediately**: If the RADE MSYS2 cmake step fails with
`ninja: error: bad $-escape`, delete `resources/rade_c/build/` and rebuild.
The `build-rade-opus.sh` script forces the "Unix Makefiles" cmake generator to
avoid this issue.

**RADE MSVC build fails with `RADE_EXPORT` errors**: The header patching step
may have been skipped. Delete `resources/rade_c/build/opus_msvc_build/` and
rebuild — the patching step runs independently of the MSYS2 build and will
re-apply the patches.

**Full RADE rebuild**: Delete the entire `resources/rade_c/build/` directory.
The next build will redo the MSYS2 cmake, header patching, and MSVC build from
scratch.

## macOS

### Prerequisites

Install Qt 5 and the required libraries via Homebrew:

```bash
brew install qt@5 portaudio opus openssl@3 cmake autoconf automake libtool
```

`cmake`/`autoconf`/`automake`/`libtool` are needed to build the RADE V2 submodule (see below).

The build also requires these source trees cloned as sibling directories next to `wfweb/`:

| Directory | Repository / Source |
|---|---|
| `../rtaudio` | https://github.com/thestk/rtaudio |
| `../eigen` | https://gitlab.com/libeigen/eigen |
| `../opus` | https://github.com/xiph/opus (needs `include/` headers) |

(`../r8brain-free-src` is referenced as an include path but no sources are compiled from it — an empty directory is sufficient.)

### Build RADE V2

The `rade_c` submodule's build downloads Opus 1.6.1, patches it and builds it
with LPCNet / FARGAN; `wfweb.pro` then compiles the RADE sources into the
binary and links that Opus statically. qmake stops with the command to run if
this step was skipped. In a clone made before 0.9.8, run
`git submodule sync` first (the RADE submodule moved to a new address, see
"Clone" under Linux).

```bash
git submodule update --init
cmake -S resources/rade_c -B resources/rade_c/build -DCMAKE_BUILD_TYPE=Release
cmake --build resources/rade_c/build -j$(sysctl -n hw.ncpu)
```

### Build

Homebrew's Qt 5 is keg-only, so use its full path for `qmake`:

```bash
/opt/homebrew/opt/qt@5/bin/qmake wfweb.pro
make -j$(sysctl -n hw.ncpu)
```

This produces the `wfweb` binary in the project root. It links Homebrew's
libraries by their install paths, so it only runs on a Mac with the same
Homebrew packages. To make the self-contained folder the release zip ships
(Qt, OpenSSL, portaudio and opus bundled in `lib/`, started by a
`wfweb` script next to it):

```bash
tools/package-macos.sh wfweb-macos-arm64
```

### Run

```bash
./wfweb
```

The web interface is served on `https://localhost:8080` (self-signed certificate).

## Standalone bundle (pure-browser build)

The Standalone build is a directory of static files that controls the rig
directly over Web Serial — no `wfweb` binary in the loop. No C++ toolchain
is required to build it; everything is JavaScript / HTML / WASM that's
already in the tree.

```bash
tools/build-static.sh dist/
```

The output `dist/` directory can be served from any HTTPS host. For local
testing use `tools/serve-static.py`:

```bash
tools/serve-static.py
# open http://localhost:8000 in Chrome or Edge
```

`serve-static.py` takes no arguments — it always serves the repo's
`dist/` directory on port 8000, sending `Cache-Control: no-store` so
browsers don't cache stale assets between rebuilds. Localhost is treated
as a secure context, so Web Serial works without HTTPS during local
testing; public hosting needs HTTPS.

The pre-built RADE, Mondrian / NORA / PACE, Direwolf, JS8 and JTTY WebAssembly
modems are committed under `resources/web-standalone/wasm/` — `build-static.sh` produces a
working bundle out of the box. Rebuilding the WASM modules from source
(only needed when their C/C++ source changes) requires Emscripten and is
a separate one-off step: `tools/build-direwolf-wasm.sh`,
`tools/build-rade-wasm.sh`, `tools/build-vocoder-wasm.sh`,
`tools/build-js8-wasm.sh`, `tools/build-jtty-wasm.sh`. The RADE one
compiles the same digital voice sources as the server (`src/dvengine.cpp`,
`src/radev2codec.cpp`) and needs the `resources/rade_c` submodule built
natively first, as for the server: that build fetches and patches Opus. It
also compiles RADE2-RX from `resources/rade2-rx`, without its weights:
`build-static.sh` copies them to `dist/models/rade2rx.bin`.
The vocoder one (`wasm/vocoder.wasm`, Mondrian, Mondrian Lite, NORA V1,
NORA V2 and PACE V1 in one module of about 0.7 MB) compiles `src/dvengine.cpp`,
`src/mondriancodec.cpp` and the C files of the three vocoder submodules; the
weights are not in it: `build-static.sh` copies them from the submodules to
`dist/models/`, so the submodules must be checked out for a Standalone
build that has those modes.
`tests/test_dv_modem_sim.py` then checks the modules against the server and
the reference programs. The SSTV codec
(`wasm/sstv.wasm`, the `sstv` Rust crate behind a C ABI in
`resources/sstv-shim/`) is committed too; `tools/build-sstv-wasm.sh`
rebuilds it and needs Rust via rustup with the `wasm32-unknown-unknown`
target plus Binaryen's `wasm-opt` (on PATH or in `~/emsdk/upstream/bin`):

```bash
curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh -s -- -y --target wasm32-unknown-unknown
tools/build-sstv-wasm.sh
```

## Notes

- The project file is `wfweb.pro`.
- Builds are **incremental by default** — only modified files are recompiled.
- If you change the `.pro` file, qmake regenerates the Makefiles automatically on the next build.
- If you get stale object errors or linker issues, clean and rebuild.
- On Windows, `windeployqt` runs automatically to deploy Qt DLLs, making the output directory portable.
