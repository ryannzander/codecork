/**
 * Scheduled tasks, the part that is always there: the button at the foot of the sidebar with its
 * count of results nobody has looked at, the commands, and what happens when a run finishes or
 * needs an answer. The view itself (list, editor, history) is fetched the first time it is opened.
 */
import type { ScheduleApi, ScheduleNotice } from "../host/services/schedule";
import { register } from "./commands";
import { h } from "./dom";
import { endScratch, homeShowing } from "./home";
import { icons } from "./icons";
import * as tree from "./layout/tree";
import { keepTabInside, toast } from "./menu";
import { lazyPane, registerPane, split } from "./panes";
import { addRailFoot, openProject } from "./rail";
import { call, on, service } from "./rpc";
import { state } from "./store";
import { dock, openChat } from "./workspace";

export const schedule = service<ScheduleApi>("schedule");

/** A clock face: the hands at ten past ten. */
export const clockIcon = `<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="8" cy="8" r="5.5"/><path d="M8 5v3.2l2.1 1.3"/></svg>`;

const PANE = "schedule";

// ---- the count on the button ------------------------------------------------------------

const badge = h("b", { class: "sched-badge", hidden: true });
const button = h("button", { type: "button", class: "icon-btn sched-foot", title: "Scheduled tasks", "aria-label": "Scheduled tasks", onclick: () => openScheduled() }, h("i", { html: clockIcon }), badge);

function setUnseen(n: number): void {
  badge.hidden = n <= 0;
  badge.textContent = n > 9 ? "9+" : String(n);
  button.setAttribute("aria-label", n > 0 ? `Scheduled tasks, ${n} new ${n === 1 ? "result" : "results"}` : "Scheduled tasks");
}

// ---- opening the view ---------------------------------------------------------------------

/** What the view should show first: a task's editor or its history, or a blank editor. */
export interface Wanted {
  task?: string;
  page?: "edit" | "history" | "new";
}
/** Read by the view when it is made, and sent to one that is already open. */
export let wanted: Wanted | null = null;
export function takeWanted(): Wanted | null {
  const w = wanted;
  wanted = null;
  return w;
}
const listeners = new Set<(w: Wanted) => void>();
/** The open view asks to be told when something specific is to be shown. Returns the unsubscribe. */
export function onWanted(fn: (w: Wanted) => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

let closeDialog: (() => void) | null = null;

/** Shows the scheduled tasks: as a tab while a project is open, and as a sheet on the home screen, where there are no tabs. */
export function openScheduled(want: Wanted = {}): void {
  wanted = want;
  if (state.project && !homeShowing()) {
    closeDialog?.();
    if (dock.has(PANE)) {
      dock.focus(PANE);
      for (const fn of listeners) fn(takeWanted() ?? {});
      return;
    }
    const l = dock.layout;
    // Beside the preview or the code, where there is room to read; the chat column stays as it is.
    const home = tree.groupOf(l, "preview") ?? tree.groups(l).find((g) => g.tabs.some((p) => ["file", "diff"].includes(split(p).kind)));
    dock.update((x) => tree.open(x, PANE, home ? { group: home.id } : { zone: "right", share: 0.55 }), { focus: true });
    return;
  }
  if (closeDialog) {
    for (const fn of listeners) fn(takeWanted() ?? {});
    return;
  }
  const body = h("div", { class: "sched-sheet-body" }, h("div", { class: "pane-loading" }, h("div", { class: "spin" })));
  const sheet = h(
    "div",
    { class: "dialog sched-sheet", role: "dialog", "aria-modal": "true", "aria-label": "Scheduled tasks", tabindex: "-1" },
    h("button", { type: "button", class: "icon-btn sched-sheet-close", title: "Close", "aria-label": "Close", html: icons.x, onclick: () => done() }),
    body,
  );
  const backdrop = h("div", { class: "backdrop", onpointerdown: (e: PointerEvent) => e.target === backdrop && done() }, sheet);
  const restore = document.activeElement as HTMLElement | null;
  let view: { el: HTMLElement; focus?(): void; shown?(): void; dispose?(): void } | null = null;
  let closed = false;
  const done = (): void => {
    if (closed) return;
    closed = true;
    backdrop.remove();
    view?.dispose?.();
    closeDialog = null;
    if (restore?.isConnected) restore.focus?.();
  };
  closeDialog = done;
  sheet.addEventListener("keydown", (e) => {
    e.stopPropagation();
    // A question on top of the sheet (delete?) has its own Escape.
    if (e.key === "Escape" && !e.defaultPrevented) done();
    keepTabInside(sheet, e);
  });
  document.body.append(backdrop);
  sheet.focus({ preventScroll: true });
  void import("./panes/schedule").then(
    (mod) => {
      if (closed) return;
      view = mod.createView({ close: done });
      body.replaceChildren(view.el);
      view.shown?.();
      view.focus?.();
    },
    (err: Error) => body.replaceChildren(h("div", { class: "pane-missing" }, `This could not load: ${err.message}`)),
  );
}

/** Closes the sheet, if that is where the view is. A tab stays. */
export function closeScheduledSheet(): void {
  closeDialog?.();
}

/**
 * Opens the chat a run produced. The chat lives in the run's project, so that project is opened
 * first when it is not the one on screen.
 */
export async function openRunChat(project: string, chat: string): Promise<void> {
  closeScheduledSheet();
  if (state.project?.path !== project) {
    if (!(await openProject(project))) return;
    // The project's own layout comes up first; opening the chat before it has would be undone by it.
    const deadline = Date.now() + 5000;
    while (!(state.project?.path === project && tree.panes(dock.layout).some((p) => split(p).kind === "chat")) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 40));
  }
  if (state.project?.path !== project) return;
  if (!state.chats.some((c) => c.id === chat)) {
    toast("That chat has been deleted");
    return;
  }
  // The home screen may be up over the project (to start a new one): the chat is under it.
  endScratch();
  openChat(chat);
}

// ---- when a run finishes or needs an answer ---------------------------------------------

let audio: AudioContext | null = null;
/** Two soft notes, as for a finished turn. */
function chime(): void {
  try {
    audio ??= new AudioContext();
    const now = audio.currentTime;
    for (const [i, freq] of [660, 880].entries()) {
      const osc = audio.createOscillator();
      const gain = audio.createGain();
      osc.frequency.value = freq;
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

function announce(n: ScheduleNotice): void {
  const here = n.project === state.project?.path;
  const open = (): void => {
    // The window may be hidden (the desktop app keeps running without it): bring it back first.
    if (state.desktop) void call("native", "show").catch(() => undefined);
    window.focus();
    if (n.chat) void openRunChat(n.project, n.chat);
    else openScheduled({ task: n.task, page: "history" });
  };
  const away = document.hidden || !document.hasFocus();
  // In the open project the chat itself makes the sound, as it does for any turn.
  if (state.settings.sound && !here) chime();
  if (!away) {
    const line = n.kind === "done" ? `${n.title} finished` : n.kind === "waiting" ? `${n.title} needs your OK` : n.kind === "timeout" ? `${n.title} ran out of time` : `${n.title} failed: ${n.body}`;
    toast(line.slice(0, 160), { action: n.chat ? "Open" : "Show", run: open, bad: n.kind === "failed" || n.kind === "timeout", ms: 7000 });
    return;
  }
  if (!state.settings.notify || !("Notification" in window)) return;
  const show = (): void => {
    // The chat's id as the tag: a run in the open project is also announced as a finished turn, and the two become one.
    const note = new Notification(n.title, { body: n.body, silent: true, tag: n.chat ?? n.run });
    note.onclick = open;
  };
  if (Notification.permission === "granted") show();
  else if (Notification.permission === "default") void Notification.requestPermission().then((p) => p === "granted" && show());
}

// ---- wiring -----------------------------------------------------------------------------

/** Call once, after the sidebar exists. */
export function registerScheduled(): void {
  registerPane(lazyPane({ kind: PANE, title: () => "Scheduled", icon: clockIcon }, () => import("./panes/schedule")));
  register(
    { id: "schedule.open", title: "Scheduled tasks", group: "Go", run: () => openScheduled() },
    { id: "schedule.new", title: "New scheduled task", group: "Go", run: () => openScheduled({ page: "new" }) },
  );
  addRailFoot(button);
  on<{ unseen: number }>("schedule", "changed", ({ unseen }) => setUnseen(unseen));
  on<ScheduleNotice>("schedule", "notify", announce);
  // Asked once the window is up: the count is not worth holding the first frame for.
  void schedule.list().then((list) => setUnseen(list.unseen), () => undefined);
}
