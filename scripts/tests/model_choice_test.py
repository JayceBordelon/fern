"""Run with python3 scripts/tests/model_choice_test.py after building the debug CLI."""
import json
import subprocess
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "trials"))
import model_choice  # noqa: E402


class ModelChoice(unittest.TestCase):
    def test_the_played_lead_records_calls_and_refreshes_quota(self):
        trial = model_choice.Trial("claude", "quota")
        with trial.heldout():
            calls = [["routing_guide", {}], ["task_list", {}]]
            (trial.home / "lead").write_text(json.dumps([calls]))
            subprocess.run([trial.home / "bin/claude", "--mcp-config"], cwd=trial.project,
                           env={**trial.env, "HELDOUT_RUN": "trial"}, input='{"type":"user"}\n',
                           text=True, stdout=subprocess.DEVNULL, check=True, timeout=10)
            self.assertEqual([(c["name"], c["error"]) for c in trial.proxy.calls],
                             [(name, False) for name, _ in calls])
            self.assertEqual(json.loads((trial.home / "codex-quota").read_text())["usedPercent"], 100)


if __name__ == "__main__":
    unittest.main()
