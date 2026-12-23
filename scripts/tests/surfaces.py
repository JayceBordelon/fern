#!/usr/bin/env python3
"""Lists every surface found in the sources with the tests that reach or name it, as Markdown.

usage: surfaces.py ROOT CLI-COV.json DESKTOP-COV.json   (run from the repository root)
"reach" comes from coverage, "named in" from the text of the test files.
A surface with neither is a gap. Zero reach with a name means a stub answered for it.
"""
import json, pathlib, re, sys

root = pathlib.Path(sys.argv[1])
cover = {"cli": json.load(open(sys.argv[2]))["tests"], "desktop": json.load(open(sys.argv[3]))["tests"]}
read = lambda path: (root / path).read_text()
NON_TEST = re.compile(r"#\[cfg\(test\)\]\s*(?:#\[[^\]]*\]\s*)*mod \w+ \{")

def test_text():
    texts = {}
    for path in [*root.glob("cli/src/**/*.rs"), *root.glob("cli/tests/*.rs"), *root.glob("desktop/src-tauri/src/**/*.rs")]:
        text, name = path.read_text(), str(path.relative_to(root))
        at = NON_TEST.search(text)
        whole = re.search(r"/tests?(\.rs|/)|/integration|/lifecycle\.rs|/evaluation\.rs", "/" + name)
        if whole: texts[name] = text
        elif at: texts[name] = text[at.start():]
    for path in [*root.glob("desktop/tests/*.*js"), *root.glob("desktop/tests/*.py")]: texts[str(path.relative_to(root))] = path.read_text()
    return texts
texts = test_text()

def named(pattern, only=""):
    found = [(len(re.findall(pattern, text)), name) for name, text in texts.items() if re.search(only, name)]
    return ", ".join(f"{name.replace('desktop/src-tauri/src/', 'desktop:').replace('cli/src/', 'cli:').replace('desktop/tests/', 'ui:')} {n}" for n, name in sorted(found, reverse=True) if n) or "none"

def reach(crate, path, name):
    source = read(path).split("\n")
    at = next((i for i, line in enumerate(source) if re.search(rf"\bfn {name}\b", line)), None)
    if at is None: return "?"
    indent = re.match(r"\s*", source[at])[0]
    end = next(i for i in range(at, len(source)) if source[i].startswith(indent + "}"))
    body = set(range(at + 2, end + 1))
    return sum(any(f.endswith("/" + path) and body & set(rows) for f, rows in t["lines"].items()) for t in cover[crate].values())

def table(title, rows):
    print(f"\n### {title} ({len(rows)})\n\n| Surface | Rust tests that reach it | Named in tests |\n|---|---|---|")
    for row in rows: print("| " + " | ".join(str(cell) for cell in row) + " |")

daemon = read("cli/src/daemon.rs")
routes = re.findall(r'\.route\(\s*"([^"]+)",\s*(.*?)(?=\n        \.|\n        //)', daemon, re.S)
rows = []
for path, handler in routes:
    name = re.search(r"(?:get|post)\((\w+)\)", handler)
    rows.append((path, reach("cli", "cli/src/daemon.rs", name[1]) if name else "closure", named(re.escape(path) + r'(?=["?`\s])')))
table("Daemon routes", rows)
tools = [t["name"] for file in ("tools", "tools-orchestrator") for t in json.loads(read(f"prompts/{file}.json"))]
table("MCP tools", [(name, "", named(r'"' + name + r'"')) for name in dict.fromkeys(tools)])
main = read("cli/src/main.rs")
commands = sorted(set(re.findall(r'"([a-z]+)"', " ".join(re.findall(r'^        Some\(([^)]*)\)', main, re.M)))))
table("Commands", [(c, "", named(rf'args\(\["{c}"|\["{c}"|\.arg\("{c}"\)', r"cli/tests/|cli/src/(main|commands|transport)\.rs")) for c in commands])
rows = []
for path in sorted(root.glob("desktop/src-tauri/src/**/*.rs")):
    for name in re.findall(r"#\[tauri::command\]\s*(?:pub(?:\(\w+\))? )?(?:async )?fn (\w+)", path.read_text()):
        rows.append((name, reach("desktop", str(path.relative_to(root)), name), named(rf'["\']{name}["\']')))
table("Desktop commands", rows)
schema = "".join(p.read_text() for p in root.glob("cli/src/**/*.rs"))
tables = sorted(set(re.findall(r"CREATE TABLE (?:IF NOT EXISTS )?(\w+)", schema)) - {"future"})
table("Tables", [(t, "", named(rf"\b{t}\b(?!\()", r"cli/src/(store|memory|sync|ledger|impact)|local_history|recall_quality")) for t in tables if not t.endswith("_new")])
