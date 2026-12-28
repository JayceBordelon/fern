// A chat with twelve agents. Ten of them do the same work for one service each, and two were started by others.
import { change } from "../change"
import { Job, type Check, type Work } from "../job"
import type { Playback } from "../playback"
import { practice, project, suite, words } from "./basis"
import { Crew, type Task } from "./crew"

const request = "Move all our services from Node 20 to Node 24. None of them may go down for it."

const split = `We have ten services, and they share no code that depends on the version. So each gets an agent of its own, and they can all work at the same time. A service only goes live once its checks pass.`

interface Service {
  key: string
  title: string
  model: string
  tests: number
  // Milliseconds until it listens, on Node 24.
  start: number
  delay?: number
  // How much longer than usual its steps take.
  slow?: number
  more?: Partial<Task>
}

const packageJson = (key: string) => change("M", `services/${key}/package.json`, `
@@ 3
   "private": true,
   "type": "module",
   "engines": {
-    "node": "20.x"
+    "node": "24.x"
   },
`)

const dockerfile = (key: string) => change("M", `services/${key}/Dockerfile`, `
@@ 1
-FROM node:20-slim AS build
+FROM node:24-slim AS build
 WORKDIR /app
 COPY package.json pnpm-lock.yaml ./
@@ 11
-FROM node:20-slim
+FROM node:24-slim
 COPY --from=build /app /app
 CMD ["node", "src/server.js"]
`)

const seconds = (ms: number) => (ms / 1000).toFixed(1) + " s"

function task({ key, title, model, tests, start, delay = 0.2, slow = 1, more }: Service): Task {
  const time = seconds(tests * 34), steps: Work[] = [
    { says: "Reading package", kind: "read", on: `services/${key}/package.json`, takes: 0.8 * slow, output: "Node 20 in package.json and in the Dockerfile." },
    { says: "Editing package", kind: "edit", on: `services/${key}/package.json`, takes: 0.9 * slow, change: packageJson(key) },
    { says: "Editing Dockerfile", kind: "edit", on: `services/${key}/Dockerfile`, takes: 1.1 * slow, change: dockerfile(key) },
    { says: `Running ${tests} tests`, kind: "commandExecution", on: `pnpm --filter ${key} test`, takes: 2.2 * slow, output: suite(`services/${key}`, tests, time) },
    { says: "Starting on Node 24", kind: "commandExecution", on: `docker run ${key}:node24`, takes: 1.4 * slow, output: `Node v24.4.1\nListening on 8080 after ${seconds(start)}` },
  ]
  const checks: Check[] = [
    { id: "tests", pass: "All tests pass on Node 24.", basis: project(`services/${key}/test`), check: "Run them in the new image.", run: `node checks/tests.mjs ${key}`, evidence: `${tests} of ${tests} pass, none was changed.` },
    { id: "start", pass: "It answers within 5 seconds after its start.", basis: practice, check: "Start it ten times.", run: `node checks/start.mjs ${key}`, evidence: `${seconds(start)} on average.` },
    { id: "down", pass: "No request fails while it is replaced.", basis: words("None of them may go down"), check: "Replace it under load.", run: `node checks/replace.mjs ${key}`, evidence: `${(tests * 120).toLocaleString("en-US")} requests, 0 failed.` },
  ]
  return {
    key, title, model, delay, steps, checks, brief: `Move ${title} to Node 24. Its tests stay as they are.`,
    result: `${title} runs on Node 24.`, accepted: `**${title}** is accepted, all 3 checks pass.`, ...more,
  }
}

const closeEarly = change("M", "services/exports/src/zip.js", `
@@ 21
 export async function zip(files, target) {
   const archive = createArchive()
-  archive.pipe(target)
+  const written = pipeline(archive, target)
   for (const file of files) archive.append(file.stream, { name: file.name })
-  archive.finalize()
+  await archive.finalize()
+  await written
 }
`)

const nativeBuild = change("M", "services/images/package.json", `
@@ 3
   "private": true,
   "type": "module",
   "engines": {
-    "node": "20.x"
+    "node": "24.x"
   },
@@ 14
   "dependencies": {
-    "sharp": "0.32.6"
+    "sharp": "0.34.2"
   }
`)

const tokenTest = change("A", "services/gateway/test/old-tokens.test.js", `
+import { readFile } from "node:fs/promises"
+import { verify } from "../src/tokens.js"
+
+test("accepts a token that Node 20 has signed", async () => {
+  const token = await readFile("test/files/token-node20.txt", "utf8")
+  expect(await verify(token.trim())).toMatchObject({ user: "u_381" })
+})
`)

const bank = "The worker signs payment files with OpenSSL 1.1, and Node 24 only comes with OpenSSL 3. All five banks announced in October that they accept both. Two of them have not confirmed our test files yet, so a transfer to them could be refused."

const now = "Move it now", later = "Keep it on Node 20 until both banks confirm"
const bankCheck = (text: string) =>
  text === now ? { pass: "Every bank accepts the new signature.", evidence: "5 of 5 test servers accept it." }
  : text === later ? { pass: "The worker still signs as before.", evidence: "Signed with OpenSSL 1.1, and 5 of 5 test servers accept it." }
  : { pass: "The signature follows your answer.", evidence: "5 of 5 test servers accept it." }

const list: Service[] = [
  { key: "accounts", title: "Accounts", model: "Sonnet 5.6", tests: 214, start: 1400, slow: 0.6 },
  { key: "billing", title: "Billing", model: "Opus 5.6", tests: 388, start: 2100, slow: 0.7 },
  { key: "catalog", title: "Catalog", model: "Haiku 5.5", tests: 96, start: 900, slow: 0.8 },
  { key: "delivery", title: "Delivery", model: "Sonnet 5.6", tests: 152, start: 1600, slow: 2.2 },
  {
    key: "exports", title: "Exports", model: "Sol 6.2", tests: 74, start: 1100, slow: 0.9, more: {
      returned: {
        result: "Exports runs on Node 24.", reason: "Cuts off large files", pause: 4,
        says: "**Exports** goes back, 2 of 3 checks pass. On Node 24, the download of a large file ends too early.",
        followUp: "A download of more than 64 MB is cut off on Node 24. The response ends before the archive is written. See zip() in services/exports/src/zip.js.",
        steps: [
          { says: "Reading zip.js", kind: "read", on: "services/exports/src/zip.js", takes: 2, output: "finalize() is not awaited." },
          { says: "Editing zip.js", kind: "edit", on: "services/exports/src/zip.js", takes: 3, change: closeEarly },
          { says: "Running 74 tests", kind: "commandExecution", on: "pnpm --filter exports test", takes: 3, output: suite("services/exports", 74, "2.6 s") },
        ],
      },
    },
  },
  { key: "fraud", title: "Fraud checks", model: "Opus 5.6", tests: 301, start: 2400, slow: 3.4 },
  {
    key: "gateway", title: "Gateway", model: "Astra 6.3", tests: 187, start: 800, slow: 1.5, more: {
      starts: { key: "tokens", steps: [{ says: "Running 188 tests", kind: "commandExecution", on: "pnpm --filter gateway test", takes: 3, output: suite("services/gateway", 188, "6.4 s") }] },
    },
  },
  { key: "health", title: "Health", model: "Haiku 5.5", tests: 41, start: 400, more: { after: ["gateway"] } },
  {
    key: "images", title: "Image resizer", model: "Sol 6.2", tests: 63, start: 1900, slow: 1.3, more: {
      starts: { key: "native", steps: [{ says: "Running 63 tests", kind: "commandExecution", on: "pnpm --filter images test", takes: 3, output: suite("services/images", 63, "3.1 s") }] },
    },
  },
  {
    key: "ledger", title: "Ledger reconciliation worker", model: "Opus 5.6", tests: 129, start: 2800, slow: 1.1, more: {
      question: {
        text: "Two of our five banks have not confirmed the new signature. Move the worker to Node 24 now, or wait for them?", short: "Move or wait?", why: bank,
        options: [now, later],
        answered: (text) => ({
          says: "I passed your answer to **Ledger reconciliation worker** and added it to its checks.",
          steps: [{ says: "Applying answer", kind: "commandExecution", on: "pnpm --filter ledger test", takes: 3, output: suite("services/ledger", 129, "5.2 s") }],
          check: { id: "bank", basis: { kind: "answer", text }, check: "Sign a file and send it to the test server of each bank.", run: "node checks/signature.mjs", ...bankCheck(text) },
        }),
      },
    },
  },
]

const helpers: Task[] = [
  {
    key: "native", title: "Native build", model: "Haiku 5.5", parent: "images", delay: 0.2,
    brief: "sharp 0.32 has no build for Node 24. Find the first version that has one and gives the same pictures.",
    steps: [
      { says: "Trying sharp 0.33", kind: "commandExecution", on: "pnpm add sharp@0.33.0", takes: 4, fails: true, output: "No build for node-v137-linux-x64" },
      { says: "Editing package", kind: "edit", on: "services/images/package.json", takes: 3, change: nativeBuild },
      { says: "Comparing pictures", kind: "commandExecution", on: "node bench/pictures.mjs --count 200", takes: 5, output: "200 of 200 pictures are equal" },
    ],
    result: "sharp 0.34.2 works, and 200 of 200 pictures are equal.", checks: [], accepted: "",
  },
  {
    key: "tokens", title: "Token test", model: "Haiku 5.5", parent: "gateway", delay: 0.2,
    brief: "Check that Node 24 accepts tokens that Node 20 has signed. Write a test for it.",
    steps: [
      { says: "Writing the test", kind: "edit", on: "services/gateway/test/old-tokens.test.js", takes: 5, change: tokenTest },
      { says: "Running the test", kind: "commandExecution", on: "pnpm --filter gateway test old-tokens", takes: 5, output: " ✓ accepts a token that Node 20 has signed\n\n Tests  1 passed (1)\n Time   212 ms" },
    ],
    result: "Node 24 accepts old tokens. The test for it is in place.", checks: [], accepted: "",
  },
]

export function services(playback: Playback) {
  const job = new Job("many", { title: "Move every service to Node 24", project: "platform" }, playback, 30)
  const tasks = list.map(task)
  // The one that comes back fails the check that replaces it under load.
  const cut = tasks.find(({ key }) => key === "exports")!.checks.find(({ id }) => id === "down")!
  Object.assign(cut, { failed: "8,880 requests, 312 failed. Downloads of more than 64 MB are cut off." })
  const crew = new Crew(job, [...tasks, ...helpers], () => {
    const { text } = crew.agents.get("ledger")!.checks.get().find(({ id }) => id === "bank")!.basis!, stays = text === later
    return `${stays ? "Nine of ten" : "All ten"} services run on Node 24, and none of them went down.

- **Exports:** large downloads were cut off on Node 24. That is fixed.
- **Image resizer:** needs sharp 0.34.2. All pictures are the same as before.
- **Ledger reconciliation worker:** ${stays ? "stays on Node 20 until both banks confirm. Its change is ready." : text === now ? "signs with OpenSSL 3, and all five banks accept it." : "follows your answer."}

All 31 checks and all 1,646 tests pass.`
  }, 0.05)
  job.hear(request, function* () {
    yield 300
    yield* job.call({ kind: "grep", target: "\"node\": \"20" }, 0.4, "10 services use Node 20.")
    yield* job.say(split)
    crew.start()
  })
  playback.jump(25_000)
  return job.chat
}
