/**
 * Pull requests in the window: what is registered at startup (a sidebar view,
 * the pane kinds, the commands, the branch's pull request in the Changes
 * view) and the few pieces the list, the pane and the dialogs share.
 *
 * This file is part of the first bundle, so it stays small: the list, the
 * pane and the dialogs are fetched the first time one of them is opened.
 * Nothing here asks GitHub anything until a pull request view is on screen.
 */
import type { GitStatus } from "../host/services/git";
import type { ChecksSummary, PrApi, PrContext, PrCurrent, PromptKind } from "../host/services/pr";
import { changesSlots, redrawChanges } from "./changes";
import { register } from "./commands";
import { baseName, Emitter, h } from "./dom";
import { icons } from "./icons";
import * as tree from "./layout/tree";
import { ask, confirm, toast } from "./menu";
import { lazyPane, registerPane } from "./panes";
import { checksText, problemTitle, reviewText } from "./prmodel";
import { registerRailView, showRailView } from "./rail";
import { app, connection, on, online, service } from "./rpc";
import { projectChanged, putChat, state } from "./store";
import { dock, openChat, openTerminal } from "./workspace";

export const prs = service<PrApi>("pr");

/** Fires when something about a pull request changed on GitHub through this app (null: any of them). */
export const prChanged = new Emitter<number | null>();
on<{ number: number | null }>("pr", "changed", (d) => prChanged.emit(d?.number ?? null));

// ---- shared pieces -----------------------------------------------------------------------

/** Opens a page on GitHub in the browser. Only ever an https address. */
export function openLink(url: string): void {
  if (/^https:\/\//i.test(url)) void app.openExternal(url);
}

export async function copyText(text: string, done: string): Promise<void> {
  try {
    await navigator.clipboard.writeText(text);
    toast(done);
  } catch {
    toast("Could not reach the clipboard", { bad: true });
  }
}

/** The small coloured dot for a set of checks: green, red, pulsing amber, or a grey ring for none. */
export function checksDot(checks: ChecksSummary | undefined): HTMLElement {
  const label = checksText(checks);
  return h("i", { class: `pr-dot ${checks?.state ?? "unknown"}`, role: "img", title: label, "aria-label": label });
}

/** What to show when pull requests cannot be used here: what is wrong, the one thing to do, and a way to do it. */
export function problemView(context: PrContext, retry: () => void): HTMLElement {
  const command = context.command;
  return h(
    "div",
    { class: "pr-problem", role: "status" },
    h("div", { class: "pr-problem-title" }, problemTitle(context)),
    h("div", { class: "pr-problem-text" }, context.detail ?? ""),
    h(
      "div",
      { class: "pr-problem-acts" },
      command ? h("button", { type: "button", class: "btn", onclick: () => void copyText(command, "Command copied") }, "Copy command") : null,
      command ? h("button", { type: "button", class: "btn", onclick: () => openTerminal() }, "Open a terminal") : null,
      h("button", { type: "button", class: "btn", onclick: retry }, "Try again"),
    ),
  );
}

/** Shows a pane next to the code (or the preview), or brings it forward when it is already open. */
export function openPane(pane: string): void {
  if (dock.has(pane)) {
    dock.focus(pane);
    return;
  }
  const l = dock.layout;
  const family = /^(pr|prfile|file|diff):/;
  const home = tree.groups(l).find((g) => g.tabs.some((p) => family.test(p)));
  const preview = tree.groupOf(l, "preview");
  const where: tree.Where = home ? { group: home.id } : preview ? { group: preview.id } : { zone: "right" };
  dock.update((x) => tree.open(x, pane, where), { focus: true });
}

export function openPr(number: number): void {
  if (!state.project || !Number.isSafeInteger(number) || number <= 0) return;
  openPane(`pr:${number}`);
}

/** A changed file of a pull request, before and after, in the comparison viewer. */
export function openPrFile(number: number, file: string): void {
  openPane(`prfile:${number}:${file}`);
}

export function createPullRequest(): void {
  if (!state.project) return;
  void import("./prdialogs").then((m) => m.openCreate());
}

/**
 * Hands a job to the agent: the host writes the message (with everything from GitHub quoted as data), and it goes
 * to a fresh chat. The agent works on the files in this folder, so the pull request's branch is checked out first.
 */
export async function handOff(number: number, kind: PromptKind): Promise<void> {
  const label = kind === "fix-checks" ? "Reading the failing checks…" : "Gathering the review comments…";
  toast(label, { ms: 2500 });
  try {
    const p = await prs.prompt(number, kind);
    if (!p.checkedOut) {
      const yes = await confirm(`Check out ${p.branch} first?`, "The agent works on the files in this folder, and they are on another branch right now.", "Check out and continue", "primary");
      if (!yes) return;
      await prs.checkout(number);
    }
    const chat = await app.newChat();
    if (chat) {
      putChat(chat);
      openChat(chat.id);
    }
    const sent = await app.send({ chat: chat?.id, text: p.text, images: [] });
    if ("error" in sent) toast(sent.error, { bad: true });
  } catch (err) {
    toast((err as Error).message, { bad: true, ms: 7000 });
  }
}

// ---- the branch's pull request, in the Changes view -------------------------------------------

/** How often the row asks again while it is on screen: sooner while checks are still running. */
const POLL_IDLE = 60_000;
const POLL_RUNNING = 20_000;

let current: PrCurrent | null = null;
let row: HTMLElement | null = null;
let asked = 0;
let asking = false;
let stale = true;
let branchKey = "";

const rowVisible = (): boolean => !!row && !!row.parentElement && row.parentElement.offsetParent !== null && !document.hidden;

function renderRow(): void {
  if (!row) return;
  const pr = current?.pr && current.pr.state === "open" ? current.pr : null;
  // Where the Changes view's own button does not know the remote is GitHub (an Enterprise host), offer it here.
  const offer = !pr && !!current?.canCreate && current.context.host !== "github.com";
  row.hidden = !pr && !offer;
  if (pr) {
    const review = reviewText(pr.review);
    const title = `Pull request #${pr.number}: ${pr.title}. ${checksText(pr.checks)}${review ? `. ${review}` : ""}`;
    row.replaceChildren(
      h(
        "button",
        { type: "button", class: "ch-pr pr-here", title, "aria-label": title, onclick: () => openPr(pr.number) },
        checksDot(pr.checks),
        h("span", {}, h("b", {}, `#${pr.number}`), ` ${pr.title}`),
        pr.draft ? h("em", { class: "pr-chip" }, "Draft") : review ? h("em", { class: `pr-chip ${pr.review}` }, review) : null,
      ),
    );
  } else if (offer) {
    row.replaceChildren(h("button", { type: "button", class: "ch-pr", onclick: () => createPullRequest() }, h("i", { html: icons.pullRequest }), h("span", {}, "Create pull request")));
  } else row.replaceChildren();
}

async function loadCurrent(fresh = false): Promise<void> {
  if (asking) return;
  if (!state.project) {
    current = null;
    renderRow();
    return;
  }
  asking = true;
  asked = Date.now();
  stale = false;
  const project = state.project.path;
  try {
    const next = await prs.current(fresh);
    if (state.project?.path !== project) return;
    const before = JSON.stringify(current);
    current = next;
    if (JSON.stringify(next) !== before) {
      renderRow();
      redrawChanges();
    }
  } catch {
    // The row is a nicety: when GitHub cannot be asked, it simply is not there.
  } finally {
    asking = false;
  }
}

function tick(): void {
  if (!rowVisible() || !online || !state.project) return;
  const wait = current?.pr?.checks?.state === "running" ? POLL_RUNNING : POLL_IDLE;
  if (stale || Date.now() - asked >= wait) void loadCurrent();
}

function makeRow(): HTMLElement {
  row = h("div", { class: "pr-here-row", hidden: true });
  renderRow();
  // Looks at the clock often, asks GitHub rarely: only while the row is on screen, and no more than the gaps above.
  window.setInterval(tick, 3000);
  queueMicrotask(tick);
  return row;
}

// ---- registration -------------------------------------------------------------------------------

export function registerPullRequests(): void {
  registerPane(lazyPane({ kind: "pr", title: (n) => `Pull request #${n}`, icon: icons.pullRequest }, () => import("./panes/pr")));
  registerPane(
    lazyPane({ kind: "prfile", title: (arg) => `${baseName(arg.slice(arg.indexOf(":") + 1))} (#${arg.slice(0, arg.indexOf(":"))})`, icon: icons.diff }, () => import("./panes/prdiff")),
  );

  registerRailView({
    id: "prs",
    title: "Pull requests",
    icon: icons.pullRequest,
    create: () => {
      const el = h("div", { class: "prs" }, h("div", { class: "pane-loading" }, h("div", { class: "spin" })));
      let view: { el: HTMLElement; shown(): void } | null = null;
      void import("./prlist").then(
        (m) => {
          view = m.createList(el);
          view.shown();
        },
        (err: Error) => el.replaceChildren(h("div", { class: "pr-problem" }, `Pull requests could not load: ${err.message}`)),
      );
      return { el, shown: () => view?.shown() };
    },
  });

  changesSlots.row = makeRow;
  changesSlots.createPr = createPullRequest;
  changesSlots.hasPr = () => current?.pr?.state === "open";

  const project = (): boolean => !!state.project;
  register(
    { id: "view.prs", title: "Show pull requests", group: "View", keys: ["mod+shift+r"], when: project, run: () => showRailView("prs") },
    { id: "pr.create", title: "Pull request: Create from this branch", group: "Pull requests", when: project, run: () => createPullRequest() },
    {
      id: "pr.current",
      title: "Pull request: Open this branch's",
      group: "Pull requests",
      when: project,
      run: async () => {
        const now = await prs.current(true).catch((err: Error) => {
          toast(err.message, { bad: true });
          return null;
        });
        if (!now) return;
        if (!now.context.ok) toast(now.context.detail ?? "Pull requests are not available here", { bad: true, ms: 7000 });
        else if (now.pr) openPr(now.pr.number);
        else toast("This branch has no pull request yet", now.canCreate ? { action: "Create one", run: () => createPullRequest() } : {});
      },
    },
    {
      id: "pr.open",
      title: "Pull request: Open by number",
      group: "Pull requests",
      when: project,
      run: async () => {
        const typed = await ask({ title: "Open pull request", placeholder: "Number, like 42", ok: "Open", check: (v) => (/^#?\d{1,9}$/.test(v) && Number(v.replace("#", "")) > 0 ? null : "Type the pull request's number") });
        if (typed) openPr(Number(typed.replace("#", "")));
      },
    },
    { id: "pr.refresh", title: "Pull request: Refresh", group: "Pull requests", when: project, run: () => prChanged.emit(null) },
  );

  on<GitStatus>("git", "status", (s) => {
    // Another branch or another commit: what was known about "this branch's pull request" may no longer hold.
    const key = `${s.branch}|${s.head}|${s.upstream}|${s.ahead}`;
    if (key === branchKey) return;
    branchKey = key;
    stale = true;
    tick();
  });
  prChanged.on(() => {
    stale = true;
    if (rowVisible()) void loadCurrent(true);
  });
  projectChanged.on(() => {
    current = null;
    stale = true;
    branchKey = "";
    renderRow();
  });
  connection.on((up) => {
    if (up) stale = true;
  });
  document.addEventListener("visibilitychange", tick);
}
