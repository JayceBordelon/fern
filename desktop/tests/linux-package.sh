#!/bin/sh
# Exercise the Linux build script with a synthetic Cargo target on any host.
set -eu
cd "$(dirname "$0")/../.."
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
desktop="$tmp/My Apps/desktop"
mkdir -p "$tmp/bin" "$desktop/scripts" "$desktop/app" "$tmp/My Apps/brand/square"
cp desktop/scripts/build-linux.sh "$desktop/scripts/"
cp brand/square/tab-icon.svg "$tmp/My Apps/brand/square/"

if [ "$(uname -s)" != Linux ]; then
  printf '#!/bin/sh\necho Linux\n' > "$tmp/bin/uname"
  chmod +x "$tmp/bin/uname"
fi
cat > "$tmp/bin/cargo" <<'CARGO'
#!/bin/sh
set -eu
case "$*" in
"build --locked --offline --release --manifest-path src-tauri/Cargo.toml --bin heldout-desktop") bin=heldout-desktop ;;
"build --locked --offline --release --manifest-path ../Cargo.toml --bin heldout") bin=heldout ;;
*) exit 1 ;;
esac
mkdir -p "$CARGO_TARGET_DIR/release"
echo "$bin" > "$CARGO_TARGET_DIR/release/$bin"
CARGO
printf '#!/bin/sh\necho "npm $*" >> "$TEST_LOG"\n' > "$tmp/bin/npm"
chmod +x "$tmp/bin/cargo" "$tmp/bin/npm"
export TEST_LOG="$tmp/log"
PATH="$tmp/bin:$PATH" "$desktop/scripts/build-linux.sh"
grep -Fxq 'npm run --prefix app build' "$TEST_LOG"

prefix="$tmp/moved prefix"
mv "$desktop/dist/linux" "$prefix"
test -x "$prefix/bin/heldout-desktop"
test -x "$prefix/bin/heldout"
cmp "$desktop/src-tauri/target/release/heldout" "$prefix/bin/heldout"
cmp "$desktop/src-tauri/target/release/heldout-desktop" "$prefix/bin/heldout-desktop"
cmp brand/square/tab-icon.svg "$prefix/share/icons/hicolor/scalable/apps/heldout-desktop.svg"
entry="$prefix/share/applications/heldout-desktop.desktop"
for line in '[Desktop Entry]' Type=Application 'Name=Heldout' Exec=heldout-desktop Icon=heldout-desktop Terminal=false; do
  grep -Fxq "$line" "$entry"
done
if command -v desktop-file-validate >/dev/null; then
  desktop-file-validate "$entry"
fi
echo "Checked Linux package"
