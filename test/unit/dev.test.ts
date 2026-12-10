/**
 * The pieces around the engine that talk to the machine: loopback helpers,
 * the dev server (against a stub `npm`), and the MCP endpoint's handling of
 * requests no well-behaved client would send.
 */
import * as fs from "node:fs";
import * as http from "node:http";
import * as net from "node:net";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { announcedUrl, DevServer, hasDevScript, type DevState } from "../../src/core/devServer";
import { McpServer } from "../../src/core/mcp";
import { freePort, listening } from "../../src/core/net";
import { findNextRoot, packageManager, projectContext } from "../../src/core/project";
import { alive, makeProject, sleep, tmp, waitFor } from "../fixtures/harness";
import { fc } from "../fixtures/prop";

const ESC = String.fromCharCode(27);

describe("loopback helpers", () => {
  it("freePort gives a port that can be bound straight away", async () => {
    const ports = await Promise.all(Array.from({ length: 8 }, () => freePort()));
    for (const port of ports) {
      expect(port).toBeGreaterThan(1023);
      expect(port).toBeLessThan(65536);
    }
    const server = net.createServer();
    await new Promise<void>((resolve, reject) => server.once("error", reject).listen(ports[0], "127.0.0.1", () => resolve()));
    expect(await listening(`http://127.0.0.1:${ports[0]}`)).toBe(true);
    expect(await listening(`http://localhost:${ports[0]}`)).toBe(true);
    await new Promise((r) => server.close(r));
    expect(await listening(`http://127.0.0.1:${ports[0]}`)).toBe(false);
  });

  it("listening understands an IPv6 loopback address", async () => {
    const server = net.createServer();
    const ok = await new Promise<boolean>((resolve) => server.once("error", () => resolve(false)).listen(0, "::1", () => resolve(true)));
    // A machine without IPv6 has nothing to check.
    if (!ok) return;
    const port = (server.address() as net.AddressInfo).port;
    expect(await listening(`http://[::1]:${port}`)).toBe(true);
    await new Promise((r) => server.close(r));
  });

  it("listening answers false, never throws, for anything that is not a reachable address", async () => {
    for (const bad of ["", "nope", "http://", "http://a b", "http://127.0.0.1:99999", "http://127.0.0.1:0", "file:///etc/passwd", "http://[::1", "javascript:alert(1)", "http://127.0.0.1:1"]) {
      expect(await listening(bad, 200), bad).toBe(false);
    }
    await fc.assert(
      fc.asyncProperty(fc.string({ unit: "binary", maxLength: 30 }), async (text) => {
        expect(typeof (await listening(text, 50))).toBe("boolean");
      }),
      { numRuns: 60 },
    );
  });

  it("listening gives up on an address that never answers", async () => {
    // 10.255.255.1 is not routable here: the connect neither succeeds nor fails, so only the timeout ends it.
    const started = Date.now();
    expect(await listening("http://10.255.255.1:81", 120)).toBe(false);
    expect(Date.now() - started).toBeLessThan(1500);
  });
});

describe("announcedUrl", () => {
  it("finds the address a dev server printed", () => {
    expect(announcedUrl("  ➜  Local:   http://localhost:5173/\n  ➜  Network: use --host to expose")).toBe("http://localhost:5173");
    expect(announcedUrl(`  ${ESC}[32m➜${ESC}[0m  ${ESC}[1mLocal${ESC}[0m:   http://local${ESC}[1mhost:${ESC}[0m4321/`)).toBe("http://localhost:4321");
    expect(announcedUrl("- Local:        http://127.0.0.1:3001")).toBe("http://localhost:3001");
    expect(announcedUrl("ready on https://localhost:8443/app")).toBe("http://localhost:8443");
    expect(announcedUrl("listening on http://[::1]:8080")).toBe("http://localhost:8080");
    expect(announcedUrl("first http://localhost:3000 then http://localhost:4000")).toBe("http://localhost:3000");
  });

  it("ignores addresses that are not this machine, and output without one", () => {
    for (const text of ["", "compiled in 3s", "see https://nextjs.org/docs:443", "http://example.com:3000", "http://localhost", "http://localhost:/", "http://localhost:9", "localhost:3000"]) {
      expect(announcedUrl(text), text).toBeNull();
    }
  });

  it("never throws and only ever answers with a localhost address", () => {
    fc.assert(
      fc.property(fc.string({ unit: "binary", maxLength: 300 }), (text) => {
        const got = announcedUrl(text);
        if (got !== null) expect(got).toMatch(/^http:\/\/localhost:\d{2,5}$/);
      }),
      { numRuns: 2000 },
    );
    fc.assert(
      fc.property(fc.integer({ min: 10, max: 65535 }), fc.constantFrom("localhost", "127.0.0.1", "[::1]"), fc.string({ maxLength: 20 }), (port, host, noise) => {
        // Noise that happens to end in the start of an address would be a different, earlier match.
        fc.pre(!/https?:\/\//.test(noise));
        expect(announcedUrl(`${noise} http://${host}:${port}/ ${noise}`)).toBe(`http://localhost:${port}`);
      }),
      { numRuns: 500 },
    );
  });
});

describe("project facts", () => {
  it("hasDevScript wants a package.json with a dev script that is a string", () => {
    expect(hasDevScript(makeProject({ "package.json": JSON.stringify({ scripts: { dev: "next dev" } }) }))).toBe(true);
    for (const pkg of ["{}", '{"scripts":{}}', '{"scripts":{"dev":1}}', '{"scripts":{"build":"x"}}', '{"scripts":"dev"}', '{"scripts":null}', "null", "[]", "42", '"dev"', "not json", ""]) {
      expect(hasDevScript(makeProject({ "package.json": pkg })), pkg).toBe(false);
    }
    expect(hasDevScript(path.join(tmp(), "missing"))).toBe(false);
    expect(hasDevScript(tmp())).toBe(false);
  });

  it("packageManager follows the lock file", () => {
    expect(packageManager(makeProject())).toBe("npm");
    expect(packageManager(makeProject({ "pnpm-lock.yaml": "" }))).toBe("pnpm");
    expect(packageManager(makeProject({ "yarn.lock": "" }))).toBe("yarn");
    expect(packageManager(makeProject({ "bun.lockb": "" }))).toBe("bun");
    expect(packageManager(makeProject({ "bun.lock": "" }))).toBe("bun");
    expect(packageManager(makeProject({ "pnpm-lock.yaml": "", "yarn.lock": "" }))).toBe("pnpm");
    expect(packageManager(path.join(tmp(), "missing"))).toBe("npm");
  });

  it("findNextRoot finds the app at the top or one level into a monorepo", () => {
    const top = makeProject({ "next.config.ts": "" });
    expect(findNextRoot(top)).toBe(top);
    const mono = makeProject({ "apps/web/next.config.mjs": "", "apps/docs/readme.md": "" });
    expect(findNextRoot(mono)).toBe(path.join(mono, "apps", "web"));
    const named = makeProject({ "frontend/next.config.js": "" });
    expect(findNextRoot(named)).toBe(path.join(named, "frontend"));
    expect(findNextRoot(makeProject({ "deep/er/next.config.js": "", "next.config.json": "", "next.config.js.bak": "" }))).toBeNull();
    expect(findNextRoot(path.join(tmp(), "missing"))).toBeNull();
    // A file where a folder is expected is not an error.
    expect(findNextRoot(makeProject({ apps: "not a folder" }))).toBeNull();
  });

  it("projectContext reads the theme, capped, and survives odd projects", () => {
    expect(projectContext(makeProject())).toBe("");
    expect(projectContext(path.join(tmp(), "missing"))).toBe("");
    const themed = projectContext(makeProject({ "app/globals.css": '@import "tailwindcss";\n@theme inline { --color-brand: #f00; }\nbody { margin: 0 }', "components/ui/button.tsx": "" }));
    expect(themed).toContain("--color-brand: #f00");
    expect(themed).not.toContain("margin");
    expect(themed).toContain("components/ui");
    expect(projectContext(makeProject({ "src/app/globals.css": ":root { --bg: #fff; }" }))).toContain("--bg: #fff");
    const config = projectContext(makeProject({ "tailwind.config.js": `module.exports = { theme: "${"x".repeat(9000)}" }` }));
    expect(config.length).toBeLessThan(2600);
    // A stylesheet without a theme falls through to the config file.
    expect(projectContext(makeProject({ "app/globals.css": "body{}", "tailwind.config.ts": "export default { brand: 1 }" }))).toContain("brand: 1");
  });
});

describe("DevServer", () => {
  const servers: DevServer[] = [];
  afterEach(async () => {
    await Promise.all(servers.splice(0).map((s) => s.stop()));
  });

  const DEV_PKG = JSON.stringify({ scripts: { dev: "next dev" }, dependencies: { next: "15" } });
  const make = (files: Record<string, string> = {}, opts: { preload?: string; bootTimeout?: number } = {}) => {
    const root = makeProject({ "package.json": DEV_PKG, ...files });
    const states: [DevState, string | undefined][] = [];
    const logs: string[] = [];
    const lines: string[] = [];
    const dev = new DevServer({ root, log: (l) => lines.push(l), ...opts });
    dev.on("state", (state, detail) => states.push([state, detail]));
    dev.on("log", (text) => logs.push(text));
    servers.push(dev);
    const pid = (): number => Number(fs.readFileSync(path.join(root, ".dev-pid"), "utf8"));
    const npm = (): string[] => fs.readFileSync(path.join(root, ".npm-log"), "utf8").trim().split("\n");
    return { root, dev, states, logs, lines, pid, npm };
  };

  it("installs when node_modules is missing, starts on its own port, and reports each step", async () => {
    const t = make();
    await t.dev.start();
    expect(t.states.map((s) => s[0])).toEqual(["installing", "starting", "ready"]);
    expect(t.dev.state).toBe("ready");
    expect(t.dev.url).toMatch(/^http:\/\/localhost:\d+$/);
    expect(await (await fetch(t.dev.url)).text()).toContain("dev");
    const calls = t.npm();
    expect(calls[0]).toMatch(/^install /);
    expect(calls[1]).toMatch(new RegExp(`^run dev PORT=${new URL(t.dev.url).port} `));
    expect(calls[1]).not.toContain("--require");
    expect(t.logs.join("")).toContain("added 1 package");
    expect(t.logs.join("")).toContain("Local:");
    // Asking again while it is up does nothing.
    await t.dev.start();
    expect(t.npm()).toHaveLength(2);
  });

  it("skips the install when dependencies are there, and passes the stamping hook along", async () => {
    // A folder with a space in its name: the hook's path has to survive NODE_OPTIONS.
    const hook = path.join(tmp("codecork stamp-"), "preload.cjs");
    fs.writeFileSync(hook, "process.env.STAMP_LOADED = '1';\n");
    const t = make({ "node_modules/next/package.json": "{}" }, { preload: hook });
    await t.dev.start();
    expect(t.states.map((s) => s[0])).toEqual(["starting", "ready"]);
    expect(t.npm()).toHaveLength(1);
    expect(t.npm()[0]).toContain(`--require "${hook.replace(/\\/g, "/")}"`);
  });

  it("starts once when asked twice at the same moment", async () => {
    const t = make({ "node_modules/next/package.json": "{}" });
    await Promise.all([t.dev.start(), t.dev.start(), t.dev.start()]);
    expect(t.npm()).toHaveLength(1);
    expect(t.dev.state).toBe("ready");
  });

  it("follows a dev server that picks its own port", async () => {
    const t = make({ "node_modules/next/package.json": "{}", ".dev-mode": "other-port" });
    await t.dev.start();
    expect(t.dev.state).toBe("ready");
    const asked = /PORT=(\d+)/.exec(t.npm()[0]!)![1];
    expect(new URL(t.dev.url).port).not.toBe(asked);
    expect(await (await fetch(t.dev.url)).text()).toContain("dev");
  });

  it("reports a failed install with the line that says why, and does not start the server", async () => {
    const t = make({ ".npm-fail": "" });
    await t.dev.start();
    expect(t.dev.state).toBe("failed");
    expect(t.dev.detail).toMatch(/^npm install failed: npm ERR! /);
    expect(t.npm()).toHaveLength(1);
    // Fixing the problem and trying again works.
    fs.rmSync(path.join(t.root, ".npm-fail"));
    await t.dev.start();
    expect(t.dev.state).toBe("ready");
  });

  it("reports a dev script that dies with what it printed", async () => {
    const t = make({ "node_modules/next/package.json": "{}", ".dev-mode": "crash" });
    await t.dev.start();
    await waitFor(() => t.dev.state === "failed", "the crash to be noticed");
    expect(t.dev.detail).toBe("The preview stopped: Error: Cannot find module 'next'");
  });

  it("gives up on a server that never listens, and stop() ends it", async () => {
    const t = make({ "node_modules/next/package.json": "{}", ".dev-mode": "silent" }, { bootTimeout: 700 });
    await t.dev.start();
    expect(t.states.at(-1)).toEqual(["failed", expect.stringMatching(/^No server was found within a second\. If "npm run dev" does start one, set its address in Run settings/)]);
    const pid = t.pid();
    expect(alive(pid)).toBe(true);
    await t.dev.stop();
    await waitFor(() => !alive(pid), "the silent server to exit");
    expect(t.dev.state).toBe("stopped");
  });

  it("stop() ends the server, restart() brings up a new one, and stop() mid-start wins", async () => {
    const t = make({ "node_modules/next/package.json": "{}" });
    await t.dev.start();
    const first = t.pid();
    const url = t.dev.url;
    await t.dev.restart();
    expect(t.dev.state).toBe("ready");
    expect(t.pid()).not.toBe(first);
    await waitFor(() => !alive(first), "the first server to exit");
    expect(await listening(url)).toBe(false);

    await t.dev.stop();
    expect(t.dev.state).toBe("stopped");
    const second = t.pid();
    await waitFor(() => !alive(second), "the second server to exit");
    await t.dev.stop();

    // Stopped while still starting: the start that was in flight must not report ready afterwards.
    t.states.length = 0;
    const starting = t.dev.start();
    await waitFor(() => t.dev.state === "starting", "starting");
    await t.dev.stop();
    await starting;
    await sleep(350);
    expect(t.dev.state).toBe("stopped");
    expect(t.states.map((s) => s[0])).not.toContain("ready");
    const third = t.pid();
    await waitFor(() => !alive(third), "the third server to exit");
  });

  it("restart() while it is still starting, or still installing, ends with a server running", async () => {
    const t = make({ "node_modules/next/package.json": "{}" });
    const first = t.dev.start();
    await waitFor(() => t.dev.state === "starting", "starting");
    await t.dev.restart();
    await first;
    expect(t.dev.state).toBe("ready");
    expect(await listening(t.dev.url)).toBe(true);
    await t.dev.stop();

    const u = make();
    void u.dev.start();
    expect(u.dev.state).toBe("installing");
    await u.dev.restart();
    expect(u.dev.state).toBe("ready");
    expect(await listening(u.dev.url)).toBe(true);
  });

  it("stop() during the install leaves nothing running and nothing started", async () => {
    const t = make({ "node_modules/other/x": "" });
    const starting = t.dev.start();
    expect(t.dev.state).toBe("installing");
    await t.dev.stop();
    await starting;
    expect(t.dev.state).toBe("stopped");
    await sleep(100);
    expect(fs.existsSync(path.join(t.root, ".dev-pid"))).toBe(false);
  });
});

describe("McpServer with requests no client should send", () => {
  const server = new McpServer();
  afterEach(() => server.stop());
  const raw = (url: string, body: string) => fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body });

  it("answers 400 to anything that is not a request or a batch of requests", async () => {
    await server.start();
    const { url } = server.open();
    for (const body of ["", "{", "not json", "\x00"]) {
      const res = await raw(url, body);
      expect(res.status, body).toBe(400);
      expect((await res.json()).error.code).toBe(-32700);
    }
    for (const body of ["null", "42", '"ping"', "true", "[]", "[null]", "[1,2]", '[{"jsonrpc":"2.0","id":1,"method":"ping"}, "x"]', "[[]]"]) {
      const res = await raw(url, body);
      expect(res.status, body).toBe(400);
      expect((await res.json()).error.code).toBe(-32600);
    }
    // And it is still serving.
    expect((await (await raw(url, '{"jsonrpc":"2.0","id":7,"method":"ping"}')).json()).id).toBe(7);
  });

  it("answers every well-formed request in a batch and stays quiet about notifications", async () => {
    await server.start();
    const { url } = server.open();
    const res = await raw(url, JSON.stringify([{ jsonrpc: "2.0", id: 1, method: "ping" }, { jsonrpc: "2.0", method: "notifications/x" }, { jsonrpc: "2.0", id: "b", method: "nope" }, { id: 3 }, { jsonrpc: "2.0", id: 4, method: 12 }]));
    const replies = (await res.json()) as { id: unknown; result?: unknown; error?: { code: number } }[];
    expect(replies.map((r) => r.id)).toEqual([1, "b", 3, 4]);
    expect(replies[0]!.result).toEqual({});
    expect(replies.slice(1).every((r) => r.error?.code === -32601)).toBe(true);
    expect((await raw(url, JSON.stringify([{ jsonrpc: "2.0", method: "a" }, { jsonrpc: "2.0", method: "b" }]))).status).toBe(202);
  });

  it("hands a tool an empty object when the arguments are not an object", async () => {
    await server.start();
    const { id, url } = server.open();
    const seen: unknown[] = [];
    server.bind(id, async (_name, args) => {
      seen.push(args);
      return { text: "ok" };
    });
    for (const args of [null, 5, "x", [1, 2], true, undefined]) {
      const res = await raw(url, JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "open_file", arguments: args } }));
      expect((await res.json()).result.isError).toBe(false);
    }
    expect(seen).toEqual([{}, {}, {}, {}, {}, {}]);
    // Params of the wrong shape altogether: no tool name, so no tool runs.
    for (const params of [null, 7, "x", [], { name: 5 }, { name: { toString: 1 } }]) {
      const res = await raw(url, JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params }));
      expect(res.status).toBe(200);
      expect((await res.json()).result.isError).toBe(true);
    }
    expect(seen).toHaveLength(6);
  });

  it("turns a tool that throws into an error result, not a dead server", async () => {
    await server.start();
    const { id, url } = server.open();
    server.bind(id, async () => {
      throw new Error("boom");
    });
    const res = await (await raw(url, JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "edit", arguments: {} } }))).json();
    expect(res.result.isError).toBe(true);
    expect(res.result.content[0].text).toContain("boom");
  });

  it("survives a client that hangs up in the middle of its request", async () => {
    await server.start();
    const { url } = server.open();
    const target = new URL(url);
    const rejections: unknown[] = [];
    const onRejection = (err: unknown): void => void rejections.push(err);
    process.on("unhandledRejection", onRejection);
    try {
      for (let i = 0; i < 5; i++) {
        await new Promise<void>((resolve) => {
          const req = http.request({ host: target.hostname, port: target.port, path: target.pathname, method: "POST", headers: { "content-type": "application/json", "content-length": "1000" } });
          req.on("error", () => resolve());
          req.write('{"jsonrpc":"2.0","id":1,');
          setTimeout(() => {
            req.destroy();
            resolve();
          }, 15);
        });
      }
      await sleep(60);
      expect((await raw(url, '{"jsonrpc":"2.0","id":1,"method":"ping"}')).status).toBe(200);
      expect(rejections).toEqual([]);
    } finally {
      process.off("unhandledRejection", onRejection);
    }
  });

  it("answers any JSON at all without falling over", async () => {
    await server.start();
    const { id, url } = server.open();
    server.bind(id, async () => ({ text: "ok" }));
    await fc.assert(
      fc.asyncProperty(fc.oneof(fc.jsonValue(), fc.record({ jsonrpc: fc.constant("2.0"), id: fc.oneof(fc.integer(), fc.string(), fc.constant(null)), method: fc.constantFrom("initialize", "ping", "tools/list", "tools/call", "x"), params: fc.jsonValue() })), async (payload) => {
        const res = await raw(url, JSON.stringify(payload));
        expect([200, 202, 400]).toContain(res.status);
        if (res.status !== 202) await res.json();
      }),
      { numRuns: 150 },
    );
    expect((await raw(url, '{"jsonrpc":"2.0","id":1,"method":"ping"}')).status).toBe(200);
  });
});
