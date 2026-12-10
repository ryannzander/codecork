/**
 * Messages between the shell (the window's UI) and the host (the Node side),
 * as JSON over one websocket. Almost everything is a call to a named service;
 * the host also pushes state, chat events and service events.
 */
import type { Chat, ChatEvent } from "../core/chat";
import type { Effort, ModelInfo, Permission } from "../core/models";
import type { RunChoice, RunConfig, RunInfo } from "../host/run";
import type { AppSettings } from "../host/settings";
import type { WorktreesState } from "../host/services/worktrees";

export type { AppSettings, RunChoice, RunConfig, RunInfo };

export type PreviewState = "off" | "installing" | "starting" | "ready" | "failed" | "stopped";

export interface ProjectRef {
  name: string;
  path: string;
  current?: boolean;
  /** A turn is running there right now. */
  running?: boolean;
}

export interface ChatSummary {
  id: string;
  title: string;
  updatedAt: number;
  running?: boolean;
  /** The agent is waiting for a yes or no. */
  waiting?: boolean;
  cloud?: boolean;
}

export interface Queued {
  id: string;
  text: string;
  images: number;
}

export interface UpdateState {
  state: "idle" | "checking" | "available" | "downloading" | "ready" | "error";
  version?: string;
  /** Where to download it by hand when it cannot install itself. */
  url?: string;
  percent?: number;
  detail?: string;
}

export interface AppState {
  version: string;
  platform: "mac" | "win" | "linux";
  /** Running as the desktop app (not in a browser tab). */
  desktop: boolean;
  /** The open project, or null on the home screen. */
  project: { name: string; path: string; next: boolean; /** Set when the open folder is a git worktree of the project at `parent`. */ worktree?: { parent: string; branch: string | null } } | null;
  projects: ProjectRef[];
  chats: ChatSummary[];
  /** The chat that selections in the preview go to. */
  active?: string;
  /** `stamped` is null until the page has reported whether it carries source stamps. */
  preview: { origin: string; state: PreviewState; detail?: string; stamped: boolean | null; external?: string; run?: RunInfo };
  settings: AppSettings;
  models: ModelInfo[];
  /** How the selection key is written on this machine, e.g. "Alt" or "⌥". */
  modifier: string;
  /** Set when the Claude CLI cannot be used. */
  problem?: string;
  /** Messages waiting for a running turn to finish, per chat. */
  queues: Record<string, Queued[]>;
  /** Commands the user always allows in this project. */
  rules: string[];
  update?: UpdateState;
  /** The open project's folders: its own checkout and its git worktrees, with the chats in each. */
  worktrees?: WorktreesState;
}

export interface SendRequest {
  /** Unset: the active chat, or a new one. */
  chat?: string;
  text: string;
  /** data: URLs. */
  images: string[];
  /** Make a new project for this message. */
  scratch?: boolean;
  /** Project files the user pointed at with @. */
  files?: string[];
  /** Start in plan mode whatever the chat is set to (the "Plan first" button). */
  plan?: boolean;
}

export interface ChatConfigPatch {
  model?: string;
  effort?: Effort;
  permission?: Permission;
}

export interface DirListing {
  path: string;
  parent: string | null;
  dirs: string[];
  /** The folder holds a Next.js app. */
  next: boolean;
}

/** The `app` service: everything about projects, chats and the preview. */
export interface AppApi {
  state(): AppState;
  send(req: SendRequest): Promise<{ chat: string } | { error: string }>;
  stop(chat: string): void;
  answer(chat: string, ask: string, allow: boolean, always?: boolean): void;
  configure(chat: string, patch: ChatConfigPatch): void;
  chat(id: string): Chat | null;
  newChat(): Chat | null;
  activate(chat: string): void;
  deleteChat(id: string): void;
  renameChat(id: string, title: string): void;
  /** A copy of the chat up to and including the given item. */
  forkChat(id: string, upto?: string): Chat | null;
  exportChat(id: string): string;
  unqueue(chat: string, id: string): void;
  undo(turn: string): Promise<boolean>;
  /** A folder handed to the app at launch that has never been opened here, once. */
  waitingFolder(): Promise<string | null>;
  /** `confirm` comes back for a folder never opened before: ask, then call again with `trusted`. */
  openProject(path: string, trusted?: boolean): Promise<{ ok: true } | { error: string } | { confirm: string }>;
  closeProject(): Promise<void>;
  forgetProject(path: string): void;
  /** The system's folder dialog; null when there is none (in a browser) or it was cancelled. */
  pickFolder(): Promise<string | null>;
  browse(dir?: string): DirListing;
  restartPreview(): Promise<void>;
  /** The dev server's recent output; what comes after arrives as `preview`/`log` pushes. */
  logs(): string;
  setDevServer(url: string): Promise<void>;
  openExternal(target: string): void;
  /** Opens the project in another editor ("vscode", "cursor", "zed", "windsurf") or its folder ("folder"). */
  openIn(editor: string): Promise<{ ok: true } | { error: string }>;
  reveal(file: string): void;
  settings(patch: Partial<AppSettings>): void;
  removeRule(rule: string): void;
  /** Layout and other window state, kept by the host so it survives restarts. */
  saveUi(key: string, value: unknown): void;
  restartClaude(): void;
}

export type ToHost = { type: "rpc"; id: number; service: string; method: string; args: unknown[] };

export type ToShell =
  | { type: "result"; id: number; ok: true; value: unknown }
  | { type: "result"; id: number; ok: false; error: string }
  | { type: "state"; state: AppState }
  | { type: "event"; event: ChatEvent }
  /** A service event, e.g. terminal output or "the agent opened a file". */
  | { type: "push"; service: string; name: string; data: unknown };

/** What the page is born with, so the first paint does not wait for the socket. */
export interface Boot {
  state: AppState;
  ui: Record<string, unknown>;
  token: string;
}

/** Events the `editor` service pushes. Files are project-relative. */
export type EditorPush =
  | { name: "present"; data: { file: string; line: number } }
  | { name: "reveal"; data: { file: string; line: number } }
  | { name: "highlight"; data: { file: string; start: number; end: number } }
  /** The file changed on disk because the agent edited it. `line` is where. */
  | { name: "changed"; data: { file: string; line?: number; lines?: number; label?: string } }
  | { name: "removed"; data: { file: string } }
  | { name: "diff"; data: { file: string; before: string } }
  | { name: "status"; data: { text: string | null } };
