// The result of each timer's latest run, as a state: OK or failed, when, a short reason and the run id.
// pinotify reads these through pigateway to alert once per fault. A reason is short and never holds
// a URL, an e-mail address or a long token-like string, because it can show on the operator PC.
import type { TimerDefinition, TimerRun } from "./types.js";

export type LastResultOutcome = "ok" | "failed";

export interface TimerLastResult {
  timerId: string;
  timerName: string;
  phase: string;
  runId: string;
  result: LastResultOutcome;
  finishedAt: string;
  reason?: string;
  oneTime: boolean;
}

export const REASON_MAX_LENGTH = 160;
// Each phase (onStart, onEnd, warning:30 ...) has its own latest result: a later success of one phase
// does not clear an earlier failure of another.

export function sanitizeReason(text: string | undefined | null): string | undefined {
  if (!text) return undefined;
  const cleaned = text
    .replace(/\s+/g, " ")
    .replace(/https?:\/\/\S+/gi, "[link]")
    .replace(/[\w.+-]+@[\w-]+(\.[\w-]+)+/g, "[address]")
    .replace(/\b(?=[A-Za-z0-9_\-]*\d)(?=[A-Za-z0-9_\-]*[A-Za-z])[A-Za-z0-9_\-]{20,}\b/g, "[redacted]")
    .replace(/\b[A-Za-z0-9_\-]{40,}\b/g, "[redacted]")
    .trim();
  if (!cleaned) return undefined;
  return cleaned.length > REASON_MAX_LENGTH ? `${cleaned.slice(0, REASON_MAX_LENGTH - 1)}…` : cleaned;
}

/** The first failed log entry of a run, as a short reason. */
export function failureReason(run: TimerRun): string | undefined {
  const failed = run.logs.find((entry) => !entry.ok && !entry.continued);
  return sanitizeReason(failed?.error ?? failed?.output);
}

export function buildLastResult(
  timer: Pick<TimerDefinition, "id" | "name" | "schedule">,
  run: TimerRun,
  ok: boolean,
  finishedAt: string
): TimerLastResult {
  const base = {
    timerId: timer.id,
    timerName: timer.name,
    phase: run.phase,
    runId: run.id,
    result: ok ? ("ok" as const) : ("failed" as const),
    finishedAt,
    oneTime: timer.schedule?.kind === "once",
  };
  if (ok) return base;
  const reason = failureReason(run);
  return reason === undefined ? base : { ...base, reason };
}
