/**
 * The host as the window uses it: an App with the files service behind a real
 * Server, on a data folder of its own, with the fake Claude CLI as its engine.
 *
 * It is put together here, not through startHost, so the services other than
 * `app` and `files` are left out; host/boot.test.ts covers startHost itself.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { afterAll } from "vitest";
import type { Chat, ChatEvent } from "../../src/core/chat";
import { App, type Platform } from "../../src/host/app";
import { Server } from "../../src/host/server";
import { filesService } from "../../src/host/services/files";
import { runService } from "../../src/host/services/run";
import type { AppApi, AppState, ToShell } from "../../src/shell/protocol";
import { FAKE, script, tmp, waitFor } from "./harness";

/** A stand-in for the built `dist` folder: just the files the host reads from it. */
export function makeDist(): string {
  const dist = tmp("codecork-dist-");
  fs.mkdirSync(path.join(dist, "shell", "deep"), { recursive: true });
  fs.mkdirSync(path.join(dist, "stamp"), { recursive: true });
  fs.writeFileSync(path.join(dist, "overlay.js"), "/* overlay */\n");
  fs.writeFileSync(path.join(dist, "secret.txt"), "outside the shell folder\n");
  fs.writeFileSync(path.join(dist, "stamp", "preload.cjs"), "/* stamp */\n");
  fs.writeFileSync(path.join(dist, "shell", "main.js"), "console.log('shell');\n");
  fs.writeFileSync(path.join(dist, "shell", "main.css"), "body { margin: 0 }\n");
  fs.writeFileSync(path.join(dist, "shell", "deep", "model.onnx"), Buffer.from([0, 1, 2, 3]));
  fs.writeFileSync(path.join(dist, "shell", "data.unknown"), "?");
  return dist;
}

export interface TestHostOptions {
  /** Reuse a data folder, as a restart would. */
  dataDir?: string;
  dist?: string;
  /** Written to settings.json before the app starts, on top of the fake CLI and a temp projects folder. */
  settings?: Record<string, unknown>;
  token?: string;
  platform?: Platform;
  desktop?: boolean;
  /** Ask before a folder is opened for the first time, as the real app does. */
  confirmNewFolders?: boolean;
  /** Skip writing settings.json (the data folder already has what the test wants). */
  keepSettings?: boolean;
  /** Show a project's detected command before its first run, as the real app does. Off here so projects just start. */
  askRun?: boolean;
}

const running = new Set<TestHost>();

afterAll(async () => {
  await Promise.all([...running].map((h) => h.stop()));
});

type Method = keyof AppApi;

export class TestHost {
  readonly messages: ToShell[] = [];
  readonly logs: string[] = [];
  origin = "";
  url = "";
  port = 0;
  private stopped: Promise<void> | undefined;

  private constructor(
    readonly app: App,
    readonly server: Server,
    readonly dataDir: string,
    readonly dist: string,
    readonly token: string,
  ) {}

  static async start(opts: TestHostOptions = {}): Promise<TestHost> {
    const dataDir = opts.dataDir ?? tmp("codecork-data-");
    const dist = opts.dist ?? makeDist();
    const token = opts.token ?? "test-token_123";
    if (!opts.keepSettings) {
      const file = path.join(dataDir, "settings.json");
      let existing: Record<string, unknown> = {};
      try {
        existing = JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, unknown>;
      } catch {
        /* a new data folder */
      }
      const projectsFolder = typeof existing.projectsFolder === "string" ? existing.projectsFolder : tmp("codecork-projects-");
      fs.writeFileSync(file, JSON.stringify({ ...existing, claudePath: FAKE, projectsFolder, ...opts.settings }));
    }
    const logs: string[] = [];
    const app = new App({ dataDir, dist, version: "0.0.0-test", desktop: opts.desktop, platform: opts.platform, confirmNewFolders: opts.confirmNewFolders, runUnasked: !opts.askRun, log: (l) => logs.push(l) });
    app.register("files", filesService(app));
    app.register("run", runService(app));
    const server = new Server(app, { port: 0, token });
    const host = new TestHost(app, server, dataDir, dist, token);
    host.logs.push(...logs);
    logs.push = (...lines: string[]) => host.logs.push(...lines);
    host.port = await server.listen();
    host.origin = server.origin;
    host.url = server.url;
    app.listen((msg) => host.messages.push(msg));
    running.add(host);
    return host;
  }

  /** One call to the `app` service, typed. */
  call<K extends Method>(method: K, ...args: Parameters<AppApi[K]>): Promise<Awaited<ReturnType<AppApi[K]>>> {
    return this.app.call("app", method, args) as Promise<Awaited<ReturnType<AppApi[K]>>>;
  }

  /** A call with whatever arguments, the way a broken or hostile page could make it. */
  raw(service: string, method: string, args: unknown[] = []): Promise<unknown> {
    return this.app.call(service, method, args);
  }

  files<T = unknown>(method: string, ...args: unknown[]): Promise<T> {
    return this.app.call("files", method, args) as Promise<T>;
  }

  state(): AppState {
    return this.app.state();
  }

  chat(id: string): Chat {
    const chat = this.app.store.chatsFor(this.app.root()).get(id);
    if (!chat) throw new Error(`no chat ${id}`);
    return chat;
  }

  events(chat?: string): ChatEvent[] {
    return this.messages.flatMap((m) => (m.type === "event" && (!chat || m.event.chat === chat) ? [m.event] : []));
  }

  pushes(service: string, name?: string): unknown[] {
    return this.messages.flatMap((m) => (m.type === "push" && m.service === service && (!name || m.name === name) ? [m.data] : []));
  }

  get settingsFile(): string {
    return path.join(this.dataDir, "settings.json");
  }

  get projectsFolder(): string {
    return this.app.settings.get().projectsFolder;
  }

  async open(dir: string): Promise<void> {
    const res = await this.call("openProject", dir);
    if ("error" in res) throw new Error(res.error);
  }

  /** Sends scripted steps (or plain text) and returns the chat it went to. Does not wait for the turn. */
  async send(what: unknown[] | string, extra: Record<string, unknown> = {}): Promise<string> {
    const text = typeof what === "string" ? what : script(what);
    const res = await this.raw("app", "send", [{ text, images: [], ...extra }]);
    const out = res as { chat?: string; error?: string };
    if (!out.chat) throw new Error(out.error ?? "send failed");
    return out.chat;
  }

  /** The newest agent item of a chat. */
  last(chat: string): Extract<Chat["items"][number], { kind: "agent" }> | undefined {
    const items = this.chat(chat).items;
    for (let i = items.length - 1; i >= 0; i--) {
      const item = items[i]!;
      if (item.kind === "agent") return item;
    }
    return undefined;
  }

  /** Waits until nothing is running or queued in the chat, and returns its newest agent item. */
  async idle(chat: string, timeout = 8000): Promise<NonNullable<ReturnType<TestHost["last"]>>> {
    const session = (): ReturnType<App["session"]> => this.app.session();
    await waitFor(
      () => {
        const last = this.last(chat);
        const s = session();
        return !!last && last.state !== "running" && !!s && !s.tasks.chatBusy(chat) && !(s.queues.get(chat)?.length ?? 0);
      },
      `chat ${chat} to go idle`,
      timeout,
    );
    return this.last(chat)!;
  }

  /** Sends and waits for the turn to finish. */
  async turn(what: unknown[] | string, extra: Record<string, unknown> = {}): Promise<string> {
    const chat = await this.send(what, extra);
    await this.idle(chat);
    return chat;
  }

  /** Waits for the nth pending question in a chat and returns its block. */
  async ask(chat: string, nth = 0): Promise<{ id: string; rule?: string; state: string; title: string; detail: string }> {
    return waitFor(() => {
      const asks = this.chat(chat).items.flatMap((i) => (i.kind === "agent" ? i.blocks.filter((b) => b.type === "ask") : []));
      const ask = asks[nth];
      return ask && ask.type === "ask" ? ask : undefined;
    }, `ask #${nth} in ${chat}`);
  }

  /** A request to the server with the cookie a real window would carry. */
  fetch(pathname: string, init: RequestInit & { cookie?: string | null; host?: string } = {}): Promise<Response> {
    const headers = new Headers(init.headers);
    if (init.cookie !== null) headers.set("cookie", init.cookie ?? `codecork=${this.token}`);
    return fetch(`${this.origin}${pathname}`, { redirect: "manual", ...init, headers });
  }

  stop(): Promise<void> {
    running.delete(this);
    return (this.stopped ??= Promise.all([this.server.close(), this.app.dispose()]).then(() => undefined));
  }
}
