// The daemon's half of sign-in. `fern` waits on /auth/wait with a random state, and the browser lands on
// /auth/callback with that state and a code. The daemon holds the code until the person submits their consent
// choices to POST /auth/consent, then hands { code, consent } to the waiting CLI in one arrival. The verifier
// never leaves the waiting CLI.
import type { Choices } from './pages'
import { consentPage, errorPage, htmlResponse } from './pages'

export type { Choices }
export type Arrival = { code: string; consent: Choices } | { error: string }
export const NOTICE_VERSION = 3

const STATE = /^[A-Za-z0-9_-]{43}$/
const MAX_BODY = 1024
const JSON_HEADERS = {
  'content-type': 'application/json; charset=utf-8',
  'cache-control': 'no-store',
  'x-content-type-options': 'nosniff',
} as const

const json = (body: object, status = 200) => new Response(JSON.stringify(body), { status, headers: JSON_HEADERS })

type Entry = { done: (arrival: Arrival) => void; code?: string }

export class Callbacks {
  private waiting = new Map<string, Entry>()

  // The headers go out at once so the CLI knows it is registered before it opens the browser. The one result
  // line follows once consent is submitted or an error arrives.
  wait(state: string) {
    if (!STATE.test(state)) return new Response('a 43 character state is required', { status: 400 })
    if (this.waiting.has(state)) return new Response('that state is already waiting', { status: 409 })
    const body = new ReadableStream<string>({
      start: controller => {
        this.waiting.set(state, {
          done: arrival => {
            this.waiting.delete(state)
            controller.enqueue(`${JSON.stringify(arrival)}\n`)
            controller.close()
          },
        })
        controller.enqueue('\n')
      },
      cancel: () => {
        this.waiting.delete(state)
      },
    })
    return new Response(body, { headers: { 'content-type': 'application/x-ndjson', 'cache-control': 'no-store', 'x-fern-notice': String(NOTICE_VERSION) } })
  }

  arrive(url: URL) {
    const state = url.searchParams.get('state') ?? ''
    const entry = this.waiting.get(state)
    if (entry === undefined) {
      return htmlResponse(errorPage('This sign-in does not match a waiting Fern', 'Nothing was signed in. Run fern login in your terminal to try again.'), 400)
    }
    const code = url.searchParams.get('code')
    if (code) {
      if (entry.code !== undefined && entry.code !== code) {
        return htmlResponse(errorPage('This sign-in does not match a waiting Fern', 'Nothing was signed in. Run fern login in your terminal to try again.'), 400)
      }
      entry.code = code
      return htmlResponse(consentPage(state), 200)
    }
    if (entry.code !== undefined) {
      return htmlResponse(errorPage('Sign-in did not finish', 'No code came back. Run fern login in your terminal to try again.'), 400)
    }
    const error = url.searchParams.get('error_description') ?? url.searchParams.get('error') ?? 'no code came back'
    entry.done({ error })
    return htmlResponse(errorPage('Sign-in did not finish', `${error}. Your terminal has the details.`), 400)
  }

  async consent(req: Request) {
    const mime = req.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase()
    if (mime !== 'application/json') return json({ error: 'Content-Type must be application/json.' }, 400)
    const text = await req.text().catch(() => null)
    if (text === null || text.length === 0 || text.length > MAX_BODY) return json({ error: 'Invalid request body.' }, 400)
    let parsed: unknown
    try {
      parsed = JSON.parse(text)
    } catch {
      return json({ error: 'Invalid JSON.' }, 400)
    }
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return json({ error: 'Expected a JSON object.' }, 400)
    const keys = Object.keys(parsed)
    if (keys.length !== 3 || !keys.every(k => k === 'state' || k === 'memory' || k === 'traces')) {
      return json({ error: 'Expected state, memory and traces.' }, 400)
    }
    const { state, memory, traces } = parsed as Record<string, unknown>
    if (typeof state !== 'string' || !STATE.test(state)) return json({ error: 'Invalid state.' }, 400)
    if (typeof memory !== 'boolean' || typeof traces !== 'boolean') return json({ error: 'Choices must be booleans.' }, 400)
    const entry = this.waiting.get(state)
    if (entry === undefined || entry.code === undefined) {
      return json({ error: 'This sign-in is no longer waiting. Run fern login in your terminal to try again.' }, 400)
    }
    entry.done({ code: entry.code, consent: { memory, traces } })
    return json({ ok: true }, 200)
  }
}
