import assert from "node:assert/strict";
import test from "node:test";
import { parseTimerScript, serializeTimerScript } from "../src/dsl.js";
import { TimerScheduler } from "../src/scheduler.js";
import type { TimerStore } from "../src/store.js";

const sched = new TimerScheduler({ store: {} as TimerStore });
const local = (y: number, mo: number, d: number, h: number, mi: number) => new Date(y, mo - 1, d, h, mi, 0, 0).getTime();

test("a recurring @start with no day list runs every day (next occurrence is the next day)", () => {
  const timer = parseTimerScript("@timer t\n@id t\n@start 10:00\n@on-start\n  echo hi");
  assert.equal(timer.schedule.daysOfWeek, undefined);
  const afterFirst = local(2026, 12, 24, 10, 5);
  const occ = sched.computeNextOccurrence(timer, afterFirst)!;
  assert.equal(occ.startMs, local(2026, 12, 25, 10, 0));
  const day3 = sched.computeNextOccurrence(timer, local(2026, 12, 26, 10, 5))!;
  assert.equal(day3.startMs, local(2026, 12, 27, 10, 0));
});

test("@every 30m repeats inside the window and each occurrence has its own key", () => {
  const timer = parseTimerScript("@timer c\n@id c\n@start 14:00\n@end 16:00\n@every 30m\n@on-start\n  echo x");
  assert.equal(timer.schedule.everyMinutes, 30);
  const first = sched.computeNextOccurrence(timer, local(2026, 12, 24, 13, 0))!;
  assert.equal(first.startMs, local(2026, 12, 24, 14, 0));
  const next = sched.computeNextOccurrence(timer, local(2026, 12, 24, 14, 1))!;
  assert.equal(next.startMs, local(2026, 12, 24, 14, 30));
  assert.notEqual(first.key, next.key);
});

test("@every stops at the window end and starts again the next day", () => {
  const timer = parseTimerScript("@timer c\n@id c\n@start 14:00\n@end 15:00\n@every 30m\n@on-start\n  echo x");
  const after = sched.computeNextOccurrence(timer, local(2026, 12, 24, 15, 5))!;
  assert.equal(after.startMs, local(2026, 12, 25, 14, 0));
});

test("@every round-trips through serialize", () => {
  const timer = parseTimerScript("@timer c\n@id c\n@start 06:00\n@end 23:00\n@every 2h\n@on-start\n  echo x");
  assert.equal(timer.schedule.everyMinutes, 120);
  const again = parseTimerScript(serializeTimerScript(timer));
  assert.equal(again.schedule.everyMinutes, 120);
});

test("@every rejects a bad value", () => {
  assert.throws(() => parseTimerScript("@timer c\n@id c\n@start 06:00\n@every soon\n@on-start\n  echo x"), /@every/);
});
