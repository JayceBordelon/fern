import {test} from "node:test";
import assert from "node:assert/strict";
import {readFileSync} from "node:fs";

test("Every specialist has a distinct color and six valid palette entries", async () => {
  globalThis.window = {
    fernPalette: JSON.parse(readFileSync(new URL("../../cli/assets/palette.json",import.meta.url)))
  };
  const {colors, themes, props} = await import("../ui/palette.js");
  assert.ok(colors.frond && colors.title && props.ink);
  const entries = Object.values(themes);
  assert.equal(entries.length,15);
  assert.equal(new Set(entries.map(row=>row[0])).size,15);
  for (const row of entries) {
    assert.equal(row.length,6);
    assert.ok(row.every(hex=>/^#[0-9a-f]{6}$/i.test(hex)));
  }
});
