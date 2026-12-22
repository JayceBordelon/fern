import {test} from "node:test";
import assert from "node:assert/strict";
import {readFileSync} from "node:fs";

test("The window gets every tone and desktop color as an exact hex value", async () => {
  const palette = JSON.parse(readFileSync(new URL("../../cli/assets/palette.json",import.meta.url)));
  globalThis.window = {fernPalette: palette};
  const {colors} = await import("../ui/palette.js");
  for (const name of [...Object.keys(palette.tones), ...Object.keys(palette.desktop.colors)]) {
    assert.match(colors[name], /^#[0-9a-f]{6}$/i, name);
  }
  for (const name of palette.crew) assert.equal(colors[name], palette.tones[name].hex, name);
});
