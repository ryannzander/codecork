/**
 * Pull requests for the open project: listing, reading, opening, reviewing
 * and merging them, through the GitHub CLI the user is signed in to.
 *
 * Which repository is meant comes from the project's own remote (its host
 * too, so GitHub Enterprise works). Everything is asked of GitHub's REST API
 * with `gh api`; the three things REST cannot do (which review threads are
 * resolved, resolving one, and switching between draft and ready) go to its
 * GraphQL API and say so plainly where that is refused.
 *
 * Every value that arrives from the window is checked here before it is used:
 * numbers are whole and positive, branch names are names, text has a length
 * limit. Nothing from the window or from GitHub becomes a command-line
 * argument other than inside a request path that was built from checked
 * pieces.
 */
import { randomBytes } from "node:crypto";
import * as fsp from "node:fs/promises";
import * as path from "node:path";
import { ClaudeProcess, type AssistantBlock, type ClaudeMessage } from "../../core/claude/process";
import type { App, Service } from "../app";
import { GhError, GitError, git, isOtherForge, json, loginCommand, pages, parseRemote, request, validName, type GhTarget, type Remote } from "./pr-gh";
import {
  addressCommentsPrompt,
  checksFrom,
  cleanSuggestion,
  commentsFrom,
  commitsFrom,
  draftFromCommits,
  filesFrom,
  fixChecksPrompt,
  logExcerpt,
  REVIEW_SYSTEM,
  reviewRequest,
  reviewsFrom,
  reviewState,
  SUGGEST_SYSTEM,
  summarize,
  summaryOf,
  TEMPLATE_PATHS,
  threadsFrom,
  type ChecksSummary,
  type FailedCheck,
  type MergeMethod,
  type PrCheck,
  type PrContext,
  type PrCurrent,
  type PrDetail,
  type PrDraft,
  type PrList,
  type PrProblem,
  type PromptKind,
  type PrSummary,
  type RawCheckRun,
  type RawComment,
  type RawCommit,
  type RawFile,
  type RawPull,
  type RawReview,
  type RawReviewComment,
  type RawStatus,
  type ReviewState,
  type ThreadInfo,
} from "./pr-model";

export type * from "./pr-model";

export interface PrApi {
  /** Whether pull requests work here. `fresh` asks GitHub again instead of using what is remembered. */
  context(fresh?: boolean): Promise<PrContext>;
  /** The open pull requests, most recently updated first. */
  list(): Promise<PrList>;
  /** Checks and review state for some of them, which cost a few requests each. */
  badges(numbers: number[]): Promise<Record<number, { checks: ChecksSummary; review: ReviewState }>>;
  get(number: number): Promise<PrDetail>;
  /** The pull request of the branch that is checked out. */
  current(fresh?: boolean): Promise<PrCurrent>;
  /** The part of a failing check's log worth reading. */
  log(number: number, check: number): Promise<{ text: string }>;
  /** One changed file as it was before and as it is in the pull request, for a full comparison. */
  sides(number: number, file: string): Promise<{ before: string | null; after: string | null }>;
  draft(base?: string): Promise<PrDraft>;
  /** A title and description written by the quick model from the branch's commits and diff. */
  suggest(base?: string): Promise<{ title: string; body: string }>;
  create(input: { title: string; body: string; base: string; draft?: boolean }): Promise<PrSummary>;
  comment(number: number, body: string): Promise<void>;
  reply(number: number, comment: number, body: string): Promise<void>;
  /** A new comment on one line of the diff. */
  lineComment(number: number, at: { path: string; line: number; side: "LEFT" | "RIGHT"; body: string }): Promise<void>;
  resolve(number: number, thread: string, resolved: boolean): Promise<void>;
  review(number: number, input: { event: "approve" | "request-changes" | "comment"; body: string }): Promise<void>;
  setDraft(number: number, draft: boolean): Promise<void>;
  merge(number: number, opts: { method: MergeMethod; deleteBranch?: boolean }): Promise<{ branchDeleted: boolean }>;
  setState(number: number, state: "open" | "closed"): Promise<void>;
  /** Fetches the pull request's branch and switches to it. */
  checkout(number: number): Promise<{ branch: string }>;
  /** Starts the failed GitHub Actions jobs again. */
  rerun(number: number): Promise<{ runs: number }>;
  /** The message that hands a job to the agent, with everything from GitHub quoted as data. */
  prompt(number: number, kind: PromptKind): Promise<{ text: string; branch: string; checkedOut: boolean }>;
  /** A review written by the model, for the user to edit before posting. */
  draftReview(number: number): Promise<{ body: string }>;
}

export interface PrServiceOptions {
  /** The GitHub CLI and any leading arguments. Tests put a stand-in here. */
  program?: string[];
}

// ---- limits ---------------------------------------------------------------------------------

/** GitHub's own limit for a comment or a description. */
const MAX_BODY = 65_536;
const MAX_TITLE = 256;
const CONTEXT_TTL = 5 * 60_000;
const PROBLEM_TTL = 8_000;
const CURRENT_TTL = 10_000;
const BADGE_TTL = 5 * 60_000;
const BADGE_RUNNING_TTL = 30_000;
const MAX_SIDE = 2 * 1024 * 1024;
const SUGGEST_DIFF = 40_000;
const CLAUDE_TIMEOUT = 120_000;

// ---- checking what the window sent -------------------------------------------------------------

function num(value: unknown, what = "pull request number"): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0 || value > 1e15) throw new Error(`That is not a ${what}`);
  return value;
}

function text(value: unknown, what: string, opts: { max?: number; empty?: boolean } = {}): string {
  if (typeof value !== "string") throw new Error(`${what} is missing`);
  const clean = value.replace(/\r\n/g, "\n").replace(/\u0000/g, "").trim();
  const max = opts.max ?? MAX_BODY;
  if (clean.length > max) throw new Error(`${what} is too long (${max.toLocaleString("en-US")} characters at most)`);
  if (!clean && !opts.empty) throw new Error(`${what} is empty`);
  return clean;
}

/** The same rule git itself applies to branch names, so one can never be read as an option or a path trick. */
function branchName(value: unknown): string {
  const clean = typeof value === "string" ? value.trim() : "";
  if (!clean || clean.startsWith("-") || clean.length > 250 || /[\0-\x20~^:?*[\\\x7f]|\.\.|@\{|\/\/|^\/|\/$|\.$|\.lock(\/|$)|^@$/.test(clean)) throw new Error("That is not a valid branch name");
  return clean;
}

const isBranch = (value: unknown): value is string => {
  try {
    branchName(value);
    return true;
  } catch {
    return false;
  }
};

function oneOf<T extends string>(value: unknown, allowed: readonly T[], what: string): T {
  if (typeof value !== "string" || !allowed.includes(value as T)) throw new Error(`That is not a ${what}`);
  return value as T;
}

/** A file path inside a repository, as a request path: each part escaped, none of them "." or "..". */
function repoPath(value: unknown): string {
  if (typeof value !== "string" || !value || value.length > 4096 || value.includes("\0") || value.startsWith("/")) throw new Error("That is not a file in this pull request");
  const parts = value.split("/");
  if (parts.some((p) => !p || p === "." || p === "..")) throw new Error("That is not a file in this pull request");
  return parts.map(encodeURIComponent).join("/");
}

const sha = (value: unknown): string => {
  if (typeof value !== "string" || !/^[0-9a-f]{40,64}$/.test(value)) throw new Error("GitHub sent a commit id CodeCork could not read");
  return value;
};

const refPath = (ref: string): string => ref.split("/").map(encodeURIComponent).join("/");

// ---- the service ---------------------------------------------------------------------------------

interface Located {
  root: string;
  /** The remote this checkout talks to. */
  remoteName: string;
  where: Remote;
  /** Every remote, for finding the one that points at another repository. */
  remotes: Map<string, Remote>;
  branch: string | null;
  /** HEAD's commit, "" before the first one. */
  head: string;
  upstream: string | null;
  /** Commits are waiting to be pushed, or the branch is not on the remote at all. */
  unpushed: boolean;
}

interface Ready {
  context: PrContext & { ok: true; host: string; owner: string; repo: string; viewer: string; defaultBranch: string };
  target: GhTarget;
  located: Located;
  /** `repos/owner/name` of where pull requests go. */
  base: string;
  /** `repos/owner/name` of where this checkout pushes. */
  mine: string;
  headOwner: string;
}

interface RawRepo {
  full_name?: string;
  name?: string;
  owner?: { login?: string };
  default_branch?: string;
  fork?: boolean;
  parent?: { name?: string; owner?: { login?: string } };
  permissions?: { push?: boolean; admin?: boolean; maintain?: boolean };
  allow_merge_commit?: boolean;
  allow_squash_merge?: boolean;
  allow_rebase_merge?: boolean;
  delete_branch_on_merge?: boolean;
}

class Problem extends Error {
  constructor(
    readonly problem: PrProblem,
    message: string,
    readonly command?: string,
    readonly until = 0,
  ) {
    super(message);
  }
}

export function prService(app: App, options: PrServiceOptions = {}): Service {
  const program = options.program ?? ["gh"];
  let disposed = false;

  const viewers = new Map<string, string>();
  let contextCache: { key: string; at: number; until: number; value: Ready | Problem } | null = null;
  let contextFlight: { key: string; promise: Promise<Ready> } | null = null;
  let currentCache: { key: string; at: number; value: PrCurrent } | null = null;
  const badgeCache = new Map<string, { at: number; ttl: number; value: { checks: ChecksSummary; review: ReviewState } }>();
  /** What the last listing said about each pull request, so its badges can be fetched without asking again. */
  const listed = new Map<number, { sha: string; updatedAt: number; requested: number }>();

  const forget = (): void => {
    contextCache = null;
    currentCache = null;
    badgeCache.clear();
    listed.clear();
  };
  app.hooks.on("project", forget);
  app.hooks.on("dispose", () => {
    disposed = true;
    forget();
  });

  const changed = (number?: number): void => {
    currentCache = null;
    badgeCache.clear();
    if (!disposed) app.push("pr", "changed", { number: number ?? null });
  };

  // ---- where are we ---------------------------------------------------------------------------

  const locate = async (root: string): Promise<Located> => {
    let inside: string;
    try {
      inside = (await git(root, ["rev-parse", "--is-inside-work-tree"])).trim();
    } catch (err) {
      const message = (err as Error).message;
      if (/not installed/i.test(message)) throw new Problem("no-git", "Git is not installed. Install it from git-scm.com and restart CodeCork.");
      throw new Problem("not-a-repo", "This folder is not a git repository yet. Start one in the Changes view.");
    }
    if (inside !== "true") throw new Problem("not-a-repo", "This folder is not a git repository yet. Start one in the Changes view.");
    const urls = new Map<string, string>();
    for (const line of (await git(root, ["remote", "-v"])).split("\n")) {
      const m = /^(\S+)\t(.+) \(fetch\)$/.exec(line);
      if (m) urls.set(m[1]!, m[2]!);
    }
    if (urls.size === 0) throw new Problem("no-remote", "This project is not on GitHub yet. Create a repository there, then add it in a terminal: git remote add origin <address>");
    const branch = (await git(root, ["symbolic-ref", "--quiet", "--short", "HEAD"], { ok: [1] })).trim() || null;
    const head = (await git(root, ["rev-parse", "--verify", "--quiet", "HEAD"], { ok: [1] })).trim();
    let upstreamRemote = "";
    let upstream: string | null = null;
    let track = "";
    if (branch && isBranch(branch)) {
      const out = (await git(root, ["for-each-ref", "--format=%(upstream:remotename)%1f%(upstream:short)%1f%(upstream:track)", `refs/heads/${branch}`])).trim();
      const [r, short, t] = out.split("\x1f");
      upstreamRemote = r ?? "";
      upstream = short || null;
      track = t ?? "";
    }
    const remoteName = upstreamRemote && urls.has(upstreamRemote) ? upstreamRemote : urls.has("origin") ? "origin" : [...urls.keys()][0]!;
    const remotes = new Map<string, Remote>();
    for (const [name, url] of urls) {
      const parsed = parseRemote(url);
      if (parsed) remotes.set(name, parsed);
    }
    const where = remotes.get(remoteName);
    if (!where) throw new Problem("not-github", "This project's remote is not a GitHub address, so there are no pull requests to show.");
    if (isOtherForge(where.host)) throw new Problem("not-github", `This project's remote is on ${where.host}. Pull requests in CodeCork work with GitHub.`);
    return { root, remoteName, where, remotes, branch, head, upstream, unpushed: !upstream || /ahead|gone/.test(track) };
  };

  const asProblem = (err: unknown, located?: Located): Problem => {
    if (err instanceof Problem) return err;
    const host = located?.where.host ?? "github.com";
    if (err instanceof GhError) {
      if (err.kind === "gh-missing") return new Problem("gh-missing", err.message, "gh auth login");
      if (err.kind === "not-logged-in") {
        const known = host === "github.com" || host.endsWith(".ghe.com");
        return new Problem("not-logged-in", known ? err.message : `The GitHub CLI is not signed in to ${host}. If that is a GitHub Enterprise server, run this in a terminal: ${loginCommand(host)}`, loginCommand(host));
      }
      if (err.kind === "offline" || err.kind === "timeout") return new Problem("offline", err.message);
      if (err.kind === "rate-limited") return new Problem("rate-limited", err.message, undefined, err.resetAt);
      if (err.kind === "no-access") return new Problem("no-access", err.message, "gh auth refresh");
      if (err.status === 404 && located) {
        return new Problem("no-access", `GitHub cannot find ${located.where.owner}/${located.where.repo} with the account that is signed in. Check the remote's address, or sign in with an account that can see it: ${loginCommand(host)}`, loginCommand(host));
      }
    }
    return new Problem("error", (err as Error)?.message || "Something went wrong talking to GitHub");
  };

  const resolve = async (root: string): Promise<Ready> => {
    let located: Located | undefined;
    try {
      located = await locate(root);
      const here = located;
      const target: GhTarget = { program, cwd: root, host: here.where.host };
      const mine = `repos/${here.where.owner}/${here.where.repo}`;
      const [viewer, repo] = await Promise.all([
        viewers.has(here.where.host) ? viewers.get(here.where.host)! : json<{ login?: string }>(target, "user").then((u) => (typeof u?.login === "string" ? u.login : "")),
        json<RawRepo>(target, mine),
      ]);
      if (viewer) viewers.set(here.where.host, viewer);
      // A fork's pull requests live in (and go to) the repository it was forked from.
      let baseRepo = repo;
      let owner = here.where.owner;
      let name = here.where.repo;
      const parent = repo.fork ? repo.parent : undefined;
      if (parent && validName(parent.owner?.login) && validName(parent.name)) {
        owner = parent.owner!.login!;
        name = parent.name!;
        baseRepo = await json<RawRepo>(target, `repos/${owner}/${name}`);
      }
      const methods: MergeMethod[] = [];
      if (baseRepo.allow_squash_merge !== false) methods.push("squash");
      if (baseRepo.allow_merge_commit !== false) methods.push("merge");
      if (baseRepo.allow_rebase_merge !== false) methods.push("rebase");
      const forked = owner !== here.where.owner || name !== here.where.repo;
      const context: Ready["context"] = {
        ok: true,
        host: here.where.host,
        owner,
        repo: name,
        ...(forked ? { head: { owner: here.where.owner, repo: here.where.repo } } : {}),
        viewer,
        defaultBranch: typeof baseRepo.default_branch === "string" && isBranch(baseRepo.default_branch) ? baseRepo.default_branch : "main",
        canPush: repo.permissions?.push === true,
        canWrite: baseRepo.permissions?.push === true,
        mergeMethods: methods.length ? methods : ["merge"],
        deleteBranchOnMerge: baseRepo.delete_branch_on_merge === true,
      };
      return { context, target, located: here, base: `repos/${owner}/${name}`, mine, headOwner: here.where.owner };
    } catch (err) {
      throw asProblem(err, located);
    }
  };

  /** Where pull requests live for the open project, remembered for a few minutes. Throws a Problem when they cannot be used. */
  const ready = async (fresh = false): Promise<Ready> => {
    const root = app.root();
    const now = Date.now();
    if (!fresh && contextCache && contextCache.key === root && now < contextCache.until) {
      if (contextCache.value instanceof Problem) throw contextCache.value;
      // The branch can change under a remembered answer; that part is cheap to look up again.
      const located = await locate(root).catch((err) => {
        throw asProblem(err);
      });
      const cached = contextCache.value;
      if (located.where.host === cached.located.where.host && located.where.owner === cached.located.where.owner && located.where.repo === cached.located.where.repo) return { ...cached, located };
    }
    if (contextFlight?.key === root) return contextFlight.promise;
    const promise = resolve(root).then(
      (value) => {
        if (app_root() === root) contextCache = { key: root, at: Date.now(), until: Date.now() + CONTEXT_TTL, value };
        return value;
      },
      (err: Problem) => {
        // A problem is remembered only briefly, so "Try again" really tries; a rate limit, until it lifts.
        const until = err.problem === "rate-limited" && err.until ? Math.min(err.until, Date.now() + CONTEXT_TTL) : Date.now() + PROBLEM_TTL;
        if (app_root() === root) contextCache = { key: root, at: Date.now(), until, value: err };
        throw err;
      },
    );
    contextFlight = { key: root, promise };
    void promise.catch(() => undefined).finally(() => {
      if (contextFlight?.promise === promise) contextFlight = null;
    });
    return promise;
  };

  const app_root = (): string | null => {
    try {
      return app.root();
    } catch {
      return null;
    }
  };

  const contextOf = async (fresh = false): Promise<PrContext> => {
    try {
      return (await ready(fresh)).context;
    } catch (err) {
      if (err instanceof Problem) return { ok: false, problem: err.problem, detail: err.message, ...(err.command ? { command: err.command } : {}) };
      throw err;
    }
  };

  // ---- reading -----------------------------------------------------------------------------------

  /** A list that some sign-ins may not read (checks, with a narrow token) is empty instead of failing the whole pull request. */
  const lenient = async <T>(work: Promise<T>, fallback: T): Promise<T> => {
    try {
      return await work;
    } catch (err) {
      if (err instanceof GhError && err.kind === "http" && (err.status === 403 || err.status === 404 || err.status === 422)) return fallback;
      throw err;
    }
  };

  const checksOf = async (r: Ready, commit: string): Promise<PrCheck[]> => {
    if (!commit) return [];
    const [runs, status] = await Promise.all([
      lenient(pages<RawCheckRun>(r.target, `${r.base}/commits/${commit}/check-runs`, { maxPages: 3, pick: (d) => ((d as { check_runs?: RawCheckRun[] })?.check_runs ?? []) as RawCheckRun[] }).then((p) => p.items), []),
      lenient(json<{ statuses?: RawStatus[] }>(r.target, `${r.base}/commits/${commit}/status?per_page=100`).then((s) => (Array.isArray(s?.statuses) ? s.statuses : [])), []),
    ]);
    return checksFrom(runs, status);
  };

  const pull = (r: Ready, number: number): Promise<RawPull> => json<RawPull>(r.target, `${r.base}/pulls/${number}`);

  const badge = async (r: Ready, number: number, commit: string, updatedAt: number, requested: number): Promise<{ checks: ChecksSummary; review: ReviewState }> => {
    const key = `${r.base}#${number}:${commit}:${updatedAt}`;
    const hit = badgeCache.get(key);
    if (hit && Date.now() - hit.at < hit.ttl) return hit.value;
    const [checks, reviews] = await Promise.all([checksOf(r, commit), lenient(pages<RawReview>(r.target, `${r.base}/pulls/${number}/reviews`, { maxPages: 2 }).then((p) => p.items), [])]);
    const value = { checks: summarize(checks), review: reviewState(reviewsFrom(reviews), requested) };
    badgeCache.set(key, { at: Date.now(), ttl: value.checks.state === "running" ? BADGE_RUNNING_TTL : BADGE_TTL, value });
    if (badgeCache.size > 500) badgeCache.delete(badgeCache.keys().next().value!);
    return value;
  };

  const THREADS = `query($owner:String!,$repo:String!,$number:Int!,$after:String){repository(owner:$owner,name:$repo){pullRequest(number:$number){reviewThreads(first:100,after:$after){pageInfo{hasNextPage endCursor}nodes{id isResolved isOutdated comments(first:1){nodes{databaseId}}}}}}}`;

  interface Gql<T> {
    data?: T | null;
    errors?: { message?: string }[];
  }

  const graphql = async <T>(r: Ready, query: string, variables: Record<string, unknown>): Promise<T> => {
    const res = await json<Gql<T>>(r.target, "graphql", { body: { query, variables } });
    if (res?.errors?.length || !res?.data) throw new GhError("http", String(res?.errors?.[0]?.message ?? "GitHub did not answer").slice(0, 300));
    return res.data;
  };

  /** Which review threads are resolved. Null when GitHub's GraphQL API would not answer (some sign-ins cannot use it). */
  const threadInfo = async (r: Ready, number: number): Promise<Map<number, ThreadInfo> | null> => {
    type Page = { repository?: { pullRequest?: { reviewThreads?: { pageInfo?: { hasNextPage?: boolean; endCursor?: string | null }; nodes?: { id?: string; isResolved?: boolean; isOutdated?: boolean; comments?: { nodes?: { databaseId?: number }[] } }[] } } } };
    const out = new Map<number, ThreadInfo>();
    let after: string | null = null;
    try {
      for (let page = 0; page < 5; page++) {
        const data: Page = await graphql<Page>(r, THREADS, { owner: r.context.owner, repo: r.context.repo, number, after });
        const threads = data.repository?.pullRequest?.reviewThreads;
        for (const t of threads?.nodes ?? []) {
          const first = t.comments?.nodes?.[0]?.databaseId;
          if (typeof first === "number" && typeof t.id === "string") out.set(first, { id: t.id, resolved: t.isResolved === true, outdated: t.isOutdated === true });
        }
        if (!threads?.pageInfo?.hasNextPage || !threads.pageInfo.endCursor) break;
        after = threads.pageInfo.endCursor;
      }
    } catch (err) {
      if (err instanceof GhError && (err.kind === "offline" || err.kind === "timeout" || err.kind === "gh-missing")) throw err;
      return null;
    }
    return out;
  };

  const detail = async (number: number): Promise<{ r: Ready; raw: RawPull; detail: PrDetail }> => {
    const r = await ready();
    const p = `${r.base}/pulls/${number}`;
    const [raw, commits, files, reviews, reviewComments, comments, info] = await Promise.all([
      pull(r, number),
      pages<RawCommit>(r.target, `${p}/commits`, { maxPages: 3 }),
      pages<RawFile>(r.target, `${p}/files`, { maxPages: 5 }),
      pages<RawReview>(r.target, `${p}/reviews`, { maxPages: 3 }),
      pages<RawReviewComment>(r.target, `${p}/comments`, { maxPages: 5 }),
      pages<RawComment>(r.target, `${r.base}/issues/${number}/comments`, { maxPages: 5 }),
      threadInfo(r, number),
    ]);
    const summary = summaryOf(raw, r.context.viewer);
    const checks = await checksOf(r, summary.sha);
    const readReviews = reviewsFrom(reviews.items);
    const checksSummary = summarize(checks);
    const requested = (raw.requested_reviewers?.length ?? 0) + (raw.requested_teams?.length ?? 0);
    listed.set(number, { sha: summary.sha, updatedAt: summary.updatedAt, requested });
    const branch = r.located.branch;
    const out: PrDetail = {
      ...summary,
      checks: checksSummary,
      review: reviewState(readReviews, requested),
      body: typeof raw.body === "string" ? raw.body.slice(0, 200_000) : "",
      nodeId: typeof raw.node_id === "string" ? raw.node_id : "",
      mergeable: typeof raw.mergeable === "boolean" ? raw.mergeable : null,
      mergeableState: typeof raw.mergeable_state === "string" ? raw.mergeable_state.slice(0, 40) : "unknown",
      ...(raw.merged_by?.login ? { mergedBy: String(raw.merged_by.login).slice(0, 100) } : {}),
      additions: Number(raw.additions) || 0,
      deletions: Number(raw.deletions) || 0,
      changedFiles: Number(raw.changed_files) || files.items.length,
      headRepo: typeof raw.head?.repo?.full_name === "string" ? raw.head.repo.full_name.slice(0, 300) : null,
      commits: commitsFrom(commits.items),
      files: filesFrom(files.items),
      truncated: commits.more || files.more,
      checkRuns: checks,
      // A review with nothing written in it and no verdict is only the wrapper of its line comments.
      reviews: readReviews.filter((v) => v.state !== "pending" && (v.body.trim() || v.state !== "commented")),
      comments: commentsFrom(comments.items),
      threads: threadsFrom(reviewComments.items, info),
      ...(info === null ? { threadsNote: "GitHub would not say which threads are resolved with this sign-in, so they are all shown as open and cannot be resolved from here." } : {}),
      checkedOut: !!branch && (branch === summary.branch || branch === `pr/${number}`),
      context: r.context,
    };
    return { r, raw, detail: out };
  };

  /** The pull requests whose branch is `branch` in the repository this checkout pushes to, the open one first. */
  const forBranch = async (r: Ready, branch: string): Promise<RawPull[]> => {
    const found = await json<RawPull[]>(r.target, `${r.base}/pulls?head=${encodeURIComponent(`${r.headOwner}:${branch}`)}&state=all&sort=updated&direction=desc&per_page=10&page=1`);
    const list = Array.isArray(found) ? found : [];
    return [...list.filter((p) => p.state === "open"), ...list.filter((p) => p.state !== "open")];
  };

  // ---- the working copy ------------------------------------------------------------------------------

  /** The local name of the remote that points at `owner/name`, if there is one. */
  const remoteFor = (located: Located, full: string): string | undefined => {
    for (const [name, where] of located.remotes) if (`${where.owner}/${where.repo}`.toLowerCase() === full.toLowerCase() && where.host === located.where.host) return name;
    return undefined;
  };

  const exists = async (root: string, ref: string): Promise<boolean> => !!(await git(root, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`], { ok: [1] })).trim();

  /** The commit a branch started from, as a ref git can compare with: the remote's copy of the target branch, else a local one. */
  const baseRef = async (r: Ready, base: string): Promise<string | null> => {
    const root = r.located.root;
    const remote = remoteFor(r.located, `${r.context.owner}/${r.context.repo}`) ?? r.located.remoteName;
    for (const ref of [`refs/remotes/${remote}/${base}`, `refs/heads/${base}`]) if (await exists(root, ref)) return ref;
    return null;
  };

  const template = async (root: string): Promise<string | null> => {
    let top: string;
    try {
      top = (await git(root, ["rev-parse", "--show-toplevel"])).trim();
    } catch {
      return null;
    }
    const candidates = [...TEMPLATE_PATHS];
    try {
      // A folder of templates: the first one, as there is no way to ask which is meant.
      const dir = path.join(top, ".github", "PULL_REQUEST_TEMPLATE");
      for (const name of (await fsp.readdir(dir)).filter((n) => /\.md$/i.test(n)).sort().slice(0, 1)) candidates.push(path.join(".github", "PULL_REQUEST_TEMPLATE", name));
    } catch {
      // No such folder.
    }
    for (const rel of candidates) {
      try {
        const file = path.join(top, rel);
        const stat = await fsp.stat(file);
        if (!stat.isFile() || stat.size > 100_000) continue;
        return (await fsp.readFile(file, "utf8")).slice(0, 20_000);
      } catch {
        // Not there: try the next place.
      }
    }
    return null;
  };

  const branchCommits = async (root: string, from: string | null): Promise<{ short: string; subject: string; body: string }[]> => {
    const range = from ? [`${from}..HEAD`] : ["-1", "HEAD"];
    const out = await git(root, ["log", "--reverse", "--no-show-signature", "-n", "100", "--format=%h%x1f%s%x1f%b%x1e", ...range]).catch(() => "");
    return out
      .split("\x1e")
      .map((record) => record.replace(/^\n/, "").split("\x1f"))
      .filter((f) => f.length >= 3 && f[0])
      .map((f) => ({ short: f[0]!, subject: f[1]!, body: f[2]!.trim() }));
  };

  const makeDraft = async (wanted?: unknown): Promise<{ r: Ready; draft: PrDraft; from: string | null; template: string | null }> => {
    const r = await ready();
    const { located, context } = r;
    const base = wanted === undefined || wanted === null || wanted === "" ? context.defaultBranch : branchName(wanted);
    const branch = located.branch ?? "";
    const [branches, from, tpl] = await Promise.all([
      lenient(pages<{ name?: string }>(r.target, `${r.base}/branches`, { maxPages: 3 }).then((p) => p.items.map((b) => String(b.name ?? "")).filter(isBranch)), [] as string[]),
      baseRef(r, base),
      template(located.root),
    ]);
    const commits = branch && located.head ? await branchCommits(located.root, from) : [];
    const { title, body } = draftFromCommits(branch, commits, tpl);
    let blocked: string | undefined;
    let existing: number | undefined;
    if (!branch) blocked = "You are not on a branch. Create one for your changes first.";
    else if (!located.head) blocked = "There is nothing to open a pull request for yet: make a first commit.";
    else if (branch === base && !context.head) blocked = `You are on ${base}, the branch pull requests go into. Create a branch for your changes first.`;
    else if (from && commits.length === 0) blocked = `This branch has no commits that ${base} does not have yet.`;
    else if (!context.canPush) blocked = `You cannot push to ${located.where.owner}/${located.where.repo}. Fork it on GitHub, add your fork as a remote, and push this branch there.`;
    if (branch && !blocked) {
      const open = (await lenient(forBranch(r, branch), [])).find((p) => p.state === "open");
      if (open) existing = Number(open.number);
    }
    const bases = [...new Set([context.defaultBranch, ...branches])].filter((b) => b !== branch || !!context.head);
    return {
      r,
      from,
      template: tpl,
      draft: { branch, base, bases, title, body, template: tpl !== null, commits: commits.map((c) => ({ short: c.short, subject: c.subject })), needsPush: located.unpushed, ...(existing ? { existing } : {}), ...(blocked ? { blocked } : {}) },
    };
  };

  // ---- one question to the model ---------------------------------------------------------------------

  /** A fresh CLI process with no tools, the way the commit box drafts its message. */
  const askClaude = (system: string, prompt: string, model: string): Promise<string> => {
    const settings = app.settings.get();
    return new Promise<string>((resolve, reject) => {
      let proc: ClaudeProcess;
      try {
        proc = new ClaudeProcess({ command: settings.claudePath || "claude", cwd: app.root(), model, scratch: path.join(app.opts.dataDir, "scratch"), systemPrompt: system, tools: "", settingSources: "", effort: "low", subscriptionOnly: true });
      } catch (err) {
        reject(new Error(`Could not start Claude: ${(err as Error).message}`));
        return;
      }
      let settled = false;
      const done = (fn: () => void): void => {
        if (settled) return;
        settled = true;
        clearTimeout(limit);
        proc.kill();
        fn();
      };
      const limit = setTimeout(() => done(() => reject(new Error("Claude did not answer in time. Try again, or write it yourself."))), CLAUDE_TIMEOUT);
      proc.on("message", (m: ClaudeMessage) => {
        if (m.type === "assistant") {
          const said = ((m.message?.content ?? []) as AssistantBlock[]).map((b) => (b.type === "text" ? b.text : "")).join("");
          if (said.trim()) done(() => resolve(said));
        } else if (m.type === "result") {
          done(() => (m.is_error ? reject(new Error(claudeProblem(String(m.result ?? m.subtype ?? "")))) : resolve(String(m.result ?? ""))));
        }
      });
      proc.on("exit", (_code, stderr) => done(() => reject(new Error(claudeProblem(stderr)))));
      try {
        proc.send([{ type: "text", text: prompt }]);
      } catch (err) {
        done(() => reject(new Error(claudeProblem(String((err as Error).message)))));
      }
    });
  };

  const nonce = (): string => `x${randomBytes(6).toString("hex")}`;

  const readLog = async (r: Ready, check: number): Promise<string> => {
    try {
      const res = await request(r.target, `${r.base}/actions/jobs/${check}/logs`, { timeout: 60_000, max: 16 * 1024 * 1024 });
      const excerpt = logExcerpt(res.body);
      if (excerpt) return excerpt;
    } catch (err) {
      if (!(err instanceof GhError) || err.kind !== "http") throw err;
      // Not a GitHub Actions job, or its log has expired: what the check itself reported is the next best thing.
    }
    const run = await lenient(json<RawCheckRun & { output?: { title?: string | null; summary?: string | null; text?: string | null } }>(r.target, `${r.base}/check-runs/${check}`), null);
    const notes = await lenient(json<{ path?: string; start_line?: number; annotation_level?: string; message?: string }[]>(r.target, `${r.base}/check-runs/${check}/annotations?per_page=50&page=1`), []);
    const parts = [run?.output?.title, run?.output?.summary, run?.output?.text].filter((p): p is string => typeof p === "string" && !!p.trim());
    for (const a of Array.isArray(notes) ? notes : []) parts.push(`${String(a.path ?? "")}:${Number(a.start_line) || 0} ${String(a.annotation_level ?? "")}: ${String(a.message ?? "")}`);
    return parts.join("\n").slice(0, 4000);
  };

  const fail = (prefix: string, err: unknown): Error => {
    if (err instanceof GhError && err.kind === "http") return new Error(`${prefix}: ${err.message}`);
    return err instanceof Error ? err : new Error(String(err));
  };

  // ---- the calls ---------------------------------------------------------------------------------------

  const api: PrApi = {
    context(fresh) {
      app.root();
      return contextOf(fresh === true);
    },

    async list() {
      let r: Ready;
      try {
        r = await ready();
      } catch (err) {
        if (err instanceof Problem) return { context: await contextOf(), pulls: [], more: false };
        throw err;
      }
      const found = await pages<RawPull>(r.target, `${r.base}/pulls?state=open&sort=updated&direction=desc`, { maxPages: 3 });
      listed.clear();
      const pulls = found.items.map((raw) => {
        const s = summaryOf(raw, r.context.viewer);
        const requested = (raw.requested_reviewers?.length ?? 0) + (raw.requested_teams?.length ?? 0);
        listed.set(s.number, { sha: s.sha, updatedAt: s.updatedAt, requested });
        const known = badgeCache.get(`${r.base}#${s.number}:${s.sha}:${s.updatedAt}`);
        return known ? { ...s, ...known.value } : s;
      });
      return { context: r.context, pulls, more: found.more };
    },

    async badges(numbers) {
      if (!Array.isArray(numbers)) throw new Error("No pull requests given");
      const wanted = [...new Set(numbers.slice(0, 60).map((n) => num(n)))];
      const r = await ready();
      const out: Record<number, { checks: ChecksSummary; review: ReviewState }> = {};
      await Promise.all(
        wanted.map(async (number) => {
          let known = listed.get(number);
          if (!known) {
            const raw = await lenient(pull(r, number), null);
            if (!raw) return;
            const s = summaryOf(raw, r.context.viewer);
            known = { sha: s.sha, updatedAt: s.updatedAt, requested: (raw.requested_reviewers?.length ?? 0) + (raw.requested_teams?.length ?? 0) };
            listed.set(number, known);
          }
          out[number] = await badge(r, number, known.sha, known.updatedAt, known.requested);
        }),
      );
      return out;
    },

    async get(number) {
      return (await detail(num(number))).detail;
    },

    async current(fresh) {
      const root = app.root();
      let r: Ready;
      try {
        r = await ready();
      } catch (err) {
        if (err instanceof Problem) return { context: await contextOf(), branch: null, pr: null, canCreate: false };
        throw err;
      }
      const { branch, head } = r.located;
      const key = `${root}|${branch}|${head}`;
      if (fresh !== true && currentCache && currentCache.key === key && Date.now() - currentCache.at < CURRENT_TTL) return currentCache.value;
      let value: PrCurrent;
      // The branch pull requests go into has none of its own (unless this is a fork's copy of it).
      if (!branch || !isBranch(branch) || !head || (branch === r.context.defaultBranch && !r.context.head)) value = { context: r.context, branch, pr: null, canCreate: false };
      else {
        const found = await forBranch(r, branch);
        const raw = found[0];
        let pr: PrSummary | null = null;
        if (raw) {
          pr = summaryOf(raw, r.context.viewer);
          if (pr.state === "open") {
            const requested = (raw.requested_reviewers?.length ?? 0) + (raw.requested_teams?.length ?? 0);
            pr = { ...pr, ...(await badge(r, pr.number, pr.sha, pr.updatedAt, requested)) };
          }
        }
        value = { context: r.context, branch, pr, canCreate: (!pr || pr.state !== "open") && r.context.canPush === true };
      }
      if (app_root() === root) currentCache = { key, at: Date.now(), value };
      return value;
    },

    async log(number, check) {
      num(number);
      const id = num(check, "check");
      const r = await ready();
      return { text: await readLog(r, id) };
    },

    async sides(number, file) {
      const n = num(number);
      const where = repoPath(file);
      const r = await ready();
      const raw = await pull(r, n);
      const tip = sha(raw.head?.sha);
      const target = sha(raw.base?.sha);
      // What the branch started from, not where its target has got to since.
      const merge = await lenient(json<{ merge_base_commit?: { sha?: string } }>(r.target, `${r.base}/compare/${target}...${tip}?per_page=1&page=1`), null);
      const from = /^[0-9a-f]{40,64}$/.test(String(merge?.merge_base_commit?.sha ?? "")) ? merge!.merge_base_commit!.sha! : target;
      const files = await pages<RawFile>(r.target, `${r.base}/pulls/${n}/files`, { maxPages: 5 });
      const entry = files.items.find((f) => f.filename === file);
      if (!entry) throw new Error("That is not a file in this pull request");
      const before = entry.status === "added" ? null : entry.previous_filename ? repoPath(entry.previous_filename) : where;
      const read = async (at: string, commit: string): Promise<string | null> => {
        const res = await lenient(request(r.target, `${r.base}/contents/${at}?ref=${commit}`, { accept: "application/vnd.github.raw+json", max: MAX_SIDE }), null);
        if (!res || res.body.includes("\0")) return null;
        return res.body;
      };
      const [a, b] = await Promise.all([before ? read(before, from) : null, entry.status === "removed" ? null : read(where, tip)]);
      return { before: a, after: b };
    },

    async draft(base) {
      return (await makeDraft(base)).draft;
    },

    async suggest(base) {
      const { r, draft, from, template: tpl } = await makeDraft(base);
      if (draft.blocked) throw new Error(draft.blocked);
      const root = r.located.root;
      const commits = await branchCommits(root, from);
      let diff = "";
      if (from) diff = await git(root, ["diff", "--no-color", "--no-ext-diff", "--unified=2", `${from}...HEAD`], { max: SUGGEST_DIFF }).catch(() => "");
      const parts = [
        `Branch: ${draft.branch} (into ${draft.base})`,
        `Commits, oldest first:\n${commits.map((c) => `- ${c.subject}${c.body ? `\n  ${c.body.replace(/\n/g, "\n  ")}` : ""}`).join("\n") || "(none)"}`,
        tpl ? `The repository's pull request template, to fill in:\n${tpl}` : "",
        `Diff${diff.length >= SUGGEST_DIFF ? " (cut short)" : ""}:\n${diff}`,
      ];
      const out = cleanSuggestion(await askClaude(SUGGEST_SYSTEM, parts.filter(Boolean).join("\n\n"), app.settings.get().quickModel));
      if (!out.title) throw new Error("Claude came back with nothing. Try again, or write it yourself.");
      return out;
    },

    async create(input) {
      const title = text(input?.title, "The title", { max: MAX_TITLE });
      const body = text(input?.body ?? "", "The description", { empty: true });
      const base = branchName(input?.base);
      const draft = input?.draft === true;
      const r = await ready();
      const { located, context } = r;
      const branch = located.branch;
      if (!branch || !isBranch(branch)) throw new Error("You are not on a branch. Create one for your changes first.");
      if (branch === base && !context.head) throw new Error(`You are on ${base}, the branch pull requests go into. Create a branch for your changes first.`);
      if (!context.canPush) throw new Error(`You cannot push to ${located.where.owner}/${located.where.repo}. Fork it on GitHub, add your fork as a remote, and push this branch there.`);
      // The branch has to be on GitHub, with every commit, before a pull request can point at it.
      if (located.unpushed) await app.call("git", "push", [{}]);
      let made: RawPull;
      try {
        made = await json<RawPull>(r.target, `${r.base}/pulls`, { body: { title, body, head: context.head ? `${r.headOwner}:${branch}` : branch, base, draft } });
      } catch (err) {
        throw fail("GitHub did not open the pull request", err);
      }
      changed(Number(made.number) || undefined);
      return summaryOf(made, context.viewer);
    },

    async comment(number, body) {
      const n = num(number);
      const said = text(body, "The comment");
      const r = await ready();
      await json(r.target, `${r.base}/issues/${n}/comments`, { body: { body: said } });
      changed(n);
    },

    async reply(number, comment, body) {
      const n = num(number);
      const to = num(comment, "comment");
      const said = text(body, "The reply");
      const r = await ready();
      await json(r.target, `${r.base}/pulls/${n}/comments/${to}/replies`, { body: { body: said } });
      changed(n);
    },

    async lineComment(number, at) {
      const n = num(number);
      const file = text(at?.path, "The file", { max: 4096 });
      repoPath(file);
      const line = num(at?.line, "line");
      const side = oneOf(at?.side, ["LEFT", "RIGHT"] as const, "side of the diff");
      const said = text(at?.body, "The comment");
      const r = await ready();
      const raw = await pull(r, n);
      try {
        await json(r.target, `${r.base}/pulls/${n}/comments`, { body: { body: said, commit_id: sha(raw.head?.sha), path: file, line, side } });
      } catch (err) {
        throw fail("GitHub did not take the comment", err);
      }
      changed(n);
    },

    async resolve(number, thread, resolved) {
      const n = num(number);
      if (typeof thread !== "string" || !/^[A-Za-z0-9_=+/-]{1,200}$/.test(thread)) throw new Error("That is not a review thread");
      if (typeof resolved !== "boolean") throw new Error("Say whether the thread is resolved");
      const r = await ready();
      const mutation = resolved ? `mutation($id:ID!){resolveReviewThread(input:{threadId:$id}){thread{id isResolved}}}` : `mutation($id:ID!){unresolveReviewThread(input:{threadId:$id}){thread{id isResolved}}}`;
      try {
        await graphql(r, mutation, { id: thread });
      } catch (err) {
        if (err instanceof GhError && err.kind !== "http") throw err;
        throw new Error(`GitHub would not ${resolved ? "resolve" : "reopen"} this thread from here. Do it on the pull request's page instead.`);
      }
      changed(n);
    },

    async review(number, input) {
      const n = num(number);
      const event = oneOf(input?.event, ["approve", "request-changes", "comment"] as const, "kind of review");
      const said = text(input?.body ?? "", "The review", { empty: event === "approve" });
      const r = await ready();
      const raw = await pull(r, n);
      try {
        await json(r.target, `${r.base}/pulls/${n}/reviews`, { body: { event: event === "approve" ? "APPROVE" : event === "request-changes" ? "REQUEST_CHANGES" : "COMMENT", ...(said ? { body: said } : {}), commit_id: sha(raw.head?.sha) } });
      } catch (err) {
        throw fail("GitHub did not take the review", err);
      }
      changed(n);
    },

    async setDraft(number, draft) {
      const n = num(number);
      if (typeof draft !== "boolean") throw new Error("Say whether it is a draft");
      const r = await ready();
      const raw = await pull(r, n);
      const id = typeof raw.node_id === "string" ? raw.node_id : "";
      const mutation = draft ? `mutation($id:ID!){convertPullRequestToDraft(input:{pullRequestId:$id}){pullRequest{id isDraft}}}` : `mutation($id:ID!){markPullRequestReadyForReview(input:{pullRequestId:$id}){pullRequest{id isDraft}}}`;
      try {
        if (!id) throw new GhError("http", "no id");
        await graphql(r, mutation, { id });
      } catch (err) {
        if (err instanceof GhError && err.kind !== "http") throw err;
        throw new Error(`GitHub would not ${draft ? "turn this back into a draft" : "mark this as ready"} from here. Do it on the pull request's page instead.`);
      }
      changed(n);
    },

    async merge(number, opts) {
      const n = num(number);
      const method = oneOf(opts?.method, ["merge", "squash", "rebase"] as const, "way to merge");
      const r = await ready();
      if (!r.context.mergeMethods?.includes(method)) throw new Error("This repository does not allow that way of merging");
      const raw = await pull(r, n);
      try {
        await json(r.target, `${r.base}/pulls/${n}/merge`, { method: "PUT", body: { merge_method: method, sha: sha(raw.head?.sha) } });
      } catch (err) {
        // Branch protection, failing required checks, conflicts: GitHub's own sentence says which.
        throw fail("GitHub would not merge this", err);
      }
      let branchDeleted = r.context.deleteBranchOnMerge === true;
      const ref = raw.head?.ref;
      const sameRepo = raw.head?.repo?.full_name === raw.base?.repo?.full_name;
      if (opts?.deleteBranch === true && !branchDeleted && sameRepo && isBranch(ref) && ref !== r.context.defaultBranch) {
        branchDeleted = await request(r.target, `${r.base}/git/refs/heads/${refPath(ref)}`, { method: "DELETE" }).then(
          () => true,
          () => false,
        );
      }
      changed(n);
      return { branchDeleted };
    },

    async setState(number, state) {
      const n = num(number);
      const next = oneOf(state, ["open", "closed"] as const, "state");
      const r = await ready();
      try {
        await json(r.target, `${r.base}/pulls/${n}`, { method: "PATCH", body: { state: next } });
      } catch (err) {
        throw fail(next === "open" ? "GitHub would not reopen this" : "GitHub would not close this", err);
      }
      changed(n);
    },

    async checkout(number) {
      const n = num(number);
      const r = await ready();
      const raw = await pull(r, n);
      const ref = branchName(raw.head?.ref);
      const root = r.located.root;
      const headFull = typeof raw.head?.repo?.full_name === "string" ? raw.head.repo.full_name : "";
      const own = headFull ? remoteFor(r.located, headFull) : undefined;
      const baseRemote = remoteFor(r.located, `${r.context.owner}/${r.context.repo}`);
      let branch: string;
      try {
        if (own) {
          // The branch lives in a repository this checkout already knows: follow it like any other.
          await git(root, ["fetch", "--", own, `+refs/heads/${ref}:refs/remotes/${own}/${ref}`], { timeout: 120_000 });
          branch = ref;
          if (await exists(root, `refs/heads/${ref}`)) {
            await git(root, ["checkout", "-q", ref, "--"]);
            // Catch up with the remote when that is a plain move forward; anything else is left for the user to decide.
            await git(root, ["merge", "--ff-only", "-q", `refs/remotes/${own}/${ref}`]).catch(() => undefined);
          } else await git(root, ["checkout", "-q", "-b", ref, "--track", `refs/remotes/${own}/${ref}`, "--"]);
        } else {
          // Someone else's fork: GitHub keeps a copy of every pull request's commits in the target repository.
          const from = baseRemote ?? r.located.remoteName;
          branch = `pr/${n}`;
          await git(root, ["fetch", "--", from, `+refs/pull/${n}/head:refs/remotes/${from}/pr/${n}`], { timeout: 120_000 });
          if (await exists(root, `refs/heads/${branch}`)) {
            await git(root, ["checkout", "-q", branch, "--"]);
            await git(root, ["merge", "--ff-only", "-q", `refs/remotes/${from}/pr/${n}`]).catch(() => undefined);
          } else await git(root, ["checkout", "-q", "-b", branch, `refs/remotes/${from}/pr/${n}`, "--"]);
        }
      } finally {
        // The Changes view hears about the new branch from the git service.
        await app.call("git", "refresh", []).catch(() => undefined);
      }
      changed(n);
      return { branch };
    },

    async rerun(number) {
      const n = num(number);
      const r = await ready();
      const raw = await pull(r, n);
      const checks = await checksOf(r, sha(raw.head?.sha));
      const failing = checks.filter((c) => c.state === "failing");
      if (failing.length === 0) throw new Error("No checks are failing");
      const runs = [...new Set(failing.map((c) => c.runId).filter((id): id is number => typeof id === "number" && Number.isSafeInteger(id)))].slice(0, 10);
      if (runs.length === 0) throw new Error("The failing checks are not GitHub Actions jobs, so they cannot be started again from here.");
      try {
        for (const run of runs) await request(r.target, `${r.base}/actions/runs/${run}/rerun-failed-jobs`, { method: "POST" });
      } catch (err) {
        throw fail("GitHub would not start the checks again", err);
      }
      changed(n);
      return { runs: runs.length };
    },

    async prompt(number, kind) {
      const n = num(number);
      const what = oneOf(kind, ["fix-checks", "address-comments"] as const, "kind of hand-off");
      const { r, detail: pr } = await detail(n);
      const about = { number: n, title: pr.title, branch: pr.branch, base: pr.base };
      if (what === "address-comments") {
        if (!pr.threads.some((t) => t.resolved !== true)) throw new Error("There are no open review comments to address");
        return { text: addressCommentsPrompt(about, pr.threads, nonce()), branch: pr.branch, checkedOut: pr.checkedOut };
      }
      const failing = pr.checkRuns.filter((c) => c.state === "failing");
      if (failing.length === 0) throw new Error("No checks are failing");
      const failed: FailedCheck[] = await Promise.all(
        failing.slice(0, 6).map(async (c) => ({ name: c.name, app: c.app, excerpt: c.id ? await readLog(r, c.id).catch(() => c.summary ?? "") : (c.summary ?? "") })),
      );
      return { text: fixChecksPrompt(about, failed, nonce()), branch: pr.branch, checkedOut: pr.checkedOut };
    },

    async draftReview(number) {
      const n = num(number);
      const { detail: pr } = await detail(n);
      if (pr.files.length === 0) throw new Error("This pull request changes no files, so there is nothing to review");
      const settings = app.settings.get();
      const body = (await askClaude(REVIEW_SYSTEM, reviewRequest({ number: n, title: pr.title, body: pr.body }, pr.files, nonce()), settings.model || settings.fullModel)).trim();
      if (!body) throw new Error("Claude came back with nothing. Try again, or write the review yourself.");
      return { body: body.slice(0, MAX_BODY) };
    },
  };

  // Whatever goes wrong inside reaches the window as one plain sentence.
  const service: Record<string, (...args: unknown[]) => Promise<unknown>> = {};
  for (const [name, fn] of Object.entries(api) as [string, (...args: unknown[]) => unknown][]) {
    service[name] = async (...args: unknown[]) => {
      try {
        return await fn(...args);
      } catch (err) {
        if (err instanceof Problem || err instanceof GhError || err instanceof GitError) throw new Error(err.message);
        throw err instanceof Error ? err : new Error(String(err));
      }
    };
  }
  return service as unknown as Service;
}

function claudeProblem(raw: string): string {
  const said = raw.trim();
  if (/\bspawn\b.*\bENOENT\b|(^|: )(command )?not found\s*$|is not recognized as|cannot find the path specified/im.test(said)) return "Claude Code CLI not found. Install it and run `claude` once to log in.";
  if (/\b(log|logged) ?in\b|authenticat|unauthorized|\b401\b|OAuth/i.test(said)) return "Claude Code is not logged in. Run `claude` in a terminal and use /login.";
  if (/rate.?limit|usage limit|\b429\b/i.test(said)) return "Claude usage limit reached. Try again later, or write it yourself.";
  return `Claude could not write this${said ? `: ${said.split("\n").pop()!.slice(0, 200)}` : ""}`;
}
