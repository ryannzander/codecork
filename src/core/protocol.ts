/** Messages between the injected overlay and the extension host (JSON over a websocket). */

export type TaskMode = "quick" | "full";
export type Modifier = "alt" | "ctrl" | "meta" | "shift";

export interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

/** What the overlay knows about one DOM element. */
export interface ElementInfo {
  /** `data-src` on the element or its nearest stamped ancestor: file:line:col of the tag. */
  src?: string;
  /** `data-src-use`: file:line:col of the component usage that rendered it. */
  use?: string;
  /** True when `src`/`use` came from an ancestor because the element itself is unstamped. */
  inherited?: boolean;
  tag: string;
  classes: string;
  /** Visible text, trimmed and capped. */
  text: string;
  /** Opening tag plus a capped slice of the markup. */
  html: string;
  rect: Rect;
}

export interface Crop {
  /** data:image/jpeg;base64,... */
  dataUrl: string;
  width: number;
  height: number;
}

export type OverlayMessage =
  /** Sent on load and again whenever the page's URL changes. `stamped` is false when no element carries data-src. */
  | { type: "hello"; url: string; stamped: boolean }
  | { type: "prefetch"; id: string; srcs: string[] }
  | {
      type: "task";
      id: string;
      prompt: string;
      mode: TaskMode;
      /** Smallest shared parent of everything inside the circle. */
      target: ElementInfo;
      /** The elements inside the circle when there are several. */
      parts: ElementInfo[];
      /** Stamps of enclosing elements, nearest first. */
      ancestors: string[];
      url: string;
      crop?: Crop;
    }
  | { type: "cancel"; id: string }
  | { type: "undo" };

export type TaskState = "thinking" | "editing" | "done" | "failed" | "cancelled";

export type HostMessage =
  | { type: "config"; modifier: Modifier; quickCrop: boolean }
  | { type: "status"; id: string; state: TaskState; detail?: string }
  /** Set a class list on live elements ahead of the source edit landing. */
  | { type: "classes"; src: string; className: string }
  | { type: "toast"; text: string };

export const WS_PATH = "/__codecork/ws";
export const OVERLAY_PATH = "/__codecork/overlay.js";
