import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from "fastify";
import { readFileSync } from "node:fs";
import { atLeast, callerOf, enforceMode, inboundKeys, parseLevel, rank, type AccessLevel } from "./access.js";
import { parseTimerScript, serializeTimerScript } from "./dsl.js";
import { buildTimerHandoffMarkdown } from "./handoff.js";
import { CommandPolicy, checkTimer, loadCommandList, settleApproval } from "./commands.js";
import { TimerScheduler } from "./scheduler.js";
import { TimerStore } from "./store.js";
import type { TimerDefinition } from "./types.js";

export interface AppOptions {
  store?: TimerStore;
  scheduler?: TimerScheduler;
  apiKey?: string;
  // Command policy (command list + enforcement mode). Default: loaded from the env.
  policy?: CommandPolicy;
  // Env used for keys and the command list. Default: process.env.
  env?: NodeJS.ProcessEnv;
}

// The level each route needs. Every route is listed next to its path here. A write route that is
// not listed needs admin (fail closed). A read route that is not listed needs view.
export const ROUTE_LEVELS: Record<string, AccessLevel> = {
  "GET /api/v1/handoff": "view",
  "GET /api/v1/timers/status": "view",
  "POST /api/v1/timers/mute": "operate",
  "POST /api/v1/timers/unmute": "operate",
  "POST /api/v1/timers/parse": "view",
  "GET /api/v1/timers": "view",
  "POST /api/v1/timers": "operate",
  "GET /api/v1/timers/:id": "view",
  "PUT /api/v1/timers/:id": "operate",
  "DELETE /api/v1/timers/:id": "operate",
  "POST /api/v1/timers/:id/mute": "operate",
  "POST /api/v1/timers/:id/unmute": "operate",
  "POST /api/v1/timers/:id/run": "operate",
  "POST /api/v1/timers/runs/:runId/cancel": "operate",
  "GET /api/v1/timers/runs": "view",
  "GET /api/v1/timers/last-results": "view",
  "GET /api/v1/timers/runs/:runId": "view",
  "GET /api/v1/timers/events": "view",
};

export function routeLevel(method: string, pattern: string | undefined): AccessLevel {
  const key = `${method === "HEAD" ? "GET" : method} ${pattern ?? ""}`;
  const known = ROUTE_LEVELS[key];
  if (known) return known;
  return method === "GET" || method === "HEAD" || method === "OPTIONS" ? "view" : "admin";
}

export function buildApp(options: AppOptions = {}): FastifyInstance {
  const app = Fastify({
    logger: {
      level: process.env["NODE_ENV"] === "test" ? "silent" : "info",
    },
  });

  const env = options.env ?? process.env;
  const policy = options.policy ?? new CommandPolicy({ mode: enforceMode(env), entries: loadCommandList(env), env });
  const mode = policy.mode;

  const sseClients = new Set<(event: string) => void>();

  const store = options.store ?? new TimerStore({ dataDir: process.env["PITIMER_DATA_DIR"] || "./data" });
  const scheduler =
    options.scheduler ??
    new TimerScheduler({
      store,
      policy,
      onEvent: (event) => {
        const payload = `event: ${event.type}\ndata: ${JSON.stringify(event.data)}\n\n`;
        for (const send of sseClients) {
          try {
            send(payload);
          } catch {}
        }
      },
    });

  const keys = () => inboundKeys(env, options.apiKey);

  // Who is calling. Without a key the legacy full rights apply, so the caller counts as admin.
  const callerFor = (request: FastifyRequest): { actor: string; level: AccessLevel } => {
    const c = callerOf(request.headers as Record<string, unknown>, keys());
    return { actor: c.actor, level: c.level ?? "admin" };
  };

  // In log mode a failed check is logged and the request is served. In on mode it is answered.
  // Off mode does no level checks at all.
  const gate = (
    request: FastifyRequest,
    reply: FastifyReply,
    ok: boolean,
    status: number,
    code: string,
    message: string
  ): FastifyReply | undefined => {
    if (ok || mode === "off") return undefined;
    if (mode === "on") return reply.code(status).send({ error: { code, message } });
    request.log.warn({ status, code, message }, "access check would refuse (log mode)");
    return undefined;
  };

  // Save-time checks. With enforcement off, only the sound confirmations are checked: a timer
  // with a pisound step needs two confirmations to be saved. Saved timers and runs are not changed.
  const saveGate = (request: FastifyRequest, reply: FastifyReply, timer: TimerDefinition, approval: TimerDefinition["soundApproval"], errors: string[]) => {
    if (mode === "off") {
      const soundErrors = checkTimer(timer, policy, approval, { soundOnly: true });
      if (soundErrors.length === 0) return undefined;
      return reply.code(400).send({ error: { code: "TIMER_NOT_ALLOWED", message: soundErrors.join("; ") } });
    }
    return gate(request, reply, errors.length === 0, 400, "TIMER_NOT_ALLOWED", errors.join("; "));
  };

  // A timer's level is set by its owner. A user at level L may save timers only at or below L.
  const timerWithin = (caller: AccessLevel, timer: TimerDefinition): boolean =>
    rank(timer.level ?? "operate") <= rank(caller);

  // Only setup or admin may change anyone's timer. Operate may change its own timers, at or below its level.
  const canManage = (caller: AccessLevel, actor: string, timer: TimerDefinition): boolean =>
    atLeast(caller, "setup") || (atLeast(caller, "operate") && timer.owner === actor && timerWithin(caller, timer));

  app.addHook("onReady", async () => {
    scheduler.start();
  });

  app.addHook("onClose", async () => {
    scheduler.stop();
  });

  // Auth Hook for /api/v1/ routes
  app.addHook("onRequest", async (request, reply) => {
    if (!request.url.startsWith("/api/v1/")) return;
    const c = callerOf(request.headers as Record<string, unknown>, keys());
    const deny = (status: number, code: string, message: string) => {
      if (mode === "on") return reply.code(status).send({ error: { code, message } });
      request.log.warn({ status, code, message }, "access check would refuse (log mode)");
      return undefined;
    };

    if (mode === "off") {
      // As before: reads are open; writes need a key when any key is configured.
      if (["GET", "HEAD", "OPTIONS"].includes(request.method)) return;
      if (keys().size === 0) return;
      if (!c.level) return reply.code(401).send({ error: { code: "UNAUTHORIZED", message: "Valid API key required" } });
      return;
    }

    if (!c.level) return deny(401, "UNAUTHORIZED", "Valid API key required");
    const required = routeLevel(request.method, request.routeOptions.url);
    if (rank(c.level) < rank(required)) {
      return deny(403, "FORBIDDEN", `This route needs level ${required}; your key is ${c.level}`);
    }
  });

  app.get("/health", async () => ({ status: "ok", service: "pitimer" }));

  // "Copy for AI" handoff for the DSL, built from the parser rules at request time (markdown).
  app.get("/api/v1/handoff", async (_request, reply) => reply.type("text/markdown; charset=utf-8").send(buildTimerHandoffMarkdown()));

  app.get("/openapi.json", async (_req, reply) => {
    try {
      const file = new URL("../openapi/openapi.json", import.meta.url);
      return reply.type("application/json").send(readFileSync(file, "utf8"));
    } catch {
      return reply.code(404).send({ error: "OpenAPI spec not found" });
    }
  });

  // 1. Status & Mute
  app.get("/api/v1/timers/status", async () => scheduler.getStatusSummary());

  app.post("/api/v1/timers/mute", async (request) => {
    const body = (request.body as {
      duration?: string;
      until?: string;
      reason?: string;
      abortRunning?: boolean;
    }) || {};
    return scheduler.setMute(body.duration, body.until, body.reason, body.abortRunning);
  });

  app.post("/api/v1/timers/unmute", async () => scheduler.unmute());

  // 2. DSL Parsing & Conversion
  app.post("/api/v1/timers/parse", async (request, reply) => {
    const body = (request.body as { scriptText?: string; timer?: TimerDefinition }) || {};
    if (body.scriptText) {
      try {
        const timer = parseTimerScript(body.scriptText);
        return { timer, scriptText: body.scriptText };
      } catch (err: unknown) {
        return reply.code(400).send({ error: { code: "PARSE_ERROR", message: String(err) } });
      }
    } else if (body.timer) {
      try {
        const scriptText = serializeTimerScript(body.timer);
        return { timer: body.timer, scriptText };
      } catch (err: unknown) {
        return reply.code(400).send({ error: { code: "SERIALIZE_ERROR", message: String(err) } });
      }
    }
    return reply.code(400).send({ error: { code: "BAD_REQUEST", message: "scriptText or timer required" } });
  });

  // 3. Timers CRUD
  app.get("/api/v1/timers", async () => {
    const list = store.listTimers();
    return {
      timers: list.map((t) => ({
        ...t,
        scriptText: serializeTimerScript(t),
      })),
    };
  });

  app.post("/api/v1/timers", async (request, reply) => {
    const body = (request.body as { scriptText?: string; level?: unknown; soundApproval?: unknown } & Partial<TimerDefinition>) || {};
    const caller = callerFor(request);
    let timer: TimerDefinition;
    if (body.scriptText) {
      timer = parseTimerScript(body.scriptText);
    } else if (body.id && body.name && body.schedule) {
      timer = {
        id: body.id,
        name: body.name,
        description: body.description,
        enabled: body.enabled !== false,
        schedule: body.schedule,
        warnings: body.warnings || [],
        onStart: body.onStart || [],
        onEnd: body.onEnd || [],
        onStartError: body.onStartError ?? "fail",
        onEndError: body.onEndError ?? "fail",
        onFailure: body.onFailure,
      };
    } else {
      return reply.code(400).send({
        error: { code: "BAD_REQUEST", message: "Requires valid timer fields or scriptText" },
      });
    }

    const level = parseLevel(body.level) ?? caller.level;
    const denied = gate(request, reply, atLeast(caller.level, "operate") && rank(level) <= rank(caller.level), 403, "FORBIDDEN",
      `Creating a timer needs operate, and a timer can be at most your level (${caller.level})`);
    if (denied) return denied;

    timer.owner = caller.actor;
    timer.level = level;
    const { approval, errors } = settleApproval(timer, body.soundApproval, undefined, policy);
    timer.soundApproval = approval;
    const invalid = saveGate(request, reply, timer, approval, errors);
    if (invalid) return invalid;

    store.saveTimer(timer);
    return reply.code(201).send({
      ...timer,
      scriptText: serializeTimerScript(timer),
    });
  });

  app.get<{ Params: { id: string } }>("/api/v1/timers/:id", async (request, reply) => {
    const timer = store.getTimer(request.params.id);
    if (!timer) {
      return reply.code(404).send({ error: { code: "NOT_FOUND", message: `Timer ${request.params.id} not found` } });
    }
    return {
      ...timer,
      scriptText: serializeTimerScript(timer),
    };
  });

  app.put<{ Params: { id: string } }>("/api/v1/timers/:id", async (request, reply) => {
    const body = (request.body as { scriptText?: string; level?: unknown; soundApproval?: unknown } & Partial<TimerDefinition>) || {};
    const caller = callerFor(request);
    const existing = store.getTimer(request.params.id);
    if (existing) {
      const denied = gate(request, reply, canManage(caller.level, caller.actor, existing), 403, "FORBIDDEN",
        "This timer belongs to someone else, or is above your level. Setup or admin is needed.");
      if (denied) return denied;
    }

    let timer: TimerDefinition;
    if (body.scriptText) {
      timer = parseTimerScript(body.scriptText, request.params.id);
      timer.id = request.params.id;
    } else {
      timer = {
        id: request.params.id,
        name: body.name ?? existing?.name ?? "Updated Timer",
        description: body.description ?? existing?.description,
        enabled: body.enabled ?? existing?.enabled ?? true,
        mutedUntil: body.mutedUntil !== undefined ? body.mutedUntil : existing?.mutedUntil,
        schedule: body.schedule ?? existing?.schedule ?? { kind: "recurring", startAt: "10:00" },
        warnings: body.warnings ?? existing?.warnings ?? [],
        onStart: body.onStart ?? existing?.onStart ?? [],
        onEnd: body.onEnd ?? existing?.onEnd ?? [],
        onStartError: body.onStartError ?? existing?.onStartError ?? "fail",
        onEndError: body.onEndError ?? existing?.onEndError ?? "fail",
        onFailure: body.onFailure ?? existing?.onFailure,
      };
    }

    // The editor becomes the owner, and the level is checked against the editor's level.
    const level = parseLevel(body.level) ?? existing?.level ?? caller.level;
    const denied = gate(request, reply, atLeast(caller.level, "operate") && rank(level) <= rank(caller.level), 403, "FORBIDDEN",
      `A timer can be at most your level (${caller.level})`);
    if (denied) return denied;
    timer.owner = caller.actor;
    timer.level = level;
    const { approval, errors } = settleApproval(timer, body.soundApproval, existing?.soundApproval, policy);
    timer.soundApproval = approval;
    const invalid = saveGate(request, reply, timer, approval, errors);
    if (invalid) return invalid;

    store.saveTimer(timer);
    return {
      ...timer,
      scriptText: serializeTimerScript(timer),
    };
  });

  app.delete<{ Params: { id: string } }>("/api/v1/timers/:id", async (request, reply) => {
    const caller = callerFor(request);
    const existing = store.getTimer(request.params.id);
    if (existing) {
      const denied = gate(request, reply, canManage(caller.level, caller.actor, existing), 403, "FORBIDDEN",
        "This timer belongs to someone else, or is above your level. Setup or admin is needed.");
      if (denied) return denied;
    }
    const ok = store.deleteTimer(request.params.id);
    if (!ok) {
      return reply.code(404).send({ error: { code: "NOT_FOUND", message: `Timer ${request.params.id} not found` } });
    }
    return reply.code(204).send();
  });

  // 4. Per-Timer Mute & Snooze
  app.post<{ Params: { id: string } }>("/api/v1/timers/:id/mute", async (request, reply) => {
    const { id } = request.params;
    const caller = callerFor(request);
    const existing = store.getTimer(id);
    if (existing) {
      const denied = gate(request, reply, timerWithin(caller.level, existing), 403, "FORBIDDEN", "This timer is above your level");
      if (denied) return denied;
    }
    const body = (request.body as {
      duration?: string;
      until?: string;
      abortRunning?: boolean;
    }) || {};
    const res = await scheduler.muteTimer(id, body.duration, body.until, body.abortRunning);
    if (!res) {
      return reply.code(404).send({ error: { code: "NOT_FOUND", message: `Timer ${id} not found` } });
    }
    return {
      timer: {
        ...res,
        scriptText: serializeTimerScript(res),
      },
    };
  });

  app.post<{ Params: { id: string } }>("/api/v1/timers/:id/unmute", async (request, reply) => {
    const { id } = request.params;
    const caller = callerFor(request);
    const existing = store.getTimer(id);
    if (existing) {
      const denied = gate(request, reply, timerWithin(caller.level, existing), 403, "FORBIDDEN", "This timer is above your level");
      if (denied) return denied;
    }
    const res = scheduler.unmuteTimer(id);
    if (!res) {
      return reply.code(404).send({ error: { code: "NOT_FOUND", message: `Timer ${id} not found` } });
    }
    return {
      timer: {
        ...res,
        scriptText: serializeTimerScript(res),
      },
    };
  });

  // 5. Execution & Cancellation
  app.post<{ Params: { id: string } }>("/api/v1/timers/:id/run", async (request, reply) => {
    const timer = store.getTimer(request.params.id);
    if (!timer) {
      return reply.code(404).send({ error: { code: "NOT_FOUND", message: `Timer ${request.params.id} not found` } });
    }
    const caller = callerFor(request);
    const denied = gate(request, reply, timerWithin(caller.level, timer), 403, "FORBIDDEN", "This timer is above your level");
    if (denied) return denied;

    const body = (request.body as { phase?: string }) || {};
    const phase = body.phase || "onStart";

    let steps = timer.onStart;
    if (phase === "onEnd") steps = timer.onEnd;
    else if (phase.startsWith("warning:")) {
      const offset = Number.parseInt(phase.slice("warning:".length), 10);
      const stage = timer.warnings.find((w) => w.offsetMinutes === offset);
      if (stage) steps = stage.steps;
    }

    const run = await scheduler.executePhase(timer, phase, steps);
    return reply.code(run.status === "completed" ? 200 : 502).send(run);
  });

  app.post<{ Params: { runId: string } }>("/api/v1/timers/runs/:runId/cancel", async (request, reply) => {
    const ok = scheduler.cancelRun(request.params.runId);
    if (!ok) {
      return reply.code(404).send({ error: { code: "NOT_FOUND", message: "Run not active or not found" } });
    }
    return { ok: true, runId: request.params.runId, status: "cancelled" };
  });

  // The latest run's result per timer (ok or failed), read by pigateway and pinotify for alerts.
  app.get("/api/v1/timers/last-results", async () => {
    return { results: store.listLastResults() };
  });

  app.get("/api/v1/timers/runs", async (request) => {
    const query = request.query as { limit?: string };
    const limit = Number.parseInt(query.limit || "50", 10) || 50;
    return { runs: store.listRuns(limit) };
  });

  app.get<{ Params: { runId: string } }>("/api/v1/timers/runs/:runId", async (request, reply) => {
    const run = store.getRun(request.params.runId);
    if (!run) {
      return reply.code(404).send({ error: { code: "NOT_FOUND", message: "Run not found" } });
    }
    return run;
  });

  // 5. SSE Stream
  app.get("/api/v1/timers/events", (request, reply) => {
    reply.raw.setHeader("Content-Type", "text/event-stream");
    reply.raw.setHeader("Cache-Control", "no-cache");
    reply.raw.setHeader("Connection", "keep-alive");
    reply.raw.setHeader("Access-Control-Allow-Origin", "*");

    const send = (chunk: string) => {
      reply.raw.write(chunk);
    };

    sseClients.add(send);

    // Initial event
    send(`event: status\ndata: ${JSON.stringify(scheduler.getStatusSummary())}\n\n`);

    // Keep-alive ping every 15s
    const pingTimer = setInterval(() => {
      reply.raw.write(": ping\n\n");
    }, 15000);

    request.raw.on("close", () => {
      clearInterval(pingTimer);
      sseClients.delete(send);
    });
  });

  return app;
}
