#!/bin/sh
# Package an existing signed bundle without changing it or installing anything.
# FERN_PACKAGE_TRIPLE names the CPU of a bundle built for the other Mac.
set -eu

fail() {
  echo "$*" >&2
  exit 1
}

[ "$(uname -s)" = Darwin ] || fail "Requires macOS"
[ "$#" -le 1 ] || fail "Usage: $0 [path/to/Fern Desktop.app]"
desktop=$(CDPATH='' cd "$(dirname "$0")/.." && pwd)
dist="${FERN_DESKTOP_DIST:-$desktop/dist}"
source_app=${1-"$dist/Fern Desktop.app"}
source_app=${source_app%/}
case "$source_app" in
  /*.app) ;;
  *.app) source_app="$PWD/$source_app" ;;
  *) fail "Expected an .app bundle" ;;
esac
[ -d "$source_app" ] || fail "Missing app: $source_app"

arch=${FERN_PACKAGE_TRIPLE:-$(uname -m)}
# A shell running under Rosetta reports x86_64 on Apple Silicon.
if [ "$arch" = x86_64 ] && [ "$(sysctl -in sysctl.proc_translated)" = 1 ]; then
  arch=arm64
fi
case "$arch" in
  arm64 | aarch64-apple-darwin) arch=arm64 suffix=arm64 ;;
  x86_64 | x86_64-apple-darwin) arch=x86_64 suffix=x64 ;;
  *) fail "Unsupported architecture: $arch" ;;
esac
dmg="Fern-Desktop-$suffix.dmg"
mkdir -p "$dist"
for file in "$dist/$dmg" "$dist/$dmg.sha256"; do
  [ ! -e "$file" ] && [ ! -L "$file" ] || fail "Refusing to overwrite $file"
done

tmp=$(mktemp -d "$dist/.package-macos.XXXXXX")
attached=no
cleanup() {
  if [ "$attached" = yes ]; then
    hdiutil detach -quiet "$tmp/mounted" || return 1
  fi
  rm -rf "$tmp"
}
trap cleanup EXIT
app="$tmp/stage/Fern Desktop.app"
ditto "$source_app" "$app"
bin="$app/Contents/MacOS"
[ "$(plutil -extract CFBundleExecutable raw "$app/Contents/Info.plist")" = fern-desktop ] ||
  fail "Expected a Fern Desktop bundle"
for exe in "$bin/fern-desktop" "$bin/fern"; do
  [ -f "$exe" ] && [ -x "$exe" ] || fail "Missing executable: $exe"
  lipo "$exe" -verify_arch "$arch" || fail "Expected $arch in $exe"
done
codesign --verify --strict --deep "$app" || fail "Invalid app signature"
ln -s /Applications "$tmp/stage/Applications"

cd "$tmp"
# Hybrid images add FinderInfo that invalidates a nested helper's signature.
hdiutil create -quiet -fs HFS+ -format UDZO -volname "Fern Desktop" -srcfolder stage "$dmg" ||
  fail "Could not create disk image"
hdiutil verify "$dmg" >/dev/null
mkdir mounted
hdiutil attach -quiet -readonly -nobrowse -mountpoint "$tmp/mounted" "$dmg"
attached=yes
mounted="$tmp/mounted/Fern Desktop.app"
codesign --verify --strict --deep "$mounted" || fail "Invalid app signature in disk image"
[ "$(readlink "$tmp/mounted/Applications")" = /Applications ] || fail "Missing Applications shortcut"
for name in fern fern-desktop; do
  cmp "$bin/$name" "$mounted/Contents/MacOS/$name" || fail "Changed executable in disk image"
done
hdiutil detach -quiet "$tmp/mounted"
attached=no
shasum -a 256 "$dmg" > "$dmg.sha256"
# Hard links on the same volume fail if another run created either output.
ln -h "$dmg" "$dist/$dmg"
if ! ln -h "$dmg.sha256" "$dist/$dmg.sha256"; then
  [ ! "$dmg" -ef "$dist/$dmg" ] || unlink "$dist/$dmg"
  exit 1
fi
printf '%s\n' "$dist/$dmg" "$dist/$dmg.sha256"
