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
    openssl
```

### Clone

The repository uses git submodules for the FT8/FT4 decoder (`resources/ft8ts`,
required) and the RADE codec (`resources/radae_nopy`, optional). Make sure to
initialise them when cloning:

```bash
git clone --recursive https://github.com/adecarolis/wfweb.git
```

If you already cloned without `--recursive`:

```bash
git submodule update --init
```

### Build

```bash
qmake wfweb.pro
make -j$(nproc)
```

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

MSYS2 is required to build two dependencies from source (RADE custom Opus and
codec2). The build script installs the needed MSYS2 packages automatically.

#### vcpkg packages

```
vcpkg install eigen3:x64-windows portaudio:x64-windows hidapi:x64-windows openssl:x64-windows
```

Note: `opus` is **not** installed via vcpkg. A custom Opus build with DRED/OSCE
extensions is compiled from the `radae_nopy` submodule and statically linked for
RADE support.

### Clone

```
git clone --recursive https://github.com/adecarolis/wfweb.git
```

If you already cloned without `--recursive`:

```
git submodule update --init
```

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

1. **RADE custom Opus** (if `radae_nopy` submodule is present):
   - Runs `cmake` + `make` inside MSYS2 to fetch and build the custom Opus
     source (with LPCNet/FARGAN) via CMake ExternalProject.
   - Patches Opus and RADE headers for MSVC compatibility (PowerShell).
   - Builds the custom Opus as a static `.lib` using MSVC cmake.
   - Skipped if `resources/radae_nopy/build/opus_msvc_build/Release/opus.lib` already exists.

2. **codec2 / FreeDV** (if `codec2.lib` not yet in vcpkg prefix):
   - Clones [drowe67/codec2](https://github.com/drowe67/codec2) into `codec2/`.
   - Builds `libcodec2.dll` using MSYS2 MinGW (codec2 requires GCC due to C99
     features not supported by MSVC).
   - Generates an MSVC import library (`codec2.lib`) from the DLL using
     `gendef` + `lib.exe`.
   - Installs the DLL, import lib, and headers into the vcpkg prefix.
   - Skipped if `codec2.lib` already exists in the vcpkg prefix.

3. **wfweb**: runs `qmake` + `nmake` for the server.

4. **launcher**: runs `qmake` + `nmake` on `launcher\launcher.pro`, the
   separate Qt Widgets window that starts the server (see
   `launcher\README.md`). It needs no dependencies beyond Qt.

5. Deploys the Qt runtime via `windeployqt` over both exes, then copies vcpkg
   DLLs, rig files, and licenses into `wfweb-release\`.

Both dependency builds are incremental — they only run on the first build or
after cleaning.

### Output

The self-contained deployment directory is `wfweb-release\`, containing:
- `wfweb.exe` — the server binary (with RADE statically linked)
- `wfweb-launcher.exe` — the GUI launcher; runs `wfweb.exe` as a child process
- Qt runtime DLLs and plugins (deployed via `windeployqt`)
- `libcodec2.dll` — FreeDV codec2 library
- vcpkg DLLs (portaudio, hidapi, OpenSSL)
- `rigs\` — rig definition files

### What "clean" removes

- `Makefile`, `Makefile.Debug`, `Makefile.Release`, `.qmake.stash`
- `release/`, `debug/` (intermediate object files)
- `wfweb-release/`, `wfweb-debug/` (output directories)
- the same under `launcher/` (`Makefile*`, `.qmake.stash`, `release/`,
  `debug/`, the generated `*_resource.rc`)

Note: `build.bat clean` does **not** remove the RADE or codec2 build artifacts.
To force a full rebuild of those, delete `resources/radae_nopy\build\opus_msvc_build\` and/or
remove `codec2.lib` from `C:\vcpkg\installed\x64-windows\lib\`.

### Helper scripts

These are called by `build.bat` and are not intended to be run manually:

| Script | Purpose |
|---|---|
| `build-rade-opus.sh` | MSYS2: cmake build of RADE custom Opus |
| `build-codec2.sh` | MSYS2 MinGW: build codec2 as a DLL, install headers |

### Troubleshooting

**RADE build fails immediately**: If the RADE MSYS2 cmake step fails with
`ninja: error: bad $-escape`, delete `resources/radae_nopy/build/` and rebuild.
The `build-rade-opus.sh` script forces the "Unix Makefiles" cmake generator to
avoid this issue.

**RADE MSVC build fails with `RADE_EXPORT` errors**: The header patching step
may have been skipped. Delete `resources/radae_nopy/build/opus_msvc_build/` and
rebuild — the patching step runs independently of the MSYS2 build and will
re-apply the patches.

**Full RADE rebuild**: Delete the entire `resources/radae_nopy/build/` directory.
The next build will redo the MSYS2 cmake, header patching, and MSVC build from
scratch.

## macOS

### Prerequisites

Install Qt 5 and the required libraries via Homebrew:

```bash
brew install qt@5 portaudio opus openssl@3
```

For optional FreeDV and RADE support:

```bash
brew install codec2 cmake autoconf automake libtool
```

`codec2` enables FreeDV modes (700D, 700E, 1600). `cmake`/`autoconf`/`automake`/`libtool` are needed to build the RADE submodule (see below).

The build also requires these source trees cloned as sibling directories next to `wfweb/`:

| Directory | Repository / Source |
|---|---|
| `../rtaudio` | https://github.com/thestk/rtaudio |
| `../eigen` | https://gitlab.com/libeigen/eigen |
| `../opus` | https://github.com/xiph/opus (needs `include/` headers) |

(`../r8brain-free-src` is referenced as an include path but no sources are compiled from it — an empty directory is sufficient.)

### Build RADE (optional)

RADE support requires building the `radae_nopy` submodule. This compiles a
custom Opus (with LPCNet/FARGAN) and the RADE sources, which are then statically
linked into the binary.

```bash
git submodule update --init resources/radae_nopy
cd resources/radae_nopy
mkdir -p build && cd build
cmake -DCMAKE_BUILD_TYPE=Release ..
make -j$(sysctl -n hw.ncpu)
cd ../..
```

If the submodule is not built, wfweb still compiles — just without the RADE mode.

### Build

Homebrew's Qt 5 is keg-only, so use its full path for `qmake`:

```bash
/opt/homebrew/opt/qt@5/bin/qmake wfweb.pro
make -j$(sysctl -n hw.ncpu)
```

qmake auto-detects both `codec2` (via `pkg-config`) and RADE (via the built
submodule) and prints which features are enabled.

This produces the `wfweb` binary in the project root. It links Homebrew's
libraries by their install paths, so it only runs on a Mac with the same
Homebrew packages. To make the self-contained folder the release zip ships
(Qt, OpenSSL, portaudio, opus and codec2 bundled in `lib/`, started by a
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

The pre-built RADE, Direwolf, JS8 and JTTY WebAssembly modems are committed
under `resources/web-standalone/wasm/` — `build-static.sh` produces a
working bundle out of the box. Rebuilding the WASM modules from source
(only needed when their C/C++ source changes) requires Emscripten and is
a separate one-off step: `tools/build-direwolf-wasm.sh`,
`tools/build-rade-wasm.sh`, `tools/build-js8-wasm.sh`,
`tools/build-jtty-wasm.sh`. The SSTV codec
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
