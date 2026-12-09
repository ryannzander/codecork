/** Finds the running `next dev`, or starts it in a terminal that carries the stamping hook. */
import * as net from "node:net";
import * as vscode from "vscode";
import { packageManager } from "../core/project";

export function listening(url: string, timeout = 400): Promise<boolean> {
  return new Promise((resolve) => {
    let target: URL;
    try {
      target = new URL(url);
    } catch {
      resolve(false);
      return;
    }
    const socket = net.connect({ host: target.hostname, port: Number(target.port || 80) });
    const done = (ok: boolean): void => {
      socket.destroy();
      resolve(ok);
    };
    socket.setTimeout(timeout, () => done(false));
    socket.once("connect", () => done(true));
    socket.once("error", () => done(false));
  });
}

const TERMINAL_NAME = "next dev";

/**
 * Starts the project's dev script when nothing answers at `url`. The terminal
 * is new, so it has the NODE_OPTIONS hook from the environment collection.
 */
export async function ensureDevServer(root: string, url: string, log: (line: string) => void): Promise<void> {
  if (await listening(url)) return;
  if (vscode.window.terminals.some((t) => t.name === TERMINAL_NAME && t.exitStatus === undefined)) return;
  const pm = packageManager(root);
  const port = new URL(url).port || "3000";
  const terminal = vscode.window.createTerminal({ name: TERMINAL_NAME, cwd: root, env: { PORT: port } });
  // PORT keeps the server on the address the proxy forwards to.
  terminal.sendText(pm === "npm" ? "npm run dev" : `${pm} dev`);
  log(`started "${pm} dev" in ${root}`);
}

/** Restarts the dev server terminal this extension started, so a server launched without the hook picks it up. */
export async function restartDevServer(root: string, url: string, log: (line: string) => void): Promise<boolean> {
  const mine = vscode.window.terminals.find((t) => t.name === TERMINAL_NAME && t.exitStatus === undefined);
  if (!mine) return false;
  mine.dispose();
  for (let i = 0; i < 20 && (await listening(url, 200)); i++) await new Promise((r) => setTimeout(r, 150));
  await ensureDevServer(root, url, log);
  return true;
}
