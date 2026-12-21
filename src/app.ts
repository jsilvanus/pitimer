import Fastify, { type FastifyInstance } from "fastify";
import { readFileSync } from "node:fs";
import { parseTimerScript, serializeTimerScript } from "./dsl.js";
import { buildTimerHandoffMarkdown } from "./handoff.js";
import { TimerScheduler } from "./scheduler.js";
import { TimerStore } from "./store.js";
import type { TimerDefinition } from "./types.js";

export interface AppOptions {
  store?: TimerStore;
  scheduler?: TimerScheduler;
  apiKey?: string;
}

export function buildApp(options: AppOptions = {}): FastifyInstance {
  const app = Fastify({
    logger: {
      level: process.env["NODE_ENV"] === "test" ? "silent" : "info",
    },
  });

  const sseClients = new Set<(event: string) => void>();

  const store = options.store ?? new TimerStore({ dataDir: process.env["PITIMER_DATA_DIR"] || "./data" });
  const scheduler =
    options.scheduler ??
    new TimerScheduler({
      store,
      onEvent: (event) => {
        const payload = `event: ${event.type}\ndata: ${JSON.stringify(event.data)}\n\n`;
        for (const send of sseClients) {
          try {
            send(payload);
          } catch {}
        }
      },
    });

  app.addHook("onReady", async () => {
    scheduler.start();
  });

  app.addHook("onClose", async () => {
    scheduler.stop();
  });

  // Auth Hook for mutating endpoints
  app.addHook("onRequest", async (request, reply) => {
    if (!request.url.startsWith("/api/v1/")) return;
    if (["GET", "HEAD", "OPTIONS"].includes(request.method)) return;
    const key = options.apiKey || process.env["PITIMER_API_KEY"];
    if (!key) return;

    const auth = request.headers.authorization;
    const bearer = auth?.startsWith("Bearer ") ? auth.slice(7).trim() : undefined;
    const headerKey = request.headers["x-api-key"] as string | undefined;

    if (bearer !== key && headerKey !== key) {
      return reply.code(401).send({ error: { code: "UNAUTHORIZED", message: "Valid API key required" } });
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
    const body = (request.body as { scriptText?: string } & Partial<TimerDefinition>) || {};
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
    const body = (request.body as { scriptText?: string } & Partial<TimerDefinition>) || {};
    let timer: TimerDefinition;
    if (body.scriptText) {
      timer = parseTimerScript(body.scriptText, request.params.id);
      timer.id = request.params.id;
    } else {
      const existing = store.getTimer(request.params.id);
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

    store.saveTimer(timer);
    return {
      ...timer,
      scriptText: serializeTimerScript(timer),
    };
  });

  app.delete<{ Params: { id: string } }>("/api/v1/timers/:id", async (request, reply) => {
    const ok = store.deleteTimer(request.params.id);
    if (!ok) {
      return reply.code(404).send({ error: { code: "NOT_FOUND", message: `Timer ${request.params.id} not found` } });
    }
    return reply.code(204).send();
  });

  // 4. Per-Timer Mute & Snooze
  app.post<{ Params: { id: string } }>("/api/v1/timers/:id/mute", async (request, reply) => {
    const { id } = request.params;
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
