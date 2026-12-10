import type {
  CheckStep,
  CommandStep,
  Step,
  TimerDefinition,
  TimerSchedule,
  WaitForStep,
  WaitStep,
  WaitUntilStep,
  WarningStage,
} from "./types.js";

function parseDuration(val: string): number {
  val = val.trim().toLowerCase();
  if (val.endsWith("ms")) return Number.parseInt(val.slice(0, -2), 10) || 0;
  if (val.endsWith("s")) return (Number.parseFloat(val.slice(0, -1)) || 0) * 1000;
  if (val.endsWith("m")) return (Number.parseFloat(val.slice(0, -1)) || 0) * 60 * 1000;
  if (val.endsWith("h")) return (Number.parseFloat(val.slice(0, -1)) || 0) * 3600 * 1000;
  const num = Number.parseFloat(val);
  return Number.isFinite(num) ? num * 1000 : 0;
}

export function parseStepLine(line: string): Step | null {
  const trimmed = line.trim();
  if (!trimmed || trimmed.startsWith("#") || trimmed.startsWith("//")) return null;

  if (trimmed.startsWith("wait-until ")) {
    const targetTime = trimmed.slice("wait-until ".length).trim();
    return {
      type: "wait-until",
      raw: trimmed,
      targetTime,
    } as WaitUntilStep;
  }

  if (trimmed.startsWith("wait ")) {
    const rawDur = trimmed.slice("wait ".length).trim();
    return {
      type: "wait",
      raw: trimmed,
      durationMs: parseDuration(rawDur),
    } as WaitStep;
  }

  if (trimmed.startsWith("wait-for ")) {
    const rest = trimmed.slice("wait-for ".length).trim();
    // Parse flags out: --expect, --expect-regex, --expect-json, --expect-exit, --timeout, --interval, --on-timeout
    let command = rest;
    let expect: string | undefined;
    let expectRegex: string | undefined;
    let expectJson: string | undefined;
    let expectExitCode: number | undefined;
    let timeoutMs = 60000;
    let intervalMs = 5000;
    let onTimeout: "fail" | "continue" = "fail";

    // Split args while preserving quoted strings
    const matchTokens = rest.match(/(?:[^\s"']+|"[^"]*"|'[^']*')+/g) || [];
    const cmdTokens: string[] = [];

    for (let i = 0; i < matchTokens.length; i++) {
      const token = matchTokens[i]!;
      const cleanToken = token.startsWith('"') && token.endsWith('"')
        ? token.slice(1, -1)
        : token.startsWith("'") && token.endsWith("'")
        ? token.slice(1, -1)
        : token;

      if (token === "--expect" && i + 1 < matchTokens.length) {
        expect = unquote(matchTokens[++i]!);
      } else if (token === "--expect-regex" && i + 1 < matchTokens.length) {
        expectRegex = unquote(matchTokens[++i]!);
      } else if (token === "--expect-json" && i + 1 < matchTokens.length) {
        expectJson = unquote(matchTokens[++i]!);
      } else if (token === "--expect-exit" && i + 1 < matchTokens.length) {
        expectExitCode = Number.parseInt(unquote(matchTokens[++i]!), 10);
      } else if (token === "--timeout" && i + 1 < matchTokens.length) {
        timeoutMs = parseDuration(unquote(matchTokens[++i]!));
      } else if (token === "--interval" && i + 1 < matchTokens.length) {
        intervalMs = parseDuration(unquote(matchTokens[++i]!));
      } else if (token === "--on-timeout" && i + 1 < matchTokens.length) {
        const ot = unquote(matchTokens[++i]!).toLowerCase();
        onTimeout = ot === "continue" ? "continue" : "fail";
      } else {
        cmdTokens.push(token);
      }
    }

    command = cmdTokens.join(" ");

    return {
      type: "wait-for",
      raw: trimmed,
      command,
      expect,
      expectRegex,
      expectJson,
      expectExitCode,
      timeoutMs,
      intervalMs,
      onTimeout,
    } as WaitForStep;
  }

  if (trimmed.startsWith("check ")) {
    const rest = trimmed.slice("check ".length).trim();
    const matchTokens = rest.match(/(?:[^\s"']+|"[^"]*"|'[^']*')+/g) || [];
    const cmdTokens: string[] = [];
    const elseTokens: string[] = [];
    let inElse = false;
    let expect: string | undefined;
    let expectRegex: string | undefined;
    let expectJson: string | undefined;
    let expectExitCode: number | undefined;

    for (let i = 0; i < matchTokens.length; i++) {
      const token = matchTokens[i]!;
      if (token === "--else") {
        inElse = true;
        continue;
      }

      if (inElse) {
        elseTokens.push(token);
        continue;
      }

      if (token === "--expect" && i + 1 < matchTokens.length) {
        expect = unquote(matchTokens[++i]!);
      } else if (token === "--expect-regex" && i + 1 < matchTokens.length) {
        expectRegex = unquote(matchTokens[++i]!);
      } else if (token === "--expect-json" && i + 1 < matchTokens.length) {
        expectJson = unquote(matchTokens[++i]!);
      } else if (token === "--expect-exit" && i + 1 < matchTokens.length) {
        expectExitCode = Number.parseInt(unquote(matchTokens[++i]!), 10);
      } else {
        cmdTokens.push(token);
      }
    }

    return {
      type: "check",
      raw: trimmed,
      command: cmdTokens.join(" "),
      expect,
      expectRegex,
      expectJson,
      expectExitCode,
      elseCommand: elseTokens.length > 0 ? elseTokens.join(" ") : undefined,
      failOnMismatch: elseTokens.length === 0,
    } as CheckStep;
  }

  return {
    type: "command",
    raw: trimmed,
    command: trimmed,
  } as CommandStep;
}

function unquote(str: string): string {
  if ((str.startsWith('"') && str.endsWith('"')) || (str.startsWith("'") && str.endsWith("'"))) {
    return str.slice(1, -1);
  }
  return str;
}

export function parseSteps(text: string): Step[] {
  const steps: Step[] = [];
  const lines = text.split("\n");
  for (const line of lines) {
    const step = parseStepLine(line);
    if (step) steps.push(step);
  }
  return steps;
}

export function serializeSteps(steps: Step[]): string {
  return steps.map((s) => s.raw).join("\n");
}

// When a step fails:
// Within one phase (@on-start, @on-end, or a warning stage), the first step that fails
// stops that phase. The steps after it are not run, and the run status is set to "failed".
// If the timer has an @on-failure section, its steps run next, logged in the same run record.
// If those steps all succeed, the run status is set back to "completed", so read the logs
// as well as the status. Each run, with its step logs and errors, is recorded in runs.json
// in the data directory. Other phases are separate runs: a failed @on-start does not stop
// @on-end from firing at its scheduled time.
export function parseTimerScript(script: string, fallbackId?: string): TimerDefinition {
  const lines = script.split("\n");
  let name = "Untitled Timer";
  let id = fallbackId || `timer-${Date.now()}`;
  let description: string | undefined;
  let enabled = true;
  let mutedUntil: string | undefined;
  let schedule: TimerSchedule = { kind: "recurring", startAt: "10:00" };
  const warnings: WarningStage[] = [];
  const onStart: Step[] = [];
  const onEnd: Step[] = [];
  let onFailure: Step[] | undefined;

  type Section = "header" | "onStart" | "onEnd" | "onFailure" | `warning:${number}`;
  let currentSection: Section = "header";

  const getSectionSteps = (sec: Section): Step[] => {
    if (sec === "onStart") return onStart;
    if (sec === "onEnd") return onEnd;
    if (sec === "onFailure") {
      if (!onFailure) onFailure = [];
      return onFailure;
    }
    if (sec.startsWith("warning:")) {
      const offset = Number.parseInt(sec.slice("warning:".length), 10);
      let stage = warnings.find((w) => w.offsetMinutes === offset);
      if (!stage) {
        stage = { offsetMinutes: offset, steps: [] };
        warnings.push(stage);
      }
      return stage.steps;
    }
    return onStart;
  };

  for (let i = 0; i < lines.length; i++) {
    const rawLine = lines[i]!;
    const line = rawLine.trim();
    if (!line || line.startsWith("#") || line.startsWith("//")) continue;

    if (line.startsWith("@timer ")) {
      name = line.slice("@timer ".length).trim();
      continue;
    }
    if (line.startsWith("@id ")) {
      id = line.slice("@id ".length).trim();
      continue;
    }
    if (line.startsWith("@desc ") || line.startsWith("@description ")) {
      description = line.slice(line.indexOf(" ") + 1).trim();
      continue;
    }
    if (line === "@disabled") {
      enabled = false;
      continue;
    }
    if (line === "@enabled") {
      enabled = true;
      continue;
    }
    if (line.startsWith("@muted-until ")) {
      mutedUntil = line.slice("@muted-until ".length).trim();
      continue;
    }
    if (line.startsWith("@start ")) {
      const rest = line.slice("@start ".length).trim();
      const parts = rest.split(/\s+/);
      if (parts.length >= 2 && /^(SUN|MON|TUE|WED|THU|FRI|SAT)(,(SUN|MON|TUE|WED|THU|FRI|SAT))*$/i.test(parts[0]!)) {
        schedule = {
          kind: "recurring",
          daysOfWeek: parts[0]!.toUpperCase().split(","),
          startAt: parts[1]!,
        };
      } else if (parts[0]!.includes("T") || parts[0]!.length > 8) {
        schedule = {
          kind: "once",
          startAt: parts[0]!,
        };
      } else {
        schedule = {
          kind: "recurring",
          startAt: parts[0]!,
        };
      }
      continue;
    }
    if (line.startsWith("@end ")) {
      const rest = line.slice("@end ".length).trim();
      const parts = rest.split(/\s+/);
      schedule.endAt = parts.length >= 2 ? parts[1] : parts[0];
      continue;
    }

    // Section headers
    if (line.startsWith("@warning ")) {
      const offsetRaw = line.slice("@warning ".length).trim().replace(/^-/, "");
      let offsetMins = 0;
      if (offsetRaw.endsWith("m")) offsetMins = Number.parseInt(offsetRaw.slice(0, -1), 10);
      else if (offsetRaw.endsWith("s")) offsetMins = Math.round(Number.parseInt(offsetRaw.slice(0, -1), 10) / 60);
      else offsetMins = Number.parseInt(offsetRaw, 10);

      currentSection = `warning:${offsetMins || 1}`;
      continue;
    }
    if (line === "@on-start" || line === "@start-actions") {
      currentSection = "onStart";
      continue;
    }
    if (line === "@on-end" || line === "@end-actions") {
      currentSection = "onEnd";
      continue;
    }
    if (line === "@on-failure" || line === "@failure") {
      currentSection = "onFailure";
      continue;
    }

    // Step line inside section
    const step = parseStepLine(rawLine);
    if (step) {
      getSectionSteps(currentSection).push(step);
    }
  }

  // Sort warnings descending by offset (e.g. 30m before, then 15m, then 5m)
  warnings.sort((a, b) => b.offsetMinutes - a.offsetMinutes);

  return {
    id,
    name,
    description,
    enabled,
    mutedUntil: mutedUntil || undefined,
    schedule,
    warnings,
    onStart,
    onEnd,
    onFailure,
    rawScript: script,
  };
}

export function serializeTimerScript(timer: TimerDefinition): string {
  const lines: string[] = [];
  lines.push(`@timer ${timer.name}`);
  lines.push(`@id ${timer.id}`);
  if (timer.description) lines.push(`@desc ${timer.description}`);
  if (!timer.enabled) lines.push("@disabled");
  if (timer.mutedUntil) lines.push(`@muted-until ${timer.mutedUntil}`);

  const sched = timer.schedule;
  if (sched.daysOfWeek && sched.daysOfWeek.length > 0) {
    lines.push(`@start ${sched.daysOfWeek.join(",")} ${sched.startAt}`);
  } else {
    lines.push(`@start ${sched.startAt}`);
  }
  if (sched.endAt) {
    if (sched.daysOfWeek && sched.daysOfWeek.length > 0) {
      lines.push(`@end ${sched.daysOfWeek.join(",")} ${sched.endAt}`);
    } else {
      lines.push(`@end ${sched.endAt}`);
    }
  }

  // Warnings
  for (const w of timer.warnings) {
    lines.push("");
    lines.push(`@warning -${w.offsetMinutes}m`);
    for (const step of w.steps) {
      lines.push(step.raw);
    }
  }

  // on-start
  if (timer.onStart.length > 0) {
    lines.push("");
    lines.push("@on-start");
    for (const step of timer.onStart) {
      lines.push(step.raw);
    }
  }

  // on-end
  if (timer.onEnd.length > 0) {
    lines.push("");
    lines.push("@on-end");
    for (const step of timer.onEnd) {
      lines.push(step.raw);
    }
  }

  // on-failure
  if (timer.onFailure && timer.onFailure.length > 0) {
    lines.push("");
    lines.push("@on-failure");
    for (const step of timer.onFailure) {
      lines.push(step.raw);
    }
  }

  return lines.join("\n");
}
