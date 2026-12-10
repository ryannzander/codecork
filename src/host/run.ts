/**
 * A project's Run setting: how its preview is started, if it has one.
 *
 * Detection proposes; the user decides. A command found in a repository is never started until the user has
 * seen it (a package script is already arbitrary code, so that first look is the whole protection), and what
 * they approve or type is saved with the project and used from then on.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import type { RunSpec } from "../core/devServer";
import { folderProbe } from "../core/probe";
import { detect, type Detection, type Plan } from "../core/stacks";
import { devServerAddress, type Store } from "./store";

/** How the preview is produced. "own": a server the user starts themselves. "none": this project has no preview. */
export type RunKind = "command" | "static" | "own" | "none";

export interface RunConfig {
  kind: RunKind;
  /** The command line, for "command". `$PORT` stands for a free port CodeCork picks. */
  command: string;
  /** Folder to run in (or to serve, for "static"), relative to the project; "" is the project itself. */
  cwd: string;
  /** How dependencies are installed; "" for nothing. */
  install: string;
  /** Where the server answers; "" to find out. Required for "own". */
  url: string;
  env: Record<string, string>;
}

/** What is kept in the project list. */
export interface StoredRun extends RunConfig {
  /** Approved as detection proposed it. When the project later calls for something else, the user is asked again. */
  auto?: boolean;
  /** The install command that has run to the end here, for installs with nothing on disk to check. */
  installed?: string;
}

export interface RunChoice {
  /** "Vite", "Django (uv)", "Docker Compose". */
  label: string;
  detail?: string;
  config: RunConfig;
  /** Found, but not something to propose (a command-line tool, a container setup). */
  offered?: boolean;
}

/** What the window is told about the open project's preview. */
export interface RunInfo {
  /**
   * "none": nothing to show. "ask": something was found and waits for the user's first look.
   * "ok": approved, and what the preview runs. "own": the user's own server.
   */
  status: "none" | "ask" | "ok" | "own";
  /** What runs, or what is proposed. Unset for "none", and for "ask" while the user has to pick an app. */
  config?: RunConfig;
  /** What the project was recognised as, e.g. "Vite". */
  label?: string;
  detail?: string;
  /** The install command would run before the next start. */
  installs?: boolean;
  /** Everything detection found that could be run instead. */
  choices: RunChoice[];
  /** Several apps qualify: the user picks one. */
  pick?: boolean;
  /** It was approved before, but the project now calls for something else. */
  changed?: boolean;
  /** The user said this project has no preview. */
  declined?: boolean;
}

export interface Resolved {
  info: RunInfo;
  /** What to start. Unset when there is nothing approved to start. */
  spec?: RunSpec;
  /** What the project is, for the agent. */
  note: string;
  stack: string;
}

const MAX_LINE = 2000;
const NAME = /^[A-Za-z_][A-Za-z0-9_]{0,99}$/;

function line(value: unknown): string | null {
  if (value === undefined || value === null) return "";
  if (typeof value !== "string" || value.length > MAX_LINE || /[\0\r\n]/.test(value)) return null;
  return value.trim();
}

/** A folder inside the project, written with forward slashes; null when it names anything else. */
export function relativeFolder(value: unknown): string | null {
  if (value === undefined || value === null) return "";
  if (typeof value !== "string" || value.length > 500 || value.includes("\0")) return null;
  const parts = value.replace(/\\/g, "/").split("/").filter((p) => p && p !== ".");
  if (/^([a-z]:|\/)/i.test(value.trim().replace(/\\/g, "/")) || parts.includes("..")) return null;
  return parts.join("/");
}

/** A Run setting as sent by the window or read from disk, checked field by field. Null when it is not one. */
export function cleanRun(input: unknown): RunConfig | null {
  if (!input || typeof input !== "object" || Array.isArray(input)) return null;
  const v = input as Record<string, unknown>;
  const kind = v.kind;
  if (kind !== "command" && kind !== "static" && kind !== "own" && kind !== "none") return null;
  const command = line(v.command);
  const install = line(v.install);
  const cwd = relativeFolder(v.cwd);
  const given = line(v.url);
  if (command === null || install === null || cwd === null || given === null) return null;
  // This machine only: what the preview shows can ask the agent for changes.
  const url = given ? devServerAddress(given) : "";
  if (url === null) return null;
  const env: Record<string, string> = {};
  if (v.env !== undefined && v.env !== null) {
    if (typeof v.env !== "object" || Array.isArray(v.env)) return null;
    const entries = Object.entries(v.env as Record<string, unknown>);
    if (entries.length > 50) return null;
    for (const [name, value] of entries) {
      if (!NAME.test(name) || typeof value !== "string" || value.length > 4000 || /[\0\r\n]/.test(value)) return null;
      env[name] = value;
    }
  }
  if (kind === "command" && !command) return null;
  if (kind === "own" && !url) return null;
  if (kind === "none") return { kind, command: "", cwd: "", install: "", url: "", env: {} };
  if (kind === "own") return { kind, command: "", cwd: "", install: "", url, env: {} };
  if (kind === "static") return { kind, command: "", cwd, install: "", url: "", env: {} };
  return { kind, command, cwd, install, url, env };
}

/** The same, for what the project list holds. */
export function cleanStoredRun(input: unknown): StoredRun | null {
  const run = cleanRun(input);
  if (!run) return null;
  const v = input as { auto?: unknown; installed?: unknown };
  const out: StoredRun = { ...run };
  if (v.auto === true) out.auto = true;
  const installed = line(v.installed);
  if (installed) out.installed = installed;
  return out;
}

function fromPlan(plan: Plan): RunConfig {
  return { kind: plan.kind === "static" ? "static" : "command", command: plan.command, cwd: plan.cwd, install: plan.install, url: "", env: { ...plan.env } };
}

function same(a: RunConfig, b: RunConfig): boolean {
  const env = (e: Record<string, string>): string => JSON.stringify(Object.entries(e).sort(([x], [y]) => x.localeCompare(y)));
  return a.kind === b.kind && a.command === b.command && a.cwd === b.cwd && a.install === b.install && a.url === b.url && env(a.env) === env(b.env);
}

const choice = (plan: Plan): RunChoice => ({ label: plan.label, detail: plan.detail, config: fromPlan(plan), offered: plan.offered });

function specFor(dir: string, config: RunConfig, plan: Plan | undefined, stored: StoredRun | undefined): RunSpec | undefined {
  if (config.kind === "static") return { kind: "static", command: "", cwd: path.resolve(dir, config.cwd) };
  if (config.kind !== "command") return undefined;
  // What to check before installing is only known for an install that detection itself proposed.
  const known = plan && plan.install === config.install ? plan.installIf : [];
  return {
    kind: "command",
    command: config.command,
    cwd: path.resolve(dir, config.cwd),
    install: config.install,
    installIf: known,
    installed: !!config.install && stored?.installed === config.install,
    url: config.url || undefined,
    port: plan?.port,
    env: config.env,
  };
}

function installs(spec: RunSpec | undefined): boolean {
  if (!spec?.install) return false;
  const marks = spec.installIf ?? [];
  return marks.length ? !marks.some((m) => fs.existsSync(path.resolve(spec.cwd, m))) : !spec.installed;
}

function look(dir: string): Detection {
  try {
    return detect(folderProbe(dir));
  } catch {
    // Whatever is in the folder, a project must still open.
    return { plans: [], best: null, pick: false, stack: "" };
  }
}

function noteFor(d: Detection, info: RunInfo): string {
  const out: string[] = [];
  if (d.stack) out.push(`Detected stack: ${d.stack}. Work within this project's own tools and conventions; do not assume another framework.`);
  const c = info.config;
  if (info.status === "own") out.push("The preview shows a server the user runs themselves.");
  else if (info.status === "ok" && c?.kind === "static") out.push(`The preview is the folder ${c.cwd || "of the project"} served as plain files. It reloads by itself when a file is saved; there is no build step and no dev server to restart.`);
  else if (info.status === "ok" && c) out.push(`The preview is started with \`${c.command}\`${c.cwd ? ` in ${c.cwd}` : ""}. CodeCork runs it.`);
  else if (info.status === "ask") out.push("The preview is not running yet: the user has not started it.");
  else out.push("This project has no live preview (it is not something a browser shows, or no run command is set). The user follows your work in the chat and in the files, so say plainly what you changed and how to try it.");
  return out.join("\n");
}

export interface ResolveOptions {
  /** Start what detection proposes without the first look. For tests, and for projects CodeCork itself created. */
  unasked?: boolean;
}

/** Works out what the project's preview is right now: what runs, what is proposed, or that there is none. */
export function resolveRun(store: Store, dir: string, opts: ResolveOptions = {}): Resolved {
  const entry = store.project(dir);
  const d = look(dir);
  const choices = d.plans.map(choice);
  const planOf = (config: RunConfig): Plan | undefined => d.plans.find((p) => same(fromPlan(p), { ...config, url: "" }));
  const done = (info: RunInfo, spec?: RunSpec): Resolved => {
    const full = { ...info, installs: info.installs || installs(spec) || undefined };
    return { info: full, spec, note: noteFor(d, full), stack: d.stack };
  };
  // A proposal comes with no spec: there is nothing to start until it is approved. The first look still says
  // whether approving it would run an install first.
  const proposal = (changed?: boolean): Resolved =>
    d.best
      ? done({ status: "ask", config: fromPlan(d.best), label: d.best.label, detail: d.best.detail, choices, changed, installs: installs(specFor(dir, fromPlan(d.best), d.best, undefined)) || undefined }, undefined)
      : done({ status: "ask", choices, pick: true, changed });

  const own = entry?.devServerUrl;
  if (own) return done({ status: "own", config: { kind: "own", command: "", cwd: "", install: "", url: own, env: {} }, choices });

  const stored = entry?.run;
  if (stored?.kind === "none") return done({ status: "none", choices, declined: true });
  if (stored) {
    const config: RunConfig = { kind: stored.kind, command: stored.command, cwd: stored.cwd, install: stored.install, url: stored.url, env: stored.env };
    const plan = planOf(config);
    // Approved as proposed, and the project no longer has it (the script was renamed, the app moved): look again.
    if (stored.auto && !plan && (d.best || d.pick)) return proposal(true);
    if (stored.auto && !plan) return done({ status: "none", choices });
    return done({ status: "ok", config, label: plan?.label, detail: plan?.detail, choices }, specFor(dir, config, plan, stored));
  }
  // Serving a folder of plain files starts nothing of the project's: there is no command to look at first.
  if (d.best && (opts.unasked || d.best.kind === "static")) {
    const config = fromPlan(d.best);
    return done({ status: "ok", config, label: d.best.label, detail: d.best.detail, choices }, specFor(dir, config, d.best, undefined));
  }
  if (d.best || d.pick) return proposal();
  return done({ status: "none", choices });
}

/** True when `config` is exactly one of the things detection finds here: it can be kept in step with the project. */
export function isDetected(dir: string, config: RunConfig): boolean {
  return look(dir).plans.some((p) => same(fromPlan(p), config));
}

/** The folder a Run setting names must exist inside the project, and stay inside it once links are followed. */
export function folderProblem(dir: string, config: RunConfig): string | null {
  if (config.kind !== "command" && config.kind !== "static") return null;
  const full = path.resolve(dir, config.cwd);
  try {
    const real = fs.realpathSync(full);
    const root = fs.realpathSync(dir);
    if (real !== root && !real.startsWith(root + path.sep)) return "The folder to run in must be inside the project";
    if (!fs.statSync(real).isDirectory()) return `${config.cwd} is a file, not a folder`;
    return null;
  } catch {
    return `There is no folder ${config.cwd} in this project`;
  }
}
