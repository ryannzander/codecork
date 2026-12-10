/**
 * CodeCork: describe an app in a chat, watch it get built in a live preview,
 * circle anything to change it. This file wires the pieces together: the
 * shell webview, the chat store, the Claude engine, the proxy and the dev
 * server.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as vscode from "vscode";
import { titleFrom, transcript, type Chat, type ChatEvent } from "./core/chat";
import type { ContentBlock } from "./core/claude/process";
import { DevServer } from "./core/devServer";
import { listening } from "./core/net";
import { findNextRoot, projectContext } from "./core/project";
import { PreviewProxy } from "./core/proxy";
import type { Modifier } from "./core/protocol";
import { isEmptyDir, scaffold, slug, uniqueDir } from "./core/scaffold";
import { TaskManager, type Journal, type Settings } from "./core/tasks";
import type { PreviewState, ShellState, ToHost } from "./shell/protocol";
import { ClaudeCursor } from "./vscode/cursor";
import { VsCodeEditor } from "./vscode/editorPort";
import { applyLean, restoreLayout } from "./vscode/lean";
import { Shell } from "./vscode/shell";
import { Store, id } from "./vscode/store";

interface Session {
  root: string;
  proxy: PreviewProxy;
  tasks: TaskManager;
  editor: VsCodeEditor;
  /** The dev server CodeCork runs, or undefined when the user points at their own. */
  dev?: DevServer;
  /** The user's own dev server URL, when set. */
  external?: string;
  externalUp: boolean;
  previewUrl: string;
}

const MODELS = ["haiku", "sonnet", "opus"];
const QUIET_ASKED = "codecork.quietAsked";
const SHELL_VIEW = "codecork.shell";
const STARTER_NOTE =
  "This project was created a moment ago from CodeCork's blank starter: Next.js App Router, TypeScript, Tailwind CSS v4, and lucide-react for icons. app/page.tsx is a placeholder to replace. Dependencies may still be installing, so the preview can trail your first edits.";

let session: Session | undefined;
let starting: Promise<Session | undefined> | undefined;
let store: Store | undefined;

export function activate(context: vscode.ExtensionContext): void {
  const out = vscode.window.createOutputChannel("CodeCork", { log: true });
  const log = (line: string): void => out.info(line);
  const config = (): vscode.WorkspaceConfiguration => vscode.workspace.getConfiguration("codecork");

  const cursor = new ClaudeCursor();
  const shell = new Shell(context.extensionUri);
  const chats = new Store(context);
  store = chats;
  const activity = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 100);
  activity.name = "CodeCork activity";
  activity.command = "codecork.open";
  context.subscriptions.push(out, cursor, shell, activity);

  installStampingHook(context, config().get<boolean>("stamping.enabled", true));

  const workspaceRoot = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
  let root = workspaceRoot ? findNextRoot(workspaceRoot) : null;
  let stamped: boolean | null = null;
  let problem: string | undefined;
  /** Which chat each turn belongs to. */
  const turnChat = new Map<string, string>();

  let cachedContext: { root: string; text: string } | undefined;
  const contextFor = (dir: string): string => {
    if (cachedContext?.root !== dir) cachedContext = { root: dir, text: projectContext(dir) };
    return cachedContext.text;
  };
  const settings = (dir: string): Settings => ({
    claudeCommand: config().get<string>("claudePath", "claude") || "claude",
    quickModel: config().get<string>("models.quick", "haiku"),
    fullModel: config().get<string>("models.full", "sonnet"),
    chatModel: config().get<string>("models.chat", "sonnet"),
    quickCrop: config().get<boolean>("quick.screenshot", false),
    modifier: config().get<Modifier>("lassoModifier", "alt"),
    subscriptionOnly: true,
    projectContext: contextFor(dir),
  });

  // ---- what the shell shows -------------------------------------------------

  const mac = process.platform === "darwin";
  const modifierLabel = (): string => {
    const m = config().get<Modifier>("lassoModifier", "alt");
    return m === "alt" ? (mac ? "⌥" : "Alt") : m === "meta" ? (mac ? "⌘" : "Win") : m === "ctrl" ? "Ctrl" : "Shift";
  };

  const previewState = (): ShellState["preview"] => {
    const s = session;
    if (!s) return { origin: "", state: "off", stamped: null };
    if (s.dev) {
      const state: PreviewState = s.dev.state;
      return { origin: s.previewUrl, state, detail: s.dev.detail, stamped };
    }
    return s.externalUp
      ? { origin: s.previewUrl, state: "ready", stamped }
      : { origin: s.previewUrl, state: "off", detail: `Nothing is answering at ${s.external}. Start your dev server, then try again.`, stamped: null };
  };

  const buildState = (): ShellState => {
    const chat = root ? (chats.current ?? null) : null;
    const running = (c: Chat): boolean => c.items.some((i) => i.kind === "agent" && i.state === "running");
    return {
      project: root ? { name: path.basename(root), path: root } : null,
      projects: chats
        .recents()
        .filter((r) => fs.existsSync(r.path))
        .map((r) => ({ name: path.basename(r.path), path: r.path, current: !!root && path.resolve(r.path) === path.resolve(root) })),
      chats: root ? chats.list().filter((c) => c.items.length > 0 || c.id === chat?.id).map((c) => ({ id: c.id, title: c.title, updatedAt: c.updatedAt, running: running(c) })) : [],
      chat,
      busy: !!chat && !!session?.tasks.chatBusy(chat.id),
      model: config().get<string>("models.chat", "sonnet"),
      models: MODELS,
      preview: previewState(),
      modifier: modifierLabel(),
      mac,
      codeOpen: session?.editor.codeOpen ?? vscode.window.visibleTextEditors.some((e) => e.viewColumn !== undefined),
      problem,
      quietOffer: !vscode.workspace.workspaceFolders && config().get<string>("leanLayout", "workspace") === "workspace" && !context.globalState.get<boolean>(QUIET_ASKED),
    };
  };

  const pushState = (): void => shell.post({ type: "state", state: buildState() });

  const emit = (event: ChatEvent): void => {
    chats.apply(event);
    if (chats.current?.id === event.chat) shell.post({ type: "event", event });
  };

  /** Turns the engine's account of a turn into the thread. */
  const journal = (e: Journal): void => {
    if (e.type === "start") {
      const chat = e.chat ?? chats.ensure().id;
      turnChat.set(e.turn, chat);
      if (e.mode !== "chat") {
        // A circle in the preview: the request shows up in the thread as if it had been typed there.
        const first = (chats.get(chat)?.items.length ?? 0) === 0;
        emit({ type: "user", chat, item: { kind: "user", id: `u${e.turn}`, text: e.prompt, circle: e.circle } });
        if (first) emit({ type: "title", chat, title: titleFrom(e.prompt) });
      }
      emit({ type: "start", chat, turn: e.turn });
      pushState();
      return;
    }
    const chat = turnChat.get(e.turn);
    if (!chat) return;
    if (e.type === "end") {
      if (e.state === "failed" && /Claude Code (CLI not found|is not logged in)/.test(e.detail ?? "")) problem = e.detail;
      else if (e.state === "done") problem = undefined;
      emit({ ...e, chat });
      pushState();
    } else {
      emit({ ...e, chat });
    }
  };

  // ---- session ------------------------------------------------------------------

  /** Starts the proxy, the Claude pool and the dev server for the open project. */
  const ensureSession = (): Promise<Session | undefined> => {
    if (session) return Promise.resolve(session);
    const dir = root;
    if (!dir) return Promise.resolve(undefined);
    starting ??= (async () => {
      const editor = new VsCodeEditor(dir, cursor, activity, () => shell.column);
      const external = config().get<string>("devServerUrl", "").trim() || undefined;
      const overlayFile = path.join(context.extensionPath, "dist", "overlay.js");
      const proxy = new PreviewProxy({
        // Port 9 (discard) until the dev server has a port: the shell shows its own waiting state meanwhile.
        target: external ?? "http://127.0.0.1:9",
        overlay: () => fs.readFileSync(overlayFile),
        greeting: () => tasks.greeting(),
      });
      const tasks = new TaskManager({
        editor,
        send: (msg) => proxy.broadcast(msg),
        log,
        settings: () => settings(dir),
        scratch: path.join(os.tmpdir(), "codecork"),
        page: (url, isStamped) => {
          stamped = isStamped;
          shell.post({ type: "url", url });
          pushState();
        },
        journal,
      });
      proxy.on("message", (msg) => tasks.onMessage(msg));
      await tasks.start();
      const port = await proxy.start();

      // Locally this is the same loopback URL. A mapping that adds a path prefix
      // cannot serve a Next app (its asset URLs are absolute), so fall back to loopback.
      let previewUrl = proxy.origin;
      try {
        const mapped = await vscode.env.asExternalUri(vscode.Uri.parse(proxy.origin));
        if (mapped.path === "/" || mapped.path === "") {
          previewUrl = mapped.toString(true).replace(/\/$/, "");
          proxy.allowHost(mapped.authority);
        }
      } catch {
        /* keep loopback */
      }

      let dev: DevServer | undefined;
      if (!external) {
        const preload = config().get<boolean>("stamping.enabled", true) ? path.join(context.extensionPath, "dist", "stamp", "preload.cjs") : undefined;
        dev = new DevServer({ root: dir, preload, log });
        const server = dev;
        dev.on("state", (state) => {
          if (state === "ready") proxy.setTarget(server.url);
          if (state !== "ready") stamped = null;
          pushState();
        });
      }
      log(`proxy on ${proxy.origin} (port ${port}, preview ${previewUrl}) -> ${external ?? "managed dev server"}`);

      session = { root: dir, proxy, tasks, editor, dev, external, externalUp: false, previewUrl };
      context.subscriptions.push(editor);
      return session;
    })().catch((err: Error) => {
      starting = undefined;
      log(`failed to start: ${err.stack ?? err.message}`);
      void vscode.window.showErrorMessage(`CodeCork could not start: ${err.message}`);
      return undefined;
    });
    return starting;
  };

  const startPreview = async (s: Session, restart = false): Promise<void> => {
    if (s.dev) {
      await (restart ? s.dev.restart() : s.dev.start());
    } else if (s.external) {
      s.externalUp = await listening(s.external);
      pushState();
    }
  };

  const disposeSession = async (): Promise<void> => {
    const s = session;
    session = undefined;
    starting = undefined;
    if (!s) return;
    s.tasks.dispose();
    await Promise.all([s.proxy.stop(), s.dev?.stop()]);
  };
  context.subscriptions.push({ dispose: () => void disposeSession() });

  // ---- actions ----------------------------------------------------------------------

  const open = async (): Promise<void> => {
    shell.show();
    void vscode.commands.executeCommand("workbench.action.closeSidebar");
    const s = await ensureSession();
    if (s) void startPreview(s);
    pushState();
  };

  const toBlocks = (images: string[]): ContentBlock[] =>
    images.flatMap((url) => {
      const m = /^data:(image\/[\w.+-]+);base64,(.+)$/.exec(url);
      return m ? [{ type: "image" as const, source: { type: "base64" as const, media_type: m[1]!, data: m[2]! } }] : [];
    });

  const send = async (text: string, images: string[], note?: string): Promise<void> => {
    const s = await ensureSession();
    if (!s) return;
    const chat = chats.ensure();
    if (s.tasks.chatBusy(chat.id)) return;
    const turn = id();
    const first = chat.items.length === 0;
    // A process that has not seen this conversation gets it as text.
    const cold = !first && !s.tasks.hasChat(chat.id);
    const context = [note, cold ? `Earlier in this conversation (you are picking it back up):\n${transcript(chat)}` : undefined].filter(Boolean).join("\n\n") || undefined;
    emit({ type: "user", chat: chat.id, item: { kind: "user", id: `u${turn}`, text, images: images.length || undefined } });
    if (first) emit({ type: "title", chat: chat.id, title: titleFrom(text) });
    void startPreview(s);
    void s.tasks.sendChat({ chat: chat.id, turn, text, images: toBlocks(images), context }).catch((err: Error) => log(`chat failed: ${err.message}`));
  };

  /** "Start from scratch": make the project, open it, and hand it the first message. */
  const newProject = async (text: string, images: string[]): Promise<void> => {
    const title = titleFrom(text).replace(/…$/, "");
    if (workspaceRoot && !root && isEmptyDir(workspaceRoot)) {
      // An empty folder is already open: build right here, no reload needed.
      scaffold(workspaceRoot, title);
      root = workspaceRoot;
      chats.touch(root);
      chats.ensure(true);
      void applyLean(context);
      await send(text, images, STARTER_NOTE);
      return;
    }
    const base = config().get<string>("projectsFolder", "").trim() || path.join(os.homedir(), "CodeCork");
    const dir = uniqueDir(base, slug(text));
    scaffold(dir, title);
    chats.touch(dir);
    // Opening a folder reloads the window; the message waits in global state and is sent on the other side.
    const light = images.reduce((n, i) => n + i.length, 0) < 3_000_000 ? images : [];
    await chats.setPending({ path: dir, text, images: light, at: Date.now() });
    log(`new project at ${dir}`);
    await vscode.commands.executeCommand("vscode.openFolder", vscode.Uri.file(dir), { forceNewWindow: false });
  };

  const openFolder = (dir: string): Thenable<unknown> => vscode.commands.executeCommand("vscode.openFolder", vscode.Uri.file(dir), { forceNewWindow: false });

  const isShellGroup = (group: vscode.TabGroup): boolean =>
    group.tabs.some((t) => t.input instanceof vscode.TabInputWebview && t.input.viewType.includes(SHELL_VIEW));

  const toggleCode = async (): Promise<void> => {
    const s = await ensureSession();
    if (!s) return;
    if (s.editor.codeOpen) {
      for (const group of vscode.window.tabGroups.all) if (!isShellGroup(group)) await vscode.window.tabGroups.close(group);
      return;
    }
    // The file Claude touched last, or the page everything starts from.
    const touched = [...(chats.current?.items ?? [])]
      .reverse()
      .flatMap((i) => (i.kind === "agent" ? [...i.blocks].reverse() : []))
      .find((b) => b.type === "tool" && (b.kind === "edit" || b.kind === "create") && b.file);
    const file = (touched?.type === "tool" && touched.file) || entryFile(s.root);
    if (file && (await s.editor.exists(file))) await s.editor.present(file, (touched?.type === "tool" && touched.line) || 1);
  };

  const onShell = async (m: ToHost): Promise<void> => {
    switch (m.type) {
      case "ready":
        pushState();
        break;
      case "send":
        if (m.scratch || !root) await newProject(m.text, m.images);
        else await send(m.text, m.images);
        pushState();
        break;
      case "stop":
        if (chats.current) session?.tasks.stopChat(chats.current.id);
        break;
      case "newChat":
        if (root) chats.ensure(true);
        pushState();
        break;
      case "openChat":
        chats.open(m.id);
        pushState();
        break;
      case "deleteChat":
        session?.tasks.closeChat(m.id);
        chats.remove(m.id);
        pushState();
        break;
      case "openFile": {
        const s = await ensureSession();
        if (s && (await s.editor.exists(m.file))) await s.editor.present(m.file, m.line ?? 1);
        break;
      }
      case "undo":
        await session?.tasks.undo(m.turn);
        break;
      case "openProject":
        if (fs.existsSync(m.path)) await openFolder(m.path);
        else {
          chats.forget(m.path);
          pushState();
        }
        break;
      case "pickFolder": {
        const picked = await vscode.window.showOpenDialog({ canSelectFolders: true, canSelectFiles: false, canSelectMany: false, openLabel: "Open" });
        if (picked?.[0]) await openFolder(picked[0].fsPath);
        break;
      }
      case "setModel":
        if (MODELS.includes(m.model)) await config().update("models.chat", m.model, vscode.ConfigurationTarget.Global);
        break;
      case "toggleCode":
        await toggleCode();
        break;
      case "restartPreview":
        if (session) await startPreview(session, true);
        break;
      case "openExternal":
        if (session) void vscode.env.openExternal(vscode.Uri.parse(session.previewUrl + (m.path.startsWith("/") ? m.path : "/")));
        break;
      case "settings":
        void vscode.commands.executeCommand("workbench.action.openSettings", "@ext:ryannzander.codecork");
        break;
      case "quiet":
        await context.globalState.update(QUIET_ASKED, true);
        if (m.apply) {
          // The user's choice, so it is theirs to see and undo: a normal user setting.
          await config().update("leanLayout", "user", vscode.ConfigurationTarget.Global);
          await applyLean(context, true);
        }
        pushState();
        break;
    }
  };

  context.subscriptions.push(
    shell.onMessage((m) => void onShell(m).catch((err: Error) => log(`shell message ${m.type} failed: ${err.stack ?? err.message}`))),
    vscode.window.onDidChangeVisibleTextEditors(() => pushState()),
    vscode.commands.registerCommand("codecork.open", open),
    vscode.commands.registerCommand("codecork.newChat", async () => {
      await open();
      if (root) chats.ensure(true);
      pushState();
    }),
    vscode.commands.registerCommand("codecork.toggleCode", toggleCode),
    vscode.commands.registerCommand("codecork.undoLastTask", async () => {
      await session?.tasks.undoLast();
    }),
    vscode.commands.registerCommand("codecork.restartDevServer", async () => {
      const s = await ensureSession();
      if (s) await startPreview(s, true);
    }),
    vscode.commands.registerCommand("codecork.restartClaude", () => session?.tasks.refresh()),
    vscode.commands.registerCommand("codecork.applyLeanLayout", () => applyLean(context, true)),
    vscode.commands.registerCommand("codecork.restoreLayout", () => restoreLayout(context)),
    vscode.commands.registerCommand("codecork.showLog", () => out.show(true)),
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (!e.affectsConfiguration("codecork")) return;
      installStampingHook(context, config().get<boolean>("stamping.enabled", true));
      if (session) {
        if (e.affectsConfiguration("codecork.models") || e.affectsConfiguration("codecork.claudePath")) session.tasks.refresh();
        if (e.affectsConfiguration("codecork.lassoModifier") || e.affectsConfiguration("codecork.quick")) {
          for (const msg of session.tasks.greeting()) session.proxy.broadcast(msg);
        }
        if (e.affectsConfiguration("codecork.devServerUrl")) {
          // Managed and external servers are wired differently; start over with the new choice.
          void disposeSession().then(() => (shell.visible ? open() : undefined));
        }
      }
      pushState();
    }),
  );

  // ---- startup ------------------------------------------------------------------------

  const onStartup = config().get<boolean>("openOnStartup", true);
  if (root) {
    chats.touch(root);
    void applyLean(context);
    const pending = chats.takePending(root);
    if (pending) {
      chats.ensure(true);
      void open().then(() => send(pending.text, pending.images, STARTER_NOTE));
    } else if (onStartup) {
      void open();
    }
  } else if (onStartup && (!workspaceRoot || isEmptyDir(workspaceRoot))) {
    // Nothing open, or an empty folder: the home screen is the place to start.
    void applyLean(context);
    void vscode.commands.executeCommand("workbench.action.closeSidebar");
    void vscode.commands.executeCommand("workbench.action.closePanel");
    void open();
  }
}

export function deactivate(): Promise<void> | void {
  store?.flush();
  const s = session;
  session = undefined;
  if (!s) return;
  s.tasks.dispose();
  return Promise.all([s.proxy.stop(), s.dev?.stop()]).then(() => undefined);
}

/**
 * Every terminal VS Code opens gets NODE_OPTIONS=--require <preload>, the
 * same mechanism the JavaScript debugger uses for auto-attach, so a dev server
 * the user runs by hand is stamped too. The hook is inert outside `next dev`.
 */
function installStampingHook(context: vscode.ExtensionContext, enabled: boolean): void {
  const env = context.environmentVariableCollection;
  env.description = "Stamps JSX with source locations in `next dev` for CodeCork";
  env.delete("NODE_OPTIONS");
  if (!enabled) return;
  // Forward slashes: NODE_OPTIONS treats a backslash inside quotes as an escape.
  const preload = path.join(context.extensionPath, "dist", "stamp", "preload.cjs").replace(/\\/g, "/");
  env.append("NODE_OPTIONS", ` --require "${preload}"`);
}

function entryFile(root: string): string | undefined {
  return ["app/page.tsx", "src/app/page.tsx", "app/page.jsx", "src/app/page.jsx", "app/page.js", "pages/index.tsx"].find((rel) => fs.existsSync(path.join(root, rel)));
}
