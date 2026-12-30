#!/bin/sh
# Start the app with the page in app/ from Vite, which reloads what changes.
# Without the default features Tauri opens devUrl. A shipped app has neither that nor its policy (app/vite.config.ts).
set -eu
cd "$(dirname "$0")/.."
[ -d app/node_modules ] || npm ci --prefix app --ignore-scripts
port=${HELDOUT_DESKTOP_DEV_PORT:-1420}
target="${CARGO_TARGET_DIR:-$PWD/src-tauri/target}"
export CARGO_TARGET_DIR="$target"
# Its own identifier keeps the settings of an installed app apart.
export TAURI_CONFIG="{\"identifier\":\"app.heldout.desktop.dev\",\"build\":{\"devUrl\":\"http://localhost:$port\"}}"
cargo build --locked --manifest-path ../Cargo.toml --bin heldout
cargo build --locked --no-default-features --manifest-path src-tauri/Cargo.toml
app/node_modules/.bin/vite app --port "$port" --strictPort &
page=$!
trap 'kill "$page"' EXIT
trap 'exit 1' INT TERM
until curl -fso /dev/null "http://localhost:$port"; do
  kill -0 "$page"
  sleep 0.1
done
"$target/debug/heldout-desktop" "$@"
