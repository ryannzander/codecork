/**
 * Turns the command line of a project's Run setting into a program and its arguments, and starts it.
 *
 * Nothing here goes through a shell unless the line itself asks for one (a pipe, `&&`, a redirect): the line is
 * split the way a shell would split it, and the program is started with the pieces. That keeps a folder with a
 * space or a quote in its name from changing what runs, on every system.
 */
import { spawn, type ChildProcess, type SpawnOptions } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";

export interface Parsed {
  /** The program and its arguments; empty when the line is blank. */
  argv: string[];
  /** `NAME=value` words in front of the program. */
  env: Record<string, string>;
  /** The line uses shell syntax this does not speak: it has to be handed to a shell as it is. */
  shell: boolean;
}

/** Characters that mean "this is a shell script, not a program and its arguments". */
const OPERATOR = /[|&;<>]/;

/**
 * Splits a command line. Quotes group words; `$NAME` and `${NAME}` are filled from `vars` outside single quotes;
 * a backslash only escapes a space, a quote or a dollar sign, so Windows paths survive unquoted.
 */
export function parseCommand(line: string, vars: Record<string, string | undefined> = {}): Parsed {
  const words: string[] = [];
  let word = "";
  let started = false;
  let quote: '"' | "'" | null = null;
  let shell = false;
  const expand = (i: number): { text: string; next: number } | null => {
    const m = /^\$(?:\{(\w+)\}|(\w+))/.exec(line.slice(i));
    if (!m) return null;
    return { text: vars[m[1] ?? m[2]!] ?? "", next: i + m[0].length };
  };
  for (let i = 0; i < line.length; ) {
    const c = line[i]!;
    if (quote === "'") {
      if (c === "'") quote = null;
      else word += c;
      i++;
      continue;
    }
    if (c === "\\" && i + 1 < line.length && (quote ? '"$' : " \"'$").includes(line[i + 1]!)) {
      word += line[i + 1];
      started = true;
      i += 2;
      continue;
    }
    if (c === "$") {
      const filled = expand(i);
      if (filled) {
        word += filled.text;
        started = true;
        i = filled.next;
        continue;
      }
    }
    // Command substitution works inside double quotes too: only a shell can do it.
    if (c === "`" || (c === "$" && line[i + 1] === "(")) shell = true;
    if (quote === '"') {
      if (c === '"') quote = null;
      else word += c;
      i++;
      continue;
    }
    if (c === '"' || c === "'") {
      quote = c;
      started = true;
      i++;
      continue;
    }
    if (/\s/.test(c)) {
      if (started) words.push(word);
      word = "";
      started = false;
      i++;
      continue;
    }
    if (OPERATOR.test(c)) shell = true;
    word += c;
    started = true;
    i++;
  }
  if (started) words.push(word);
  // An unclosed quote: let a shell say what is wrong with it rather than guess.
  if (quote) shell = true;
  const env: Record<string, string> = {};
  let first = 0;
  while (first < words.length - 1 && /^[A-Za-z_]\w*=/.test(words[first]!)) {
    const eq = words[first]!.indexOf("=");
    env[words[first]!.slice(0, eq)] = words[first]!.slice(eq + 1);
    first++;
  }
  return { argv: words.slice(first), env, shell };
}

// ---- Windows --------------------------------------------------------------------------

type Exists = (file: string) => boolean;

/** Where Windows would find `program`: on PATH, trying each extension in PATHEXT. Null when it is not there. */
export function whichWindows(program: string, env: NodeJS.ProcessEnv, cwd: string, exists: Exists = fs.existsSync): string | null {
  const exts = (pick(env, "PATHEXT") || ".COM;.EXE;.BAT;.CMD").split(";").filter(Boolean);
  const named = /[\\/]/.test(program);
  const dirs = named ? [""] : [cwd, ...(pick(env, "PATH") ?? "").split(";").filter(Boolean)];
  const hasExt = path.win32.extname(program) !== "";
  for (const dir of dirs) {
    const base = named ? path.win32.resolve(cwd, program) : path.win32.join(dir, program);
    // A name that already has an extension is tried as written first: "npm.cmd" is not "npm.cmd.exe".
    for (const ext of hasExt ? ["", ...exts] : exts) {
      const file = base + ext;
      if (exists(file)) return file;
    }
  }
  return null;
}

/** Environment names are case-insensitive on Windows ("Path", "PATH"). */
function pick(env: NodeJS.ProcessEnv, name: string): string | undefined {
  for (const key of Object.keys(env)) if (key.toUpperCase() === name) return env[key];
  return undefined;
}

const CMD_META = /([()\][%!^"`<>&|;, *?])/g;

/** One argument, quoted so that first cmd.exe and then the program's own parser read it back unchanged. */
function cmdArg(arg: string, twice: boolean): string {
  // Backslashes in front of a quote, and at the end, are doubled; the quote itself is escaped.
  let out = arg.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\*)$/, "$1$1");
  out = `"${out}"`.replace(CMD_META, "^$1");
  // A .cmd shim from node_modules/.bin passes its arguments through cmd a second time.
  return twice ? out.replace(CMD_META, "^$1") : out;
}

export interface Launch {
  file: string;
  args: string[];
  /** Windows only: the arguments are already quoted and must not be quoted again. */
  verbatim?: boolean;
}

/**
 * What to hand to `spawn` on Windows. An .exe is started directly. A .cmd or .bat file (how npm, pnpm, yarn and
 * most tools installed through them arrive) can only be run by cmd.exe, so the line is rebuilt for it with every
 * argument quoted.
 */
export function windowsLaunch(argv: string[], env: NodeJS.ProcessEnv, cwd: string, exists: Exists = fs.existsSync): Launch {
  const found = whichWindows(argv[0]!, env, cwd, exists);
  if (!found || !/\.(cmd|bat)$/i.test(found)) return { file: found ?? argv[0]!, args: argv.slice(1) };
  const shim = /node_modules[\\/]\.bin[\\/][^\\/]+\.cmd$/i.test(found);
  const line = [found.replace(CMD_META, "^$1"), ...argv.slice(1).map((a) => cmdArg(a, shim))].join(" ");
  return { file: pick(env, "COMSPEC") || "cmd.exe", args: ["/d", "/s", "/c", `"${line}"`], verbatim: true };
}

// ---- starting -------------------------------------------------------------------------

export interface StartOptions {
  cwd: string;
  env: NodeJS.ProcessEnv;
  /** Its own process group, so everything it starts can be stopped with it. */
  group?: boolean;
}

/**
 * Starts a parsed command. Throws when there is nothing to run. A program that cannot be found is reported
 * through the child's `error` event, as `spawn` does.
 */
export function start(cmd: Parsed, line: string, opts: StartOptions): ChildProcess {
  const win = process.platform === "win32";
  const env = { ...opts.env, ...cmd.env };
  const base: SpawnOptions = { cwd: opts.cwd, env, windowsHide: true, detached: !!opts.group && !win, stdio: ["ignore", "pipe", "pipe"] };
  if (cmd.shell) {
    // The line as the user wrote and approved it, to the system's own shell.
    if (win) return spawn(pick(env, "COMSPEC") || "cmd.exe", ["/d", "/s", "/c", `"${line}"`], { ...base, windowsVerbatimArguments: true });
    return spawn("/bin/sh", ["-c", line], base);
  }
  if (cmd.argv.length === 0) throw new Error("There is no command to run");
  if (win) {
    const launch = windowsLaunch(cmd.argv, env, opts.cwd);
    return spawn(launch.file, launch.args, { ...base, windowsVerbatimArguments: launch.verbatim });
  }
  return spawn(cmd.argv[0]!, cmd.argv.slice(1), base);
}
