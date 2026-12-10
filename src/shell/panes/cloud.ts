/**
 * A cloud session as a tab: a strip saying how the session stands and what it produced, over the ordinary
 * chat pane showing its conversation. The chat pane is used as it is: the host keeps the session's
 * conversation as a chat and routes that chat's messages, stops and answers to the cloud.
 *
 * The host streams the session only while this tab says it is on screen: `watch` when shown and every
 * little while after, `unwatch` when hidden or closed.
 */
import type { CloudProblem, CloudSession } from "../../host/services/cloud";
import { chipNode, chipOf, cloud, cloudChanged, cloudStatus, errorText, load, openInBrowser, openLink, sessionMenuItems, sessionOf } from "../cloud";
import { focusAsked, h, iconBtn } from "../dom";
import { icons } from "../icons";
import { menu, toast } from "../menu";
import type { PaneHandle, PaneView } from "../panes";
import { connection } from "../rpc";
import { chatPane } from "./chat";

/** How often a visible tab tells the host it is still looking. The host lets go after three missed turns. */
const RENEW = 15_000;
const actions = (): Promise<typeof import("./cloudActions")> => import("./cloudActions");

export function create(id: string, pane: PaneHandle): PaneView {
  const head = h("div", { class: "cp-head" });
  const bar = h("div", { class: "cp-bar", hidden: true, role: "status" });
  const body = h("div", { class: "cp-body" }, h("div", { class: "pane-loading" }, h("div", { class: "spin" })));
  const el = h("div", { class: "cloud-pane" }, head, bar, body);

  let session: CloudSession | undefined = sessionOf(id);
  let inner: PaneView | null = null;
  let gone: CloudProblem | null = null;
  let visible = false;
  let disposed = false;
  let timer: number | undefined;
  let wantFocus: (() => boolean) | false = false;

  const fail = (err: unknown): void => toast(errorText(err), { bad: true });
  /** Runs an action from the strip; what goes wrong is said in a toast by the action itself. */
  const act = (run: (a: Awaited<ReturnType<typeof actions>>, s: CloudSession) => Promise<unknown>): void => {
    const s = session;
    if (s) void actions().then((a) => run(a, s)).catch(fail);
  };

  function renderHead(): void {
    const s = session;
    if (!s) {
      head.replaceChildren(h("span", { class: "cp-title" }, "Cloud session"));
      return;
    }
    const mine = cloudStatus()?.repo;
    const foreign = !!s.repo && !!mine && s.repo.toLowerCase() !== mine.toLowerCase();
    const pr = s.work?.pr;
    const where = [s.repo, s.work?.branch ? `${s.branch ? `${s.branch} → ` : ""}${s.work.branch}` : s.branch].filter(Boolean).join(" · ");
    const kids: (HTMLElement | null)[] = [
      chipNode(chipOf(s)),
      where ? h("span", { class: "cp-where", title: s.work?.branch ? `It pushed its work to ${s.work.branch}` : s.branch ? `It started from ${s.branch}` : "" }, h("i", { html: icons.branch }), h("span", {}, where)) : null,
      h("span", { class: "grow" }),
      pr ? h("button", { type: "button", class: "cp-btn", title: pr, onclick: () => openLink(pr) }, h("i", { html: icons.pullRequest }), h("span", {}, `Pull request #${/\/pull\/(\d+)/.exec(pr)?.[1] ?? ""}`)) : null,
      foreign ? null : h("button", { type: "button", class: "cp-btn", title: "What it changed, against where it started", onclick: () => act((a, x) => a.viewChanges(x)) }, h("i", { html: icons.diff }), h("span", {}, "View changes")),
      h(
        "button",
        {
          type: "button",
          class: "cp-btn",
          title: "Bring its work to this computer",
          "aria-haspopup": "menu",
          onclick: (e: MouseEvent) =>
            void menu(
              e.currentTarget as HTMLElement,
              [
                { label: "Check out its branch", detail: foreign ? `It works on ${s.repo}, not on this project's repository` : (s.work?.branch ?? "Fetch the branch it pushed and switch to it"), icon: icons.branch, disabled: foreign, run: () => act((a, x) => a.checkout(x)) },
                { label: s.state === "local" ? "Open the chat that continues it" : "Continue in a local chat", detail: s.state === "local" ? undefined : "Copy the conversation here and carry on without the cloud", icon: icons.chat, run: () => act((a, x) => a.continueHere(x)) },
              ],
              { align: "right" },
            ),
        },
        h("i", { html: icons.download }),
        h("span", {}, "Open locally"),
      ),
      iconBtn(icons.external, "Open in the browser", () => openInBrowser(s)),
      iconBtn(icons.more, "More", (e) => void menu(e.currentTarget as HTMLElement, sessionMenuItems(s), { align: "right" })),
    ];
    head.replaceChildren(...kids.filter((k): k is HTMLElement => k !== null));
  }

  function renderBar(): void {
    const s = session;
    const show = (...kids: (HTMLElement | string | null)[]): void => {
      bar.hidden = false;
      bar.replaceChildren(...kids.filter((k): k is HTMLElement | string => k !== null));
    };
    const btn = (label: string, run: () => void, primary = false): HTMLElement => h("button", { type: "button", class: `btn${primary ? " primary" : ""}`, onclick: run }, label);
    const retry = (): void => void cloud.reconnect(id).catch(fail);
    bar.className = "cp-bar";
    if (gone) return show(h("i", { html: icons.warn }), h("span", {}, gone.message), btn("Close this tab", () => pane.close()));
    if (!s) {
      bar.hidden = true;
      return;
    }
    if (s.question) {
      bar.className = "cp-bar cp-ask";
      const answer = (text: string): void => void cloud.reply(id, text).then((r) => "error" in r && toast([r.error.message, r.error.fix].filter(Boolean).join(" "), { bad: true }), fail);
      return show(
        h("span", { class: "cp-q" }, s.question.text),
        h("span", { class: "cp-opts" }, ...s.question.options.map((o) => btn(o, () => answer(o)))),
        h("span", { class: "cp-hint" }, s.question.options.length ? "or type your own answer below" : "Type your answer below"),
      );
    }
    switch (s.stream) {
      case "connecting":
        return show(h("i", { class: "spin" }), h("span", {}, "Connecting to the session…"));
      case "retrying":
        return show(h("i", { class: "spin" }), h("span", {}, `Reconnecting… ${s.streamDetail ?? ""}`), btn("Try now", retry));
      case "unsupported":
        // A long sentence and three buttons: the sentence gets its own line.
        bar.className = "cp-bar cp-long";
        return show(
          h("i", { html: icons.warn }),
          h("span", {}, "This version of Claude Code cannot stream a cloud session into CodeCork, so its progress does not show here. Messages you send below still reach it."),
          btn("Live view in a terminal", () => void actions().then((a) => a.liveInTerminal(id)).catch(fail)),
          btn("Open in the browser", () => openInBrowser(s)),
          btn("Try again", retry),
        );
      case "signin":
        return show(h("i", { html: icons.warn }), h("span", {}, `${s.streamDetail ?? "Claude Code is not signed in."} Run \`claude auth login\` in a terminal.`), btn("Try again", retry));
      case "gone":
      case "archived":
        return show(h("i", { html: icons.warn }), h("span", {}, s.streamDetail ?? "This session cannot be opened."), btn("Open in the browser", () => openInBrowser(s)));
      default:
        bar.hidden = true;
    }
  }

  function render(): void {
    renderHead();
    renderBar();
    if (session) pane.setTitle(session.title);
    // Looking at it is what "seen" means.
    if (visible && session?.unread) void cloud.seen(id).catch(() => undefined);
  }

  /** Asks the host to show (or keep showing) the session, and builds the chat under the strip the first time. */
  async function watch(): Promise<void> {
    let r: Awaited<ReturnType<typeof cloud.watch>>;
    try {
      r = await cloud.watch(id);
    } catch (err) {
      // The socket is down; the next renewal tries again.
      if (!inner && !disposed) body.replaceChildren(h("div", { class: "cp-empty" }, errorText(err)));
      return;
    }
    if (disposed) return;
    if ("error" in r) {
      gone = r.error;
      if (!inner) body.replaceChildren();
      clearInterval(timer);
      render();
      return;
    }
    gone = null;
    session = sessionOf(id) ?? r.session;
    if (!inner) {
      inner = chatPane.create(r.chat, pane);
      body.replaceChildren(inner.el);
      if (visible) inner.shown?.();
      if (wantFocus && wantFocus()) inner.focus?.();
    }
    render();
    // The tab was hidden while the answer was on its way: the host must not keep streaming for nobody.
    if (!visible) void cloud.unwatch(id).catch(() => undefined);
  }

  const offs = [
    cloudChanged.on(() => {
      const next = sessionOf(id);
      if (next) session = next;
      render();
    }),
    // A reconnected window has to say again that it is looking.
    connection.on((up) => {
      if (up && visible) void watch();
    }),
  ];
  // Back from a hidden window: the host may have let the stream go meanwhile.
  const back = (): void => {
    if (!document.hidden && visible && !gone) void watch();
  };
  document.addEventListener("visibilitychange", back);
  offs.push(() => document.removeEventListener("visibilitychange", back));

  render();
  // The strip is kept current from the list, which may never have been fetched in this window.
  void load();

  return {
    el,
    focus: () => {
      wantFocus = inner ? false : focusAsked();
      inner?.focus?.();
    },
    shown: () => {
      const first = !visible;
      visible = true;
      inner?.shown?.();
      if (!first) return;
      void watch();
      clearInterval(timer);
      timer = window.setInterval(() => {
        if (visible && !document.hidden && !gone) void watch();
      }, RENEW);
      render();
    },
    hidden: () => {
      visible = false;
      clearInterval(timer);
      inner?.hidden?.();
      void cloud.unwatch(id).catch(() => undefined);
    },
    dispose: () => {
      disposed = true;
      visible = false;
      clearInterval(timer);
      for (const off of offs) off();
      inner?.dispose?.();
      void cloud.unwatch(id).catch(() => undefined);
    },
  };
}
