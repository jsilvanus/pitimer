import assert from "node:assert/strict";
import test from "node:test";
import { enforceMode, callerOf, inboundKeys, rank } from "../src/access.js";
import { CommandPolicy, DEFAULT_COMMANDS, tokenize, checkTimer, settleApproval, soundFingerprint } from "../src/commands.js";
import { StepRunner, type CommandExecResult, type DirectExec } from "../src/runner.js";
import { buildApp, ROUTE_LEVELS } from "../src/app.js";
import { TimerStore } from "../src/store.js";
import { parseTimerScript } from "../src/dsl.js";
import type { RunContext } from "../src/runner.js";
import type { TimerDefinition, TimerRun, Step } from "../src/types.js";

const env = {
  PITUBE_KEY_OPERATE: "k-pitube-operate",
  PITUBE_KEY_SETUP: "k-pitube-setup",
  PICONTROL_KEY_OPERATE: "k-picontrol-operate",
  PISOUND_KEY_OPERATE: "k-pisound-operate",
  PIPOE_KEY_SETUP: "k-pipoe-setup",
};

const onPolicy = () => new CommandPolicy({ mode: "on", entries: DEFAULT_COMMANDS, env });
const offPolicy = () => new CommandPolicy({ mode: "off", entries: DEFAULT_COMMANDS, env });

function emptyRun(): TimerRun {
  return { id: "r", timerId: "t", timerName: "t", phase: "onStart", status: "running", startedAt: "", logs: [] };
}

test("PITIMER_ACCESS_ENFORCE defaults to off and rejects typos", () => {
  assert.equal(enforceMode({}), "off");
  assert.equal(enforceMode({ PITIMER_ACCESS_ENFORCE: "log" }), "log");
  assert.equal(enforceMode({ PITIMER_ACCESS_ENFORCE: "ON" }), "on");
  assert.throws(() => enforceMode({ PITIMER_ACCESS_ENFORCE: "onn" }));
});

test("keys are bound to one level; the legacy key is admin; callers get an actor", () => {
  const keys = inboundKeys({ PITIMER_KEY_VIEW: "v", PITIMER_KEY_CONTENT_CREATION: "c", PITIMER_KEY_OPERATE: "o" }, "legacy");
  assert.equal(keys.get("v"), "view");
  assert.equal(keys.get("c"), "content-creation");
  assert.equal(keys.get("legacy"), "admin");
  const c = callerOf({ authorization: "Bearer o" }, keys);
  assert.equal(c.level, "operate");
  assert.equal(c.actor, "key:operate");
  const named = callerOf({ authorization: "Bearer o", "x-pi-actor": " sub-123 " }, keys);
  assert.equal(named.actor, "sub-123");
  assert.equal(callerOf({ authorization: "Bearer nope" }, keys).level, undefined);
  assert.ok(rank("operate") > rank("content-creation"));
});

test("tokenize keeps quoted text and refuses shell syntax outside quotes", () => {
  assert.deepEqual(tokenize(`pinotify send sms tech "No broadcast selected"`), {
    tokens: ["pinotify", "send", "sms", "tech", "No broadcast selected"],
  });
  assert.ok("error" in tokenize("pitube status | grep x"));
  assert.ok("error" in tokenize("pitube status && rm -rf /"));
  assert.ok("error" in tokenize("pitube $(id)"));
  assert.ok("error" in tokenize(`pitube "unclosed`));
});

test("short name and path form map to the same list entry and argv", () => {
  const p = onPolicy();
  const short = p.decide("pitube broadcasts-select --json x", { level: "operate", soundApproved: false });
  assert.equal(short.allowed, true);
  assert.deepEqual(short.argv, ["node", "/home/pi/apps/pitube/dist/cli.js", "broadcasts-select", "--json", "x"]);
  const longForm = p.decide("node /home/pi/apps/pitube/dist/cli.js broadcasts-select --json x", { level: "operate", soundApproved: false });
  assert.equal(longForm.allowed, true);
  assert.deepEqual(longForm.argv, ["node", "/home/pi/apps/pitube/dist/cli.js", "broadcasts-select", "--json", "x"]);
  assert.deepEqual(short.env, { PITUBE_API_KEY: "k-pitube-operate" });
});

test("unknown commands and commands above the timer's level are refused", () => {
  const p = onPolicy();
  assert.equal(p.decide("curl http://x", { level: "admin", soundApproved: false }).allowed, false);
  const pipoe = p.decide("pipoe power cut cam1", { level: "operate", soundApproved: false });
  assert.equal(pipoe.allowed, false);
  assert.match(pipoe.reason ?? "", /needs level setup/);
  assert.equal(p.decide("pipoe status", { level: "setup", soundApproved: false }).allowed, true);
});

test("a pisound command is refused until the timer has a valid sound approval", () => {
  const p = onPolicy();
  assert.equal(p.decide("pisound status", { level: "operate", soundApproved: false }).allowed, false);
  assert.equal(p.decide("pisound status", { level: "operate", soundApproved: true }).allowed, true);
});

test("on mode with no key for the timer's level refuses the command", () => {
  const p = new CommandPolicy({ mode: "on", entries: DEFAULT_COMMANDS, env: {} });
  const d = p.decide("picontrol status", { level: "operate", soundApproved: false });
  assert.equal(d.allowed, false);
  assert.match(d.reason ?? "", /no PICONTROL key/);
});

test("runner: off mode uses the shell path; on mode refuses or runs argv without a shell", async () => {
  const calls: Array<{ command: string; direct?: DirectExec }> = [];
  const executor = async (command: string, _signal?: AbortSignal, direct?: DirectExec): Promise<CommandExecResult> => {
    calls.push({ command, direct });
    return { exitCode: 0, stdout: "ok", stderr: "" };
  };
  const runner = new StepRunner({ executor });
  const step = parseTimerScript("@timer t\n@id t\n@start 10:00\n@on-start\npitube status\ncurl x").onStart;
  const ctx = (mode: "off" | "on"): RunContext => ({
    level: "operate",
    soundApproved: false,
    policy: mode === "off" ? offPolicy() : onPolicy(),
  });

  await runner.runSequence(step, emptyRun(), undefined, undefined, ctx("off"));
  assert.equal(calls.length, 2);
  assert.ok(calls.every((c) => c.direct === undefined));

  calls.length = 0;
  const run = emptyRun();
  await runner.runSequence(step, run, undefined, undefined, ctx("on"));
  assert.equal(calls.length, 1, "curl is refused before it runs");
  assert.equal(calls[0]!.direct?.argv[0], "node");
  assert.equal(calls[0]!.direct?.env["PITUBE_API_KEY"], "k-pitube-operate");
  assert.equal(run.status, "failed");
  assert.match(run.logs[1]!.error ?? "", /refused: unknown command "curl"/);
});

test("a timer's level limits every step at save time", () => {
  const timer = parseTimerScript("@timer t\n@id t\n@start 10:00\n@on-start\npitube status\npipoe status\n") as TimerDefinition;
  timer.level = "operate";
  const errors = checkTimer(timer, onPolicy(), undefined);
  assert.equal(errors.length, 1);
  assert.match(errors[0]!, /pipoe needs level setup/);
  timer.level = "setup";
  assert.deepEqual(checkTimer(timer, onPolicy(), undefined), []);
});

test("sound approval needs two distinct confirmations bound to the sound steps", () => {
  const timer = parseTimerScript("@timer s\n@id s\n@start 10:00\n@on-start\npisound status\n") as TimerDefinition;
  timer.level = "operate";
  const p = onPolicy();
  const fp = soundFingerprint(timer, p);
  assert.equal(settleApproval(timer, { fingerprint: fp, confirmedBy: ["Juha"] }, undefined, p).approval, undefined);
  const ok = settleApproval(timer, { fingerprint: fp, confirmedBy: ["Juha", "Juha second"] }, undefined, p);
  assert.ok(ok.approval);
  assert.deepEqual(ok.errors, []);
  // An edit to the sound step changes the fingerprint: the old approval no longer holds.
  timer.onStart = [{ ...(timer.onStart[0] as Step), raw: "pisound mute main", command: "pisound mute main" } as Step];
  const edited = settleApproval(timer, undefined, ok.approval, p);
  assert.equal(edited.approval, undefined);
  assert.equal(edited.errors.length, 1);
});

const authedApp = async (accessMode: "off" | "log" | "on") => {
  const store = new TimerStore({ dataDir: null });
  const policy = new CommandPolicy({ mode: accessMode, entries: DEFAULT_COMMANDS, env });
  const envWithKeys = {
    ...env,
    PITIMER_KEY_VIEW: "k-view",
    PITIMER_KEY_OPERATE: "k-operate",
    PITIMER_KEY_SETUP: "k-setup",
  };
  const app = buildApp({ store, policy, env: envWithKeys });
  return { app, store };
};

const timerBody = (extra: Record<string, unknown> = {}) => ({
  scriptText: "@timer Test\n@id t1\n@start 10:00\n@on-start\npitube status\n",
  ...extra,
});

test("route levels: reads are view, writes are operate, unknown writes are admin", () => {
  assert.equal(ROUTE_LEVELS["POST /api/v1/timers"], "operate");
  assert.equal(ROUTE_LEVELS["GET /api/v1/timers"], "view");
});

test("on mode: no key is 401, a view key is 403 on writes, operate creates an owned timer", async () => {
  const { app, store } = await authedApp("on");
  try {
    let res = await app.inject({ method: "POST", url: "/api/v1/timers", payload: timerBody() });
    assert.equal(res.statusCode, 401);

    res = await app.inject({ method: "POST", url: "/api/v1/timers", headers: { authorization: "Bearer k-view" }, payload: timerBody() });
    assert.equal(res.statusCode, 403);

    res = await app.inject({ method: "GET", url: "/api/v1/timers", headers: { authorization: "Bearer k-view" } });
    assert.equal(res.statusCode, 200);

    res = await app.inject({
      method: "POST",
      url: "/api/v1/timers",
      headers: { authorization: "Bearer k-operate", "x-pi-actor": "sub-juha" },
      payload: timerBody(),
    });
    assert.equal(res.statusCode, 201, res.body);
    const saved = store.getTimer("t1")!;
    assert.equal(saved.owner, "sub-juha");
    assert.equal(saved.level, "operate");

    // Operate cannot create a timer above its level.
    res = await app.inject({
      method: "POST",
      url: "/api/v1/timers",
      headers: { authorization: "Bearer k-operate" },
      payload: timerBody({ id: "t2", level: "setup" }),
    });
    assert.equal(res.statusCode, 403);

    // Operate cannot edit a timer it does not own; setup can.
    res = await app.inject({ method: "PUT", url: "/api/v1/timers/t1", headers: { authorization: "Bearer k-operate", "x-pi-actor": "sub-other" }, payload: timerBody() });
    assert.equal(res.statusCode, 403);
    res = await app.inject({ method: "PUT", url: "/api/v1/timers/t1", headers: { authorization: "Bearer k-setup", "x-pi-actor": "sub-admin" }, payload: timerBody() });
    assert.equal(res.statusCode, 200, res.body);
    assert.equal(store.getTimer("t1")!.owner, "sub-admin");
  } finally {
    await app.close();
  }
});

test("on mode: a timer with an unknown command or a pisound step without confirmations is refused on save", async () => {
  const { app } = await authedApp("on");
  try {
    let res = await app.inject({
      method: "POST",
      url: "/api/v1/timers",
      headers: { authorization: "Bearer k-operate" },
      payload: timerBody({ id: "bad", scriptText: "@timer Bad\n@id bad\n@start 10:00\n@on-start\ncurl http://x\n" }),
    });
    assert.equal(res.statusCode, 400);
    assert.match(res.body, /unknown command/);

    const sound = "@timer Snd\n@id snd\n@start 10:00\n@on-start\npisound status\n";
    res = await app.inject({ method: "POST", url: "/api/v1/timers", headers: { authorization: "Bearer k-operate" }, payload: { scriptText: sound } });
    assert.equal(res.statusCode, 400);
    assert.match(res.body, /two confirmations/);
  } finally {
    await app.close();
  }
});

test("log mode serves a refused request and enforces nothing", async () => {
  const { app, store } = await authedApp("log");
  try {
    const res = await app.inject({ method: "POST", url: "/api/v1/timers", payload: timerBody({ id: "logged" }) });
    assert.equal(res.statusCode, 201, res.body);
    assert.ok(store.getTimer("t1"));
  } finally {
    await app.close();
  }
});

test("off mode behaves as before: reads open, writes need a key when one is configured", async () => {
  const { app } = await authedApp("off");
  try {
    let res = await app.inject({ method: "GET", url: "/api/v1/timers" });
    assert.equal(res.statusCode, 200);
    res = await app.inject({ method: "POST", url: "/api/v1/timers", payload: timerBody({ id: "x" }) });
    assert.equal(res.statusCode, 401);
    res = await app.inject({ method: "POST", url: "/api/v1/timers", headers: { authorization: "Bearer k-operate" }, payload: timerBody({ id: "x" }) });
    assert.equal(res.statusCode, 201);
  } finally {
    await app.close();
  }
});

test("off mode: saving a pisound timer needs two confirmations, but a plain timer still saves", async () => {
  const { app, store } = await authedApp("off");
  try {
    const sound = { scriptText: "@timer Snd\n@id snd-off\n@start 10:00\n@on-start\npisound status\n" };
    let res = await app.inject({ method: "POST", url: "/api/v1/timers", headers: { authorization: "Bearer k-operate" }, payload: sound });
    assert.equal(res.statusCode, 400);
    assert.match(res.body, /two confirmations/);
    assert.equal(store.getTimer("snd-off"), undefined);

    const fp = soundFingerprint(parseTimerScript(sound.scriptText) as TimerDefinition, offPolicy());
    res = await app.inject({
      method: "POST",
      url: "/api/v1/timers",
      headers: { authorization: "Bearer k-operate" },
      payload: { ...sound, soundApproval: { fingerprint: fp, confirmedBy: ["Juha", "Juha again"] } },
    });
    assert.equal(res.statusCode, 201, res.body);

    res = await app.inject({ method: "POST", url: "/api/v1/timers", headers: { authorization: "Bearer k-operate" }, payload: timerBody({ id: "plain" }) });
    assert.equal(res.statusCode, 201);
  } finally {
    await app.close();
  }
});

test("the owner header counts only with a valid key and only as an ID", () => {
  const keys = inboundKeys({ PITIMER_KEY_OPERATE: "o" });
  assert.equal(callerOf({ "x-pi-actor": "3f9c2a-id" }, keys).actor, "anonymous");
  assert.equal(callerOf({ authorization: "Bearer o", "x-pi-actor": "juha@example.invalid" }, keys).actor, "key:operate");
  assert.equal(callerOf({ authorization: "Bearer o", "x-pi-actor": "3f9c2a-id" }, keys).actor, "3f9c2a-id");
});
