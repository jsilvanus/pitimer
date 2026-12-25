import assert from "node:assert/strict";
import test from "node:test";
import { buildLastResult, sanitizeReason } from "../src/last-results.js";
import { TimerStore } from "../src/store.js";
import type { TimerRun } from "../src/types.js";

const timer = { id: "caps", name: "Captions prepare", schedule: { kind: "recurring", startAt: "06:00" } } as never;
const onceTimer = { id: "once", name: "Once", schedule: { kind: "once", startAt: "10:00" } } as never;

function run(status: TimerRun["status"], logs: TimerRun["logs"] = []): TimerRun {
  return { id: "run-1", timerId: "caps", timerName: "Captions prepare", phase: "onStart", status, startedAt: "t", logs };
}

test("a failed run gives a failed result with the run id and a short reason", () => {
  const r = run("failed", [
    { at: "t", stepIndex: 0, type: "command", action: "x", ok: false, error: "Exit code 1: upstream refused", durationMs: 1 } as never,
  ]);
  const last = buildLastResult(timer, r, false, "2026-12-25T09:00:00.000Z");
  assert.equal(last.result, "failed");
  assert.equal(last.runId, "run-1");
  assert.equal(last.reason, "Exit code 1: upstream refused");
  assert.equal(last.oneTime, false);
});

test("a successful run gives an ok result without a reason, and a one-time timer is marked", () => {
  const last = buildLastResult(onceTimer, run("completed"), true, "2026-12-25T09:00:00.000Z");
  assert.equal(last.result, "ok");
  assert.equal(last.reason, undefined);
  assert.equal(last.oneTime, true);
});

test("a continued step failure does not count as the run failing", () => {
  const r = run("completed", [
    { at: "t", stepIndex: 0, type: "command", action: "x", ok: false, continued: true, error: "minor", durationMs: 1 } as never,
  ]);
  assert.equal(buildLastResult(timer, r, true, "t").result, "ok");
});

test("reasons never carry links, addresses or token-like strings, and are cut", () => {
  const text = "failed at https://example.org/a?key=1 for ops@example.fi token abcdEFGH1234ijklMNOP5678qrstUVWX";
  const cleaned = sanitizeReason(text)!;
  assert.ok(!cleaned.includes("example"));
  assert.ok(!cleaned.includes("abcdEFGH1234"));
  assert.match(cleaned, /\[link\]/);
  assert.match(cleaned, /\[address\]/);
  assert.ok(sanitizeReason("x".repeat(500))!.length <= 160);
  assert.equal(sanitizeReason("   "), undefined);
});

test("the store keeps the latest result per timer and reads it back after a restart", async () => {
  const { mkdtempSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const dir = mkdtempSync(join(tmpdir(), "pitimer-last-"));
  const a = new TimerStore({ dataDir: dir });
  a.recordLastResult({ timerId: "caps", timerName: "C", phase: "onStart", runId: "r1", result: "failed", finishedAt: "1", oneTime: false });
  a.recordLastResult({ timerId: "caps", timerName: "C", phase: "onStart", runId: "r2", result: "ok", finishedAt: "2", oneTime: false });
  const b = new TimerStore({ dataDir: dir });
  const list = b.listLastResults();
  assert.equal(list.length, 1);
  assert.equal(list[0].runId, "r2");
  assert.equal(list[0].result, "ok");
});

test("each phase of a timer keeps its own latest result", async () => {
  const { mkdtempSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const dir = mkdtempSync(join(tmpdir(), "pitimer-phase-"));
  const s = new TimerStore({ dataDir: dir });
  s.recordLastResult({ timerId: "caps", timerName: "C", phase: "onStart", runId: "r1", result: "failed", finishedAt: "1", oneTime: false });
  s.recordLastResult({ timerId: "caps", timerName: "C", phase: "warning:30", runId: "r2", result: "ok", finishedAt: "2", oneTime: false });
  const list = new TimerStore({ dataDir: dir }).listLastResults();
  assert.equal(list.length, 2);
  assert.equal(list.find((r) => r.phase === "onStart")?.result, "failed");
  assert.equal(list.find((r) => r.phase === "warning:30")?.result, "ok");
});
