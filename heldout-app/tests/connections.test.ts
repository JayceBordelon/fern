import { expect, test } from "vitest"
import type { Trouble } from "../src/preview/screens/clients"
import { never } from "../src/preview/screens/made"
import { enter } from "./screen"

const inside = async (trouble?: Trouble) => {
  const page = await enter({ first: true, ...(trouble && { trouble }) }), { act, all, app: { session }, screens, sleep } = page
  // Only an empty chat can change to another client.
  await act(() => session.setModel("gpt-6.3-astra"))
  act(() => screens.open("connections"))
  await act(() => session.connections.check("claude"))
  await sleep(30)
  return {
    ...page,
    // What stands in the group of a client.
    of: (name: string, selector: string) => all(`.group ${selector}`).filter((node) => node.closest(".group")?.querySelector("h2")?.textContent === name).map(({ textContent }) => textContent),
  }
}

test("Each client says who is signed in, how much of the plan is used and what its servers need", async () => {
  const { of, texts } = await inside(), claude = "Claude Code"
  // The client of this chat comes first.
  expect(texts(".group h2")).toEqual(["Codex", claude, "Antigravity"])
  expect(of(claude, ".group-top + .row")).toEqual(["Accountada@example.com · MaxSigned in"])
  expect(of(claude, ".limit").map((text) => text.split("resets")[0])).toEqual(["5 hours38% used", "Week61% used"])
  expect(of(claude, ".branches li")).toEqual([
    "GithubpluginSign-in requiredUse /mcp in Claude Code to sign in.", "PostgresFailed to connectCheck the MCP server with /mcp in Claude Code, then retry.", "Linearclaude.ai connector23 toolsConnected", "SentryDisabled",
  ])
})

test.each([
  ["signed-out", "Codex", "Signed out", ["codex login"]],
  ["missing", "Antigravity", "Not installed", ["brew install --cask antigravity-cli"]],
  ["failed", "Codex", "Codex did not answer within 10 seconds.", []],
  ["used-up", "Claude Code", "5 hoursused up", []],
] as const)("What is wrong with a client is there with the command that helps: %s", async (trouble, name, text, commands) => {
  const { of } = await inside(trouble)
  expect([of(name, ".row").join(" "), of(name, ".to-type code")]).toEqual([expect.stringContaining(text), commands])
})

test("A check asks the client and its servers, and only once until they answer", async () => {
  const { host, click, of } = await inside(), asked: string[] = []
  const ask = (name: string) => ({ harness }: { harness: string }) => {
    asked.push(`${name} ${harness}`)
    return never()
  }
  Object.assign(host.answers, { client_status: ask("client"), discover_connections: ask("servers") })
  for (let n = 0; n < 2; n++) {
    click("Check Codex")
    expect([asked, of("Codex", "[role=status]")]).toEqual([["client codex", "servers codex"], ["Checking…"]])
  }
})
