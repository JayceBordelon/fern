import { expect, test } from "vitest"
import { read } from "../src/preview/address"

test("The address names a chat and a second, and whatever else stands there does no harm", () => {
  expect(read("")).toEqual({ chat: "run", at: undefined, pause: false, state: "" })
  expect(read("#/many?t=30&pause")).toEqual({ chat: "many", at: 30, pause: true, state: "" })
  expect(read("#/settings?state=loading")).toMatchObject({ chat: "settings", state: "loading" })
  expect(["#/run?t=0", "#/run?t=", "#/run?t=soon", "#/run?t=-5", "#/run?t=1e12"].map((hash) => read(hash).at)).toEqual([0, undefined, undefined, undefined, 600])
})
