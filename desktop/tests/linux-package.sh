#!/bin/sh
# Exercise the Linux build script with a synthetic Cargo target on any host.
set -eu
cd "$(dirname "$0")/../.."
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
desktop="$tmp/Fern Desktop/desktop"
mkdir -p "$tmp/bin" "$desktop/scripts" "$desktop/app" "$tmp/Fern Desktop/assets/png"
cp desktop/scripts/build-linux.sh desktop/scripts/page.sh "$desktop/scripts/"
cp assets/png/fern-mark.png "$tmp/Fern Desktop/assets/png/"

if [ "$(uname -s)" != Linux ]; then
  printf '#!/bin/sh\necho Linux\n' > "$tmp/bin/uname"
  chmod +x "$tmp/bin/uname"
fi
cat > "$tmp/bin/cargo" <<'CARGO'
#!/bin/sh
set -eu
case "$*" in
"build --locked --offline --release --manifest-path src-tauri/Cargo.toml --bin fern-desktop") bin=fern-desktop ;;
"build --locked --offline --release --manifest-path ../Cargo.toml --bin fern") bin=fern ;;
*) exit 1 ;;
esac
mkdir -p "$CARGO_TARGET_DIR/release"
echo "$bin" > "$CARGO_TARGET_DIR/release/$bin"
echo "${TAURI_CONFIG:-ui}" > "$TEST_LOG"
CARGO
printf '#!/bin/sh\necho "npm $*" >> "$TEST_LOG.npm"\n' > "$tmp/bin/npm"
chmod +x "$tmp/bin/cargo" "$tmp/bin/npm"
export TEST_LOG="$tmp/log"
# Only the switch builds the new page and ships it.
FERN_DESKTOP_UI=react PATH="$tmp/bin:$PATH" "$desktop/scripts/build-linux.sh"
grep -Fxq '{"build":{"frontendDist":"../app/dist"}}' "$TEST_LOG"
grep -Fxq 'npm run --prefix app build' "$TEST_LOG.npm"
rm -r "$TEST_LOG.npm" "$desktop/dist"
env -u FERN_DESKTOP_UI PATH="$tmp/bin:$PATH" "$desktop/scripts/build-linux.sh"
grep -Fxq ui "$TEST_LOG"
test ! -e "$TEST_LOG.npm"

prefix="$tmp/moved prefix"
mv "$desktop/dist/linux" "$prefix"
test -x "$prefix/bin/fern-desktop"
test -x "$prefix/bin/fern"
cmp "$desktop/src-tauri/target/release/fern" "$prefix/bin/fern"
cmp "$desktop/src-tauri/target/release/fern-desktop" "$prefix/bin/fern-desktop"
cmp assets/png/fern-mark.png "$prefix/share/icons/hicolor/512x512/apps/fern-desktop.png"
entry="$prefix/share/applications/fern-desktop.desktop"
for line in '[Desktop Entry]' Type=Application 'Name=Fern Desktop' Exec=fern-desktop Icon=fern-desktop Terminal=false; do
  grep -Fxq "$line" "$entry"
done
if command -v desktop-file-validate >/dev/null; then
  desktop-file-validate "$entry"
fi
echo "Checked Linux package"
