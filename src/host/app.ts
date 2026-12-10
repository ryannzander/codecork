/**
 * The app behind the window: projects, chats, the Claude engine, the preview
 * proxy and the dev server, wired together. It knows nothing about Electron or
 * HTTP; the server hands it calls and it hands back state and events.
 */
import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { newChat, titleFrom, transcript, type Chat, type ChatEvent, type Usage } from "../core/chat";
import type { ContentBlock } from "../core/claude/process";
import { DevServer } from "../core/devServer";
import { folderProbe } from "../core/probe";
import { detect } from "../core/stacks";
import { resolveRun, type Resolved } from "./run";
import { clampEffort, EFFORTS, MODELS, PERMISSIONS, type Effort, type Permission } from "../core/models";
import { listening } from "../core/net";
import { findNextRoot, projectContext } from "../core/project";
import { PreviewProxy } from "../core/proxy";
import { scaffold, slug, uniqueDir } from "../core/scaffold";
import { TaskManager, type ChatConfig, type Journal, type Settings } from "../core/tasks";
import type { AppApi, AppState, ChatConfigPatch, DirListing, PreviewState, Queued, SendRequest, ToShell, UpdateState } from "../shell/protocol";
import { JsonFile } from "./disk";
import { AppEditor } from "./editor";
import { SettingsStore, type AppSettings } from "./settings";
import { devServerAddress, id, samePath, Store, type ChatStore } from "./store";

/** What only the surrounding program can do: Electron supplies these, a browser tab gets fallbacks. */
export interface Platform {
  pickFolder?: () => Promise<string | null>;
  openExternal?: (url: string) => void;
  reveal?: (file: string) => void;
  /** Moves a file or folder to the system trash, so a delete can be taken back. */
  trash?: (file: string) => Promise<void>;
}

export interface AppOptions {
  /** Where settings, projects and chats are kept. */
  dataDir: string;
  /** The built `dist` folder: overlay.js and the stamping hook are read from it. */
  dist: string;
  /** `dist/stamp` when it lives somewhere else (unpacked from the app archive). */
  stampDir?: string;
  version: string;
  desktop?: boolean;
  platform?: Platform;
  log?: (line: string) => void;
  /**
   * Ask before a folder is opened for the first time. Opening one runs its install and dev scripts and hands its
   * instruction files to the agent, so a folder that arrived from somewhere else must not start by itself.
   */
  confirmNewFolders?: boolean;
  /**
   * Start what detection finds in a folder without showing it first. For tests and scripted runs only: everywhere
   * else a command that comes from a project's own files waits for the user's first look.
   */
  runUnasked?: boolean;
}

export interface Session {
  root: string;
  next: boolean;
  proxy: PreviewProxy;
  tasks: TaskManager;
  editor: AppEditor;
  chats: ChatStore;
  /** The dev server CodeCork runs, or undefined when the user points at their own (or there is nothing to run). */
  dev?: DevServer;
  /** What the preview is here: what runs, what is proposed, or that there is none. */
  run?: Resolved;
  /** A change of the Run setting being applied; the next one waits for it. */
  rewiring?: Promise<void>;
  external?: string;
  externalUp: boolean;
  stamped: boolean | null;
  /** The last lines the dev server printed. */
  logs: string;
  /** Which chat each turn belongs to. */
  turns: Map<string, string>;
  /** Cost and turn count of each chat before its running turn. */
  bases: Map<string, { cost: number; turns: number }>;
  queues: Map<string, { id: string; text: string; images: string[]; files?: string[] }[]>;
}

/** A message sent on the user's behalf with nobody typing it: one run of a scheduled task. */
export interface RunRequest {
  /** The chat's name in the list. */
  title: string;
  text: string;
  /** Unset: the app's default model and effort. */
  model?: string;
  effort?: Effort;
  permission: Permission;
  /** Notes sent ahead of the message. */
  context?: string;
  /** How long the turn may take, in ms. */
  timeout?: number;
  /** The id the new chat is to have, so the caller can recognise its end however early that comes. Unset: a fresh one. */
  chat?: string;
}

/** A named group of calls the shell can make. Methods get the call's arguments as sent. */
export type Service = Record<string, (...args: never[]) => unknown>;

/** What stands behind chats that are not run by this app's own engine. Arguments arrive checked for type only. */
export interface RemoteChats {
  owns(chat: string): boolean;
  chat(id: string): Chat | undefined;
  send(chat: string, text: string, images: string[]): Promise<{ chat: string } | { error: string }>;
  stop(chat: string): void;
  answer(chat: string, ask: string, allow: boolean): void;
}

const STARTER_NOTE =
  "This project was created a moment ago from CodeCork's blank starter: Next.js App Router, TypeScript, Tailwind CSS v4, and lucide-react for icons. app/page.tsx is a placeholder to replace. Dependencies may still be installing, so the preview can trail your first edits.";
const MAX_IMAGES = 8;
const MAX_IMAGE_CHARS = 8_000_000;
const MAX_TEXT = 100_000;
const LOG_TAIL = 60_000;

export class App {
  readonly store: Store;
  readonly settings: SettingsStore;
  private readonly ui: JsonFile<Record<string, unknown>>;
  private readonly sessions = new Map<string, Session>();
  private readonly starting = new Map<string, Promise<Session>>();
  private readonly services = new Map<string, Service>();
  private readonly listeners = new Set<(msg: ToShell) => void>();
  private current: string | null = null;
  private problem: string | undefined;
  private update: UpdateState | undefined;
  private statePending = false;
  private disposed = false;
  /** Set once everything has been saved and stopped: nothing may write after that. */
  private closed = false;
  private contexts = new Map<string, string>();
  /** Projects CodeCork wrote itself since it started: their dev script is its own, so it needs no first look. */
  private readonly made = new Set<string>();
  /** What each open project is (its stack, how its preview runs), as the agent is told. */
  private readonly notes = new Map<string, string>();
  /** Per project folder: false when it has nothing to preview. Kept beside the notes, which are read as early. */
  private readonly shows = new Map<string, boolean>();
  readonly log: (line: string) => void;
  /**
   * What services hook into:
   *   "project" (dir | null)   the open project changed
   *   "session-closed" (dir)   a project's session ended (closed, or reaped in the background)
   *   "turn-end" (dir, chat)   the agent finished a turn in that project
   *   "turn-ask" (dir, chat, waiting)   the agent asked for a yes or no (true), or got its answer (false)
   *   "edited" (dir, file)     the agent or the code pane changed a file
   *   "dispose" ()             the app is quitting
   *   "windows" (count)        a window connected or went away
   */
  readonly hooks = new EventEmitter();
  /** Chats whose turns run somewhere else (a cloud session). Whoever sets this answers for them. */
  remote?: RemoteChats;
  /** Set by the worktrees service: what the window shows of the open project's worktrees. */
  worktreeState: (() => AppState["worktrees"]) | undefined;
  /** Set by the worktrees service: true for an idle background session worth keeping (a worktree the user was just in). */
  keepSession: ((dir: string) => boolean) | undefined;

  constructor(readonly opts: AppOptions) {
    this.log = opts.log ?? (() => undefined);
    this.store = new Store(opts.dataDir);
    this.settings = new SettingsStore(opts.dataDir);
    this.ui = new JsonFile<Record<string, unknown>>(path.join(opts.dataDir, "ui.json"), {}, 300);
    this.register("app", this.api() as unknown as Service);
  }

  // ---- plumbing ---------------------------------------------------------------

  register(name: string, service: Service): void {
    this.services.set(name, service);
  }

  /** Runs one call from the shell. Throws with a message fit to show. */
  async call(service: string, method: string, args: unknown[]): Promise<unknown> {
    const impl = this.services.get(service);
    const fn = impl && Object.prototype.hasOwnProperty.call(impl, method) ? impl[method] : undefined;
    if (typeof fn !== "function") throw new Error(`Unknown call ${service}.${method}`);
    return await (fn as (...a: unknown[]) => unknown).apply(impl, args);
  }

  /** Subscribes one window. Returns the unsubscribe. */
  listen(fn: (msg: ToShell) => void): () => void {
    this.listeners.add(fn);
    this.hooks.emit("windows", this.listeners.size);
    return () => {
      this.listeners.delete(fn);
      this.hooks.emit("windows", this.listeners.size);
    };
  }

  /** How many windows are connected right now. */
  get windows(): number {
    return this.listeners.size;
  }

  /** Sends a chat event to the windows showing `root`. For chats kept outside the project's own store (see `remote`). */
  postEvent(root: string, event: ChatEvent): void {
    if (this.current === root && !this.disposed) this.post({ type: "event", event });
  }

  private post(msg: ToShell): void {
    for (const fn of this.listeners) fn(msg);
  }

  push(service: string, name: string, data: unknown): void {
    this.post({ type: "push", service, name, data });
  }

  /** Sends fresh state once, after whatever is changing it has finished. */
  pushState(): void {
    if (this.statePending) return;
    this.statePending = true;
    queueMicrotask(() => {
      this.statePending = false;
      if (!this.disposed) this.post({ type: "state", state: this.state() });
    });
  }

  boot(): { state: AppState; ui: Record<string, unknown> } {
    return { state: this.state(), ui: this.ui.value };
  }

  setUpdate(update: UpdateState): void {
    this.update = update;
    this.pushState();
  }

  /** The open project's folder. Services use it to refuse calls made on the home screen. */
  root(): string {
    if (!this.current) throw new Error("No project is open");
    return this.current;
  }

  session(): Session | undefined {
    return this.current ? this.sessions.get(this.current) : undefined;
  }

  /** The live session of any folder, open in the window or working in the background. */
  sessionAt(dir: string): Session | undefined {
    return this.sessions.get(dir);
  }

  /**
   * Stops everything running for a folder that is not the open one (before its worktree is removed), and waits
   * until the agents that worked there have really ended, also when the session was closed a moment ago: on
   * Windows the folder cannot be moved or deleted before that.
   */
  async endSession(dir: string): Promise<void> {
    if (dir === this.current) return;
    await this.disposeSession(dir);
    await this.leaving.get(dir);
  }

  /** Folders whose session was closed and whose agent processes are still on their way out. */
  private readonly leaving = new Map<string, Promise<void>>();

  /** Where a folder's always-allowed commands are kept: a worktree shares its project's, so nothing is asked twice. */
  private rulesHome(dir: string): string {
    const parent = this.store.project(dir)?.worktree?.parent;
    return parent && this.store.project(parent) ? parent : dir;
  }

  // ---- state ------------------------------------------------------------------

  private modifierLabel(): string {
    const m = this.settings.get().modifier;
    const mac = process.platform === "darwin";
    return m === "alt" ? (mac ? "⌥" : "Alt") : m === "meta" ? (mac ? "⌘" : "Win") : m === "ctrl" ? "Ctrl" : "Shift";
  }

  private preview(): AppState["preview"] {
    const s = this.session();
    if (!s) return { origin: "", state: "off", stamped: null };
    const run = s.run?.info;
    if (s.dev) {
      const state: PreviewState = s.dev.state;
      return { origin: s.proxy.origin, state, detail: s.dev.detail, stamped: s.stamped, run };
    }
    if (!s.external) {
      const detail = run?.status === "ask" ? "Have a look at what the preview would run, then start it." : "This project has no dev script or page to show. Set a run command if it has a preview.";
      return { origin: s.proxy.origin, state: "off", detail, stamped: null, run };
    }
    return s.externalUp
      ? { origin: s.proxy.origin, state: "ready", stamped: s.stamped, external: s.external, run }
      : { origin: s.proxy.origin, state: "off", detail: `Nothing is answering at ${s.external}. Start your dev server, then try again.`, stamped: null, external: s.external, run };
  }

  state(): AppState {
    const root = this.current;
    const s = this.session();
    const chats = root ? this.store.chatsFor(root) : undefined;
    const link = root ? this.store.project(root)?.worktree : undefined;
    /** True for the project's own folder and for its worktrees. */
    const within = (dir: string, project: string): boolean => samePath(dir, project) || samePath(this.store.project(dir)?.worktree?.parent ?? "", project);
    const running = (c: Chat): boolean => c.items.some((i) => i.kind === "agent" && i.state === "running");
    const waiting = (c: Chat): boolean => c.items.some((i) => i.kind === "agent" && i.state === "running" && i.blocks.some((b) => b.type === "ask" && b.state === "pending"));
    const queues: Record<string, Queued[]> = {};
    for (const [chat, list] of s?.queues ?? []) if (list.length) queues[chat] = list.map((q) => ({ id: q.id, text: q.text, images: q.images.length }));
    return {
      version: this.opts.version,
      platform: process.platform === "darwin" ? "mac" : process.platform === "win32" ? "win" : "linux",
      desktop: !!this.opts.desktop,
      project: root
        ? {
            // A worktree reads as its project and its branch, not as the name of the folder it happens to live in.
            name: link ? `${path.basename(link.parent)} · ${link.branch ?? path.basename(root)}` : path.basename(root),
            path: root,
            next: s?.next ?? !!findNextRoot(root),
            ...(link ? { worktree: { parent: link.parent, branch: link.branch ?? null } } : {}),
          }
        : null,
      projects: this.store
        .recents()
        // A worktree is listed under its project, not as a project of its own.
        .filter((r) => !r.worktree && fs.existsSync(r.path))
        .map((r) => ({
          name: path.basename(r.path),
          path: r.path,
          current: !!root && within(root, r.path),
          running: [...this.sessions.values()].some((x) => within(x.root, r.path) && x.tasks.busy > 0) || undefined,
        })),
      chats: chats
        ? chats
            .list()
            .filter((c) => c.items.length > 0 || c.id === chats.active)
            .map((c) => ({ id: c.id, title: c.title, updatedAt: c.updatedAt, running: running(c) || undefined, waiting: waiting(c) || undefined, cloud: c.cloud ? true : undefined }))
        : [],
      active: chats?.active,
      preview: this.preview(),
      settings: this.settings.get(),
      models: MODELS,
      modifier: this.modifierLabel(),
      problem: this.problem,
      queues,
      rules: root ? (this.store.project(this.rulesHome(root))?.rules ?? []) : [],
      update: this.update,
      worktrees: this.worktreeState?.(),
    };
  }

  // ---- sessions ---------------------------------------------------------------

  private contextFor(dir: string): string {
    let text = this.contexts.get(dir);
    if (text === undefined) {
      text = projectContext(dir);
      this.contexts.set(dir, text);
    }
    // What the project is comes first: the agent must not assume a stack the project does not use.
    const note = this.notes.get(dir);
    return note ? (text ? `${note}\n\n${text}` : note) : text;
  }

  private engineSettings(dir: string, next: boolean): Settings {
    const s = this.settings.get();
    return {
      claudeCommand: s.claudePath || "claude",
      quickModel: s.quickModel,
      fullModel: s.fullModel,
      chatModel: s.model,
      chatEffort: clampEffort(s.model, s.effort),
      permission: s.permission,
      quickCrop: s.quickCrop,
      modifier: s.modifier,
      subscriptionOnly: true,
      projectContext: this.contextFor(dir),
      next,
      runFolder: this.sessions.get(dir)?.run?.info.config?.cwd,
      // False for a project with nothing to show. One still waiting for its first look has a preview coming.
      preview: this.shows.get(dir) !== false,
    };
  }

  private emit(s: Session, event: ChatEvent): void {
    s.chats.apply(event);
    if (this.current === s.root) this.post({ type: "event", event });
  }

  /** Starts the proxy, the Claude pool and the dev server for a project. */
  private ensureSession(dir: string): Promise<Session> {
    const live = this.sessions.get(dir);
    if (live) return Promise.resolve(live);
    let starting = this.starting.get(dir);
    if (!starting) {
      starting = this.startSession(dir).finally(() => this.starting.delete(dir));
      this.starting.set(dir, starting);
    }
    return starting;
  }

  private async startSession(dir: string): Promise<Session> {
    const next = !!findNextRoot(dir);
    const external = this.store.project(dir)?.devServerUrl?.trim() || undefined;
    const overlayFile = path.join(this.opts.dist, "overlay.js");
    const editor = new AppEditor(dir, (name, data) => {
      if (this.current === dir) this.push("editor", name, data);
      if (name === "changed" || name === "removed") this.hooks.emit("edited", dir, (data as { file: string }).file);
    });
    const proxy = new PreviewProxy({
      // Port 9 (discard) until the dev server has a port: the shell shows its own waiting state meanwhile.
      target: external ?? "http://127.0.0.1:9",
      overlay: () => fs.readFileSync(overlayFile),
      greeting: () => tasks.greeting(),
    });
    const tasks = new TaskManager({
      editor,
      send: (msg) => proxy.broadcast(msg),
      log: this.log,
      settings: () => this.engineSettings(dir, next),
      scratch: path.join(this.opts.dataDir, "scratch"),
      page: (url, stamped) => {
        session.stamped = stamped;
        if (this.current === dir) this.push("preview", "url", { url });
        this.pushState();
      },
      journal: (e) => this.journal(session, e),
      capabilities: (caps) => {
        if (this.current === dir) this.push("claude", "capabilities", caps);
      },
    });
    const session: Session = {
      root: dir,
      next,
      proxy,
      tasks,
      editor,
      chats: this.store.chatsFor(dir),
      external,
      externalUp: false,
      stamped: null,
      logs: "",
      turns: new Map(),
      bases: new Map(),
      queues: new Map(),
    };
    proxy.on("message", (msg) => tasks.onMessage(msg));
    // Before the agent's processes start: they are told what the project is.
    this.wirePreview(session);
    await tasks.start();
    const port = await proxy.start();

    this.log(`session for ${dir}: proxy on ${proxy.origin} (port ${port}) -> ${session.external ?? (session.dev ? "managed dev server" : "nothing")}`);
    if (this.disposed) {
      tasks.dispose();
      void proxy.stop();
      throw new Error("The app is closing");
    }
    this.sessions.set(dir, session);
    return session;
  }

  /**
   * Works out what the project's preview is and builds what runs it. Nothing is started here, and a command that
   * came from the project's files is not even built until the user has approved it (see host/run.ts).
   */
  private wirePreview(session: Session): void {
    const dir = session.root;
    const made = this.made.has(dir);
    const run = resolveRun(this.store, dir, { unasked: this.opts.runUnasked || made });
    // Written by CodeCork a moment ago: remember the approval, so the project also starts by itself next time.
    if (made && run.info.status === "ok" && run.info.config && !this.store.project(dir)?.run) this.store.patch(dir, { run: { ...run.info.config, auto: true } });
    session.run = run;
    this.notes.set(dir, run.note);
    this.shows.set(dir, run.info.status !== "none");
    session.dev = undefined;
    session.stamped = null;
    session.externalUp = false;
    session.external = run.info.status === "own" ? run.info.config?.url : undefined;
    // Port 9 (discard) while there is nothing to show: the shell has its own states for that.
    session.proxy.setTarget(session.external ?? "http://127.0.0.1:9");
    if (!run.spec) return;
    const stampDir = this.opts.stampDir ?? path.join(this.opts.dist, "stamp");
    // The stamps name files relative to the folder the server runs in, so they are only used when that is the project.
    const preload = session.next && this.settings.get().stamping && run.spec.kind === "command" && samePath(run.spec.cwd, dir) ? path.join(stampDir, "preload.cjs") : undefined;
    const dev = new DevServer({ root: dir, preload, log: this.log, run: run.spec });
    session.dev = dev;
    dev.on("state", (state) => {
      if (session.dev !== dev) return;
      if (state === "ready") session.proxy.setTarget(dev.url);
      else session.stamped = null;
      if (this.current === dir) this.push("preview", "state", { state });
      this.pushState();
    });
    dev.on("log", (text) => {
      if (session.dev !== dev) return;
      session.logs = (session.logs + text).slice(-LOG_TAIL);
      if (this.current === dir) this.push("preview", "log", { text });
    });
    dev.on("installed", (command: string) => {
      // An install with nothing on disk to check for is not repeated on every start: not by this server on a
      // restart, and not by the next one.
      if (run.spec?.install === command) run.spec.installed = true;
      if (run.info.installs) {
        run.info = { ...run.info, installs: undefined };
        this.pushState();
      }
      const stored = this.store.project(dir)?.run;
      if (stored && stored.install === command) this.store.patch(dir, { run: { ...stored, installed: command } });
    });
  }

  /**
   * The Run setting changed: stops what was running and wires the preview again. Chats and the agent are left
   * alone, so this is safe while a turn runs.
   */
  rewirePreview(dir: string): Promise<void> {
    const s = this.sessions.get(dir);
    if (!s) return Promise.resolve();
    const step = async (): Promise<void> => {
      const old = s.dev;
      s.dev = undefined;
      await old?.stop().catch(() => undefined);
      if (this.sessions.get(dir) !== s || this.disposed) return;
      s.logs = "";
      this.wirePreview(s);
      // Spare agent processes were told about the old setting.
      s.tasks.refresh();
      if (this.current === dir) {
        this.push("preview", "state", { state: "off" });
        void this.startPreview(s);
      }
      this.pushState();
    };
    // One at a time: two changes in a row must not leave a server running that nothing points at.
    const turn = (s.rewiring ?? Promise.resolve()).then(step, step);
    s.rewiring = turn;
    void turn.finally(() => {
      if (s.rewiring === turn) s.rewiring = undefined;
    });
    return turn;
  }

  /** Looks at a project again where nothing runs yet: the agent may just have given it something to run. */
  refreshRun(dir: string): void {
    const s = this.sessions.get(dir);
    if (!s || s.dev || s.external || s.rewiring) return;
    const fresh = resolveRun(this.store, dir, { unasked: this.opts.runUnasked || this.made.has(dir) });
    if (JSON.stringify(fresh.info) !== JSON.stringify(s.run?.info)) void this.rewirePreview(dir);
  }

  private async startPreview(s: Session, restart = false): Promise<void> {
    if (s.dev) {
      await (restart ? s.dev.restart() : s.dev.start());
    } else if (s.external) {
      s.externalUp = await listening(s.external);
      this.pushState();
    }
  }

  private async disposeSession(dir: string): Promise<void> {
    const s = this.sessions.get(dir);
    if (!s) return;
    this.sessions.delete(dir);
    this.hooks.emit("session-closed", dir);
    s.chats.flush();
    s.tasks.dispose();
    const stopped = Promise.all([s.proxy.stop(), s.dev?.stop()]).catch(() => undefined);
    // Closing does not wait for the agents to be gone; `endSession` does, whoever closed the session.
    const left = Promise.all([stopped, s.tasks.gone()]).then(() => {
      if (this.leaving.get(dir) === left) this.leaving.delete(dir);
    });
    this.leaving.set(dir, left);
    await stopped;
  }

  /** Closes background projects that have nothing running. */
  private reap(): void {
    for (const s of this.sessions.values()) {
      if (s.root !== this.current && s.tasks.busy === 0 && ![...s.queues.values()].some((q) => q.length) && !this.keepSession?.(s.root)) void this.disposeSession(s.root);
    }
  }

  // ---- the thread ---------------------------------------------------------------

  /** Turns the engine's account of a turn into chat events. */
  private journal(s: Session, e: Journal): void {
    // A process on its way out can still report after the app has saved and closed: that must not schedule another write.
    if (this.closed) return;
    if (e.type === "start") {
      const chat = e.chat ?? s.chats.ensure().id;
      s.turns.set(e.turn, chat);
      const usage = s.chats.get(chat)?.usage;
      s.bases.set(chat, { cost: usage?.cost ?? 0, turns: usage?.turns ?? 0 });
      if (e.mode !== "chat") {
        // A selection in the preview: the request shows up in the thread as if it had been typed there.
        const first = (s.chats.get(chat)?.items.length ?? 0) === 0;
        this.emit(s, { type: "user", chat, item: { kind: "user", id: `u${e.turn}`, text: e.prompt, circle: e.circle } });
        if (first) this.emit(s, { type: "title", chat, title: titleFrom(e.prompt) });
      }
      this.emit(s, { type: "start", chat, turn: e.turn });
      this.pushState();
      return;
    }
    // An undo comes after its turn has ended and been let go of: the chat is found by the turn it holds.
    // So does the news that a helper sent off in an earlier turn has finished.
    const chat = s.turns.get(e.turn) ?? (e.type === "undone" || e.type === "agent-patch" ? s.chats.list().find((c) => c.items.some((i) => i.kind === "agent" && i.id === e.turn))?.id : undefined);
    if (!chat) return;
    switch (e.type) {
      case "end":
        if (e.state === "failed" && /Claude Code (CLI not found|is not logged in)/.test(e.detail ?? "")) this.problem = e.detail;
        else if (e.state === "done") this.problem = undefined;
        this.emit(s, { type: "end", chat, turn: e.turn, state: e.state, detail: e.detail, ms: e.ms, undoable: e.undoable });
        s.turns.delete(e.turn);
        this.hooks.emit("turn-end", s.root, chat);
        this.pushState();
        // The next queued message, once the engine has let go of the turn.
        setTimeout(() => this.drain(s, chat), 0);
        break;
      case "usage": {
        const base = s.bases.get(chat) ?? { cost: 0, turns: 0 };
        const usage: Usage = {
          context: e.context,
          window: e.window,
          input: e.input,
          output: e.output,
          cacheRead: e.cacheRead,
          cacheWrite: e.cacheWrite,
          cost: base.cost + e.cost,
          turns: base.turns + (e.final ? 1 : 0),
        };
        this.emit(s, { type: "usage", chat, usage });
        break;
      }
      case "session":
        this.emit(s, { type: "config", chat, session: e.session });
        break;
      case "ask":
        this.emit(s, { type: "ask", chat, turn: e.turn, block: e.block });
        this.hooks.emit("turn-ask", s.root, chat, true);
        this.pushState();
        break;
      case "answer":
        this.emit(s, { type: "answer", chat, turn: e.turn, id: e.id, state: e.state });
        this.hooks.emit("turn-ask", s.root, chat, false);
        this.pushState();
        break;
      case "delta":
        this.emit(s, { type: "delta", chat, turn: e.turn, text: e.text });
        break;
      case "text":
        this.emit(s, { type: "text", chat, turn: e.turn, text: e.text, parent: e.parent });
        break;
      case "tool":
        this.emit(s, { type: "tool", chat, turn: e.turn, block: e.block, parent: e.parent });
        break;
      case "agent":
        this.emit(s, { type: "agent", chat, turn: e.turn, block: e.block });
        break;
      case "agent-patch":
        this.emit(s, { type: "agent-patch", chat, turn: e.turn, id: e.id, patch: e.patch });
        break;
      case "mark":
        this.emit(s, { type: "mark", chat, turn: e.turn, block: e.block });
        break;
      case "patch":
        this.emit(s, { type: "patch", chat, turn: e.turn, id: e.id, patch: e.patch });
        break;
      case "todo":
        this.emit(s, { type: "todo", chat, turn: e.turn, items: e.items });
        break;
      case "undone":
        this.emit(s, { type: "undone", chat, turn: e.turn });
        break;
    }
  }

  private configOf(chat: Chat, plan = false): ChatConfig {
    const s = this.settings.get();
    const model = chat.model ?? s.model;
    return { model, effort: clampEffort(model, chat.effort ?? s.effort), permission: plan ? "plan" : (chat.permission ?? s.permission) };
  }

  /** Hands one message to the engine. The chat must not be busy. */
  private dispatch(s: Session, chat: Chat, text: string, images: string[], opts: { note?: string; files?: string[]; plan?: boolean } = {}): void {
    const turn = id();
    const first = chat.items.length === 0;
    // Taken before the new message joins the thread: it is what a process that has not seen the chat needs.
    const history = first ? undefined : transcript(chat);
    const files = (opts.files ?? []).filter((f) => typeof f === "string" && s.editor.abs(f)).slice(0, 20);
    const pointed = files.length ? `The user pointed at ${files.length === 1 ? "this file" : "these files"}: ${files.join(", ")}` : undefined;
    const context = [opts.note, pointed].filter(Boolean).join("\n\n") || undefined;
    this.emit(s, { type: "user", chat: chat.id, item: { kind: "user", id: `u${turn}`, text, images: images.length || undefined } });
    if (first) this.emit(s, { type: "title", chat: chat.id, title: titleFrom(text) });
    void this.startPreview(s);
    void s.tasks
      .sendChat({
        chat: chat.id,
        turn,
        text,
        images: toBlocks(images),
        context,
        config: this.configOf(chat, opts.plan),
        session: chat.session,
        transcript: history,
        rules: this.store.project(this.rulesHome(s.root))?.rules ?? [],
      })
      .catch((err: Error) => this.log(`chat failed: ${err.message}`));
  }

  private drain(s: Session, chatId: string): void {
    if (this.disposed || s.tasks.chatBusy(chatId)) return;
    const queue = s.queues.get(chatId);
    const next = queue?.shift();
    const chat = s.chats.get(chatId);
    if (!next || !chat) {
      if (s.root !== this.current) this.reap();
      return;
    }
    this.dispatch(s, chat, next.text, next.images, { files: next.files });
    this.pushState();
  }

  private async send(req: SendRequest): Promise<{ chat: string } | { error: string }> {
    // Cut on a whole character: half of a surrogate pair is not valid text to hand to the CLI.
    const text = typeof req?.text === "string" ? req.text.slice(0, MAX_TEXT).replace(/[\uD800-\uDBFF]$/, "") : "";
    const images = (Array.isArray(req?.images) ? req.images : []).filter((i) => typeof i === "string" && i.startsWith("data:image/") && i.length < MAX_IMAGE_CHARS).slice(0, MAX_IMAGES);
    if (!text.trim() && images.length === 0) return { error: "Nothing to send" };
    if (req.scratch || !this.current) return this.newProject(text, images);
    if (typeof req.chat === "string" && this.remote?.owns(req.chat)) return this.remote.send(req.chat, text, images);
    // Checked here, not when the message is used: a queued one is handed over later, where nothing could catch a bad list.
    const files = Array.isArray(req.files) ? req.files.filter((f) => typeof f === "string").slice(0, 20) : undefined;
    const s = await this.ensureSession(this.current);
    const chat = (typeof req.chat === "string" ? s.chats.get(req.chat) : undefined) ?? s.chats.ensure();
    if (s.tasks.chatBusy(chat.id)) {
      const queue = s.queues.get(chat.id) ?? [];
      if (queue.length >= 20) return { error: "Too many messages are waiting" };
      queue.push({ id: id(), text, images, files });
      s.queues.set(chat.id, queue);
      this.pushState();
      return { chat: chat.id };
    }
    this.dispatch(s, chat, text, images, { files, plan: req.plan === true });
    this.pushState();
    return { chat: chat.id };
  }

  /** "Start from scratch": make the project, open it, and hand it the first message. */
  private async newProject(text: string, images: string[]): Promise<{ chat: string } | { error: string }> {
    const title = titleFrom(text).replace(/…$/, "");
    let dir: string;
    try {
      dir = uniqueDir(this.settings.get().projectsFolder, slug(text));
      scaffold(dir, title);
    } catch (err) {
      return { error: `Could not create the project: ${(err as Error).message}` };
    }
    this.log(`new project at ${dir}`);
    this.made.add(dir);
    const opened = await this.openProject(dir, true);
    if ("error" in opened) return opened;
    if ("confirm" in opened) return { error: "Could not open the new project" };
    const s = await this.ensureSession(dir);
    const chat = s.chats.ensure(true);
    this.dispatch(s, chat, text, images, { note: STARTER_NOTE });
    this.pushState();
    return { chat: chat.id };
  }

  // ---- runs nobody typed --------------------------------------------------------

  /**
   * Starts a chat in a project by itself, for a scheduled task. The project need not be the open one, and
   * nothing in the window moves. What comes of it is an ordinary chat: it can be opened, read and continued.
   * Rejects with a message fit to show when the run cannot start.
   */
  async startRun(dir: string, run: RunRequest): Promise<{ chat: string }> {
    if (this.disposed) throw new Error("CodeCork is closing");
    // The same folder may be spelled differently where names ignore case: use the spelling a live session has.
    const root = [this.current, ...this.sessions.keys()].find((k) => k && samePath(k, dir)) ?? dir;
    const s = await this.ensureSession(root);
    const model = run.model ?? this.settings.get().model;
    const wanted = run.chat && /^[\w-]{1,64}$/.test(run.chat) && !s.chats.get(run.chat) ? run.chat : id();
    const chat: Chat = { ...newChat(wanted), title: run.title.replace(/\s+/g, " ").trim().slice(0, 80) || "Scheduled run", model: run.model, effort: run.effort ? (clampEffort(model, run.effort) ?? undefined) : undefined, permission: run.permission };
    s.chats.add(chat);
    const turn = id();
    const text = run.text.slice(0, MAX_TEXT).replace(/[\uD800-\uDBFF]$/, "");
    this.emit(s, { type: "user", chat: chat.id, item: { kind: "user", id: `u${turn}`, text } });
    // The dev server is left as it is: a run in a project that is not open should not start one.
    void s.tasks
      .sendChat({ chat: chat.id, turn, text, context: run.context, config: this.configOf(chat), rules: this.store.project(s.root)?.rules ?? [], timeout: run.timeout })
      .catch((err: Error) => this.log(`scheduled run failed: ${err.message}`));
    this.pushState();
    return { chat: chat.id };
  }

  /** Stops a run started with `startRun`, wherever its project is. */
  stopRun(dir: string, chat: string): void {
    const s = [...this.sessions.values()].find((x) => samePath(x.root, dir));
    if (!s) return;
    s.queues.delete(chat);
    s.tasks.stopChat(chat);
    this.pushState();
  }

  // ---- projects -----------------------------------------------------------------

  async openProject(target: string, trusted?: boolean): Promise<{ ok: true } | { error: string } | { confirm: string }> {
    if (typeof target !== "string" || !target.trim()) return { error: "No folder given" };
    const picked = path.resolve(target.replace(/^~(?=$|[\\/])/, os.homedir()));
    let stat: fs.Stats;
    try {
      stat = fs.statSync(picked);
    } catch {
      this.store.forget(picked);
      this.pushState();
      return { error: "That folder no longer exists" };
    }
    if (!stat.isDirectory()) return { error: "That is a file, not a folder" };
    // A monorepo: work in the Next.js app inside it, unless several apps qualify. Then the folder itself is the
    // project, and its Run setting says which app the preview shows.
    const dir = (severalApps(picked) ? null : findNextRoot(picked)) ?? picked;
    if (this.current && samePath(this.current, dir)) return { ok: true };
    // A folder already in the list has been opened before; a new one waits for a yes.
    if (this.opts.confirmNewFolders && trusted !== true && !this.store.project(dir)) return { confirm: dir };
    this.store.touch(dir);
    this.store.setLast(dir);
    this.current = dir;
    this.hooks.emit("project", dir);
    this.reap();
    this.pushState();
    try {
      const s = await this.ensureSession(dir);
      if (this.current === dir) void this.startPreview(s);
    } catch (err) {
      this.log(`failed to start ${dir}: ${(err as Error).stack ?? err}`);
      if (this.current === dir) {
        this.current = null;
        this.hooks.emit("project", null);
      }
      this.pushState();
      return { error: `Could not open the project: ${(err as Error).message}` };
    }
    this.pushState();
    return { ok: true };
  }

  async closeProject(): Promise<void> {
    this.current = null;
    this.hooks.emit("project", null);
    this.store.setLast(undefined);
    this.reap();
    this.pushState();
  }

  /** Reopens the project that was open last time, if it is still there. */
  async restore(explicit?: string, trusted = true): Promise<void> {
    const dir = explicit ?? this.store.last;
    if (!dir || !fs.existsSync(dir)) return;
    // The one that was open last time needs no question. One handed over at launch may: the window asks when it is up.
    const r = await this.openProject(dir, explicit ? trusted : true);
    if ("confirm" in r) this.asking = r.confirm;
  }

  /** A folder waiting for a yes since launch; handed to the window once. */
  private asking: string | null = null;

  private browse(dir?: string): DirListing {
    const at = path.resolve(typeof dir === "string" && dir ? dir.replace(/^~(?=$|[\\/])/, os.homedir()) : os.homedir());
    let names: fs.Dirent[] = [];
    try {
      names = fs.readdirSync(at, { withFileTypes: true });
    } catch {
      /* unreadable: show it as empty */
    }
    const dirs = names
      .filter((d) => d.isDirectory() && !d.name.startsWith(".") && d.name !== "node_modules")
      .map((d) => d.name)
      .sort((a, b) => a.localeCompare(b));
    const parent = path.dirname(at);
    return { path: at, parent: parent === at ? null : parent, dirs, next: !!findNextRoot(at) };
  }

  // ---- the app service ----------------------------------------------------------

  private api(): AppApi {
    const chats = (): ChatStore | undefined => (this.current ? this.store.chatsFor(this.current) : undefined);
    return {
      state: () => this.state(),
      send: (req) => this.send(req),
      stop: (chat) => {
        if (typeof chat === "string" && this.remote?.owns(chat)) return this.remote.stop(chat);
        const s = this.session();
        if (!s) return;
        // Stop means stop: what was waiting behind the turn goes too.
        s.queues.delete(chat);
        s.tasks.stopChat(chat);
        this.pushState();
      },
      answer: (chat, ask, allow, always) => {
        if (typeof chat === "string" && this.remote?.owns(chat)) return this.remote.answer(chat, ask, !!allow);
        const s = this.session();
        if (!s) return;
        let rule: string | undefined;
        if (allow && always) {
          for (const item of s.chats.get(chat)?.items ?? []) {
            if (item.kind !== "agent") continue;
            const block = item.blocks.find((b) => b.type === "ask" && b.id === ask);
            // Only a question that is still open can be answered "always": a stale button must not add a rule.
            if (block?.type === "ask" && block.state === "pending") rule = block.rule;
          }
          if (rule) {
            const home = this.rulesHome(s.root);
            const rules = this.store.project(home)?.rules ?? [];
            if (!rules.includes(rule)) this.store.patch(home, { rules: [...rules, rule].slice(-200) });
          }
        }
        s.tasks.answer(chat, ask, !!allow, rule);
        this.pushState();
      },
      configure: (chatId, patch) => {
        const s = this.session();
        const chat = s?.chats.get(chatId);
        if (!s || !chat) return;
        const clean = cleanConfig(patch);
        if (!clean) return;
        const model = clean.model ?? chat.model ?? this.settings.get().model;
        // An effort the new model does not have falls to the nearest it does.
        const effort = clean.effort ?? chat.effort;
        if (effort) clean.effort = clampEffort(model, effort) ?? undefined;
        this.emit(s, { type: "config", chat: chatId, ...clean });
      },
      chat: (chatId) => chats()?.get(chatId) ?? (typeof chatId === "string" ? this.remote?.chat(chatId) : undefined) ?? null,
      newChat: () => {
        const store = chats();
        if (!store) return null;
        const chat = store.blank();
        store.open(chat.id);
        this.pushState();
        return chat;
      },
      activate: (chatId) => {
        const store = chats();
        if (!store?.get(chatId) || store.active === chatId) return;
        store.open(chatId);
        this.pushState();
      },
      deleteChat: (chatId) => {
        const s = this.session();
        s?.queues.delete(chatId);
        s?.tasks.closeChat(chatId);
        chats()?.remove(chatId);
        this.pushState();
      },
      renameChat: (chatId, title) => {
        const s = this.session();
        const clean = typeof title === "string" ? title.replace(/\s+/g, " ").trim().slice(0, 80) : "";
        if (!s || !clean || !s.chats.get(chatId)) return;
        this.emit(s, { type: "title", chat: chatId, title: clean });
        this.pushState();
      },
      forkChat: (chatId, upto) => {
        const store = chats();
        const from = store?.get(chatId);
        if (!store || !from) return null;
        const end = upto ? from.items.findIndex((i) => i.id === upto) : -1;
        const items = structuredClone(end >= 0 ? from.items.slice(0, end + 1) : from.items);
        for (const item of items) {
          if (item.kind !== "agent") continue;
          if (item.state === "running") item.state = "stopped";
          item.undoable = false;
        }
        const now = Date.now();
        // No session: the copy starts a process of its own and is told the story so far.
        const copy: Chat = { id: id(), title: `${from.title.replace(/ \(copy\)$/, "")} (copy)`.slice(0, 80), createdAt: now, updatedAt: now, items, model: from.model, effort: from.effort, permission: from.permission };
        store.add(copy);
        store.open(copy.id);
        this.pushState();
        return copy;
      },
      exportChat: (chatId) => {
        const chat = chats()?.get(chatId);
        return chat ? toMarkdown(chat) : "";
      },
      unqueue: (chatId, queued) => {
        const s = this.session();
        const queue = s?.queues.get(chatId);
        if (!s || !queue) return;
        s.queues.set(chatId, queue.filter((q) => q.id !== queued));
        this.pushState();
      },
      undo: async (turn) => (await this.session()?.tasks.undo(turn)) ?? false,
      openProject: (target, trusted) => this.openProject(target, trusted === true),
      waitingFolder: async () => {
        const dir = this.asking;
        this.asking = null;
        return dir;
      },
      closeProject: () => this.closeProject(),
      forgetProject: (target) => {
        if (typeof target !== "string") return;
        // Removing a project while one of its worktrees is in front closes that too.
        if (this.current && (samePath(this.current, target) || samePath(this.store.project(this.current)?.worktree?.parent ?? "", target))) void this.closeProject();
        this.store.forget(target);
        this.pushState();
      },
      pickFolder: async () => (await this.opts.platform?.pickFolder?.()) ?? null,
      browse: (dir) => this.browse(dir),
      restartPreview: async () => {
        const s = this.session();
        if (s) await this.startPreview(s, true);
      },
      logs: () => this.session()?.logs ?? "",
      setDevServer: async (url) => {
        const root = this.current;
        if (!root) return;
        const given = typeof url === "string" ? url.trim() : "";
        // The proxy is built around this address: one it cannot parse would stop the project from opening at all.
        const clean = given ? devServerAddress(given) : "";
        if (clean === null) throw new Error("Use an address like http://localhost:3000");
        // Managed and external servers are wired differently: start the project over with the new choice.
        const s = this.sessions.get(root);
        if (s && s.tasks.busy > 0) throw new Error("Wait for the running turn to finish, then try again");
        this.store.patch(root, { devServerUrl: clean || undefined });
        await this.disposeSession(root);
        if (this.current === root) {
          const fresh = await this.ensureSession(root);
          void this.startPreview(fresh);
        }
        this.pushState();
      },
      openExternal: (target) => {
        if (typeof target !== "string") return;
        const s = this.session();
        const url = /^https?:\/\//i.test(target) ? target : s ? s.proxy.origin + (target.startsWith("/") ? target : "/") : "";
        if (!url) return;
        // In a browser there is no system to hand the link to: the window opens it itself.
        if (this.opts.platform?.openExternal) this.opts.platform.openExternal(url);
        else this.push("app", "open", { url });
      },
      openIn: async (editor) => {
        const dir = this.root();
        const known: Record<string, { bin: string; mac: string; name: string }> = {
          vscode: { bin: "code", mac: "Visual Studio Code", name: "VS Code" },
          cursor: { bin: "cursor", mac: "Cursor", name: "Cursor" },
          zed: { bin: "zed", mac: "Zed", name: "Zed" },
          windsurf: { bin: "windsurf", mac: "Windsurf", name: "Windsurf" },
        };
        if (editor === "folder") {
          this.opts.platform?.reveal?.(dir);
          return { ok: true as const };
        }
        const target = typeof editor === "string" && Object.prototype.hasOwnProperty.call(known, editor) ? known[editor]! : null;
        if (!target) return { error: "Unknown editor" };
        const win = process.platform === "win32";
        /** `byExit`: the launcher always starts (a shell, or macOS `open`), so only its exit code says whether the editor did. */
        const run = (cmd: string, args: string[], byExit: boolean): Promise<boolean> =>
          new Promise((resolve) => {
            // Windows installs these as .cmd shims, which only a shell can start; under a shell a path needs its own quotes.
            const child = spawn(cmd, win ? args.map((a) => `"${a.replace(/"/g, "")}"`) : args, { stdio: "ignore", detached: !win, shell: win, windowsHide: true });
            child.once("error", () => resolve(false));
            if (!byExit) {
              child.once("spawn", () => {
                child.unref();
                resolve(true);
              });
              return;
            }
            // An editor that stays in the foreground never exits: after a moment, take that as started.
            const started = setTimeout(() => {
              child.unref();
              resolve(true);
            }, 2500);
            child.once("exit", (code) => {
              clearTimeout(started);
              resolve(code === 0);
            });
          });
        if (await run(target.bin, [dir], win)) return { ok: true as const };
        // On a Mac the command-line helper is often not installed even though the app is.
        if (process.platform === "darwin" && (await run("open", ["-a", target.mac, dir], true))) return { ok: true as const };
        return { error: `Could not start ${target.name}. Is it installed?` };
      },
      reveal: (file) => {
        const s = this.session();
        const full = s && typeof file === "string" ? s.editor.abs(file) : null;
        if (full) this.opts.platform?.reveal?.(full);
      },
      settings: (patch) => {
        const changed = this.settings.update(patch);
        if (changed.length === 0) return;
        const engine = changed.some((k) => ["claudePath", "model", "effort", "permission", "quickModel", "fullModel"].includes(k));
        const overlay = changed.some((k) => k === "modifier" || k === "quickCrop");
        for (const s of this.sessions.values()) {
          if (engine) s.tasks.refresh();
          if (overlay) for (const msg of s.tasks.greeting()) s.proxy.broadcast(msg);
        }
        if (changed.includes("claudePath")) this.problem = undefined;
        this.pushState();
      },
      removeRule: (rule) => {
        const root = this.current && this.rulesHome(this.current);
        if (!root) return;
        this.store.patch(root, { rules: (this.store.project(root)?.rules ?? []).filter((r) => r !== rule) });
        this.pushState();
      },
      saveUi: (key, value) => {
        if (typeof key !== "string" || key.length > 200 || key === "__proto__") return;
        if (value === undefined || value === null) delete this.ui.value[key];
        else {
          if (JSON.stringify(value).length > 200_000) return;
          this.ui.value[key] = value;
        }
        this.ui.save();
      },
      restartClaude: () => {
        this.problem = undefined;
        for (const s of this.sessions.values()) s.tasks.refresh();
        this.pushState();
      },
    };
  }

  /** Saves everything and stops every child process. */
  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    this.hooks.emit("dispose");
    this.store.flush();
    this.ui.flush();
    await Promise.all([...this.sessions.keys()].map((dir) => this.disposeSession(dir)));
    this.store.flush();
    this.closed = true;
    this.listeners.clear();
  }
}

function severalApps(dir: string): boolean {
  try {
    return detect(folderProbe(dir)).pick;
  } catch {
    return false;
  }
}

function toBlocks(images: string[]): ContentBlock[] {
  return images.flatMap((url) => {
    const m = /^data:(image\/[\w.+-]+);base64,(.+)$/.exec(url);
    return m ? [{ type: "image" as const, source: { type: "base64" as const, media_type: m[1]!, data: m[2]! } }] : [];
  });
}

function cleanConfig(patch: ChatConfigPatch): ChatConfigPatch | null {
  if (!patch || typeof patch !== "object") return null;
  const out: ChatConfigPatch = {};
  if (typeof patch.model === "string" && patch.model.trim() && patch.model.length <= 80) out.model = patch.model.trim();
  if (typeof patch.effort === "string" && EFFORTS.includes(patch.effort as Effort)) out.effort = patch.effort;
  if (typeof patch.permission === "string" && PERMISSIONS.includes(patch.permission as Permission)) out.permission = patch.permission;
  return Object.keys(out).length ? out : null;
}

/** A chat as a document someone could read or paste somewhere. */
export function toMarkdown(chat: Chat): string {
  const out: string[] = [`# ${chat.title}`, ""];
  for (const item of chat.items) {
    if (item.kind === "user") {
      out.push(`**You**${item.circle ? ` (selected ${item.circle.label})` : ""}`, "", item.text, "");
      continue;
    }
    out.push("**CodeCork**", "");
    for (const b of item.blocks) {
      if (b.type === "text") out.push(b.text, "");
      else if (b.type === "tool") out.push(`- ${b.label}${b.file && !b.label.includes(b.file) ? ` \`${b.file}\`` : ""}${b.added || b.removed ? ` (+${b.added ?? 0} −${b.removed ?? 0})` : ""}`);
      else if (b.type === "todo") out.push(...b.items.map((t) => `- [${t.status === "done" ? "x" : " "}] ${t.text}`), "");
      else if (b.type === "ask") out.push(`- ${b.title}: \`${b.detail}\` (${b.state})`);
      else if (b.type === "agent") out.push(`- ${b.name}: ${b.label} (${b.state})`);
      else if (b.type === "mark" && b.mark !== "compacting") out.push("", `*${b.mark === "cleared" ? "Context cleared" : b.mark === "compacted" ? `Conversation summarised${b.detail ? ` (${b.detail})` : ""}` : "Could not summarise the conversation"}*`, "");
    }
    if (item.state === "failed" && item.detail) out.push("", `> ${item.detail}`);
    out.push("");
  }
  return out.join("\n").replace(/\n{3,}/g, "\n\n");
}
