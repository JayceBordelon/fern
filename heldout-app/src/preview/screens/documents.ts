// The files that the viewer shows in the preview. All of them were made for it.
import type { ChangedFiles, Document } from "@app/bridge/data"
import font from "@fontsource-variable/geist-mono/files/geist-mono-latin-wght-normal.woff2?inline"
import sound from "./media/done.wav?inline"
import picture from "./media/latency.png?inline"
import clip from "./media/replay.webm?inline"

const claim = `// Hands out jobs to workers. Two workers never get the same one.
import type { Pool } from "pg"
import type { Job, Worker } from "./types"

/* A worker that dies keeps its job only as long as the lease lasts.
   After that, the job goes to somebody else. */
const lease = 30_000
const batch = 16

const next = \`
  UPDATE jobs SET worker = $1, leased_until = now() + $2 * interval '1 ms'
  WHERE id IN (
    SELECT id FROM jobs
    WHERE run_at <= now() AND (leased_until IS NULL OR leased_until < now())
    ORDER BY priority DESC, run_at
    FOR UPDATE SKIP LOCKED
    LIMIT $3
  )
  RETURNING id, kind, payload, attempt\`

export class ClaimLoop {
  private stopped = false

  constructor(private readonly pool: Pool, private readonly worker: Worker) {}

  async run(handle: (job: Job) => Promise<void>) {
    while (!this.stopped) {
      const { rows } = await this.pool.query<Job>(next, [this.worker.id, lease, batch])
      if (!rows.length) {
        await this.worker.idle() // until somebody adds a job, or for 30 seconds at most, because a notification can get lost while the connection is down
        continue
      }
      await Promise.all(rows.map((job) => this.settle(job, handle)))
    }
  }

  private async settle(job: Job, handle: (job: Job) => Promise<void>) {
    try {
      await handle(job)
      await this.pool.query("DELETE FROM jobs WHERE id = $1 AND worker = $2", [job.id, this.worker.id])
    } catch (error) {
      await this.worker.retry(job, error instanceof Error ? error.message : "unknown")
    }
  }

  stop() {
    this.stopped = true
  }
}
`

const long = ["// Written by scripts/events.mjs. Do not edit.", ...Array.from({ length: 4000 }, (_, i) =>
  `export const event${i + 1} = { id: ${i + 1}, name: "job.${["added", "claimed", "finished", "failed"][i % 4]}", at: ${1767000000 + i * 37} }${i % 9 ? "" : " // the first of its batch"}`)].join("\n")

const guide = `# The job queue

Jobs live in Postgres. A worker claims up to **16 jobs at once** and has 30 seconds for them.

## Switch over

1. Run \`pnpm migrate\` to add the table \`jobs\`.
2. Set \`QUEUE=postgres\`. Workers follow within 5 seconds.
3. Watch the [dashboard](https://example.com/queue) for ten minutes.

To go back, set \`QUEUE=redis\`. Both queues get every new job, so nothing is missing there.

## What a worker does

| File | Lines | Owner | What it does |
|---|---|---|---|
| [src/queue/claim.ts](../src/queue/claim.ts:22) | 1,108 | Claim loop | Takes up to 16 jobs that are due and holds them for 30 seconds. **Limit:** 64 workers at once. |
| [src/queue/retry.ts](../src/queue/retry.ts) | 506 | Retries | Tries a job five times and waits longer after each failure, from 10 seconds to an hour. |
| [src/queue/dead.ts](../src/queue/dead.ts) | 210 | Retries | Keeps a job that failed five times for 30 days in \`dead_jobs\`, with its last error. |

> A job that fails five times moves to \`dead_jobs\` with its last error.

\`\`\`sql
-- The oldest job that is due
SELECT id, kind FROM jobs WHERE run_at <= now() ORDER BY run_at LIMIT 1;
\`\`\`

- [x] Migration
- [ ] Remove Redis after two weeks
`

const page = `<!doctype html><title>Coverage</title>
<style>body{font:14px/1.5 system-ui;margin:24px;color:#1a1a1a}table{border-collapse:collapse}td,th{padding:4px 24px 4px 0;border-bottom:1px solid #ddd;text-align:left}</style>
<h1>Coverage</h1><p>258 tests, 21 files. Scripts of this page do not run here.</p>
<table><tr><th>File<th>Lines<th>Branches<tr><td>claim.ts<td>100%<td>96%<tr><td>retry.ts<td>98%<td>91%<tr><td>dead.ts<td>100%<td>100%</table>
<script>document.body.textContent = "A script ran"</script>`

const drawing = `<svg xmlns="http://www.w3.org/2000/svg" width="640" height="200" viewBox="0 0 640 200" font-family="monospace" font-size="16">
<g fill="none" stroke="#555555"><rect x="20" y="70" width="140" height="60"/><rect x="250" y="70" width="140" height="60"/><rect x="480" y="20" width="140" height="60"/><rect x="480" y="120" width="140" height="60"/><path d="M160 100H250M390 100H435V50H480M435 100V150H480"/></g>
<g fill="#1f4e96" text-anchor="middle"><text x="90" y="105">add</text><text x="320" y="105">jobs</text><text x="550" y="55">worker 1</text><text x="550" y="155">worker 2</text></g></svg>`

// The numbers of its table of contents are its own byte positions.
const pdf = () => {
  const text = "BT /F1 24 Tf 56 760 Td (Switch over to Postgres) Tj /F1 12 Tf 0 -36 Td (1. Run the migration.) Tj 0 -20 Td (2. Set QUEUE=postgres.) Tj 0 -20 Td (3. Watch the dashboard for ten minutes.) Tj ET"
  const objects = ["<< /Type /Catalog /Pages 2 0 R >>", "<< /Type /Pages /Kids [3 0 R] /Count 1 >>", "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>",
    `<< /Length ${text.length} >>\nstream\n${text}\nendstream`, "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>"]
  let file = "%PDF-1.4\n"
  const places = objects.map((object, i) => {
    const at = file.length
    file += `${i + 1} 0 obj\n${object}\nendobj\n`
    return String(at).padStart(10, "0") + " 00000 n \n"
  })
  const table = file.length
  return "data:application/pdf;base64," + btoa(`${file}xref\n0 6\n0000000000 65535 f \n${places.join("")}trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n${table}\n%%EOF\n`)
}

const notebook = JSON.stringify({
  metadata: { kernelspec: { language: "python" } },
  cells: [
    { cell_type: "markdown", source: "## How long a claim takes\nMeasured with 64 workers on the staging database." },
    { cell_type: "code", execution_count: 1, source: "import pandas as pd\n\nclaims = pd.read_csv(\"claims.csv\")\nclaims.groupby(\"workers\").ms.median()", outputs: [{ output_type: "execute_result", data: { "text/plain": "workers\n8      1.2\n64     2.6\n256    7.9\nName: ms, dtype: float64" } }] },
    { cell_type: "code", execution_count: 2, source: "claims.plot.bar()", outputs: [{ output_type: "display_data", data: { "image/png": picture.slice(picture.indexOf(",") + 1) } }] },
    { cell_type: "code", execution_count: 3, source: "claims.explore()", outputs: [{ output_type: "display_data", data: { "text/html": "<script>alert(1)</script>" } }] },
    { cell_type: "code", execution_count: 4, source: "claims[\"seconds\"]", outputs: [{ output_type: "error", ename: "KeyError", evalue: "'seconds'", traceback: ["KeyError                    Traceback (most recent call last)", "KeyError: 'seconds'"] }] },
  ],
})

const table = ["workers,claims,p50 ms,p95 ms,errors,note", ...[8, 16, 32, 64, 128, 256, 512].map((workers, i) =>
  [workers, 1200 * (i + 1), (1.2 + i * 0.7).toFixed(1), (2.1 + i * 1.1).toFixed(1), i > 5 ? 3 : 0, i > 5 ? '"The pool was full, so three claims timed out"' : ""].join(","))].join("\n")

const project = `{
  "name": "payments-api",
  "private": true,
  "type": "module",
  "scripts": {
    "migrate": "node scripts/migrate.mjs",
    "test": "vitest run"
  },
  "dependencies": { "pg": "8.16.3" }
}
`

const hunk = (header: string, lines: string) => header + "\n" + lines
const patches: Record<string, string> = {
  "src/queue/claim.ts": [
    hunk("@@ -1,9 +1,12 @@", ` // Hands out jobs to workers. Two workers never get the same one.
-import { createClient } from "redis"
+import type { Pool } from "pg"
 import type { Job, Worker } from "./types"
 
-const lease = 10_000
+/* A worker that dies keeps its job only as long as the lease lasts.
+   After that, the job goes to somebody else. */
+const lease = 30_000
+const batch = 16
 
 const next = \`
   UPDATE jobs SET worker = $1, leased_until = now() + $2 * interval '1 ms'
   WHERE id IN (`),
    hunk("@@ -24,10 +27,14 @@ export class ClaimLoop {", `   constructor(private readonly pool: Pool, private readonly worker: Worker) {}
 
   async run(handle: (job: Job) => Promise<void>) {
     while (!this.stopped) {
-      const job = await this.client.blPop("jobs", 5)
-      if (job) await handle(JSON.parse(job.element))
+      const { rows } = await this.pool.query<Job>(next, [this.worker.id, lease, batch])
+      if (!rows.length) {
+        await this.worker.idle()
+        continue
+      }
+      await Promise.all(rows.map((job) => this.settle(job, handle)))
     }
   }
 `),
  ].join("\n"),
  "migrations/0042_jobs.sql": hunk("@@ -0,0 +1,10 @@", `+CREATE TABLE jobs (
+  id bigserial PRIMARY KEY,
+  kind text NOT NULL,
+  payload jsonb NOT NULL,
+  priority int NOT NULL DEFAULT 0,
+  attempt int NOT NULL DEFAULT 1,
+  run_at timestamptz NOT NULL DEFAULT now(),
+  worker text,
+  leased_until timestamptz
+);`),
  "src/queue/redis.ts": hunk("@@ -1,5 +0,0 @@", `-import { createClient } from "redis"
-
-export const client = createClient({ url: process.env.REDIS_URL })
-
-await client.connect()`),
  "README.md": hunk("@@ -1,5 +1,5 @@", ` # API
 
 ## Start
 
-Start Redis, then run \`pnpm dev\`.
+Run \`pnpm migrate\`, then \`pnpm dev\`.`),
  "src/panels/Queue.tsx": hunk("@@ -3,3 +3,3 @@ export function Queue() {", `   const jobs = useJobs()
-  return <Panel title="Redis" rows={jobs} />
+  return <Panel title="Queue" rows={jobs} />
 }`),
  "src/queue/retry.ts": hunk("@@ -8,7 +8,7 @@ export async function retry(job: Job, error: string) {", `   if (job.attempt >= limit) return bury(job, error)
   const wait = 2 ** job.attempt * 1000
   await pool.query(
-    "UPDATE jobs SET attempt = attempt + 1 WHERE id = $1", [job.id],
+    "UPDATE jobs SET attempt = attempt + 1, error = $2, run_at = now() + $3 * interval '1 ms' WHERE id = $1", [job.id, error, wait],
   )
   await notify(job)
 }`),
}

export const changes: ChangedFiles[] = [
  { project: "payments-api", author: "w1", files: { "migrations/0042_jobs.sql": "A" } },
  { project: "payments-api", author: "w2", files: { "src/queue/claim.ts": "M", "src/queue/redis.ts": "D" } },
  { project: "payments-api", author: "w3", files: { "src/queue/retry.ts": "M" } },
]
// Two folders are called the same, one author has nothing that can be read, and one name is longer than its line.
export const projects: ChangedFiles[] = [
  { project: "shop/api", author: "lead", files: { "README.md": "M" } },
  { project: "shop/api", author: "w1", files: { "migrations/0042_jobs.sql": "A" } },
  { project: "shop/api", author: "w2", files: { "src/queue/claim.ts": "M", "src/queue/redis.ts": "D" } },
  { project: "billing/api", author: "w3", files: { "src/queue/retry.ts": "M" } },
  { project: "billing/api", author: "w4", files: {}, notice: "Worktree and branch removed." },
  { project: "dashboards-for-the-operations-team-with-every-queue-and-every-worker-of-the-last-two-years", author: "w5", files: { "src/panels/Queue.tsx": "M" } },
]

const text = (value: string, kind = "text"): Document => ({ kind, text: value, size: value.length, reveal: true })
const media = (kind: string, data: string): Document => ({ kind, data, size: Math.round((data.length - data.indexOf(",")) * 0.75), reveal: true })
const svg = "data:image/svg+xml;base64," + btoa(drawing)

const rendered: Record<string, () => Document> = {
  "docs/queue.md": () => text(guide, "markdown"),
  "coverage/index.html": () => ({ ...text(page, "html"), title: "Coverage" }),
  "docs/queue.svg": () => media("image", svg),
  "bench/latency.png": () => media("image", picture),
  "sounds/done.wav": () => media("audio", sound),
  "bench/replay.webm": () => media("video", clip),
  "docs/switch-over.pdf": () => media("pdf", pdf()),
  "fonts/GeistMono.woff2": () => media("font", font),
  "bench/latency.ipynb": () => text(notebook, "notebook"),
  "bench/claims.csv": () => text(table, "table"),
  "release/queue.tar.gz": () => ({ kind: "archive", reveal: true, total: 6, size: 48210, entries: [["queue/", 0], ["queue/package.json", 212], ["queue/dist/claim.js", 4120], ["queue/dist/retry.js", 2210], ["queue/dist/dead.js", 1804], ["queue/README.md", 1377]] }),
  "docs/brief.docx": () => ({ kind: "document", reveal: true, size: 18400, text: "Move the job queue\n\nThe queue moves from Redis to Postgres without losing a job. Workers must not notice.\n\nWe must be able to switch back for two weeks." }),
}
const plain: Record<string, () => Document> = {
  "src/queue/claim.ts": () => text(claim),
  "src/queue/events.ts": () => text(long),
  "docs/queue.md": () => text(guide),
  "coverage/index.html": () => text(page),
  "docs/queue.svg": () => text(drawing),
  "bench/latency.ipynb": () => text(notebook),
  "bench/claims.csv": () => text(table),
  "package.json": () => text(project, "json"),
  "dumps/redis.rdb": () => ({ kind: "notice", notice: "Too large to preview.", size: 214_000_000, reveal: true }),
  "dumps/state.bin": () => ({ kind: "binary", type: "application/octet-stream", size: 5120, reveal: true, hex: btoa("QUEUE\u0000\u0001\u0002\u0010jobs\u0000\u00ff\u00fe\u0000\u0000\u0004dead\u0000\u0000\u0011") }),
  ".env": () => ({ kind: "notice", notice: "Private file." }),
}

// `early` is what a change looked like before its last part came.
export function load({ path: asked = "", view }: { path?: string; view?: string }, early = false): Document {
  // A link can lead there through another folder, and the answer has the short path.
  const path = new URL(asked, "file:///").pathname.slice(1)
  if (view === "diff") return { kind: "diff", path, text: (patches[path] ?? "").split(early ? /\n(?=@@ )/ : "\0")[0] ?? "", reveal: true }
  const make = (view === "render" && rendered[path]) || plain[path] || rendered[path]
  return make ? { ...make(), path } : { kind: "notice", notice: "File removed or outside this project." }
}
