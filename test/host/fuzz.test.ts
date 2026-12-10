/**
 * A storm of calls, sensible and not, at every method of the `app` and `files`
 * services: on the home screen, in a project, and under a running turn. The
 * host has to answer each one (with a value or a refusal), never throw where
 * nothing can catch it, and still be working afterwards.
 *
 * Arguments that name folders, programs or addresses are drawn only from temp
 * folders and loopback, so a stray call cannot open a real project, start a
 * real program or reach the network. Methods this file does not know yet are
 * still called, but only with arguments that are not text.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { WebSocket } from "ws";
import type { AppState, ToShell } from "../../src/shell/protocol";
import { FAKE, FakeLog, HOME, makeProject, script, sleep, strayKills, tmp, waitFor } from "../fixtures/harness";
import { TestHost } from "../fixtures/host";
import { fc } from "../fixtures/prop";

const SEED = 20261210;
const log = new FakeLog();

let host: TestHost;
let projects: string[];
const unhandled: unknown[] = [];
const onUnhandled = (err: unknown): void => void unhandled.push(err);

beforeAll(async () => {
  process.on("unhandledRejection", onUnhandled);
  process.on("uncaughtException", onUnhandled);
  host = await TestHost.start({ platform: { pickFolder: async () => null, openExternal: () => undefined, reveal: () => undefined } });
  projects = [makeProject({ "src/a.ts": "export const a = 1;\n" }), makeProject({ "notes.md": "# Notes\n" })];
});
afterAll(async () => {
  await host.stop();
  await log.gone();
  process.off("unhandledRejection", onUnhandled);
  process.off("uncaughtException", onUnhandled);
});

type Call = { service: string; method: string; args: unknown[] };

const any = fc.jsonValue();
const notText = any.filter((v) => typeof v !== "string");
/** What the methods of a service are, as the app itself knows them. */
const methodsOf = (service: string): string[] => Object.keys((host.app as unknown as { services: Map<string, Record<string, unknown>> }).services.get(service) ?? {});

function arbitraries(): { app: Record<string, fc.Arbitrary<unknown[]>>; files: Record<string, fc.Arbitrary<unknown[]>> } {
  const missing = path.join(tmp(), "missing");
  const aFile = path.join(projects[0]!, "package.json");
  const folder = fc.oneof(fc.constantFrom(...projects, `${projects[0]}/`, missing, aFile, "~", ""), notText);
  const chatIds = (): string[] => {
    try {
      return host.app.store.chatsFor(host.app.root()).list().map((c) => c.id);
    } catch {
      return [];
    }
  };
  // Looked up when the value is made, so ids of chats created along the way are used too.
  const chat = fc.oneof(fc.constant(null).map(() => chatIds()[0] ?? "none"), fc.constant(null).map(() => chatIds().at(-1) ?? "none"), fc.constant("no-such-chat"), any);
  const text = fc.oneof(
    fc.string({ maxLength: 40 }),
    fc.constantFrom(
      script([{ say: "fuzz" }]),
      script([{ say: "slow" }, { sleep: 40 }, { say: "done" }]),
      script([{ bash: "npm test", id: "f1" }, { say: "{log}" }]),
      script([{ tool: "edit", args: { path: "src/a.ts", old_text: "1", new_text: "2" } }]),
      script([{ plan: [{ text: "a", status: "done" }] }, { say: "planned" }]),
      script([{ say: "dying" }, { exit: 2 }]),
      script([{ raw: "not json at all" }, { say: "after junk" }]),
    ),
  );
  // Never `scratch`: that makes a project folder and a dev server each time, which is covered on its own.
  const send = fc.oneof(
    fc.record({ text, images: any, chat, files: any, plan: any }, { requiredKeys: ["text"] }),
    fc.record({ text: fc.constantFrom("", "   "), images: any }),
    notText,
  );
  const patch = fc.oneof(any, fc.record({ model: fc.oneof(fc.constantFrom("opus", "sonnet", "haiku", ""), any), effort: fc.oneof(fc.constantFrom("low", "medium", "high", "max"), any), permission: fc.oneof(fc.constantFrom("ask", "auto", "full", "plan"), any) }, { requiredKeys: [] }));
  const settings = fc.oneof(
    any.filter((v) => !v || typeof v !== "object" || Array.isArray(v)),
    fc.dictionary(fc.constantFrom("model", "effort", "permission", "quickModel", "fullModel", "modifier", "quickCrop", "stamping", "theme", "fontSize", "notify", "sound", "autoUpdate", "autosave", "voiceModel", "unknown"), any),
    fc.record({ claudePath: fc.constantFrom(FAKE, missing) }),
  );
  const address = fc.oneof(fc.constantFrom("", "http://127.0.0.1:9", "http://localhost:1", "not an address", "http://a b", "ftp://127.0.0.1"), notText);
  const filePath = fc.oneof(fc.constantFrom("", ".", "src", "src/a.ts", "notes.md", "app/page.tsx", "package.json", "new.txt", "new/deep/x.ts", "..", "../x", "/etc/passwd", "a\x00b"), fc.string({ maxLength: 12 }), any);
  const tuple = (...parts: fc.Arbitrary<unknown>[]): fc.Arbitrary<unknown[]> => fc.tuple(...parts);

  return {
    app: {
      state: tuple(),
      send: tuple(send),
      stop: tuple(chat),
      answer: tuple(chat, fc.oneof(fc.constant("f1"), any), any, any),
      configure: tuple(chat, patch),
      chat: tuple(chat),
      newChat: tuple(),
      activate: tuple(chat),
      deleteChat: tuple(chat),
      renameChat: tuple(chat, any),
      forkChat: tuple(chat, any),
      exportChat: tuple(chat),
      unqueue: tuple(chat, any),
      undo: tuple(any),
      openProject: tuple(folder, any),
      waitingFolder: tuple(),
      closeProject: tuple(),
      forgetProject: tuple(folder),
      pickFolder: tuple(),
      browse: tuple(folder),
      restartPreview: tuple(),
      logs: tuple(),
      setDevServer: tuple(address),
      openExternal: tuple(any),
      openIn: tuple(fc.oneof(fc.constantFrom("folder", "vscode", "cursor", "zed", "windsurf", "emacs"), any)),
      reveal: tuple(any),
      settings: tuple(settings),
      removeRule: tuple(any),
      saveUi: tuple(any, any),
      restartClaude: tuple(),
    },
    files: {
      list: tuple(filePath, any),
      listMany: tuple(fc.oneof(fc.array(filePath, { maxLength: 5 }), any), any),
      all: tuple(),
      read: tuple(filePath),
      stat: tuple(filePath),
      write: tuple(filePath, fc.oneof(fc.string({ maxLength: 50 }), any), fc.oneof(any, fc.record({ mtime: any, root: fc.oneof(fc.constantFrom(...projects, missing), notText) }, { requiredKeys: [] }))),
      create: tuple(filePath, any),
      rename: tuple(filePath, filePath),
      remove: tuple(filePath),
      grep: tuple(fc.oneof(fc.constantFrom("export", "Notes", "zz"), any)),
      watch: tuple(fc.oneof(fc.array(filePath, { maxLength: 5 }), any)),
    },
  };
}

/** A deterministic list of calls covering every method of both services, known or not. */
function plan(count: number, offset: number, only?: (call: Call) => boolean): Call[] {
  const known = arbitraries();
  const calls: fc.Arbitrary<Call>[] = [];
  for (const service of ["app", "files"] as const) {
    for (const method of methodsOf(service)) {
      const args = known[service][method] ?? fc.array(notText, { maxLength: 4 });
      // Now and then, far more arguments than the method takes.
      const padded = fc.oneof({ weight: 9, arbitrary: args }, { weight: 1, arbitrary: fc.tuple(args, fc.array(any, { maxLength: 3 })).map(([a, extra]) => [...a, ...extra]) });
      calls.push(padded.map((a) => ({ service, method, args: a })));
    }
  }
  // Calls to things that do not exist belong in the mix.
  calls.push(fc.tuple(fc.constantFrom("app", "files", "nope", "__proto__"), fc.constantFrom("nope", "constructor", "__proto__", "toString")).map(([service, method]) => ({ service, method, args: [] })));
  const all = fc.sample(fc.oneof(...calls), { seed: SEED + offset, numRuns: count * 3 });
  return (only ? all.filter(only) : all).slice(0, count);
}

interface Outcome {
  call: Call;
  ok: boolean;
  error?: unknown;
  hung?: boolean;
}

async function run(call: Call): Promise<Outcome> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<Outcome>((resolve) => {
    timer = setTimeout(() => resolve({ call, ok: false, hung: true }), 6000);
  });
  const done = host.raw(call.service, call.method, call.args).then(
    (): Outcome => ({ call, ok: true }),
    (error: unknown): Outcome => ({ call, ok: false, error }),
  );
  const outcome = await Promise.race([done, timeout]);
  clearTimeout(timer);
  return outcome;
}

/** Runs the calls a few at a time, so they also overlap. */
async function storm(calls: Call[]): Promise<Outcome[]> {
  const out: Outcome[] = [];
  for (let i = 0; i < calls.length; i += 4) out.push(...(await Promise.all(calls.slice(i, i + 4).map(run))));
  return out;
}

function check(outcomes: Outcome[]): void {
  const describeCall = (o: Outcome): string => `${o.call.service}.${o.call.method}(${JSON.stringify(o.call.args).slice(0, 200)})`;
  expect(outcomes.filter((o) => o.hung).map(describeCall)).toEqual([]);
  for (const o of outcomes) {
    if (o.ok) continue;
    // A refusal is an Error with words in it: that is what the window shows.
    expect(o.error, describeCall(o)).toBeInstanceOf(Error);
    const message = (o.error as Error).message;
    expect(typeof message === "string" && message.length > 0, describeCall(o)).toBe(true);
    // A bug shows up as the language complaining, not as the app refusing.
    expect(message, describeCall(o)).not.toMatch(/is not a function|is not iterable|Cannot read propert|undefined is not|Cannot convert|Maximum call stack|must be of type|Unexpected token/);
  }
  expect(unhandled.map((e) => (e instanceof Error ? e.stack : String(e)))).toEqual([]);
  // No signal was aimed at a process that never started (see harness.ts).
  expect(strayKills).toEqual([]);
  // What the window would be sent still makes sense.
  const state = JSON.parse(JSON.stringify(host.state())) as AppState;
  expect(state).toMatchObject({ version: "0.0.0-test", projects: expect.any(Array), chats: expect.any(Array), queues: expect.any(Object), rules: expect.any(Array), settings: expect.any(Object) });
  expect(state.rules.every((r) => typeof r === "string")).toBe(true);
  expect(state.chats.every((c) => typeof c.id === "string" && typeof c.title === "string")).toBe(true);
  expect(() => JSON.stringify(host.app.boot())).not.toThrow();
}

async function settleDown(): Promise<void> {
  const session = host.app.session();
  if (session) {
    for (const c of host.state().chats) await host.call("stop", c.id);
    await waitFor(() => host.app.session()?.tasks.busy === 0 || !host.app.session(), "running turns to stop");
  }
  await sleep(30);
}

describe("a storm of calls", () => {
  it("covers every method the services have", () => {
    const known = arbitraries();
    // A method added to a service should get arguments of its own here; until then it is only called with non-text ones.
    expect(methodsOf("app").filter((m) => !known.app[m])).toEqual([]);
    expect(methodsOf("files").filter((m) => !known.files[m])).toEqual([]);
    expect(methodsOf("app").length).toBeGreaterThanOrEqual(29);
    expect(methodsOf("files").length).toBeGreaterThanOrEqual(11);
  });

  it("on the home screen", async () => {
    // Staying home: opening a project is the next test's business, and a message here would make one.
    const calls = plan(180, 1, (c) => !(c.service === "app" && (c.method === "openProject" || c.method === "send")));
    const garbageSends = fc.sample(notText, { seed: SEED, numRuns: 20 }).map((req) => ({ service: "app", method: "send", args: [req] }));
    const outcomes = await storm([...calls, ...garbageSends]);
    expect(outcomes).toHaveLength(200);
    check(outcomes);
    expect(host.state().project).toBeNull();
    expect(new Set(outcomes.map((o) => `${o.call.service}.${o.call.method}`)).size).toBeGreaterThanOrEqual(38);
  });

  it("with a project open", async () => {
    await host.open(projects[0]!);
    const calls = plan(360, 2);
    const outcomes = await storm(calls);
    expect(outcomes).toHaveLength(360);
    check(outcomes);
    expect(outcomes.filter((o) => o.ok).length).toBeGreaterThan(200);
    await settleDown();
    check([]);
    // Nothing reached outside the temp folders the test owns ("~" is the sandboxed home).
    for (const p of host.state().projects) expect([...projects, HOME, host.projectsFolder].some((own) => p.path === own || p.path.startsWith(own + path.sep)), p.path).toBe(true);
  });

  it("under a running turn, and one waiting for an answer", async () => {
    await host.call("settings", { claudePath: FAKE, permission: "ask" });
    await host.open(projects[1]!);
    const hanging = (await host.call("newChat"))!.id;
    await host.send([{ say: "busy" }, { hang: true }], { chat: hanging });
    const asking = await host.send([{ bash: "npm run deploy", id: "f1" }, { hang: true }], { chat: (await host.call("forkChat", hanging))!.id });
    await host.ask(asking);
    // The project stays put, so the turns stay in play.
    const calls = plan(160, 3, (c) => !(c.service === "app" && ["openProject", "closeProject", "forgetProject", "setDevServer"].includes(c.method)));
    const outcomes = await storm(calls);
    expect(outcomes).toHaveLength(160);
    check(outcomes);
    await settleDown();
    check([]);
  });

  it("leaves a host that still does its job", async () => {
    await host.call("settings", { claudePath: FAKE, permission: "ask", model: "sonnet" });
    const root = makeProject();
    projects.push(root);
    await host.open(root);
    const chat = await host.turn([{ tool: "create_file", args: { path: "after.ts", text: "export const after = true;\n" } }, { say: "still here" }], { chat: (await host.call("newChat"))!.id });
    expect(host.last(chat)).toMatchObject({ state: "done" });
    expect(JSON.stringify(host.last(chat)!.blocks)).toContain("still here");
    expect(await host.files<{ text: string }>("read", "after.ts")).toMatchObject({ text: "export const after = true;\n" });
    expect(host.state().problem).toBeUndefined();
    // And what it wrote to disk along the way can be read back by a new host.
    const dataDir = host.dataDir;
    await host.stop();
    for (const file of ["projects.json", "settings.json", "ui.json"]) {
      const at = path.join(dataDir, file);
      if (fs.existsSync(at)) expect(() => JSON.parse(fs.readFileSync(at, "utf8")) as unknown, file).not.toThrow();
    }
    host = await TestHost.start({ dataDir, keepSettings: true, platform: { pickFolder: async () => null, openExternal: () => undefined, reveal: () => undefined } });
    await host.app.restore();
    expect(host.state().project?.path).toBe(root);
    expect(host.chat(chat).items.at(-1)).toMatchObject({ state: "done" });
    expect(unhandled).toEqual([]);
  });

  it("over the socket: every call gets exactly one reply, whatever it carried", async () => {
    const ws = new WebSocket(`ws://127.0.0.1:${host.port}/ws`, { headers: { cookie: `codecork=${host.token}` } });
    const got: ToShell[] = [];
    ws.on("message", (raw) => got.push(JSON.parse(String(raw)) as ToShell));
    await new Promise((resolve, reject) => ws.once("open", resolve).once("error", reject));
    const calls = plan(150, 4, (c) => !(c.service === "app" && ["openProject", "closeProject", "forgetProject", "setDevServer", "send"].includes(c.method)));
    calls.forEach((c, i) => ws.send(JSON.stringify({ type: "rpc", id: i + 1, ...c })));
    // In between, things that are not calls at all.
    for (const junk of fc.sample(any, { seed: SEED, numRuns: 40 })) ws.send(JSON.stringify(junk));
    const results = (): Extract<ToShell, { type: "result" }>[] => got.filter((m): m is Extract<ToShell, { type: "result" }> => m.type === "result");
    await waitFor(() => results().length >= calls.length, "a reply to every call", 15_000);
    await sleep(50);
    expect(results().map((r) => r.id).sort((a, b) => a - b)).toEqual(calls.map((_, i) => i + 1));
    for (const r of results()) if (!r.ok) expect(typeof r.error === "string" && r.error.length > 0 && r.error.length <= 500).toBe(true);
    ws.close();
    expect(unhandled).toEqual([]);
  });
});
