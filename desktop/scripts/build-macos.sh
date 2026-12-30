#!/bin/sh
# Build an ad hoc signed app. No installer, network service or Developer ID.
# HELDOUT_PACKAGE_TRIPLE names the Mac CPU to build for, by default this one.
set -eu
cd "$(dirname "$0")/.."
[ "$(uname -s)" = Darwin ] || { echo "Requires macOS" >&2; exit 1; }
name="Heldout"
identifier=$(plutil -extract identifier raw -o - src-tauri/tauri.conf.json)
jobs=${CARGO_BUILD_JOBS:-2}
triple=${HELDOUT_PACKAGE_TRIPLE:-}
export MACOSX_DEPLOYMENT_TARGET="${MACOSX_DEPLOYMENT_TARGET:-11.0}"
# The page uses regular expression lookbehind, which the system webview has from macOS 13.3.
minimum=13.3
npm ci --prefix app --ignore-scripts >&2
npm run --prefix app build >&2
export TAURI_CONFIG="{\"bundle\":{\"macOS\":{\"minimumSystemVersion\":\"$minimum\"}}}"
set -- --locked --release -j "$jobs"
[ -z "$triple" ] || set -- "$@" --target "$triple"
out=${triple:+$triple/}release
app="${HELDOUT_DESKTOP_DIST:-$PWD/dist}/$name.app"
bin="$app/Contents/MacOS"
assets="$app/Contents/Resources"
mkdir -p "$bin" "$assets"
cli_target="${CARGO_TARGET_DIR:-$PWD/../target}"
cargo build "$@" --manifest-path ../Cargo.toml --bin heldout
cp "$cli_target/$out/heldout" "$bin/heldout.new"
mv "$bin/heldout.new" "$bin/heldout"
codesign --force --sign - --timestamp=none "$bin/heldout"
export CARGO_TARGET_DIR="${HELDOUT_DESKTOP_TARGET_DIR:-$PWD/src-tauri/target}"
cargo build "$@" --manifest-path src-tauri/Cargo.toml
cp "$CARGO_TARGET_DIR/$out/heldout-desktop" "$bin/heldout-desktop.new"
mv "$bin/heldout-desktop.new" "$bin/heldout-desktop"
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
icons="$tmp/Heldout.iconset"
# Finder and the Dock use this icon before Heldout can apply the running theme.
artwork=../brand/square/app-icon.png
mkdir "$icons"
for n in 16 32 128 256 512; do
  sips -z "$n" "$n" "$artwork" --out "$icons/icon_${n}x${n}.png" >/dev/null
  sips -z "$((n*2))" "$((n*2))" "$artwork" --out "$icons/icon_${n}x${n}@2x.png" >/dev/null
done
iconutil -c icns "$icons" -o "$assets/Heldout.icns"
version=$(awk -F'"' '/^version =/ {print $2;exit}' ../cli/Cargo.toml)
cat > "$app/Contents/Info.plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>CFBundleIdentifier</key><string>$identifier</string>
<key>CFBundleName</key><string>$name</string>
<key>CFBundleExecutable</key><string>heldout-desktop</string>
<key>CFBundlePackageType</key><string>APPL</string>
<key>CFBundleIconFile</key><string>Heldout.icns</string>
<key>CFBundleVersion</key><string>$version</string>
<key>CFBundleShortVersionString</key><string>$version</string>
<key>LSMinimumSystemVersion</key><string>$minimum</string>
<key>NSHighResolutionCapable</key><true/>
</dict></plist>
PLIST
plutil -lint "$app/Contents/Info.plist"
codesign --force --sign - --timestamp=none "$app"
codesign --verify --strict "$app"
touch "$app"
echo "$app"
