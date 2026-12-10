/**
 * Cloud sessions in the sidebar: hand a task to Claude Code running on claude.ai, see what was
 * started from this project, open one in the browser, or continue it here as a normal chat.
 *
 * The host does the work (src/host/services/cloud.ts). Nothing here runs until the view is first
 * shown or one of its commands is used.
 */
import type { CloudApi, CloudCheck, CloudProblem, CloudSession, CloudStatus, StartResult } from "../host/services/cloud";
import { register } from "./commands";
import { ago, debounce, h, iconBtn } from "./dom";
import { icons } from "./icons";
import { ask, confirm, menu, toast, type MenuItem } from "./menu";
import { registerRailView, showRailView } from "./rail";
import { connection, on, reconnected, service } from "./rpc";
import { mod, projectChanged, projectKey, save, saved, state } from "./store";
import { openChat } from "./workspace";

const cloud = service<CloudApi>("cloud");

let sessions: CloudSession[] = [];
let status: CloudStatus | null = null;
/** Why the list or the checks could not be fetched, in words. */
let loadError = "";
let loaded = false;
/** The last start that failed, kept on screen until the next try. */
let problem: { problem: CloudProblem; prompt: string } | null = null;
/** Sessions with something in flight here: being brought over, or being sent a message. */
const working = new Map<string, string>();
/** What went wrong with one session, shown under its row. */
const rowProblems = new Map<string, CloudProblem>();
let draft = "";
let view: View | undefined;
/** The view stays built while another one shows; it only fetches while it is the one on screen. */
const visible = (): boolean => !!view?.el.isConnected;

interface View {
  el: HTMLElement;
  shown(): void;
  render(): void;
  focus(): void;
  setDraft(text: string): void;
}

const errorText = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/** A yes/no question that is not about deleting anything (the stock confirm paints its button red). */
function proceed(title: string, detail: string, ok: string): Promise<boolean> {
  return new Promise((resolve) => {
    const done = (value: boolean): void => {
      backdrop.remove();
      resolve(value);
    };
    const yes = h("button", { type: "button", class: "btn primary", onclick: () => done(true) }, ok);
    const box = h(
      "div",
      { class: "dialog small", role: "dialog", "aria-modal": "true", "aria-label": title },
      h("div", { class: "dialog-title" }, title),
      h("div", { class: "dialog-text" }, detail),
      h("div", { class: "dialog-foot" }, h("button", { type: "button", class: "btn", onclick: () => done(false) }, "Cancel"), yes),
    );
    const backdrop = h("div", { class: "backdrop", onpointerdown: (e: PointerEvent) => e.target === backdrop && done(false) }, box);
    box.addEventListener("keydown", (e) => {
      e.stopPropagation();
      if (e.key === "Escape") done(false);
    });
    document.body.append(backdrop);
    yes.focus();
  });
}

async function copy(text: string, what: string): Promise<void> {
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

/** Fetches the list and, when asked, the checks. A reply for a project that is no longer open is dropped. */
async function load(opts: { checks?: boolean; fresh?: boolean } = {}): Promise<void> {
  if (!state.project) return;
  const seq = ++loadSeq;
  const project = state.project.path;
  try {
    const [list, checks] = await Promise.all([cloud.list(), opts.checks ? cloud.status(opts.fresh) : Promise.resolve(status)]);
    if (seq !== loadSeq || state.project?.path !== project) return;
    sessions = list;
    status = checks;
    loadError = "";
  } catch (err) {
    if (seq !== loadSeq || state.project?.path !== project) return;
    loadError = errorText(err);
  }
  loaded = true;
  view?.render();
}

const recheck = debounce(() => {
  if (visible() && state.project) void load({ checks: true });
}, 400);

function openInBrowser(s: CloudSession): void {
  if (!s.url) return;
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

async function start(prompt: string, trust = false): Promise<void> {
  const text = prompt.trim();
  if (!text) {
    view?.focus();
    return;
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
    void load({ checks: true, fresh: true });
    return;
  }
  const made = result.session;
  toast("Cloud session started", { action: "Open", run: () => openInBrowser(made) });
  void load();
}

/** Starts a cloud session for `prompt` in the open project and shows the Cloud view. For "Run in the cloud" elsewhere in the app. */
export async function startCloudSession(prompt: string): Promise<void> {
  if (!state.project) {
    toast("Open a project first: a cloud session starts from its repository", { bad: true });
    return;
  }
  showRailView("cloud");
  await start(prompt);
}

async function continueHere(s: CloudSession): Promise<void> {
  if (working.has(s.id)) return;
  if (s.state !== "local") {
    const yes = await proceed(
      "Continue this session here?",
      "Claude Code copies the conversation to this computer, switches this folder to the session's branch and writes a short recap, which uses a little of your plan. The cloud session stays as it is: what you do here is not sent back to it.",
      "Continue here",
    );
    if (!yes) return;
  }
  working.set(s.id, "Bringing it here…");
  rowProblems.delete(s.id);
  view?.render();
  try {
    const r = await cloud.teleport(s.id);
    if ("error" in r) {
      rowProblems.set(s.id, r.error);
      toast(r.error.message, { bad: true });
    } else {
      openChat(r.chat);
      if (!r.existing) toast(r.branch ? `Continued here, on branch ${r.branch}` : "Continued here");
    }
  } catch (err) {
    toast(errorText(err), { bad: true });
  } finally {
    working.delete(s.id);
    void load();
  }
}

async function followUp(s: CloudSession): Promise<void> {
  const text = await ask({ title: `Send a message to “${s.title}”`, placeholder: "What should it do next?", ok: "Send" });
  if (!text) return;
  working.set(s.id, "Sending…");
  rowProblems.delete(s.id);
  view?.render();
  try {
    const r = await cloud.send(s.id, text);
    if ("error" in r) {
      rowProblems.set(s.id, r.error);
      toast(r.error.message, { bad: true });
    } else toast("Message sent to the cloud session", { action: "Open", run: () => openInBrowser(s) });
  } catch (err) {
    toast(errorText(err), { bad: true });
  } finally {
    working.delete(s.id);
    void load();
  }
}

async function forget(s: CloudSession): Promise<void> {
  if (!(await confirm("Remove from this list?", `“${s.title}” leaves this list only. The cloud session itself is not deleted: it stays on claude.ai, where you can archive or delete it.`, "Remove"))) return;
  try {
    await cloud.forget(s.id);
    rowProblems.delete(s.id);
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
    await cloud.add(ref);
  } catch (err) {
    toast(errorText(err), { bad: true });
  }
  void load();
}

function sessionMenu(s: CloudSession, at: HTMLElement | { x: number; y: number }): void {
  const busy = working.has(s.id);
  const items: MenuItem[] = [
    { label: "Open in the browser", icon: icons.external, run: () => openInBrowser(s) },
    { label: s.state === "local" ? "Open the chat that continues it" : "Continue here", detail: s.state === "local" ? undefined : "Bring the conversation and its branch to this computer", icon: icons.download, disabled: busy, run: () => void continueHere(s) },
    { label: "Send a message…", detail: "Queue a follow-up into the cloud session", icon: icons.up, disabled: busy || s.state === "archived" || s.state === "missing", run: () => void followUp(s) },
    { sep: true },
    { label: "Copy link", icon: icons.copy, run: () => void copy(s.url, "Link") },
    { label: "Copy session ID", icon: icons.copy, run: () => void copy(s.id, "Session ID") },
    { sep: true },
    { label: "Remove from this list", detail: "The session stays on claude.ai", icon: icons.x, run: () => void forget(s) },
  ];
  menu(at, items, at instanceof HTMLElement ? { align: "right" } : {});
}

// ---- the view -------------------------------------------------------------------------------

const CHIPS: Record<CloudSession["state"], { text: string; cls: string; title: string }> = {
  starting: { text: "Starting…", cls: "busy", title: "Claude Code is creating the session" },
  cloud: { text: "In the cloud", cls: "cloud", title: "Started on claude.ai. CodeCork cannot see how far it is: open it to check." },
  local: { text: "Continued here", cls: "local", title: "This session was brought to this computer and continues in a chat" },
  archived: { text: "Archived", cls: "off", title: "Archived on claude.ai: it no longer takes messages" },
  missing: { text: "Not found", cls: "bad", title: "Claude Code could not find it on the account it is signed in to" },
};

function problemBox(p: CloudProblem, actions: HTMLElement[] = []): HTMLElement {
  return h(
    "div",
    { class: "cl-problem", role: "alert" },
    h("i", { html: icons.warn }),
    h("div", { class: "cl-problem-text" }, h("b", {}, p.message), p.fix ? h("span", {}, p.fix) : null),
    actions.length ? h("div", { class: "cl-problem-acts" }, ...actions) : null,
  );
}

function checkRow(c: CloudCheck): HTMLElement {
  return h("div", { class: `cl-check ${c.level}` }, h("i", { html: c.level === "block" ? icons.x : icons.warn }), h("div", {}, h("b", {}, c.title), c.fix ? h("span", {}, c.fix) : null));
}

function sessionRow(s: CloudSession): HTMLElement {
  const busy = working.get(s.id);
  const starting = s.state === "starting";
  const chip = busy ? { text: busy, cls: "busy", title: "" } : CHIPS[s.state];
  const meta = h(
    "span",
    { class: "cl-meta" },
    h("span", { class: `cl-chip ${chip.cls}`, title: chip.title }, chip.cls === "busy" ? h("i", { class: "spin" }) : h("i", { class: "cl-dot" }), chip.text),
    h("span", { class: "cl-when", title: new Date(s.createdAt).toLocaleString() }, ago(s.createdAt)),
    s.branch ? h("span", { class: "cl-branch", title: `Started from ${s.branch}` }, s.branch) : null,
  );
  const main = h(
    "button",
    {
      type: "button",
      class: "cl-main",
      disabled: starting,
      title: starting ? s.title : `${s.prompt ?? s.title}\n\nOpen in the browser`,
      onclick: () => openInBrowser(s),
    },
    h("span", { class: "cl-title" }, s.title),
    meta,
  );
  const row = h(
    "div",
    {
      class: `cl-item${starting ? " starting" : ""}`,
      oncontextmenu: (e: MouseEvent) => {
        if (starting) return;
        e.preventDefault();
        sessionMenu(s, { x: e.clientX, y: e.clientY });
      },
    },
    main,
    starting
      ? null
      : h(
          "div",
          { class: "cl-acts" },
          iconBtn(icons.download, s.state === "local" ? "Open the chat that continues it" : "Continue here", () => void continueHere(s)),
          iconBtn(icons.more, "More", (e) => sessionMenu(s, e.currentTarget as HTMLElement)),
        ),
  );
  const wrong = rowProblems.get(s.id);
  return h(
    "div",
    { class: "cl-entry", role: "listitem" },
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
  const list = h("div", { class: "list cl-list", role: "list" });
  const foot = h("div", { class: "cl-foot" }, "CodeCork lists what was started here. Progress shows on claude.ai.");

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
    notices.replaceChildren(
      ...(loadError ? [problemBox({ code: "failed", message: "Could not reach the cloud service", fix: loadError }, [h("button", { type: "button", class: "btn", onclick: () => void load({ checks: true, fresh: true }) }, "Try again")])] : []),
      ...(failed ? [problemBox(failed.problem, retry)] : []),
      // A start that failed for a reason the checks already name would say it twice.
      ...blocks.filter((c) => c.title !== failed?.problem.message).map(checkRow),
      ...warns.map(checkRow),
    );

    if (!loaded) list.replaceChildren(h("div", { class: "cl-empty" }, h("i", { class: "spin" })));
    else if (sessions.length) list.replaceChildren(...sessions.map(sessionRow));
    else
      list.replaceChildren(
        h(
          "div",
          { class: "cl-empty" },
          h("i", { class: "cl-empty-ic", html: icons.cloud }),
          h("p", {}, "A cloud session runs Claude Code on Anthropic's servers, from this project's repository, so it keeps working while this computer is closed."),
          h("p", {}, "Describe a task above to start one, then open it in the browser or continue it here."),
        ),
      );
    foot.hidden = sessions.length === 0;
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

/** Registers the Cloud view in the sidebar and its commands. Cheap: nothing is built or fetched until first use. */
export function registerCloud(): void {
  draft = saved(projectKey("cloud.draft"), "");
  registerRailView({
    id: "cloud",
    title: "Cloud",
    icon: icons.cloud,
    create: () => {
      view ??= create();
      return { el: view.el, shown: view.shown };
    },
  });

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
    if (view && state.project?.path === e.root) void load();
  });
  // A commit or a push changes what the cloud would see.
  on("git", "status", recheck);
  projectChanged.on(() => {
    loadSeq++;
    sessions = [];
    status = null;
    loadError = "";
    loaded = false;
    problem = null;
    working.clear();
    rowProblems.clear();
    draft = saved(projectKey("cloud.draft"), "");
    view?.setDraft(draft);
    view?.render();
    if (visible() && state.project) void load({ checks: true });
  });
  // Whatever was pushed while the socket was down is gone: ask again.
  connection.on((up) => {
    if (up && reconnected() && view && state.project) void load({ checks: visible() });
  });
  // "5m" becomes "6m" without anything else happening.
  setInterval(() => {
    if (!document.hidden && view?.el.isConnected && sessions.length) view.render();
  }, 60_000);
}
