import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { parseTimerScript } from "../src/dsl.js";
import { TIMER_DIRECTIVES, TIMER_HANDOFF_EXAMPLES, buildTimerHandoffMarkdown } from "../src/handoff.js";

const dslSource = readFileSync(new URL("../src/dsl.ts", import.meta.url), "utf8");

test("every example in the handoff parses with the gateway parser", () => {
  for (const example of TIMER_HANDOFF_EXAMPLES) {
    const timer = parseTimerScript(example.script);
    assert.ok(timer.id, example.title);
    assert.ok(timer.name, example.title);
  }
});

test("every documented directive is read by dsl.ts (drift guard)", () => {
  for (const directive of TIMER_DIRECTIVES) {
    const keyword = directive.line.split(/\s|\//)[0] ?? "";
    assert.ok(dslSource.includes(keyword), `dsl.ts does not mention ${keyword}`);
  }
});

test("the markdown carries the directives and examples", () => {
  const md = buildTimerHandoffMarkdown();
  assert.match(md, /## Directives/);
  assert.match(md, /@warning <N>m/);
  assert.ok(md.includes("sunday-stream-check"));
});
