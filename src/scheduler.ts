import type { CommandStep } from "./types.js";
import { buildLastResult } from "./last-results.js";
import { soundApprovalValid, CommandPolicy, DEFAULT_COMMANDS } from "./commands.js";
import { StepRunner, type RunContext } from "./runner.js";
import { TimerStore } from "./store.js";
import type {
  TimerSchedule,
  MuteState,
  RunLogEntry,
  Step,
  TimerDefinition,
  TimerRun,
  TimerStatusSummary,
} from "./types.js";

export interface SchedulerOptions {
  store: TimerStore;
  runner?: StepRunner;
  policy?: CommandPolicy;
  tickIntervalMs?: number;
  now?: () => number;
  onEvent?: (event: { type: string; data: unknown }) => void;
}

export interface ScheduledTrigger {
  timerId: string;
  timerName: string;
  phase: string;
  fireAt: string;
  fireTimeMs: number;
  steps: Step[];
}

export class TimerScheduler {
  private readonly store: TimerStore;
  private readonly runner: StepRunner;
  private readonly now: () => number;
  private readonly tickIntervalMs: number;
  private readonly onEvent?: (event: { type: string; data: unknown }) => void;
  private readonly policy: CommandPolicy;
  private timer: NodeJS.Timeout | null = null;
  private readonly activeAbortControllers = new Map<string, AbortController>();
  // Key format: `${timerId}:${phase}:${occurrenceDateString}`
  private readonly firedTriggers = new Set<string>();

  constructor(options: SchedulerOptions) {
    this.store = options.store;
    this.now = options.now ?? Date.now;
    this.runner = options.runner ?? new StepRunner({ now: this.now });
    this.tickIntervalMs = options.tickIntervalMs ?? 1000;
    this.onEvent = options.onEvent;
    this.policy = options.policy ?? new CommandPolicy({ mode: "off", entries: DEFAULT_COMMANDS });
  }

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      void this.tick().catch((err) => {
        console.error("TimerScheduler tick error:", err);
      });
    }, this.tickIntervalMs);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    // Cancel all active runs
    for (const ctrl of this.activeAbortControllers.values()) {
      ctrl.abort();
    }
    this.activeAbortControllers.clear();
  }

  getStatusSummary(): TimerStatusSummary {
    const mute = this.store.getMuteState();
    const nowMs = this.now();
    let remainingMuteMs: number | null = null;
    if (mute.mode === "muted" && mute.mutedUntil) {
      const until = new Date(mute.mutedUntil).getTime();
      remainingMuteMs = Math.max(0, until - nowMs);
    }

    const timers = this.store.listTimers();
    const activeTimers = timers.filter((t) => t.enabled);
    const next = this.computeNextTrigger();

    return {
      service: "pitimer",
      mode: process.env["PITIMER_MODE"] || "production",
      mute,
      remainingMuteMs,
      timersCount: timers.length,
      activeTimersCount: activeTimers.length,
      activeRunsCount: this.activeAbortControllers.size,
      nextScheduled: next
        ? {
            timerId: next.timerId,
            timerName: next.timerName,
            phase: next.phase,
            fireAt: next.fireAt,
          }
        : null,
    };
  }

  async setMute(
    durationStr?: string,
    untilIso?: string,
    reason?: string,
    abortRunning = false
  ): Promise<MuteState> {
    const nowMs = this.now();
    let mode: MuteState["mode"] = "muted";
    let mutedUntil: string | null = null;

    if (durationStr === "permanent" || durationStr === "disabled") {
      mode = "disabled";
      mutedUntil = null;
    } else if (untilIso) {
      mode = "muted";
      mutedUntil = new Date(untilIso).toISOString();
    } else if (durationStr) {
      const dur = durationStr.toLowerCase().trim();
      let ms = 0;
      if (dur === "8h") ms = 8 * 3600 * 1000;
      else if (dur === "24h" || dur === "1d") ms = 24 * 3600 * 1000;
      else if (dur === "7d" || dur === "1w" || dur === "week") ms = 7 * 24 * 3600 * 1000;
      else if (dur.endsWith("h")) ms = (Number.parseFloat(dur.slice(0, -1)) || 0) * 3600 * 1000;
      else if (dur.endsWith("m")) ms = (Number.parseFloat(dur.slice(0, -1)) || 0) * 60 * 1000;
      else ms = (Number.parseFloat(dur) || 0) * 1000;

      mutedUntil = new Date(nowMs + ms).toISOString();
    } else {
      // Default mute: 8 hours
      mutedUntil = new Date(nowMs + 8 * 3600 * 1000).toISOString();
    }

    if (abortRunning) {
      for (const ctrl of this.activeAbortControllers.values()) {
        ctrl.abort();
      }
      this.activeAbortControllers.clear();
    }

    const res = this.store.setMute(mode, mutedUntil, reason);
    this.emitEvent("mute-change", res);
    return res;
  }

  unmute(): MuteState {
    const res = this.store.unmute();
    this.emitEvent("mute-change", res);
    return res;
  }

  isTimerMuted(timer: TimerDefinition, nowMs = this.now()): boolean {
    if (!timer.enabled) return true;
    if (timer.mutedUntil) {
      const until = new Date(timer.mutedUntil).getTime();
      if (nowMs < until) return true;
    }
    return false;
  }

  async muteTimer(
    id: string,
    durationStr?: string,
    untilIso?: string,
    abortRunning = false
  ): Promise<TimerDefinition | null> {
    const nowMs = this.now();
    let disable = false;
    let mutedUntil: string | null = null;

    if (durationStr === "permanent" || durationStr === "disabled") {
      disable = true;
      mutedUntil = null;
    } else if (untilIso) {
      mutedUntil = new Date(untilIso).toISOString();
    } else if (durationStr) {
      const dur = durationStr.toLowerCase().trim();
      let ms = 0;
      if (dur === "1h") ms = 1 * 3600 * 1000;
      else if (dur === "8h") ms = 8 * 3600 * 1000;
      else if (dur === "24h" || dur === "1d") ms = 24 * 3600 * 1000;
      else if (dur === "7d" || dur === "1w" || dur === "week") ms = 7 * 24 * 3600 * 1000;
      else if (dur.endsWith("h")) ms = (Number.parseFloat(dur.slice(0, -1)) || 0) * 3600 * 1000;
      else if (dur.endsWith("m")) ms = (Number.parseFloat(dur.slice(0, -1)) || 0) * 60 * 1000;
      else ms = (Number.parseFloat(dur) || 0) * 1000;

      mutedUntil = new Date(nowMs + ms).toISOString();
    } else {
      // Default per-timer snooze: 1 hour
      mutedUntil = new Date(nowMs + 1 * 3600 * 1000).toISOString();
    }

    if (abortRunning) {
      for (const [k, ctrl] of this.activeAbortControllers.entries()) {
        if (k.startsWith(`${id}:`)) {
          ctrl.abort();
          this.activeAbortControllers.delete(k);
        }
      }
    }

    const res = this.store.muteTimer(id, mutedUntil, disable);
    if (res) this.emitEvent("timer-mute", { timerId: id, mutedUntil: res.mutedUntil, enabled: res.enabled });
    return res;
  }

  unmuteTimer(id: string): TimerDefinition | null {
    const res = this.store.unmuteTimer(id);
    if (res) this.emitEvent("timer-mute", { timerId: id, mutedUntil: null, enabled: true });
    return res;
  }

  computeNextTrigger(fromTimeMs = this.now()): ScheduledTrigger | null {
    const timers = this.store.listTimers().filter((t) => !this.isTimerMuted(t, fromTimeMs));
    const triggers: ScheduledTrigger[] = [];

    for (const timer of timers) {
      const occ = this.computeNextOccurrence(timer, fromTimeMs);
      if (!occ) continue;

      // 1. Warnings
      for (const w of timer.warnings) {
        const warnMs = occ.startMs - w.offsetMinutes * 60 * 1000;
        if (warnMs >= fromTimeMs - 30000) {
          triggers.push({
            timerId: timer.id,
            timerName: timer.name,
            phase: `warning:${w.offsetMinutes}`,
            fireAt: new Date(warnMs).toISOString(),
            fireTimeMs: warnMs,
            steps: w.steps,
          });
        }
      }

      // 2. Start
      if (occ.startMs >= fromTimeMs - 30000) {
        triggers.push({
          timerId: timer.id,
          timerName: timer.name,
          phase: "onStart",
          fireAt: new Date(occ.startMs).toISOString(),
          fireTimeMs: occ.startMs,
          steps: timer.onStart,
        });
      }

      // 3. End
      if (occ.endMs && occ.endMs >= fromTimeMs - 30000) {
        triggers.push({
          timerId: timer.id,
          timerName: timer.name,
          phase: "onEnd",
          fireAt: new Date(occ.endMs).toISOString(),
          fireTimeMs: occ.endMs,
          steps: timer.onEnd,
        });
      }
    }

    if (triggers.length === 0) return null;
    triggers.sort((a, b) => a.fireTimeMs - b.fireTimeMs);
    return triggers[0] ?? null;
  }

  computeNextOccurrence(
    timer: TimerDefinition,
    fromTimeMs = this.now()
  ): { startMs: number; endMs?: number; dateKey: string; key: string } | null {
    const sched = timer.schedule;
    const fromDate = new Date(fromTimeMs);

    if (sched.kind === "once") {
      const startMs = new Date(sched.startAt).getTime();
      const endMs = sched.endAt ? new Date(sched.endAt).getTime() : undefined;
      const dateKey = new Date(startMs).toISOString().split("T")[0]!;
      return { startMs, endMs, dateKey, key: dateKey };
    }

    if (sched.everyMinutes && sched.everyMinutes > 0) {
      return this.nextRepeatingOccurrence(sched, fromTimeMs);
    }

    // Recurring: "HH:MM[:SS]" on daysOfWeek or every day
    const [h, m, s] = sched.startAt.split(":").map(Number);
    const dayNames = ["SUN", "MON", "TUE", "WED", "THU", "FRI", "SAT"];

    // Search ahead up to 14 days
    for (let dayOffset = 0; dayOffset < 14; dayOffset++) {
      const candidate = new Date(fromTimeMs);
      candidate.setDate(candidate.getDate() + dayOffset);
      candidate.setHours(h || 0, m || 0, s || 0, 0);

      const dayName = dayNames[candidate.getDay()]!;
      if (sched.daysOfWeek && sched.daysOfWeek.length > 0 && !sched.daysOfWeek.includes(dayName)) {
        continue;
      }

      const startMs = candidate.getTime();
      let endMs: number | undefined;

      if (sched.endAt) {
        if (sched.endAt.includes(":")) {
          const [eh, em, es] = sched.endAt.split(":").map(Number);
          const endCand = new Date(candidate);
          endCand.setHours(eh || 0, em || 0, es || 0, 0);
          if (endCand.getTime() < startMs) {
            endCand.setDate(endCand.getDate() + 1);
          }
          endMs = endCand.getTime();
        } else {
          // Duration in seconds or ms
          endMs = startMs + (Number.parseFloat(sched.endAt) || 3600) * 1000;
        }
      }

      // If occurrence hasn't ended yet (or start is in future)
      const isPast = endMs ? endMs < fromTimeMs : startMs < fromTimeMs - 60000;
      if (!isPast) {
        const dateKey = candidate.toISOString().split("T")[0]!;
        return { startMs, endMs, dateKey, key: dateKey };
      }
    }

    return null;
  }

  /**
   * Next occurrence of a repeating recurring timer: startAt, startAt + every, ... up to endAt
   * (or the next startAt when there is no endAt). Searched over today and the next day.
   * Returned `key` is per occurrence, so each one runs once.
   */
  private nextRepeatingOccurrence(
    sched: TimerSchedule,
    fromTimeMs: number
  ): { startMs: number; endMs?: number; dateKey: string; key: string } | null {
    const dayNames = ["SUN", "MON", "TUE", "WED", "THU", "FRI", "SAT"];
    const [h, m, s] = sched.startAt.split(":").map(Number);
    const stepMs = sched.everyMinutes! * 60_000;
    for (let dayOffset = 0; dayOffset < 14; dayOffset++) {
      const day = new Date(fromTimeMs);
      day.setDate(day.getDate() + dayOffset);
      day.setHours(h || 0, m || 0, s || 0, 0);
      if (sched.daysOfWeek && sched.daysOfWeek.length > 0 && !sched.daysOfWeek.includes(dayNames[day.getDay()]!)) continue;
      const windowStart = day.getTime();
      let windowEnd = windowStart + 24 * 3_600_000;
      if (sched.endAt && sched.endAt.includes(":")) {
        const [eh, em, es] = sched.endAt.split(":").map(Number);
        const end = new Date(day);
        end.setHours(eh || 0, em || 0, es || 0, 0);
        if (end.getTime() <= windowStart) end.setDate(end.getDate() + 1);
        windowEnd = end.getTime();
      }
      for (let t = windowStart; t <= windowEnd; t += stepMs) {
        if (t >= fromTimeMs - 30_000) {
          const dateKey = new Date(t).toISOString().split("T")[0]!;
          return { startMs: t, dateKey, key: String(t) };
        }
      }
    }
    return null;
  }

  async tick(): Promise<void> {
    const mute = this.store.getMuteState();
    if (mute.mode === "disabled" || mute.mode === "muted") {
      return;
    }

    const nowMs = this.now();
    const timers = this.store.listTimers().filter((t) => !this.isTimerMuted(t, nowMs));

    for (const timer of timers) {
      const occ = this.computeNextOccurrence(timer, nowMs);
      if (!occ) continue;

      // 1. Warnings
      for (const w of timer.warnings) {
        const warnMs = occ.startMs - w.offsetMinutes * 60 * 1000;
        const key = `${timer.id}:warning:${w.offsetMinutes}:${occ.key}`;

        // Fire if within 30 seconds of target and not fired yet
        if (!this.firedTriggers.has(key) && Math.abs(nowMs - warnMs) <= 30000 && nowMs >= warnMs) {
          this.firedTriggers.add(key);
          void this.executePhase(timer, `warning:${w.offsetMinutes}`, w.steps);
        }
      }

      // 2. onStart
      const startKey = `${timer.id}:onStart:${occ.key}`;
      if (!this.firedTriggers.has(startKey) && Math.abs(nowMs - occ.startMs) <= 30000 && nowMs >= occ.startMs) {
        this.firedTriggers.add(startKey);
        void this.executePhase(timer, "onStart", timer.onStart);
      }

      // 3. onEnd
      if (occ.endMs) {
        const endKey = `${timer.id}:onEnd:${occ.key}`;
        if (!this.firedTriggers.has(endKey) && Math.abs(nowMs - occ.endMs) <= 30000 && nowMs >= occ.endMs) {
          this.firedTriggers.add(endKey);
          void this.executePhase(timer, "onEnd", timer.onEnd);
        }
      }
    }

    // Clean up firedTriggers older than 48 hours to avoid memory leaks
    if (this.firedTriggers.size > 2000) {
      this.firedTriggers.clear();
    }
  }

  async executePhase(
    timer: TimerDefinition,
    phase: string,
    steps: Step[]
  ): Promise<TimerRun> {
    const runId = `run-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    const runRecord: TimerRun = {
      id: runId,
      timerId: timer.id,
      timerName: timer.name,
      phase,
      status: "running",
      startedAt: new Date(this.now()).toISOString(),
      logs: [],
    };

    const runCtx: RunContext = {
      level: timer.level ?? "operate",
      soundApproved: soundApprovalValid(timer, timer.soundApproval, this.policy),
      policy: this.policy,
    };

    const abortController = new AbortController();
    this.activeAbortControllers.set(runId, abortController);
    this.store.recordRun(runRecord);
    this.emitEvent("run-start", runRecord);

    let outcome: boolean | undefined;
    let abortedRun = false;
    try {
      const ok = await this.runner.runSequence(
        steps,
        runRecord,
        abortController.signal,
        (entry) => {
          this.emitEvent("run-log", { runId, entry });
        },
        runCtx
      );

      // Only a phase set to "fail" (the default) hands a failure to @on-failure.
      // Warning stages have no phase-level setting, so they always count as "fail".
      outcome = ok;
      abortedRun = abortController.signal.aborted;
      const phaseOnError =
        phase === "onStart" ? timer.onStartError : phase === "onEnd" ? timer.onEndError : undefined;
      const failureRoutesToOnFailure = phaseOnError !== "continue";

      if (
        !ok &&
        failureRoutesToOnFailure &&
        timer.onFailure &&
        timer.onFailure.length > 0 &&
        !abortController.signal.aborted
      ) {
        // Execute failure fallback steps. {{timer}}, {{phase}}, {{startedAt}} and {{error}} are
        // filled from the failed step, so an email can say what failed and why.
        this.emitEvent("run-failure-handler", { runId, timerId: timer.id });
        const failed = [...runRecord.logs].reverse().find((e) => !e.ok);
        const failureSteps = fillFailureSteps(timer.onFailure, {
          timer: timer.name,
          phase,
          startedAt: runRecord.startedAt,
          error: failed?.error ?? failed?.output ?? "",
        });
        await this.runner.runSequence(
          failureSteps,
          runRecord,
          abortController.signal,
          (entry) => {
            this.emitEvent("run-log", { runId, entry });
          },
          runCtx
        );
      }
    } finally {
      runRecord.finishedAt = new Date(this.now()).toISOString();
      this.activeAbortControllers.delete(runId);
      this.store.recordRun(runRecord);
      this.emitEvent("run-complete", runRecord);
    }

    // A cancelled run says nothing about the timer's health, so it is not recorded as a result.
    if (outcome !== undefined && !abortedRun) {
      this.store.recordLastResult(buildLastResult(timer, runRecord, outcome, runRecord.finishedAt!));
    }

    return runRecord;
  }

  cancelRun(runId: string): boolean {
    const ctrl = this.activeAbortControllers.get(runId);
    if (!ctrl) return false;
    ctrl.abort();
    this.activeAbortControllers.delete(runId);

    const run = this.store.getRun(runId);
    if (run) {
      run.status = "cancelled";
      run.finishedAt = new Date(this.now()).toISOString();
      this.store.recordRun(run);
      this.emitEvent("run-complete", run);
    }
    return true;
  }

  private emitEvent(type: string, data: unknown): void {
    try {
      this.onEvent?.({ type, data });
    } catch (err) {
      console.error("Scheduler event error:", err);
    }
  }
}

export interface FailureContext {
  timer: string;
  phase: string;
  startedAt: string;
  error: string;
}

/**
 * Fills {{timer}}, {{phase}}, {{startedAt}} and {{error}} in the command steps of @on-failure.
 * The error is put on one line and its double quotes become single quotes, so it stays one
 * argument of `pinotify "..."`. Long errors are cut at 600 characters.
 */
export function fillFailureSteps(steps: Step[], ctx: FailureContext): Step[] {
  const oneLine = ctx.error.replace(/\s+/g, " ").replace(/"/g, "'").trim().slice(0, 600);
  const values: Record<string, string> = {
    timer: ctx.timer.replace(/"/g, "'"),
    phase: ctx.phase,
    startedAt: ctx.startedAt,
    error: oneLine || "no error text",
  };
  const fill = (text: string) => text.replace(/\{\{(timer|phase|startedAt|error)\}\}/g, (_m, key: string) => values[key]!);
  return steps.map((step) =>
    step.type === "command" ? { ...step, command: fill((step as CommandStep).command), raw: fill(step.raw) } : step
  );
}
