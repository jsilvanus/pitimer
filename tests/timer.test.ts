import assert from "node:assert/strict";
import test from "node:test";
import { parseTimerScript, serializeTimerScript, serializeStepLine, parseStepLine } from "../src/dsl.js";
import { StepRunner, evaluateJsonExpression, matchesExpectation } from "../src/runner.js";
import { TimerStore } from "../src/store.js";
import { TimerScheduler } from "../src/scheduler.js";
import { buildApp } from "../src/app.js";
import type { CheckStep, CommandExecResult, WaitForStep } from "../src/types.js";

test("evaluateJsonExpression supports equality, inequality, and presence", () => {
  const json = JSON.stringify({
    state: "live",
    selectedBroadcast: { id: "bcast_123", health: "good" },
    count: 5,
    active: true,
  });

  assert.equal(evaluateJsonExpression(json, "state=live"), true);
  assert.equal(evaluateJsonExpression(json, "state=offline"), false);
  assert.equal(evaluateJsonExpression(json, "selectedBroadcast.id!=null"), true);
  assert.equal(evaluateJsonExpression(json, "missing.id!=null"), false);
  assert.equal(evaluateJsonExpression(json, "active=true"), true);
  assert.equal(evaluateJsonExpression(json, "count=5"), true);
});

test("DSL parses complex timer with warnings, check, wait-for, and serializes cleanly", () => {
  const script = `@timer Sunday Worship
@id sunday-service
@desc Sunday live broadcast runner
@start SUN 10:00
@end SUN 11:30

@warning -30m
check picontrol youtube status --json --expect-json "selectedBroadcast.id!=null" --else pinotify send sms tech "No broadcast selected"
picontrol tally set tally01 #ff8800

@warning -15m
picontrol tally set tally01 prv

@warning -5m
piprogram playlists load PiPGM1 sunday
wait-for picontrol youtube status --json --expect-json "streamHealth=good" --timeout 120s --interval 5s

@on-start
picontrol youtube start
picontrol tally set tally01 pgm

@on-end
picontrol youtube stop
picontrol tally set tally01 off

@on-failure
picontrol tally set tally01 #ff00ff
pinotify send sms tech "Timer failure!"`;

  const parsed = parseTimerScript(script);
  assert.equal(parsed.name, "Sunday Worship");
  assert.equal(parsed.id, "sunday-service");
  assert.equal(parsed.schedule.kind, "recurring");
  assert.deepEqual(parsed.schedule.daysOfWeek, ["SUN"]);
  assert.equal(parsed.schedule.startAt, "10:00");
  assert.equal(parsed.schedule.endAt, "11:30");
  assert.equal(parsed.warnings.length, 3);
  assert.equal(parsed.warnings[0]?.offsetMinutes, 30);
  assert.equal(parsed.warnings[1]?.offsetMinutes, 15);
  assert.equal(parsed.warnings[2]?.offsetMinutes, 5);

  const checkStep = parsed.warnings[0]?.steps[0] as CheckStep;
  assert.equal(checkStep.type, "check");
  assert.equal(checkStep.expectJson, "selectedBroadcast.id!=null");
  assert.ok(checkStep.elseCommand?.includes("pinotify send sms tech"));

  const waitForStep = parsed.warnings[2]?.steps[1] as WaitForStep;
  assert.equal(waitForStep.type, "wait-for");
  assert.equal(waitForStep.expectJson, "streamHealth=good");
  assert.equal(waitForStep.timeoutMs, 120000);
  assert.equal(waitForStep.intervalMs, 5000);

  assert.equal(parsed.onStart.length, 2);
  assert.equal(parsed.onEnd.length, 2);
  assert.equal(parsed.onFailure?.length, 2);

  const reserialized = serializeTimerScript(parsed);
  assert.ok(reserialized.includes("@timer Sunday Worship"));
  assert.ok(reserialized.includes("@warning -30m"));
  assert.ok(reserialized.includes("@on-start"));
  assert.ok(reserialized.includes("@on-end"));
  assert.ok(reserialized.includes("@on-failure"));
});

test("StepRunner executes check and wait-for deterministically with mock executor", async () => {
  const executed: string[] = [];
  let pollCount = 0;

  const mockExecutor = async (cmd: string) => {
    executed.push(cmd);
    if (cmd.includes("youtube status")) {
      pollCount++;
      return {
        exitCode: 0,
        stdout: JSON.stringify({
          streamHealth: pollCount >= 2 ? "good" : "bad",
        }),
        stderr: "",
      };
    }
    if (cmd.includes("failing-check")) {
      return {
        exitCode: 0,
        stdout: JSON.stringify({ ok: false }),
        stderr: "",
      };
    }
    return { exitCode: 0, stdout: "OK", stderr: "" };
  };

  const runner = new StepRunner({ executor: mockExecutor });

  // 1. check with else fallback
  const checkStep = parseStepLine(
    'check failing-check --expect-json "ok=true" --else pinotify send tech "Failed"'
  )!;
  const checkRes = await runner.runStep(checkStep);
  assert.equal(checkRes.ok, true); // Because else fallback caught it
  assert.ok(executed.includes('pinotify send tech "Failed"'));

  // 2. wait-for polling
  const waitStep = parseStepLine(
    'wait-for picontrol youtube status --expect-json "streamHealth=good" --timeout 500ms --interval 50ms'
  )!;
  const waitRes = await runner.runStep(waitStep);
  assert.equal(waitRes.ok, true);
  assert.ok(pollCount >= 2);
});

test("TimerStore & Scheduler handle mute (8h, 24h, permanent) and scheduling", async () => {
  // Sunday 09:00 local time
  const simDate = new Date();
  simDate.setDate(simDate.getDate() + ((7 - simDate.getDay()) % 7)); // this coming Sunday
  simDate.setHours(9, 0, 0, 0);
  const simTime = simDate.getTime();
  const store = new TimerStore({ dataDir: null, now: () => simTime });
  const scheduler = new TimerScheduler({ store, now: () => simTime });

  // Add Sunday 10:00 timer with 30m warning
  const timer = parseTimerScript(`@timer Sunday Service
@id sunday-1
@start SUN 10:00
@end SUN 11:30

@warning -30m
echo warning-30m

@on-start
echo live`);

  store.saveTimer(timer);

  const next = scheduler.computeNextTrigger(simTime);
  assert.ok(next);
  assert.equal(next.timerId, "sunday-1");
  assert.equal(next.phase, "warning:30");

  // Test Mute 8h
  await scheduler.setMute("8h", undefined, "Maintenance");
  let status = scheduler.getStatusSummary();
  assert.equal(status.mute.mode, "muted");
  assert.ok(status.remainingMuteMs && status.remainingMuteMs > 7.9 * 3600 * 1000);

  // Test Unmute
  scheduler.unmute();
  status = scheduler.getStatusSummary();
  assert.equal(status.mute.mode, "active");

  // Test Permanent Mute
  await scheduler.setMute("permanent");
  status = scheduler.getStatusSummary();
  assert.equal(status.mute.mode, "disabled");

  scheduler.unmute();

  // Test Single Timer Mute (1h, 8h, 24h)
  const mutedTimer = await scheduler.muteTimer("sunday-1", "1h");
  assert.ok(mutedTimer?.mutedUntil);
  assert.equal(scheduler.isTimerMuted(mutedTimer!, simTime), true);
  // Next trigger should be null because the only timer is muted
  assert.equal(scheduler.computeNextTrigger(simTime), null);

  // Test Single Timer Unmute
  const unmutedTimer = scheduler.unmuteTimer("sunday-1");
  assert.equal(unmutedTimer?.mutedUntil, null);
  assert.equal(scheduler.isTimerMuted(unmutedTimer!, simTime), false);
  assert.ok(scheduler.computeNextTrigger(simTime));

  // Test Single Timer Totally Disabled
  const disabledTimer = await scheduler.muteTimer("sunday-1", "disabled");
  assert.equal(disabledTimer?.enabled, false);
  assert.equal(scheduler.isTimerMuted(disabledTimer!, simTime), true);
  assert.equal(scheduler.computeNextTrigger(simTime), null);

  // Re-enable
  scheduler.unmuteTimer("sunday-1");
});

test("Fastify app serves REST API correctly", async () => {
  const store = new TimerStore({ dataDir: null });
  const scheduler = new TimerScheduler({ store });
  const app = buildApp({ store, scheduler });
  await app.ready();

  // Health
  const healthRes = await app.inject({ method: "GET", url: "/health" });
  assert.equal(healthRes.statusCode, 200);

  // Status
  const statusRes = await app.inject({ method: "GET", url: "/api/v1/timers/status" });
  assert.equal(statusRes.statusCode, 200);
  assert.equal(statusRes.json().service, "pitimer");

  // Create timer via scriptText
  const createRes = await app.inject({
    method: "POST",
    url: "/api/v1/timers",
    payload: {
      scriptText: `@timer Test Timer
@id test-1
@start 12:00
@on-start
echo test`,
    },
  });
  assert.equal(createRes.statusCode, 201);
  assert.equal(createRes.json().id, "test-1");

  // Run phase
  const runRes = await app.inject({
    method: "POST",
    url: "/api/v1/timers/test-1/run",
    payload: { phase: "onStart" },
  });
  assert.equal(runRes.statusCode, 200);
  assert.equal(runRes.json().status, "completed");

  // Mute endpoint
  const muteRes = await app.inject({
    method: "POST",
    url: "/api/v1/timers/mute",
    payload: { duration: "8h" },
  });
  assert.equal(muteRes.statusCode, 200);
  assert.equal(muteRes.json().mode, "muted");

  // Single timer mute endpoint
  const singleMuteRes = await app.inject({
    method: "POST",
    url: "/api/v1/timers/test-1/mute",
    payload: { duration: "1h" },
  });
  assert.equal(singleMuteRes.statusCode, 200);
  assert.ok(singleMuteRes.json().timer.mutedUntil);

  // Single timer unmute endpoint
  const singleUnmuteRes = await app.inject({
    method: "POST",
    url: "/api/v1/timers/test-1/unmute",
  });
  assert.equal(singleUnmuteRes.statusCode, 200);
  assert.equal(singleUnmuteRes.json().timer.mutedUntil, null);

  await app.close();
});

// Commands starting with "bad" exit 1; everything else succeeds. Records what ran.
function makeFailingExecutor(executed: string[]) {
  return async (cmd: string): Promise<CommandExecResult> => {
    executed.push(cmd);
    if (cmd.startsWith("bad")) return { exitCode: 1, stdout: "", stderr: "boom" };
    return { exitCode: 0, stdout: "OK", stderr: "" };
  };
}

function makeScheduler(executed: string[]) {
  const store = new TimerStore({ dataDir: null, now: () => 0 });
  const runner = new StepRunner({ executor: makeFailingExecutor(executed) });
  const scheduler = new TimerScheduler({ store, runner });
  return { store, scheduler };
}

test("onError defaults to fail for steps and phases, and existing timers behave as before", async () => {
  const script = `@timer Default
@id default-1
@start 10:00
@on-start
bad
echo never
@on-end
echo end
@on-failure
echo handler`;

  const parsed = parseTimerScript(script);
  assert.equal(parsed.onStartError, "fail");
  assert.equal(parsed.onEndError, "fail");
  for (const step of parsed.onStart) assert.equal(step.onError, "fail");

  const reserialized = serializeTimerScript(parsed);
  assert.ok(!reserialized.includes("--on-error"));
  assert.ok(!reserialized.includes("@on-start-error"));
  assert.ok(!reserialized.includes("@on-end-error"));

  const executed: string[] = [];
  const { store, scheduler } = makeScheduler(executed);
  store.saveTimer(parsed);
  const run = await scheduler.executePhase(parsed, "onStart", parsed.onStart);

  // The failing "fail" step ends the phase, so "echo never" does not run
  assert.ok(!executed.includes("echo never"));
  assert.equal(run.logs[0]?.ok, false);
  assert.equal(run.logs[0]?.continued, undefined);
  // @on-failure runs in the same run record and succeeds, so status is back to completed
  assert.ok(executed.includes("echo handler"));
  assert.equal(run.logs.length, 2);
  assert.equal(run.status, "completed");
});

test("a continue step that fails is logged as failed and the phase keeps going", async () => {
  const script = `@timer Continue Step
@id continue-step-1
@start 10:00
@on-start
bad --on-error continue
echo after
wait-for bad --expect ok --timeout 10ms --interval 5ms --on-error continue
check bad --expect OK --on-error continue
echo last
@on-failure
echo handler`;

  const parsed = parseTimerScript(script);
  assert.deepEqual(parsed.onStart.map((s) => s.onError), ["continue", "fail", "continue", "continue", "fail"]);

  const executed: string[] = [];
  const { scheduler } = makeScheduler(executed);
  const run = await scheduler.executePhase(parsed, "onStart", parsed.onStart);

  assert.ok(executed.includes("echo after"));
  assert.ok(executed.includes("echo last"));
  assert.equal(run.logs.length, 5);
  assert.equal(run.logs[0]?.ok, false);
  assert.equal(run.logs[0]?.continued, true);
  assert.equal(run.logs[1]?.ok, true);
  assert.equal(run.logs[2]?.continued, true); // wait-for timed out
  assert.equal(run.logs[3]?.continued, true); // check mismatch
  assert.equal(run.logs[4]?.ok, true);
  // Continued failures do not set the run to failed, and do not trigger @on-failure
  assert.equal(run.status, "completed");
  assert.ok(!executed.includes("echo handler"));
});

test("a phase set to fail that fails triggers @on-failure", async () => {
  const script = `@timer Phase Fail
@id phase-fail-1
@start 10:00
@on-start-error fail
@on-start
bad
echo never
@on-failure
echo handler`;

  const parsed = parseTimerScript(script);
  assert.equal(parsed.onStartError, "fail");

  const executed: string[] = [];
  const { scheduler } = makeScheduler(executed);
  const run = await scheduler.executePhase(parsed, "onStart", parsed.onStart);

  assert.ok(executed.includes("echo handler"));
  assert.ok(!executed.includes("echo never"));
  assert.equal(run.logs.length, 2);
});

test("a phase set to continue does not trigger @on-failure, even when a step fails", async () => {
  const script = `@timer Phase Continue
@id phase-continue-1
@start 10:00
@on-end-error continue
@on-end
bad
echo never
@on-failure
echo handler`;

  const parsed = parseTimerScript(script);
  assert.equal(parsed.onEndError, "continue");

  const executed: string[] = [];
  const { scheduler } = makeScheduler(executed);
  const run = await scheduler.executePhase(parsed, "onEnd", parsed.onEnd);

  assert.ok(!executed.includes("echo handler"));
  assert.ok(!executed.includes("echo never"));
  // The "fail" step still ends its phase, so the run itself is recorded as failed
  assert.equal(run.status, "failed");
  assert.equal(run.logs.length, 1);
});

test("onError and phase fields survive a DSL round-trip, separate from wait-for --on-timeout", () => {
  const script = `@timer Round Trip
@id round-trip-1
@start SUN 10:00
@on-start-error continue
@on-end-error fail
@on-start
wait-for pingcheck --expect ok --timeout 1s --interval 100ms --on-timeout continue
bad --on-error continue
check status --expect OK --on-error continue --else echo fallback
wait 1s
@on-end
echo end --on-error fail
@on-failure
echo handler`;

  const first = parseTimerScript(script);
  assert.equal(first.onStartError, "continue");
  assert.equal(first.onEndError, "fail");

  const waitFor = first.onStart[0] as WaitForStep;
  assert.equal(waitFor.onTimeout, "continue"); // --on-timeout is unchanged
  assert.equal(waitFor.onError, "fail"); // and it does not set --on-error
  assert.equal(waitFor.command, "pingcheck");
  assert.equal(first.onStart[1]?.onError, "continue");
  assert.equal(first.onStart[1]?.command, "bad");
  assert.equal(first.onStart[2]?.onError, "continue");
  assert.equal((first.onStart[2] as CheckStep).command, "status");
  assert.equal(first.onStart[3]?.onError, "fail");
  assert.equal(first.onEnd[0]?.command, "echo end");

  const text = serializeTimerScript(first);
  assert.ok(text.includes("@on-start-error continue"));
  assert.ok(!text.includes("@on-end-error"));
  assert.ok(text.includes("bad --on-error continue"));

  const second = parseTimerScript(text);
  assert.equal(second.onStartError, "continue");
  assert.equal(second.onEndError, "fail");
  assert.deepEqual(
    second.onStart.map((s) => [s.type, s.onError]),
    first.onStart.map((s) => [s.type, s.onError])
  );
  assert.equal(serializeTimerScript(second), text);
});

test("an onError set through the API object is written back even if raw has no flag", () => {
  const step = parseStepLine("bad")!;
  assert.equal(serializeStepLine(step), "bad");
  assert.equal(serializeStepLine({ ...step, onError: "continue" }), "bad --on-error continue");
});
