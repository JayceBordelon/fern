#!/usr/bin/env python3
"""Coverage per module and overlap between tests, from per_test_coverage.py or ui_coverage.mjs.

usage: report.py modules COV.json...        lines and branches per module
       report.py overlap COV.json [count]   tests that reach nothing alone, and the closest pairs
       report.py reach COV.json FILE LINE   tests that reach one line
       report.py check BEFORE.json AFTER.json   fails if a line or branch count dropped
"""
import collections, itertools, json, sys

def load(path):
    data = json.load(open(path))
    ui = "lines" not in data["total"]
    tests = {}
    for name, t in data["tests"].items():
        if ui:
            lines = {(f, n) for f, c in t["files"].items() for n in c["lines"]}
            branches = {(f, b) for f, c in t["files"].items() for b in c["blocks"] + c["functions"]}
        else:
            lines = {(f, n) for f, rows in t["lines"].items() for n in rows}
            branches = {(f, b) for f, rows in t["branches"].items() for b in rows}
        tests[name] = (lines, branches, t["time"])
    if ui:
        seen = collections.defaultdict(set)
        for t in data["tests"].values():
            for f, c in t["files"].items():
                seen[f].update(c["allBlocks"], c["allFunctions"])
        total = {"lines": data["total"], "branches": {f: len(s) for f, s in seen.items()}}
    else:
        total = data["total"]
    return total, tests

short = lambda path: path.split("/copy/")[-1]

def modules(paths):
    for path in paths:
        total, tests = load(path)
        hit = [collections.Counter(f for f, _ in set().union(*(t[i] for t in tests.values()))) for i in (0, 1)]
        rows, sums = [], [0, 0, 0, 0]
        for f, n in total["lines"].items():
            b = total["branches"].get(f, 0)
            row = (hit[0][f], n, hit[1][f], b)
            sums = [x + y for x, y in zip(sums, row)]
            if n: rows.append((row, short(f)))
        pct = lambda a, b: f"{100 * a / b:.1f}%" if b else "none"
        print(f"\n| {path.split('/')[-1]} | Lines | Line % | Branches | Branch % |\n|---|---|---|---|---|")
        for (a, n, c, b), f in sorted(rows, key=lambda r: r[0][0] - r[0][1]):
            print(f"| {f} | {a}/{n} | {pct(a, n)} | {c}/{b} | {pct(c, b)} |")
        print(f"| Total | {sums[0]}/{sums[1]} | {pct(*sums[:2])} | {sums[2]}/{sums[3]} | {pct(*sums[2:])} |")

def overlap(path, count=40):
    _, tests = load(path)
    owners = collections.Counter(itertools.chain.from_iterable(t[0] | t[1] for t in tests.values()))
    idle = [(t[2], n) for n, t in tests.items() if not any(owners[x] == 1 for x in t[0] | t[1])]
    print(f"{len(tests)} tests, {len(idle)} reach no line or branch that another test misses, {sum(t for t, _ in idle):.1f} s")
    for t, n in sorted(idle, reverse=True)[:count]: print(f"  {t:6.2f}  {n}")
    pairs = []
    for a, b in itertools.combinations(tests, 2):
        x, y = tests[a][0] | tests[a][1], tests[b][0] | tests[b][1]
        if len(x) < 20 or len(y) < 20 or min(len(x), len(y)) / max(len(x), len(y)) < .8: continue
        same = len(x & y) / len(x | y)
        if same > .9: pairs.append((same, a, b))
    print(f"\n{len(pairs)} pairs share more than 90% of what they reach")
    for same, a, b in sorted(pairs, reverse=True)[:count]: print(f"  {same:.3f}  {a}  ~  {b}")

def reach(path, file, line):
    _, tests = load(path)
    for n, t in tests.items():
        if any(f.endswith(file) and l == int(line) for f, l in t[0]): print(n)

def check(before, after):
    bad = False
    for i, kind in enumerate(("lines", "branches")):
        sizes = []
        for path in (before, after):
            total, tests = load(path)
            sizes.append(len(set().union(*(t[i] for t in tests.values()))) / max(1, sum(total[kind].values())))
        print(f"{kind}: {sizes[0]:.2%} before, {sizes[1]:.2%} after")
        bad |= round(sizes[1], 4) < round(sizes[0], 4)
    sys.exit(bad)

command, *rest = sys.argv[1:]
if command == "modules": modules(rest)
elif command == "overlap": overlap(rest[0], int(rest[1]) if len(rest) > 1 else 40)
elif command == "reach": reach(*rest)
else: check(*rest)
