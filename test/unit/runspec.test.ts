/**
 * The preview server with a Run setting of any kind: an arbitrary command line, the built-in file server, an
 * address the user fixed. How the address is found (the offered port, what the command printed, the ports its
 * process tree opened), what is said when none is, and that everything the command started is gone afterwards.
 *
 * The commands are real: small node programs written into a temporary project.
 */
import * as fs from "node:fs";
import * as http from "node:http";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { announcedUrls, DevServer, type DevState, type RunSpec } from "../../src/core/devServer";
import { freePort, listening } from "../../src/core/net";
import { alive, makeProject, sleep, tmp, waitFor, WINDOWS } from "../fixtures/harness";

/**
 * A web server. Port: the first argument, else MY_PORT, else PORT; "0" lets the system choose. Writes its pid and port:
 * the pid before it listens, so that it is there by the time the port answers; the port once it is known, which is
 * a moment after the port first answers (`read` below waits for it).
 */
const SERVER = `
const http = require("http");
const fs = require("fs");
const want = process.argv[2] ?? process.env.MY_PORT ?? process.env.PORT;
const name = process.argv[3] ?? "server";
const server = http.createServer((req, res) => res.end("hello from " + name + " in " + process.cwd()));
fs.writeFileSync(name + ".pid", String(process.pid));
server.listen(Number(want), "127.0.0.1", () => {
  const port = server.address().port;
  fs.writeFileSync(name + ".port", String(port));
  if (process.env.SAY === "url") console.log("  Local:   http://localhost:" + port + "/");
  if (process.env.SAY === "port") console.log("Server listening on port " + port);
  if (process.env.SAY === "both") console.log("Proxying /api to http://localhost:" + process.env.API + "\\nApp at http://127.0.0.1:" + port);
});
if (process.env.STUBBORN) process.on("SIGTERM", () => {});
`;

/** Starts the server above as a child of its own, silently, and stays alive (or ends, when told to). */
const PARENT = `
const { spawn } = require("child_process");
const fs = require("fs");
const child = spawn(process.execPath, ["server.js", "0", "inner"], { stdio: "ignore", env: { ...process.env, SAY: "" }, detached: process.env.DETACH === "1" });
fs.writeFileSync("parent.pid", String(process.pid));
if (process.env.LEAVE === "1") { child.unref(); setTimeout(() => process.exit(0), 400); }
else setInterval(() => {}, 1000);
`;

describe("DevServer with a Run setting", () => {
  const servers: DevServer[] = [];
  const others: http.Server[] = [];
  afterEach(async () => {
    await Promise.all(servers.splice(0).map((s) => s.stop()));
    for (const s of others.splice(0)) s.close();
  });

  const make = (run: Partial<RunSpec> | undefined, files: Record<string, string> = {}, bootTimeout?: number) => {
    const root = makeProject({ "server.js": SERVER, "parent.js": PARENT, ...files });
    const states: [DevState, string | undefined][] = [];
    const logs: string[] = [];
    const lines: string[] = [];
    const installed: string[] = [];
    const dev = new DevServer({ root, log: (l) => lines.push(l), bootTimeout, run: run ? { kind: "command", command: "", cwd: root, ...run } : undefined });
    dev.on("state", (state, detail) => states.push([state, detail]));
    dev.on("log", (text) => logs.push(text));
    dev.on("installed", (command) => installed.push(command));
    servers.push(dev);
    /** The number in a file the command writes; 0 while it is not there, or is there with nothing in it yet. */
    const peek = (name: string): number => {
      try {
        return Number(fs.readFileSync(path.join(root, name), "utf8"));
      } catch {
        return 0;
      }
    };
    // "Ready" says that the port answers, not that the command has finished writing its notes: those are waited for.
    // (Read too soon, an empty file is the number 0, and as a pid that is this very process.)
    const read = (name: string): Promise<number> => waitFor(() => peek(name), `${name} to be written`);
    return { root, dev, states, logs, lines, installed, read, peek };
  };

  it("runs any command line, offers it a port as $PORT, and is ready when that port answers", async () => {
    const t = make({ command: "node server.js $PORT" });
    await t.dev.start();
    expect(t.states.map((s) => s[0])).toEqual(["starting", "ready"]);
    expect(t.dev.url).toBe(`http://localhost:${await t.read("server.port")}`);
    expect(await (await fetch(t.dev.url)).text()).toContain("hello from server");
    expect(t.lines.join("\n")).toContain("dev: node server.js $PORT in");
  });

  it("offers the port in PORT too, and in any variable the setting names", async () => {
    const t = make({ command: "node server.js" });
    await t.dev.start();
    expect(t.dev.url).toBe(`http://localhost:${await t.read("server.port")}`);

    const u = make({ command: "node server.js", env: { MY_PORT: "$PORT", PORT: "1" } });
    await u.dev.start();
    expect(u.dev.state).toBe("ready");
    expect(u.dev.url).toBe(`http://localhost:${await u.read("server.port")}`);
  });

  it("runs in the folder the setting names, with arguments that have spaces kept whole", async () => {
    const t = make({ command: `node ../server.js $PORT "my app"`, cwd: "sub dir" }, { "sub dir/x": "" });
    await t.dev.start();
    expect(t.dev.state).toBe("ready");
    const body = await (await fetch(t.dev.url)).text();
    expect(body).toContain("hello from my app");
    expect(body).toContain("sub dir");
  });

  it("follows a server that takes a port of its own and says so, as an address or as a port", async () => {
    const t = make({ command: "node server.js 0", env: { SAY: "url" } });
    await t.dev.start();
    expect(t.dev.state).toBe("ready");
    expect(t.dev.url).toBe(`http://localhost:${await t.read("server.port")}`);
    // Said only when it is not the port that was offered: now and then the system hands the server that very one.
    const offered = /, offered (\S+)/.exec(t.lines.join("\n"))?.[1];
    if (offered !== t.dev.url) expect(t.lines.join("\n")).toContain(`dev: answering on ${t.dev.url}`);

    const u = make({ command: "node server.js 0", env: { SAY: "port" } });
    await u.dev.start();
    expect(u.dev.url).toBe(`http://localhost:${await u.read("server.port")}`);
  });

  it("picks the server's own address when it printed someone else's as well", async () => {
    // Another program on this machine, standing in for the API a dev server says it forwards to.
    const api = http.createServer((_req, res) => res.end("api"));
    others.push(api);
    await new Promise<void>((resolve) => api.listen(0, "127.0.0.1", resolve));
    const apiPort = (api.address() as { port: number }).port;
    const t = make({ command: "node server.js 0", env: { SAY: "both", API: String(apiPort) } });
    await t.dev.start();
    expect(t.dev.state).toBe("ready");
    expect(t.dev.url).toBe(`http://localhost:${await t.read("server.port")}`);
    expect(t.dev.url).not.toBe(`http://localhost:${apiPort}`);
  });

  it("finds a server that says nothing at all by the port its process opened", async () => {
    const t = make({ command: "node server.js 0" });
    await t.dev.start();
    expect(t.dev.state).toBe("ready");
    expect(t.dev.url).toBe(`http://localhost:${await t.read("server.port")}`);
  });

  it("finds a silent server started by a child of the command, and stops both", async () => {
    const t = make({ command: "node parent.js" });
    await t.dev.start();
    expect(t.dev.state).toBe("ready");
    expect(t.dev.url).toBe(`http://localhost:${await t.read("inner.port")}`);
    const [parent, inner] = [await t.read("parent.pid"), await t.read("inner.pid")];
    expect(alive(parent) && alive(inner)).toBe(true);
    await t.dev.stop();
    await waitFor(() => !alive(parent) && !alive(inner), "the command and its child to exit");
    expect(await listening(t.dev.url)).toBe(false);
  });

  it.skipIf(WINDOWS)("stops a child that moved into a process group of its own", async () => {
    const t = make({ command: "node parent.js", env: { DETACH: "1" } });
    await t.dev.start();
    expect(t.dev.state).toBe("ready");
    const [parent, inner] = [await t.read("parent.pid"), await t.read("inner.pid")];
    await t.dev.stop();
    await waitFor(() => !alive(parent) && !alive(inner), "the command and its detached child to exit");
  });

  it("does not let a server that ignores the request to stop outlive it", async () => {
    const t = make({ command: "node server.js $PORT", env: { STUBBORN: "1" } });
    await t.dev.start();
    const pid = await t.read("server.pid");
    const began = Date.now();
    await t.dev.stop();
    expect(alive(pid)).toBe(false);
    // Asked politely first, and given a moment to finish what it was doing.
    if (!WINDOWS) expect(Date.now() - began).toBeGreaterThan(2500);
  }, 15_000);

  it("says so when the command finishes without leaving a server, and clears up what it left behind", async () => {
    const t = make({ command: "node -e 0" });
    await t.dev.start();
    await waitFor(() => t.dev.state === "failed", "the exit to be noticed");
    expect(t.dev.detail).toBe(`"node -e 0" finished without starting a server. A preview needs a command that keeps running.`);

    // A script that starts something in the background and ends: the leftover is not left running.
    const u = make({ command: "node parent.js", env: { LEAVE: "1" } });
    await u.dev.start();
    await waitFor(() => u.dev.state === "failed", "the exit to be noticed");
    expect(u.dev.detail).toContain("finished without starting a server");
    const inner = await u.read("inner.pid");
    if (!WINDOWS) await waitFor(() => !alive(inner), "the background server to be stopped");
  });

  it("says what is missing when the program is not installed", async () => {
    const t = make({ command: "codecork-no-such-program serve --port $PORT" });
    await t.dev.start();
    await waitFor(() => t.dev.state === "failed", "the failure");
    expect(t.dev.detail).toMatch(/codecork-no-such-program.*(not found|not recognized)/i);
    expect(t.logs.join("") + t.dev.detail).toContain("codecork-no-such-program");
  });

  it("reports a command that dies with the line that says why", async () => {
    const t = make({ command: "node boom.js" }, { "boom.js": `console.log("starting up"); console.error("Traceback (most recent call last):\\n  ModuleNotFoundError: No module named 'flask'"); process.exit(1);` });
    await t.dev.start();
    await waitFor(() => t.dev.state === "failed", "the crash");
    expect(t.dev.detail).toBe("The preview stopped: ModuleNotFoundError: No module named 'flask'");
  });

  it("gives up after a while with advice, when nothing the command opened answers", async () => {
    const t = make({ command: "node -e setInterval(Object,1000)" }, {}, 3400);
    await t.dev.start();
    expect(t.dev.state).toBe("failed");
    expect(t.dev.detail).toBe(`No server was found within 3 seconds. If "node -e setInterval(Object,1000)" does start one, set its address in Run settings; the log shows what it printed.`);
    // It is still running, so that the user can read its log; stop() ends it.
    await t.dev.stop();
    expect(t.dev.state).toBe("stopped");
  });

  it("looks only where the user said the server answers", async () => {
    const port = await freePort();
    // The server takes a port of its own choosing and says so; the setting says otherwise, and the setting wins.
    const t = make({ command: `node server.js ${port}`, url: `http://localhost:${port}/app`, env: { SAY: "url" } });
    await t.dev.start();
    expect(t.dev.state).toBe("ready");
    expect(t.dev.url).toBe(`http://localhost:${port}`);

    const wrong = await freePort();
    const u = make({ command: "node server.js 0", url: `http://localhost:${wrong}`, env: { SAY: "url" } }, {}, 1200);
    await u.dev.start();
    expect(u.dev.state).toBe("failed");
    expect(u.dev.detail).toBe(`Nothing answered at http://localhost:${wrong} within a second. Check the address in Run settings, and the log for what the command printed.`);
  });

  it("runs the install when what it would make is missing, once, and again only when asked", async () => {
    const install = `node -e "require('fs').mkdirSync('deps');require('fs').appendFileSync('installs','x');console.log('installed things')"`;
    const t = make({ command: "node server.js $PORT", install, installIf: ["deps"] });
    await t.dev.start();
    expect(t.states.map((s) => s[0])).toEqual(["installing", "starting", "ready"]);
    expect(t.installed).toEqual([install]);
    expect(t.logs.join("")).toContain("installed things");
    await t.dev.restart();
    expect(fs.readFileSync(path.join(t.root, "installs"), "utf8")).toBe("x");
    fs.rmSync(path.join(t.root, "deps"), { recursive: true });
    fs.mkdirSync(path.join(t.root, "deps-renamed"));
    await t.dev.reinstall();
    expect(t.dev.state).toBe("ready");
    expect(fs.readFileSync(path.join(t.root, "installs"), "utf8")).toBe("xx");
    expect(t.installed).toHaveLength(2);
  });

  it("goes by whether the install has run before, when it leaves nothing to check for", async () => {
    const install = `node -e "require('fs').appendFileSync('installs','x')"`;
    const t = make({ command: "node server.js $PORT", install, installed: true });
    await t.dev.start();
    expect(t.states.map((s) => s[0])).toEqual(["starting", "ready"]);
    expect(fs.existsSync(path.join(t.root, "installs"))).toBe(false);

    const u = make({ command: "node server.js $PORT", install });
    await u.dev.start();
    expect(u.states.map((s) => s[0])).toEqual(["installing", "starting", "ready"]);
    expect(u.installed).toEqual([install]);
  });

  it("does not start the command when the install fails, and says which line said why", async () => {
    const t = make({ command: "node server.js $PORT", install: "node bad.js", installIf: ["deps"] }, { "bad.js": `console.log("Collecting things"); console.error("ERROR: Could not find a version that satisfies the requirement nope"); process.exit(1);` });
    await t.dev.start();
    expect(t.dev.state).toBe("failed");
    expect(t.dev.detail).toBe("node bad.js failed: ERROR: Could not find a version that satisfies the requirement nope");
    expect(fs.existsSync(path.join(t.root, "server.pid"))).toBe(false);
    expect(t.installed).toEqual([]);
  });

  it("serves a folder of plain files itself, with nothing started", async () => {
    const t = make({ kind: "static", command: "" }, { "index.html": "<h1>Plain</h1>", "sub/page.html": "<p>Sub</p>" });
    await t.dev.start();
    expect(t.states.map((s) => s[0])).toEqual(["starting", "ready"]);
    expect(await (await fetch(t.dev.url)).text()).toContain(`<h1 data-src="index.html:1:1">Plain</h1>`);
    const url = t.dev.url;
    await t.dev.stop();
    expect(await listening(url)).toBe(false);
    // And a sub-folder alone, when the setting names one.
    const u = make({ kind: "static", command: "", cwd: "sub" }, { "index.html": "<h1>Plain</h1>", "sub/index.html": "<p>Sub</p>" });
    await u.dev.start();
    expect(await (await fetch(u.dev.url)).text()).toContain("Sub</p>");
    expect((await fetch(`${u.dev.url}/../index.html`)).status).not.toBe(500);
  });

  it("says what is wrong with a setting that cannot be run at all", async () => {
    const t = make({ command: "node server.js $PORT", cwd: "not-here" });
    await t.dev.start();
    expect(t.dev.detail).toBe("The folder to run in is not there: not-here");

    // Nothing set and nothing found: an empty folder.
    const dev = new DevServer({ root: tmp("codecork-empty-"), log: () => undefined });
    servers.push(dev);
    await dev.start();
    expect(dev.state).toBe("failed");
    expect(dev.detail).toBe("There is nothing to run here. Set a run command to see a preview.");
  });

  it("with no setting, runs what detection proposes for the folder", async () => {
    const root = makeProject({ "index.html": "<h1>Found</h1>" });
    const dev = new DevServer({ root, log: () => undefined });
    servers.push(dev);
    await dev.start();
    expect(dev.state).toBe("ready");
    expect(await (await fetch(dev.url)).text()).toContain("Found</h1>");
  });

  it("leaves nothing running after many quick starts and stops", async () => {
    const t = make({ command: "node parent.js" });
    const seen = new Set<number>();
    const note = (): void => {
      for (const name of ["parent.pid", "inner.pid"]) {
        // Whatever is there at this moment: 0 when nothing has been written yet.
        const pid = t.peek(name);
        if (pid) seen.add(pid);
      }
    };
    for (let i = 0; i < 5; i++) {
      const starting = t.dev.start();
      await sleep(120 + i * 90);
      note();
      await t.dev.stop();
      await starting;
      note();
    }
    await sleep(300);
    note();
    expect(t.dev.state).toBe("stopped");
    expect(seen.size).toBeGreaterThan(0);
    await waitFor(() => [...seen].every((pid) => !alive(pid)), "every process to be gone");
  }, 20_000);
});

describe("announcedUrls", () => {
  it("reads the addresses and ports that servers of many kinds print", () => {
    const said = (text: string): string[] => announcedUrls(text);
    expect(said("  ➜  Local:   http://localhost:5173/")).toEqual(["http://localhost:5173"]);
    expect(said("Starting development server at http://127.0.0.1:8000/")).toEqual(["http://localhost:8000"]);
    expect(said(" * Running on http://127.0.0.1:5000")).toEqual(["http://localhost:5000"]);
    expect(said("INFO:     Uvicorn running on http://0.0.0.0:8000 (Press CTRL+C to quit)")).toEqual(["http://localhost:8000"]);
    expect(said("* Listening on http://[::1]:3000")).toEqual(["http://localhost:3000"]);
    expect(said("Tomcat started on port 8080 (http) with context path '/'")).toEqual(["http://localhost:8080"]);
    expect(said("[info] Running DemoWeb.Endpoint with Bandit 1.5 at 127.0.0.1:4000 (http)")).toEqual(["http://localhost:4000"]);
    expect(said("Now listening on: http://localhost:5099")).toEqual(["http://localhost:5099"]);
    expect(said("Web Server is available at http://localhost:1313/ (bind address 127.0.0.1)")).toEqual(["http://localhost:1313"]);
    expect(said("Server listening on port 3001")).toEqual(["http://localhost:3001"]);
    expect(said("PHP 8.3 Development Server (http://localhost:8123) started")).toEqual(["http://localhost:8123"]);
    // In the order named, each once; an address spelled out comes before a port mentioned in passing.
    expect(said("server started on port 9000\nproxy http://localhost:4000 and http://localhost:5173/ and http://localhost:4000")).toEqual(["http://localhost:4000", "http://localhost:5173", "http://localhost:9000"]);
  });

  it("ignores other machines, numbers that are not ports, and talk that only sounds like a server", () => {
    expect(announcedUrls("see https://example.com:8080/docs and http://192.168.1.4:3000")).toEqual([]);
    expect(announcedUrls("http://localhost:99999")).toEqual([]);
    expect(announcedUrls("compiled 3000 modules in 12 ms")).toEqual([]);
    expect(announcedUrls("")).toEqual([]);
  });
});
