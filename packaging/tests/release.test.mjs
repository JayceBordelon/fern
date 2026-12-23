// Reads the workflow that publishes a release. Nothing here starts a job.
import assert from "node:assert/strict"
import {readFileSync} from "node:fs"
import {test} from "node:test"

test("a release waits for every job that ci-ok checks",() => {
  const workflow = readFileSync(new URL("../../.github/workflows/ci.yml",import.meta.url),"utf8")
  const needs = new Map(workflow.split(/^jobs:$/m)[1].split(/^ {2}(?=[\w-]+:$)/m).slice(1).map(job =>
    [job.match(/^[\w-]+/)[0],job.match(/^ {4}needs:\s*(\[[^\]]*\]|.+)/m)?.[1].match(/[\w-]+/g) || []]))
  const before = new Set()
  const walk = job => needs.get(job).forEach(name => before.has(name) || walk(name,before.add(name)))
  walk("release")
  // repository runs only in pull requests that skip the tests, which include it.
  assert.deepEqual(needs.get("ci-ok").filter(job => !before.has(job)),["repository"])
})
