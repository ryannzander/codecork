/**
 * The line to the host: one websocket that reconnects on its own. Calls made
 * while it is down wait for it to come back instead of failing.
 */
import type { ChatEvent } from "../core/chat";
import { Emitter } from "./dom";
import type { AppApi, AppState, ToHost, ToShell } from "./protocol";

interface Waiting {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  msg: ToHost;
  sent: boolean;
}

export const stateChanged = new Emitter<AppState>();
export const chatEvent = new Emitter<ChatEvent>();
/** True while the socket is open. Fires on every change. */
export const connection = new Emitter<boolean>();

const pushes = new Map<string, Set<(data: never) => void>>();
const waiting = new Map<number, Waiting>();
let socket: WebSocket | null = null;
let nextId = 1;
let attempts = 0;
let everOpen = false;
export let online = false;

function open(): void {
  const ws = new WebSocket(`${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/ws`);
  socket = ws;
  ws.onopen = () => {
    attempts = 0;
    online = true;
    for (const w of waiting.values()) {
      if (!w.sent) {
        w.sent = true;
        ws.send(JSON.stringify(w.msg));
      }
    }
    connection.emit(true);
    everOpen = true;
  };
  ws.onmessage = (e) => {
    let msg: ToShell;
    try {
      msg = JSON.parse(String(e.data)) as ToShell;
    } catch {
      return;
    }
    if (msg.type === "result") {
      const w = waiting.get(msg.id);
      if (!w) return;
      waiting.delete(msg.id);
      if (msg.ok) w.resolve(msg.value);
      else w.reject(new Error(msg.error));
    } else if (msg.type === "state") stateChanged.emit(msg.state);
    else if (msg.type === "event") chatEvent.emit(msg.event);
    else if (msg.type === "push") for (const fn of pushes.get(`${msg.service}.${msg.name}`) ?? []) (fn as (d: unknown) => void)(msg.data);
  };
  ws.onclose = () => {
    if (socket !== ws) return;
    socket = null;
    const was = online;
    online = false;
    // What was sent may or may not have run; the caller decides whether to try again.
    for (const [id, w] of waiting) {
      if (w.sent) {
        waiting.delete(id);
        w.reject(new Error("The connection to CodeCork was lost"));
      }
    }
    if (was) connection.emit(false);
    setTimeout(open, Math.min(3000, 150 * 2 ** attempts++));
  };
  ws.onerror = () => ws.close();
}

/** Calls a service method on the host. */
export function call<T = unknown>(service: string, method: string, ...args: unknown[]): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const id = nextId++;
    const msg: ToHost = { type: "rpc", id, service, method, args };
    const w: Waiting = { resolve: resolve as (v: unknown) => void, reject, msg, sent: false };
    waiting.set(id, w);
    if (socket?.readyState === WebSocket.OPEN) {
      w.sent = true;
      socket.send(JSON.stringify(msg));
    }
  });
}

type Promised<T> = { [K in keyof T]: T[K] extends (...args: infer A) => infer R ? (...args: A) => Promise<Awaited<R>> : never };

/** A typed handle on a service: `service<FilesApi>("files").read("app/page.tsx")`. */
export function service<T>(name: string): Promised<T> {
  return new Proxy({} as Promised<T>, {
    get: (_t, method: string) => (...args: unknown[]) => call(name, method, ...args),
  });
}

/** Listens for something a service pushes, e.g. `on("term", "data", ...)`. Returns the unsubscribe. */
export function on<T = unknown>(serviceName: string, name: string, fn: (data: T) => void): () => void {
  const key = `${serviceName}.${name}`;
  let set = pushes.get(key);
  if (!set) pushes.set(key, (set = new Set()));
  set.add(fn as (data: never) => void);
  return () => set.delete(fn as (data: never) => void);
}

export const app = service<AppApi>("app");

export function connect(): void {
  if (!socket) open();
}

/** True once the socket has been open at least once: a later "open" is a reconnect. */
export const reconnected = (): boolean => everOpen;
