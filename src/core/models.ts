/**
 * The models, effort levels and permission modes the pickers offer. Shared by
 * the host and the shell so both agree on names and on what a model accepts.
 */

export type Effort = "low" | "medium" | "high" | "xhigh" | "max";
export const EFFORTS: Effort[] = ["low", "medium", "high", "xhigh", "max"];

export const EFFORT_LABEL: Record<Effort, string> = { low: "Low", medium: "Medium", high: "High", xhigh: "Extra high", max: "Max" };
export const EFFORT_HINT: Record<Effort, string> = {
  low: "Fastest. Small, obvious changes",
  medium: "Balanced",
  high: "Thinks before acting",
  xhigh: "Long, careful work",
  max: "Slowest and most thorough",
};

export type Family = "fable" | "opus" | "sonnet" | "haiku";

export interface ModelInfo {
  /** What is passed to `claude --model`. */
  id: string;
  name: string;
  family: Family;
  /** One line under the name in the picker. */
  hint: string;
  /** Effort levels the model accepts; empty when it takes none. */
  efforts: Effort[];
  /** Context window in tokens, used until the CLI reports the real one. */
  window: number;
  /** Shown under "Older models". */
  older?: boolean;
  /** Leaves service soon; labelled in the picker. */
  retiring?: string;
}

const ALL = EFFORTS;
const NO_XHIGH: Effort[] = ["low", "medium", "high", "max"];
const M = 1_000_000;

export const MODELS: ModelInfo[] = [
  { id: "claude-fable-5-2", name: "Fable 5.2", family: "fable", hint: "Most capable", efforts: ALL, window: M },
  { id: "claude-opus-5-5", name: "Opus 5.5", family: "opus", hint: "Deep, careful builds", efforts: ALL, window: M },
  { id: "claude-sonnet-5-5", name: "Sonnet 5.5", family: "sonnet", hint: "Fast and strong. The everyday choice", efforts: ALL, window: M },
  { id: "claude-haiku-5-5", name: "Haiku 5.5", family: "haiku", hint: "Quickest", efforts: ALL, window: M },

  { id: "claude-fable-5-1", name: "Fable 5.1", family: "fable", hint: "", efforts: ALL, window: M, older: true },
  { id: "claude-fable-5", name: "Fable 5", family: "fable", hint: "", efforts: ALL, window: M, older: true },
  { id: "claude-opus-5", name: "Opus 5", family: "opus", hint: "", efforts: ALL, window: M, older: true },
  { id: "claude-opus-4-8", name: "Opus 4.8", family: "opus", hint: "", efforts: ALL, window: M, older: true },
  { id: "claude-opus-4-7", name: "Opus 4.7", family: "opus", hint: "", efforts: ALL, window: M, older: true },
  { id: "claude-opus-4-6", name: "Opus 4.6", family: "opus", hint: "", efforts: NO_XHIGH, window: M, older: true },
  { id: "claude-opus-4-5", name: "Opus 4.5", family: "opus", hint: "", efforts: ["low", "medium", "high"], window: 200_000, older: true, retiring: "Jan 2027" },
  { id: "claude-sonnet-5", name: "Sonnet 5", family: "sonnet", hint: "", efforts: ALL, window: M, older: true },
  { id: "claude-sonnet-4-6", name: "Sonnet 4.6", family: "sonnet", hint: "", efforts: NO_XHIGH, window: M, older: true },
  { id: "claude-haiku-4-5", name: "Haiku 4.5", family: "haiku", hint: "", efforts: [], window: 200_000, older: true },
];

/** Short names the CLI resolves to the newest model of a family. */
const ALIAS: Record<string, string> = { fable: "claude-fable-5-2", opus: "claude-opus-5-5", sonnet: "claude-sonnet-5-5", haiku: "claude-haiku-5-5" };

export const DEFAULT_MODEL = "claude-sonnet-5-5";
export const DEFAULT_EFFORT: Effort = "medium";

/** The catalogue entry for an id or alias; an unknown id (a custom model) gets a permissive stand-in. */
export function modelInfo(id: string): ModelInfo {
  const key = ALIAS[id] ?? id;
  return MODELS.find((m) => m.id === key) ?? { id, name: prettyModel(id), family: familyOf(id), hint: "Custom model", efforts: ALL, window: 200_000 };
}

export function familyOf(id: string): Family {
  return (["fable", "opus", "haiku", "sonnet"] as Family[]).find((f) => id.includes(f)) ?? "sonnet";
}

/** "claude-opus-4-7" -> "Opus 4.7". Used for ids that are not in the catalogue. */
export function prettyModel(id: string): string {
  const m = /^claude-([a-z]+)-([\d-]+?)(?:-\d{8})?$/.exec(id);
  if (!m) return id;
  return `${m[1]!.charAt(0).toUpperCase()}${m[1]!.slice(1)} ${m[2]!.replace(/-/g, ".")}`;
}

/** The nearest level the model accepts, or undefined when it accepts none. */
export function clampEffort(model: string, effort: Effort): Effort | undefined {
  const allowed = modelInfo(model).efforts;
  if (allowed.length === 0) return undefined;
  if (allowed.includes(effort)) return effort;
  // Step down first (xhigh -> high), then up.
  const at = EFFORTS.indexOf(effort);
  for (let i = at - 1; i >= 0; i--) if (allowed.includes(EFFORTS[i]!)) return EFFORTS[i];
  return allowed[0];
}

/**
 * How much the agent may do without asking.
 * - ask: every command waits for a yes.
 * - auto: commands run; ones that look destructive still ask.
 * - full: nothing asks.
 * - plan: reads and proposes; changes nothing.
 */
export type Permission = "ask" | "auto" | "full" | "plan";
export const PERMISSIONS: Permission[] = ["ask", "auto", "full", "plan"];
export const PERMISSION_LABEL: Record<Permission, string> = { ask: "Ask first", auto: "Auto", full: "Full access", plan: "Plan only" };
export const PERMISSION_HINT: Record<Permission, string> = {
  ask: "Edits files freely. Asks before running commands that change anything",
  auto: "Runs commands itself. Asks before risky ones",
  full: "Never asks. Use in projects you can restore",
  plan: "Reads and proposes a plan. Changes nothing",
};
