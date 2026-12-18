import type { EngineInterface } from 'claude-code'

// A write can split a line or carry several results. The first blank line confirms the subscription.
async function* lines($: EngineInterface, argv: string[]) {
  let buffered = ''
  for await (const { stream, text } of $.process.spawn({ argv })) {
    if (stream === 'stderr') throw new Error(text.trim())
    const batch = (buffered + text).split('\n')
    buffered = batch.pop() ?? ''
    yield* batch
  }
  throw new Error('Worker stream closed.')
}

async function listen($: EngineInterface, feed: AsyncIterable<string>) {
  for await (const line of feed) {
    const { worker, status, reply, error } = JSON.parse(line)
    const body = error ?? reply
    const text = `Garden worker ${worker} (${status})` + (body ? `\n${body}` : '')
    const { drop } = await $.prompt.submit({ text, wait: false })
    if (drop !== undefined) $.ui.log(`fern: worker ${worker} notification refused. ${drop}`)
  }
}

export async function watchWorkers($: EngineInterface) {
  const run = await $.env.get('FERN_RUN')
  if (!run || (await $.env.get('FERN_AGENT'))) return
  const cli = await $.env.get('FERN_CLI')
  if (!cli) throw new Error('Update the Fern CLI and launch with fern start.')
  const feed = lines($, [...JSON.parse(cli), 'workers', '--run', run])
  if ((await feed.next()).value !== '') throw new Error('Expected a worker stream.')
  void listen($, feed).catch(error => $.ui.log(`fern: worker notifications stopped. ${error}`))
}
