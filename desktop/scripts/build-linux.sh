#!/bin/sh
# Stage a local prefix. Cargo needs the locked dependencies in its cache.
set -eu
cd "$(dirname "$0")/.."
[ "$(uname -s)" = Linux ] || { echo "Requires Linux" >&2; exit 1; }

npm ci --prefix app --ignore-scripts >&2
npm run --prefix app build >&2
export CARGO_TARGET_DIR="${HELDOUT_DESKTOP_TARGET_DIR:-$PWD/src-tauri/target}"
cargo build --locked --offline --release --manifest-path src-tauri/Cargo.toml --bin heldout-desktop

cargo build --locked --offline --release --manifest-path ../Cargo.toml --bin heldout
prefix="$PWD/dist/linux"
apps="$prefix/share/applications"
icons="$prefix/share/icons/hicolor/512x512/apps"
umask 022
mkdir -p "$prefix/bin" "$apps" "$icons"
install -m 755 "$CARGO_TARGET_DIR/release/heldout" "$prefix/bin/heldout"
install -m 755 "$CARGO_TARGET_DIR/release/heldout-desktop" "$prefix/bin/heldout-desktop"
install -m 644 ../assets/png/heldout-mark.png "$icons/heldout-desktop.png"
cat > "$apps/heldout-desktop.desktop" <<'ENTRY'
[Desktop Entry]
Type=Application
Name=Heldout
Exec=heldout-desktop
Icon=heldout-desktop
Terminal=false
Categories=Development;
ENTRY
echo "$prefix"
