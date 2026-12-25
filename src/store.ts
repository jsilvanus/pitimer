import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { TimerLastResult } from "./last-results.js";
import type { MuteMode, MuteState, TimerDefinition, TimerRun } from "./types.js";

export interface StoreOptions {
  dataDir?: string | null;
  now?: () => number;
}

export function lastResultKey(timerId: string, phase: string): string {
  return `${timerId}\u0000${phase}`;
}

export class TimerStore {
  private readonly dataDir: string | null;
  private readonly now: () => number;
  private readonly timers = new Map<string, TimerDefinition>();
  private readonly runs: TimerRun[] = [];
  /** Latest run result per timer and phase. Keyed by timerId + phase. */
  private readonly lastResults = new Map<string, TimerLastResult>();
  private muteState: MuteState = { mode: "active", mutedUntil: null };

  constructor(options: StoreOptions = {}) {
    this.dataDir = options.dataDir !== undefined ? options.dataDir : "./data";
    this.now = options.now ?? Date.now;
    this.init();
  }

  private init(): void {
    if (!this.dataDir) return;
    try {
      if (!existsSync(this.dataDir)) {
        mkdirSync(this.dataDir, { recursive: true });
      }

      const timersFile = join(this.dataDir, "timers.json");
      if (existsSync(timersFile)) {
        const raw = readFileSync(timersFile, "utf8");
        const list = JSON.parse(raw) as TimerDefinition[];
        for (const t of list) this.timers.set(t.id, t);
      }

      const muteFile = join(this.dataDir, "mute.json");
      if (existsSync(muteFile)) {
        const raw = readFileSync(muteFile, "utf8");
        this.muteState = JSON.parse(raw);
      }

      const lastFile = join(this.dataDir, "last-results.json");
      if (existsSync(lastFile)) {
        const list = JSON.parse(readFileSync(lastFile, "utf8")) as TimerLastResult[];
        for (const r of list) this.lastResults.set(lastResultKey(r.timerId, r.phase), r);
      }

      const runsFile = join(this.dataDir, "runs.json");
      if (existsSync(runsFile)) {
        const raw = readFileSync(runsFile, "utf8");
        const list = JSON.parse(raw) as TimerRun[];
        this.runs.push(...list.slice(-200));
      }
    } catch (err) {
      console.error("TimerStore load warning:", err);
    }
  }

  private persistTimers(): void {
    if (!this.dataDir) return;
    try {
      const file = join(this.dataDir, "timers.json");
      writeFileSync(file, JSON.stringify(Array.from(this.timers.values()), null, 2), "utf8");
    } catch (err) {
      console.error("TimerStore persist timers error:", err);
    }
  }

  private persistMute(): void {
    if (!this.dataDir) return;
    try {
      const file = join(this.dataDir, "mute.json");
      writeFileSync(file, JSON.stringify(this.muteState, null, 2), "utf8");
    } catch (err) {
      console.error("TimerStore persist mute error:", err);
    }
  }

  private persistRuns(): void {
    if (!this.dataDir) return;
    try {
      const file = join(this.dataDir, "runs.json");
      writeFileSync(file, JSON.stringify(this.runs.slice(-200), null, 2), "utf8");
    } catch (err) {
      console.error("TimerStore persist runs error:", err);
    }
  }

  listTimers(): TimerDefinition[] {
    return Array.from(this.timers.values());
  }

  getTimer(id: string): TimerDefinition | undefined {
    return this.timers.get(id);
  }

  saveTimer(timer: TimerDefinition): TimerDefinition {
    this.timers.set(timer.id, timer);
    this.persistTimers();
    return timer;
  }

  deleteTimer(id: string): boolean {
    const deleted = this.timers.delete(id);
    if (deleted) this.persistTimers();
    return deleted;
  }

  muteTimer(id: string, mutedUntil: string | null, disable = false): TimerDefinition | null {
    const timer = this.timers.get(id);
    if (!timer) return null;
    if (disable) {
      timer.enabled = false;
      timer.mutedUntil = null;
    } else {
      timer.mutedUntil = mutedUntil;
    }
    this.persistTimers();
    return timer;
  }

  unmuteTimer(id: string): TimerDefinition | null {
    const timer = this.timers.get(id);
    if (!timer) return null;
    timer.enabled = true;
    timer.mutedUntil = null;
    this.persistTimers();
    return timer;
  }

  getMuteState(): MuteState {
    // Check if mutedUntil expired
    if (this.muteState.mode === "muted" && this.muteState.mutedUntil) {
      const until = new Date(this.muteState.mutedUntil).getTime();
      if (this.now() >= until) {
        this.muteState = { mode: "active", mutedUntil: null };
        this.persistMute();
      }
    }
    return { ...this.muteState };
  }

  setMute(mode: MuteMode, mutedUntil?: string | null, reason?: string): MuteState {
    this.muteState = {
      mode,
      mutedUntil: mutedUntil ?? null,
      reason,
    };
    this.persistMute();
    return { ...this.muteState };
  }

  unmute(): MuteState {
    this.muteState = { mode: "active", mutedUntil: null };
    this.persistMute();
    return { ...this.muteState };
  }

  recordRun(run: TimerRun): void {
    const idx = this.runs.findIndex((r) => r.id === run.id);
    if (idx >= 0) {
      this.runs[idx] = run;
    } else {
      this.runs.push(run);
      if (this.runs.length > 200) this.runs.shift();
    }
    this.persistRuns();
  }

  /** Keeps the latest run's result per timer and phase, so a state survives a restart. */
  recordLastResult(result: TimerLastResult): void {
    this.lastResults.set(lastResultKey(result.timerId, result.phase), result);
    this.persistLastResults();
  }

  listLastResults(): TimerLastResult[] {
    return Array.from(this.lastResults.values());
  }

  private persistLastResults(): void {
    if (!this.dataDir) return;
    try {
      const file = join(this.dataDir, "last-results.json");
      writeFileSync(file, JSON.stringify(this.listLastResults(), null, 2), "utf8");
    } catch (err) {
      console.error("TimerStore persist last results error:", err);
    }
  }

  listRuns(limit = 50): TimerRun[] {
    return this.runs.slice(-limit).reverse();
  }

  getRun(id: string): TimerRun | undefined {
    return this.runs.find((r) => r.id === id);
  }
}
