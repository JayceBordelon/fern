#!/bin/sh
# Build an ad hoc signed app. No installer, network service or Developer ID.
# FERN_PACKAGE_TRIPLE names the Mac CPU to build for, by default this one.
set -eu
cd "$(dirname "$0")/.."
[ "$(uname -s)" = Darwin ] || { echo "Requires macOS" >&2; exit 1; }
name="Fern Desktop"
identifier=$(plutil -extract identifier raw -o - src-tauri/tauri.conf.json)
jobs=${CARGO_BUILD_JOBS:-2}
triple=${FERN_PACKAGE_TRIPLE:-}
export MACOSX_DEPLOYMENT_TARGET="${MACOSX_DEPLOYMENT_TARGET:-11.0}"
# The page uses regular expression lookbehind, which the system webview has from macOS 13.3.
minimum=13.3
npm ci --prefix app --ignore-scripts >&2
npm run --prefix app build >&2
export TAURI_CONFIG="{\"bundle\":{\"macOS\":{\"minimumSystemVersion\":\"$minimum\"}}}"
set -- --locked --release -j "$jobs"
[ -z "$triple" ] || set -- "$@" --target "$triple"
out=${triple:+$triple/}release
features=
if [ "${FERN_PREVIEW_LEDGER:-0}" = 1 ]; then
  name="$name Preview"
  identifier="$identifier.preview"
  features=preview-ledger
fi
app="${FERN_DESKTOP_DIST:-$PWD/dist}/$name.app"
bin="$app/Contents/MacOS"
assets="$app/Contents/Resources"
mkdir -p "$bin" "$assets"
cli_target="${CARGO_TARGET_DIR:-$PWD/../target}"
cargo build "$@" --manifest-path ../Cargo.toml --bin fern
cp "$cli_target/$out/fern" "$bin/fern.new"
mv "$bin/fern.new" "$bin/fern"
codesign --force --sign - --timestamp=none "$bin/fern"
export CARGO_TARGET_DIR="${FERN_DESKTOP_TARGET_DIR:-$PWD/src-tauri/target}"
cargo build "$@" --manifest-path src-tauri/Cargo.toml --features "$features"
cp "$CARGO_TARGET_DIR/$out/fern-desktop" "$bin/fern-desktop.new"
mv "$bin/fern-desktop.new" "$bin/fern-desktop"
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
icons="$tmp/Fern.iconset"
# Finder and the Dock use this icon before Fern can apply the running theme.
artwork=dock/dark.png
mkdir "$icons"
for n in 16 32 128 256 512; do
  sips -z "$n" "$n" "$artwork" --out "$icons/icon_${n}x${n}.png" >/dev/null
  sips -z "$((n*2))" "$((n*2))" "$artwork" --out "$icons/icon_${n}x${n}@2x.png" >/dev/null
done
iconutil -c icns "$icons" -o "$assets/Fern.icns"
version=$(awk -F'"' '/^version =/ {print $2;exit}' ../cli/Cargo.toml)
cat > "$app/Contents/Info.plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>CFBundleIdentifier</key><string>$identifier</string>
<key>CFBundleName</key><string>$name</string>
<key>CFBundleExecutable</key><string>fern-desktop</string>
<key>CFBundlePackageType</key><string>APPL</string>
<key>CFBundleIconFile</key><string>Fern.icns</string>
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
