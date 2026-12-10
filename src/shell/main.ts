/**
 * The window. Everything is drawn from the state the page was served with, so
 * the first frame is the real interface; the socket then keeps it current.
 */
import "./style/main.css";
// After main.css, so the motion rules have the last word.
import "./style/motion.css";
import { registerChangesView } from "./changes";
import { registerCloud } from "./cloud";
import { registerPullRequests } from "./pr";
import { hint, install, register, run } from "./commands";
import { baseName, h } from "./dom";
import { icons } from "./icons";
import { registerFilesView } from "./files";
import { createHome, endScratch, focusHome, homeShowing, pickProject, startScratch } from "./home";
import { closePopover, toast } from "./menu";
import { crossfade, setReduceMotion } from "./motion";
import { openPalette } from "./palette";
import { lazyPane, registerPane } from "./panes";
import { chatPane } from "./panes/chat";
import { previewPane } from "./panes/preview";
import { createRail, railOpen, setRail } from "./rail";
import { app, call, chatEvent, connect, connection, on } from "./rpc";
import { registerScheduled } from "./scheduled";
import { registerSession } from "./session";
import { openSettings } from "./settings";
import { changed, getChat, state } from "./store";
import { createTitlebar } from "./titlebar";
import { dock, loadLayout, registerWindowCommands } from "./workspace";
import { registerWorktrees } from "./worktrees";

const t0 = performance.now();

// ---- theme ----------------------------------------------------------------------

const dark = window.matchMedia("(prefers-color-scheme: dark)");
function applyTheme(): void {
  const t = state.settings.theme;
  document.documentElement.dataset.theme = t === "system" ? (dark.matches ? "dark" : "light") : t;
  document.documentElement.style.setProperty("--code-size", `${state.settings.fontSize}px`);
}
dark.addEventListener("change", applyTheme);
applyTheme();
setReduceMotion(state.settings.reduceMotion);

// ---- panes ----------------------------------------------------------------------

registerPane(chatPane);
registerPane(previewPane);
registerPane(lazyPane({ kind: "file", title: (file) => baseName(file), icon: icons.file, canClose: (file) => import("./editor/tabs").then((m) => m.canClose(file)), menu: (file) => [["Copy path", "copyPath"], ["Copy relative path", "copyRelative"], ["Show in the files list", "tree"], ["Show changes", "changes"]].map(([label, action]) => ({ label, run: () => void import("./editor/tabs").then((m) => m.tabAction(action!, file)) })) }, () => import("./panes/code")));
registerPane(lazyPane({ kind: "diff", title: (file) => `${baseName(file)} (changes)`, icon: icons.diff, menu: (file) => [["Open file", "open"], ["Copy path", "copyPath"], ["Show in the files list", "tree"]].map(([label, action]) => ({ label, run: () => void import("./editor/tabs").then((m) => m.tabAction(action!, file)) })) }, () => import("./panes/diff")));
registerPane(lazyPane({ kind: "term", title: (n) => (n === "1" ? "Terminal" : `Terminal ${n}`), icon: icons.terminal, canClose: async (n) => (await import("./panes/terminal")).closing(n) }, () => import("./panes/terminal")));
registerPane(lazyPane({ kind: "logs", title: () => "Dev server", icon: icons.logs }, () => import("./panes/logs")));

// ---- commands ---------------------------------------------------------------------

registerWindowCommands();
register(
  { id: "app.palette", title: "Search files, chats and commands", group: "Go", keys: ["mod+k"], run: () => openPalette("all") },
  { id: "app.commands", title: "Run a command", group: "Go", keys: ["mod+shift+p", "f1"], run: () => openPalette("commands") },
  { id: "app.quickOpen", title: "Go to a file", group: "Go", keys: ["mod+p"], when: () => !!state.project, run: () => openPalette("files") },
  { id: "app.settings", title: "Settings", group: "App", keys: ["mod+,"], run: () => openSettings() },
  { id: "view.rail", title: "Show or hide the sidebar", group: "View", keys: ["mod+b"], run: () => setRail(!railOpen()) },
  { id: "project.new", title: "New project", group: "Project", run: () => startScratch() },
  { id: "project.open", title: "Open a folder", group: "Project", keys: ["mod+o"], run: () => void pickProject() },
  { id: "project.close", title: "Close this project", group: "Project", when: () => !!state.project, run: () => void app.closeProject() },
  { id: "preview.restart", title: "Restart the dev server", group: "Preview", when: () => !!state.project, run: () => void app.restartPreview() },
  { id: "preview.external", title: "Open the preview in your browser", group: "Preview", when: () => !!state.project, run: () => void app.openExternal("/") },
  ...(["vscode", "cursor", "zed", "windsurf"] as const).map((editor) => ({
    id: `project.openIn.${editor}`,
    title: `Open this project in ${{ vscode: "VS Code", cursor: "Cursor", zed: "Zed", windsurf: "Windsurf" }[editor]}`,
    group: "Project",
    when: () => !!state.project && state.desktop,
    run: () =>
      void app.openIn(editor).then((r) => {
        if ("error" in r) toast(r.error, { bad: true });
      }),
  })),
  { id: "project.reveal", title: "Show this project's folder", group: "Project", when: () => !!state.project && state.desktop, run: () => void app.openIn("folder") },
  { id: "claude.restart", title: "Restart Claude", group: "App", run: () => void app.restartClaude() },
  {
    id: "theme.toggle",
    title: "Switch between light and dark",
    group: "App",
    run: () => void app.settings({ theme: document.documentElement.dataset.theme === "dark" ? "light" : "dark" }),
  },
  {
    id: "chat.allow",
    title: "Allow what the agent is asking for",
    group: "Chat",
    keys: ["mod+shift+y"],
    when: () => !!pendingAsk(),
    run: () => {
      const p = pendingAsk();
      if (p) void app.answer(p.chat, p.ask, true);
    },
  },
  {
    id: "chat.deny",
    title: "Deny what the agent is asking for",
    group: "Chat",
    keys: ["mod+shift+u"],
    when: () => !!pendingAsk(),
    run: () => {
      const p = pendingAsk();
      if (p) void app.answer(p.chat, p.ask, false);
    },
  },
  {
    id: "home.back",
    title: "Back",
    keys: ["escape"],
    when: () => homeShowing() && !!state.project,
    inInput: true,
    run: () => endScratch(),
  },
  { id: "app.devtools", title: "Developer tools", group: "App", when: () => state.desktop, run: () => void call("native", "devtools").catch(() => undefined) },
  { id: "app.fullscreen", title: "Full screen", group: "App", keys: ["f11"], when: () => state.desktop, run: () => void call("native", "toggleFullScreen").catch(() => undefined) },
);

/** The oldest question the agent is waiting on, in any open chat. */
function pendingAsk(): { chat: string; ask: string } | null {
  for (const c of state.chats) {
    // The thread itself is asked, not the chat's "waiting" mark: the mark arrives a moment after the question
    // does, and a key pressed in between must still answer it.
    const chat = getChat(c.id);
    for (const item of chat?.items ?? []) {
      if (item.kind !== "agent" || item.state !== "running") continue;
      const block = item.blocks.find((b) => b.type === "ask" && b.state === "pending");
      if (block?.type === "ask") return { chat: c.id, ask: block.id };
    }
  }
  return null;
}

registerFilesView();
registerChangesView();
registerPullRequests();
registerCloud();
registerWorktrees();
registerSession();

// ---- the page ---------------------------------------------------------------------

const root = document.getElementById("app")!;
const main = h("div", { class: "main" }, dock.el, createHome());
root.append(createTitlebar(), createRail(), main, h("div", { class: "offline-bar" }, "Reconnecting…"));
registerScheduled();

install();
// Escape closes whatever floats before it reaches anything else.
window.addEventListener("keydown", (e) => {
  if (e.key === "Escape") closePopover();
});
// The browser's own menu has nothing useful here; panes show their own where they have one.
window.addEventListener("contextmenu", (e) => {
  const t = e.target as HTMLElement;
  if (!t.closest("input, textarea, .cm-editor, .xterm, .md, .user, pre")) e.preventDefault();
});
// Dropping a file anywhere but the composer must not navigate the window away.
window.addEventListener("dragover", (e) => e.preventDefault());
window.addEventListener("drop", (e) => e.preventDefault());
window.addEventListener("resize", () => dock.resized());

// Served to a plain browser, the host has no system to hand links to.
on<{ url: string }>("app", "open", ({ url }) => {
  if (/^https?:\/\//i.test(url)) window.open(url, "_blank", "noopener");
});

connection.on((up) => document.documentElement.classList.toggle("offline", !up));
changed.on((prev) => {
  if (prev.settings.reduceMotion !== state.settings.reduceMotion) setReduceMotion(state.settings.reduceMotion);
  // A new theme repaints everything: cross-fade it instead of flashing.
  if (prev.settings.theme !== state.settings.theme) crossfade(applyTheme);
  else if (prev.settings.fontSize !== state.settings.fontSize) applyTheme();
  document.title = state.project ? `${state.project.name} · CodeCork` : "CodeCork";
});
document.title = state.project ? `${state.project.name} · CodeCork` : "CodeCork";

// ---- when a turn finishes in the background -----------------------------------------

let audio: AudioContext | null = null;
function chime(): void {
  try {
    audio ??= new AudioContext();
    const now = audio.currentTime;
    for (const [i, freq] of [660, 880].entries()) {
      const osc = audio.createOscillator();
      const gain = audio.createGain();
      osc.frequency.value = freq;
      osc.type = "sine";
      gain.gain.setValueAtTime(0, now + i * 0.12);
      gain.gain.linearRampToValueAtTime(0.06, now + i * 0.12 + 0.02);
      gain.gain.exponentialRampToValueAtTime(0.0001, now + i * 0.12 + 0.35);
      osc.connect(gain).connect(audio.destination);
      osc.start(now + i * 0.12);
      osc.stop(now + i * 0.12 + 0.4);
    }
  } catch {
    /* no audio device */
  }
}

// Other parts of the window (cloud sessions) ask for the same sound this way.
window.addEventListener("codecork:chime", chime);

chatEvent.on((e) => {
  if (e.type !== "end" && e.type !== "ask") return;
  // A cloud session's chat fills in from a replay as well as live; it says its own news (shell/cloud.ts).
  if (e.chat.startsWith("cloud-")) return;
  const away = document.hidden || !document.hasFocus();
  if (state.settings.sound && (away || e.type === "ask")) chime();
  if (!away || !state.settings.notify || !("Notification" in window)) return;
  const title = state.chats.find((c) => c.id === e.chat)?.title ?? "CodeCork";
  const body = e.type === "ask" ? `Needs your OK: ${e.block.detail.slice(0, 120)}` : e.state === "done" ? "Finished" : e.state === "failed" ? `Stopped with a problem: ${e.detail ?? ""}` : "Stopped";
  const show = (): void => {
    const n = new Notification(title, { body, silent: true, tag: e.chat });
    n.onclick = () => {
      window.focus();
      run("chat.focus");
    };
  };
  if (Notification.permission === "granted") show();
  else if (Notification.permission === "default") void Notification.requestPermission().then((p) => p === "granted" && show());
});

// ---- go -----------------------------------------------------------------------------

connect();
void loadLayout().then(() => {
  if (homeShowing()) focusHome();
});

// How long the first frame took, for the performance budget (read by the tests).
requestAnimationFrame(() => {
  (window as unknown as { __READY_MS__: number }).__READY_MS__ = performance.now() - t0;
  document.documentElement.classList.add("ready");
});
void hint;
