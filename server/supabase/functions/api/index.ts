// Every query runs as the signed-in user under row level security.
import 'pg'
import { pipeline } from '@supabase/middleware'
import { withSupabase } from '@supabase/server'
import { withPostgresClient } from '@supabase/server/middleware/postgres'
import { HttpError, parseFailures, parsePage, parseSince, rejectParams } from './validate.ts'

const utf8 = new TextDecoder('utf-8', { fatal: true })
const MAX_BODY_BYTES = 16 * 1024
const MAX_FAILURE_BYTES = 4 * 1024 * 1024
const EXPORT_PAGE = 100
const BAD_REQUEST_CODES = new Set(['23514', '23502', '22P02', '22007', '22008', '22023', '22P05'])

type Query = <T = Record<string, unknown>>(strings: TemplateStringsArray, ...values: unknown[]) => Promise<T[]>
type Ctx = {
  postgres: { query: Query }
  userClaims: { id: string } | null
  supabaseAdmin: { auth: { admin: { deleteUser(id: string): Promise<{ error: unknown }> } } }
}

const json = (status: number, body: unknown) => Response.json(body, { status })

async function readJson(req: Request, limit = MAX_BODY_BYTES): Promise<unknown> {
  if (req.headers.get('content-type')?.split(';')[0]?.trim() !== 'application/json') throw new HttpError(415, 'json_required')
  if (req.headers.has('content-encoding')) throw new HttpError(415, 'encoding_not_accepted')
  if (req.body === null) throw new HttpError(400, 'invalid', 'empty body')
  const chunks: Uint8Array[] = []
  let size = 0
  try {
    for await (const chunk of req.body) {
      size += chunk.byteLength
      if (size > limit) throw new HttpError(413, 'too_large', `body over ${limit} bytes`)
      chunks.push(chunk)
    }
  } catch (error) {
    if (error instanceof HttpError) throw error
    throw new HttpError(400, 'invalid', 'body could not be read')
  }
  const bytes = new Uint8Array(size)
  let at = 0
  for (const chunk of chunks) {
    bytes.set(chunk, at)
    at += chunk.byteLength
  }
  try {
    return JSON.parse(utf8.decode(bytes))
  } catch {
    throw new HttpError(400, 'invalid', 'body is not valid JSON')
  }
}

async function getPreferences(url: URL, ctx: Ctx) {
  rejectParams(url.searchParams)
  const [row] = await ctx.postgres.query<{ preferences: unknown }>`
    select to_jsonb(p) - 'user_id' as preferences from fern.preferences p`
  if (row === undefined) throw new HttpError(404, 'not_found', 'no preferences stored')
  return json(200, row.preferences)
}

async function putPreferences(req: Request, url: URL, ctx: Ctx) {
  rejectParams(url.searchParams)
  const body = await readJson(req)
  const [row] = await ctx.postgres.query<{ preferences: unknown }>`
    insert into fern.preferences as p (document) values (${JSON.stringify(body)}::jsonb)
    on conflict (user_id) do update set document = excluded.document
    returning to_jsonb(p) - 'user_id' as preferences`
  return json(200, row?.preferences)
}

async function postFailures(req: Request, url: URL, ctx: Ctx) {
  rejectParams(url.searchParams)
  const rows = parseFailures(await readJson(req, MAX_FAILURE_BYTES))
  const [row] = await ctx.postgres.query<{ accepted: number }>`
    with inserted as (
      insert into fern.failures (
        id, occurred_at, harness, harness_version, model, effort, role, size, task, task_type,
        prompt, doing, blame, detected_by, kind, explanation, quota_reset_at, repo, base_sha, head_sha, output
      )
      select
        coalesce(r.id, gen_random_uuid()),
        r.occurred_at, r.harness, r.harness_version, r.model, r.effort, r.role, r.size, r.task, r.task_type,
        decode(r.prompt, 'base64'),
        r.doing, r.blame, r.detected_by, r.kind, r.explanation, r.quota_reset_at, r.repo, r.base_sha, r.head_sha,
        decode(r.output, 'base64')
      from jsonb_to_recordset(${JSON.stringify(rows)}::jsonb) as r (
        id uuid, occurred_at timestamptz, harness text, harness_version text, model text,
        effort text, role text, size text, task text, task_type text, prompt text, doing jsonb,
        blame text, detected_by text, kind text, explanation text, quota_reset_at timestamptz,
        repo text, base_sha text, head_sha text, output text
      )
      on conflict (id) do nothing
      returning 1
    )
    select count(*)::int as accepted from inserted`
  await ctx.postgres.query`select fern.purge_old_failures()`
  return json(202, { accepted: row?.accepted ?? 0 })
}

async function getFailures(url: URL, ctx: Ctx) {
  const since = parseSince(url.searchParams)
  const [row] = since === null
    ? await ctx.postgres.query<{ failures: unknown }>`
      select coalesce(
        jsonb_agg(to_jsonb(f) - array['user_id', 'prompt', 'output'] order by f.occurred_at desc, f.id desc),
        '[]'::jsonb
      ) as failures
      from fern.failures f`
    : await ctx.postgres.query<{ failures: unknown }>`
      select coalesce(
        jsonb_agg(to_jsonb(f) - array['user_id', 'prompt', 'output'] order by f.occurred_at desc, f.id desc),
        '[]'::jsonb
      ) as failures
      from fern.failures f
      where f.occurred_at >= ${since}::timestamptz`
  return json(200, { failures: row?.failures })
}

async function exportAll(url: URL, ctx: Ctx) {
  const page = parsePage(url.searchParams)
  const [row] = page === null
    ? await ctx.postgres.query<{ export: unknown }>`
      select jsonb_build_object(
        'preferences', (select to_jsonb(p) - 'user_id' from fern.preferences p),
        'failures', (
          select coalesce(jsonb_agg(
            (to_jsonb(f) - 'user_id') || jsonb_build_object(
              'prompt', replace(encode(f.prompt, 'base64'), chr(10), ''),
              'output', replace(encode(f.output, 'base64'), chr(10), '')
            )
            order by f.occurred_at desc, f.id desc
          ), '[]'::jsonb)
          from fern.failures f
        )
      ) as export`
    : await ctx.postgres.query<{ export: unknown }>`
      select jsonb_build_object(
        'preferences', case when ${page} = 1 then (select to_jsonb(p) - 'user_id' from fern.preferences p) end,
        'failures', (
          select coalesce(jsonb_agg(
            (to_jsonb(f) - 'user_id') || jsonb_build_object(
              'prompt', replace(encode(f.prompt, 'base64'), chr(10), ''),
              'output', replace(encode(f.output, 'base64'), chr(10), '')
            )
            order by f.occurred_at desc, f.id desc
          ), '[]'::jsonb)
          from (
            select * from fern.failures
            order by occurred_at desc, id desc
            limit ${EXPORT_PAGE} offset (${page}::bigint - 1) * ${EXPORT_PAGE}
          ) f
        )
      ) as export`
  return json(200, row?.export)
}

async function deleteAccount(ctx: Ctx, user: string) {
  const { error } = await ctx.supabaseAdmin.auth.admin.deleteUser(user)
  if (error) throw error
  return new Response(null, { status: 204 })
}

function route(req: Request, ctx: Ctx): Promise<Response> {
  const user = ctx.userClaims?.id
  if (user === undefined) throw new HttpError(401, 'unauthorized')
  const url = new URL(req.url)
  const path = url.pathname.replace(/^\/api(?=\/)/, '')
  const at = `${req.method} ${path}`
  if (at === 'GET /v1/preferences') return getPreferences(url, ctx)
  if (at === 'PUT /v1/preferences') return putPreferences(req, url, ctx)
  if (at === 'POST /v1/failures') return postFailures(req, url, ctx)
  if (at === 'GET /v1/failures') return getFailures(url, ctx)
  if (at === 'GET /v1/export') return exportAll(url, ctx)
  if (at === 'DELETE /v1/account') {
    rejectParams(url.searchParams)
    return deleteAccount(ctx, user)
  }
  throw new HttpError(404, 'not_found', `no route for ${at}`)
}

async function handle(req: Request, ctx: Ctx): Promise<Response> {
  try {
    return await route(req, ctx)
  } catch (error) {
    if (error instanceof HttpError) return json(error.status, { error: error.error, detail: error.message })
    const pg = error as { code?: string; constraint?: string; column?: string }
    if (pg.code === '42501') return json(403, { error: 'sharing_disabled', detail: 'share_failures is not enabled' })
    if (pg.code !== undefined && BAD_REQUEST_CODES.has(pg.code)) {
      return json(400, { error: 'invalid', detail: pg.constraint ?? pg.column ?? 'invalid input' })
    }
    throw error
  }
}

export default {
  fetch: pipeline([withSupabase({ auth: 'user', cors: 'disabled' }), withPostgresClient()], (req, ctx) => handle(req, ctx)),
}
