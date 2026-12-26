"""Tests scripts/trials/rules.py without a model. Run: python3 scripts/tests/rules_test.py

The dry run needs the programs of `scripts/trials/rules.py build` and is skipped without them."""
import json
import subprocess
import sys
import tempfile
import threading
import unittest
from pathlib import Path

TRIALS = Path(__file__).resolve().parents[1] / "trials"
sys.path.insert(0, str(TRIALS))
import lessons  # noqa: E402
import rules  # noqa: E402

CASES = "sundays", "cancel", "printing", "season", "kitchen", "spans"


class Rules(unittest.TestCase):
    @unittest.skipUnless((rules.BIN / "made.json").exists(), "build first: scripts/trials/rules.py build")
    def test_dry_run_counts_and_goes_on(self):
        with tempfile.TemporaryDirectory() as out:
            command = [sys.executable, TRIALS / "rules.py", "run", "--dry", "--times", "1", "--jobs", "12", "--out", out]
            command += [part for name in CASES for part in ("--case", name)]
            first = subprocess.run(command, capture_output=True, text=True, check=True).stdout
            # Played models fail only where a changed rule matters and the text is old.
            self.assertIn("| rule | 2 | 0 | 2 | 2 | 0 |", first)
            self.assertEqual(first.count("| all | 3 | 1 | 3 | 2 | 0 |"), 2, first)
            self.assertIn("No result for technical reasons: none", first)

            (Path(out) / "spans-1-new.json").unlink()
            again = subprocess.run(command, capture_output=True, text=True, check=True).stdout
            self.assertEqual([line.split(":")[0] for line in again.splitlines() if " USD" in line and " s, " in line], ["spans 1 new"])

    def test_no_check_passes_without_work(self):
        nothing = {"tasks": [], "report": "", "messages": [], "folders": [], "said": "", "commits": []}
        for name, task in rules.TASKS.items():
            with tempfile.TemporaryDirectory() as folder:
                for file, text in (task["files"] if task["comparison"] == "agent" else {}).items():
                    (Path(folder) / file).parent.mkdir(parents=True, exist_ok=True)
                    (Path(folder) / file).write_text(text)
                facts = Path(folder) / "facts.json"
                facts.write_text(json.dumps(nothing))
                self.assertIsNotNone(lessons.check(task, folder, str(facts)), name)

    def test_tasks_fit_the_comparison(self):
        for which, least in ("lead", 8), ("agent", 12):
            tasks = [task for task in rules.TASKS.values() if task["comparison"] == which]
            self.assertGreaterEqual(len(tasks), least)
            self.assertGreaterEqual(3 * sum(task["field"] == "other" for task in tasks), len(tasks))
            self.assertEqual({task["group"] for task in tasks}, set(rules.GROUPS))

    def test_pairs_with_a_technical_failure_do_not_count(self):
        cost = {"usd": 1, "tokens in": 1, "tokens out": 1, "seconds": 1}
        ends = {"a": (False, True), "b": (True, False), "c": (True, True), "d": (True, None)}
        runs = [{"name": name, "trial": 1, "variant": variant, **cost, **({"technical": "x"} if end is None else {"passed": end})}
            for name, both in ends.items() for variant, end in zip(rules.VARIANTS, both)]
        found = lessons.tally(runs, rules.VARIANTS)
        self.assertEqual((found["pairs"], found["passed"], found["rescue"], found["harm"]), (3, [2, 2], 1, 1))

    def test_never_more_clients_than_seats(self):
        room, now, most = rules.Seats(4), [0], [0]

        def sit(count):
            with room.take(count):
                now[0] += count
                most[0] = max(most[0], now[0])
                threading.Event().wait(0.01)
                now[0] -= count

        threads = [threading.Thread(target=sit, args=(count,)) for count in (3, 1, 3, 1, 1, 3)]
        for thread in threads:
            thread.start()
        for thread in threads:
            thread.join()
        self.assertLessEqual(most[0], 4)
        self.assertEqual(now[0], 0)


if __name__ == "__main__":
    unittest.main()
