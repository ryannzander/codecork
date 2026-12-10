/** The app's settings: one JSON file, every key optional on disk, every key present in memory. */
import * as os from "node:os";
import * as path from "node:path";
import { DEFAULT_EFFORT, DEFAULT_MODEL, EFFORTS, PERMISSIONS, type Effort, type Permission } from "../core/models";
import type { Modifier } from "../core/protocol";
import { JsonFile } from "./disk";

export interface AppSettings {
  /** Path to the Claude Code CLI. */
  claudePath: string;
  /** Defaults for new chats. */
  model: string;
  effort: Effort;
  permission: Permission;
  /** Models behind select-to-edit: Enter and Cmd/Ctrl+Enter. */
  quickModel: string;
  fullModel: string;
  /** Key held while dragging a box in the preview. */
  modifier: Modifier;
  /** Send a picture of the selection with quick tweaks. */
  quickCrop: boolean;
  /** Stamp JSX with source locations so selections map to code. */
  stamping: boolean;
  /** Where "Start from scratch" makes projects. */
  projectsFolder: string;
  theme: "dark" | "light" | "system";
  /** Editor and terminal font size, px. */
  fontSize: number;
  /** A system notification when a turn finishes while the window is in the background. */
  notify: boolean;
  /** A soft sound when a turn finishes. */
  sound: boolean;
  /** Check for new versions on launch. */
  autoUpdate: boolean;
  /** Save files in the code pane as you type. */
  autosave: boolean;
  /** Voice dictation model size. */
  voiceModel: "tiny" | "base" | "small";
  /** Program the terminal runs; empty means the login shell. */
  shell: string;
  /** Desktop app: start CodeCork when the computer's user logs in, so scheduled tasks can run. */
  launchAtLogin: boolean;
  /** Desktop app: closing the window leaves CodeCork running while scheduled tasks are switched on. */
  keepRunning: boolean;
  /** Where git worktrees for parallel chats are made; empty means a folder inside the app's own data. */
  worktreesFolder: string;
  /** Leave out movement in the interface: follow the system's setting, always, or never. */
  reduceMotion: "system" | "on" | "off";
}

export function defaultSettings(): AppSettings {
  return {
    claudePath: "claude",
    model: DEFAULT_MODEL,
    effort: DEFAULT_EFFORT,
    permission: "ask",
    quickModel: "haiku",
    fullModel: "sonnet",
    modifier: "alt",
    quickCrop: false,
    stamping: true,
    projectsFolder: path.join(os.homedir(), "CodeCork"),
    theme: "dark",
    fontSize: 13,
    notify: true,
    sound: false,
    autoUpdate: true,
    autosave: true,
    voiceModel: "base",
    shell: "",
    launchAtLogin: false,
    keepRunning: true,
    worktreesFolder: "",
    reduceMotion: "system",
  };
}

const MODIFIERS: Modifier[] = ["alt", "ctrl", "meta", "shift"];

/** Keeps only known keys with values of the right shape, so a hand-edited or outdated file cannot break the app. */
export function sanitize(raw: unknown, base: AppSettings = defaultSettings()): AppSettings {
  const out = { ...base };
  if (!raw || typeof raw !== "object") return out;
  const r = raw as Record<string, unknown>;
  const str = (k: keyof AppSettings, max = 500): void => {
    const v = r[k];
    if (typeof v === "string" && v.length <= max) (out[k] as string) = v;
  };
  const bool = (k: keyof AppSettings): void => {
    if (typeof r[k] === "boolean") (out[k] as boolean) = r[k] as boolean;
  };
  const pick = <T extends string>(k: keyof AppSettings, allowed: readonly T[]): void => {
    if (typeof r[k] === "string" && allowed.includes(r[k] as T)) (out[k] as string) = r[k] as string;
  };
  str("claudePath");
  str("model", 80);
  str("quickModel", 80);
  str("fullModel", 80);
  str("projectsFolder");
  str("shell");
  str("worktreesFolder");
  pick("effort", EFFORTS);
  pick("permission", PERMISSIONS);
  pick("modifier", MODIFIERS);
  pick("theme", ["dark", "light", "system"] as const);
  pick("voiceModel", ["tiny", "base", "small"] as const);
  pick("reduceMotion", ["system", "on", "off"] as const);
  bool("quickCrop");
  bool("stamping");
  bool("notify");
  bool("sound");
  bool("autoUpdate");
  bool("autosave");
  bool("launchAtLogin");
  bool("keepRunning");
  if (typeof r.fontSize === "number" && Number.isFinite(r.fontSize)) out.fontSize = Math.min(24, Math.max(10, Math.round(r.fontSize)));
  if (!out.claudePath.trim()) out.claudePath = base.claudePath;
  if (!out.model.trim()) out.model = base.model;
  if (!out.quickModel.trim()) out.quickModel = base.quickModel;
  if (!out.fullModel.trim()) out.fullModel = base.fullModel;
  if (!out.projectsFolder.trim()) out.projectsFolder = base.projectsFolder;
  return out;
}

export class SettingsStore {
  private readonly file: JsonFile<Record<string, unknown>>;
  private current: AppSettings;

  constructor(dataDir: string) {
    this.file = new JsonFile<Record<string, unknown>>(path.join(dataDir, "settings.json"), {}, 100);
    this.current = sanitize(this.file.value);
  }

  get(): AppSettings {
    return this.current;
  }

  /** Applies a partial change. Unknown keys and bad values are dropped. Returns the keys that changed. */
  update(patch: unknown): (keyof AppSettings)[] {
    const next = sanitize(patch, this.current);
    const changed = (Object.keys(next) as (keyof AppSettings)[]).filter((k) => next[k] !== this.current[k]);
    if (changed.length === 0) return changed;
    this.current = next;
    // Only what differs from the defaults is stored, so new defaults reach existing installs.
    const base = defaultSettings();
    const stored: Record<string, unknown> = {};
    for (const k of Object.keys(next) as (keyof AppSettings)[]) if (next[k] !== base[k]) stored[k] = next[k];
    this.file.value = stored;
    this.file.write();
    return changed;
  }
}
