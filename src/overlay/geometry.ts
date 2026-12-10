/** Pure lasso geometry. No DOM, so it is unit-tested directly. */
import type { Rect } from "../core/protocol";

export interface Point {
  x: number;
  y: number;
}

export function bounds(points: Point[]): Rect {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const p of points) {
    if (p.x < minX) minX = p.x;
    if (p.y < minY) minY = p.y;
    if (p.x > maxX) maxX = p.x;
    if (p.y > maxY) maxY = p.y;
  }
  return { x: minX, y: minY, w: maxX - minX, h: maxY - minY };
}

/** The four corners of the box dragged out between two points, clockwise from the top left. */
export function rectPath(a: Point, b: Point): Point[] {
  const x1 = Math.min(a.x, b.x);
  const y1 = Math.min(a.y, b.y);
  const x2 = Math.max(a.x, b.x);
  const y2 = Math.max(a.y, b.y);
  return [
    { x: x1, y: y1 },
    { x: x2, y: y1 },
    { x: x2, y: y2 },
    { x: x1, y: y2 },
  ];
}

export function pathLength(points: Point[]): number {
  let total = 0;
  for (let i = 1; i < points.length; i++) {
    total += Math.hypot(points[i]!.x - points[i - 1]!.x, points[i]!.y - points[i - 1]!.y);
  }
  return total;
}

export function centroid(points: Point[]): Point {
  const b = bounds(points);
  return { x: b.x + b.w / 2, y: b.y + b.h / 2 };
}

/** Even-odd ray cast; the path is treated as closed. */
export function pointInPolygon(p: Point, polygon: Point[]): boolean {
  let inside = false;
  for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i++) {
    const a = polygon[i]!;
    const b = polygon[j]!;
    if (a.y > p.y !== b.y > p.y && p.x < ((b.x - a.x) * (p.y - a.y)) / (b.y - a.y) + a.x) inside = !inside;
  }
  return inside;
}

/**
 * Share of a rect that lies inside the lasso, sampled on a 4x4 grid. A loose
 * hand-drawn circle clips corners, so callers accept less than 1.
 */
export function coverage(rect: Rect, polygon: Point[]): number {
  const n = 4;
  let hits = 0;
  for (let i = 0; i < n; i++) {
    for (let j = 0; j < n; j++) {
      const p = { x: rect.x + ((i + 0.5) / n) * rect.w, y: rect.y + ((j + 0.5) / n) * rect.h };
      if (pointInPolygon(p, polygon)) hits++;
    }
  }
  return hits / (n * n);
}

export interface Candidate<T> {
  item: T;
  rect: Rect;
  /** Index of the parent candidate, or -1. */
  parent: number;
}

/** A drag shorter than this is a click on one element, not a selection box. */
export const CLICK_SLOP = 10;
/** An element counts as selected when this much of it is inside the box. */
export const INSIDE = 0.7;

/**
 * The circled elements: every candidate mostly inside the lasso, minus those
 * whose ancestor is also inside (the ancestor already covers them).
 */
export function circled<T>(candidates: Candidate<T>[], polygon: Point[]): T[] {
  const box = bounds(polygon);
  const inside = candidates.map((c) => {
    const r = c.rect;
    if (r.w <= 0 || r.h <= 0) return false;
    // Quick reject on bounding boxes before sampling.
    if (r.x > box.x + box.w || r.x + r.w < box.x || r.y > box.y + box.h || r.y + r.h < box.y) return false;
    return coverage(r, polygon) >= INSIDE;
  });
  const out: T[] = [];
  candidates.forEach((c, i) => {
    if (!inside[i]) return;
    for (let p = c.parent; p >= 0; p = candidates[p]!.parent) {
      if (inside[p]) return;
    }
    out.push(c.item);
  });
  return out;
}

/** Where to put the prompt popup: beside the selection, kept on screen. */
export function placePopup(sel: Rect, popup: { w: number; h: number }, viewport: { w: number; h: number }, gap = 10): Point {
  const fitsRight = sel.x + sel.w + gap + popup.w <= viewport.w;
  const fitsLeft = sel.x - gap - popup.w >= 0;
  let x: number;
  let y: number;
  if (fitsRight || fitsLeft) {
    x = fitsRight ? sel.x + sel.w + gap : sel.x - gap - popup.w;
    y = sel.y;
  } else {
    x = sel.x;
    const below = sel.y + sel.h + gap;
    y = below + popup.h <= viewport.h ? below : sel.y - gap - popup.h;
  }
  return {
    x: Math.max(8, Math.min(x, viewport.w - popup.w - 8)),
    y: Math.max(8, Math.min(y, viewport.h - popup.h - 8)),
  };
}
