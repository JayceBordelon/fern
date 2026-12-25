# What the tests reach

Coverage of every single test, and proof by breaking the product on purpose. `map.sh` works in a copy and never changes your checkout:

```sh
scripts/tests/map.sh REPO COMMIT OUT_DIR
```

| Needs | Why |
|---|---|
| `rustup component add llvm-tools`, or `LLVM_BIN` | `llvm-cov` of the same LLVM as `rustc` |
| cargo-nextest, node 24, python3 | Lists and runs the tests |
| A short `TMPDIR`, such as `/tmp/x` | Paths of private sockets have a limit |
| A throwaway `FERN_HOME` | Never touch the real one |
| About 8 GB and 10 minutes | A build with coverage. `JOBS=4` is the default |

In `OUT_DIR`, `surfaces.md` lists what no test reaches, `modules.txt` holds the coverage and `overlap-*.txt` the tests that may repeat others. The numbers per test are in `cli-cov.json`, `desktop-cov.json` and `ui-cov.json`.

## Ask a question

| Question | Command |
|---|---|
| Did a change lose coverage? | `report.py check BEFORE.json AFTER.json` |
| Which tests reach this line? | `report.py reach COV.json FILE LINE` |
| Which tests repeat others? | `report.py overlap COV.json 30` |
| Does coverage hold without a test? | `without.py COV.json OUT.json NAME`, then `report.py check COV.json OUT.json` |
| Which tests notice a break? | Add it to `breaks.py`, then `prove.py rust COV.json . OUT.json NUMBER` |
| The same for the interface | `prove.py ui OUT.json` |
| Which conditions does nobody check? | `flip.py COV.json OUT.json MINUTES FILE...` |

Coverage alone never proves that a test is not needed. Break what its name claims and see which other test fails.

## Traps

- `prove.py` and `flip.py` edit sources. Run them in `OUT_DIR/copy`, never in a checkout. `flip.py` needs the `broken()` that `prove.py` adds.
- Cargo compares times: restore a source with `touch`, or it keeps the broken build.
- Daemon tests clear their environment. `coverage.patch` passes the coverage and break variables on. Update it when `map.sh` can no longer apply it.
- A process that is killed writes no coverage, so real numbers are a little higher.
- `ui_coverage.mjs` is in `desktop/tests/`, because `scripts/` holds no JavaScript.

## Trials

`python3 scripts/tests/lessons_test.py` tests `scripts/trials/lessons.py` with played agents. It needs no model and no build. CI does not run it.

`python3 scripts/tests/rules_test.py` does the same for `scripts/trials/rules.py`. Its dry run goes through Fern and is skipped until `scripts/trials/rules.py build` has made the programs.
