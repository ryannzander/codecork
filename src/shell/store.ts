/** What the window knows: the host's state, the chats it has open, and its own saved bits (layout, drafts). */
import { applyEvent, type Chat, type ChatEvent } from "../core/chat";
import { Emitter } from "./dom";
import type { AppState, Boot } from "./protocol";
import { app, chatEvent, connection, reconnected, stateChanged } from "./rpc";

declare global {
  interface Window {
    __BOOT__: Boot;
  }
}

const boot = window.__BOOT__;

export let state: AppState = boot.state;
/** Fires after `state` has been replaced. The argument is the previous state. */
export const changed = new Emitter<AppState>();
/** Fires when the open project changes (including to and from the home screen). */
export const projectChanged = new Emitter<string | null>();

export const isMac = (): boolean => state.platform === "mac";
/** "⌘" on a Mac, "Ctrl+" elsewhere. */
export const mod = (): string => (isMac() ? "⌘" : "Ctrl+");

// ---- chats --------------------------------------------------------------------

const chats = new Map<string, Chat>();
const loading = new Map<string, Promise<Chat | null>>();
/** Fires for every event applied to a loaded chat, and with `event: null` when a chat was (re)loaded whole. */
export const chatChanged = new Emitter<{ chat: Chat; event: ChatEvent | null }>();

export function getChat(id: string): Chat | undefined {
  return chats.get(id);
}

/** The chat, fetched from the host the first time it is asked for. */
export function loadChat(id: string, force = false): Promise<Chat | null> {
  const have = chats.get(id);
  if (have && !force) return Promise.resolve(have);
  let pending = loading.get(id);
  if (!pending) {
    pending = app
      .chat(id)
      .then((chat) => {
        if (chat) {
          chats.set(id, chat);
          chatChanged.emit({ chat, event: null });
        } else chats.delete(id);
        return chat;
      })
      .finally(() => loading.delete(id));
    loading.set(id, pending);
  }
  return pending;
}

export function putChat(chat: Chat): void {
  chats.set(chat.id, chat);
}

export function dropChat(id: string): void {
  chats.delete(id);
}

chatEvent.on((event) => {
  const chat = chats.get(event.chat);
  // A chat that is still loading will arrive with this event already in it.
  if (!chat) return;
  applyEvent(chat, event);
  chatChanged.emit({ chat, event });
});

stateChanged.on((next) => {
  const prev = state;
  state = next;
  if ((prev.project?.path ?? null) !== (next.project?.path ?? null)) {
    chats.clear();
    projectChanged.emit(next.project?.path ?? null);
  }
  changed.emit(prev);
});

connection.on((up) => {
  // Events sent while the socket was down are gone: fetch the open chats again.
  if (up && reconnected()) for (const id of [...chats.keys()]) void loadChat(id, true);
});

// ---- saved window state ---------------------------------------------------------

const ui: Record<string, unknown> = boot.ui ?? {};
/** Per key: the value waiting to be written while the last write cools down. */
const pending = new Map<string, { value: unknown; dirty: boolean }>();
const WRITE_GAP = 150;

function write(key: string, value: unknown): void {
  void app.saveUi(key, value).catch(() => undefined);
}

/** A value saved earlier with `save`, or the fallback. */
export function saved<T>(key: string, fallback: T): T {
  const v = ui[key];
  return v === undefined || v === null ? fallback : (v as T);
}

/**
 * Keeps a value across restarts. The first change is written at once and later ones at most every
 * 150 ms, so closing the window right after a change does not lose it.
 */
export function save(key: string, value: unknown): void {
  if (value === undefined || value === null) delete ui[key];
  else ui[key] = value;
  const slot = pending.get(key);
  if (slot) {
    slot.value = value ?? null;
    slot.dirty = true;
    return;
  }
  const mine = { value: value ?? null, dirty: false };
  pending.set(key, mine);
  write(key, mine.value);
  const cool = (): void => {
    if (!mine.dirty) {
      pending.delete(key);
      return;
    }
    mine.dirty = false;
    write(key, mine.value);
    window.setTimeout(cool, WRITE_GAP);
  };
  window.setTimeout(cool, WRITE_GAP);
}

// A reload asks for the next page, saved state included, before this one is hidden: what is still
// waiting has to leave before that request does, while the socket is up.
window.addEventListener("beforeunload", () => {
  for (const [key, slot] of pending) {
    if (!slot.dirty) continue;
    slot.dirty = false;
    write(key, slot.value);
  }
});

// A websocket message sent while the page unloads is often dropped, so what is still waiting goes
// in a request the browser finishes by itself; the socket is the fallback.
window.addEventListener("pagehide", () => {
  const late: [string, unknown][] = [];
  for (const [key, slot] of pending) {
    if (slot.dirty) late.push([key, slot.value]);
    slot.dirty = false;
  }
  if (!late.length) return;
  let sent = false;
  try {
    sent = navigator.sendBeacon("/ui", JSON.stringify(late));
  } catch {
    sent = false;
  }
  if (!sent) for (const [key, value] of late) write(key, value);
});

/** A key that belongs to the open project, so each project keeps its own layout. */
export const projectKey = (name: string): string => `${name}:${state.project?.path ?? ""}`;
