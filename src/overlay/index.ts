/**
 * Injected into every previewed page by the proxy. Hold the modifier, drag a
 * box around something, type the change, Enter. Idle cost is a few passive listeners.
 */
import { domToJpeg } from "modern-screenshot";
import { comboOf } from "../core/keys";
import { WS_PATH, type Crop, type ElementInfo, type HostMessage, type Modifier, type OverlayMessage } from "../core/protocol";
import { bounds, CLICK_SLOP, rectPath, type Point } from "./geometry";
import { ancestorStamps, describe, pageIsStamped, refind, select, settled } from "./select";
import { keepAstroMarks } from "./sources";
import { OverlayUi } from "./ui";

declare global {
  interface Window {
    __codecork?: boolean;
  }
}

const CROP_MAX = 900;
const CROP_WAIT = 1500;
const SOURCE_WAIT = 400;

function main(): void {
  if (window.__codecork || window.top === null) return;
  window.__codecork = true;
  keepAstroMarks();

  const ui = new OverlayUi();
  const isOverlay = (el: Element): boolean => el === ui.host;
  let modifier: Modifier = "alt";
  let quickCrop = false;
  let drawing = false;
  let start: Point = { x: 0, y: 0 };
  let end: Point = start;
  let swallowClick = false;
  const tracked = new Map<string, { el: Element; info: ElementInfo }>();

  // ---- channel ------------------------------------------------------------

  let socket: WebSocket | null = null;
  let retry = 400;
  const queue: string[] = [];
  const send = (msg: OverlayMessage): void => {
    const data = JSON.stringify(msg);
    if (socket?.readyState === WebSocket.OPEN) socket.send(data);
    else if (queue.length < 20) queue.push(data);
  };
  const connect = (): void => {
    const ws = new WebSocket(`${location.protocol === "https:" ? "wss" : "ws"}://${location.host}${WS_PATH}`);
    socket = ws;
    ws.onopen = () => {
      retry = 400;
      for (const data of queue.splice(0)) ws.send(data);
      hello();
    };
    ws.onmessage = (e) => {
      try {
        onHost(JSON.parse(String(e.data)) as HostMessage);
      } catch {
        /* ignore malformed frames */
      }
    };
    ws.onclose = () => {
      if (socket === ws) socket = null;
      setTimeout(connect, retry);
      retry = Math.min(retry * 2, 5000);
    };
  };

  // Tells the host where the preview is, so the panel's address bar can follow
  // client-side navigation, and whether the dev server is stamping at all.
  let lastUrl = "";
  const hello = (): void => {
    lastUrl = location.href;
    send({ type: "hello", url: lastUrl, stamped: pageIsStamped() });
  };
  const whenLoaded = (fn: () => void): void => {
    if (document.readyState === "complete") fn();
    else window.addEventListener("load", fn, { once: true });
  };
  setInterval(() => {
    if (location.href !== lastUrl && lastUrl) hello();
  }, 500);

  const onHost = (msg: HostMessage): void => {
    if (msg.type === "config") {
      modifier = msg.modifier;
      quickCrop = msg.quickCrop;
    } else if (msg.type === "status") {
      ui.setState(msg.id, msg.state, msg.detail);
      if (msg.state === "done" || msg.state === "failed" || msg.state === "cancelled") tracked.delete(msg.id);
    } else if (msg.type === "classes") {
      // Show a class-only change now; the saved file follows and renders the same thing.
      for (const el of document.querySelectorAll(`[data-src="${CSS.escape(msg.src)}"]`)) el.setAttribute("class", msg.className);
    } else if (msg.type === "toast") {
      ui.toast(msg.text);
    }
  };

  // ---- selection box -------------------------------------------------------

  const held = (e: MouseEvent | KeyboardEvent): boolean =>
    modifier === "alt" ? e.altKey : modifier === "ctrl" ? e.ctrlKey : modifier === "meta" ? e.metaKey : e.shiftKey;

  const dragged = (): boolean => Math.hypot(end.x - start.x, end.y - start.y) >= CLICK_SLOP;

  const stop = (e: Event): void => {
    e.preventDefault();
    e.stopImmediatePropagation();
  };

  window.addEventListener(
    "pointerdown",
    (e) => {
      if (e.button !== 0 || !held(e) || ui.popupOpen) return;
      stop(e);
      drawing = true;
      start = end = { x: e.clientX, y: e.clientY };
      ui.arm(true);
      ui.drawPath([], false);
    },
    true,
  );

  window.addEventListener(
    "pointermove",
    (e) => {
      if (!drawing) {
        // Crosshair while the modifier is down, even before the first press.
        ui.arm(held(e) && !ui.popupOpen);
        return;
      }
      stop(e);
      end = { x: e.clientX, y: e.clientY };
      // Nothing is drawn until the drag is clearly a box and not a click.
      ui.drawPath(dragged() ? rectPath(start, end) : [], true);
    },
    true,
  );

  window.addEventListener(
    "pointerup",
    (e) => {
      if (!drawing) return;
      stop(e);
      drawing = false;
      swallowClick = true;
      setTimeout(() => (swallowClick = false), 0);
      ui.arm(false);
      end = { x: e.clientX, y: e.clientY };
      void released(dragged() ? rectPath(start, end) : [start]);
    },
    true,
  );

  // The page must not see any part of a selection gesture.
  for (const type of ["mousedown", "mouseup", "click", "dblclick", "contextmenu", "dragstart", "selectstart"] as const) {
    window.addEventListener(
      type,
      (e) => {
        if (drawing || swallowClick || (type !== "selectstart" && type !== "dragstart" && held(e as MouseEvent) && !ui.popupOpen && !inOverlay(e))) {
          stop(e);
        }
      },
      true,
    );
  }
  const inOverlay = (e: Event): boolean => e.composedPath().includes(ui.host);

  window.addEventListener("keyup", (e) => {
    if (!drawing && !held(e)) ui.arm(false);
  });
  window.addEventListener("blur", () => {
    if (!drawing) ui.arm(false);
  });

  // The app's own shortcuts (close tab, switch pane, command palette…) must keep working while the
  // previewed page has the keyboard. The window says which ones it has; those are handed back to it.
  let chords = new Set<string>();
  const framed = window.parent !== window;
  if (framed) {
    window.addEventListener("message", (e) => {
      const d = e.data as { codecork?: string; chords?: unknown } | null;
      if (e.source !== window.parent || !d || d.codecork !== "chords" || !Array.isArray(d.chords)) return;
      chords = new Set(d.chords.filter((c): c is string => typeof c === "string").slice(0, 400));
    });
    window.parent.postMessage({ codecork: "ready" }, "*");
    window.addEventListener(
      "keydown",
      (e) => {
        if (!chords.size || e.isComposing) return;
        const combo = comboOf(e);
        if (!chords.has(combo)) return;
        e.preventDefault();
        e.stopImmediatePropagation();
        window.parent.postMessage({ codecork: "chord", combo }, "*");
      },
      true,
    );
  }

  // Undo from the preview: the editor does not have focus here, so forward it.
  window.addEventListener(
    "keydown",
    (e) => {
      if (e.key.toLowerCase() !== "z" || !(e.metaKey || e.ctrlKey) || e.shiftKey || e.altKey) return;
      const t = e.target as HTMLElement | null;
      if (t && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName) || t === ui.host)) return;
      e.preventDefault();
      send({ type: "undo" });
    },
    true,
  );

  async function released(path: Point[]): Promise<void> {
    const selection = select(path, isOverlay);
    if (!selection) {
      ui.clearPath();
      return;
    }
    const { target } = selection;
    const info = describe(target);
    const parts = selection.parts.map(describe);
    const located = settled([info, ...parts]).catch(() => undefined);
    ui.drawPath(path, path.length > 2);

    const id = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
    const srcs = [...new Set([info, ...parts].flatMap((p) => [p.src, p.use]).filter((s): s is string => !!s))];
    // Lets the host open the files while the user is still typing.
    send({ type: "prefetch", id, srcs });
    const crop = capture(target);

    const box = path.length > 2 ? bounds(path) : info.rect;
    const answer = await ui.ask(box);
    ui.clearPath();
    if (!answer) {
      send({ type: "cancel", id });
      return;
    }

    const mode = answer.full ? "full" : "quick";
    // Held here, not looked up: the badge outlives the task by a moment and must stay on its element.
    const entry = { el: target, info };
    tracked.set(id, entry);
    ui.badge(id, () => {
      if (!entry.el.isConnected) entry.el = refind(entry.info) ?? entry.el;
      if (!entry.el.isConnected) return null;
      const r = entry.el.getBoundingClientRect();
      return { x: r.left, y: r.top, w: r.width, h: r.height };
    });

    const wantCrop = mode === "full" || quickCrop;
    const shot = wantCrop ? await Promise.race([crop, wait(CROP_WAIT).then(() => undefined)]) : undefined;
    // A source map that is still on its way has had the whole time the user was typing; it gets a moment more, no longer.
    await Promise.race([located, wait(SOURCE_WAIT)]);
    send({
      type: "task",
      id,
      prompt: answer.prompt,
      mode,
      target: info,
      parts,
      ancestors: ancestorStamps(target),
      url: location.href,
      crop: shot,
    });
  }

  /** Best-effort picture of the circled element. Never rejects. */
  async function capture(el: Element): Promise<Crop | undefined> {
    try {
      const r = el.getBoundingClientRect();
      if (r.width < 2 || r.height < 2) return undefined;
      // Rendering most of a page is slow and tells the model little.
      if (r.width * r.height > window.innerWidth * window.innerHeight * 1.5) return undefined;
      const scale = Math.min(1, CROP_MAX / Math.max(r.width, r.height));
      const dataUrl = await domToJpeg(el, {
        scale,
        quality: 0.8,
        backgroundColor: "#ffffff",
        timeout: 2000,
        filter: (node) => node !== ui.host,
      });
      return { dataUrl, width: Math.round(r.width * scale), height: Math.round(r.height * scale) };
    } catch {
      return undefined;
    }
  }

  whenLoaded(connect);
}

const wait = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

main();
