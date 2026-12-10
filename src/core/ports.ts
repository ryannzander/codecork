/**
 * Which ports a process, and everything it started, is listening on. The last resort for finding a dev server
 * that neither took the port it was offered nor printed its address.
 *
 * Each system has its own way to ask: Linux is read straight from /proc; macOS and Windows are asked through
 * the tools they ship with (`ps` and `lsof`, PowerShell and `netstat`). The parsing is kept apart from the
 * asking so it can be tested anywhere.
 */
import { execFile } from "node:child_process";
import * as fs from "node:fs";
import * as http from "node:http";

/** [process, its parent] pairs → the process and all of its descendants. */
export function treeOf(pairs: [number, number][], root: number): number[] {
  const children = new Map<number, number[]>();
  for (const [pid, parent] of pairs) {
    const list = children.get(parent);
    if (list) list.push(pid);
    else children.set(parent, [pid]);
  }
  const out: number[] = [];
  const seen = new Set<number>();
  const walk = (pid: number): void => {
    if (seen.has(pid)) return;
    seen.add(pid);
    out.push(pid);
    for (const child of children.get(pid) ?? []) walk(child);
  };
  walk(root);
  return out;
}

/** Lines of "pid parent", as `ps -axo pid=,ppid=` prints them (and as the PowerShell query is made to). */
export function parsePairs(text: string): [number, number][] {
  const out: [number, number][] = [];
  for (const line of text.split(/\r?\n/)) {
    const m = /^\s*(\d+)\s+(\d+)\s*$/.exec(line);
    if (m) out.push([Number(m[1]), Number(m[2])]);
  }
  return out;
}

/** /proc/net/tcp and tcp6: the listening sockets, as [inode, port]. */
export function parseProcNet(text: string): [string, number][] {
  const out: [string, number][] = [];
  for (const line of text.split("\n").slice(1)) {
    const cols = line.trim().split(/\s+/);
    // Column 3 is the state; 0A is "listening". Column 1 is address:port in hex; column 9 the socket's inode.
    if (cols.length < 10 || cols[3] !== "0A") continue;
    const port = parseInt(cols[1]!.slice(cols[1]!.lastIndexOf(":") + 1), 16);
    if (port > 0) out.push([cols[9]!, port]);
  }
  return out;
}

/** `lsof -nP -iTCP -sTCP:LISTEN -Fn`: the ports on its "n" lines ("n*:3000", "n127.0.0.1:3000", "n[::1]:3000"). */
export function parseLsof(text: string): number[] {
  const out = new Set<number>();
  for (const line of text.split(/\r?\n/)) {
    const m = /^n.*:(\d+)$/.exec(line);
    if (m) out.add(Number(m[1]));
  }
  return [...out];
}

/** `netstat -ano -p TCP`: [process, port] for each listening row. */
export function parseNetstat(text: string): [number, number][] {
  const out: [number, number][] = [];
  for (const line of text.split(/\r?\n/)) {
    const m = /^\s*TCP\s+\S+:(\d+)\s+\S+\s+LISTENING\s+(\d+)\s*$/i.exec(line);
    if (m) out.push([Number(m[2]), Number(m[1])]);
  }
  return out;
}

/** `ps -o pid=,stat= -p …`: the processes whose state begins with Z. They have exited and only wait to be collected. */
export function parseExited(text: string): number[] {
  const out: number[] = [];
  for (const line of text.split(/\r?\n/)) {
    const m = /^\s*(\d+)\s+Z/.exec(line);
    if (m) out.push(Number(m[1]));
  }
  return out;
}

/**
 * Which of these processes have exited but still have a number, because their parent has not collected them
 * yet. A signal sent to one "succeeds", so it looks alive when it is not. macOS and the BSDs are asked through
 * `ps` (they have no /proc); Linux reads the state itself where it needs it, and Windows has no such state.
 */
export async function exitedUncollected(pids: number[]): Promise<number[]> {
  if (pids.length === 0 || process.platform === "win32") return [];
  return parseExited(await run("ps", ["-o", "pid=,stat=", "-p", pids.join(",")], 2000));
}

function run(file: string, args: string[], timeout = 4000): Promise<string> {
  return new Promise((resolve) => {
    execFile(file, args, { timeout, windowsHide: true, maxBuffer: 8 * 1024 * 1024 }, (_err, stdout) => resolve(typeof stdout === "string" ? stdout : ""));
  });
}

function linuxPairs(): [number, number][] {
  const out: [number, number][] = [];
  let names: string[];
  try {
    names = fs.readdirSync("/proc");
  } catch {
    return out;
  }
  for (const name of names) {
    if (!/^\d+$/.test(name)) continue;
    try {
      const stat = fs.readFileSync(`/proc/${name}/stat`, "utf8");
      // The command name sits in brackets and may itself hold spaces and brackets: the parent follows the last ")".
      out.push([Number(name), Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1])]);
    } catch {
      /* it exited while we were looking */
    }
  }
  return out;
}

/** The process and everything below it. Just the process itself when the system cannot be asked. */
export async function processTree(pid: number): Promise<number[]> {
  let pairs: [number, number][];
  if (process.platform === "linux") pairs = linuxPairs();
  else if (process.platform === "win32") pairs = parsePairs(await run("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", "Get-CimInstance Win32_Process | ForEach-Object { \"$($_.ProcessId) $($_.ParentProcessId)\" }"], 8000));
  else pairs = parsePairs(await run("ps", ["-axo", "pid=,ppid="]));
  return treeOf(pairs, pid);
}

/** The TCP ports the given processes are listening on, lowest first. Empty when the system cannot be asked. */
export async function listeningPorts(pids: number[]): Promise<number[]> {
  if (pids.length === 0) return [];
  const ports = new Set<number>();
  if (process.platform === "linux") {
    const inodes = new Set<string>();
    for (const pid of pids) {
      let fds: string[];
      try {
        fds = fs.readdirSync(`/proc/${pid}/fd`);
      } catch {
        continue;
      }
      for (const fd of fds) {
        try {
          const m = /^socket:\[(\d+)\]$/.exec(fs.readlinkSync(`/proc/${pid}/fd/${fd}`));
          if (m) inodes.add(m[1]!);
        } catch {
          /* closed while we were looking */
        }
      }
    }
    for (const file of ["/proc/net/tcp", "/proc/net/tcp6"]) {
      let text = "";
      try {
        text = fs.readFileSync(file, "utf8");
      } catch {
        /* no IPv6 here */
      }
      for (const [inode, port] of parseProcNet(text)) if (inodes.has(inode)) ports.add(port);
    }
  } else if (process.platform === "win32") {
    const mine = new Set(pids);
    for (const [pid, port] of parseNetstat(await run("netstat.exe", ["-ano", "-p", "TCP"]))) if (mine.has(pid)) ports.add(port);
  } else {
    for (const port of parseLsof(await run("lsof", ["-nP", "-iTCP", "-sTCP:LISTEN", "-Fn", "-a", "-p", pids.join(",")]))) ports.add(port);
  }
  return [...ports].sort((a, b) => a - b);
}

/** The status a plain GET of "/" gets on a loopback port, or null when what is there does not speak HTTP. */
export function httpStatus(port: number, timeout = 1500): Promise<number | null> {
  return new Promise((resolve) => {
    const req = http.get({ host: "localhost", port, path: "/", timeout, headers: { accept: "text/html,*/*" } }, (res) => {
      res.resume();
      res.destroy();
      resolve(res.statusCode ?? null);
    });
    req.on("timeout", () => req.destroy());
    req.on("error", () => resolve(null));
  });
}
