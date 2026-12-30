#!/usr/bin/env python3
"""Flips every one-line `if` in the given Rust files, one at a time, and lists what each suspect test notices alone.

usage: flip.py COV.json OUT.json [minutes] FILE...
Run it in a scratch copy whose lib.rs already has `broken()` (prove.py adds it), with COV.json from the same HEAD.
Suspects are the tests that reach nothing another test misses. Tests that are no suspects run first. Suspects only run when none of those notices the flip.
"""
import concurrent.futures as futures, difflib, json, os, re, shutil, subprocess, sys, tempfile, time

cov, out, minutes, *files = sys.argv[1:]
data = json.load(open(cov))["tests"]
IF = re.compile(r"^(\s*(?:\} else )?if )(?!let |.*\blet )(.+)( \{)$")

def keys(row): return {(f, n) for f, ls in row["lines"].items() for n in ls}
count = {}
for row in data.values():
    for key in keys(row): count[key] = count.get(key, 0) + 1
suspects = {t for t, row in data.items() if t.startswith("heldout::") and all(count[k] > 1 for k in keys(row))}
flips = []
for path in files:
    base = subprocess.run(["git", "show", "HEAD:" + path], capture_output=True, text=True, check=True).stdout.split("\n")
    now = open(path).read().split("\n")
    where = {}
    for tag, a, b, c, _ in difflib.SequenceMatcher(None, base, now, False).get_opcodes():
        if tag == "equal": where.update({a + i: c + i for i in range(b - a)})
    for i, line in enumerate(base):
        if line.startswith("#[cfg(test)]") and i + 1 < len(base) and base[i + 1].startswith("mod"): break
        match = IF.match(line)
        if not match or i not in where: continue
        reached = [t for t, row in data.items() if t.startswith("heldout::") and any(f.endswith("/" + path) and i + 1 in ls for f, ls in row["lines"].items())]
        if not suspects & set(reached): continue
        number = 1000 + len(flips)
        now[where[i]] = f"{match[1]}({match[2]}) != crate::broken({number}){match[3]}"
        flips.append((number, f"{path}:{i + 1}", match[2], reached))
    open(path, "w").write("\n".join(now))
listing = json.loads(subprocess.run(["cargo", "nextest", "list", "--lib", "--all-features", "--locked", "--message-format", "json"], stdout=subprocess.PIPE, check=True).stdout)
binary = next(iter(listing["rust-suites"].values()))["binary-path"]
import random; random.Random(1).shuffle(flips)
print(len(flips), "flips,", len(suspects), "suspects", flush=True)

def run(number, test):
    home = tempfile.mkdtemp(prefix="b")
    try:
        code = subprocess.run([binary, "--exact", test.split("::", 1)[1]], capture_output=True, timeout=10,
            env={**os.environ, "HELDOUT_HOME": home, "HELDOUT_BREAK": str(number), "NEXTEST_EXECUTION_MODE": "process-per-test"}).returncode
    except subprocess.TimeoutExpired: code = -1
    shutil.rmtree(home, ignore_errors=True)
    return code != 0

SLOW = {t for t in suspects if data[t].get("time", 0) > 2.4}
result, end = [], time.time() + 60 * float(minutes)
with futures.ThreadPoolExecutor(int(os.environ.get("JOBS", 4))) as pool:
    for number, at, text, reached in flips:
        if time.time() > end: break
        # Cheapest first. Once a test that stays notices, the flip says nothing against removing a suspect.
        def first(tests):
            for i in range(0, len(tests), 4):
                bad = [t for t, failed in zip(tests[i:i + 4], pool.map(lambda t: run(number, t), tests[i:i + 4])) if failed]
                if bad: return bad
            return []
        order = sorted((t for t in reached if t not in SLOW), key=lambda t: data[t].get("time", 0))
        others = first([t for t in order if t not in suspects])
        mine = [] if others else [t for t in order if t in suspects]
        failed = [t for t, bad in zip(mine, pool.map(lambda t: run(number, t), mine)) if bad]
        result.append({"at": at, "if": text, "reached": len(reached), "suspects": failed, "other": others[:1]})
        print(number, at, "reached", len(reached), "suspects failed", len(failed), "other", others[:1], flush=True)
        json.dump({"flips": len(flips), "suspects": sorted(suspects), "rows": result}, open(out, "w"), indent=1)
