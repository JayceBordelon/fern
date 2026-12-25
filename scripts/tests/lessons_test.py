"""Tests scripts/trials/lessons.py without a model. Run: python3 scripts/tests/lessons_test.py"""
import json
import subprocess
import sys
import tempfile
import unittest
from concurrent import futures
from pathlib import Path

TRIALS = Path(__file__).resolve().parents[1] / "trials"
sys.path.insert(0, str(TRIALS))
import lessons  # noqa: E402


class Lessons(unittest.TestCase):
    def test_played_trial_counts_and_goes_on(self):
        with tempfile.TemporaryDirectory() as out:
            command = [sys.executable, TRIALS / "lessons.py", "paired", "--dry", "--times", "1", "--jobs", "16", "--out", out]
            first = subprocess.run(command, capture_output=True, text=True, check=True).stdout
            runs = {file.name: json.loads(file.read_text()) for file in Path(out).glob("*.json")}
            self.assertEqual(len(runs), 48)
            # Played agents fail only where a lesson is needed and missing.
            self.assertIn("| help | 8 | 0 | 8 | 8 | 0 |", first)
            self.assertIn("| total | 24 | 16 | 24 | 8 | 0 |", first)
            for name in lessons.TASKS:
                plain, more = (runs[f"{name}-1-{variant}.json"]["prompt"] for variant in lessons.VARIANTS)
                self.assertTrue(more.startswith(plain + "\n\nLessons from earlier work."), name)

            (Path(out) / "stock-1-with.json").unlink()
            again = subprocess.run(command, capture_output=True, text=True, check=True).stdout
            self.assertEqual([line.split(":")[0] for line in again.splitlines() if " USD" in line and " s, " in line], ["stock 1 with"])

    def test_no_check_passes_without_work(self):
        def untouched(task):
            with tempfile.TemporaryDirectory() as folder:
                lessons.write(Path(folder), task["files"])
                return lessons.check(task, folder)

        with futures.ThreadPoolExecutor(8) as pool:
            for name, why in zip(lessons.TASKS, pool.map(untouched, lessons.TASKS.values())):
                self.assertIsNotNone(why, name)

    def test_rescue_and_harm(self):
        ends = {"a": (False, True), "b": (True, False), "c": (True, False), "d": (True, True), "e": (True, None)}
        cost = {"usd": 1, "tokens in": 1, "tokens out": 1, "seconds": 1}
        runs = [
            {"name": name, "trial": 1, "variant": variant, **cost, **({"technical": "x"} if end is None else {"passed": end})}
            for name, both in ends.items() for variant, end in zip(lessons.VARIANTS, both)
        ]
        found = lessons.tally(runs)
        self.assertEqual((found["pairs"], found["passed"], found["rescue"], found["harm"]), (4, [3, 2], 1, 2))
        self.assertEqual(found["turned"], [("a", 1), ("b", 1), ("c", 1)])
        for numbers, allowed in ((1, 2, 1, 1), False), ((1, 1, 1, 1.1), False), ((1, 1, 1, 1.09), True), ((2, 1, 1, 1.5), True):
            self.assertEqual(lessons.verdict(*numbers).startswith("Automatic delivery may"), allowed, numbers)


if __name__ == "__main__":
    unittest.main()
