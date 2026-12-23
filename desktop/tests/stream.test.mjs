import assert from "node:assert/strict";
import {test} from "node:test";
import {Stream} from "../ui/stream.js";

function setup() {
  let time = 0, token = 0;
  const frames = new Map(), paints = [];
  const motion = {reduced: false};
  const stream = new Stream({
    paint: (id, text) => paints.push([id, text]),
    reducedMotion: () => motion.reduced,
    now: () => time,
    requestFrame(callback) {
      assert.equal(frames.size, 0, "only one frame may be pending");
      frames.set(token, callback);
      return token++;
    },
    cancelFrame: id => frames.delete(id),
  });
  function tick(ms = 16) {
    time += ms;
    const callbacks = [...frames.values()];
    frames.clear();
    for (const callback of callbacks) callback(time);
  }
  return {stream, frames, paints, motion, tick};
}

test("A suspended webview still reveals pending text without duplicate frames", () => {
  let now = 0;
  const paints = [], cancelled = [];
  const stream = new Stream({now:()=>now, paint:(_,s)=>paints.push(s),
    requestFrame:()=>7, cancelFrame:id=>cancelled.push(id)});
  stream.append("answer","Checking 🌿");
  stream.flushIfStalled();
  assert.deepEqual(paints,[]);
  now=250;
  stream.flushIfStalled();
  stream.flushIfStalled();
  assert.deepEqual(paints,["Checking 🌿"]);
  assert.deepEqual(cancelled,[7]);
});

test("A burst speeds up the reveal and preserves repeated deltas in order", () => {
  const {stream, frames, paints, tick} = setup();
  const start = "Here is the sequence: ";
  stream.append("a", start);
  tick();
  const first = paints[0][1];
  assert.ok(first.startsWith("Here") && first.length < start.length);

  for (let i = 0; i < 1000; i++) stream.append("a", "ha ");
  stream.append("a", "end");
  const full = start + "ha ".repeat(1000) + "end";
  tick();
  assert.equal(paints.length, 2);
  assert.ok(paints[1][1].length > first.length * 2 && paints[1][1].length < full.length);
  for (const ms of [8, 37, 12, 58, 42, 32]) tick(ms);
  let last = "";
  for (const [id, text] of paints) {
    assert.equal(id, "a");
    assert.ok(full.startsWith(text) && text.length > last.length);
    last = text;
  }
  assert.equal(last, full);
  assert.equal(frames.size, 0);
});

test("Each frame ends on a grapheme boundary, including across delta splits", () => {
  const {stream, frames, paints, tick} = setup();
  const clusters = ["start", "👩🏽‍💻", "e\u0301", "🇯🇵", "\r\n", "👨‍👩‍👧‍👦", "!"];
  const full = clusters.join("");
  for (const unit of full.split("")) stream.append(1, unit);
  for (let i = 0; i < 12; i++) tick();
  const prefixes = clusters.map((_, i) => clusters.slice(0, i + 1).join(""));
  assert.ok(paints.length > 1);
  for (const [, text] of paints) assert.ok(prefixes.includes(text));
  assert.deepEqual(paints.at(-1), [1, full]);
  assert.equal(frames.size, 0);
});

test("A trailing joiner waits for the rest of the emoji within the catch-up window", () => {
  const {stream, frames, paints, tick} = setup();
  stream.append(1, "Hi 👩‍");
  tick();
  assert.deepEqual(paints, [[1, "Hi "]]);
  stream.append(1, "💻");
  tick();
  assert.deepEqual(paints.at(-1), [1, "Hi 👩‍💻"]);
  stream.append(1, "\u200d");
  tick(220);
  assert.deepEqual(paints.at(-1), [1, "Hi 👩‍💻\u200d"]);
  assert.equal(frames.size, 0);
});

test("An already painted emoji can grow across frames and a flush", () => {
  const {stream, frames, paints, tick} = setup();
  stream.append(1, "👩🏽👩‍");
  tick();
  stream.replace(1, "👩🏽");
  stream.append(1, "\u200d\ud83d");
  tick();
  assert.deepEqual(paints, [[1, "👩🏽"]]);
  stream.append(1, "\udcbb + ");
  tick();
  assert.deepEqual(paints.at(-1), [1, "👩🏽‍💻"]);
  stream.append(1, "\ud83c");
  stream.flush();
  assert.deepEqual(paints.at(-1), [1, "👩🏽‍💻 + "]);
  assert.equal(frames.size, 0);
  stream.append(1, "\udf3f");
  stream.flush();
  assert.deepEqual(paints.at(-1), [1, "👩🏽‍💻 + 🌿"]);
  assert.equal(frames.size, 0);
});

test("A steady trickle cannot postpone an earlier burst past its deadline", () => {
  const {stream, frames, paints, tick} = setup();
  const burst = "a".repeat(10000);
  stream.append(1, burst);
  for (let i = 0; i < 10; i++) {
    if (i) stream.append(1, ".");
    tick();
  }
  assert.ok(paints.at(-1)[1].startsWith(burst));
  tick(160);
  assert.deepEqual(paints.at(-1), [1, burst + ".".repeat(9)]);
  assert.equal(frames.size, 0);
});

test("Long mixed streams keep grapheme work proportional to incoming text", t => {
  const {stream, frames, paints, tick} = setup();
  const segment = Intl.Segmenter.prototype.segment;
  let units = 0;
  t.mock.method(Intl.Segmenter.prototype, "segment", function (text) {
    units += text.length;
    return segment.call(this, text);
  });
  const delta = "some ASCII words 👩🏽‍💻 e\u0301 東京 🇯🇵\r\n".repeat(3);
  for (let i = 0; i < 1000; i++) {
    stream.append(1, delta);
    tick();
  }
  tick(160);
  const full = delta.repeat(1000);
  assert.deepEqual(paints.at(-1), [1, full]);
  assert.equal(frames.size, 0);
  // A delta can stay in the backlog for ten 16 ms frames, plus boundary context.
  assert.ok(units < 12 * full.length, "segmented " + units + " units for " + full.length);
});

test("A split surrogate pair never paints a lone half or keeps a frame running", () => {
  for (const reduced of [false, true]) {
    const {stream, frames, paints, motion, tick} = setup();
    motion.reduced = reduced;
    stream.append(1, "\ud83c");
    tick();
    assert.deepEqual(paints, []);
    assert.equal(frames.size, 0);
    stream.append(1, "\udf3f");
    tick();
    assert.deepEqual(paints, [[1, "🌿"]]);
    assert.equal(frames.size, 0);
  }
});

test("A snapshot supersedes queued text without disturbing another row", () => {
  const {stream, frames, paints, tick} = setup();
  stream.append("a", "draft ".repeat(30));
  stream.append("b", "other ".repeat(30));
  tick();
  assert.deepEqual(paints.map(([id]) => id), ["a", "b"]);
  stream.replace("a", "corrected");
  stream.replace("a", "corrected");
  tick(500);
  assert.deepEqual(paints.slice(2), [["a", "corrected"], ["b", "other ".repeat(30)]]);
  assert.equal(frames.size, 0);
  stream.append("a", "!");
  tick();
  assert.deepEqual(paints.at(-1), ["a", "corrected!"]);
  stream.append("a", "obsolete");
  stream.replace("a", "");
  assert.deepEqual(paints.at(-1), ["a", ""]);
  assert.equal(frames.size, 0);
});

test("Flush finishes each dirty row immediately and clear discards pending and visible text", () => {
  const {stream, frames, paints, tick} = setup();
  stream.append(1, "ready");
  stream.append(2, "next");
  stream.flush();
  stream.flush();
  assert.deepEqual(paints, [[1, "ready"], [2, "next"]]);
  assert.equal(frames.size, 0);
  stream.append(1, " discarded");
  stream.clear();
  assert.equal(frames.size, 0);
  tick();
  assert.equal(paints.length, 2);
  stream.append(1, "fresh");
  tick();
  assert.deepEqual(paints.at(-1), [1, "fresh"]);
  assert.equal(frames.size, 0);
});

test("Backticks that may become a fence wait for the next character, and show if the reply ends with them", () => {
  const {stream, motion, paints} = setup();
  motion.reduced = true;
  const shown = () => paints.at(-1)?.[1];
  for (const [deltas, wanted] of [
    [["Run:\n", "`", "`"], "Run:\n"], [["Run:\n", "``", "`ts\n"], "Run:\n```ts\n"], [["```ts\na\n", "  ``"], "```ts\na\n"],
    [["\n", "`", "src`"], "\n`src`"], [["Use `"], "Use `"], [["a\n``", "b"], "a\n``b"],
  ]) {
    stream.clear();
    for (const delta of deltas) stream.append("a", delta);
    assert.equal(shown(), wanted);
    stream.flush();
    assert.equal(shown(), wanted);
    stream.flush(true);
    assert.equal(shown(), deltas.join(""));
  }
  stream.replace("b", "Done\n``");
  assert.deepEqual(paints.at(-1), ["b", "Done\n``"]);
});

test("Reduced motion drains a running reveal and paints new text synchronously", () => {
  const {stream, motion, frames, paints, tick} = setup();
  const text = "still streaming ".repeat(10);
  stream.append(1, text);
  tick();
  motion.reduced = true;
  tick();
  assert.deepEqual(paints.at(-1), [1, text]);
  stream.append(1, "!");
  assert.deepEqual(paints.at(-1), [1, text + "!"]);
  assert.equal(frames.size, 0);
});
