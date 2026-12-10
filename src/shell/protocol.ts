/** Messages between the shell webview and the extension host. */
import type { Chat, ChatEvent } from "../core/chat";

export type PreviewState = "off" | "installing" | "starting" | "ready" | "failed" | "stopped";

export interface ProjectRef {
  name: string;
  path: string;
  current?: boolean;
}

export interface ChatSummary {
  id: string;
  title: string;
  updatedAt: number;
  running?: boolean;
}

export interface ShellState {
  /** The open Next.js project, or null on the home screen. */
  project: { name: string; path: string } | null;
  projects: ProjectRef[];
  chats: ChatSummary[];
  chat: Chat | null;
  busy: boolean;
  model: string;
  models: string[];
  /** `stamped` is null until the page has reported whether it carries source stamps. */
  preview: { origin: string; state: PreviewState; detail?: string; stamped: boolean | null };
  /** How the lasso key is written on this machine, e.g. "Alt" or "⌥". */
  modifier: string;
  mac: boolean;
  codeOpen: boolean;
  /** Set when the Claude CLI cannot be used; shown in place of the hint. */
  problem?: string;
  /** True when VS Code's own chrome is still showing and the user has not yet said whether to hide it. */
  quietOffer?: boolean;
}

export type ToHost =
  | { type: "ready" }
  | { type: "send"; text: string; images: string[]; scratch: boolean }
  | { type: "stop" }
  | { type: "newChat" }
  | { type: "openChat"; id: string }
  | { type: "deleteChat"; id: string }
  | { type: "openFile"; file: string; line?: number }
  | { type: "undo"; turn: string }
  | { type: "openProject"; path: string }
  | { type: "pickFolder" }
  | { type: "setModel"; model: string }
  | { type: "toggleCode" }
  | { type: "restartPreview" }
  | { type: "openExternal"; path: string }
  | { type: "settings" }
  | { type: "quiet"; apply: boolean };

export type ToShell =
  | { type: "state"; state: ShellState }
  | { type: "event"; event: ChatEvent }
  | { type: "url"; url: string }
  | { type: "focus" };
