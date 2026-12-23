// Timer commands run from a fixed list, without a shell (when enforcement is log or on).
// Each entry maps a short name to a fixed program and its leading arguments, with the level
// a timer needs to run it. Steps are tokenised here; shell syntax is refused.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { z } from "zod";
import { LEVELS, levelEnvName, rank, type AccessLevel, type EnforceMode } from "./access.js";
import type { SoundApproval, Step, TimerDefinition } from "./types.js";

export interface CommandEntry {
  name: string;
  // Fixed program and leading args. Defaults to [name] (found on PATH, as the ~/.local/bin links are).
  argv: string[];
  // Upper-case app id. A step gets the key <APP>_KEY_<LEVEL> from the pitimer env, for the timer's level.
  app?: string;
  level: AccessLevel;
  // A pisound command. A timer holding one needs a valid sound approval.
  sound?: boolean;
  // Env var the child gets the key in. Defaults to <APP>_API_KEY.
  tokenEnv?: string;
}

// Used when PITIMER_COMMANDS_FILE is unset. The Pi uses a file so the list can be changed
// without a code change; the file replaces this list entirely.
export const DEFAULT_COMMANDS: CommandEntry[] = [
  { name: "pitube", argv: ["node", "/home/pi/apps/pitube/dist/cli.js"], app: "PITUBE", level: "operate" },
  { name: "picontrol", argv: ["picontrol"], app: "PICONTROL", level: "operate" },
  { name: "pinotify", argv: ["pinotify"], app: "PINOTIFY", level: "operate" },
  { name: "pitally", argv: ["pitally"], app: "PITALLY", level: "operate" },
  { name: "pisound", argv: ["pisound"], app: "PISOUND", level: "operate", sound: true },
  { name: "pipoe", argv: ["pipoe"], app: "PIPOE", level: "setup" },
  { name: "pitimer", argv: ["pitimer"], app: "PITIMER", level: "setup" },
];

const EntrySchema = z.object({
  name: z.string().regex(/^[a-z][a-z0-9-]*$/),
  argv: z.array(z.string().min(1)).min(1).optional(),
  app: z.string().regex(/^[A-Z][A-Z0-9_]*$/).optional(),
  level: z.enum(LEVELS),
  sound: z.boolean().optional(),
  tokenEnv: z.string().regex(/^[A-Z_][A-Z0-9_]*$/).optional(),
});
const FileSchema = z.object({ commands: z.array(EntrySchema).min(1) });

export function loadCommandList(env: NodeJS.ProcessEnv = process.env): CommandEntry[] {
  const file = env["PITIMER_COMMANDS_FILE"];
  let entries: CommandEntry[];
  if (!file) {
    entries = DEFAULT_COMMANDS.map((e) => ({ ...e }));
  } else {
    const parsed = FileSchema.parse(JSON.parse(readFileSync(file, "utf8")));
    entries = parsed.commands.map((e) => ({ ...e, argv: e.argv ?? [e.name] }));
  }
  const names = new Set<string>();
  for (const e of entries) {
    if (names.has(e.name)) throw new Error(`duplicate command "${e.name}" in command list`);
    names.add(e.name);
  }
  return entries.map((e) => ({ ...e, argv: e.argv.length ? e.argv : [e.name] }));
}

// Shell syntax characters outside quotes are refused, so a step cannot pipe, chain or expand.
const SHELL_SYNTAX = /[|&;<>`$(){}*?\\\n]/;

export function tokenize(command: string): { tokens: string[] } | { error: string } {
  const tokens: string[] = [];
  let current = "";
  let inToken = false;
  let quote: '"' | "'" | null = null;
  for (const ch of command) {
    if (quote) {
      if (ch === quote) quote = null;
      else current += ch;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      inToken = true;
      continue;
    }
    if (/\s/.test(ch)) {
      if (inToken) {
        tokens.push(current);
        current = "";
        inToken = false;
      }
      continue;
    }
    if (SHELL_SYNTAX.test(ch)) return { error: `shell character "${ch}" is not allowed in a timer command` };
    current += ch;
    inToken = true;
  }
  if (quote) return { error: "unclosed quote in timer command" };
  if (inToken) tokens.push(current);
  return { tokens };
}

// Matches "pitube broadcasts-select ..." (short name) and "node /home/pi/apps/pitube/dist/cli.js ..."
// (the path form) to the same entry. The longest match wins.
function matchEntry(tokens: string[], entries: CommandEntry[]): { entry: CommandEntry; argv: string[] } | undefined {
  let best: { entry: CommandEntry; argv: string[] } | undefined;
  for (const entry of entries) {
    let argv: string[] | undefined;
    if (tokens[0] === entry.name) {
      argv = [...entry.argv, ...tokens.slice(1)];
    } else if (tokens.length >= entry.argv.length && entry.argv.every((part, i) => tokens[i] === part)) {
      argv = tokens;
    }
    if (argv && (!best || entry.argv.length > best.entry.argv.length)) best = { entry, argv };
  }
  return best;
}

export interface Decision {
  allowed: boolean;
  reason?: string;
  sound: boolean;
  argv?: string[];
  env?: Record<string, string>;
}

export interface DecideContext {
  level: AccessLevel;
  soundApproved: boolean;
}

export interface PolicyOptions {
  mode: EnforceMode;
  entries: CommandEntry[];
  env?: NodeJS.ProcessEnv;
}

export class CommandPolicy {
  readonly mode: EnforceMode;
  readonly entries: CommandEntry[];
  private readonly env: NodeJS.ProcessEnv;

  constructor(options: PolicyOptions) {
    this.mode = options.mode;
    this.entries = options.entries;
    this.env = options.env ?? process.env;
  }

  decide(command: string, ctx: DecideContext): Decision {
    const deny = (reason: string, sound = false): Decision => ({ allowed: false, reason, sound });
    const tok = tokenize(command);
    if ("error" in tok) return deny(tok.error);
    if (tok.tokens.length === 0) return deny("empty command");
    const match = matchEntry(tok.tokens, this.entries);
    if (!match) return deny(`unknown command "${tok.tokens[0]}"`);
    const { entry, argv } = match;
    const sound = entry.sound === true;
    if (rank(entry.level) > rank(ctx.level)) {
      return deny(`${entry.name} needs level ${entry.level}; this timer runs at ${ctx.level}`, sound);
    }
    if (sound && !ctx.soundApproved) {
      return deny(`${entry.name} is a sound command: the timer needs two confirmations`, sound);
    }
    if (this.mode === "on" && entry.app) {
      const key = this.env[`${entry.app}_KEY_${levelEnvName(ctx.level)}`];
      if (!key) return deny(`no ${entry.app} key for level ${ctx.level} in the pitimer env`, sound);
      return { allowed: true, sound, argv, env: { [entry.tokenEnv ?? `${entry.app}_API_KEY`]: key } };
    }
    return { allowed: true, sound, argv };
  }

  isSound(command: string): boolean {
    const tok = tokenize(command);
    if ("error" in tok || tok.tokens.length === 0) return false;
    return matchEntry(tok.tokens, this.entries)?.entry.sound === true;
  }
}

// Every command string a step runs (wait-for and check also run commands; check may have --else).
export function stepCommands(step: Step): string[] {
  if (step.type === "command" || step.type === "wait-for") return [step.command];
  if (step.type === "check") return step.elseCommand ? [step.command, step.elseCommand] : [step.command];
  return [];
}

export function timerSteps(timer: TimerDefinition): Step[] {
  return [
    ...timer.warnings.flatMap((w) => w.steps),
    ...timer.onStart,
    ...timer.onEnd,
    ...(timer.onFailure ?? []),
  ];
}

export function soundFingerprint(timer: TimerDefinition, policy: CommandPolicy): string {
  const lines = timerSteps(timer)
    .filter((step) => stepCommands(step).some((c) => policy.isSound(c)))
    .map((step) => step.raw)
    .sort();
  return createHash("sha256").update(lines.join("\n")).digest("hex");
}

// Two distinct confirmations, bound to the sound steps exactly as they are now.
export function soundApprovalValid(timer: TimerDefinition, approval: SoundApproval | undefined, policy: CommandPolicy): boolean {
  if (!approval) return false;
  if (approval.fingerprint !== soundFingerprint(timer, policy)) return false;
  return new Set(approval.confirmedBy).size >= 2;
}

// Works out the approval to store on a save. Input comes from the request body:
// { fingerprint, confirmedBy: [first, second] }. A previous approval stays valid only while the
// sound steps are unchanged.
export function settleApproval(
  timer: TimerDefinition,
  input: unknown,
  previous: SoundApproval | undefined,
  policy: CommandPolicy,
  now: () => string = () => new Date().toISOString()
): { approval?: SoundApproval; errors: string[] } {
  const fingerprint = soundFingerprint(timer, policy);
  let approval: SoundApproval | undefined;
  const given = input as { fingerprint?: unknown; confirmedBy?: unknown } | undefined;
  if (given && given.fingerprint === fingerprint && Array.isArray(given.confirmedBy)) {
    const confirmedBy = given.confirmedBy.filter((c): c is string => typeof c === "string" && c.trim() !== "").map((c) => c.trim());
    if (new Set(confirmedBy).size >= 2) approval = { fingerprint, confirmedBy, at: now() };
  }
  if (!approval && previous && previous.fingerprint === fingerprint) approval = previous;
  return { approval, errors: checkTimer(timer, policy, approval) };
}

// Every step of a timer must be allowed at the timer's level, sound approval included.
// soundOnly: report only the sound-confirmation refusals (used when enforcement is off).
export function checkTimer(
  timer: TimerDefinition,
  policy: CommandPolicy,
  approval: SoundApproval | undefined,
  options: { soundOnly?: boolean } = {}
): string[] {
  const level = timer.level ?? "operate";
  const soundApproved = soundApprovalValid(timer, approval, policy);
  const errors: string[] = [];
  for (const step of timerSteps(timer)) {
    for (const command of stepCommands(step)) {
      const d = policy.decide(command, { level, soundApproved });
      if (d.allowed) continue;
      if (options.soundOnly && !d.sound) continue;
      errors.push(`"${step.raw}": ${d.reason}`);
    }
  }
  return errors;
}
