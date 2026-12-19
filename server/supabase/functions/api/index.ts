// Every query runs as the signed-in user under row level security.
import 'pg'
import { pipeline } from '@supabase/middleware'
import { withSupabase } from '@supabase/server'
import { withPostgresClient } from '@supabase/server/middleware/postgres'
import { HttpError, isUuid, parseAfter, parseConsent, parseDays, parseEvaluations, parseMemory } from './validate.ts'

const MAX_EVALUATION_BYTES = 512 * 1024
const MAX_BODY_BYTES = 16 * 1024
const MEMORY_PAGE = 500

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
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes))
  } catch {
    throw new HttpError(400, 'invalid', 'body is not valid JSON')
  }
}

async function consented(ctx: Ctx, purpose: 'memory' | 'traces') {
  const [row] = await ctx.postgres.query<{ ok: boolean }>`select fern.consented(${purpose}) as ok`
  if (row?.ok !== true) throw new HttpError(403, 'consent_required', `${purpose} consent is not active`)
}

async function postEvaluations(req: Request, ctx: Ctx) {
  const rows = parseEvaluations(await readJson(req, MAX_EVALUATION_BYTES))
  const [row] = await ctx.postgres.query<{ upserted: number }>`select fern.upsert_evaluations(${JSON.stringify(rows)}::jsonb) as upserted`
  return json(200, { upserted: row?.upserted })
}

async function getRoutingProfile(url: URL, ctx: Ctx) {
  const days = parseDays(url.searchParams)
  const [row] = await ctx.postgres.query<{ profile: unknown }>`
    select coalesce(jsonb_agg(p), '[]'::jsonb) as profile from fern.routing_profile(${days}) p`
  return json(200, { profile: row?.profile })
}

async function getMemories(url: URL, ctx: Ctx) {
  const after = parseAfter(url.searchParams)
  await consented(ctx, 'memory')
  const [row] = await ctx.postgres.query<{ memories: unknown }>`
    select coalesce(jsonb_agg(to_jsonb(m) - 'user_id' order by m.revision), '[]'::jsonb) as memories
    from (select * from fern.memories where revision > ${after} order by revision limit ${MEMORY_PAGE}) m`
  return json(200, { memories: row?.memories })
}

async function putMemory(req: Request, id: string, ctx: Ctx) {
  const m = parseMemory(await readJson(req))
  await consented(ctx, 'memory')
  const written = m.base_revision === null
    ? await ctx.postgres.query<{ memory: unknown }>`
        insert into fern.memories as m (id, name, kind, instruction)
        values (${id}, ${m.name}, ${m.kind}, ${m.instruction})
        on conflict (user_id, id) do nothing returning to_jsonb(m) - 'user_id' as memory`
    : await ctx.postgres.query<{ memory: unknown }>`
        update fern.memories as m set name = ${m.name}, kind = ${m.kind}, instruction = ${m.instruction},
          deleted_at = case when ${m.deleted}::boolean then coalesce(m.deleted_at, now()) end
        where m.id = ${id} and m.revision = ${m.base_revision}
        returning to_jsonb(m) - 'user_id' as memory`
  if (written[0] !== undefined) return json(200, { memory: written[0].memory })
  const [current] = await ctx.postgres.query<{ memory: unknown }>`select to_jsonb(m) - 'user_id' as memory from fern.memories m where m.id = ${id}`
  if (current === undefined) throw new HttpError(404, 'not_found', 'no memory with that id')
  return json(409, { error: 'conflict', memory: current.memory })
}

async function putConsent(req: Request, purpose: string, ctx: Ctx) {
  const { notice_version } = parseConsent(await readJson(req))
  const [row] = await ctx.postgres.query<{ consent: unknown }>`select fern.grant_consent(${purpose}, ${notice_version}) as consent`
  return json(200, { consent: row?.consent })
}

async function deleteConsent(purpose: string, ctx: Ctx) {
  const [row] = await ctx.postgres.query<{ consent: unknown }>`
    update fern.consents c set revoked_at = now() where c.purpose = ${purpose} and c.revoked_at is null
    returning to_jsonb(c) - 'user_id' as consent`
  if (row === undefined) throw new HttpError(404, 'not_found', `no active ${purpose} consent`)
  return json(200, { consent: row.consent })
}

async function exportAll(ctx: Ctx) {
  const [row] = await ctx.postgres.query<{ export: unknown }>`
    select jsonb_build_object(
      'consents', (select coalesce(jsonb_agg(to_jsonb(c) - 'user_id' order by c.granted_at), '[]'::jsonb) from fern.consents c),
      'evaluations', fern.export_evaluations(),
      'memories', (select coalesce(jsonb_agg(to_jsonb(m) - 'user_id' order by m.revision), '[]'::jsonb) from fern.memories m)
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
  if (at === 'POST /v1/evaluations') return postEvaluations(req, ctx)
  if (at === 'GET /v1/routing-profile') return getRoutingProfile(url, ctx)
  if (at === 'GET /v1/memories') return getMemories(url, ctx)
  if (at === 'GET /v1/export') return exportAll(ctx)
  if (at === 'DELETE /v1/account') return deleteAccount(ctx, user)
  const memory = path.match(/^\/v1\/memories\/([^/]+)$/)
  if (memory !== null && req.method === 'PUT') {
    if (!isUuid(memory[1]!)) throw new HttpError(400, 'invalid', 'memory id: expected a lowercase uuid')
    return putMemory(req, memory[1]!, ctx)
  }
  const consent = path.match(/^\/v1\/consents\/(memory|traces)$/)
  if (consent !== null && req.method === 'PUT') return putConsent(req, consent[1]!, ctx)
  if (consent !== null && req.method === 'DELETE') return deleteConsent(consent[1]!, ctx)
  throw new HttpError(404, 'not_found', `no route for ${at}`)
}

async function handle(req: Request, ctx: Ctx): Promise<Response> {
  try {
    return await route(req, ctx)
  } catch (error) {
    if (error instanceof HttpError) return json(error.status, { error: error.error, detail: error.message })
    const pg = error as { code?: string; constraint?: string }
    if (pg.code === 'FR403') return json(403, { error: 'consent_required', detail: 'traces consent is not active' })
    if (pg.code === '23505' && pg.constraint === 'memories_live_name') return json(409, { error: 'name_conflict' })
    if (pg.code === '23503' || pg.code === '23514') return json(422, { error: 'constraint', detail: pg.constraint })
    throw error
  }
}

export default {
  fetch: pipeline([withSupabase({ auth: 'user', cors: 'disabled' }), withPostgresClient()], (req, ctx) => handle(req, ctx)),
}
