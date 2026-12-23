#!/bin/sh
# Measures every test on its own and prints which surfaces, lines and branches the tests reach.
# Usage: map.sh REPO COMMIT OUT_DIR. README.md lists what it needs.
set -eu
here=$(cd "$(dirname "$0")" && pwd); repo=$1; commit=$2; mkdir -p "$3"; out=$(cd "$3" && pwd)
copy=$out/copy; jobs=${JOBS:-4}
host=$(rustc -vV | sed -n 's/^host: //p')
export LLVM_BIN="${LLVM_BIN:-$(rustc --print sysroot)/lib/rustlib/$host/bin}" CARGO_BUILD_JOBS="$jobs"
test -x "$LLVM_BIN/llvm-cov" || { echo "No llvm-cov in $LLVM_BIN" >&2; exit 1; }

# A copy without history: the scripts and the patch change sources. A second run reuses its build.
rm -rf "$copy"; mkdir "$copy"
git -C "$repo" archive "$commit" | tar -xmf - -C "$copy"
cd "$copy"; git init -q; git add -A; git -c user.name=map -c user.email=map@localhost commit -qm base
git apply "$here/coverage.patch"

printf '#!/bin/sh\nexec "$@" -C instrument-coverage -Zcoverage-options=branch\n' > "$out/wrap.sh"; chmod +x "$out/wrap.sh"
list() {
  RUSTC_BOOTSTRAP=1 RUSTC_WORKSPACE_WRAPPER="$out/wrap.sh" CARGO_TARGET_DIR="$out/target" \
  LLVM_PROFILE_FILE="$out/target/build-%p.profraw" \
  cargo nextest list --manifest-path "$1" --all-features --locked --message-format json > "$2"
}
(cd desktop && npm ci --ignore-scripts --no-audit --no-fund >/dev/null)
list cli/Cargo.toml "$out/cli-list.json"
list desktop/src-tauri/Cargo.toml "$out/desktop-list.json"
python3 "$here/per_test_coverage.py" "$out/cli-list.json" "$out/cli-cov.json" "$jobs"
python3 "$here/per_test_coverage.py" "$out/desktop-list.json" "$out/desktop-cov.json" "$jobs"
node "$here/../../desktop/tests/ui_coverage.mjs" desktop "$out/ui-cov.json" "$jobs"

python3 "$here/surfaces.py" . "$out/cli-cov.json" "$out/desktop-cov.json" > "$out/surfaces.md"
python3 "$here/report.py" modules "$out/cli-cov.json" "$out/desktop-cov.json" "$out/ui-cov.json" > "$out/modules.txt"
for part in cli desktop ui; do python3 "$here/report.py" overlap "$out/$part-cov.json" > "$out/overlap-$part.txt"; done
echo "Tables are in $out: surfaces.md, modules.txt, overlap-*.txt"
