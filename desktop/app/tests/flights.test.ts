import { describe, expect, test } from "vitest"
import { Crew } from "../src/lib/crew"
import { Flights, leave, levelDelay, rest, travel } from "../src/lib/flights"
import { outline } from "../src/lib/outline"
import { handClock } from "./clock"
import { run, task } from "./roster"

function setup({ count = 6, animated = true } = {}) {
  const crew = new Crew(run), clock = handClock()
  for (let n = 1; n <= count; n++) crew.row(task(n, { parent_task_id: n === 3 ? "t2" : n === 4 ? "t3" : null }))
  const { agents, nodes } = outline({ ...crew.view(), lead: { state: "working" } })
  const flights = new Flights(undefined, () => animated, clock.timers)
  const show = () => flights.place(agents, new Set(nodes.keys()))
  show()
  let seq = 0
  return {
    ...clock, flights, agents, nodes, show,
    send: (from: string, to: string | string[], kind = "note") => {
      flights.send([{ from, to, kind, seq: ++seq }])
      return seq
    },
    routes: () => flights.current.map(({ message: { from, to } }) => [from, to]),
    active: () => flights.current.filter(({ phase }) => phase !== "leaving").map(({ message }) => message.from),
  }
}

test("A message travels, rests and leaves in 640, 1000 and 360 ms, still or not", () => {
  for (const animated of [true, false]) {
    const { flights, send, pass, due } = setup({ animated })
    const phase = () => flights.current[0]?.phase
    send("w1", "w2")
    expect(flights.current[0]).toMatchObject({ phase: animated ? "moving" : "resting", still: !animated, count: 1 })
    pass(travel - 1)
    expect(phase()).toBe(animated ? "moving" : "resting")
    pass(1)
    expect(phase()).toBe("resting")
    pass(rest - 1)
    expect(phase()).toBe("resting")
    pass(1)
    expect(phase()).toBe("leaving")
    pass(leave - 1)
    expect(phase()).toBe("leaving")
    pass(1)
    expect([flights.current, due.size]).toEqual([[], 0])
  }
})

test("An answer that arrives midway and a third turn leave in order, even with reduced motion", () => {
  for (const animated of [true, false]) {
    const { flights, send, active, pass } = setup({ animated })
    send("w5", "w6", "question")
    send("w6", "w5", "answer")
    send("w5", "w6")
    expect(active()).toEqual(["w5"])
    pass(travel)
    expect(active()).toEqual(["w5", "w6"])
    expect(flights.current[0]!.answered).toBe(true)
    pass(travel)
    expect(active()).toEqual(["w5", "w6", "w5"])
    expect(flights.current[0]!.superseded).toBe(true)
  }
})

test("Six notes at once travel three at a time, each in its own direction, and four show", () => {
  const { flights, routes, active, pass } = setup({ count: 8 })
  const pairs = [["w2", "w3"], ["w4", "w5"], ["w1", "lead"], ["w6", "w7"], ["w5", "w4"], ["lead", "w1"]] as const
  for (const [i, [from, to]] of pairs.entries()) flights.send([{ from, to, kind: "note", seq: i + 1 }])
  expect(routes()).toEqual(pairs.slice(0, 3))
  pass(travel)
  expect(routes()).toEqual(pairs)
  expect(active().length).toBe(4)
})

test("Five messages travel one by one, more are grouped by route and kind", () => {
  const five = setup(), trips = new Set<number>()
  for (let i = 0; i < 5; i++) five.send("w" + (1 + (i % 2)), "w" + (3 + (i % 2)))
  for (let i = 0; i <= 5; i++) {
    for (const { id, count } of five.flights.current) if (count === 1) trips.add(id)
    five.pass(travel)
  }
  expect(trips.size).toBe(5)
  for (const size of [6, 1000]) {
    const { flights, pass, due } = setup()
    flights.send(Array.from({ length: size }, (_, i) => ({ from: "w" + (1 + (i % 3)), to: "w" + (4 + (i % 3)), kind: "note", seq: i + 1 })))
    expect(flights.current.map(({ message: { from, to }, count }) => [from, to, count]))
      .toEqual([0, 1, 2].map((i) => ["w" + (i + 1), "w" + (i + 4), Math.ceil((size - i) / 3)]))
    pass(travel + rest + leave)
    expect([flights.current, due.size]).toEqual([[], 0])
  }
})

test("A broadcast reaches each level later and travels until the last one has it", () => {
  const { flights, send, pass } = setup()
  send("lead", ["w1", "w2", "w3", "w4"])
  const [flight] = flights.current
  expect([...flight!.arrivals]).toEqual([["t1", travel], ["t2", travel], ["t3", travel + levelDelay], ["t4", travel + 2 * levelDelay]])
  pass(travel + 2 * levelDelay - 1)
  expect(flights.current[0]!.phase).toBe("moving")
  pass(1)
  expect(flights.current[0]!.phase).toBe("resting")
})

test("Rejections shrink bursts and broadcasts, and drop messages that wait, without a second trip", () => {
  const { flights, active, pass, send } = setup()
  const reject = (...list: [number, string[]][]) => flights.send([], new Map(list))
  flights.send(Array.from({ length: 6 }, (_, i) => ({ from: "w1", to: "w2", kind: "note", seq: i + 1 })))
  flights.send([{ from: "w2", to: "w1", kind: "note", seq: 7 }, { from: "w3", to: "w2", kind: "note", seq: 8 }])
  const { id } = flights.current[0]!
  reject([2, ["w2"]], [7, ["w1"]])
  expect(flights.current).toMatchObject([{ id, count: 5 }])
  // The note behind the rejected one takes its turn.
  pass(travel)
  expect(active()).toEqual(["w1", "w3"])
  reject([8, ["w2"]])
  expect(active()).toEqual(["w1"])
  pass(5000)
  const seq = send("lead", ["w4", "w5", "w6"])
  reject([seq, ["w5"]])
  expect([...flights.current[0]!.route!.ends]).toEqual(["lead", "t6", "t4"])
  reject([seq, ["w4", "w6"]])
  expect(active()).toEqual([])
})

describe("Rows on screen", () => {
  test("A message follows a fold without a second trip and holds the rows at its ends until it left", () => {
    const { flights, agents, send, pass } = setup()
    send("w1", "w4")
    send("w4", "w1")
    const { id } = flights.current[0]!
    flights.place(agents, new Set(["lead", "t1", "t2"]))
    expect(flights.current).toMatchObject([{ id, route: { paths: [{ keys: ["t1", "lead", "t2"], peer: true }] } }])
    expect(["t1", "t2", "t4", "t5"].map((key) => flights.holds(key))).toEqual([true, true, true, false])
    pass(2 * travel + rest + leave - 1)
    expect(flights.holds("t1")).toBe(true)
    pass(1)
    expect(flights.holds("t1")).toBe(false)
  })

  test("Hiding drops what travels and waits, and only fresh messages show after it", () => {
    const { flights, send, show, active, due } = setup()
    send("w1", "w2")
    send("w2", "w1")
    flights.hide()
    send("w4", "w5")
    expect([flights.current, due.size]).toEqual([[], 0])
    show()
    expect(active()).toEqual([])
    send("w5", "w6")
    expect(active()).toEqual(["w5"])
  })
})
