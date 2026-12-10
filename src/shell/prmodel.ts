/**
 * The parts of the pull request views that are plain data in, plain data out:
 * reading a patch into lines, filtering the list, the words for a state.
 * Nothing here touches the page, so it can be tested without one.
 */
import type { ChecksSummary, PrContext, PrSummary, PrThread, ReviewState } from "../host/services/pr-model";

export interface DiffLine {
  kind: "hunk" | "add" | "del" | "ctx" | "note";
  text: string;
  /** Line number in the file before the change; null where there is none. */
  old: number | null;
  /** Line number in the file after it. */
  new: number | null;
}

/** A file's patch (the hunks GitHub sends, without the file header) as numbered lines. */
export function parsePatch(patch: string): DiffLine[] {
  const out: DiffLine[] = [];
  let before = 0;
  let after = 0;
  const lines = patch.replace(/\r\n/g, "\n").split("\n");
  // A patch ends with a line break; what follows it is not a line of the file.
  if (lines.length && lines[lines.length - 1] === "") lines.pop();
  for (const line of lines) {
    const hunk = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
    if (hunk) {
      before = Number(hunk[1]);
      after = Number(hunk[2]);
      out.push({ kind: "hunk", text: line, old: null, new: null });
    } else if (line.startsWith("+")) out.push({ kind: "add", text: line.slice(1), old: null, new: after++ });
    else if (line.startsWith("-")) out.push({ kind: "del", text: line.slice(1), old: before++, new: null });
    else if (line.startsWith("\\")) out.push({ kind: "note", text: line.slice(1).trim(), old: null, new: null });
    else out.push({ kind: "ctx", text: line.slice(1), old: before++, new: after++ });
  }
  return out;
}

/** The key a thread and a diff line share when the thread sits on that line. */
export const lineKey = (side: "LEFT" | "RIGHT", line: number): string => `${side}:${line}`;

/** Where a line can take a comment: removed lines on the old side, everything else on the new one. */
export function commentTarget(line: DiffLine): { side: "LEFT" | "RIGHT"; line: number } | null {
  if (line.kind === "del" && line.old !== null) return { side: "LEFT", line: line.old };
  if ((line.kind === "add" || line.kind === "ctx") && line.new !== null) return { side: "RIGHT", line: line.new };
  return null;
}

/** A file's threads by the line they sit on; those whose line is gone from the diff come back under "outdated". */
export function threadsByLine(threads: PrThread[], file: string, lines: DiffLine[]): { placed: Map<string, PrThread[]>; outdated: PrThread[] } {
  const present = new Set<string>();
  for (const l of lines) {
    if (l.old !== null && l.kind !== "add") present.add(lineKey("LEFT", l.old));
    if (l.new !== null && l.kind !== "del") present.add(lineKey("RIGHT", l.new));
  }
  const placed = new Map<string, PrThread[]>();
  const outdated: PrThread[] = [];
  for (const t of threads) {
    if (t.path !== file) continue;
    const key = t.line !== null ? lineKey(t.side, t.line) : "";
    if (!key || !present.has(key)) {
      outdated.push(t);
      continue;
    }
    placed.set(key, [...(placed.get(key) ?? []), t]);
  }
  return { placed, outdated };
}

export type ListTab = "mine" | "review" | "all";

/** The rows a tab and a search show. Every word typed has to be somewhere in the number, title, author, branch or labels. */
export function filterPulls(pulls: PrSummary[], tab: ListTab, query: string): PrSummary[] {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  return pulls.filter((p) => {
    if (tab === "mine" && !p.mine) return false;
    if (tab === "review" && !p.reviewRequested) return false;
    if (words.length === 0) return true;
    const hay = `#${p.number} ${p.title} ${p.author} ${p.branch} ${p.labels.join(" ")} ${p.draft ? "draft" : ""}`.toLowerCase();
    return words.every((w) => hay.includes(w));
  });
}

export function checksText(c: ChecksSummary | undefined): string {
  if (!c) return "Checks not loaded yet";
  if (c.state === "none") return "No checks";
  if (c.state === "failing") return `${c.failed} of ${c.total} ${c.total === 1 ? "check" : "checks"} failing`;
  if (c.state === "running") return `${c.running} ${c.running === 1 ? "check" : "checks"} still running`;
  return c.total === 1 ? "The check passed" : `All ${c.total} checks passed`;
}

export function reviewText(r: ReviewState | undefined): string {
  return r === "approved" ? "Approved" : r === "changes" ? "Changes requested" : r === "waiting" ? "Review requested" : "";
}

export function stateText(p: Pick<PrSummary, "state" | "draft">): string {
  return p.state === "merged" ? "Merged" : p.state === "closed" ? "Closed" : p.draft ? "Draft" : "Open";
}

/** A short name for what is wrong, above the one line that says what to do. */
export function problemTitle(c: PrContext): string {
  switch (c.problem) {
    case "gh-missing":
      return "The GitHub CLI is needed";
    case "not-logged-in":
      return "Sign in to GitHub";
    case "offline":
      return "Can't reach GitHub";
    case "rate-limited":
      return "GitHub needs a pause";
    case "no-access":
      return "No access to this repository";
    case "not-github":
    case "no-remote":
      return "Not on GitHub";
    case "not-a-repo":
    case "no-git":
      return "No repository yet";
    default:
      return "Pull requests are unavailable";
  }
}

/** Templates are full of notes to the author inside HTML comments; they are not part of what was written. */
export function withoutComments(markdown: string): string {
  return markdown.replace(/<!--[\s\S]*?-->/g, "").replace(/\n{3,}/g, "\n\n").trim();
}

/** What GitHub means by its merge state, as a sentence. Empty when there is nothing to say. */
export function mergeNote(state: string, mergeable: boolean | null, base: string): { text: string; bad: boolean } | null {
  if (state === "dirty" || mergeable === false) return { text: `This branch has conflicts with ${base}. Resolve them before merging.`, bad: true };
  if (state === "blocked") return { text: "Merging is blocked until the required reviews and checks are in.", bad: true };
  if (state === "behind") return { text: `This branch is behind ${base}. Update it before merging.`, bad: false };
  if (state === "unstable") return { text: "Some checks have not passed.", bad: false };
  if (state === "unknown" || mergeable === null) return { text: "GitHub is still working out whether this can be merged.", bad: false };
  return null;
}
