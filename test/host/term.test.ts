/**
 * The terminal service with real shells on real pseudo-terminals. The App is
 * the real one without a window, and every call goes through `app.call`, the
 * way the terminal pane makes it. What is checked from outside the service is
 * what matters to the person at the keyboard: what the shell printed, and
 * which processes are still there afterwards.
 */
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { termService, type TermAttach, type TermInfo, type TermOpenRequest, type TermPush } from "../../src/host/services/term";
import { makeProject, sleep, tmp, waitFor, WINDOWS } from "../fixtures/harness";
import { TestHost } from "../fixtures/host";

// The shell of whoever runs the tests, and whatever it prints when it starts, must not decide whether these pass.
// On a Mac /bin/sh is a small launcher for another shell, which then runs under a name of its own; the tab's title
// goes by that name, so there the tests use a shell that is what it is called.
const SHELL = process.platform === "darwin" ? "/bin/bash" : "/bin/sh";
process.env.SHELL = SHELL;

/** The terminal's native module is an optional dependency: a machine without a build of it has no terminal to test. */
const HAS_PTY = ((): boolean => {
  try {
    require("@lydell/node-pty");
    return true;
  } catch {
    return false;
  }
})();

/** Real shells on real pseudo-terminals: not on Windows, where both work differently, and not without the module. */
const RUNS = !WINDOWS && HAS_PTY;

// The service's own limits (it does not export them): how far it sends ahead of the window, its largest message, and the most output it keeps.
const WINDOW = 384 * 1024;
const PUSH_MAX = 64 * 1024;
const KEPT = (256 + 64) * 1024;
const MAX_TERMINALS = 12;

/** Part of every `sleep` started here, so they can be told from anyone else's. */
const TAG = String(process.pid);

interface Proc {
  pid: number;
  ppid: number;
  tty: string;
  /** Exited, but not collected by its parent yet. */
  zombie: boolean;
  args: string;
}

function procs(): Proc[] {
  const table = execFileSync("ps", ["-A", "-o", "pid=,ppid=,tty=,stat=,args="], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  return table.split("\n").flatMap((line) => {
    const m = /^\s*(\d+)\s+(\d+)\s+(\S+)\s+(\S+)\s*(.*)$/.exec(line);
    return m ? [{ pid: Number(m[1]), ppid: Number(m[2]), tty: m[3]!, zombie: m[4]!.startsWith("Z"), args: m[5]! }] : [];
  });
}

/** The terminal the tests themselves were started from, if any: children that are not on a pty of their own share it. */
const OWN_TTY = (RUNS && procs().find((p) => p.pid === process.pid)?.tty) || "?";
const onItsOwnTty = (p: Proc): boolean => p.tty !== "?" && p.tty !== "??" && p.tty !== OWN_TTY;

/** The shells this process has running on pseudo-terminals. */
const shells = (all = procs()): Proc[] => all.filter((p) => p.ppid === process.pid && !p.zombie && onItsOwnTty(p));
/** The same, and children that have exited without being collected: either is a leak once its terminal has closed. */
const leftovers = (all = procs()): Proc[] => all.filter((p) => p.ppid === process.pid && (p.zombie || onItsOwnTty(p)));
/** The `sleep`s started from the terminals here that are still running. */
const sleepers = (all = procs()): Proc[] => all.filter((p) => !p.zombie && /^sleep \d+\.\d+$/.test(p.args) && p.args.endsWith(`.${TAG}`));

type Pushed<N extends TermPush["name"]> = Extract<TermPush, { name: N }>["data"];

/** What a failed call said, or "no error". */
const failure = (call: Promise<unknown>): Promise<string> =>
  call.then(
    () => "no error",
    (err: Error) => err.message,
  );

const rigs: Rig[] = [];

/** The app with the terminal service, a project on disk, and what the service has pushed to the window. */
class Rig {
  private constructor(
    readonly host: TestHost,
    readonly root: string,
  ) {}

  static async start(opts: { project?: boolean } = {}): Promise<Rig> {
    const host = await TestHost.start();
    host.app.register("term", termService(host.app));
    const rig = new Rig(host, makeProject({ "src/a.ts": "export {};\n" }));
    rigs.push(rig);
    if (opts.project !== false) await host.open(rig.root);
    return rig;
  }

  call<T = void>(method: string, ...args: unknown[]): Promise<T> {
    return this.host.raw("term", method, args) as Promise<T>;
  }

  open(id: string, extra: Partial<TermOpenRequest> = {}): Promise<TermAttach> {
    return this.call<TermAttach>("open", { id, cols: 80, rows: 24, ...extra });
  }

  list(): Promise<TermInfo[]> {
    return this.call<TermInfo[]>("list");
  }

  /** Types a line and presses Enter. */
  type(sid: string, line: string): Promise<void> {
    return this.call("write", sid, `${line}\r`);
  }

  pushed<N extends TermPush["name"]>(name: N, sid?: string): Pushed<N>[] {
    return (this.host.pushes("term", name) as Pushed<N>[]).filter((p) => !sid || p.sid === sid);
  }

  /** Everything a terminal has sent to the window. */
  out(sid: string): string {
    return this.pushed("data", sid)
      .map((p) => p.data)
      .join("");
  }

  /**
   * Waits for the shell to print something. Commands here print the result of a sum ("ok-$((1+1))" for "ok-2"),
   * so that what is waited for can only be the command's output, never the echo of it being typed.
   */
  printed(sid: string, text: string, timeout?: number): Promise<string> {
    return waitFor(() => (this.out(sid).includes(text) ? this.out(sid) : undefined), `the terminal to print ${JSON.stringify(text)}`, timeout);
  }

  setShell(shell: string): void {
    this.host.app.settings.update({ shell });
  }

  async closeAll(): Promise<void> {
    for (const t of await this.list()) await this.call("close", t.sid);
  }
}

/** Processes take a moment to go after their terminal has closed: one that ignores the hangup is killed 300 ms later. */
const nothingLeft = async (): Promise<void> => {
  let left: Proc[] = [];
  try {
    await waitFor(() => {
      const all = procs();
      left = [...leftovers(all), ...sleepers(all)];
      return left.length === 0;
    }, "the closed terminals' processes to go");
  } catch (err) {
    // Say what is still there, then clear it away so the tests that follow are judged on their own.
    const seen = left.map((p) => `${p.pid} ppid=${p.ppid} tty=${p.tty}${p.zombie ? " zombie" : ""} ${p.args}`).join("\n  ");
    for (const p of left) {
      try {
        process.kill(p.pid, "SIGKILL");
      } catch {
        /* gone since */
      }
    }
    throw new Error(`${(err as Error).message}:\n  ${seen}`);
  }
};

afterAll(async () => {
  if (!RUNS) return;
  await Promise.all(rigs.map((r) => r.host.stop()));
  // Whatever a failed test left running must not outlive the file.
  for (const p of sleepers()) {
    try {
      process.kill(p.pid, "SIGKILL");
    } catch {
      /* gone by itself */
    }
  }
});

describe.skipIf(!RUNS)("the terminal", () => {
  let rig: Rig;
  beforeAll(async () => {
    rig = await Rig.start();
  });
  afterEach(async () => {
    // Every test starts with no terminal open and no process left from the one before.
    rig.setShell("");
    await rig.closeAll();
    await nothingLeft();
  });

  it("needs an open project", async () => {
    const home = await Rig.start({ project: false });
    expect(await failure(home.open("1"))).toBe("No project is open");
    expect(await home.list()).toEqual([]);
    await home.host.stop();
  });

  it("refuses a name that could not be a terminal tab's", async () => {
    for (const bad of [null, undefined, {}, { id: 5 }, { id: "" }, { id: "../x" }, { id: "a b" }, { id: "x".repeat(41) }]) {
      expect(await failure(rig.call("open", bad)), JSON.stringify(bad)).toBe("That is not a terminal");
    }
    expect(await rig.list()).toEqual([]);
    expect(shells()).toEqual([]);
  });

  it("starts a shell in the project folder, with a terminal's environment and none of the app's own", async () => {
    // What the app is started with when it runs inside Electron, or from a terminal of its own.
    const mine = { ELECTRON_RUN_AS_NODE: "1", CODECORK_TERM_TEST: "1", TMUX: "/tmp/tmux-test", NODE_OPTIONS: `--require ${path.join(rig.host.dist, "stamp", "preload.cjs")}` };
    const before = Object.fromEntries(Object.keys(mine).map((k) => [k, process.env[k]]));
    Object.assign(process.env, mine);
    let a: TermAttach;
    try {
      // Sizes far outside what a screen can be are brought back in range: 500 columns, 1 row.
      a = await rig.open("1", { cols: 1e9, rows: -5 });
    } finally {
      for (const [k, v] of Object.entries(before)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
    expect(a).toMatchObject({ id: "1", created: true, reset: true, running: true, busy: false, title: "" });
    expect(typeof a.sid).toBe("string");
    expect(a.offset).toBe(a.replay.length);
    await rig.type(
      a.sid,
      "echo size=$(stty size) term=$TERM/$COLORTERM/$TERM_PROGRAM/$TERM_PROGRAM_VERSION dir=$(pwd -P) e=${ELECTRON_RUN_AS_NODE-unset} c=${CODECORK_TERM_TEST-unset} t=${TMUX-unset} n=${NODE_OPTIONS-unset} end=$((1+1))",
    );
    const text = await rig.printed(a.sid, "end=2");
    expect(text).toContain("size=1 500 ");
    expect(text).toContain(" term=xterm-256color/truecolor/CodeCork/0.0.0-test ");
    expect(text).toContain(` dir=${rig.root} `);
    expect(text).toContain(" e=unset c=unset t=unset n=unset end=2");
    expect(await rig.list()).toEqual([{ sid: a.sid, id: "1", title: "", busy: false, running: true }]);
    expect(shells().length).toBe(1);
  });

  it("refuses input that is not text, is too long, or is for a terminal that is gone", async () => {
    const a = await rig.open("1");
    expect(await failure(rig.call("write", a.sid, 5))).toBe("Nothing to type");
    expect(await failure(rig.call("write", a.sid, "x".repeat(1024 * 1024 + 1)))).toMatch(/too much/);
    const gone: [method: string, ...args: unknown[]][] = [
      ["write", "nope", "x"],
      ["write", 7, "x"],
      ["resize", "nope", 80, 24],
      ["restart", "nope", 80, 24],
      ["clear", "nope"],
    ];
    for (const [method, ...args] of gone) expect(await failure(rig.call(method, ...args)), method).toBe("That terminal has closed");
    // These two are sent without waiting for an answer, so they never complain.
    expect(await failure(rig.call("ack", "nope", 5))).toBe("no error");
    expect(await failure(rig.call("close", "nope"))).toBe("no error");
    expect(await failure(rig.call("write", a.sid, ""))).toBe("no error");
    // The shell took no harm.
    await rig.type(a.sid, "echo fine-$((1+1))");
    await rig.printed(a.sid, "fine-2");
  });

  it("resizes, and ignores sizes and acknowledgements that make no sense", async () => {
    const a = await rig.open("1");
    await rig.call("resize", a.sid, "abc", NaN);
    await rig.call("ack", a.sid, "x");
    await rig.call("ack", a.sid, 1e12);
    await rig.call("ack", a.sid, -1);
    await rig.type(a.sid, "echo first=$(stty size)=$((1+1))");
    await rig.printed(a.sid, "first=24 80=2");
    await rig.call("resize", a.sid, 100, 30);
    await rig.type(a.sid, "echo second=$(stty size)=$((1+1))");
    await rig.printed(a.sid, "second=30 100=2");
  });

  it("names the tab after the folder the shell is in and the program it runs", async () => {
    const a = await rig.open("1");
    const last = (): Pushed<"title"> | undefined => rig.pushed("title", a.sid).at(-1);
    await rig.type(a.sid, "cd src");
    // Where another program's shell is can only be asked on Linux.
    if (process.platform === "linux") await waitFor(() => last()?.title === "src" && !last()?.busy, "the title to follow the folder");
    await rig.type(a.sid, `cd ..; sleep 30.${TAG}`);
    await waitFor(() => sleepers().length === 1, "sleep to start");
    // The title is looked at a moment after output arrives. A key typed now that the program is known to be running
    // gives it that output (the terminal echoes it), however long the shell took to start the program.
    await rig.call("write", a.sid, " ");
    await waitFor(() => last()?.title === "sleep" && last()?.busy, "the title to follow the program");
    expect(await rig.list()).toEqual([{ sid: a.sid, id: "1", title: "sleep", busy: true, running: true }]);
    await rig.call("write", a.sid, "\x03");
    await waitFor(() => last()?.title === "" && !last()?.busy, "the title to go back to plain");
    expect(sleepers()).toEqual([]);
  });

  it("attaches to a running terminal again with everything, or with only what is new", async () => {
    const a = await rig.open("1");
    await rig.type(a.sid, "echo early-$((1+1))");
    await rig.printed(a.sid, "early-2");

    // A reloaded window knows nothing: it gets the lot, and the terminal takes the window's size.
    const b = await rig.open("1", { cols: 100, rows: 30 });
    expect(b).toMatchObject({ sid: a.sid, created: false, reset: true, running: true });
    expect(b.replay).toContain("early-2");
    expect(b.offset).toBe(b.replay.length);
    expect(shells().length).toBe(1);

    await rig.type(a.sid, "echo delta=$(stty size)=$((40+2))");
    await rig.printed(a.sid, "delta=30 100=42");
    // A window that was only hidden says what it has, and gets what came after.
    const c = await rig.open("1", { cols: 100, rows: 30, sid: a.sid, have: b.offset });
    expect(c).toMatchObject({ sid: a.sid, created: false, reset: false });
    expect(c.replay).toContain("delta=30 100=42");
    expect(c.replay).not.toContain("early-2");
    expect(c.offset).toBe(b.offset + c.replay.length);
    // And again from there: at most the prompt that followed, never what it already has.
    const c2 = await rig.open("1", { cols: 100, rows: 30, sid: a.sid, have: c.offset });
    expect(c2.reset).toBe(false);
    expect(c2.replay).not.toContain("delta=");
    expect(c2.offset).toBe(c.offset + c2.replay.length);

    // What the window has is from some other shell, or is not a place in this one's output.
    for (const stale of [{ sid: "other", have: b.offset }, { sid: a.sid, have: c2.offset + 1_000_000 }, { sid: a.sid, have: -1 }, { sid: a.sid, have: "x" as unknown as number }, { sid: a.sid }]) {
      const d = await rig.open("1", { cols: 100, rows: 30, ...stale });
      expect(d.reset, JSON.stringify(stale)).toBe(true);
      expect(d.replay).toContain("early-2");
    }
  });

  it("holds a flood back until the window has caught up, and keeps only the recent part of it", async () => {
    const lines = 200_000;
    let flood = 0;
    for (let n = 1; n <= lines; n++) flood += String(n).length + 2;
    const marker = path.join(tmp("codecork-term-"), "flood-over");
    const a = await rig.open("1");

    let seen = rig.host.messages.length;
    let position = a.offset;
    /** Sent since the last acknowledgement. */
    let unacked = 0;
    let tail = "";
    const syncs: Pushed<"sync">[] = [];
    /** Reads what has been pushed since the last look, as the window would, checking that it joins on. */
    const take = (): void => {
      const batch = rig.host.messages.slice(seen);
      seen += batch.length;
      for (const m of batch) {
        if (m.type !== "push" || m.service !== "term") continue;
        const p = { name: m.name, data: m.data } as TermPush;
        if (p.data.sid !== a.sid) continue;
        if (p.name === "data") {
          expect(p.data.at).toBe(position);
          position += p.data.data.length;
          unacked += p.data.data.length;
          tail = (tail + p.data.data).slice(-200);
        } else if (p.name === "sync") {
          syncs.push(p.data);
          position = p.data.offset;
          unacked = 0;
          tail = p.data.replay.slice(-200);
        }
      }
    };

    // `touch` runs once `seq` has written its last line, which it can only do when the host has read nearly all of
    // it: the file is how the test knows the whole flood has gone through, with nothing acknowledged.
    await rig.type(a.sid, `seq 1 ${lines}; touch '${marker}'; echo done-$((6*7))`);
    await waitFor(() => fs.existsSync(marker), "the flood to pass", 15_000);
    await waitFor(() => {
      take();
      return unacked >= WINDOW;
    }, "the window to fill");
    expect(unacked).toBeLessThanOrEqual(WINDOW + PUSH_MAX);
    expect(unacked).toBeLessThan(flood / 2);
    expect(syncs).toEqual([]);

    // Now a window that draws and acknowledges. What it was owed next has long rolled out of the scrollback, so it
    // is told to start over from what is kept; after that the stream carries on without a gap.
    await waitFor(
      async () => {
        take();
        expect(unacked).toBeLessThanOrEqual(WINDOW + PUSH_MAX);
        await rig.call("ack", a.sid, position);
        unacked = 0;
        return tail.includes("done-42\r\n");
      },
      "the end of the flood",
      15_000,
    );
    expect(tail).toContain(`${lines - 1}\r\n${lines}\r\ndone-42\r\n`);
    expect(syncs.length).toBe(1);
    expect(syncs[0]!.replay.length).toBeLessThanOrEqual(KEPT + 200);
    expect(syncs[0]!.replay.length).toBeGreaterThan(200_000);
    // The kept part starts on a whole line, not in the middle of a number.
    expect(syncs[0]!.replay).toMatch(/^\d+\r\n\d+\r\n/);
    expect(position).toBeGreaterThan(flood);

    const again = await rig.open("1");
    expect(again.reset).toBe(true);
    expect(again.replay.length).toBeLessThanOrEqual(KEPT + 200);
    expect(again.replay.length).toBeGreaterThan(200_000);
    expect(again.replay).toMatch(/^\d+\r\n\d+\r\n/);
    expect(again.replay).toContain(`${lines}\r\ndone-42\r\n`);
    expect(again.offset).toBeGreaterThanOrEqual(position);
  });

  it("says so when the shell exits, and starts a fresh one on request", async () => {
    const a = await rig.open("1");
    await rig.type(a.sid, "exit 7");
    await waitFor(() => rig.pushed("exit", a.sid).length === 1, "the exit to be reported");
    const text = await rig.printed(a.sid, "press any key");
    expect(text).toContain("[process exited with code 7 — press any key to restart, or close the tab]");
    await waitFor(() => shells().length === 0, "the shell to be gone");

    // It is still a terminal: it can be attached to, and typing into it does nothing.
    const b = await rig.open("1", { cols: 100, rows: 30 });
    expect(b).toMatchObject({ sid: a.sid, created: false, running: false });
    expect(b.replay).toContain("exited with code 7");
    expect(await rig.list()).toMatchObject([{ sid: a.sid, running: false }]);
    await rig.call("write", a.sid, "ignored");
    await rig.call("resize", a.sid, 100, 30);

    await rig.call("restart", a.sid, 90, 20);
    await rig.type(a.sid, "echo back=$(stty size)=$((1+1))");
    await rig.printed(a.sid, "back=20 90=2");
    expect(await rig.list()).toMatchObject([{ sid: a.sid, id: "1", running: true }]);
    // Asked twice (two windows, or a key held down), it is still one shell.
    await rig.call("restart", a.sid, 90, 20);
    expect(shells().length).toBe(1);
    expect(rig.pushed("exit", a.sid).length).toBe(1);
  });

  it("forgets the output when the screen is cleared, but not the line being typed on", async () => {
    const a = await rig.open("1");
    await rig.type(a.sid, "echo gone-$((1+1))");
    await rig.printed(a.sid, "gone-2\r\n");
    const before = await rig.open("1");
    expect(before.replay).toContain("gone-2");

    await rig.call("clear", a.sid);
    const after = await rig.open("1");
    expect(after.reset).toBe(true);
    expect(after.replay).not.toContain("gone-2");
    expect(after.replay).not.toContain("\n");
    // Places in the output stay what they were: clearing forgets, it does not renumber.
    expect(after.offset).toBeGreaterThanOrEqual(before.offset);
    // A window that still has the old screen cannot be brought up to date from its old place.
    expect((await rig.open("1", { sid: a.sid, have: 0 })).reset).toBe(true);

    await rig.type(a.sid, "echo kept-$((1+1))");
    await rig.printed(a.sid, "kept-2");
    const later = await rig.open("1", { sid: a.sid, have: after.offset });
    expect(later.reset).toBe(false);
    expect(later.replay).toContain("kept-2");
    expect(later.offset).toBe(after.offset + later.replay.length);
  });

  it("ends everything started from a terminal when it is closed", async () => {
    const a = await rig.open("1");
    // A background job, one told to outlive the terminal, one that ignores being hung up on, and one in the foreground.
    await rig.type(a.sid, `sleep 301.${TAG} & nohup sleep 302.${TAG} >/dev/null 2>&1 & (trap '' HUP; sleep 303.${TAG}) & sleep 304.${TAG}`);
    await waitFor(() => sleepers().length === 4, "the four programs to start");
    await rig.call("close", a.sid);
    // Closing twice (the tab and its pane both say so) is not an error.
    await rig.call("close", a.sid);
    expect(await rig.list()).toEqual([]);
    expect(await failure(rig.call("write", a.sid, "x"))).toBe("That terminal has closed");
    await waitFor(() => sleepers().length === 0, "everything started from the terminal to end");
    await waitFor(() => leftovers().length === 0, "the shell to be collected");
    // The tab's name is free again, for a new shell.
    const b = await rig.open("1");
    expect(b.created).toBe(true);
    expect(b.sid).not.toBe(a.sid);
    expect(b.replay).toBe("");
  });

  it(`stops at ${MAX_TERMINALS} terminals in a project`, async () => {
    const sids: string[] = [];
    for (let i = 0; i < MAX_TERMINALS; i++) {
      const t = await rig.open(`c${i}`);
      expect(t.created).toBe(true);
      sids.push(t.sid);
    }
    expect(new Set(sids).size).toBe(MAX_TERMINALS);
    expect(await failure(rig.open("one-more"))).toBe(`This project already has ${MAX_TERMINALS} terminals. Close one to open another.`);
    expect(shells().length).toBe(MAX_TERMINALS);
    expect((await rig.list()).map((t) => t.id)).toEqual(sids.map((_, i) => `c${i}`));
    // Attaching to one that exists is not opening another.
    expect((await rig.open("c3")).sid).toBe(sids[3]);
    // One that has exited still counts, until its tab is closed.
    await rig.type(sids[0]!, "exit");
    await waitFor(() => rig.pushed("exit", sids[0]).length === 1, "the first shell to exit");
    expect(await failure(rig.open("one-more"))).toMatch(/already has 12 terminals/);
    await rig.call("close", sids[0]);
    expect((await rig.open("one-more")).created).toBe(true);
  });

  it("runs the shell named in Settings, with its arguments", async () => {
    // A shell of the test's own that leaves a mark, at a path with a space in it, as programs on a Mac tend to have.
    const mine = path.join(tmp("codecork-term-"), "my shell");
    fs.writeFileSync(mine, `#!/bin/sh\nMY_SHELL=mine\nexport MY_SHELL\nexec ${SHELL} "$@"\n`, { mode: 0o755 });
    rig.setShell(mine);
    const a = await rig.open("1");
    expect(a.replay).not.toContain("was not found");
    await rig.type(a.sid, "echo shell=${MY_SHELL-usual}=$((1+1))");
    await rig.printed(a.sid, "shell=mine=2");

    rig.setShell(`"${mine}" -c 'echo args-$((2+3)); exit 4'`);
    const b = await rig.open("2");
    await rig.printed(b.sid, "args-5");
    await rig.printed(b.sid, "[process exited with code 4 ");
  });

  it("falls back to the usual shell, and says so, when the one in Settings is missing", async () => {
    rig.setShell("codecork-no-such-shell --login");
    const a = await rig.open("1");
    expect(a).toMatchObject({ created: true, running: true });
    expect(a.replay).toContain(`["codecork-no-such-shell --login" was not found, so this is ${SHELL}. Change the shell in Settings.]`);
    await rig.type(a.sid, "echo usable-$((1+1))");
    await rig.printed(a.sid, "usable-2");
    // The note is part of the terminal's output like any other: it is there again after a reload.
    expect((await rig.open("1")).replay).toContain("was not found");
  });

  it("refuses to start in a project folder that has been deleted", async () => {
    const gone = await Rig.start();
    const a = await gone.open("1");
    await gone.type(a.sid, "exit");
    await waitFor(() => gone.pushed("exit", a.sid).length === 1, "the shell to exit");
    fs.renameSync(gone.root, `${gone.root}-moved`);
    try {
      expect(await failure(gone.open("2"))).toBe("The project folder is missing");
      expect(await failure(gone.call("restart", a.sid, 80, 24))).toBe("The project folder is missing");
    } finally {
      fs.renameSync(`${gone.root}-moved`, gone.root);
    }
    await gone.host.stop();
  });

  it("leaves no process, handle or listener behind after a hundred terminals", async () => {
    const hooks = (): number[] => ["session-closed", "project", "dispose"].map((h) => rig.host.app.hooks.listenerCount(h));
    const handles = (): unknown[] => (process as unknown as { _getActiveHandles(): unknown[] })._getActiveHandles();
    const hooksBefore = hooks();
    const handlesBefore = new Set(handles());
    /** What Node has open now that it did not have when the test began. */
    const opened = (): unknown[] => handles().filter((h) => !handlesBefore.has(h));
    // An open terminal holds its end of the pty open. Were that ever to stop showing here, the last check below would say nothing.
    const first = await rig.open("s");
    expect(opened().length).toBeGreaterThan(0);
    await rig.call("close", first.sid);
    // The pty module hands keystrokes to the terminal from a thread of its own. Closing a terminal while one is still
    // on its way makes the module log "Unhandled pty write error": the keystroke had nowhere left to go. That is
    // bound to happen here now and then and is kept out of the test's output; anything else logged as an error is not.
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
    let logged: unknown[] = [];
    try {
      for (let i = 0; i < 100; i++) {
        const t = await rig.open("s");
        expect(t.created).toBe(true);
        if (i % 3 === 0) await rig.type(t.sid, `echo hi; sleep 100.${TAG} &`);
        // Not a wait for anything: it lets some of the shells get as far as starting their job before they are closed,
        // so terminals are closed at every stage of starting up.
        if (i % 5 === 0) await sleep(30);
        await rig.call("close", t.sid);
      }
      expect(await rig.list()).toEqual([]);
      await nothingLeft();
      await waitFor(() => opened().length === 0, "the terminals' handles to close");
    } finally {
      logged = errors.mock.calls.map((call) => call[0]);
      errors.mockRestore();
    }
    expect(logged.filter((line) => line !== "Unhandled pty write error")).toEqual([]);
    expect(hooks()).toEqual(hooksBefore);
  });
});

describe.skipIf(!RUNS)("the terminals of a project that is left", () => {
  afterEach(nothingLeft);

  it("are closed when another project is opened", async () => {
    const rig = await Rig.start();
    const other = makeProject();
    const a = await rig.open("1");
    const b = await rig.open("2");
    await rig.type(a.sid, `(trap '' HUP; sleep 307.${TAG}) & sleep 308.${TAG}`);
    await waitFor(() => sleepers().length === 2, "the programs to start");

    await rig.host.open(other);
    await waitFor(() => rig.pushed("closed").length === 2, "the window to be told");
    expect(
      rig
        .pushed("closed")
        .map((p) => p.sid)
        .sort(),
    ).toEqual([a.sid, b.sid].sort());
    await nothingLeft();
    expect(await failure(rig.call("write", a.sid, "x"))).toBe("That terminal has closed");

    // The other project has terminals of its own, under the same names.
    expect(await rig.list()).toEqual([]);
    const c = await rig.open("1");
    expect(c.created).toBe(true);
    await rig.type(c.sid, "echo dir=$(pwd -P)=$((1+1))");
    await rig.printed(c.sid, `dir=${other}=2`);

    // Coming back, the first project's terminals are not: its tab gets a new shell.
    await rig.host.open(rig.root);
    await waitFor(() => rig.pushed("closed", c.sid).length === 1, "the second project's terminal to close");
    const d = await rig.open("1");
    expect(d.created).toBe(true);
    expect(d.replay).toBe("");
    expect(d.sid).not.toBe(a.sid);
    await rig.host.stop();
  });

  it("are closed when the project is closed", async () => {
    const rig = await Rig.start();
    const a = await rig.open("1");
    await rig.host.call("closeProject");
    await waitFor(() => rig.pushed("closed", a.sid).length === 1, "the window to be told");
    expect(await rig.list()).toEqual([]);
    expect(await failure(rig.open("1"))).toBe("No project is open");
    await rig.host.stop();
  });

  it("are ended before the app has finished quitting", async () => {
    const rig = await Rig.start();
    const a = await rig.open("1");
    await rig.open("2");
    await rig.type(a.sid, `(trap '' HUP; sleep 305.${TAG}) & sleep 306.${TAG}`);
    await waitFor(() => sleepers().length === 2, "the programs to start");

    const quitting = rig.host.app.dispose();
    // No `await` between asking and looking: a quitting app gets no more turns of its event loop to finish the job
    // in, so the programs must have been ended by the call itself. Looking takes a few tries only because a killed
    // process takes a moment to leave the process table.
    let left = sleepers();
    for (let i = 0; i < 50 && left.length; i++) left = sleepers();
    expect(left).toEqual([]);
    await quitting;
    await rig.host.stop();
    await waitFor(() => leftovers().length === 0, "the shells to be collected");
  });
});
