/**
 * Cloud sessions in the sidebar: the account's sessions and what each is doing, a box to start one, and
 * the word when one finishes or needs an answer. Opening a session shows it as a chat tab
 * (panes/cloud.ts); the less common actions live in panes/cloudActions.ts and load when first used.
 *
 * The host does the work (src/host/services/cloud*.ts). Nothing here asks it anything until the view is
 * first shown, a command is used, or the host says something changed.
 */
import type { CloudApi, CloudCheck, CloudOverview, CloudProblem, CloudSession, CloudStatus, StartResult } from "../host/services/cloud";
import { register } from "./commands";
import { ago, debounce, Emitter, h, iconBtn, swapKeeping } from "./dom";
import { icons } from "./icons";
import * as tree from "./layout/tree";
import { ask, confirm, menu, toast, type MenuItem } from "./menu";
import { lazyPane, registerPane } from "./panes";
import { refreshRail, registerRailView, showRailView } from "./rail";
import { app, connection, on, reconnected, service } from "./rpc";
import { mod, projectChanged, projectKey, save, saved, state } from "./store";
import { dock } from "./workspace";

export const cloud = service<CloudApi>("cloud");

/** Fires whenever the list below was fetched again. */
export const cloudChanged = new Emitter<void>();

let sessions: CloudSession[] = [];
let overview: CloudOverview | null = null;
let status: CloudStatus | null = null;
/** Why the list or the checks could not be fetched, in words. */
let loadError = "";
let loaded = false;
/** Sessions that finished or asked something and were not looked at since: the number on the sidebar tab. */
let attention = 0;
/** The last start that failed, kept on screen until the next try. */
let problem: { problem: CloudProblem; prompt: string } | null = null;
/** What went wrong with one session, shown under its row. */
const rowProblems = new Map<string, CloudProblem>();
let draft = "";
let view: View | undefined;
/** The view stays built while another one shows; it only fetches while it is the one on screen. */
const visible = (): boolean => !!view?.el.isConnected && !document.hidden;

interface View {
  el: HTMLElement;
  shown(): void;
  render(): void;
  focus(): void;
  setDraft(text: string): void;
}

export const errorText = (err: unknown): string => (err instanceof Error ? err.message : String(err));
export const SESSION_ID = /^(?:session|cse)_[A-Za-z0-9_-]{4,120}$/;
const actions = (): Promise<typeof import("./panes/cloudActions")> => import("./panes/cloudActions");

/** The session as last heard from the host. */
export const sessionOf = (id: string): CloudSession | undefined => sessions.find((s) => s.id === id);
export const cloudStatus = (): CloudStatus | null => status;
export const cloudOverview = (): CloudOverview | null => overview;

export async function copy(text: string, what: string): Promise<void> {
  try {
    await navigator.clipboard.writeText(text);
    toast(`${what} copied`);
  } catch {
    // No clipboard here (an insecure page, or the permission was refused): show it so it can be copied by hand.
    void ask({ title: `Copy the ${what.toLowerCase()}`, value: text, ok: "Done" });
  }
}

/** The command that does by hand what Start does, for when the hidden terminal cannot. */
function commandFor(prompt: string): string {
  return `claude --cloud '${prompt.replace(/'/g, `'\\''`)}'`;
}

// ---- talking to the host ----------------------------------------------------------------

let loadSeq = 0;

function setAttention(n: number): void {
  if (n === attention) return;
  attention = n;
  refreshRail();
}

/** Fetches the list and, when asked, the checks. A reply for a project that is no longer open is dropped. */
export async function load(opts: { checks?: boolean; fresh?: boolean } = {}): Promise<void> {
  if (!state.project) return;
  const seq = ++loadSeq;
  const project = state.project.path;
  try {
    const [o, checks] = await Promise.all([cloud.overview(opts.fresh), opts.checks ? cloud.status(opts.fresh) : Promise.resolve(null)]);
    if (state.project?.path !== project) return;
    // The checks are kept even when a newer look at the list has started meanwhile: that one may not have asked for them.
    if (checks) status = checks;
    if (seq !== loadSeq) {
      view?.render();
      return;
    }
    overview = o;
    sessions = o.sessions;
    loadError = "";
    setAttention(o.attention);
  } catch (err) {
    if (seq !== loadSeq || state.project?.path !== project) return;
    loadError = errorText(err);
  }
  loaded = true;
  view?.render();
  cloudChanged.emit();
}

const recheck = debounce(() => {
  if (visible() && state.project) void load({ checks: true });
}, 400);

/** Several pushes in a row (a stream replaying) are one reason to look again, not ten. */
const reload = debounce(() => void load(), 120);

export function openInBrowser(s: { id: string; url: string }): void {
  if (!/^https:\/\//i.test(s.url)) return;
  if (!state.desktop) {
    // In a browser tab the link has to open inside the click itself, or it is blocked as a pop-up.
    window.open(s.url, "_blank", "noopener,noreferrer");
    return;
  }
  cloud
    .open(s.id)
    .then((r) => {
      if (!r.opened) window.open(r.url, "_blank", "noopener,noreferrer");
    })
    .catch((err) => toast(errorText(err), { bad: true }));
}

/** Opens a web page the session named (its pull request). Only ever an https address. */
export function openLink(url: string): void {
  if (!/^https:\/\//i.test(url)) return;
  if (state.desktop) void app.openExternal(url);
  else window.open(url, "_blank", "noopener,noreferrer");
}

/** Shows the session as a chat tab, next to the other chats. */
export function openCloudSession(id: string): void {
  if (!SESSION_ID.test(id)) return;
  const pane = `cloud:${id}`;
  if (dock.has(pane)) {
    dock.focus(pane);
    return;
  }
  const talk = (p: string): boolean => p.startsWith("chat:") || p.startsWith("cloud:");
  const home = tree.groups(dock.layout).find((g) => g.tabs.some(talk));
  dock.open(pane, home ? { group: home.id } : {});
}

async function start(prompt: string, trust = false): Promise<boolean> {
  const text = prompt.trim();
  if (!text) {
    view?.focus();
    return false;
  }
  problem = null;
  // The task is on its way: clear the box so the next one can be written while this one starts.
  if (draft.trim() === text) setDraft("");
  view?.render();
  let result: StartResult;
  try {
    result = await cloud.start({ prompt: text, trust });
  } catch (err) {
    result = { error: { code: "failed", message: errorText(err) } };
  }
  if ("error" in result) {
    problem = { problem: result.error, prompt: text };
    // Give the task back rather than lose it.
    if (!draft.trim()) setDraft(text);
    toast(result.error.message, { bad: true });
    showRailView("cloud");
    void load({ checks: true, fresh: true });
    return false;
  }
  await load();
  openCloudSession(result.session.id);
  return true;
}

/**
 * "Run in the cloud" from the composer: says what will be sent and what will not, then starts the session
 * and opens it. `taken` is called once the task has been handed over, so the composer can clear itself.
 */
export async function startCloudSession(prompt: string, taken?: () => void): Promise<void> {
  if (!state.project) {
    toast("Open a project first: a cloud session starts from its repository", { bad: true });
    return;
  }
  const { startDialog } = await actions();
  const text = await startDialog(prompt);
  if (text === null) return;
  taken?.();
  await start(text);
}

async function forget(s: CloudSession): Promise<void> {
  if (!(await confirm("Remove from this list?", `“${s.title}” leaves this list only. The cloud session itself is not deleted: it stays on claude.ai, where you can archive or delete it.`, "Remove"))) return;
  try {
    await cloud.forget(s.id);
    rowProblems.delete(s.id);
    if (dock.has(`cloud:${s.id}`)) dock.close(`cloud:${s.id}`);
  } catch (err) {
    toast(errorText(err), { bad: true });
  }
  void load();
}

async function addByLink(): Promise<void> {
  const ref = await ask({
    title: "Add a cloud session by link",
    placeholder: "https://claude.ai/code/session_…",
    ok: "Add",
    check: (v) => (/(?:session|cse)_[A-Za-z0-9_-]{4,}/.test(v) ? null : "Paste the session's link from claude.ai/code, or its id"),
  });
  if (!ref) return;
  try {
    const s = await cloud.add(ref);
    await load();
    openCloudSession(s.id);
  } catch (err) {
    toast(errorText(err), { bad: true });
  }
}

/** Runs one of the less common actions and puts what went wrong under the session's row. */
function act(s: CloudSession, run: (a: Awaited<ReturnType<typeof actions>>) => Promise<CloudProblem | void>): void {
  rowProblems.delete(s.id);
  void actions()
    .then(run)
    .then((wrong) => {
      if (wrong) rowProblems.set(s.id, wrong);
      view?.render();
    })
    .catch((err) => toast(errorText(err), { bad: true }));
}

/** What can be done with a session, for its row here and its tab's header. */
export function sessionMenuItems(s: CloudSession): MenuItem[] {
  const foreign = !!s.repo && !!status?.repo && s.repo.toLowerCase() !== status.repo.toLowerCase();
  const notHere = foreign ? `It works on ${s.repo}, not on this project's repository` : undefined;
  return [
    { label: "Open in the browser", icon: icons.external, run: () => openInBrowser(s) },
    { sep: true },
    { label: "View changes", detail: notHere ?? "What it changed, against where it started", icon: icons.diff, disabled: foreign, run: () => act(s, (a) => a.viewChanges(s)) },
    { label: "Check out its branch", detail: notHere ?? (s.work?.branch ? s.work.branch : "Fetch the branch it pushed and switch to it"), icon: icons.branch, disabled: foreign, run: () => act(s, (a) => a.checkout(s)) },
    { label: s.state === "local" ? "Open the chat that continues it" : "Continue in a local chat", detail: s.state === "local" ? undefined : "Bring the conversation and its branch to this computer", icon: icons.download, run: () => act(s, (a) => a.continueHere(s)) },
    ...(s.work?.pr ? [{ label: "Open the pull request", icon: icons.pullRequest, run: () => openLink(s.work!.pr!) } as MenuItem] : []),
    { sep: true },
    { label: "Copy link", icon: icons.copy, run: () => void copy(s.url, "Link") },
    { label: "Copy session ID", icon: icons.copy, run: () => void copy(s.id, "Session ID") },
    { sep: true },
    { label: "Remove from this list", detail: "The session stays on claude.ai", icon: icons.x, run: () => void forget(s) },
  ];
}

// ---- the view -------------------------------------------------------------------------------

export interface Chip {
  text: string;
  cls: string;
  title: string;
}

/** How a session stands, in a word or two. */
export function chipOf(s: CloudSession): Chip {
  if (s.state === "starting") return { text: "Starting…", cls: "busy", title: "Claude Code is creating the session" };
  if (s.state === "archived") return { text: "Archived", cls: "off", title: "Archived on claude.ai: it no longer takes messages" };
  if (s.state === "missing") return { text: "Not found", cls: "bad", title: "Claude Code could not find it on the account it is signed in to" };
  if (s.phase === "waiting") return { text: "Needs you", cls: "wait", title: "It asked something and is waiting for the answer" };
  if (s.phase === "working") return { text: "Working", cls: "busy", title: "The agent is working" };
  if (s.phase === "failed") return { text: "Failed", cls: "bad", title: "It stopped with a problem" };
  if (s.phase === "done") return { text: "Done", cls: "done", title: "It finished its last turn" };
  if (s.phase === "stopped") return { text: "Stopped", cls: "off", title: "Its last turn was stopped" };
  if (s.state === "local") return { text: "Continued here", cls: "local", title: "This session was brought to this computer and continues in a chat" };
  return { text: "In the cloud", cls: "cloud", title: "Started on claude.ai. This version of Claude Code does not say how far it is: open it to check." };
}

export function chipNode(c: Chip): HTMLElement {
  return h("span", { class: `cl-chip ${c.cls}`, title: c.title }, c.cls === "busy" ? h("i", { class: "spin" }) : h("i", { class: "cl-dot" }), c.text);
}

export function problemBox(p: { message: string; fix?: string }, acts: HTMLElement[] = []): HTMLElement {
  return h(
    "div",
    { class: "cl-problem", role: "alert" },
    h("i", { html: icons.warn }),
    h("div", { class: "cl-problem-text" }, h("b", {}, p.message), p.fix ? h("span", {}, p.fix) : null),
    acts.length ? h("div", { class: "cl-problem-acts" }, ...acts) : null,
  );
}

export function checkRow(c: CloudCheck): HTMLElement {
  // The one warning with a one-click cure: what is only on this computer can be pushed from here.
  const push = c.id === "branch" && c.level === "warn" && /not pushed|not on GitHub/.test(c.title);
  return h(
    "div",
    { class: `cl-check ${c.level}` },
    h("i", { html: c.level === "block" ? icons.x : icons.warn }),
    h("div", {}, h("b", {}, c.title), c.fix ? h("span", {}, c.fix) : null),
    push ? h("button", { type: "button", class: "btn cl-push", onclick: (e: MouseEvent) => void actions().then((a) => a.pushNow(e.currentTarget as HTMLButtonElement)) }, "Push now") : null,
  );
}

function sessionRow(s: CloudSession): HTMLElement {
  const starting = s.state === "starting";
  const when = s.updatedAt ?? s.createdAt;
  const branch = s.work?.branch ?? s.branch;
  const meta = h(
    "span",
    { class: "cl-meta" },
    chipNode(chipOf(s)),
    when ? h("span", { class: "cl-when", title: `Last activity ${new Date(when).toLocaleString()}` }, ago(when)) : null,
    s.listed && s.repo ? h("span", { class: "cl-branch", title: `Works on ${s.repo}` }, s.repo) : branch ? h("span", { class: "cl-branch", title: s.work?.branch ? `Its branch: ${branch}` : `Started from ${branch}` }, branch) : null,
  );
  const main = h(
    "button",
    { type: "button", class: "cl-main", disabled: starting, title: starting ? s.title : `${s.prompt ?? s.title}\n\nOpen`, onclick: () => openCloudSession(s.id) },
    h("span", { class: "cl-title" }, s.unread ? h("i", { class: "cl-unread", title: "Something new since you last looked" }) : null, s.title),
    meta,
  );
  const more = (at: HTMLElement | { x: number; y: number }): void => void menu(at, sessionMenuItems(s), at instanceof HTMLElement ? { align: "right" } : {});
  const row = h(
    "div",
    {
      class: `cl-item${starting ? " starting" : ""}`,
      oncontextmenu: (e: MouseEvent) => {
        if (starting) return;
        e.preventDefault();
        more({ x: e.clientX, y: e.clientY });
      },
    },
    main,
    starting ? null : h("div", { class: "cl-acts" }, iconBtn(icons.external, "Open in the browser", () => openInBrowser(s)), iconBtn(icons.more, "More", (e) => more(e.currentTarget as HTMLElement))),
  );
  const wrong = rowProblems.get(s.id);
  return h(
    "div",
    { class: "cl-entry", role: "listitem", "data-session": s.id, "data-key": s.id },
    row,
    s.note ? h("div", { class: "cl-note", title: s.note }, s.note) : null,
    wrong ? h("div", { class: "cl-note bad" }, wrong.message, wrong.fix ? ` ${wrong.fix}` : "") : null,
  );
}

function create(): View {
  const input = h("textarea", { class: "cl-input", rows: "2", placeholder: "Describe a task to run in the cloud…", "aria-label": "Task for a new cloud session", spellcheck: "true" });
  const where = h("span", { class: "cl-where" });
  const go = h("button", { type: "button", class: "cl-start", title: `Start a cloud session  ${mod()}Enter` }, h("i", { html: icons.cloud }), h("span", {}, "Start"));
  const box = h("div", { class: "cl-box" }, input, h("div", { class: "cl-box-row" }, where, go));
  const notices = h("div", { class: "cl-notices" });
  const list = h("div", { class: "list cl-list", role: "list", "aria-label": "Cloud sessions" });
  const foot = h("div", { class: "cl-foot" });

  const grow = (): void => {
    input.style.height = "auto";
    input.style.height = `${Math.min(220, Math.max(38, input.scrollHeight))}px`;
  };
  const submit = (): void => {
    if (go.disabled) return;
    void start(input.value);
  };
  input.value = draft;
  input.addEventListener("input", () => {
    draft = input.value;
    save(projectKey("cloud.draft"), draft || null);
    // The complaint was about the task as it stood; once it is rewritten it no longer applies.
    if (problem && draft.trim() !== problem.prompt) problem = null;
    grow();
    render();
  });
  input.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
      e.preventDefault();
      submit();
    }
  });
  go.addEventListener("click", submit);

  function render(): void {
    const blocks = status?.checks.filter((c) => c.level === "block") ?? [];
    const warns = status?.checks.filter((c) => c.level === "warn") ?? [];
    go.disabled = !draft.trim() || blocks.length > 0;
    go.title = blocks.length ? "Something below has to be fixed first" : `Start a cloud session  ${mod()}Enter`;
    where.replaceChildren(...(status?.branch ? [h("i", { html: icons.branch }), h("span", {}, status.repo ? `${status.branch} · ${status.repo}` : status.branch)] : []));
    where.title = status?.branch ? `The session starts from ${status.branch}${status.repo ? ` of ${status.repo} on GitHub` : ""}` : "";

    const failed = problem;
    const retry =
      failed?.problem.code === "trust"
        ? [h("button", { type: "button", class: "btn", onclick: () => void start(failed.prompt, true) }, "Trust this folder and start")]
        : failed && ["terminal", "setup", "garbage", "timeout"].includes(failed.problem.code)
          ? [h("button", { type: "button", class: "btn", title: "Run it in a terminal yourself, then add the session here by its link", onclick: () => void copy(commandFor(failed.prompt), "Command") }, "Copy the command")]
          : [];
    const again = (): HTMLElement => h("button", { type: "button", class: "btn", onclick: () => void load({ checks: true, fresh: true }) }, "Try again");
    // Signed out is already said by the checks, in more useful words.
    const cloudDown = overview?.problem && !(overview.problem.reason === "signin" && blocks.some((c) => c.id === "account")) ? overview.problem : undefined;
    notices.replaceChildren(
      ...(loadError ? [problemBox({ message: "Could not reach CodeCork's own service", fix: loadError }, [again()])] : []),
      ...(cloudDown
        ? [
            problemBox(
              cloudDown.reason === "offline"
                ? { message: "The cloud could not be reached", fix: "Showing what is saved on this computer. It is asked again on its own." }
                : cloudDown.reason === "signin"
                  ? { message: "Claude Code is not signed in with a claude.ai account", fix: "Run `claude auth login` in a terminal, then try again." }
                  : { message: cloudDown.message },
              [again()],
            ),
          ]
        : []),
      ...(failed ? [problemBox(failed.problem, retry)] : []),
      // A start that failed for a reason the checks already name would say it twice.
      ...blocks.filter((c) => c.title !== failed?.problem.message).map(checkRow),
      ...warns.map(checkRow),
    );

    if (!loaded) list.replaceChildren(h("div", { class: "cl-empty" }, h("i", { class: "spin" })));
    else if (sessions.length) {
      const mine = sessions.filter((s) => !s.listed);
      const others = sessions.filter((s) => s.listed);
      swapKeeping(list, ...mine.map(sessionRow), ...(others.length ? [h("div", { class: "cl-sub" }, "Elsewhere on your account"), ...others.map(sessionRow)] : []));
    } else
      list.replaceChildren(
        h(
          "div",
          { class: "cl-empty" },
          h("i", { class: "cl-empty-ic", html: icons.cloud }),
          h("p", {}, "A cloud session runs Claude Code on Anthropic's servers, from this project's repository, so it keeps working while this computer is closed."),
          h("p", {}, "Describe a task above to start one. It opens here as a chat you can follow and steer."),
        ),
      );
    foot.hidden = sessions.length === 0 || overview?.listing !== "local";
    foot.textContent = "This version of Claude Code does not list your account's cloud sessions: only the ones started or added here are shown.";
  }

  const el = h(
    "div",
    { class: "cloud" },
    box,
    notices,
    h("div", { class: "section" }, h("span", {}, "Sessions"), iconBtn(icons.plus, "Add a session by link", () => void addByLink()), iconBtn(icons.reload, "Refresh", () => void load({ checks: true, fresh: true }))),
    list,
    foot,
  );

  return {
    el,
    render,
    shown: () => {
      grow();
      render();
      void cloud.focus(true).catch(() => undefined);
      void load({ checks: true });
    },
    focus: () => input.focus(),
    setDraft: (text) => {
      input.value = text;
      grow();
    },
  };
}

function setDraft(text: string): void {
  draft = text;
  save(projectKey("cloud.draft"), text || null);
  view?.setDraft(text);
}

// ---- news from a session -----------------------------------------------------------------------

interface Note {
  root: string;
  id: string;
  title: string;
  kind: "waiting" | "done" | "failed";
}

/** A session finished or needs an answer: a sound, a system notification when the window is away, a line here otherwise. */
function announce(n: Note): void {
  if (state.project?.path !== n.root) return;
  reload();
  const away = document.hidden || !document.hasFocus();
  // The app's one chime lives with the rest of its sounds, in main.ts.
  if (state.settings.sound && (away || n.kind === "waiting")) window.dispatchEvent(new CustomEvent("codecork:chime"));
  const body = n.kind === "waiting" ? "Needs your answer" : n.kind === "done" ? "Finished in the cloud" : "Stopped with a problem";
  const open = (): void => openCloudSession(n.id);
  if (!away) {
    // Looking right at it already: nothing to add.
    const pane = `cloud:${n.id}`;
    const showing = dock.has(pane) && tree.groups(dock.layout).some((g) => g.active === pane);
    if (!showing) toast(`${n.title}: ${body.toLowerCase()}`, { action: "Open", run: open, bad: n.kind === "failed" });
    return;
  }
  if (!state.settings.notify || !("Notification" in window)) return;
  const show = (): void => {
    const note = new Notification(n.title, { body, silent: true, tag: `cloud-${n.id}` });
    note.onclick = () => {
      window.focus();
      open();
    };
  };
  if (Notification.permission === "granted") show();
  else if (Notification.permission === "default") void Notification.requestPermission().then((p) => p === "granted" && show());
}

/** Registers the Cloud view in the sidebar, the session tab and the commands. Cheap: nothing is built or fetched until first use. */
export function registerCloud(): void {
  draft = saved(projectKey("cloud.draft"), "");
  registerRailView({
    id: "cloud",
    title: "Cloud",
    icon: icons.cloud,
    count: () => attention,
    create: () => {
      view ??= create();
      return { el: view.el, shown: view.shown };
    },
  });
  registerPane(
    lazyPane(
      {
        kind: "cloud",
        title: (id) => sessionOf(id)?.title ?? "Cloud session",
        icon: icons.cloud,
        menu: (id) => {
          const s = sessionOf(id);
          return s ? sessionMenuItems(s).filter((i) => !("sep" in i)).slice(0, 4) : [];
        },
      },
      () => import("./panes/cloud"),
    ),
  );

  const project = (): boolean => !!state.project;
  register(
    { id: "cloud.show", title: "Show cloud sessions", group: "Cloud", when: project, run: () => showRailView("cloud") },
    {
      id: "cloud.new",
      title: "New cloud session",
      group: "Cloud",
      when: project,
      run: () => {
        showRailView("cloud");
        view?.focus();
      },
    },
    {
      id: "cloud.refresh",
      title: "Refresh cloud sessions",
      group: "Cloud",
      when: project,
      run: () => {
        showRailView("cloud");
        void load({ checks: true, fresh: true });
      },
    },
  );

  on<{ root: string }>("cloud", "changed", (e) => {
    if (state.project?.path === e.root && (view || dock.layout.root)) reload();
  });
  on<Note>("cloud", "notify", announce);
  on<{ root: string; message: string; fix?: string }>("cloud", "say", (e) => {
    if (state.project?.path === e.root) toast([e.message, e.fix].filter(Boolean).join(" "), { bad: true });
  });
  // A commit or a push changes what the cloud would see.
  on("git", "status", recheck);
  // The number on the tab is worth having before the view was ever opened. It comes from what is saved on
  // this computer: nothing is asked of the cloud for it.
  const count = (): void => {
    if (state.project && !loaded) void cloud.list().then((l) => !loaded && setAttention(l.filter((s) => s.unread).length), () => undefined);
  };
  setTimeout(count, 2500);
  projectChanged.on(() => {
    setTimeout(count, 2500);
    loadSeq++;
    sessions = [];
    overview = null;
    status = null;
    loadError = "";
    loaded = false;
    problem = null;
    rowProblems.clear();
    setAttention(0);
    draft = saved(projectKey("cloud.draft"), "");
    view?.setDraft(draft);
    view?.render();
    if (visible() && state.project) void load({ checks: true });
  });
  // Whatever was pushed while the socket was down is gone: ask again.
  connection.on((up) => {
    if (up && reconnected() && view && state.project) void load({ checks: visible() });
  });
  // The host only keeps asking the cloud while a window says the list is on screen.
  setInterval(() => {
    if (visible() && state.project) void cloud.focus(true).catch(() => undefined);
  }, 15_000);
  document.addEventListener("visibilitychange", () => {
    if (visible() && state.project) {
      void cloud.focus(true).catch(() => undefined);
      void load();
    }
  });
  // "5m" becomes "6m" without anything else happening.
  setInterval(() => {
    if (visible() && sessions.length) view?.render();
  }, 60_000);
}
