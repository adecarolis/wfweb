#!/bin/bash
# Fetch and patch the Opus that RADE V2 needs, via MSYS2. (called from build.bat)
set -e
pacman -S --noconfirm --needed autoconf automake libtool make patch gcc cmake > /dev/null 2>&1
RADAE_DIR="$(cygpath "$1")"
cd "$RADAE_DIR"
mkdir -p build && cd build
cmake -G "Unix Makefiles" -DCMAKE_BUILD_TYPE=Release ..
# Only the Opus tree is wanted from here (downloaded, patched for RADE V2 by
# cmake/PatchOpus.cmake, configured): build.bat rebuilds it with MSVC and
# wfweb.pro compiles the RADE sources itself.
make -j$(nproc) build_opus
