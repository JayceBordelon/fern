#!/usr/bin/env python3
"""Breaks the product on purpose, one break at a time, and lists which tests notice.

usage: prove.py rust COV.json CRATE_DIR OUT.json [NUMBER...]     (CRATE_DIR: "." or "desktop/src-tauri")
Run it in a scratch copy, never in a checkout you keep: it edits sources.
A break is only run against the tests that reach its line, so COV.json must be from the same sources.
"""
import concurrent.futures as futures, json, os, shutil, subprocess, sys, tempfile, time
from breaks import CLI, DESKTOP

def rust(cov, crate, out, *only):
    data, plan = json.load(open(cov))["tests"], CLI if crate == "." else DESKTOP
    plan = [row for row in plan if not only or str(row[0]) in only]
    jobs = []
    for number, name, path, old, new in plan:
        text = open(path).read()
        assert text.count(old) >= 1, (number, "not found")
        if text.count(old) > 1: print("note:", number, "has", text.count(old), "matches, using the first")
        at = subprocess.run(["git", "show", "HEAD:" + path], capture_output=True, text=True).stdout
        first = at[: at.index(old)].count("\n") + 1
        span = range(first, first + old.count("\n") + 1)
        reached = [t for t, row in data.items() if any(f.endswith("/" + path) and set(span) & set(ls) for f, ls in row["lines"].items())]
        jobs.append((number, name, reached))
        open(path, "w").write(text.replace(old, new.replace("BROKEN", f"crate::broken({number})"), 1))
    root = "cli/src/lib.rs" if crate == "." else "desktop/src-tauri/src/main.rs"
    with open(root, "a") as file:
        file.write('\npub(crate) fn broken(n: u32) -> bool {\n    std::env::var("HELDOUT_BREAK").is_ok_and(|v| v == n.to_string())\n}\n')
    listing = json.loads(subprocess.run(["cargo", "nextest", "list", "--all-features", "--locked", "--message-format", "json"],
        cwd=crate, stdout=subprocess.PIPE, check=True).stdout)
    where = {}
    for suite in listing["rust-suites"].values():
        binary = os.path.basename(suite["binary-path"]).rsplit("-", 1)[0]
        for test in suite["testcases"]: where[binary + "::" + test] = (suite["binary-path"], suite["cwd"], test)
    def run(number, test):
        binary, cwd, name = where[test]
        home = tempfile.mkdtemp(prefix="b")
        begun = time.time()
        try:
            code = subprocess.run([binary, "--exact", name], cwd=cwd, capture_output=True, timeout=75,
                env={**os.environ, "HELDOUT_HOME": home, "HELDOUT_BREAK": str(number), "NEXTEST_EXECUTION_MODE": "process-per-test"}).returncode
        except subprocess.TimeoutExpired: code = -1
        shutil.rmtree(home, ignore_errors=True)
        return test, code != 0, time.time() - begun
    result = {}
    with futures.ThreadPoolExecutor(int(os.environ.get("JOBS", 4))) as pool:
        clean = {t for _, _, reached in jobs for t in reached}
        flaky = {t for t, bad, _ in pool.map(lambda t: run(0, t), clean) if bad}
        for number, name, reached in jobs:
            rows = list(pool.map(lambda t: run(number, t), reached))
            result[number] = {"break": name, "reached": len(reached), "failed": [t for t, bad, _ in rows if bad and t not in flaky]}
            print(number, name, "reached", len(reached), "failed", len(result[number]["failed"]), flush=True)
    json.dump({"failing without a break": sorted(flaky), "breaks": result}, open(out, "w"), indent=1)

if sys.argv[1] == "rust": rust(*sys.argv[2:])
