/**
 * One pull request in a tab: what it says, its commits, its checks, the files
 * it changes with the review threads on the lines they are about, and
 * everything that can be done to it (comment, review, merge, check out, hand
 * to the agent).
 *
 * Everything shown here came from GitHub and was written by other people, so
 * it is put on the page as text. Descriptions and comments go through the
 * Markdown renderer, which escapes first and lets no HTML through.
 *
 * The pane asks GitHub again only while it is the visible tab: when something
 * was done to the pull request here, every twenty seconds while checks are
 * still running, and every couple of minutes otherwise.
 */
import type { PrCheck, PrComment, PrContext, PrDetail, PrFile, PrThread } from "../../host/services/pr";
import { ago, baseName, dirName, elapsed, focusAsked, h, iconBtn } from "../dom";
import { icons } from "../icons";
import { markdown } from "../markdown";
import { confirm, menu, toast, type MenuItem } from "../menu";
import type { PaneHandle, PaneView } from "../panes";
import { checksDot, copyText, handOff, openLink, openPrFile, prChanged, problemView, prs } from "../pr";
import { checksText, commentTarget, lineKey, mergeNote, parsePatch, reviewText, stateText, threadsByLine, withoutComments, type DiffLine } from "../prmodel";
import { connection, online } from "../rpc";
import { mod, state } from "../store";
import { openFile } from "../workspace";

type Tab = "talk" | "commits" | "checks" | "files";
const TABS: Tab[] = ["talk", "commits", "checks", "files"];
/** A file's diff is folded at first past this many lines, and drawn in pieces of this size. */
const FOLD_LINES = 400;
const DRAW_LINES = 1200;
const POLL_RUNNING = 20_000;
const POLL_IDLE = 120_000;

const md = (text: string): HTMLElement => h("div", { class: "md", html: markdown(withoutComments(text)) });

export function create(arg: string, pane: PaneHandle): PaneView {
  const number = Number(arg);
  let pr: PrDetail | null = null;
  let context: PrContext | null = null;
  let problem = "";
  let loading = false;
  let loadedAt = 0;
  let disposed = false;
  let tab: Tab = "talk";
  let wantFocus: (() => boolean) | false = false;

  /** Text being typed, by where it is being typed, so a refresh does not lose it. */
  const drafts = new Map<string, string>();
  const replying = new Set<number>();
  const unfolded = new Set<number>();
  /** Diff lines with a comment box open: "path\nSIDE:line". */
  const commenting = new Set<string>();
  const logs = new Map<number, string | null>();
  const folded = new Map<string, boolean>();
  const drawn = new Map<string, number>();
  const cursor = new Map<string, number>();
  const busy = new Set<string>();
  const scroll: Record<Tab, number> = { talk: 0, commits: 0, checks: 0, files: 0 };
  let jumpTo: string | null = null;

  const head = h("div", { class: "pr-head" });
  const tabsBar = h("div", { class: "pr-pane-tabs", role: "tablist", "aria-label": "Parts of this pull request" });
  const body = h("div", { class: "pr-body", tabindex: "-1" });
  const el = h("div", { class: "pr-pane" }, head, tabsBar, body);

  // ---- doing things -------------------------------------------------------------------------

  /** Runs one action, says what went wrong in GitHub's words, and reads the pull request again. */
  async function act(key: string, fn: () => Promise<unknown>, done?: string): Promise<boolean> {
    if (busy.has(key)) return false;
    busy.add(key);
    render();
    try {
      await fn();
      if (done) toast(done);
      return true;
    } catch (err) {
      toast((err as Error).message, { bad: true, ms: 8000 });
      return false;
    } finally {
      busy.delete(key);
      await load();
    }
  }

  async function load(): Promise<void> {
    if (loading || disposed) return;
    if (!Number.isSafeInteger(number) || number <= 0) {
      problem = "That is not a pull request";
      render();
      return;
    }
    loading = true;
    if (!pr) render();
    try {
      const next = await prs.get(number);
      if (disposed) return;
      const same = JSON.stringify(next) === JSON.stringify(pr);
      pr = next;
      context = next.context;
      problem = "";
      loadedAt = Date.now();
      pane.setTitle(`#${number} ${next.title.length > 36 ? `${next.title.slice(0, 35)}…` : next.title}`);
      pane.setBadge(next.state === "open" && next.checks?.state === "failing" ? "attention" : null);
      loading = false;
      if (!same) render();
    } catch (err) {
      if (disposed) return;
      problem = (err as Error).message;
      // Whether this is "not signed in" or "this pull request is gone" decides what the pane offers.
      context = await prs.context().catch(() => null);
      loading = false;
      render();
    } finally {
      loading = false;
    }
  }

  // ---- small pieces ----------------------------------------------------------------------------

  function editor(key: string, opts: { placeholder: string; label: string; submit: string; rows?: number; onSubmit: (text: string) => Promise<boolean>; onCancel?: () => void }): HTMLElement {
    const area = h("textarea", { class: "pr-text", rows: String(opts.rows ?? 3), placeholder: opts.placeholder, "aria-label": opts.label, "data-key": key, spellcheck: "true" });
    area.value = drafts.get(key) ?? "";
    const send = h("button", { type: "button", class: "btn primary slim", disabled: busy.has(key) }, opts.submit);
    const go = async (): Promise<void> => {
      const text = area.value.trim();
      if (!text) {
        area.focus();
        return;
      }
      send.disabled = true;
      // The text is kept until GitHub has taken it.
      if (await opts.onSubmit(text)) drafts.delete(key);
    };
    send.addEventListener("click", () => void go());
    area.addEventListener("input", () => drafts.set(key, area.value));
    area.addEventListener("keydown", (e) => {
      if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
        e.preventDefault();
        e.stopPropagation();
        void go();
      } else if (e.key === "Escape" && opts.onCancel) {
        e.preventDefault();
        e.stopPropagation();
        opts.onCancel();
      }
    });
    return h(
      "div",
      { class: "pr-editor" },
      area,
      h("div", { class: "pr-editor-foot" }, h("span", { class: "pr-hint" }, `${mod()}↵ to send`), opts.onCancel ? h("button", { type: "button", class: "btn slim", onclick: opts.onCancel }, "Cancel") : null, send),
    );
  }

  function commentEl(c: PrComment, extra?: string): HTMLElement {
    return h(
      "div",
      { class: "pr-comment" },
      h("div", { class: "pr-comment-head" }, h("b", {}, c.author), " ", extra ? h("span", {}, extra) : null, " ", h("span", { class: "pr-when", title: new Date(c.at).toLocaleString() }, ago(c.at))),
      c.body.trim() ? md(c.body) : h("div", { class: "pr-empty-body" }, "No text"),
    );
  }

  function threadEl(t: PrThread, where: "talk" | "files"): HTMLElement {
    const open = t.resolved !== true || unfolded.has(t.id);
    const place = `${t.path}${t.line ?? t.originalLine ? `:${t.line ?? t.originalLine}` : ""}`;
    const key = `reply:${t.id}`;
    const count = t.comments.length;
    const toggle = (): void => {
      if (unfolded.has(t.id)) unfolded.delete(t.id);
      else unfolded.add(t.id);
      render();
    };
    const resolvable = !!t.threadId;
    const box = h("div", { class: `pr-thread${t.resolved ? " resolved" : ""}${t.outdated ? " outdated" : ""}`, "data-thread": t.id });
    const headRow = h(
      "div",
      { class: "pr-thread-head" },
      where === "talk"
        ? h(
            "button",
            {
              type: "button",
              class: "pr-thread-place",
              title: "Show this in the changed files",
              onclick: () => {
                jumpTo = t.path;
                setTab("files");
              },
            },
            h("i", { html: icons.file }),
            h("span", {}, place),
          )
        : h("span", { class: "pr-thread-place plain" }, `${count} ${count === 1 ? "comment" : "comments"}`),
      t.outdated ? h("em", { class: "pr-chip" }, "Outdated") : null,
      t.resolved ? h("em", { class: "pr-chip approved" }, "Resolved") : null,
      h("span", { class: "pr-grow" }),
      t.resolved ? h("button", { type: "button", class: "btn slim ghost", "aria-expanded": String(open), onclick: toggle }, open ? "Hide" : `Show ${count} ${count === 1 ? "comment" : "comments"}`) : null,
    );
    box.append(headRow);
    if (!open) return box;
    if (where === "talk" && t.hunk) box.append(h("pre", { class: "pr-hunk", "aria-label": `Code at ${place}` }, ...t.hunk.split("\n").map((l) => h("span", { class: l.startsWith("+") ? "add" : l.startsWith("-") ? "del" : l.startsWith("@@") ? "hunk" : "" }, `${l}\n`))));
    for (const c of t.comments) box.append(commentEl(c));
    if (pr?.state !== "open" && !replying.has(t.id)) return box;
    if (replying.has(t.id)) {
      box.append(
        editor(key, {
          placeholder: "Reply…",
          label: `Reply to the thread on ${place}`,
          submit: "Reply",
          onSubmit: (text) =>
            act(key, async () => {
              await prs.reply(number, t.id, text);
              replying.delete(t.id);
            }),
          onCancel: () => {
            replying.delete(t.id);
            render();
            body.querySelector<HTMLElement>(`[data-thread="${t.id}"] .pr-reply`)?.focus();
          },
        }),
      );
    } else {
      box.append(
        h(
          "div",
          { class: "pr-thread-foot" },
          h(
            "button",
            {
              type: "button",
              class: "btn slim pr-reply",
              onclick: () => {
                replying.add(t.id);
                render();
                body.querySelector<HTMLElement>(`[data-key="${key}"]`)?.focus();
              },
            },
            "Reply",
          ),
          h(
            "button",
            {
              type: "button",
              class: "btn slim pr-resolve",
              disabled: !resolvable || busy.has(`resolve:${t.id}`),
              title: resolvable ? "" : (pr?.threadsNote ?? "This thread cannot be resolved from here"),
              onclick: () => void act(`resolve:${t.id}`, () => prs.resolve(number, t.threadId!, !t.resolved), t.resolved ? "Thread reopened" : "Thread resolved"),
            },
            t.resolved ? "Reopen" : "Resolve",
          ),
        ),
      );
    }
    return box;
  }

  // ---- the header -------------------------------------------------------------------------------

  function more(at: HTMLElement, p: PrDetail): void {
    const canAct = p.mine || p.context.canWrite === true;
    const rerunnable = p.checkRuns.some((c) => c.state === "failing" && c.runId);
    const items: MenuItem[] = [];
    if (p.state === "open" && !p.draft && canAct) items.push({ label: "Turn back into a draft", icon: icons.pencil, run: () => void act("draft", () => prs.setDraft(number, true), "Now a draft") });
    if (p.state === "open" && rerunnable) items.push({ label: "Run the failed checks again", icon: icons.reload, run: () => void rerun() });
    if (p.state === "open" && canAct) {
      items.push({
        label: "Close without merging…",
        icon: icons.x,
        danger: true,
        run: () =>
          void confirm(`Close #${number} without merging?`, "The branch and its commits stay. It can be reopened later.", "Close pull request").then((yes) => {
            if (yes) void act("state", () => prs.setState(number, "closed"), `Closed #${number}`);
          }),
      });
    }
    if (items.length) items.push({ sep: true });
    items.push(
      { label: "Copy link", icon: icons.copy, disabled: !p.url, run: () => void copyText(p.url, "Link copied") },
      { label: "Copy branch name", icon: icons.branch, run: () => void copyText(p.branch, "Branch name copied") },
      { label: "Open on GitHub", icon: icons.external, disabled: !p.url, run: () => openLink(p.url) },
      { sep: true },
      { label: "Refresh", icon: icons.reload, run: () => void load() },
    );
    menu(at, items, { align: "right" });
  }

  async function rerun(): Promise<void> {
    await act("rerun", async () => {
      const r = await prs.rerun(number);
      toast(r.runs === 1 ? "The failed jobs are starting again" : `The failed jobs of ${r.runs} runs are starting again`);
    });
  }

  function renderHead(p: PrDetail): void {
    const canAct = p.mine || p.context.canWrite === true;
    const open = p.state === "open";
    const failing = p.checkRuns.filter((c) => c.state === "failing").length;
    const unresolved = p.threads.filter((t) => t.resolved !== true).length;
    const moreBtn = iconBtn(icons.more, "More", (e) => more(e.currentTarget as HTMLElement, p));
    moreBtn.setAttribute("aria-haspopup", "menu");
    const actions: (HTMLElement | null)[] = [
      open && !p.checkedOut
        ? h("button", { type: "button", class: "btn slim", disabled: busy.has("checkout"), title: `Fetch ${p.branch} and switch this project to it`, onclick: () => void act("checkout", async () => toast(`Switched to ${(await prs.checkout(number)).branch}`)) }, busy.has("checkout") ? "Checking out…" : "Check out")
        : null,
      open ? h("button", { type: "button", class: "btn slim", onclick: () => void import("../prdialogs").then((m) => m.openReview(p, { done: () => void load() })) }, "Review") : null,
      open && p.draft && canAct ? h("button", { type: "button", class: "btn slim primary", disabled: busy.has("draft"), onclick: () => void act("draft", () => prs.setDraft(number, false), "Ready for review") }, "Ready for review") : null,
      open && !p.draft && p.context.canWrite ? h("button", { type: "button", class: "btn slim primary pr-merge-btn", onclick: () => void import("../prdialogs").then((m) => m.openMerge(p, () => void load())) }, "Merge…") : null,
      p.state === "closed" && canAct ? h("button", { type: "button", class: "btn slim", disabled: busy.has("state"), onclick: () => void act("state", () => prs.setState(number, "open"), `Reopened #${number}`) }, "Reopen") : null,
      moreBtn,
    ];
    const review = reviewText(p.review);
    const agent: (HTMLElement | null)[] = open
      ? [
          failing ? h("button", { type: "button", class: "pr-agent-btn", onclick: () => void handOff(number, "fix-checks") }, h("i", { html: icons.sparkle }), `Fix failing ${failing === 1 ? "check" : "checks"}`) : null,
          unresolved ? h("button", { type: "button", class: "pr-agent-btn", onclick: () => void handOff(number, "address-comments") }, h("i", { html: icons.sparkle }), `Address review comments (${unresolved})`) : null,
          h("button", { type: "button", class: "pr-agent-btn", onclick: () => void import("../prdialogs").then((m) => m.openReview(p, { withClaude: true, done: () => void load() })) }, h("i", { html: icons.sparkle }), "Review with Claude"),
        ]
      : [];
    head.replaceChildren(
      h(
        "div",
        { class: "pr-head-top" },
        h("span", { class: `pr-state ${p.state}${p.draft && open ? " draft" : ""}` }, stateText(p)),
        h("h2", { class: "pr-h" }, p.title, h("span", { class: "pr-num" }, ` #${p.number}`)),
        h("span", { class: "pr-grow" }),
        ...actions,
      ),
      h(
        "div",
        { class: "pr-head-sub" },
        h("span", {}, h("b", {}, p.author), ` wants to merge ${p.commits.length} ${p.commits.length === 1 ? "commit" : "commits"} into `, h("code", {}, p.base), " from ", h("code", {}, p.headOwner && p.headOwner !== p.context.owner ? `${p.headOwner}:${p.branch}` : p.branch)),
        h("span", { class: "pr-head-facts" }, checksDot(p.checks), h("span", {}, checksText(p.checks)), review ? h("em", { class: `pr-chip ${p.review}` }, review) : null, p.checkedOut ? h("em", { class: "pr-chip" }, "Checked out") : null),
      ),
    );
    if (agent.some(Boolean)) head.append(h("div", { class: "pr-agent", role: "group", "aria-label": "Hand to the agent" }, ...agent));
  }

  function setTab(next: Tab, focus = false): void {
    scroll[tab] = body.scrollTop;
    tab = next;
    render();
    if (focus) tabsBar.querySelector<HTMLElement>(`[data-tab="${next}"]`)?.focus();
  }

  function renderTabs(p: PrDetail): void {
    const unresolved = p.threads.filter((t) => t.resolved !== true).length;
    const label: Record<Tab, (HTMLElement | string | null)[]> = {
      talk: ["Conversation", unresolved ? h("b", {}, String(unresolved)) : null],
      commits: ["Commits", h("b", {}, String(p.commits.length))],
      checks: ["Checks", p.checkRuns.length ? checksDot(p.checks) : null],
      files: ["Files", h("b", {}, String(p.changedFiles))],
    };
    tabsBar.replaceChildren(
      ...TABS.map((t) => h("button", { type: "button", role: "tab", class: t === tab ? "on" : "", "aria-selected": String(t === tab), tabindex: t === tab ? "0" : "-1", "data-tab": t, onclick: () => setTab(t) }, ...label[t])),
      h("span", { class: "pr-grow" }),
      h("span", { class: "pr-totals" }, h("span", { class: "add" }, `+${p.additions}`), h("span", { class: "del" }, `−${p.deletions}`)),
    );
  }

  // ---- the tabs ---------------------------------------------------------------------------------

  function talk(p: PrDetail): HTMLElement[] {
    const items: { at: number; el: HTMLElement }[] = [];
    for (const r of p.reviews) {
      const verb = r.state === "approved" ? "approved these changes" : r.state === "changes" ? "requested changes" : r.state === "dismissed" ? "left a review that was dismissed" : "reviewed";
      items.push({ at: r.at, el: h("div", { class: `pr-item review ${r.state}` }, commentEl({ id: r.id, author: r.author, body: r.body, at: r.at, url: r.url }, verb)) });
    }
    for (const c of p.comments) items.push({ at: c.at, el: h("div", { class: "pr-item" }, commentEl(c)) });
    for (const t of p.threads) items.push({ at: t.comments[0]?.at ?? 0, el: h("div", { class: "pr-item" }, threadEl(t, "talk")) });
    items.sort((a, b) => a.at - b.at);
    const note = p.state === "open" ? mergeNote(p.mergeableState, p.mergeable, p.base) : null;
    const out: HTMLElement[] = [
      h("div", { class: "pr-item first" }, h("div", { class: "pr-comment" }, h("div", { class: "pr-comment-head" }, h("b", {}, p.author), " ", h("span", {}, "opened this"), " ", h("span", { class: "pr-when" }, ago(p.createdAt))), p.body.trim() ? md(p.body) : h("div", { class: "pr-empty-body" }, "No description"))),
    ];
    if (p.threadsNote && p.threads.length) out.push(h("div", { class: "pr-warn" }, h("i", { html: icons.warn }), p.threadsNote));
    out.push(...items.map((i) => i.el));
    if (p.state === "merged") out.push(h("div", { class: "pr-warn merged" }, h("i", { html: icons.check }), `Merged${p.mergedBy ? ` by ${p.mergedBy}` : ""}.`));
    if (note) out.push(h("div", { class: `pr-warn${note.bad ? " bad" : ""}` }, h("i", { html: icons.warn }), note.text));
    if (p.state !== "merged") {
      out.push(
        editor("comment", {
          placeholder: "Leave a comment…",
          label: "Comment on this pull request",
          submit: "Comment",
          onSubmit: (text) => act("comment", () => prs.comment(number, text), "Comment posted"),
        }),
      );
    }
    return out;
  }

  function commitsTab(p: PrDetail): HTMLElement[] {
    if (p.commits.length === 0) return [h("div", { class: "pr-note" }, "No commits")];
    return [
      h(
        "div",
        { class: "pr-commits", role: "list" },
        ...p.commits.map((c) => h("div", { class: "pr-commit", role: "listitem" }, h("i", { class: "ch-dot" }), h("span", { class: "pr-commit-subject", title: c.subject }, c.subject), h("span", { class: "pr-by" }, c.author), h("code", {}, c.short), h("span", { class: "pr-when" }, ago(c.date)))),
      ),
    ];
  }

  function toggleLog(c: PrCheck): void {
    if (logs.has(c.id)) {
      logs.delete(c.id);
      render();
      return;
    }
    logs.set(c.id, null);
    render();
    void prs.log(number, c.id).then(
      (r) => {
        if (!logs.has(c.id)) return;
        logs.set(c.id, r.text || "This check left no log to read.");
        render();
      },
      (err: Error) => {
        if (!logs.has(c.id)) return;
        logs.set(c.id, `The log could not be read: ${err.message}`);
        render();
      },
    );
  }

  function checksTab(p: PrDetail): HTMLElement[] {
    if (p.checkRuns.length === 0) return [h("div", { class: "pr-note" }, "This pull request has no checks.")];
    const failing = p.checkRuns.filter((c) => c.state === "failing");
    const rerunnable = failing.some((c) => c.runId) && p.state === "open";
    const word: Record<PrCheck["state"], string> = { passing: "Passed", failing: "Failed", running: "Running", skipped: "Skipped", neutral: "Neutral" };
    const bar = h(
      "div",
      { class: "pr-checks-bar" },
      h("span", {}, checksText(p.checks)),
      h("span", { class: "pr-grow" }),
      rerunnable ? h("button", { type: "button", class: "btn slim", disabled: busy.has("rerun"), onclick: () => void rerun() }, busy.has("rerun") ? "Starting…" : "Run failed again") : null,
      failing.length && p.state === "open" ? h("button", { type: "button", class: "pr-agent-btn", onclick: () => void handOff(number, "fix-checks") }, h("i", { html: icons.sparkle }), "Fix with the agent") : null,
    );
    const rows = p.checkRuns.map((c) => {
      const took = c.startedAt && c.completedAt && c.completedAt > c.startedAt ? elapsed(c.completedAt - c.startedAt) : "";
      const open = logs.has(c.id);
      const text = logs.get(c.id);
      const row = h(
        "div",
        { class: `pr-check ${c.state}` },
        h("i", { class: `pr-dot ${c.state === "skipped" || c.state === "neutral" ? "none" : c.state}`, role: "img", "aria-label": word[c.state] }),
        h("span", { class: "pr-check-name", title: c.name }, c.name),
        h("span", { class: "pr-by" }, c.app),
        h("span", { class: "pr-grow" }),
        h("span", { class: "pr-check-state" }, c.state === "failing" && c.detail !== "failure" ? c.detail.replace(/_/g, " ") : word[c.state], took ? ` · ${took}` : ""),
        c.state === "failing" && c.id ? h("button", { type: "button", class: "btn slim", "aria-expanded": String(open), onclick: () => toggleLog(c) }, open ? "Hide log" : "Show log") : null,
        c.url ? iconBtn(icons.external, `Open ${c.name} on GitHub`, () => openLink(c.url)) : null,
      );
      const parts: HTMLElement[] = [row];
      if (c.state === "failing" && c.summary && !open) parts.push(h("div", { class: "pr-check-summary" }, c.summary.split("\n")[0]!.slice(0, 300)));
      if (open) parts.push(text === null || text === undefined ? h("div", { class: "pr-loading" }, h("i", { class: "spin" }), "Reading the log…") : h("pre", { class: "pr-log", tabindex: "0", "aria-label": `Log of ${c.name}` }, text));
      return h("div", { class: "pr-check-wrap" }, ...parts);
    });
    return [bar, h("div", { class: "pr-checks" }, ...rows)];
  }

  function lineRow(file: PrFile, l: DiffLine, index: number): HTMLElement {
    if (l.kind === "hunk" || l.kind === "note") return h("div", { class: `pr-line ${l.kind}`, "data-i": index }, h("span", { class: "pr-ln" }), h("span", { class: "pr-ln" }), h("span", { class: "pr-code" }, l.kind === "note" ? `(${l.text})` : l.text));
    const target = pr?.state === "open" ? commentTarget(l) : null;
    return h(
      "div",
      { class: `pr-line ${l.kind}`, "data-i": index },
      h("span", { class: "pr-ln" }, l.old === null ? "" : String(l.old)),
      h("span", { class: "pr-ln" }, l.new === null ? "" : String(l.new)),
      target
        ? h("button", {
            type: "button",
            class: "pr-add",
            tabindex: "-1",
            title: "Comment on this line",
            "aria-label": `Comment on line ${target.line}`,
            html: icons.plus,
            onclick: () => openLineComment(file.path, target.side, target.line),
          })
        : null,
      h("span", { class: "pr-code" }, h("span", { class: "pr-sign", "aria-hidden": "true" }, l.kind === "add" ? "+" : l.kind === "del" ? "−" : " "), l.text || " "),
    );
  }

  function openLineComment(file: string, side: "LEFT" | "RIGHT", line: number): void {
    const key = `${file}\n${lineKey(side, line)}`;
    commenting.add(key);
    render();
    body.querySelector<HTMLElement>(`[data-key="${CSS.escape(`line:${key}`)}"]`)?.focus();
  }

  function fileEl(p: PrDetail, f: PrFile): HTMLElement {
    const lines = f.patch ? parsePatch(f.patch) : [];
    const { placed, outdated } = threadsByLine(p.threads, f.path, lines);
    const isFolded = folded.get(f.path) ?? (lines.length > FOLD_LINES || !f.patch);
    const letter = { added: "A", removed: "D", modified: "M", renamed: "R", copied: "A", changed: "M", unchanged: "M" }[f.status];
    const cls = { added: "added", removed: "deleted", modified: "modified", renamed: "modified", copied: "added", changed: "modified", unchanged: "modified" }[f.status];
    const threads = p.threads.filter((t) => t.path === f.path);
    const openThreads = threads.filter((t) => t.resolved !== true).length;
    const headRow = h(
      "div",
      { class: `pr-file-head ${cls}` },
      h(
        "button",
        {
          type: "button",
          class: "pr-file-toggle",
          "aria-expanded": String(!isFolded),
          title: f.path,
          onclick: () => {
            folded.set(f.path, !isFolded);
            render();
          },
        },
        h("i", { class: `pr-caret${isFolded ? "" : " open"}`, html: icons.chevron }),
        h("span", { class: "ch-chip", "aria-hidden": "true" }, letter),
        h("span", { class: "ch-name" }, baseName(f.path)),
        h("span", { class: "ch-dir" }, f.from ? `${dirName(f.path)}  (was ${f.from})` : dirName(f.path)),
      ),
      threads.length ? h("em", { class: `pr-chip${openThreads ? " waiting" : ""}`, title: `${threads.length} ${threads.length === 1 ? "thread" : "threads"}, ${openThreads} open` }, String(threads.length)) : null,
      h("span", { class: "pr-count" }, f.added ? h("b", { class: "add" }, `+${f.added}`) : null, f.removed ? h("b", { class: "del" }, `−${f.removed}`) : null),
      h("button", { type: "button", class: "btn slim", title: "Compare the whole file, before and after", onclick: () => openPrFile(number, f.path) }, "Whole file"),
      p.checkedOut && f.status !== "removed" ? iconBtn(icons.file, "Open this file in the editor", () => openFile(f.path)) : null,
    );
    const box = h("section", { class: "pr-file", "data-file": f.path, "aria-label": f.path }, headRow);
    if (isFolded) return box;
    if (!f.patch) {
      box.append(h("div", { class: "pr-note" }, f.status === "renamed" && !f.added && !f.removed ? "Renamed without changes." : "No text diff for this file (it is binary, or too large). Use Whole file to compare it."));
      return box;
    }
    const limit = drawn.get(f.path) ?? DRAW_LINES;
    const at = cursor.get(f.path) ?? -1;
    const diff = h("div", { class: "pr-diff", tabindex: "0", role: "group", "aria-label": `Changes in ${f.path}. Arrow keys move between lines, C comments on the line.` });
    lines.slice(0, limit).forEach((l, i) => {
      const row = lineRow(f, l, i);
      if (i === at) row.classList.add("cur");
      diff.append(row);
      const target = commentTarget(l);
      // A context line can carry threads from either side.
      const keys = l.kind === "ctx" ? [l.new !== null ? lineKey("RIGHT", l.new) : "", l.old !== null ? lineKey("LEFT", l.old) : ""] : target ? [lineKey(target.side, target.line)] : [];
      for (const k of keys.filter(Boolean)) for (const t of placed.get(k) ?? []) diff.append(h("div", { class: "pr-inline" }, threadEl(t, "files")));
      if (target) {
        const key = `${f.path}\n${lineKey(target.side, target.line)}`;
        if (commenting.has(key)) {
          const close = (): void => {
            commenting.delete(key);
            drafts.delete(`line:${key}`);
            render();
            body.querySelector<HTMLElement>(`[data-file="${CSS.escape(f.path)}"] .pr-diff`)?.focus();
          };
          diff.append(
            h(
              "div",
              { class: "pr-inline" },
              editor(`line:${key}`, {
                placeholder: `Comment on line ${target.line}…`,
                label: `Comment on line ${target.line} of ${f.path}`,
                submit: "Comment",
                onSubmit: (text) =>
                  act(`line:${key}`, async () => {
                    await prs.lineComment(number, { path: f.path, line: target.line, side: target.side, body: text });
                    commenting.delete(key);
                  }),
                onCancel: close,
              }),
            ),
          );
        }
      }
    });
    diff.addEventListener("keydown", (e) => {
      if (e.target !== diff || e.metaKey || e.ctrlKey || e.altKey) return;
      const shown = Math.min(lines.length, limit);
      let i = cursor.get(f.path) ?? -1;
      if (e.key === "ArrowDown") i = Math.min(shown - 1, i + 1);
      else if (e.key === "ArrowUp") i = Math.max(0, i - 1);
      else if (e.key === "Home") i = 0;
      else if (e.key === "End") i = shown - 1;
      else if ((e.key === "c" || e.key === "Enter") && i >= 0) {
        const target = p.state === "open" ? commentTarget(lines[i]!) : null;
        if (target) {
          e.preventDefault();
          openLineComment(f.path, target.side, target.line);
        }
        return;
      } else return;
      e.preventDefault();
      cursor.set(f.path, i);
      diff.querySelector(".pr-line.cur")?.classList.remove("cur");
      const row = diff.querySelector<HTMLElement>(`.pr-line[data-i="${i}"]`);
      row?.classList.add("cur");
      row?.scrollIntoView({ block: "nearest" });
    });
    box.append(diff);
    if (lines.length > limit) {
      box.append(
        h(
          "button",
          {
            type: "button",
            class: "pr-more",
            onclick: () => {
              drawn.set(f.path, limit + DRAW_LINES);
              render();
            },
          },
          `Show ${Math.min(DRAW_LINES, lines.length - limit)} more lines`,
        ),
      );
    }
    if (f.cut) box.append(h("div", { class: "pr-note" }, "The rest of this diff is too long to show here. Use Whole file to see all of it."));
    if (outdated.length) box.append(h("div", { class: "pr-outdated" }, h("div", { class: "pr-note" }, "On lines that have changed since:"), ...outdated.map((t) => h("div", { class: "pr-inline" }, threadEl(t, "files")))));
    return box;
  }

  function filesTab(p: PrDetail): HTMLElement[] {
    if (p.files.length === 0) return [h("div", { class: "pr-note" }, "No files changed")];
    const out = p.files.map((f) => fileEl(p, f));
    if (p.truncated) out.push(h("div", { class: "pr-note" }, "This pull request changes more than is listed here."));
    return out;
  }

  // ---- drawing ------------------------------------------------------------------------------------

  function render(): void {
    if (disposed) return;
    if (!pr) {
      head.replaceChildren();
      tabsBar.replaceChildren();
      tabsBar.hidden = true;
      if (loading) body.replaceChildren(h("div", { class: "pr-loading big" }, h("i", { class: "spin" }), `Reading pull request #${arg}…`));
      else if (context && !context.ok) body.replaceChildren(problemView(context, () => void load()));
      else body.replaceChildren(h("div", { class: "pr-problem" }, h("div", { class: "pr-problem-title" }, `Pull request #${arg} could not be read`), h("div", { class: "pr-problem-text" }, problem), h("div", { class: "pr-problem-acts" }, h("button", { type: "button", class: "btn", onclick: () => void load() }, "Try again"))));
      return;
    }
    // Where the keyboard is, and what was selected there, survive the redraw.
    const active = document.activeElement as HTMLElement | null;
    const inside = active && el.contains(active) ? active : null;
    const key = inside?.dataset.key;
    const sel = inside instanceof HTMLTextAreaElement ? [inside.selectionStart, inside.selectionEnd] : null;
    const fileFocus = inside?.classList.contains("pr-diff") ? inside.closest<HTMLElement>("[data-file]")?.dataset.file : undefined;
    const top = body.scrollTop;

    tabsBar.hidden = false;
    renderHead(pr);
    renderTabs(pr);
    body.setAttribute("role", "tabpanel");
    body.className = `pr-body ${tab}`;
    const nodes = tab === "talk" ? talk(pr) : tab === "commits" ? commitsTab(pr) : tab === "checks" ? checksTab(pr) : filesTab(pr);
    if (problem) nodes.unshift(h("div", { class: "pr-warn bad" }, h("i", { html: icons.warn }), `Could not refresh: ${problem}`));
    body.replaceChildren(...nodes);
    body.scrollTop = inside || !jumpTo ? top : 0;
    if (key) {
      const again = body.querySelector<HTMLElement>(`[data-key="${CSS.escape(key)}"]`);
      again?.focus({ preventScroll: true });
      if (again instanceof HTMLTextAreaElement && sel) again.setSelectionRange(sel[0]!, sel[1]!);
    } else if (fileFocus) body.querySelector<HTMLElement>(`[data-file="${CSS.escape(fileFocus)}"] .pr-diff`)?.focus({ preventScroll: true });
    if (jumpTo && tab === "files") {
      const file = jumpTo;
      jumpTo = null;
      if (folded.get(file) !== false && !body.querySelector(`[data-file="${CSS.escape(file)}"] .pr-diff`)) {
        folded.set(file, false);
        jumpTo = file;
        render();
        return;
      }
      body.querySelector<HTMLElement>(`[data-file="${CSS.escape(file)}"]`)?.scrollIntoView({ block: "start" });
    }
    if (wantFocus) {
      const still = wantFocus();
      wantFocus = false;
      if (still) tabsBar.querySelector<HTMLElement>(".on")?.focus();
    }
  }

  // ---- keys and clicks ---------------------------------------------------------------------------

  tabsBar.addEventListener("keydown", (e) => {
    if (e.key !== "ArrowLeft" && e.key !== "ArrowRight" && e.key !== "Home" && e.key !== "End") return;
    e.preventDefault();
    const at = TABS.indexOf(tab);
    const next = e.key === "Home" ? 0 : e.key === "End" ? TABS.length - 1 : (at + (e.key === "ArrowRight" ? 1 : TABS.length - 1)) % TABS.length;
    setTab(TABS[next]!, true);
  });

  body.addEventListener("scroll", () => {
    scroll[tab] = body.scrollTop;
  });

  el.addEventListener("click", (e) => {
    const target = e.target as HTMLElement;
    const link = target.closest("a");
    if (link && el.contains(link)) {
      // Links in a description lead out of the app, in the browser, and only to web addresses.
      e.preventDefault();
      openLink((link.getAttribute("href") ?? "").replace(/^http:/i, "https:"));
      return;
    }
    const copy = target.closest<HTMLElement>(".copy-code");
    if (copy) void copyText(copy.parentElement?.querySelector("code")?.textContent ?? "", "Copied");
  });

  // ---- staying current ------------------------------------------------------------------------------

  const offs = [
    prChanged.on((n) => {
      if (n !== null && n !== number) return;
      if (pane.visible()) void load();
      else loadedAt = 0;
    }),
    connection.on((up) => {
      if (up && pane.visible() && Date.now() - loadedAt > POLL_RUNNING) void load();
    }),
  ];
  const timer = window.setInterval(() => {
    if (disposed || !pane.visible() || document.hidden || !online || !state.project) return;
    const wait = pr?.state === "open" && pr.checks?.state === "running" ? POLL_RUNNING : POLL_IDLE;
    if (Date.now() - loadedAt >= wait) void load();
    else if (pr && tab === "talk" && !el.contains(document.activeElement)) render();
  }, 10_000);

  void load();

  return {
    el,
    focus() {
      const on = tabsBar.querySelector<HTMLElement>(".on");
      if (on) on.focus();
      else wantFocus = focusAsked();
    },
    shown() {
      if (pr && Date.now() - loadedAt > 30_000) void load();
    },
    hidden() {
      wantFocus = false;
    },
    dispose() {
      disposed = true;
      clearInterval(timer);
      for (const off of offs) off();
    },
  };
}
