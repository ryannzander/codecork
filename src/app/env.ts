/**
 * An app started from the Dock or a desktop launcher gets the bare system
 * environment, not the one the user's terminal has: PATH lacks Homebrew, nvm,
 * volta and fnm, so `claude`, `node`, `npm` and `git` are not found. This asks
 * the user's login shell what its environment is and adopts it.
 *
 * Nothing here imports Electron, so it can be tested with plain Node.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

/** Describe the shell that answered, not the app: never copied over. */
const SKIP = new Set(["_", "SHLVL", "PWD", "OLDPWD"]);
/** Set only for the probe, so shell frameworks stay quiet and quick. */
const PROBE_ENV = { DISABLE_AUTO_UPDATE: "true", ZSH_TMUX_AUTOSTART: "false", ZSH_TMUX_AUTOCONNECT: "false" };
const MAX_OUTPUT = 4 * 1024 * 1024;

/**
 * Reads the environment printed between two markers, ignoring whatever the
 * shell's startup files printed around them. Entries are NUL-separated when
 * `env -0` is available, otherwise one per line (a value's extra lines are
 * joined back onto it).
 */
export function parseEnv(output: string, mark: string): Record<string, string> | null {
  const start = output.indexOf(mark);
  const end = output.lastIndexOf(mark);
  if (start < 0 || end <= start) return null;
  const body = output.slice(start + mark.length, end);
  const env: Record<string, string> = {};
  if (body.includes("\0")) {
    for (const entry of body.split("\0")) {
      const eq = entry.indexOf("=");
      if (eq > 0) env[entry.slice(0, eq)] = entry.slice(eq + 1);
    }
  } else {
    let last: string | undefined;
    for (const line of body.replace(/\r?\n$/, "").split("\n")) {
      const m = /^([^\s=]+)=(.*)$/s.exec(line);
      if (m) env[(last = m[1]!)] = m[2]!;
      else if (last !== undefined) env[last] += `\n${line}`;
    }
  }
  // Exported shell functions and the like are not variables a child process can use.
  for (const key of Object.keys(env)) if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) delete env[key];
  return env.PATH ? env : null;
}

/** The environment of an interactive login shell, or null if it could not be read in time. */
export function readShellEnv(shell: string, timeoutMs = 5000): Promise<Record<string, string> | null> {
  return new Promise((resolve) => {
    const mark = `__CODECORK_${randomBytes(8).toString("hex")}__`;
    const csh = /^(t?csh)$/.test(path.basename(shell));
    // csh has neither `2>` nor a login+command mode.
    const print = csh ? "/usr/bin/env" : "/usr/bin/env -0 2>/dev/null || /usr/bin/env";
    const args = [csh ? "-ic" : "-ilc", `printf %s ${mark}; ${print}; printf %s ${mark}`];
    const chunks: Buffer[] = [];
    let size = 0;
    let done = false;
    let child: ChildProcess | undefined;
    const finish = (complete: boolean): void => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      const env = size <= MAX_OUTPUT ? parseEnv(Buffer.concat(chunks).toString("utf8"), mark) : null;
      if (env) for (const key of Object.keys(PROBE_ENV)) if (!(key in process.env)) delete env[key];
      // A shell that hung in its startup files goes, along with anything it started.
      try {
        if (!complete && child?.pid) process.kill(-child.pid, "SIGKILL");
      } catch {
        // Already gone.
      }
      resolve(env);
    };
    const timer = setTimeout(() => finish(false), timeoutMs);
    try {
      child = spawn(shell, args, { detached: true, stdio: ["ignore", "pipe", "ignore"], env: { ...process.env, ...PROBE_ENV } });
    } catch {
      finish(false);
      return;
    }
    child.stdout?.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_OUTPUT) finish(false);
      else chunks.push(chunk);
    });
    child.once("error", () => finish(false));
    child.once("close", () => finish(true));
    // A background program started by a startup file can hold the pipe open long after the shell has answered.
    child.once("exit", () => setTimeout(() => finish(true), 250).unref());
  });
}

function loginShell(): string | null {
  const candidates = [process.env.SHELL, safe(() => os.userInfo().shell), process.platform === "darwin" ? "/bin/zsh" : "/bin/bash", "/bin/sh"];
  return candidates.find((s): s is string => !!s && path.isAbsolute(s) && fs.existsSync(s)) ?? null;
}

function safe<T>(fn: () => T): T | undefined {
  try {
    return fn();
  } catch {
    return undefined;
  }
}

/** Where developer tools usually live, for when the shell could not be asked. */
function addCommonPaths(): void {
  const home = os.homedir();
  const have = new Set((process.env.PATH ?? "").split(path.delimiter));
  const extra = ["/opt/homebrew/bin", "/opt/homebrew/sbin", "/usr/local/bin", `${home}/.local/bin`, `${home}/.volta/bin`, `${home}/.bun/bin`].filter((dir) => !have.has(dir) && fs.existsSync(dir));
  if (extra.length) process.env.PATH = [process.env.PATH, ...extra].filter(Boolean).join(path.delimiter);
}

/**
 * Makes `process.env` match the user's login shell. Does nothing on Windows
 * (GUI programs get the full environment there) or when started from a
 * terminal, which already supplied it. Never throws and never takes longer
 * than the timeout. `CODECORK_SHELL_ENV=0` turns it off, `=1` forces it.
 */
export async function adoptShellEnv(log: (line: string) => void, timeoutMs = 5000): Promise<void> {
  try {
    if (process.platform === "win32") return;
    const force = process.env.CODECORK_SHELL_ENV;
    if (force === "0" || (force !== "1" && (process.stdin.isTTY || process.stdout.isTTY))) return;
    const shell = loginShell();
    const started = Date.now();
    const env = shell ? await readShellEnv(shell, timeoutMs) : null;
    if (!env) {
      addCommonPaths();
      log(`shell env: could not read it from ${shell ?? "any shell"} (${Date.now() - started} ms); added the usual tool folders to PATH`);
      return;
    }
    for (const [key, value] of Object.entries(env)) if (!SKIP.has(key)) process.env[key] = value;
    log(`shell env: adopted ${Object.keys(env).length} variables from ${shell} in ${Date.now() - started} ms`);
  } catch (err) {
    log(`shell env: ${(err as Error).message}`);
  }
}
