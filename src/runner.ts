import { exec, execFile } from "node:child_process";
import type { AccessLevel } from "./access.js";
import type { CommandPolicy } from "./commands.js";
import type { CheckStep, CommandStep, RunLogEntry, Step, TimerRun, WaitForStep, WaitStep, WaitUntilStep } from "./types.js";

export interface CommandExecResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  // Set when the access policy refused the command before it ran.
  refused?: boolean;
}

// Direct run: the program and args from the command list, with the token env. No shell.
export interface DirectExec {
  argv: string[];
  env: Record<string, string>;
}

export type CommandExecutor = (command: string, signal?: AbortSignal, direct?: DirectExec) => Promise<CommandExecResult>;

// What a run may do: the timer's level, whether its sound steps are approved, and the policy.
export interface RunContext {
  level: AccessLevel;
  soundApproved: boolean;
  policy?: CommandPolicy;
}

export const defaultExecutor: CommandExecutor = (command: string, signal?: AbortSignal, direct?: DirectExec): Promise<CommandExecResult> => {
  return new Promise((resolve, reject) => {
    // Inject common ecosystem CLI PATH / ENV if not set
    const env = {
      ...process.env,
      PIGATEWAY_URL: process.env["PIGATEWAY_URL"] || "http://127.0.0.1:3000",
      PINOTIFY_URL: process.env["PINOTIFY_URL"] || "http://127.0.0.1:3109",
      PITUBE_URL: process.env["PITUBE_URL"] || "http://127.0.0.1:3500",
      PITALLY_URL: process.env["PITALLY_URL"] || "http://127.0.0.1:3107",
      PIPROGRAM_URL: process.env["PIPROGRAM_URL"] || "http://127.0.0.1:3200",
    };

    const done = (error: { code?: unknown } | null, stdout: unknown, stderr: unknown) => {
      const exitCode = error && typeof error.code === "number" ? error.code : error ? 1 : 0;
      resolve({
        exitCode,
        stdout: String(stdout || ""),
        stderr: String(stderr || ""),
      });
    };

    const cp = direct
      ? execFile(direct.argv[0]!, direct.argv.slice(1), { env: { ...env, ...direct.env }, signal }, (error, stdout, stderr) => done(error, stdout, stderr))
      : exec(command, { env, signal }, (error, stdout, stderr) => done(error, stdout, stderr));

    if (signal) {
      signal.addEventListener("abort", () => {
        try {
          cp.kill();
        } catch {}
      });
    }
  });
};

function getNestedValue(obj: unknown, path: string): unknown {
  if (obj == null) return undefined;
  const parts = path.split(".");
  let cur: any = obj;
  for (const part of parts) {
    if (cur == null || typeof cur !== "object") return undefined;
    cur = cur[part];
  }
  return cur;
}

export function evaluateJsonExpression(jsonStr: string, expr: string): boolean {
  let parsed: unknown;
  try {
    parsed = JSON.parse(jsonStr);
  } catch {
    // Try finding JSON object/array within output
    const match = jsonStr.match(/(\{|\[)[\s\S]*(\}|\])/);
    if (!match) return false;
    try {
      parsed = JSON.parse(match[0]);
    } catch {
      return false;
    }
  }

  // Expression forms: "key=value", "key!=value", "key!=null", "key==null", "key" (truthy)
  if (expr.includes("!=")) {
    const [path, expected] = expr.split("!=").map((s) => s.trim());
    if (!path) return false;
    const val = getNestedValue(parsed, path);
    if (expected === "null") return val != null;
    return String(val) !== expected;
  }

  if (expr.includes("=")) {
    const [path, expected] = expr.split("=").map((s) => s.trim());
    if (!path) return false;
    const val = getNestedValue(parsed, path);
    if (expected === "null") return val == null;
    if (expected === "true") return val === true || val === "true";
    if (expected === "false") return val === false || val === "false";
    return String(val) === expected;
  }

  // Simple truthiness check
  const val = getNestedValue(parsed, expr.trim());
  return Boolean(val);
}

export function matchesExpectation(
  result: CommandExecResult,
  expectations: { expect?: string; expectRegex?: string; expectJson?: string; expectExitCode?: number }
): boolean {
  if (expectations.expectExitCode !== undefined && result.exitCode !== expectations.expectExitCode) {
    return false;
  }

  const combinedOutput = `${result.stdout}\n${result.stderr}`;

  if (expectations.expect && !combinedOutput.includes(expectations.expect)) {
    return false;
  }

  if (expectations.expectRegex) {
    const regex = new RegExp(expectations.expectRegex);
    if (!regex.test(combinedOutput)) return false;
  }

  if (expectations.expectJson) {
    if (!evaluateJsonExpression(combinedOutput, expectations.expectJson)) {
      return false;
    }
  }

  return true;
}

export class StepRunner {
  private readonly executor: CommandExecutor;
  private readonly now: () => number;

  constructor(options: { executor?: CommandExecutor; now?: () => number } = {}) {
    this.executor = options.executor ?? defaultExecutor;
    this.now = options.now ?? Date.now;
  }

  // Runs one command. Without a policy, or with enforcement off, this is the shell path as before.
  // With log, a refused command still runs (and a warning is logged). With on, it is refused here.
  private async runCommand(command: string, ctx: RunContext | undefined, signal?: AbortSignal): Promise<CommandExecResult> {
    const policy = ctx?.policy;
    if (!ctx || !policy || policy.mode === "off") return this.executor(command, signal);
    const d = policy.decide(command, { level: ctx.level, soundApproved: ctx.soundApproved });
    if (policy.mode === "log") {
      if (!d.allowed) console.warn(`pitimer access log (not enforced): would refuse "${command}": ${d.reason}`);
      return this.executor(command, signal);
    }
    if (!d.allowed) return { exitCode: 126, stdout: "", stderr: `refused: ${d.reason}`, refused: true };
    return this.executor(command, signal, { argv: d.argv!, env: d.env ?? {} });
  }

  async runStep(step: Step, signal?: AbortSignal, ctx?: RunContext): Promise<RunLogEntry> {
    if (signal?.aborted) {
      throw new Error("Execution cancelled");
    }

    const start = this.now();
    const at = new Date(start).toISOString();

    switch (step.type) {
      case "wait": {
        const dur = (step as WaitStep).durationMs;
        await this.sleep(dur, signal);
        return {
          at,
          stepIndex: 0,
          type: "wait",
          action: `wait ${dur}ms`,
          ok: true,
          durationMs: this.now() - start,
        };
      }

      case "wait-until": {
        const target = (step as WaitUntilStep).targetTime;
        const delayMs = this.computeWaitUntilMs(target);
        if (delayMs > 0) {
          await this.sleep(delayMs, signal);
        }
        return {
          at,
          stepIndex: 0,
          type: "wait-until",
          action: `wait-until ${target}`,
          ok: true,
          durationMs: this.now() - start,
        };
      }

      case "command": {
        const cmd = (step as CommandStep).command;
        const res = await this.runCommand(cmd, ctx, signal);
        const ok = res.exitCode === 0;
        return {
          at,
          stepIndex: 0,
          type: "command",
          action: cmd,
          ok,
          output: res.stdout.trim() || res.stderr.trim(),
          error: ok ? undefined : `Exit code ${res.exitCode}: ${res.stderr.trim() || res.stdout.trim()}`,
          durationMs: this.now() - start,
        };
      }

      case "check": {
        const check = step as CheckStep;
        const res = await this.runCommand(check.command, ctx, signal);
        const matched = matchesExpectation(res, check);

        if (matched) {
          return {
            at,
            stepIndex: 0,
            type: "check",
            action: check.command,
            ok: true,
            output: `Check passed: ${res.stdout.trim() || "OK"}`,
            durationMs: this.now() - start,
          };
        }

        // Mismatch!
        let elseOutput: string | undefined;
        let elseOk = true;
        if (check.elseCommand) {
          const elseRes = await this.runCommand(check.elseCommand, ctx, signal);
          elseOutput = `Else executed: ${elseRes.stdout.trim() || elseRes.stderr.trim()}`;
          elseOk = elseRes.exitCode === 0;
        }

        const isOk = !check.failOnMismatch;
        return {
          at,
          stepIndex: 0,
          type: "check",
          action: `${check.command} (failed expectation)`,
          ok: isOk,
          output: elseOutput || res.stdout.trim(),
          error: isOk ? undefined : `Check failed: ${res.stdout.trim() || res.stderr.trim()}`,
          durationMs: this.now() - start,
        };
      }

      case "wait-for": {
        const wf = step as WaitForStep;
        const deadline = this.now() + wf.timeoutMs;
        let lastOutput = "";

        while (this.now() < deadline) {
          if (signal?.aborted) throw new Error("Execution cancelled");

          const res = await this.runCommand(wf.command, ctx, signal);
          lastOutput = res.stdout.trim() || res.stderr.trim();
          if (res.refused) {
            return {
              at,
              stepIndex: 0,
              type: "wait-for",
              action: `wait-for ${wf.command}`,
              ok: false,
              error: res.stderr,
              durationMs: this.now() - start,
            };
          }

          if (matchesExpectation(res, wf)) {
            return {
              at,
              stepIndex: 0,
              type: "wait-for",
              action: `wait-for ${wf.command}`,
              ok: true,
              output: `Matched expectation: ${lastOutput}`,
              durationMs: this.now() - start,
            };
          }

          const remaining = deadline - this.now();
          if (remaining <= 0) break;
          const sleepTime = Math.min(wf.intervalMs, remaining);
          await this.sleep(sleepTime, signal);
        }

        // Timed out
        const timedOutOk = wf.onTimeout === "continue";
        return {
          at,
          stepIndex: 0,
          type: "wait-for",
          action: `wait-for ${wf.command} (timed out after ${wf.timeoutMs}ms)`,
          ok: timedOutOk,
          output: lastOutput,
          error: timedOutOk ? undefined : `Timed out waiting for expectation: ${lastOutput}`,
          durationMs: this.now() - start,
        };
      }
    }
  }

  async runSequence(
    steps: Step[],
    runRecord: TimerRun,
    signal?: AbortSignal,
    onStepLogged?: (entry: RunLogEntry) => void,
    ctx?: RunContext
  ): Promise<boolean> {
    for (let i = 0; i < steps.length; i++) {
      if (signal?.aborted) {
        runRecord.status = "cancelled";
        return false;
      }

      const step = steps[i]!;
      let logEntry: RunLogEntry;
      try {
        logEntry = await this.runStep(step, signal, ctx);
        logEntry.stepIndex = i;
      } catch (err: unknown) {
        if (signal?.aborted) {
          runRecord.status = "cancelled";
          return false;
        }
        logEntry = {
          at: new Date(this.now()).toISOString(),
          stepIndex: i,
          type: step.type,
          action: step.raw,
          ok: false,
          error: err instanceof Error ? err.message : String(err),
          durationMs: 0,
        };
      }

      // A failed step with onError "continue" is logged as failed and the phase keeps going.
      // Only a failed "fail" step ends the phase and sets the run status to "failed".
      if (!logEntry.ok && step.onError === "continue") {
        logEntry.continued = true;
      }

      runRecord.logs.push(logEntry);
      onStepLogged?.(logEntry);

      if (!logEntry.ok && !logEntry.continued) {
        runRecord.status = "failed";
        return false;
      }
    }

    runRecord.status = "completed";
    return true;
  }

  private sleep(ms: number, signal?: AbortSignal): Promise<void> {
    return new Promise((resolve, reject) => {
      if (signal?.aborted) return reject(new Error("Execution cancelled"));
      const timer = setTimeout(() => {
        resolve();
      }, ms);

      if (signal) {
        signal.addEventListener("abort", () => {
          clearTimeout(timer);
          reject(new Error("Execution cancelled"));
        });
      }
    });
  }

  private computeWaitUntilMs(targetTime: string): number {
    const now = new Date(this.now());
    if (targetTime.includes("T")) {
      const targetDate = new Date(targetTime);
      return Math.max(0, targetDate.getTime() - now.getTime());
    }

    // HH:MM[:SS]
    const [h, m, s] = targetTime.split(":").map(Number);
    const targetDate = new Date(now);
    targetDate.setHours(h || 0, m || 0, s || 0, 0);

    let diff = targetDate.getTime() - now.getTime();
    if (diff < 0) {
      // Next day
      targetDate.setDate(targetDate.getDate() + 1);
      diff = targetDate.getTime() - now.getTime();
    }
    return Math.max(0, diff);
  }
}
