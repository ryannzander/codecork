/**
 * CodeCork: circle something in a live Next.js preview, say the change, watch
 * Claude type it. This file only wires the pieces together.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as vscode from "vscode";
import { findNextRoot, projectContext } from "./core/project";
import { PreviewProxy } from "./core/proxy";
import type { Modifier } from "./core/protocol";
import { TaskManager, type Settings } from "./core/tasks";
import { ClaudeCursor } from "./vscode/cursor";
import { ensureDevServer, listening, restartDevServer } from "./vscode/devServer";
import { VsCodeEditor } from "./vscode/editorPort";
import { applyLean, restoreLayout } from "./vscode/lean";
import { PreviewPanel } from "./vscode/preview";

interface Session {
  root: string;
  proxy: PreviewProxy;
  tasks: TaskManager;
  editor: VsCodeEditor;
  previewUrl: string;
}

let session: Session | undefined;
let starting: Promise<Session | undefined> | undefined;

export function activate(context: vscode.ExtensionContext): void {
  const out = vscode.window.createOutputChannel("CodeCork", { log: true });
  const log = (line: string): void => out.info(line);
  const config = (): vscode.WorkspaceConfiguration => vscode.workspace.getConfiguration("codecork");

  const cursor = new ClaudeCursor();
  const preview = new PreviewPanel();
  const activity = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 100);
  activity.name = "CodeCork activity";
  activity.command = "codecork.showLog";
  const launcher = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 100);
  launcher.name = "CodeCork preview";
  launcher.text = "$(browser) Preview";
  launcher.tooltip = "Open the CodeCork preview";
  launcher.command = "codecork.openPreview";
  const warning = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 99);
  warning.name = "CodeCork stamping";
  warning.backgroundColor = new vscode.ThemeColor("statusBarItem.warningBackground");
  warning.command = "codecork.restartDevServer";
  context.subscriptions.push(out, cursor, preview, activity, launcher, warning);

  installStampingHook(context, config().get<boolean>("stamping.enabled", true));

  const workspaceRoot = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
  const nextRoot = workspaceRoot ? findNextRoot(workspaceRoot) : null;
  if (nextRoot) {
    launcher.show();
    void applyLean(context);
  }

  const settings = (root: string): Settings => ({
    claudeCommand: config().get<string>("claudePath", "claude") || "claude",
    quickModel: config().get<string>("models.quick", "haiku"),
    fullModel: config().get<string>("models.full", "sonnet"),
    quickCrop: config().get<boolean>("quick.screenshot", false),
    modifier: config().get<Modifier>("lassoModifier", "alt"),
    subscriptionOnly: true,
    projectContext: contextFor(root),
  });

  let cachedContext: { root: string; text: string } | undefined;
  const contextFor = (root: string): string => {
    if (cachedContext?.root !== root) cachedContext = { root, text: projectContext(root) };
    return cachedContext.text;
  };

  /** Starts the proxy and the Claude pool for this workspace's Next project. */
  const ensureSession = (): Promise<Session | undefined> => {
    if (session) return Promise.resolve(session);
    starting ??= (async () => {
      if (!nextRoot) {
        void vscode.window.showWarningMessage("CodeCork: no next.config.* found in this workspace.");
        return undefined;
      }
      const editor = new VsCodeEditor(nextRoot, cursor, activity, () => preview.column);
      const overlayFile = path.join(context.extensionPath, "dist", "overlay.js");
      const proxy = new PreviewProxy({
        target: config().get<string>("devServerUrl", "http://localhost:3000"),
        overlay: () => fs.readFileSync(overlayFile),
        greeting: () => tasks.greeting(),
      });
      const tasks = new TaskManager({
        editor,
        send: (msg) => proxy.broadcast(msg),
        log,
        settings: () => settings(nextRoot),
        scratch: path.join(os.tmpdir(), "codecork"),
        page: (url, stamped) => {
          preview.setUrl(url);
          if (stamped || !config().get<boolean>("stamping.enabled", true)) warning.hide();
          else {
            warning.text = "$(warning) CodeCork: restart next dev to enable circle-to-edit";
            warning.tooltip = "The dev server was started without CodeCork's source stamps. Click to restart it, or restart it yourself in a new VS Code terminal.";
            warning.show();
          }
        },
      });
      proxy.on("message", (msg) => tasks.onMessage(msg));
      await tasks.start();
      const port = await proxy.start();

      // Locally this is the same loopback URL. A mapping that adds a path prefix
      // cannot serve a Next app (its asset URLs are absolute), so fall back to loopback.
      let previewUrl = proxy.origin;
      try {
        const external = await vscode.env.asExternalUri(vscode.Uri.parse(proxy.origin));
        if (external.path === "/" || external.path === "") {
          previewUrl = external.toString(true).replace(/\/$/, "");
          proxy.allowHost(external.authority);
        }
      } catch {
        /* keep loopback */
      }
      log(`proxy on ${proxy.origin} -> ${config().get<string>("devServerUrl", "http://localhost:3000")} (preview ${previewUrl}, port ${port})`);

      session = { root: nextRoot, proxy, tasks, editor, previewUrl };
      context.subscriptions.push(editor, { dispose: () => void disposeSession() });
      return session;
    })().catch((err: Error) => {
      starting = undefined;
      log(`failed to start: ${err.stack ?? err.message}`);
      void vscode.window.showErrorMessage(`CodeCork could not start: ${err.message}`);
      return undefined;
    });
    return starting;
  };

  const disposeSession = async (): Promise<void> => {
    const s = session;
    session = undefined;
    starting = undefined;
    if (!s) return;
    s.tasks.dispose();
    await s.proxy.stop();
  };

  context.subscriptions.push(
    vscode.commands.registerCommand("codecork.openPreview", async () => {
      const s = await ensureSession();
      if (!s) return;
      const target = config().get<string>("devServerUrl", "http://localhost:3000");
      // Editor on the left, preview on the right: make sure there is an editor to sit beside.
      if (vscode.window.visibleTextEditors.length === 0) await openEntryFile(s.root);
      preview.show(s.previewUrl);
      await ensureDevServer(s.root, target, log);
    }),
    vscode.commands.registerCommand("codecork.undoLastTask", async () => {
      await session?.tasks.undoLast();
    }),
    vscode.commands.registerCommand("codecork.restartDevServer", async () => {
      const s = await ensureSession();
      if (!s) return;
      const target = config().get<string>("devServerUrl", "http://localhost:3000");
      const restarted = await restartDevServer(s.root, target, log);
      if (!restarted && (await listening(target))) {
        void vscode.window.showInformationMessage("CodeCork: stop your dev server and run it again in a new VS Code terminal to enable source stamps.");
      } else if (!restarted) {
        await ensureDevServer(s.root, target, log);
      }
      warning.hide();
    }),
    vscode.commands.registerCommand("codecork.restartClaude", () => session?.tasks.refresh()),
    vscode.commands.registerCommand("codecork.applyLeanLayout", () => applyLean(context, true)),
    vscode.commands.registerCommand("codecork.restoreLayout", () => restoreLayout(context)),
    vscode.commands.registerCommand("codecork.showLog", () => out.show(true)),
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (!e.affectsConfiguration("codecork")) return;
      installStampingHook(context, config().get<boolean>("stamping.enabled", true));
      if (!session) return;
      if (e.affectsConfiguration("codecork.devServerUrl")) session.proxy.setTarget(config().get<string>("devServerUrl", "http://localhost:3000"));
      if (e.affectsConfiguration("codecork.models") || e.affectsConfiguration("codecork.claudePath")) session.tasks.refresh();
      if (e.affectsConfiguration("codecork.lassoModifier") || e.affectsConfiguration("codecork.quick")) {
        for (const msg of session.tasks.greeting()) session.proxy.broadcast(msg);
      }
    }),
  );

  if (nextRoot && config().get<boolean>("preview.openOnStartup", false)) {
    void vscode.commands.executeCommand("codecork.openPreview");
  }
}

export function deactivate(): void {
  session?.tasks.dispose();
  void session?.proxy.stop();
  session = undefined;
}

/**
 * Every terminal VS Code opens gets NODE_OPTIONS=--require <preload>, the
 * same mechanism the JavaScript debugger uses for auto-attach. The hook is
 * inert outside `next dev`.
 */
function installStampingHook(context: vscode.ExtensionContext, enabled: boolean): void {
  const env = context.environmentVariableCollection;
  env.description = "Stamps JSX with source locations in `next dev` for CodeCork";
  if (!enabled) {
    env.delete("NODE_OPTIONS");
    return;
  }
  // Forward slashes: NODE_OPTIONS treats a backslash inside quotes as an escape.
  const preload = path.join(context.extensionPath, "dist", "stamp", "preload.cjs").replace(/\\/g, "/");
  env.append("NODE_OPTIONS", ` --require "${preload}"`);
}

async function openEntryFile(root: string): Promise<void> {
  for (const rel of ["app/page.tsx", "src/app/page.tsx", "app/page.jsx", "src/app/page.jsx", "app/page.js", "pages/index.tsx"]) {
    const file = path.join(root, rel);
    if (fs.existsSync(file)) {
      await vscode.window.showTextDocument(vscode.Uri.file(file), { viewColumn: vscode.ViewColumn.One, preview: false });
      return;
    }
  }
}
