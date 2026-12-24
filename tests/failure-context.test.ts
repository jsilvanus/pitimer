import assert from "node:assert/strict";
import test from "node:test";
import { parseTimerScript } from "../src/dsl.js";
import { fillFailureSteps } from "../src/scheduler.js";

test("failure steps get the timer, phase, start time and the failed step's error", () => {
  const timer = parseTimerScript('@timer t\n@id t\n@start 06:00\n@on-start\n  echo x\n@on-failure\n  pinotify "Captions failed. {{error}}"');
  const filled = fillFailureSteps(timer.onFailure!, {
    timer: "captions-prepare-next",
    phase: "onStart",
    startedAt: "2026-12-24T14:30:00.000Z",
    error: 'Exit code 1: {"ok":false,"title":"Messu","startsAt":"2026-12-24T16:00:00Z","reason":"caption update refused"}',
  });
  const cmd = (filled[0] as { command: string }).command;
  assert.match(cmd, /^pinotify "Captions failed\. Exit code 1: \{'ok':false,'title':'Messu'/);
  assert.match(cmd, /caption update refused/);
  assert.ok(!cmd.includes("{{"));
});

test("placeholders for timer, phase and start time are filled, and long errors are cut", () => {
  const timer = parseTimerScript('@timer t\n@id t\n@start 06:00\n@on-start\n  echo x\n@on-failure\n  pinotify "{{timer}} {{phase}} {{startedAt}} {{error}}"');
  const filled = fillFailureSteps(timer.onFailure!, { timer: "T1", phase: "onStart", startedAt: "S", error: "x".repeat(2000) });
  const cmd = (filled[0] as { command: string }).command;
  assert.ok(cmd.startsWith('pinotify "T1 onStart S '));
  assert.ok(cmd.length < 700);
});

test("an empty error still gives a readable line", () => {
  const timer = parseTimerScript('@timer t\n@id t\n@start 06:00\n@on-start\n  echo x\n@on-failure\n  pinotify "e: {{error}}"');
  const filled = fillFailureSteps(timer.onFailure!, { timer: "T", phase: "onStart", startedAt: "S", error: "" });
  assert.equal((filled[0] as { command: string }).command, 'pinotify "e: no error text"');
});
