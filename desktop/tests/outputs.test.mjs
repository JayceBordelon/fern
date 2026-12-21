import {test} from "node:test";
import assert from "node:assert/strict";
import {cleanTerminal,prettyJSON} from "../ui/outputs.js";

test("Only valid JSON objects and arrays are formatted, preserving source tokens",()=>{
  const body=String.raw`{"id":12345678901234567890,"id":"other","data":["}",",:\"","🌿",true,1.50,{},[]]}`;
  const pretty=prettyJSON(body);
  assert.equal(pretty.replace(/\s/g,""),body);
  assert.match(pretty,/\n  "data": \[\n    "}/);
  for(const invalid of ["ordinary text","true","{} trailing","{","[1,]", "[1]\n[2]","[".repeat(64)+"]".repeat(64)])
    assert.equal(prettyJSON(invalid),undefined);
});

test("Terminal escapes disappear without executing links or changing visible text",()=>{
  const decorated="\x1b[32mOK\x1b[0m 🌿 \x1b]8;;https://example.org\x07path\x1b]8;;\x1b\\";
  assert.equal(cleanTerminal(decorated),"OK 🌿 path");
  assert.equal(cleanTerminal("OK\x1b[32"),"OK");
  assert.equal(cleanTerminal("OK\x1b]8;;partial"),"OK");
  assert.equal(cleanTerminal("x[42]"),"x[42]");
});
