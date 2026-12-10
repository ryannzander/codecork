/**
 * The Pull requests view in the sidebar: the open pull requests of this
 * project's repository, the ones that are yours, and the ones waiting for
 * your review. Type to filter; arrows and Enter do the rest.
 *
 * The list itself is one request. Checks and review state cost a few more per
 * pull request, so they are asked for only for the rows on screen, a moment
 * after the list is drawn, and the host remembers them.
 */
import type { PrList, PrSummary } from "../host/services/pr";
import { ago, debounce, h, iconBtn } from "./dom";
import { icons } from "./icons";
import { menu, toast } from "./menu";
import { checksDot, copyText, createPullRequest, openLink, openPr, prChanged, problemView, prs } from "./pr";
import { checksText, filterPulls, reviewText, type ListTab } from "./prmodel";
import { connection, online, reconnected } from "./rpc";
import { projectChanged, save, saved, state } from "./store";

const TABS: { id: ListTab; label: string; empty: string }[] = [
  { id: "mine", label: "Mine", empty: "You have no open pull requests here" },
  { id: "review", label: "To review", empty: "Nobody is waiting for your review" },
  { id: "all", label: "All", empty: "No open pull requests" },
];
/** Rows drawn at first; "Show more" adds the same again. */
const PAGE = 40;
/** How old the list may be before showing the view fetches it again. */
const STALE = 45_000;
const POLL = 120_000;

export function createList(el: HTMLElement): { el: HTMLElement; shown(): void } {
  let tab: ListTab = saved<ListTab>("prs.tab", "all");
  if (!TABS.some((t) => t.id === tab)) tab = "all";
  let query = "";
  let list: PrList | null = null;
  let problem = "";
  let loading = false;
  let loadedAt = 0;
  let limit = PAGE;
  let seq = 0;

  const tabs = h("div", { class: "pr-tabs", role: "tablist", "aria-label": "Which pull requests" });
  const search = h("input", { class: "pr-search", type: "text", placeholder: "Filter pull requests", "aria-label": "Filter pull requests", spellcheck: "false" });
  const newBtn = iconBtn(icons.plus, "New pull request from this branch", () => createPullRequest());
  const reloadBtn = iconBtn(icons.reload, "Refresh", () => void load(true));
  const head = h("div", { class: "pr-list-head" }, tabs, newBtn, reloadBtn);
  const body = h("div", { class: "pr-rows", role: "list", "aria-label": "Pull requests" });
  el.classList.add("prs");
  el.replaceChildren(head, search, body);

  const visible = (): boolean => el.isConnected && el.offsetParent !== null && !document.hidden;
  const shownRows = (): PrSummary[] => (list ? filterPulls(list.pulls, tab, query) : []);

  function renderTabs(): void {
    const counts: Record<ListTab, number> = { mine: 0, review: 0, all: 0 };
    for (const p of list?.pulls ?? []) {
      counts.all++;
      if (p.mine) counts.mine++;
      if (p.reviewRequested) counts.review++;
    }
    tabs.replaceChildren(
      ...TABS.map((t) =>
        h(
          "button",
          { type: "button", role: "tab", class: t.id === tab ? "on" : "", "aria-selected": String(t.id === tab), tabindex: t.id === tab ? "0" : "-1", "data-tab": t.id, onclick: () => setTab(t.id, true) },
          t.label,
          list?.context.ok ? h("b", {}, String(counts[t.id]) + (list.more && t.id === "all" ? "+" : "")) : null,
        ),
      ),
    );
  }

  function setTab(next: ListTab, focus = false): void {
    tab = next;
    limit = PAGE;
    save("prs.tab", next);
    render();
    if (focus) tabs.querySelector<HTMLElement>(`[data-tab="${next}"]`)?.focus();
    void loadBadges();
  }

  function rowMenu(p: PrSummary, at: HTMLElement | { x: number; y: number }): void {
    menu(at, [
      { label: "Open", icon: icons.pullRequest, run: () => openPr(p.number) },
      {
        label: "Check out its branch",
        icon: icons.branch,
        run: () =>
          void prs.checkout(p.number).then(
            (r) => toast(`Switched to ${r.branch}`),
            (err: Error) => toast(err.message, { bad: true, ms: 7000 }),
          ),
      },
      { sep: true },
      { label: "Copy link", icon: icons.copy, disabled: !p.url, run: () => void copyText(p.url, "Link copied") },
      { label: "Open on GitHub", icon: icons.external, disabled: !p.url, run: () => openLink(p.url) },
    ]);
  }

  function rowOf(p: PrSummary): HTMLElement {
    const review = p.reviewRequested ? "Your review" : reviewText(p.review);
    const label = `#${p.number} ${p.title}, by ${p.author}, ${p.branch}. ${p.draft ? "Draft. " : ""}${checksText(p.checks)}${review ? `. ${review}` : ""}`;
    return h(
      "button",
      {
        type: "button",
        class: "pr-row",
        role: "listitem",
        "data-n": p.number,
        title: p.title,
        "aria-label": label,
        onclick: () => openPr(p.number),
        oncontextmenu: (e: MouseEvent) => {
          e.preventDefault();
          rowMenu(p, e.clientX || e.clientY ? { x: e.clientX, y: e.clientY } : (e.currentTarget as HTMLElement));
        },
      },
      checksDot(p.checks),
      h(
        "span",
        { class: "pr-main" },
        h("span", { class: "pr-title" }, p.title),
        h(
          "span",
          { class: "pr-meta" },
          // Number, author and branch share one line; in a narrow rail the chips drop under it rather than squeeze it.
          h("span", { class: "pr-who" }, h("span", { class: "pr-num" }, `#${p.number}`), h("span", { class: "pr-by" }, p.author), h("span", { class: "pr-branch" }, p.branch)),
          p.draft ? h("em", { class: "pr-chip" }, "Draft") : null,
          review ? h("em", { class: `pr-chip ${p.reviewRequested ? "waiting" : (p.review ?? "")}` }, review) : null,
        ),
      ),
      h("span", { class: "pr-when" }, ago(p.updatedAt)),
    );
  }

  function note(title: string, text: string, ...actions: HTMLElement[]): HTMLElement {
    return h("div", { class: "pr-problem" }, h("div", { class: "pr-problem-title" }, title), text ? h("div", { class: "pr-problem-text" }, text) : null, actions.length ? h("div", { class: "pr-problem-acts" }, ...actions) : null);
  }

  function render(): void {
    renderTabs();
    const usable = !!list?.context.ok;
    search.hidden = !usable;
    newBtn.hidden = !usable;
    reloadBtn.classList.toggle("busy", loading);
    // The keyboard stays on the row it was on, when that row is still there.
    const active = document.activeElement as HTMLElement | null;
    const had = active && body.contains(active) ? active.dataset.n : undefined;
    const nodes: HTMLElement[] = [];
    if (!state.project) nodes.push(note("Pull requests live in a project", ""));
    else if (!list && loading) nodes.push(h("div", { class: "pr-loading" }, h("i", { class: "spin" }), "Asking GitHub…"));
    else if (!list) nodes.push(note("Pull requests are unavailable", problem, h("button", { type: "button", class: "btn", onclick: () => void load(true) }, "Try again")));
    else if (!list.context.ok) nodes.push(problemView(list.context, () => void load(true)));
    else {
      const rows = shownRows();
      if (problem) nodes.push(h("div", { class: "pr-note bad" }, problem));
      if (rows.length === 0) {
        const t = TABS.find((x) => x.id === tab)!;
        nodes.push(note(query ? "Nothing matches" : t.empty, query ? "Try fewer words, or look under All." : `${list.context.owner}/${list.context.repo}`, ...(query || tab !== "mine" ? [] : [h("button", { type: "button", class: "btn", onclick: () => createPullRequest() }, "New pull request")])));
      }
      for (const p of rows.slice(0, limit)) nodes.push(rowOf(p));
      if (rows.length > limit) {
        nodes.push(
          h(
            "button",
            {
              type: "button",
              class: "pr-more",
              onclick: () => {
                limit += PAGE;
                render();
                void loadBadges();
              },
            },
            `Show ${Math.min(PAGE, rows.length - limit)} more`,
          ),
        );
      } else if (list.more && tab === "all" && !query) nodes.push(h("div", { class: "pr-note" }, "Only the 300 most recently updated are listed."));
    }
    body.replaceChildren(...nodes);
    if (had) body.querySelector<HTMLElement>(`.pr-row[data-n="${had}"]`)?.focus({ preventScroll: true });
  }

  /** Checks and reviews for the rows on screen that do not have them yet. */
  async function loadBadges(): Promise<void> {
    if (!list?.context.ok) return;
    const mine = seq;
    const need = shownRows().slice(0, limit).filter((p) => !p.checks).map((p) => p.number);
    if (need.length === 0) return;
    try {
      const got = await prs.badges(need);
      if (mine !== seq || !list) return;
      list = { ...list, pulls: list.pulls.map((p) => (got[p.number] ? { ...p, ...got[p.number] } : p)) };
      render();
    } catch {
      // The rows stay without their dots; the list itself is still right.
    }
  }

  async function load(force = false): Promise<void> {
    if (loading) return;
    if (!state.project) {
      list = null;
      render();
      return;
    }
    const mine = ++seq;
    const project = state.project.path;
    loading = true;
    render();
    try {
      if (force) await prs.context(true).catch(() => undefined);
      const next = await prs.list();
      if (mine !== seq || state.project?.path !== project) return;
      list = next;
      problem = "";
      loadedAt = Date.now();
    } catch (err) {
      if (mine !== seq) return;
      problem = (err as Error).message;
    } finally {
      if (mine === seq) {
        loading = false;
        render();
        void loadBadges();
      }
    }
  }

  // ---- keys ----

  tabs.addEventListener("keydown", (e) => {
    if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
    e.preventDefault();
    const at = TABS.findIndex((t) => t.id === tab);
    setTab(TABS[(at + (e.key === "ArrowRight" ? 1 : TABS.length - 1)) % TABS.length]!.id, true);
  });

  const applyQuery = debounce(() => {
    limit = PAGE;
    render();
    void loadBadges();
  }, 80);
  search.addEventListener("input", () => {
    query = search.value;
    applyQuery();
  });
  search.addEventListener("keydown", (e) => {
    if (e.key === "ArrowDown") {
      e.preventDefault();
      applyQuery.flush();
      body.querySelector<HTMLElement>(".pr-row")?.focus();
    } else if (e.key === "Enter") {
      applyQuery.flush();
      const first = shownRows()[0];
      if (first) openPr(first.number);
    } else if (e.key === "Escape" && search.value) {
      e.preventDefault();
      e.stopPropagation();
      search.value = query = "";
      // Asked for and then run at once: flush alone does nothing when no keystroke is waiting.
      applyQuery();
      applyQuery.flush();
    }
  });

  body.addEventListener("keydown", (e) => {
    const target = e.target as HTMLElement;
    if (!target.matches(".pr-row, .pr-more") || e.metaKey || e.ctrlKey || e.altKey) return;
    const all = [...body.querySelectorAll<HTMLElement>(".pr-row, .pr-more")];
    const at = all.indexOf(target);
    if (e.key === "ArrowDown" || e.key === "ArrowUp" || e.key === "Home" || e.key === "End") {
      e.preventDefault();
      const next = e.key === "Home" ? 0 : e.key === "End" ? all.length - 1 : at + (e.key === "ArrowDown" ? 1 : -1);
      // Up from the first row goes back to the filter.
      if (next < 0) search.focus();
      else all[Math.min(next, all.length - 1)]?.focus();
    } else if (e.key === "/") {
      e.preventDefault();
      search.focus();
      search.select();
    } else if (e.key === "F10" && e.shiftKey && target.dataset.n) {
      e.preventDefault();
      const p = list?.pulls.find((x) => x.number === Number(target.dataset.n));
      if (p) rowMenu(p, target);
    }
  });

  // ---- staying current ----

  prChanged.on(() => {
    if (visible()) void load();
    else loadedAt = 0;
  });
  projectChanged.on(() => {
    seq++;
    list = null;
    problem = "";
    loading = false;
    loadedAt = 0;
    query = search.value = "";
    render();
    if (visible()) void load();
  });
  connection.on((up) => {
    if (up && reconnected() && visible()) void load();
  });
  // "5m" becomes "6m", and a list left on screen is fetched again now and then.
  window.setInterval(() => {
    if (!visible()) return;
    if (online && Date.now() - loadedAt > POLL) void load();
    else render();
  }, 60_000);

  render();
  return {
    el,
    shown: () => {
      if (!list || Date.now() - loadedAt > STALE) void load();
    },
  };
}
