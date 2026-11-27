#!/usr/bin/env node
import { readFileSync } from "node:fs";

const args = process.argv.slice(2);
let url = process.env["PITIMER_URL"] || "http://127.0.0.1:3403";
let json = false;
const rest: string[] = [];

for (let i = 0; i < args.length; i++) {
  const a = args[i]!;
  if (a === "--url") url = args[++i] || url;
  else if (a === "--json") json = true;
  else rest.push(a);
}

const usage = `pitimer CLI - Deterministic Action Runner & Scheduler

USAGE:
  pitimer [--url <url>] [--json] <command> [args...]

COMMANDS:
  status                    Show scheduler state, global mute, and next scheduled trigger
  mute [id] [1h|8h|24h|perm] Mute all timers or a specific timer (default: 8h global / 1h per-timer)
  unmute [id]               Unmute all timers or a specific timer immediately
  disable <id>              Totally disable a specific timer
  enable <id>               Re-enable an inactive or disabled timer
  list                      List all timers and their next fire times
  show <id>                 Show timer details and DSL script
  apply <file.timer>        Create or update timer from DSL text file
  run <id> [phase]          Manually execute a phase (onStart, onEnd, warning:30, etc.)
  cancel <runId>            Cancel an active running timer
  runs [limit]              Show recent execution logs

ENV:
  PITIMER_URL, PITIMER_API_KEY
`;

async function call(method: string, path: string, body?: unknown): Promise<unknown> {
  const headers: Record<string, string> = {};
  if (process.env["PITIMER_API_KEY"]) {
    headers["Authorization"] = `Bearer ${process.env["PITIMER_API_KEY"]}`;
  }
  if (body !== undefined) headers["Content-Type"] = "application/json";

  const res = await fetch(`${url.replace(/\/+$/, "")}${path}`, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });

  if (res.status === 204) return {};
  const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok) {
    const msg = (data?.error as { message?: string })?.message || data?.error || `HTTP ${res.status}`;
    throw new Error(String(msg));
  }
  return data;
}

async function main(): Promise<void> {
  const [cmd, a, b] = rest;
  if (!cmd || cmd === "help" || args.includes("-h") || args.includes("--help")) {
    console.log(usage);
    return;
  }

  let out: unknown;

  if (cmd === "status") {
    out = await call("GET", "/api/v1/timers/status");
  } else if (cmd === "mute") {
    const isDuration = (val?: string) => Boolean(val && (/^\d+[hmsd]$/i.test(val) || val === "perm" || val === "permanent" || val === "disabled" || val === "week" || val === "1w"));
    if (a && b) {
      // pitimer mute <id> <duration>
      out = await call("POST", `/api/v1/timers/${encodeURIComponent(a)}/mute`, { duration: b });
    } else if (a && !isDuration(a)) {
      // pitimer mute <id> (default 1h)
      out = await call("POST", `/api/v1/timers/${encodeURIComponent(a)}/mute`, { duration: "1h" });
    } else {
      // global mute: pitimer mute [duration]
      const dur = a || "8h";
      out = await call("POST", "/api/v1/timers/mute", { duration: dur });
    }
  } else if (cmd === "unmute") {
    if (a) {
      out = await call("POST", `/api/v1/timers/${encodeURIComponent(a)}/unmute`);
    } else {
      out = await call("POST", "/api/v1/timers/unmute");
    }
  } else if (cmd === "disable" && a) {
    out = await call("POST", `/api/v1/timers/${encodeURIComponent(a)}/mute`, { duration: "disabled" });
  } else if (cmd === "enable" && a) {
    out = await call("POST", `/api/v1/timers/${encodeURIComponent(a)}/unmute`);
  } else if (cmd === "list") {
    out = await call("GET", "/api/v1/timers");
  } else if (cmd === "show" && a) {
    out = await call("GET", `/api/v1/timers/${encodeURIComponent(a)}`);
  } else if (cmd === "apply" && a) {
    const scriptText = readFileSync(a, "utf8");
    out = await call("POST", "/api/v1/timers", { scriptText });
  } else if (cmd === "run" && a) {
    out = await call("POST", `/api/v1/timers/${encodeURIComponent(a)}/run`, { phase: b || "onStart" });
  } else if (cmd === "cancel" && a) {
    out = await call("POST", `/api/v1/timers/runs/${encodeURIComponent(a)}/cancel`);
  } else if (cmd === "runs") {
    out = await call("GET", `/api/v1/timers/runs?limit=${Number(a) || 20}`);
  } else {
    console.error(`Unknown command: ${cmd}`);
    console.log(usage);
    process.exit(1);
  }

  if (json) {
    console.log(JSON.stringify(out, null, 2));
  } else {
    if (cmd === "status") {
      const s = out as any;
      console.log("=== PiTimer Status ===");
      console.log(`Mute Mode:     ${s.mute?.mode?.toUpperCase() || "ACTIVE"}`);
      if (s.mute?.mutedUntil) console.log(`Muted Until:   ${s.mute.mutedUntil} (${Math.round((s.remainingMuteMs || 0) / 60000)}m left)`);
      console.log(`Active Timers: ${s.activeTimersCount} / ${s.timersCount}`);
      console.log(`Active Runs:   ${s.activeRunsCount}`);
      if (s.nextScheduled) {
        console.log(`Next Trigger:  ${s.nextScheduled.timerName} [${s.nextScheduled.phase}] at ${s.nextScheduled.fireAt}`);
      } else {
        console.log("Next Trigger:  None upcoming");
      }
    } else if (cmd === "list") {
      const list = ((out as any).timers || []) as any[];
      console.log(`=== Configured Timers (${list.length}) ===`);
      for (const t of list) {
        const days = t.schedule?.daysOfWeek ? t.schedule.daysOfWeek.join(",") + " " : "";
        const sched = `${days}${t.schedule?.startAt || ""} -> ${t.schedule?.endAt || ""}`;
        const warns = (t.warnings || []).map((w: any) => `-${w.offsetMinutes}m`).join(", ");
        console.log(`[${t.enabled ? "ACTIVE" : "OFF"}] ${t.id.padEnd(20)} ${t.name.padEnd(24)} ${sched.padEnd(22)} Warn: [${warns}]`);
      }
    } else if (cmd === "runs") {
      const runs = ((out as any).runs || []) as any[];
      console.log(`=== Recent Timer Runs (${runs.length}) ===`);
      for (const r of runs) {
        console.log(`[${r.status.toUpperCase().padEnd(9)}] ${r.id.padEnd(28)} ${r.timerName} (${r.phase}) at ${r.startedAt}`);
        for (const log of r.logs || []) {
          const okMark = log.ok ? "✓" : "✗";
          console.log(`   ${okMark} [${log.type}] ${log.action} (${log.durationMs}ms)${log.error ? `: ${log.error}` : ""}`);
        }
      }
    } else {
      console.log(JSON.stringify(out, null, 2));
    }
  }
}

main().catch((err) => {
  console.error(`pitimer: ${err.message}`);
  process.exit(1);
});
