#!/bin/sh
# Exercise the real disk image tools with a disposable app. Never launch it.
set -eu
[ "$(uname -s)" = Darwin ] || { echo "Requires macOS" >&2; exit 1; }
arch=$(uname -m)
if [ "$arch" = x86_64 ] && [ "$(sysctl -in sysctl.proc_translated)" = 1 ]; then
  arch=arm64
fi
case "$arch" in
  arm64) suffix=arm64 other=x86_64 ;;
  x86_64) suffix=x64 other=arm64 ;;
  *) exit 1 ;;
esac

tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
desktop="$tmp/Test Desktop"
dist="$desktop/dist"
package="$desktop/scripts/package-macos.sh"
app="$dist/Fern Desktop.app"
bin="$app/Contents/MacOS"
dmg="Fern-Desktop-$suffix.dmg"
root=$(cd "$(dirname "$0")/.." && pwd)
mkdir -p "$tmp/cli" "$desktop/scripts" "$desktop/src-tauri/target/release" "$tmp/release"
cp "$root/scripts/build-macos.sh" "$root/scripts/page.sh" "$root/scripts/package-macos.sh" "$desktop/scripts/"
cp "$root/src-tauri/Cargo.toml" "$root/src-tauri/tauri.conf.json" "$desktop/src-tauri/"
cp "$root/../cli/Cargo.toml" "$tmp/cli/"
ln -s "$root/ui" "$desktop/ui"
cd "$tmp"
# Provide tiny executables so the real bundle and icon steps run without Cargo and npm.
echo 'int main(void) { return 0; }' > fixture.c
/usr/bin/clang -arch "$arch" fixture.c -o "$desktop/src-tauri/target/release/fern-desktop"
/usr/bin/clang -arch "$other" fixture.c -o "$tmp/release/fern"
printf '#!/bin/sh\nexit 0\n' > cargo
chmod +x cargo
cp cargo npm
PATH="$tmp:$PATH" CARGO_TARGET_DIR="$tmp" FERN_PREVIEW_LEDGER=0 "$desktop/scripts/build-macos.sh"

# A running app can hide an incorrect Finder icon. Check the signed bundle alone.
icon=$(plutil -extract CFBundleIconFile raw -o - "$app/Contents/Info.plist")
iconutil -c iconset "$app/Contents/Resources/$icon" -o Fern.iconset
sips -z 128 128 "$root/ui/dock/dark.png" --out expected.png >/dev/null
cmp expected.png Fern.iconset/icon_128x128.png

sign_app() {
  codesign --force --sign - --timestamp=none "$bin/fern"
  codesign --force --sign - --timestamp=none "$app"
}
reject() {
  if "$package" >log 2>&1; then
    echo "Unexpected packaging success" >&2
    exit 1
  fi
  grep -F "$1" log
}

reject "Expected $arch"
cp "$bin/fern-desktop" "$bin/fern"
sign_app
codesign --remove-signature "$bin/fern"
reject "Invalid app signature"
sign_app
echo ' ' >> "$app/Contents/Info.plist"
reject "Invalid app signature"
sign_app
echo keep > "$dist/$dmg.sha256"
reject "Refusing to overwrite"
test "$(cat "$dist/$dmg.sha256")" = keep
test ! -e "$dist/$dmg"
mv "$dist/$dmg.sha256" saved

"$package"
reject "Refusing to overwrite"
(cd "$dist" && shasum -a 256 -c "$dmg.sha256")
mv "$dist/$dmg" "$dist/$dmg.sha256" .

preview="Fern Desktop Preview.app"
mv "$app" "$preview"
"$package" "$preview"
(cd "$dist" && shasum -a 256 -c "$dmg.sha256")
# Inspect the compressed image without mounting it when 7-Zip is installed.
if command -v 7z >/dev/null; then
  7z l -slt "$dist/$dmg" > listing
  grep -A 8 -Fx 'Path = Fern Desktop/Applications' listing | grep -q '^Mode = l'
  test "$(grep -c '^Mode = -rwx' listing)" = 2
  test "$(7z x -so "$dist/$dmg" 'Fern Desktop/Applications')" = /Applications
  7z x "$dist/$dmg" 'Fern Desktop/Fern Desktop.app/*' >/dev/null
  diff -r "$preview" "Fern Desktop/Fern Desktop.app"
  codesign --verify --strict --deep "Fern Desktop/Fern Desktop.app"
fi
echo "Checked macOS package"
