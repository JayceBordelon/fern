#!/bin/sh
# Stage a local prefix. Cargo needs the locked dependencies in its cache.
set -eu
cd "$(dirname "$0")/.."
[ "$(uname -s)" = Linux ] || { echo "Requires Linux" >&2; exit 1; }

npm ci --prefix app --ignore-scripts >&2
npm run --prefix app build >&2
export CARGO_TARGET_DIR="${FERN_DESKTOP_TARGET_DIR:-$PWD/src-tauri/target}"
cargo build --locked --offline --release --manifest-path src-tauri/Cargo.toml --bin fern-desktop

cargo build --locked --offline --release --manifest-path ../Cargo.toml --bin fern
prefix="$PWD/dist/linux"
apps="$prefix/share/applications"
icons="$prefix/share/icons/hicolor/512x512/apps"
umask 022
mkdir -p "$prefix/bin" "$apps" "$icons"
install -m 755 "$CARGO_TARGET_DIR/release/fern" "$prefix/bin/fern"
install -m 755 "$CARGO_TARGET_DIR/release/fern-desktop" "$prefix/bin/fern-desktop"
install -m 644 ../assets/png/fern-mark.png "$icons/fern-desktop.png"
cat > "$apps/fern-desktop.desktop" <<'ENTRY'
[Desktop Entry]
Type=Application
Name=Fern Desktop
Exec=fern-desktop
Icon=fern-desktop
Terminal=false
Categories=Development;
ENTRY
echo "$prefix"
