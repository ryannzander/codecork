/**
 * Shared by the unit and host tests: a sandboxed home folder, temp folders
 * that clean themselves up, the fake Claude CLI and its log, and an engine
 * (TaskManager + plain-files editor) with its journal captured.
 *
 * Importing this file moves HOME to a temp folder and puts a stub `npm` first
 * on PATH, so nothing a test does can touch the real ~/.codecork or ~/CodeCork
 * or reach the network through a package manager.
 */
import { ChildProcess, execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll } from "vitest";
import { FsEditor } from "../../src/core/fsEditor";
import type { ChatConfig, ChatRequest, Journal, Settings } from "../../src/core/tasks";
import { TaskManager } from "../../src/core/tasks";
import type { HostMessage } from "../../src/core/protocol";

/**
 * Signals asked of a child process that never started. Node would pass them on to whatever number its empty handle
 * holds, which can be any program on the machine, so here they are stopped and counted instead. Tests expect none.
 */
export const strayKills: string[] = [];
const realKill = ChildProcess.prototype.kill;
ChildProcess.prototype.kill = function (this: ChildProcess, signal?: NodeJS.Signals | number): boolean {
  if (this.pid === undefined) {
    strayKills.push(`${this.spawnfile} ${String(signal ?? "SIGTERM")}`);
    return false;
  }
  return realKill.call(this, signal);
};

/** The stand-in CLI. Windows can only start it through its .cmd shim, as it does the npm-installed real one. */
export const FAKE = path.resolve(__dirname, process.platform === "win32" ? "fake-claude.cmd" : "fake-claude");
export const WINDOWS = process.platform === "win32";
export const BIN = path.resolve(__dirname, "bin");

const made: string[] = [];

/** A fresh temp folder, removed when the test file is done. */
export function tmp(prefix = "codecork-test-"): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  made.push(dir);
  return dir;
}

export const HOME = tmp("codecork-home-");
process.env.HOME = HOME;
process.env.USERPROFILE = HOME;
if (!(process.env.PATH ?? "").startsWith(BIN)) process.env.PATH = `${BIN}${path.delimiter}${process.env.PATH ?? ""}`;
delete process.env.CODECORK_DEV;

afterAll(async () => {
  // Children that were told to stop may still be on their way out and writing.
  await sleep(20);
  for (const dir of made.splice(0)) await remove(dir);
});

/**
 * Removes a folder, waiting for it to be let go: on Windows a process that was just told to stop still holds its
 * working folder for a moment, and Node's own retry there does not wait for that.
 */
export async function remove(dir: string): Promise<void> {
  for (let tries = 0; ; tries++) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
      return;
    } catch (err) {
      if (tries >= 100 || !["EBUSY", "EPERM", "ENOTEMPTY"].includes((err as NodeJS.ErrnoException).code ?? "")) throw err;
      await sleep(100);
    }
  }
}

/** No lone surrogate halves: what `String.prototype.isWellFormed` answers, without needing the es2024 lib. */
export function wellFormedText(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = text.charCodeAt(i + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return false;
      i++;
    } else if (code >= 0xdc00 && code <= 0xdfff) return false;
  }
  return true;
}

export const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** Polls until `fn` returns something truthy, and returns it. */
export async function waitFor<T>(fn: () => T | undefined | null | false | Promise<T | undefined | null | false>, what = "condition", timeout = 8000): Promise<T> {
  const started = Date.now();
  for (;;) {
    const value = await fn();
    if (value) return value;
    if (Date.now() - started > timeout) throw new Error(`timed out waiting for ${what}`);
    await sleep(5);
  }
}

/** A prompt the fake CLI runs step by step. */
export function script(steps: unknown[]): string {
  return `FAKE:script ${JSON.stringify(steps)}`;
}

/** True while the process is still running. One that has exited but has not been collected by its parent yet counts as gone. */
export function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
  } catch {
    return false;
  }
  try {
    // Linux: the field after the command name is the state, and Z is a process that has already exited.
    const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
    return stat.slice(stat.lastIndexOf(")") + 2, stat.lastIndexOf(")") + 3) !== "Z";
  } catch {
    return true;
  }
}

export interface FakeRecord {
  pid: number;
  event: "start" | "user" | "exit";
  /** On a start: when the process wrote it, as `Date.now()` counts. */
  at?: number;
  args?: string[];
  cwd?: string;
  session?: string;
  model?: string;
  turn?: number;
  text?: string;
  images?: number;
  code?: number;
}

/** What the fake CLI processes started from this test file have logged. */
export class FakeLog {
  readonly file: string;

  constructor() {
    this.file = path.join(tmp("codecork-fakelog-"), "log.jsonl");
    process.env.FAKE_CLAUDE_LOG = this.file;
  }

  all(): FakeRecord[] {
    let text = "";
    try {
      text = fs.readFileSync(this.file, "utf8");
    } catch {
      return [];
    }
    return text
      .split("\n")
      .filter(Boolean)
      .map((l) => JSON.parse(l) as FakeRecord);
  }

  starts(): FakeRecord[] {
    return this.all().filter((r) => r.event === "start");
  }

  users(): FakeRecord[] {
    return this.all().filter((r) => r.event === "user");
  }

  pids(): number[] {
    return [...new Set(this.starts().map((r) => r.pid))];
  }

  /** The start record of the process that received the message containing `needle`. */
  procOf(needle: string): FakeRecord | undefined {
    const all = this.all();
    const at = all.findIndex((r) => r.event === "user" && r.text?.includes(needle));
    // The nearest start before the message: Windows hands a finished process's number to the next one.
    for (let i = at; i >= 0; i--) if (all[i]!.event === "start" && all[i]!.pid === all[at]!.pid) return all[i];
    return undefined;
  }

  /** The value following a flag in a process's arguments. */
  static flag(rec: FakeRecord | undefined, name: string): string | undefined {
    const args = rec?.args ?? [];
    const at = args.indexOf(name);
    return at >= 0 ? args[at + 1] : undefined;
  }

  clear(): void {
    fs.rmSync(this.file, { force: true });
  }

  /**
   * Resolves once every fake process that ever started has exited; fails naming the ones that have not.
   *
   * The system is asked whether a process with each number is running. On Windows that is not the whole answer:
   * a finished process's number is handed to the next process that starts, within seconds when many are
   * starting, and a long test file has started hundreds by the time it asks. So for one that still seems to be
   * there after a moment, the system is also asked when the process with that number was created: one created
   * after the fake CLI wrote its first line is some other program, not a fake CLI that stayed.
   */
  async gone(timeout = 8000): Promise<void> {
    const began = Date.now();
    let left: FakeRecord[] = [];
    const still = (): boolean => {
      // The newest start under each number: whichever process had it before is gone, or this one could not have it.
      const newest = new Map<number, FakeRecord>();
      for (const r of this.starts()) newest.set(r.pid, r);
      left = [...newest.values()].filter((r) => alive(r.pid));
      if (left.length && WINDOWS && Date.now() - began > 1000) {
        const created = createdAt();
        if (created) left = left.filter((r) => created.has(r.pid) && !(r.at !== undefined && created.get(r.pid)! > r.at));
      }
      return left.length > 0;
    };
    try {
      await waitFor(() => !still(), "fake CLI processes to exit", timeout);
    } catch {
      throw new Error(`timed out waiting for fake CLI processes to exit: ${left.map((r) => `${r.pid} in ${r.cwd}`).join(", ")}`);
    }
  }
}

/**
 * Windows only: when each running process was created, by process number, in milliseconds as `Date.now()` counts
 * them. Null when the system could not be asked, so the caller falls back on what it knew without it.
 */
function createdAt(): Map<number, number> | null {
  const ask = "Get-CimInstance Win32_Process -Property ProcessId,CreationDate | ForEach-Object { if ($_.CreationDate) { '{0} {1}' -f $_.ProcessId, ([DateTimeOffset]$_.CreationDate).ToUnixTimeMilliseconds() } }";
  try {
    // Encoded, so that no shell or argument quoting gets to reinterpret the command.
    const out = execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(ask, "utf16le").toString("base64")], { encoding: "utf8", timeout: 10_000, windowsHide: true, stdio: ["ignore", "pipe", "ignore"] });
    const found = new Map<number, number>();
    for (const line of out.split(/\r?\n/)) {
      const m = /^(\d+) (\d+)$/.exec(line.trim());
      if (m) found.set(Number(m[1]), Number(m[2]));
    }
    // Every Windows has processes: an empty answer is a failed question.
    return found.size ? found : null;
  } catch {
    return null;
  }
}

export const PAGE = `export default function Home() {
  return (
    <main className="p-6">
      <h1 className="text-4xl font-bold">Edit what you see</h1>
      <p className="mt-4">One</p>
      <p className="mt-4">Two</p>
    </main>
  );
}
`;

/** A small project on disk: app/page.tsx, package.json (no dev script), plus whatever is asked for. */
export function makeProject(files: Record<string, string> = {}, prefix = "codecork-proj-"): string {
  const root = tmp(prefix);
  const all: Record<string, string> = { "app/page.tsx": PAGE, "package.json": "{}\n", ...files };
  for (const [rel, text] of Object.entries(all)) {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), text);
  }
  return root;
}

export const BASE_SETTINGS: Settings = { claudeCommand: FAKE, quickModel: "haiku", fullModel: "sonnet", chatModel: "sonnet", quickCrop: false, modifier: "alt", subscriptionOnly: true };

export type J<T extends Journal["type"]> = Extract<Journal, { type: T }>;

/** The engine against the fake CLI, with everything it reports captured. */
export class Engine {
  readonly root: string;
  readonly editor: FsEditor;
  readonly tasks: TaskManager;
  readonly journal: Journal[] = [];
  readonly sent: HostMessage[] = [];
  readonly logs: string[] = [];
  settings: Settings;
  private seq = 0;

  constructor(settings: Partial<Settings> = {}, files: Record<string, string> = {}) {
    this.root = makeProject(files);
    this.settings = { ...BASE_SETTINGS, ...settings };
    this.editor = new FsEditor(this.root);
    this.tasks = new TaskManager({
      editor: this.editor,
      send: (m) => this.sent.push(m),
      log: (l) => this.logs.push(l),
      journal: (e) => this.journal.push(e),
      settings: () => this.settings,
      scratch: path.join(this.root, ".scratch"),
    });
  }

  static async start(settings: Partial<Settings> = {}, files: Record<string, string> = {}): Promise<Engine> {
    const engine = new Engine(settings, files);
    await engine.tasks.start();
    return engine;
  }

  read(file: string): string {
    return fs.readFileSync(path.join(this.root, file), "utf8");
  }

  exists(file: string): boolean {
    return fs.existsSync(path.join(this.root, file));
  }

  id(prefix = "t"): string {
    return `${prefix}${++this.seq}-${Math.random().toString(36).slice(2, 7)}`;
  }

  /** Everything journalled for one turn. */
  of(turn: string): Journal[] {
    return this.journal.filter((e) => e.turn === turn);
  }

  kind<T extends Journal["type"]>(turn: string, type: T): J<T>[] {
    return this.of(turn).filter((e): e is J<T> => e.type === type);
  }

  end(turn: string): J<"end"> | undefined {
    return this.kind(turn, "end")[0];
  }

  texts(turn: string): string[] {
    return this.kind(turn, "text").map((e) => e.text);
  }

  /** Sends scripted steps as one chat turn and waits for it to end. */
  async turn(chat: string, steps: unknown[], extra: Partial<ChatRequest> = {}): Promise<string> {
    const turn = extra.turn ?? this.id();
    await this.tasks.sendChat({ chat, text: script(steps), ...extra, turn });
    return turn;
  }

  /** Starts a turn without waiting for it. */
  begin(chat: string, steps: unknown[], extra: Partial<ChatRequest> = {}): { turn: string; done: Promise<void> } {
    const turn = extra.turn ?? this.id();
    const done = this.tasks.sendChat({ chat, text: script(steps), ...extra, turn });
    done.catch(() => undefined);
    return { turn, done };
  }

  /** Waits for the next permission question of a turn. */
  ask(turn: string, nth = 0): Promise<J<"ask">> {
    return waitFor(() => this.kind(turn, "ask")[nth], `ask #${nth} of ${turn}`);
  }

  dispose(): void {
    this.tasks.dispose();
  }
}

export const config = (permission: ChatConfig["permission"], model = "sonnet", effort?: ChatConfig["effort"]): ChatConfig => ({ model, effort, permission });
