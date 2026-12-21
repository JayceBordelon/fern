#!/bin/sh
# Build a locally signed preview. No installer, network service or Developer ID.
set -eu
cd "$(dirname "$0")/.."
[ "$(uname -s)" = Darwin ] || { echo "Requires macOS" >&2; exit 1; }
name="Fern Desktop"
identifier=$(plutil -extract identifier raw -o - src-tauri/tauri.conf.json)
set -- --locked --manifest-path src-tauri/Cargo.toml -j 2
if [ "${FERN_PREVIEW_LEDGER:-0}" = 1 ]; then
  name="$name Preview"
  identifier="$identifier.preview"
  set -- "$@" --features preview-ledger
fi
app="${FERN_DESKTOP_DIST:-$PWD/dist}/$name.app"
bin="$app/Contents/MacOS"
assets="$app/Contents/Resources"
mkdir -p "$bin" "$assets"
cli_target="${CARGO_TARGET_DIR:-$PWD/../target}"
cargo build --locked --manifest-path ../Cargo.toml --release --bin fern -j 2
cp "$cli_target/release/fern" "$bin/fern.new"
mv "$bin/fern.new" "$bin/fern"
codesign --force --sign - --timestamp=none "$bin/fern"
export CARGO_TARGET_DIR="${FERN_DESKTOP_TARGET_DIR:-$PWD/src-tauri/target}"
cargo build --release "$@"
cp "$CARGO_TARGET_DIR/release/fern-desktop" "$bin/fern-desktop.new"
mv "$bin/fern-desktop.new" "$bin/fern-desktop"
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
icons="$tmp/Fern.iconset"
# Finder and the Dock use this icon before Fern can apply the running theme.
artwork=ui/dock/dark.png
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
<key>NSHighResolutionCapable</key><true/>
</dict></plist>
PLIST
plutil -lint "$app/Contents/Info.plist"
codesign --force --sign - --timestamp=none "$app"
codesign --verify --strict "$app"
touch "$app"
echo "$app"
