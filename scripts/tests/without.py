#!/usr/bin/env python3
"""Would coverage hold without these tests? usage: without.py COV.json OUT.json NAME...
Writes OUT.json without the tests whose name contains a NAME, for `report.py check COV.json OUT.json`.
"""
import json, sys

cov, out, *names = sys.argv[1:]
data = json.load(open(cov))
gone = [t for t in data["tests"] if any(n in t for n in names)]
unused = [n for n in names if not any(n in t for t in gone)]
assert not unused, f"no test matches {unused}"
data["tests"] = {t: row for t, row in data["tests"].items() if t not in gone}
json.dump(data, open(out, "w"))
print(len(gone), "tests removed,", len(data["tests"]), "left")
