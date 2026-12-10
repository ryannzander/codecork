/** Small loopback helpers. */
import * as net from "node:net";

/** True when something accepts TCP connections at `url`. */
export function listening(url: string, timeout = 400): Promise<boolean> {
  return new Promise((resolve) => {
    let target: URL;
    try {
      target = new URL(url);
    } catch {
      resolve(false);
      return;
    }
    // Only a web address can be a dev server; "file:" and the like have no host to ask.
    if (!/^(https?|wss?):$/.test(target.protocol) || !target.hostname) {
      resolve(false);
      return;
    }
    // URL keeps the brackets around an IPv6 address; a socket wants it without them.
    const socket = net.connect({ host: target.hostname.replace(/^\[|\]$/g, ""), port: Number(target.port || (target.protocol === "https:" ? 443 : 80)) });
    const done = (ok: boolean): void => {
      socket.destroy();
      resolve(ok);
    };
    socket.setTimeout(timeout, () => done(false));
    socket.once("connect", () => done(true));
    socket.once("error", () => done(false));
  });
}

/** A port nothing is listening on right now. */
export function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const port = (server.address() as net.AddressInfo).port;
      server.close(() => resolve(port));
    });
  });
}

/** The cookie that proves a request comes from the app's own window. It must never travel to a dev server. */
export const APP_COOKIE = "codecork";

/** A Cookie header without the app's own cookie; undefined when nothing else is left. */
export function withoutAppCookie(cookie: string | undefined): string | undefined {
  if (!cookie) return cookie;
  const rest = cookie
    .split(";")
    .map((c) => c.trim())
    .filter((c) => c && c.split("=")[0]!.trim().toLowerCase() !== APP_COOKIE);
  return rest.length ? rest.join("; ") : undefined;
}
