#!/usr/bin/env python3
"""Runs every Rust test alone and records which product lines and branches it reaches.

usage: per_test_coverage.py LIST.json OUT.json [jobs] [filter]
LIST.json comes from `cargo nextest list --message-format json` on a build with coverage.
LLVM_BIN names the folder with llvm-cov and llvm-profdata of the same LLVM as rustc.
"""
import concurrent.futures as futures, json, os, pathlib, re, shutil, subprocess, sys, tempfile, time

listing, out, jobs = sys.argv[1], sys.argv[2], int(sys.argv[3]) if len(sys.argv) > 3 else 4
llvm = pathlib.Path(os.environ["LLVM_BIN"])
TEST_FILE = re.compile(r"/tests?(\.rs|/)|/integration(\.rs|/)|/evaluation\.rs|/lifecycle\.rs|/fixtures?/")
SKIP = r"\.cargo/|rustlib|/rustc/|/target/"
cuts = {}

def product(path, line):
    """False for test code: whole test files and everything after `#[cfg(test)] mod`."""
    if TEST_FILE.search(path):
        return False
    if path not in cuts:
        text = open(path).read()
        at = re.search(r"#\[cfg\(test\)\]\s*(#\[[^\]]*\]\s*)*mod \w+ \{", text)
        cuts[path] = text[: at.start()].count("\n") + 1 if at else 1 << 30
    return line < cuts[path]

def lcov(binary, profile):
    # Integration tests drive the built program, which has a coverage map of its own.
    program = pathlib.Path(binary).parent.parent / "heldout"
    extra = ["-object", program] if "/heldout-" not in binary and "desktop" not in binary and program.exists() else []
    text = subprocess.run([llvm / "llvm-cov", "export", "-format=lcov", "--skip-expansions", "--skip-functions",
        f"--ignore-filename-regex={SKIP}", f"-instr-profile={profile}", binary, *extra], capture_output=True, text=True, check=True).stdout
    lines, branches, path = {}, {}, ""
    for row in text.splitlines():
        kind, _, rest = row.partition(":")
        if kind == "SF":
            path = rest
        elif kind == "DA":
            line, hits = rest.split(",")[:2]
            if product(path, int(line)):
                lines.setdefault(path, {})[int(line)] = int(hits) > 0
        elif kind == "BRDA":
            line, block, branch, hits = rest.split(",")
            if product(path, int(line)):
                branches.setdefault(path, {})[f"{line}.{block}.{branch}"] = hits not in ("-", "0")
    return lines, branches

def one(job):
    binary, cwd, name = job
    work = tempfile.mkdtemp(prefix="c")
    try:
        os.mkdir(work + "/home")
        env = {**os.environ, "LLVM_PROFILE_FILE": work + "/%p-%m.profraw", "HELDOUT_HOME": work + "/home",
            # Each test runs alone here too, so `isolated_test!` may change its environment.
            "NEXTEST_EXECUTION_MODE": "process-per-test"}
        begun = time.time()
        run = subprocess.run([binary, "--exact", name, "--test-threads=1"], cwd=cwd, env=env, capture_output=True, text=True)
        took = time.time() - begun
        raw = [str(p) for p in pathlib.Path(work).glob("*.profraw")]
        subprocess.run([llvm / "llvm-profdata", "merge", "-sparse", "--failure-mode=all", "-o", work + "/p", *raw], check=True, capture_output=True)
        lines, branches = lcov(binary, work + "/p")
        hit = lambda table: {f: [k for k, v in rows.items() if v] for f, rows in table.items() if any(rows.values())}
        shape = {f: len(r) for f, r in lines.items()}, {f: len(r) for f, r in branches.items()}
        return name, {"ok": run.returncode == 0, "time": round(took, 3), "binary": os.path.basename(binary),
                      "lines": hit(lines), "branches": hit(branches)}, shape
    finally:
        shutil.rmtree(work, ignore_errors=True)

work = []
for suite in json.load(open(listing))["rust-suites"].values():
    for name, case in suite["testcases"].items():
        if not case["ignored"]:
            if len(sys.argv) < 5 or sys.argv[4] in suite["binary-path"]: work.append((suite["binary-path"], suite["cwd"], name))
tests, total = {}, {"lines": {}, "branches": {}}
with futures.ThreadPoolExecutor(jobs) as pool:
    for name, row, (lines, branches) in pool.map(one, work):
        tests[row["binary"].rsplit("-", 1)[0] + "::" + name] = row
        for table, part in (("lines", lines), ("branches", branches)):
            for path, count in part.items():
                total[table][path] = max(count, total[table].get(path, 0))
json.dump({"total": total, "tests": tests}, open(out, "w"))
print(len(tests), "tests,", sum(not t["ok"] for t in tests.values()), "failed")
