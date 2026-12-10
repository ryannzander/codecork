/** Messages between the injected overlay and the extension host (JSON over a websocket). */

export type TaskMode = "quick" | "full";
export type Modifier = "alt" | "ctrl" | "meta" | "shift";

export interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

/**
 * What the page's own framework says about where an element was written, read from what its dev build leaves on
 * the element (React fibers, Vue component instances, Svelte and Astro locations, inspector attributes).
 * It comes from the page, so the host checks every file against the project before using it.
 */
export interface SourceHint {
  /** Who said so: "react", "vue", "svelte", "astro", "angular", "preact", "solid", "qwik" or "inspector". */
  by: string;
  /** The file as the page gave it: a path, or an address on the dev server. */
  file?: string;
  line?: number;
  col?: number;
  /** Components around the element, nearest first, when the framework only knows names. */
  names?: string[];
  /** The location is where the surrounding component is used, not where the element's own tag is written. */
  usage?: boolean;
  /** The location is the component's file (or an enclosing element), not the element's own tag. */
  outer?: boolean;
}

/** A file that may hold the element, found on the host by searching the project. Always a guess. */
export interface SourceGuess {
  file: string;
  line?: number;
  /** Why it was picked, in a few words. */
  why: string;
}

/** What the overlay knows about one DOM element. */
export interface ElementInfo {
  /** Where the element's framework says it was written. From the page; resolved on the host. */
  found?: SourceHint[];
  /** The element's id attribute. */
  id?: string;
  /** A few attributes that help to find it in code: name, href, alt, role and the like. */
  attrs?: Record<string, string>;
  /** Where it sits in the page, outermost first: "main > section.hero > h1". */
  path?: string;
  /** Set on the host: who located `src`/`use` when it was not CodeCork's own stamp, e.g. "React"; or how a search did ("search", "classes", "id"). */
  via?: string;
  /** Set on the host: where the element's text is written (file:line:col), when that is not where the element is. Found by searching. */
  textAt?: string;
  /** Set on the host: `src` is a line found by searching, not one the page reported. */
  likely?: boolean;
  /** Set on the host: files that may hold the element, best first. */
  guesses?: SourceGuess[];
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
