---
title: Learning from checked work
description: Checked worker verdicts, scoped review reminders, measurements and design tradeoffs.
---

# Learning from checked work

When a worker finishes, the driver can check its result against a test, a review or explicit user feedback. An idle worker has finished a turn. That says nothing about whether its answer is correct.

With routing optimization on, the driver sees a reminder in the completed worker's status. Leave inconclusive work ungraded. A checked verdict can include `checked_by` set to `test`, `review` or `user`. This label records what the driver says it checked. Fern cannot authenticate the evidence. The regular verdict syncs as before. The label stays local.

## When a check appears

Suppose two different runs found incomplete work on comparable tasks. The next `worker_start` can suggest that the driver compare each requested deliverable with the result. The worker receives no extra prompt. The route, permissions and task are unchanged.

Both consent switches must be on. Fern compares only work with an explicit absolute working directory and the same account, directory, task, size, role, harness, model, effort and access level. A current run cannot reinforce itself. The last two distinct prior runs must agree on the same specific failure. A newer checked success, a mixed result or an unknown failure suppresses the suggestion. The number two is a conservative starting rule. It has no statistical confidence guarantee.

The daemon keeps at most 256 observations in memory. Only the past 24 hours count. Correcting a grade replaces its observation. Account changes, consent withdrawal and daemon restarts clear this history. Suggestions come from a fixed list. No prompts, replies, paths, tool arguments or raw errors enter the suggestion or leave the machine through this feature. Existing cloud memories remain account-wide.

## What we measured

Run `./scripts/check` after setup. The memory tests use a local stub and temporary files. Two new tests failed against 1.5.1 and passed after the fixes.

- Rename a file while its first upload is being saved. The new name reaches the server before the periodic scan and keeps the same ID.
- Delete a memory remotely. An unchanged local copy stays on disk without bringing the remote memory back. A subsequent edit can publish it again.

Run `.tools/bun/bin/bun scripts/check-feedback.ts` to compare policies on 12 synthetic cases. Three cases call for a specific suggestion and nine call for silence. A wrong suggestion counts as both unwanted and missed if a different suggestion was expected.

| Policy | Wanted checks shown | Unwanted checks | Wanted checks missed |
| --- | ---: | ---: | ---: |
| Always silent | 0 | 0 | 3 |
| Reuse the latest failure | 2 | 9 | 1 |
| Scoped checks | 3 | 0 | 0 |

These fixtures test policy behavior. They were written with the policy and cannot establish a gain in coding accuracy. Before enabling automatic routing changes, freeze a separate task set across repositories and time. Run paired trials with the same model, effort, tools and budget. Keep scoring tests outside the worker's workspace. Measure resolved tasks, regressions, time, cost and unnecessary suggestions. Report paired differences with uncertainty. Keep the existing route when the evidence is inconclusive.

## Why this tradeoff

[LongMemEval](https://arxiv.org/pdf/2410.10813) evaluates temporal reasoning, updates and abstention. Fern tests changes to remembered information and cases where it should say nothing.

[How Memory Management Impacts LLM Agents](https://arxiv.org/pdf/2505.16067) describes errors from following irrelevant or outdated experience. Fern filters observations by context, lets corrections replace old evidence and expires observations.

[Evaluating AGENTS.md](https://arxiv.org/pdf/2602.11988) found that extra repository instructions can increase cost and reduce task success. Fern gives the driver one check only when the evidence matches.

[VERSE](https://arxiv.org/pdf/2610.02616) found that verification mattered for harness optimization. Fern separates completion from grading and tests changes against executable counterexamples.

[Darwin Gödel Machine](https://arxiv.org/pdf/2505.22954) evaluates candidate changes on coding tasks and documents objective hacking. A self-reported grade alone is too weak to promote a new route or rewrite a prompt.
