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
mkdir -p "$desktop/scripts" "$bin"
cp "$(dirname "$0")/../scripts/package-macos.sh" "$package"
cd "$tmp"
cat > "$app/Contents/Info.plist" <<'PLIST'
<plist version="1.0"><dict>
<key>CFBundleIdentifier</key><string>test.fern.desktop</string>
<key>CFBundlePackageType</key><string>APPL</string>
<key>CFBundleExecutable</key><string>fern-desktop</string>
</dict></plist>
PLIST
echo 'int main(void) { return 0; }' > fixture.c
/usr/bin/clang -arch "$arch" fixture.c -o "$bin/fern-desktop"
/usr/bin/clang -arch "$other" fixture.c -o "$bin/fern"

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

sign_app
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
