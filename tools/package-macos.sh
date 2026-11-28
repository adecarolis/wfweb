#!/bin/bash
# Package the macOS server build (./wfweb, built against Homebrew) into a
# self-contained folder that runs on a Mac with no Homebrew at all.
#
#   tools/package-macos.sh [out-dir]      (default: wfweb-macos-arm64)
#
# The plain binary links Qt, OpenSSL, portaudio, opus and codec2 by their
# Homebrew paths (/opt/homebrew/opt/...), so it only starts where the very
# same kegs are installed: a runner whose `openssl` was openssl@4 gave a zip
# that fails with "Library not loaded: .../openssl@4/lib/libssl.4.dylib" on a
# Mac that has openssl@3. macdeployqt copies every non-system library and the
# Qt plugins (CoreAudio for QtMultimedia) into an app bundle and points the
# binary at them; a `wfweb` script at the top keeps `./wfweb [flags]` working.
# The bundle is then renamed to lib/: as wfweb.app Finder offers it as an app,
# and a double-click would start a server with no window. Without the .app
# suffix it is a plain folder, and CFBundle still finds Contents/Resources/
# qt.conf, so Qt loads the bundled plugins.
#
# Output layout:
#   <out>/wfweb                    launcher script (exec's the binary)
#   <out>/lib/Contents/MacOS/      wfweb binary, rigs -> ../Resources/rigs
#   <out>/lib/Contents/Frameworks  bundled Qt frameworks and dylibs
#   <out>/lib/Contents/PlugIns     Qt plugins
set -euo pipefail

OUT=${1:-wfweb-macos-arm64}
QT_BIN=${QT_BIN:-/opt/homebrew/opt/qt@5/bin}
ROOT=$(cd "$(dirname "$0")/.." && pwd)

[ -x "$ROOT/wfweb" ] || { echo "package-macos: build ./wfweb first" >&2; exit 1; }

rm -rf "$OUT"
APP="$OUT/wfweb.app"
mkdir -p "$APP/Contents/MacOS" "$APP/Contents/Resources"
cp "$ROOT/wfweb" "$APP/Contents/MacOS/"
# servermain.cpp looks for applicationDirPath()/rigs. The files themselves
# live in Resources: codesign takes anything in MacOS for code and keeps its
# signature in extended attributes, which a zip does not carry.
cp -R "$ROOT/rigs" "$APP/Contents/Resources/"
ln -s ../Resources/rigs "$APP/Contents/MacOS/rigs"

cat > "$APP/Contents/Info.plist" <<'EOF'
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
    <key>CFBundleExecutable</key>      <string>wfweb</string>
    <key>CFBundleIdentifier</key>      <string>org.wfweb.wfweb</string>
    <key>CFBundleName</key>            <string>wfweb</string>
    <key>CFBundlePackageType</key>     <string>APPL</string>
    <key>LSUIElement</key>             <true/>
</dict>
</plist>
EOF

"$QT_BIN/macdeployqt" "$APP" -always-overwrite -verbose=1

# Load commands of a Mach-O file: what it links (deps) and searches (rpaths).
deps()   { otool -l "$1" | awk '/cmd LC_(LOAD|LOAD_WEAK|REEXPORT|LAZY_LOAD)_DYLIB/ {getline; getline; print $2}'; }
rpaths() { otool -l "$1" | awk '/cmd LC_RPATH/ {getline; getline; print $2}'; }
machos() { find "$APP" -type f -print0 | while IFS= read -r -d '' f; do
               file -b "$f" | grep -q 'Mach-O' && echo "$f"; done; }

# The server is a QCoreApplication: of Qt's plugins it loads only the
# CoreAudio one behind QtMultimedia. macdeployqt deploys every plugin
# (platforms, image formats, virtual keyboard...) and the frameworks they
# pull in; drop them, then keep only what wfweb and that plugin link.
find "$APP/Contents/PlugIns" -mindepth 1 -maxdepth 1 ! -name audio -exec rm -rf {} +
FW="@executable_path/../Frameworks/"
keep=" "
todo=("$APP/Contents/MacOS/wfweb" "$APP"/Contents/PlugIns/audio/*.dylib)
i=0
while [ "$i" -lt "${#todo[@]}" ]; do
    for d in $(deps "${todo[$i]}"); do
        case $d in "$FW"*) ;; *) continue ;; esac
        rel=${d#"$FW"}; top=${rel%%/*}
        case $keep in *" $top "*) continue ;; esac
        keep="$keep$top "
        todo+=("$APP/Contents/Frameworks/$rel")
    done
    i=$((i + 1))
done
for p in "$APP"/Contents/Frameworks/*; do
    case $keep in *" $(basename "$p") "*) ;; *) rm -rf "$p" ;; esac
done

# macdeployqt can leave Homebrew rpaths behind (it did in libjpeg); on a
# Mac with Homebrew they could resolve @rpath to the wrong copy.
while IFS= read -r f; do
    for r in $(rpaths "$f"); do
        case $r in /opt/homebrew/*|/usr/local/*|/opt/local/*)
            # stderr: the "invalidates the code signature" note; we re-sign.
            install_name_tool -delete_rpath "$r" "$f" 2>/dev/null ;; esac
    done
done < <(machos)

# Nothing may still point into Homebrew (or MacPorts / /usr/local): that is
# exactly the dependency this script exists to remove. Every bundle-relative
# dependency must also exist.
leaks=0
while IFS= read -r f; do
    for d in $(deps "$f") $(rpaths "$f"); do
        case $d in
            /opt/homebrew/*|/usr/local/*|/opt/local/*)
                echo "package-macos: $f still links $d" >&2; leaks=1 ;;
            "$FW"*)
                [ -e "$APP/Contents/Frameworks/${d#"$FW"}" ] ||
                    { echo "package-macos: $f links missing $d" >&2; leaks=1; } ;;
        esac
    done
done < <(machos)
[ "$leaks" -eq 0 ] || exit 1

# macdeployqt only takes a .app; the zip ships it as a plain folder.
mv "$APP" "$OUT/lib"
APP="$OUT/lib"

# install_name_tool invalidated the signatures; Apple Silicon kills an
# unsigned binary at exec, so re-sign everything ad hoc.
codesign --force --deep --sign - "$APP"
codesign --verify --deep --strict "$APP"

cat > "$OUT/wfweb" <<'EOF'
#!/bin/sh
# Runs the wfweb server from lib/ next to this script; flags pass through.
here=$(cd "$(dirname "$0")" && pwd)
exec "$here/lib/Contents/MacOS/wfweb" "$@"
EOF
chmod +x "$OUT/wfweb"

cp "$ROOT/LICENSE" "$ROOT/THIRD_PARTY_LICENSES" "$OUT/"
echo "package-macos: $OUT ready"
