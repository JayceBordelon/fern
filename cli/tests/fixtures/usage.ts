import { appendFileSync, readFileSync } from 'node:fs'

// What `codex app-server` wrote for the read on codex 0.178.0, its account id and machine names blanked.
const CODEX_LINES = [
  '{"id":1,"result":{"userAgent":"fern/0.178.0 (Mac OS 26.5.2; arm64) ghostty/1.4.0 (fern; 1)","codexHome":"/home/.codex","platformFamily":"unix","platformOs":"macos"}}',
  '{"method":"remoteControl/status/changed","params":{"status":"disabled","serverName":"host.local","installationId":"00000000-0000-0000-0000-000000000000","environmentId":null},"emittedAtMs":1797625004054}',
  '{"id":2,"result":{"ordinaryUsageAllowed":true,"rateLimits":{"limitId":"codex","limitName":null,"normalModelSlug":null,"primary":{"usedPercent":13,"windowDurationMins":10080,"resetsAt":1798143791},"secondary":null,"credits":{"hasCredits":false,"unlimited":false,"balance":"0"},"individualLimit":null,"spendControlReached":false,"planType":"prolite","rateLimitReachedType":null},"rateLimitsByLimitId":{"codex":{"limitId":"codex","limitName":null,"normalModelSlug":null,"primary":{"usedPercent":13,"windowDurationMins":10080,"resetsAt":1798143791},"secondary":null,"credits":{"hasCredits":false,"unlimited":false,"balance":"0"},"individualLimit":null,"spendControlReached":false,"planType":"prolite","rateLimitReachedType":null}},"rateLimitResetCredits":{"availableCount":0,"credits":null},"accountId":"","rateLimitUpsell":null}}',
]

// What `agy usage --json` wrote on agy 1.6.0. Its fractions are what is left, not what is used.
const AGY_USAGE = JSON.stringify({
  conversation_id: '',
  status: 'SUCCESS',
  response: 'Gemini Models\tWeekly Limit Remaining\t99%\t2026-12-25T20:16:24Z\n',
  command: {
    name: 'usage',
    data: {
      groups: [
        {
          name: 'Gemini Models',
          buckets: [
            { id: 'gemini-weekly', name: 'Weekly Limit Remaining', window: 'weekly', remaining_fraction: 0.989983320236206, reset_time: '2026-12-25T20:16:24Z' },
            { id: 'gemini-5h', name: 'Five Hour Limit Remaining', window: '5h', remaining_fraction: 0.97, reset_time: '2026-12-19T01:16:24Z' },
          ],
        },
        {
          name: 'Claude and GPT models',
          buckets: [
            { id: '3p-weekly', name: 'Weekly Limit Remaining', window: 'weekly', remaining_fraction: 1 },
            { id: '3p-5h', name: 'Five Hour Limit Remaining', window: '5h', remaining_fraction: 1 },
          ],
        },
      ],
    },
  },
})

const [, , dir, ...args] = process.argv
const record = (line: string) => appendFileSync(`${dir}/calls`, line + '\n')
const mode = () => readFileSync(`${dir}/mode`, 'utf8')
const cmd = args.join(' ')
record(cmd)
if (cmd === 'claude auth status --json') {
  console.log(JSON.stringify({ loggedIn: mode() !== 'out', subscriptionType: 'max', planTier: 'max_20x', email: 'unused@example.com' }))
  process.exit(0)
}
if (cmd === 'codex login status' || cmd === 'agy login --status') process.exit(mode() === 'out' ? 1 : 0)
if (cmd === 'agy usage --json') {
  if (mode() === 'busy') await Bun.sleep(60_000)
  if (mode() === 'error') process.exit(1)
  console.log(mode() === 'update' ? AGY_USAGE.replace('"remaining_fraction":1}', '"remaining_fraction":0.25}') : AGY_USAGE)
  process.exit(0)
}
if (cmd !== 'codex app-server') process.exit(1)

for await (const line of console) {
  if (!line) continue
  const { id, method, params } = JSON.parse(line)
  record(method)
  if (method === 'initialize') console.log(CODEX_LINES[0])
  if (method !== 'account/rateLimits/read') continue
  if (!params.excludeResetCreditDetails) process.exit(1)
  if (mode() === 'exit') process.exit(7)
  if (mode() === 'error') {
    console.log(JSON.stringify({ id, error: { code: -32000, message: 'unavailable' } }))
    continue
  }
  console.log(CODEX_LINES[1])
  let reply = CODEX_LINES[2]!.replace('"id":2', `"id":${id}`)
  if (mode() === 'both') {
    const data = JSON.parse(reply)
    data.result.rateLimitsByLimitId.codex.secondary = { usedPercent: 42, windowDurationMins: 300, resetsAt: 1797643791 }
    reply = JSON.stringify(data)
  }
  process.stdout.write(reply.slice(0, -40))
  await Bun.sleep(5)
  console.log(reply.slice(-40))
  if (mode() === 'update') {
    const rateLimits = { primary: null, secondary: { usedPercent: 21, windowDurationMins: 300 } }
    console.log(JSON.stringify({ method: 'account/rateLimits/updated', params: { rateLimits } }))
    console.log(JSON.stringify({ method: 'account/rateLimits/updated', params: { rateLimits: { limitId: 'other', primary: { usedPercent: 85, windowDurationMins: 10080 } } } }))
  }
}
record('closed')
