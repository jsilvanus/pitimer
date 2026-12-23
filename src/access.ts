// Access levels shared by the pi apps (contract: piecosystem docs/access-levels.md).
// Five levels, each including the ones below it:
//   admin > setup > operate > content-creation > view

export const LEVELS = ["view", "content-creation", "operate", "setup", "admin"] as const;
export type AccessLevel = (typeof LEVELS)[number];

// off: no check, requests are served as today.
// log: checks run and log what they would refuse, but still serve the request.
// on:  refuse with 401 (no or unknown key) or 403 (level too low).
export type EnforceMode = "off" | "log" | "on";

export function rank(level: AccessLevel): number {
  return LEVELS.indexOf(level);
}

export function atLeast(level: AccessLevel | undefined, min: AccessLevel): boolean {
  return level !== undefined && rank(level) >= rank(min);
}

export function parseLevel(value: unknown): AccessLevel | undefined {
  return typeof value === "string" && (LEVELS as readonly string[]).includes(value)
    ? (value as AccessLevel)
    : undefined;
}

// "content-creation" -> "CONTENT_CREATION", as used in env names.
export function levelEnvName(level: AccessLevel): string {
  return level.toUpperCase().replace(/-/g, "_");
}

// PITIMER_ACCESS_ENFORCE. Unset or empty means off. Any other value than off/log/on stops
// the service at start, so a typo never silently changes what is enforced.
export function enforceMode(env: NodeJS.ProcessEnv = process.env): EnforceMode {
  const raw = (env["PITIMER_ACCESS_ENFORCE"] ?? "").trim().toLowerCase();
  if (raw === "" || raw === "off") return "off";
  if (raw === "log" || raw === "on") return raw;
  throw new Error(`PITIMER_ACCESS_ENFORCE must be off, log or on (got "${raw}")`);
}

// Keys that may call pitimer. PITIMER_KEY_<LEVEL> is bound to exactly one level.
// The legacy PITIMER_API_KEY (or the legacy apiKey option) keeps today's full rights: admin.
export function inboundKeys(env: NodeJS.ProcessEnv, legacyKey?: string): Map<string, AccessLevel> {
  const keys = new Map<string, AccessLevel>();
  for (const level of LEVELS) {
    const value = env[`PITIMER_KEY_${levelEnvName(level)}`];
    if (value) keys.set(value, level);
  }
  const legacy = legacyKey || env["PITIMER_API_KEY"];
  if (legacy && !keys.has(legacy)) keys.set(legacy, "admin");
  return keys;
}

export interface Caller {
  level: AccessLevel | undefined;
  // Owner identity stored on timers. A person's Tunnus sub comes in the x-pi-actor header
  // (set by a trusted caller); without it the key's level stands in for the person.
  actor: string;
}

export function callerOf(headers: Record<string, unknown>, keys: Map<string, AccessLevel>): Caller {
  const auth = typeof headers["authorization"] === "string" ? (headers["authorization"] as string) : "";
  const bearer = auth.startsWith("Bearer ") ? auth.slice(7).trim() : undefined;
  const headerKey = typeof headers["x-api-key"] === "string" ? (headers["x-api-key"] as string) : undefined;
  const level = (bearer && keys.get(bearer)) || (headerKey && keys.get(headerKey)) || undefined;
  // The owner header is honoured only from a caller with a valid level key, and only as an ID
  // (letters, digits and . _ : -). A name or an email is ignored.
  const sub = typeof headers["x-pi-actor"] === "string" ? (headers["x-pi-actor"] as string).trim() : "";
  const idLike = /^[A-Za-z0-9._:-]{1,120}$/.test(sub);
  const actor = level && idLike ? sub : level ? `key:${level}` : "anonymous";
  return { level, actor };
}
