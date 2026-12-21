/**
 * "Copy for AI" handoff for the timer DSL, served at GET /api/v1/handoff (markdown).
 *
 * The text is built from the code at request time: the directive and step keywords come from the same parser rules
 * (dsl.ts), and every example is a script that parseTimerScript accepts (tests/handoff.test.ts checks both). Nothing
 * here describes a venue; the gateway appends the venue section.
 */

/** Directive lines the parser reads (dsl.ts parseTimerScript). Each must appear in dsl.ts; the test checks that. */
export const TIMER_DIRECTIVES = [
  { line: "@timer <name>", meaning: "Timer name (shown in the UI)." },
  { line: "@id <id>", meaning: "Stable id. Defaults to a generated id, so set it for timers you edit later." },
  { line: "@desc <text>", meaning: "Optional description." },
  { line: "@enabled / @disabled", meaning: "Whether the scheduler runs the timer." },
  { line: "@muted-until <ISO time>", meaning: "Mute the timer until this time." },
  { line: "@start <DAYS> <HH:MM>", meaning: "Recurring start. DAYS is SUN, MON,... comma-separated, e.g. @start SUN 10:00." },
  { line: "@start <ISO datetime>", meaning: "One-off start, e.g. @start 2026-12-24T22:00:00." },
  { line: "@end <HH:MM>", meaning: "End of the window (or an ISO time for one-off timers)." },
  { line: "@warning <N>m", meaning: "A warning stage N minutes before start. Steps under it run at that offset. Several are allowed." },
  { line: "@on-start", meaning: "Steps that run when the timer starts (alias @start-actions)." },
  { line: "@on-end", meaning: "Steps that run at @end (alias @end-actions)." },
  { line: "@on-failure", meaning: "Steps that run when a phase fails (alias @failure)." },
  { line: "@on-start-error fail|continue", meaning: "Whether a failed @on-start runs @on-failure (default fail)." },
  { line: "@on-end-error fail|continue", meaning: "The same, for @on-end." },
] as const;

/** Step lines inside a section. */
export const TIMER_STEPS = [
  { line: "<command>", meaning: "Run a shell command. Quote arguments that contain spaces." },
  { line: "wait <duration>", meaning: "Pause. Durations: 500ms, 5s, 2m, 1h." },
  { line: "wait-until <HH:MM>", meaning: "Pause until a clock time." },
  { line: "wait-for <command> [--expect text] [--expect-regex re] [--expect-json json] [--expect-exit n] [--timeout 60s] [--interval 5s] [--on-timeout fail|continue]", meaning: "Poll the command until the expectation holds or the timeout ends." },
  { line: "check <command> [--expect ...] [--else <command>]", meaning: "Run once. A mismatch fails the step, unless --else runs a fallback command instead." },
  { line: "<any step> --on-error continue", meaning: "Keep the phase going if this step fails. Default is fail." },
] as const;

export const TIMER_HANDOFF_EXAMPLES: ReadonlyArray<{ title: string; script: string }> = [
  {
    title: "Recurring Sunday pre-service check with a warning",
    script: [
      "@timer sunday-stream-check",
      "@id sunday-stream-check",
      "@desc Check the stream runner before the Sunday service",
      "@start SUN 09:00",
      "@end 11:30",
      "@warning 15m",
      "  pitally tally01 amber blink",
      "@on-start",
      "  wait-for curl -s http://localhost:3000/health --expect ok --timeout 2m --on-timeout continue",
      "  check curl -s http://localhost:3500/health --expect ok --else echo pitube-down",
      "@on-failure",
      "  pinotify \"Sunday check failed\"",
    ].join("\n"),
  },
  {
    title: "One-off timer with a per-step error mode",
    script: [
      "@timer christmas-eve-open",
      "@id christmas-eve-open",
      "@start 2026-12-24T21:30:00",
      "@on-start",
      "  wait 30s --on-error continue",
      "  echo opening",
      "@on-end",
      "  echo closed",
    ].join("\n"),
  },
];

const SECTION_NAMES = ["@timer", "@id", "@desc", "@start", "@end", "@warning", "@on-start", "@on-end", "@on-failure"];

export function buildTimerHandoffMarkdown(): string {
  const directives = TIMER_DIRECTIVES.map((d) => `- \`${d.line}\`: ${d.meaning}`).join("\n");
  const steps = TIMER_STEPS.map((s) => `- \`${s.line}\`: ${s.meaning}`).join("\n");
  const examples = TIMER_HANDOFF_EXAMPLES.map((e) => `### ${e.title}\n\n\`\`\`\n${e.script}\n\`\`\``).join("\n\n");
  return [
    "# Timer script handoff (pitimer)",
    "",
    "Write one timer as a plain-text script in this DSL. Reply with only the script in one code block, no prose.",
    "Lines starting with # or // are comments. Keep directive names exactly as listed.",
    "",
    "## Directives",
    "",
    directives,
    "",
    "## Step lines",
    "",
    "Step lines belong to the section opened by the last @on-start, @on-end, @on-failure or @warning directive.",
    "",
    steps,
    "",
    "## Examples (each one parses)",
    "",
    examples,
    "",
    `Known directive names for checking: ${SECTION_NAMES.join(", ")}.`,
  ].join("\n");
}
