import type { AccessLevel } from "./access.js";

export type StepType = "command" | "wait" | "wait-until" | "wait-for" | "check";

// "fail" (default): a failing step ends its phase.
// "continue": a failing step is logged as failed and the phase keeps going.
export type OnErrorMode = "fail" | "continue";

export interface BaseStep {
  type: StepType;
  raw: string;
  onError: OnErrorMode;
}

export interface CommandStep extends BaseStep {
  type: "command";
  command: string;
}

export interface WaitStep extends BaseStep {
  type: "wait";
  durationMs: number;
}

export interface WaitUntilStep extends BaseStep {
  type: "wait-until";
  targetTime: string; // "HH:MM[:SS]" or ISO
}

export interface WaitForStep extends BaseStep {
  type: "wait-for";
  command: string;
  expect?: string;
  expectRegex?: string;
  expectJson?: string; // "key=value" or "key!=null" or "key"
  expectExitCode?: number;
  timeoutMs: number;
  intervalMs: number;
  onTimeout: "fail" | "continue";
}

export interface CheckStep extends BaseStep {
  type: "check";
  command: string;
  expect?: string;
  expectRegex?: string;
  expectJson?: string;
  expectExitCode?: number;
  elseCommand?: string;
  failOnMismatch: boolean;
}

export type Step = CommandStep | WaitStep | WaitUntilStep | WaitForStep | CheckStep;

export interface WarningStage {
  offsetMinutes: number; // e.g. 30, 15, 5
  steps: Step[];
}

export interface TimerSchedule {
  kind: "once" | "recurring";
  startAt: string; // e.g. "10:00" or ISO "2026-11-29T10:00:00"
  endAt?: string;  // e.g. "11:30" or ISO
  daysOfWeek?: string[]; // ["SUN"], ["MON", "WED"], etc.
  /** Repeat every N minutes between startAt and endAt (the window). Each occurrence runs @on-start once. */
  everyMinutes?: number;
  timezone?: string;
}

export interface TimerDefinition {
  id: string;
  name: string;
  description?: string;
  enabled: boolean;
  mutedUntil?: string | null;
  schedule: TimerSchedule;
  warnings: WarningStage[];
  onStart: Step[];
  onEnd: Step[];
  // Phase-level onError: "fail" (default) sends a failed phase to @on-failure;
  // "continue" never does. Independent of wait-for --on-timeout.
  onStartError?: OnErrorMode;
  onEndError?: OnErrorMode;
  onFailure?: Step[];
  rawScript?: string;
  // Who saved the timer (Tunnus sub, or the key's level when no person is named).
  owner?: string;
  // The level the timer runs at. Each step must be allowed at this level. Timers without one run at operate.
  level?: AccessLevel;
  soundApproval?: SoundApproval;
}

export interface SoundApproval {
  fingerprint: string;
  confirmedBy: string[];
  at: string;
}

export type MuteMode = "active" | "muted" | "disabled";

export interface MuteState {
  mode: MuteMode;
  mutedUntil: string | null; // ISO timestamp
  reason?: string;
}

export type RunStatus = "running" | "completed" | "failed" | "cancelled";

export interface RunLogEntry {
  at: string;
  stepIndex: number;
  type: StepType;
  action: string;
  ok: boolean;
  // true when the step failed but its onError was "continue", so the phase kept going
  continued?: boolean;
  output?: string;
  error?: string;
  durationMs: number;
}

export interface TimerRun {
  id: string;
  timerId: string;
  timerName: string;
  phase: string; // "warning:30", "onStart", "onEnd", "manual"
  status: RunStatus;
  startedAt: string;
  finishedAt?: string;
  logs: RunLogEntry[];
}

export interface TimerLastResultSummary {
  timerId: string;
  timerName: string;
  phase: string;
  runId: string;
  result: "ok" | "failed";
  finishedAt: string;
  reason?: string;
  oneTime: boolean;
}

export interface TimerStatusSummary {
  service: "pitimer";
  mode: string;
  mute: MuteState;
  remainingMuteMs: number | null;
  timersCount: number;
  activeTimersCount: number;
  activeRunsCount: number;
  nextScheduled?: {
    timerId: string;
    timerName: string;
    phase: string;
    fireAt: string;
  } | null;
}
