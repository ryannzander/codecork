/**
 * Detection and the preview server against real toolchains: a tiny real project per stack, found by the same
 * rules as any folder, started with the real tool, fetched over HTTP, and stopped with nothing left running.
 *
 * Each case runs only where its tool is installed and is skipped elsewhere; nothing is downloaded. The projects
 * use the standard library of their language alone, so no package registry is needed.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { whichWindows } from "../../src/core/command";
import { DevServer } from "../../src/core/devServer";
import { listening } from "../../src/core/net";
import { folderProbe } from "../../src/core/probe";
import { detect } from "../../src/core/stacks";

// The other suites put stand-ins for npm and friends first on PATH and point HOME at a temp folder. Here the
// real ones are wanted, with the real home their caches live in.
const FAKES = path.resolve(__dirname, "../fixtures/bin");
const PATH_KEY = Object.keys(process.env).find((k) => k.toLowerCase() === "path") ?? "PATH";
const REAL_PATH = (process.env[PATH_KEY] ?? "").split(path.delimiter).filter((p) => p && path.resolve(p) !== FAKES).join(path.delimiter);
const REAL_HOME = os.userInfo().homedir;
const ENV: Record<string, string> = { [PATH_KEY]: REAL_PATH, HOME: REAL_HOME, USERPROFILE: REAL_HOME };

function installed(tool: string): boolean {
  if (process.platform === "win32") return whichWindows(tool, { ...process.env, [PATH_KEY]: REAL_PATH }, process.cwd()) !== null;
  return REAL_PATH.split(path.delimiter).some((dir) => {
    try {
      fs.accessSync(path.join(dir, tool), fs.constants.X_OK);
      return true;
    } catch {
      return false;
    }
  });
}

const made: string[] = [];
afterAll(() => {
  for (const dir of made) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
});

function project(files: Record<string, string>): string {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "codecork-real-")));
  made.push(root);
  for (const [rel, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), text);
  }
  return root;
}

/** Linux: the processes whose working folder is inside `root`. Elsewhere: none can be listed this way. */
function runningIn(root: string): number[] {
  const out: number[] = [];
  let names: string[] = [];
  try {
    names = fs.readdirSync("/proc");
  } catch {
    return out;
  }
  for (const name of names) {
    if (!/^\d+$/.test(name)) continue;
    try {
      const cwd = fs.readlinkSync(`/proc/${name}/cwd`);
      const state = fs.readFileSync(`/proc/${name}/stat`, "utf8");
      const zombie = state.slice(state.lastIndexOf(")") + 2, state.lastIndexOf(")") + 3) === "Z";
      if (!zombie && (cwd === root || cwd.startsWith(root + path.sep))) out.push(Number(name));
    } catch {
      /* gone, or not ours to look at */
    }
  }
  return out;
}

const NODE_SERVER = `require("http").createServer((req, res) => res.end("hello from node")).listen(Number(process.env.PORT), "127.0.0.1");\n`;
const NODE_PKG = JSON.stringify({ name: "real", private: true, scripts: { dev: "node server.js" } });
const GO_MAIN = `package main

import (
	"fmt"
	"net/http"
	"os"
)

func main() {
	http.HandleFunc("/", func(w http.ResponseWriter, r *http.Request) { fmt.Fprint(w, "hello from go") })
	http.ListenAndServe("127.0.0.1:"+os.Getenv("PORT"), nil)
}
`;
const RUST_MAIN = `use std::io::{Read, Write};
use std::net::TcpListener;

fn main() {
    let port = std::env::var("PORT").unwrap_or_else(|_| "8080".into());
    let listener = TcpListener::bind(format!("127.0.0.1:{port}")).unwrap();
    println!("listening on http://127.0.0.1:{port}");
    for stream in listener.incoming() {
        let mut stream = stream.unwrap();
        let mut buf = [0u8; 2048];
        let _ = stream.read(&mut buf);
        let body = "hello from rust";
        let _ = write!(stream, "HTTP/1.1 200 OK\\r\\ncontent-type: text/html\\r\\ncontent-length: {}\\r\\nconnection: close\\r\\n\\r\\n{}", body.len(), body);
    }
}
`;

interface Case {
  name: string;
  needs: string[];
  files: Record<string, string>;
  /** What detection is expected to propose. */
  command: string | RegExp;
  label: RegExp;
  /** Found, but only offered as a choice: detection cannot tell that it serves pages. */
  offered?: boolean;
  /** Something the page it serves contains. */
  body: string;
}

const CASES: Case[] = [
  { name: "a Node project started by its dev script (npm)", needs: ["node", "npm"], files: { "package.json": NODE_PKG, "server.js": NODE_SERVER }, command: "npm run dev", label: /Node/, body: "hello from node" },
  { name: "the same with pnpm, going by its lock file", needs: ["node", "pnpm"], files: { "package.json": NODE_PKG, "server.js": NODE_SERVER, "pnpm-lock.yaml": "lockfileVersion: '9.0'\n" }, command: /^pnpm (run )?dev$/, label: /Node/, body: "hello from node" },
  { name: "the same with yarn", needs: ["node", "yarn"], files: { "package.json": NODE_PKG, "server.js": NODE_SERVER, "yarn.lock": "# yarn lockfile v1\n" }, command: /^yarn (run )?dev$/, label: /Node/, body: "hello from node" },
  { name: "the same with bun", needs: ["bun"], files: { "package.json": NODE_PKG, "server.js": NODE_SERVER, "bun.lock": "{}\n" }, command: /^bun run dev$/, label: /Node/, body: "hello from node" },
  { name: "a Go web server", needs: ["go"], files: { "go.mod": "module example.com/real\n\ngo 1.21\n", "main.go": GO_MAIN }, command: "go run .", label: /Go/, body: "hello from go" },
  { name: "a Rust program that turns out to serve a page (offered, not proposed: nothing says it is a web server)", offered: true, needs: ["cargo"], files: { "Cargo.toml": `[package]\nname = "real"\nversion = "0.1.0"\nedition = "2021"\n`, "src/main.rs": RUST_MAIN }, command: "cargo run", label: /Rust/, body: "hello from rust" },
  { name: "plain PHP", needs: ["php"], files: { "index.php": `<?php echo "hello from " . "php";\n` }, command: /^php -S 127\.0\.0\.1:\$PORT/, label: /PHP/, body: "hello from php" },
  { name: "a Procfile's web line", needs: ["python3"], files: { Procfile: "web: python3 -m http.server $PORT --bind 127.0.0.1\n", "notes.txt": "hello from a procfile" }, command: "python3 -m http.server $PORT --bind 127.0.0.1", label: /Procfile/, body: "notes.txt" },
  { name: "a Makefile's dev target", needs: ["make", "python3"], files: { Makefile: "dev:\n\tpython3 -m http.server $(PORT) --bind 127.0.0.1\n", "notes.txt": "hello from make" }, command: "make dev", label: /Make/, body: "notes.txt" },
];

// These have only ever been run on Linux. Elsewhere they are opt-in, so an untried combination of tool and
// system cannot fail a build that has nothing to do with it: set CODECORK_REAL_STACKS=1 to try them.
const HERE = process.platform === "linux" || process.env.CODECORK_REAL_STACKS === "1";

describe.skipIf(!HERE)("real toolchains, where they are installed", () => {
  const servers: DevServer[] = [];
  afterEach(async () => {
    await Promise.all(servers.splice(0).map((s) => s.stop()));
  });

  for (const c of CASES) {
    const missing = c.needs.filter((tool) => !installed(tool));
    it.skipIf(missing.length > 0)(
      `${c.name}${missing.length ? ` (not installed: ${missing.join(", ")})` : ""}`,
      async () => {
        const root = project(c.files);
        const found = detect(folderProbe(root));
        const plan = c.offered ? (found.plans.find((p) => p.offered && p.command === c.command) ?? null) : found.best;
        if (c.offered) expect(found.best).toBeNull();
        expect(plan, "something to run was found").not.toBeNull();
        if (typeof c.command === "string") expect(plan!.command).toBe(c.command);
        else expect(plan!.command).toMatch(c.command);
        expect(plan!.label).toMatch(c.label);

        const output: string[] = [];
        const dev = new DevServer({
          root,
          log: () => undefined,
          bootTimeout: 150_000,
          run: { kind: "command", command: plan!.command, cwd: path.resolve(root, plan!.cwd), install: plan!.install, installIf: plan!.installIf, port: plan!.port, env: { ...plan!.env, ...ENV } },
        });
        dev.on("log", (text) => output.push(text));
        servers.push(dev);
        await dev.start();
        expect(dev.state, `${dev.detail ?? ""}\n${output.join("").slice(-1500)}`).toBe("ready");
        const res = await fetch(dev.url);
        expect(res.status).toBe(200);
        expect(await res.text()).toContain(c.body);

        // Stopping it stops all of it: the tool, and whatever the tool started to do the serving.
        const url = dev.url;
        await dev.stop();
        expect(await listening(url)).toBe(false);
        const started = Date.now();
        while (runningIn(root).length && Date.now() - started < 3000) await new Promise((r) => setTimeout(r, 50));
        expect(runningIn(root)).toEqual([]);
      },
      180_000,
    );
  }
});
