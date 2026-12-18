// The daemon's half of sign-in. `fern start` waits on /auth/wait with a random state, and the browser lands on
// /auth/callback with that state and a code. Only a matching state hands the code over. The code is useless
// without the PKCE verifier, which never leaves the waiting CLI.
import { BACKGROUND, EMBER, FROND, TEXT } from '../fern/hooks/tokens'

export type Arrival = { code: string } | { error: string }

const STATE = /^[A-Za-z0-9_-]{43}$/

const escape = (text: string) => text.replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`)

function page(status: number, title: string, body: string) {
  const color = status === 200 ? FROND.hex : EMBER.hex
  const html = `<!doctype html><meta charset="utf-8"><title>fern</title>
<body style="background:${BACKGROUND.hex};color:${TEXT.hex};font:16px ui-monospace,monospace;display:grid;place-items:center;min-height:90vh">
<main><h1 style="color:${color};font-size:20px">${escape(title)}</h1><p>${escape(body)}</p></main>`
  return new Response(html, { status, headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' } })
}

export class Callbacks {
  private waiting = new Map<string, (arrival: Arrival) => void>()

  // The headers go out at once so the CLI knows it is registered before it opens the browser. The one result
  // line follows when the browser arrives.
  wait(state: string) {
    if (!STATE.test(state)) return new Response('a 43 character state is required', { status: 400 })
    if (this.waiting.has(state)) return new Response('that state is already waiting', { status: 409 })
    const body = new ReadableStream<string>({
      start: controller => {
        this.waiting.set(state, arrival => {
          this.waiting.delete(state)
          controller.enqueue(`${JSON.stringify(arrival)}\n`)
          controller.close()
        })
        controller.enqueue('\n')
      },
      cancel: () => {
        this.waiting.delete(state)
      },
    })
    return new Response(body, { headers: { 'content-type': 'application/x-ndjson', 'cache-control': 'no-store' } })
  }

  arrive(url: URL) {
    const done = this.waiting.get(url.searchParams.get('state') ?? '')
    if (done === undefined) return page(400, 'This sign-in does not match a waiting Fern', 'Nothing was signed in. Run fern start in your terminal to try again.')
    const code = url.searchParams.get('code')
    if (code) {
      done({ code })
      return page(200, 'Signed in to Fern', 'You can close this tab and return to your terminal.')
    }
    const error = url.searchParams.get('error_description') ?? url.searchParams.get('error') ?? 'no code came back'
    done({ error })
    return page(400, 'Sign-in did not finish', `${error}. Your terminal has the details.`)
  }
}
