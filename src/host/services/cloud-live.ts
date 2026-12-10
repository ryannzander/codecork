/**
 * The living half of cloud sessions: what the account's sessions are doing right now, a session shown as a
 * chat that fills in as the agent works, messages and answers going back to it, and its branch coming home.
 *
 * It stands on two CLI calls (see cloud-feed.ts) and plain git (cloud-work.ts). A cloud session's
 * conversation is kept as an ordinary chat in a store of its own, next to the project's chats, and reaches
 * the window as the same events a local chat sends; the app hands that chat's messages, stops and answers
 * to this file instead of to its own engine.
 *
 * Nothing here runs unless someone is looking: the list is asked for while the Cloud view is on screen (and
 * slowly while a session is busy, so it can say when it finishes), a stream lives only while its tab is
 * shown, and everything stops when the last window goes away.
 */
import { randomUUID } from "node:crypto";
import * as path from "node:path";
import type { Chat, ChatEvent } from "../../core/chat";
import type { App, RemoteChats } from "../app";
import { ChatStore, projectKey } from "../store";
import type { CloudProblem, CloudSession, SendResult } from "./cloud";
import { Attach, listSessions, type FeedContext, type ListProblem, type RemoteSession, type StreamState } from "./cloud-feed";
import { Mirror, type Phase } from "./cloud-mirror";
import { validBranch, Work, type WorkChanges } from "./cloud-work";

export type CloudPhase = Phase;

export interface CloudOverview {
  sessions: CloudSession[];
  /**
   * "live": the CLI lists the account's cloud sessions and says what each is doing.
   * "local": it does not; only sessions started or added here are shown, without progress.
   */
  listing: "live" | "local";
  /** Why the last look at the cloud failed, when it did. */
  problem?: { reason: ListProblem; message: string };
  /** Sessions that finished or are waiting for an answer and have not been looked at since. */
  attention: number;
  /** Whether this CLI can stream a session's progress. Unset until one was tried. */
  streams?: boolean;
  refreshedAt: number;
}

export interface WatchInfo {
  /** The chat that shows the session. */
  chat: string;
  session: CloudSession;
}

export type Did = { ok: true } | { error: CloudProblem };

/** What cloud.ts adds to its own API from here. */
export interface LiveApi {
  /** The sessions and how the cloud stands, asking the CLI again when the last answer is old. */
  overview(fresh?: boolean): Promise<CloudOverview>;
  /** The Cloud view came on screen (or left it). Called again every little while it stays there. */
  focus(visible: boolean): void;
  /** Shows the session as a chat and keeps it current for a while; called again while its tab is on screen. */
  watch(id: string): Promise<WatchInfo | { error: CloudProblem }>;
  unwatch(id: string): void;
  /** Connects to the session again now (after "Try again"). */
  reconnect(id: string): void;
  /** Stops the turn the session is running. */
  stop(id: string): Promise<Did>;
  /** Answers the question the session is waiting on. */
  reply(id: string, text: string): Promise<Did>;
  /** The person has seen what the session had to say. */
  seen(id: string): void;
  /** Branches on the remote that this session may have pushed, for when it never said which. */
  candidates(id: string): Promise<string[] | { error: CloudProblem }>;
  setBranch(id: string, branch: string): Promise<Did>;
  /** Fetches the session's branch and switches this folder to it. */
  checkout(id: string): Promise<{ ok: true; branch: string } | { error: CloudProblem }>;
  /** What the session changed, against the branch it started from. */
  changes(id: string): Promise<WorkChanges | { error: CloudProblem }>;
  diff(id: string, file: string): Promise<string | { error: CloudProblem }>;
}

export interface LiveTimings {
  /** Between looks at the list while the Cloud view shows and something is busy. */
  pollActive: number;
  pollIdle: number;
  /** While the view is not showing but a session is busy. */
  pollBackground: number;
  pollMax: number;
  /** How long a watch (or the view) counts as "still looking" without being renewed. */
  lease: number;
  /** How long after the last message a session's state is settled and told to the window. */
  settle: number;
  retry: number;
  maxRetry: number;
  probe: number;
}

export interface LiveContext {
  app: App;
  timings: LiveTimings;
  feed: FeedContext;
  /** The project's saved sessions; `save` writes soon, `changed` writes now and tells the windows. */
  sessions(root: string): CloudSession[];
  setSessions(root: string, sessions: CloudSession[]): void;
  /** Sessions taken off the project's list by hand: the account's list must not put them back. */
  hidden(root: string): string[];
  unhide(root: string, id: string): void;
  save(root: string): void;
  changed(root: string): void;
  /** Sessions that are still being created. */
  pending(root: string): CloudSession[];
  /** "owner/name" of the project's GitHub repository, when it has one. */
  repo(root: string): Promise<string | undefined>;
  /** The CLI's one-shot "send this to that session". */
  sendOnce(id: string, message: string): Promise<SendResult>;
  /** Whether a new session's start may ask the remote for its branches. */
  noteBranches: boolean;
  sessionUrl(id: string): string;
}

/** What is kept in memory for a session while its project is open. */
interface Live {
  root: string;
  id: string;
  chat: string;
  mirror: Mirror;
  attach?: Attach;
  stream?: StreamState;
  detail?: string;
  /** Until when someone is looking at it. */
  lease: number;
  settle?: NodeJS.Timeout;
}

const MAX_SESSIONS = 100;
const MAX_MESSAGE = 50_000;
const ID_ONLY = /^(?:session|cse)_[A-Za-z0-9_-]{4,120}$/;
const CHAT_PREFIX = "cloud-";

const problem = (code: CloudProblem["code"], message: string, fix?: string): { error: CloudProblem } => ({ error: { code, message, fix } });

export interface LiveCloud {
  api: LiveApi;
  remote: RemoteChats;
  /** What the window gets for a saved session. */
  visible(s: CloudSession, root: string): CloudSession;
  /** A session was put on the project's list (started here, or added by its link). */
  adopt(root: string, session: CloudSession): void;
  /** A session was taken off the project's list: its chat and its stream go too. */
  forget(root: string, id: string): void;
  dispose(): void;
}

export function liveCloud(ctx: LiveContext): LiveCloud {
  const { app, timings: t } = ctx;
  const work = new Work(ctx.feed.running);
  const chatStores = new Map<string, ChatStore>();
  const lives = new Map<string, Live>();
  /** The CLI's last list, by session id. */
  let remote = new Map<string, RemoteSession>();
  let everListed = false;
  let streams: boolean | undefined;
  let streamsAt = 0;
  let listProblem: CloudOverview["problem"];
  let refreshedAt = 0;
  let failures = 0;
  let refreshing: Promise<void> | undefined;
  let pollTimer: NodeJS.Timeout | undefined;
  let leaseTimer: NodeJS.Timeout | undefined;
  /** Until when the Cloud view counts as on screen. */
  let viewing = 0;
  let disposed = false;

  const root = (): string | undefined => {
    try {
      return app.root();
    } catch {
      return undefined;
    }
  };
  const key = (dir: string, id: string): string => `${dir}\n${id}`;
  const chatId = (id: string): string => `${CHAT_PREFIX}${id}`;

  const chats = (dir: string): ChatStore => {
    const k = projectKey(dir);
    let store = chatStores.get(k);
    if (!store) {
      store = new ChatStore(path.join(app.opts.dataDir, "cloud", `${k}.chats.json`));
      chatStores.set(k, store);
    }
    return store;
  };

  const find = (dir: string, id: unknown): CloudSession | undefined => (typeof id === "string" && ID_ONLY.test(id) ? ctx.sessions(dir).find((s) => s.id === id) : undefined);

  /** What the window gets: the saved session, plus what is only known while it is open here. */
  const visible = (s: CloudSession, dir: string): CloudSession => {
    const live = lives.get(key(dir, s.id));
    const { mirror: _state, heads: _heads, ...rest } = s;
    const q = live?.mirror.question()?.questions[0];
    // "Working" is only said while something can tell when it stops being true: the CLI's list, or a stream.
    if (!everListed && live?.attach?.state !== "live" && (rest.phase === "working" || rest.phase === "waiting")) rest.phase = undefined;
    // A connected stream knows this very moment; what is saved trails it by the time it takes a burst to settle.
    if (live?.attach?.state === "live" && live.mirror.phase) rest.phase = live.mirror.phase;
    return { ...rest, ...(live?.stream ? { stream: live.stream, streamDetail: live.detail } : {}), ...(q ? { question: { text: q.question, options: q.options } } : {}) };
  };

  const emit = (dir: string, e: ChatEvent): void => {
    chats(dir).apply(e);
    app.postEvent(dir, e);
  };

  // ---- what a session is doing ------------------------------------------------------------

  /** Records a change of state. Says so out loud when it is news: the session needs an answer, or has finished. */
  function setPhase(dir: string, s: CloudSession, next: CloudPhase | undefined, quiet = false): boolean {
    if (!next || s.phase === next) return false;
    const prev = s.phase;
    s.phase = next;
    const news = next === "waiting" ? prev !== "waiting" : (next === "done" || next === "failed") && (prev === "working" || prev === "waiting");
    if (news && !quiet) {
      s.unread = true;
      app.push("cloud", "notify", { root: dir, id: s.id, title: s.title, kind: next });
    }
    return true;
  }

  /** Brings a saved session up to date with what its mirror has heard. */
  function settle(live: Live): void {
    live.settle = undefined;
    const s = find(live.root, live.id);
    if (!s || disposed) return;
    s.mirror = live.mirror.state();
    const w = live.mirror.work;
    if (w.branch || w.pr) s.work = { ...s.work, ...(w.branch ? { branch: w.branch } : {}), ...(w.pr ? { pr: w.pr } : {}) };
    if (live.mirror.activity > (s.updatedAt ?? 0)) s.updatedAt = live.mirror.activity;
    setPhase(live.root, s, live.mirror.phase);
    ctx.save(live.root);
    app.push("cloud", "changed", { root: live.root });
  }

  /** A stream replays a whole conversation in one burst: wait for it to go quiet before saying how things stand. */
  const settleSoon = (live: Live): void => {
    clearTimeout(live.settle);
    live.settle = setTimeout(() => settle(live), t.settle);
  };

  // ---- the chat that shows a session ---------------------------------------------------------

  function liveFor(dir: string, s: CloudSession): Live {
    const k = key(dir, s.id);
    let live = lives.get(k);
    if (live) return live;
    const store = chats(dir);
    const id = chatId(s.id);
    let chat = store.get(id);
    const saved = { ...s.mirror };
    if (!chat) {
      const now = Date.now();
      chat = { id, title: s.title.slice(0, 80), createdAt: s.createdAt || now, updatedAt: now, items: [], cloud: { url: s.url } };
      // The task it was started with is the first thing in the thread; the stream's own copy of it is then skipped.
      if (s.prompt) {
        chat.items.push({ kind: "user", id: `cu-${s.id}`, text: s.prompt });
        saved.echoes = [...(saved.echoes ?? []), s.prompt.trim()];
      }
      store.add(chat);
      // Whatever was remembered belonged to a chat that is gone.
      saved.seen = [];
      saved.turn = undefined;
    } else if (saved.turn) {
      // Loading a chat marks its running turn as stopped, which is right for a local one. This one runs on.
      const item = chat.items.find((i) => i.kind === "agent" && i.id === saved.turn);
      if (item?.kind === "agent" && item.state === "stopped") item.state = "running";
      else if (!item) saved.turn = undefined;
    }
    live = { root: dir, id: s.id, chat: id, mirror: new Mirror(id, saved, s.repo?.split("/").pop() ?? path.basename(dir)), lease: 0 };
    lives.set(k, live);
    return live;
  }

  function startStream(live: Live): void {
    if (live.attach || disposed) return;
    const attach = new Attach(live.id, ctx.feed, { retry: t.retry, maxRetry: t.maxRetry });
    live.attach = attach;
    live.stream = "connecting";
    live.detail = undefined;
    attach.on("message", (m) => {
      if (live.attach !== attach) return;
      for (const e of live.mirror.feed(m)) emit(live.root, e);
      settleSoon(live);
    });
    attach.on("state", (state: StreamState, detail: string) => {
      if (live.attach !== attach) return;
      live.stream = state;
      live.detail = detail || undefined;
      if (state === "live") streams = true;
      if (state === "unsupported") {
        streams = false;
        streamsAt = Date.now();
        live.attach = undefined;
      }
      const s = find(live.root, live.id);
      if (s && state === "gone" && s.state !== "missing") s.state = "missing";
      if (s && state === "archived" && s.state !== "archived") s.state = "archived";
      if (state === "gone" || state === "archived" || state === "signin") live.attach = undefined;
      if (s) ctx.save(live.root);
      app.push("cloud", "changed", { root: live.root });
    });
    attach.start();
    tend();
  }

  function stopStream(live: Live): void {
    const attach = live.attach;
    live.attach = undefined;
    if (live.settle) {
      clearTimeout(live.settle);
      settle(live);
    }
    attach?.stop();
    if (live.stream === "connecting" || live.stream === "live" || live.stream === "retrying") live.stream = undefined;
  }

  function stopAll(): void {
    for (const live of lives.values()) {
      live.lease = 0;
      stopStream(live);
    }
  }

  /** Lets go of streams nobody has asked for in a while (a tab that was closed, a window that reloaded). */
  function tend(): void {
    if (leaseTimer || disposed) return;
    leaseTimer = setInterval(() => {
      const now = Date.now();
      let any = false;
      for (const live of lives.values()) {
        if (!live.attach) continue;
        if (live.lease < now || app.windows === 0) stopStream(live);
        else any = true;
      }
      if (!any) {
        clearInterval(leaseTimer);
        leaseTimer = undefined;
      }
    }, Math.max(250, Math.min(5000, t.lease / 4)));
    leaseTimer.unref();
  }

  // ---- the list ---------------------------------------------------------------------------------

  /** Puts a session the CLI listed on this project's own list, so it is kept and watched like one started here. */
  function adoptRemote(dir: string, info: RemoteSession): CloudSession {
    const session: CloudSession = { id: info.id, url: info.url ?? ctx.sessionUrl(info.id), title: info.title, createdAt: info.createdAt ?? Date.now(), state: info.status === "archived" ? "archived" : "cloud" };
    apply(dir, session, info, true);
    ctx.setSessions(dir, [session, ...ctx.sessions(dir).filter((s) => s.id !== session.id)].slice(0, MAX_SESSIONS));
    return session;
  }

  /** Copies what the list says about a session onto the saved one. */
  function apply(dir: string, s: CloudSession, info: RemoteSession, quiet = false): void {
    if (info.title && info.title !== "Cloud session") s.title = info.title;
    if (info.updatedAt) s.updatedAt = Math.max(s.updatedAt ?? 0, info.updatedAt);
    if (info.repo) s.repo = info.repo;
    if (info.base && !s.branch) s.branch = info.base;
    if (info.branch || info.pr) s.work = { ...s.work, ...(info.branch ? { branch: info.branch } : {}), ...(info.pr ? { pr: info.pr } : {}) };
    if (info.status === "archived") s.state = "archived";
    else if (s.state === "archived" || s.state === "missing") s.state = s.chat ? "local" : "cloud";
    // A stream that is connected knows better than a list that is seconds old.
    const live = lives.get(key(dir, s.id));
    if (live?.attach?.state === "live") return;
    if (info.status === "working" || info.status === "waiting" || info.status === "done" || info.status === "failed") setPhase(dir, s, info.status, quiet);
  }

  async function merge(dir: string): Promise<void> {
    const repo = await ctx.repo(dir).catch(() => undefined);
    const hidden = new Set(ctx.hidden(dir));
    const known = new Map(ctx.sessions(dir).map((s) => [s.id, s]));
    for (const info of remote.values()) {
      const s = known.get(info.id);
      if (s) apply(dir, s, info);
      // Sessions of this repository belong on this project's list wherever they were started.
      else if (repo && info.repo && info.repo.toLowerCase() === repo.toLowerCase() && !hidden.has(info.id) && info.status !== "archived") adoptRemote(dir, info);
    }
    ctx.save(dir);
  }

  function refresh(): Promise<void> {
    refreshing ??= (async () => {
      const dir = root();
      const r = await listSessions(ctx.feed, t.probe);
      if (disposed) return;
      refreshedAt = Date.now();
      if (r.ok) {
        failures = 0;
        listProblem = undefined;
        if (r.cloud) everListed = true;
        remote = new Map(r.sessions.map((s) => [s.id, s]));
        if (dir && root() === dir) await merge(dir);
      } else {
        failures++;
        listProblem = { reason: r.reason, message: r.message };
      }
      if (dir) app.push("cloud", "changed", { root: dir });
    })().finally(() => {
      refreshing = undefined;
      schedule();
    });
    return refreshing;
  }

  const busy = (dir: string): boolean => ctx.pending(dir).length > 0 || ctx.sessions(dir).some((s) => s.state === "cloud" && (s.phase === "working" || s.phase === "waiting"));

  /** Plans the next look at the list, or none when nobody would see the answer. */
  function schedule(): void {
    clearTimeout(pollTimer);
    pollTimer = undefined;
    const dir = root();
    if (disposed || !dir || app.windows === 0) return;
    const looking = viewing > Date.now();
    // A CLI that lists no cloud sessions is asked rarely, and only while the view shows: an update may change that.
    const base = looking ? (!everListed ? t.pollIdle * 4 : busy(dir) ? t.pollActive : t.pollIdle) : (everListed || !refreshedAt) && busy(dir) ? t.pollBackground : 0;
    if (!base) return;
    const wait = Math.min(t.pollMax, base * 2 ** Math.min(6, failures));
    pollTimer = setTimeout(() => {
      pollTimer = undefined;
      void refresh();
    }, wait);
    pollTimer.unref();
  }

  function overviewNow(dir: string): CloudOverview {
    const mine = ctx.sessions(dir);
    const ids = new Set(mine.map((s) => s.id));
    const hidden = new Set(ctx.hidden(dir));
    // The account's other sessions (another repository, or taken off this list) are shown, but not kept.
    const others: CloudSession[] = [...remote.values()]
      .filter((r) => !ids.has(r.id) && !hidden.has(r.id) && r.status !== "archived")
      .map((r) => ({ id: r.id, url: r.url ?? ctx.sessionUrl(r.id), title: r.title, createdAt: r.createdAt ?? 0, updatedAt: r.updatedAt, state: "cloud" as const, phase: r.status === "unknown" || r.status === "archived" ? undefined : r.status, repo: r.repo, work: r.branch || r.pr ? { branch: r.branch, pr: r.pr } : undefined, listed: true }));
    const all = [...ctx.pending(dir), ...mine.map((s) => visible(s, dir)), ...others].sort((a, b) => (b.updatedAt ?? b.createdAt) - (a.updatedAt ?? a.createdAt));
    return {
      sessions: all,
      listing: everListed ? "live" : "local",
      problem: listProblem,
      attention: mine.filter((s) => s.unread).length,
      streams,
      refreshedAt,
    };
  }

  // ---- talking to a session ----------------------------------------------------------------------

  const byChat = (dir: string, chat: string): CloudSession | undefined => (chat.startsWith(CHAT_PREFIX) ? find(dir, chat.slice(CHAT_PREFIX.length)) : undefined);

  async function send(dir: string, s: CloudSession, raw: string): Promise<Did> {
    const text = raw.trim();
    if (!text) return problem("invalid", "Write a message first.");
    if (text.length > MAX_MESSAGE) return problem("invalid", "That message is too long.");
    const live = liveFor(dir, s);
    // The stream is just being opened (the tab was opened a moment ago): give it a moment, so the message
    // goes the way that shows its answer and can settle a waiting question.
    for (let waited = 0; live.attach?.state === "connecting" && waited < 3000 && !disposed; waited += 40) await new Promise((r) => setTimeout(r, 40));
    if (live.attach?.state === "live") {
      // A question that is waiting takes the message as its answer.
      const answer = live.mirror.reply(text);
      if (answer) {
        if (answer.reply && !live.attach.send(answer.reply)) return problem("failed", "The answer could not be sent: the connection dropped.", "Try again in a moment.");
        for (const e of answer.events) emit(dir, e);
        settleSoon(live);
        return { ok: true };
      }
      const sent = live.attach.send({ type: "user", uuid: randomUUID(), session_id: s.id, parent_tool_use_id: null, message: { role: "user", content: [{ type: "text", text }] } });
      if (sent) {
        for (const e of [...live.mirror.local(text), ...live.mirror.expect()]) emit(dir, e);
        settleSoon(live);
        return { ok: true };
      }
    }
    // No stream to carry it: the CLI's own one-shot send.
    const r = await ctx.sendOnce(s.id, text);
    if ("error" in r) return r;
    for (const e of live.mirror.local(text)) emit(dir, e);
    settleSoon(live);
    return { ok: true };
  }

  function stop(dir: string, s: CloudSession): Did {
    const live = lives.get(key(dir, s.id));
    if (live?.attach?.state !== "live") return problem("failed", "This session cannot be stopped from here right now.", streams === false ? "Stop it from its live view in the terminal, or in the browser." : "It is reconnecting: try again in a moment.");
    live.mirror.stop();
    if (!live.attach.send({ type: "control_request", request_id: randomUUID(), request: { subtype: "interrupt" } })) return problem("failed", "The stop could not be sent: the connection dropped.");
    return { ok: true };
  }

  const say = (dir: string, id: string, p: CloudProblem): void => app.push("cloud", "say", { root: dir, id, message: p.message, fix: p.fix });

  const remoteChats: RemoteChats = {
    owns: (chat) => chat.startsWith(CHAT_PREFIX),
    chat: (id) => {
      const dir = root();
      return dir ? chats(dir).get(id) : undefined;
    },
    send: async (chat, text, images) => {
      const dir = root();
      const s = dir ? byChat(dir, chat) : undefined;
      if (!dir || !s) return { error: "That cloud session is not on this project's list any more." };
      if (images.length) return { error: "Pictures cannot be sent to a cloud session from here. Open it in the browser to send them." };
      const r = await send(dir, s, text);
      return "error" in r ? { error: [r.error.message, r.error.fix].filter(Boolean).join(" ") } : { chat };
    },
    stop: (chat) => {
      const dir = root();
      const s = dir ? byChat(dir, chat) : undefined;
      if (!dir || !s) return;
      const r = stop(dir, s);
      if ("error" in r) say(dir, s.id, r.error);
    },
    answer: (chat, ask, allow) => {
      const dir = root();
      const s = dir ? byChat(dir, chat) : undefined;
      const live = dir && s ? lives.get(key(dir, s.id)) : undefined;
      if (!dir || !s || !live || typeof ask !== "string") return;
      if (live.attach?.state !== "live") return say(dir, s.id, { code: "failed", message: "The answer could not be sent: the session is reconnecting.", fix: "Try again in a moment." });
      const answer = live.mirror.answer(ask, allow);
      if (!answer) return;
      if (!live.attach.send(answer.reply)) return say(dir, s.id, { code: "failed", message: "The answer could not be sent: the connection dropped." });
      for (const e of answer.events) emit(dir, e);
      settleSoon(live);
    },
  };

  // ---- the api --------------------------------------------------------------------------------------

  const need = (id: unknown): { dir: string; s: CloudSession } | { error: CloudProblem } => {
    const dir = root();
    if (!dir) return problem("invalid", "No project is open.");
    const s = find(dir, id);
    return s ? { dir, s } : problem("missing", "That cloud session is not on this project's list any more.");
  };

  const api: LiveApi = {
    overview: async (fresh) => {
      const dir = app.root();
      // The first look, a look asked for by hand, and one whose answer has gone stale all ask the CLI again.
      if (fresh === true || !refreshedAt || Date.now() - refreshedAt > t.pollMax) await refresh();
      return overviewNow(dir);
    },
    focus: (on) => {
      viewing = on === true ? Date.now() + t.lease : 0;
      if (on === true && !pollTimer && !refreshing) schedule();
    },
    watch: async (id) => {
      const dir = app.root();
      let s = find(dir, id);
      // One the CLI listed that is not this project's yet: looking at it makes it so.
      if (!s && typeof id === "string" && remote.has(id)) {
        s = adoptRemote(dir, remote.get(id)!);
        ctx.unhide(dir, id);
        ctx.changed(dir);
      }
      if (!s) return problem("missing", "That cloud session is not on this project's list any more.");
      const live = liveFor(dir, s);
      live.lease = Date.now() + t.lease;
      // A CLI that said it cannot stream is not asked again for a while; an update may have changed its mind since.
      const worthTrying = streams !== false || Date.now() - streamsAt > 5 * 60_000;
      if (!live.attach && s.state !== "starting" && worthTrying) startStream(live);
      return { chat: live.chat, session: visible(s, dir) };
    },
    unwatch: (id) => {
      const dir = root();
      const live = dir && typeof id === "string" ? lives.get(key(dir, id)) : undefined;
      if (!live) return;
      live.lease = 0;
      stopStream(live);
    },
    reconnect: (id) => {
      const dir = root();
      const s = dir ? find(dir, id) : undefined;
      if (!dir || !s) return;
      const live = liveFor(dir, s);
      live.lease = Date.now() + t.lease;
      if (live.attach) live.attach.retry();
      else {
        streams = undefined;
        startStream(live);
      }
    },
    stop: async (id) => {
      const at = need(id);
      return "error" in at ? at : stop(at.dir, at.s);
    },
    reply: async (id, text) => {
      const at = need(id);
      if ("error" in at) return at;
      return send(at.dir, at.s, typeof text === "string" ? text : "");
    },
    seen: (id) => {
      const dir = root();
      const s = dir ? find(dir, id) : undefined;
      if (!dir || !s?.unread) return;
      s.unread = false;
      ctx.save(dir);
      app.push("cloud", "changed", { root: dir });
    },
    candidates: async (id) => {
      const at = need(id);
      if ("error" in at) return at;
      const found = await work.claudeBranches(at.dir);
      if (!Array.isArray(found)) return found;
      // Branches that were there before the session started are not its work.
      const before = new Set(at.s.heads ?? []);
      return found.filter((b) => !before.has(b));
    },
    setBranch: async (id, branch) => {
      const at = need(id);
      if ("error" in at) return at;
      if (!validBranch(branch)) return problem("invalid", "That is not a branch name.");
      at.s.work = { ...at.s.work, branch };
      ctx.changed(at.dir);
      return { ok: true };
    },
    checkout: async (id) => {
      const at = need(id);
      if ("error" in at) return at;
      const branch = at.s.work?.branch;
      if (!branch) return problem("missing", "This session has not said which branch it pushed.", "Pick its branch first.");
      if ((app.session()?.tasks.busy ?? 0) > 0) return problem("busy", "Claude is working in this project.", "Opening the session's work switches branches: wait for the running turn, then try again.");
      const r = await work.checkout(at.dir, branch);
      if ("ok" in r) app.push("cloud", "changed", { root: at.dir });
      return r;
    },
    changes: async (id) => {
      const at = need(id);
      if ("error" in at) return at;
      const branch = at.s.work?.branch;
      if (!branch) return problem("missing", "This session has not said which branch it pushed.", "Pick its branch first.");
      return work.changes(at.dir, branch, at.s.branch);
    },
    diff: async (id, file) => {
      const at = need(id);
      if ("error" in at) return at;
      const branch = at.s.work?.branch;
      if (!branch) return problem("missing", "This session has not said which branch it pushed.");
      return work.diff(at.dir, branch, at.s.branch, file);
    },
  };

  // ---- when to stop ------------------------------------------------------------------------------

  app.hooks.on("windows", (count: number) => {
    if (count === 0) {
      // Nobody is looking any more: no stream, no polling.
      viewing = 0;
      stopAll();
      clearTimeout(pollTimer);
      pollTimer = undefined;
    } else if (!pollTimer && !refreshing) schedule();
  });
  app.hooks.on("project", () => {
    // Streams belong to the project that was open; the next one starts from what it has saved.
    stopAll();
    lives.clear();
    viewing = 0;
    schedule();
  });

  return {
    api,
    remote: remoteChats,
    visible,
    adopt: (dir, session) => {
      // A CLI that lists cloud sessions will list this one now: ask, so its progress shows without waiting for the next poll.
      if (app.windows !== 0 && !disposed) void refresh();
      if (!ctx.noteBranches) return;
      // Remember which branches were already on the remote, so the one this session pushes can be told apart.
      void work.claudeBranches(dir).then((heads) => {
        const s = find(dir, session.id);
        if (s && Array.isArray(heads)) {
          s.heads = heads.slice(0, 200);
          ctx.save(dir);
        }
      });
    },
    forget: (dir, id) => {
      const k = key(dir, id);
      const live = lives.get(k);
      if (live) {
        clearTimeout(live.settle);
        live.settle = undefined;
        stopStream(live);
        lives.delete(k);
      }
      chats(dir).remove(chatId(id));
    },
    dispose: () => {
      clearTimeout(pollTimer);
      clearInterval(leaseTimer);
      for (const live of lives.values()) {
        clearTimeout(live.settle);
        // Where each conversation was left goes to disk with the session, for the next start.
        const s = find(live.root, live.id);
        if (s) s.mirror = live.mirror.state();
        live.attach?.stop();
      }
      disposed = true;
      lives.clear();
      for (const store of chatStores.values()) store.flush();
    },
  };
}
