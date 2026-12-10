import { describe, expect, it } from "vitest";
import { bounds, circled, coverage, pathLength, placePopup, pointInPolygon, rectPath, type Candidate, type Point } from "../../src/overlay/geometry";

const ellipse = (cx: number, cy: number, rx: number, ry: number, n = 40): Point[] =>
  Array.from({ length: n }, (_, i) => ({ x: cx + rx * Math.cos((i / n) * 2 * Math.PI), y: cy + ry * Math.sin((i / n) * 2 * Math.PI) }));

describe("geometry", () => {
  it("measures paths", () => {
    expect(bounds([{ x: 1, y: 2 }, { x: 5, y: 9 }])).toEqual({ x: 1, y: 2, w: 4, h: 7 });
    expect(pathLength([{ x: 0, y: 0 }, { x: 3, y: 4 }])).toBe(5);
  });

  it("tests points against a hand-drawn loop", () => {
    const loop = ellipse(100, 100, 50, 30);
    expect(pointInPolygon({ x: 100, y: 100 }, loop)).toBe(true);
    expect(pointInPolygon({ x: 160, y: 100 }, loop)).toBe(false);
  });

  it("computes how much of a rect is inside", () => {
    const loop = ellipse(100, 100, 60, 40);
    expect(coverage({ x: 80, y: 90, w: 40, h: 20 }, loop)).toBe(1);
    expect(coverage({ x: 300, y: 300, w: 40, h: 20 }, loop)).toBe(0);
    const half = coverage({ x: 100, y: 90, w: 120, h: 20 }, loop);
    expect(half).toBeGreaterThan(0.3);
    expect(half).toBeLessThan(0.7);
  });
});

describe("circled", () => {
  // body > row > [a, b], plus an unrelated card
  const tree: Candidate<string>[] = [
    { item: "body", rect: { x: 0, y: 0, w: 1000, h: 800 }, parent: -1 },
    { item: "row", rect: { x: 100, y: 100, w: 300, h: 40 }, parent: 0 },
    { item: "a", rect: { x: 100, y: 100, w: 120, h: 40 }, parent: 1 },
    { item: "b", rect: { x: 240, y: 100, w: 160, h: 40 }, parent: 1 },
    { item: "card", rect: { x: 100, y: 300, w: 300, h: 200 }, parent: 0 },
  ];

  it("works with a dragged box, whichever corner the drag starts from", () => {
    expect(rectPath({ x: 230, y: 150 }, { x: 90, y: 90 })).toEqual([
      { x: 90, y: 90 },
      { x: 230, y: 90 },
      { x: 230, y: 150 },
      { x: 90, y: 150 },
    ]);
    expect(circled(tree, rectPath({ x: 230, y: 150 }, { x: 90, y: 90 }))).toEqual(["a"]);
    expect(circled(tree, rectPath({ x: 90, y: 90 }, { x: 410, y: 150 }))).toEqual(["row"]);
    // A box over a corner of the card selects nothing by itself.
    expect(circled(tree, rectPath({ x: 150, y: 350 }, { x: 220, y: 400 }))).toEqual([]);
  });

  it("picks the one element inside the loop", () => {
    expect(circled(tree, ellipse(160, 120, 80, 40))).toEqual(["a"]);
  });

  it("drops children when their parent is circled too", () => {
    expect(circled(tree, ellipse(250, 120, 220, 70))).toEqual(["row"]);
  });

  it("returns siblings when the loop covers them but not their parent", () => {
    const wide: Candidate<string>[] = tree.map((c) => (c.item === "row" ? { ...c, rect: { x: 0, y: 100, w: 1000, h: 40 } } : c));
    expect(circled(wide, ellipse(250, 120, 190, 60))).toEqual(["a", "b"]);
  });

  it("returns nothing when the loop only covers part of a big element", () => {
    expect(circled(tree, ellipse(250, 400, 40, 30))).toEqual([]);
  });
});

describe("placePopup", () => {
  const popup = { w: 320, h: 60 };
  const viewport = { w: 1000, h: 800 };

  it("prefers the right side, then left, then below, then above", () => {
    expect(placePopup({ x: 100, y: 100, w: 200, h: 50 }, popup, viewport)).toEqual({ x: 310, y: 100 });
    expect(placePopup({ x: 700, y: 100, w: 250, h: 50 }, popup, viewport)).toEqual({ x: 370, y: 100 });
    expect(placePopup({ x: 100, y: 100, w: 850, h: 50 }, popup, viewport)).toEqual({ x: 100, y: 160 });
    expect(placePopup({ x: 100, y: 700, w: 850, h: 80 }, popup, viewport)).toEqual({ x: 100, y: 630 });
  });

  it("never leaves the viewport", () => {
    const at = placePopup({ x: 900, y: 790, w: 90, h: 5 }, popup, viewport);
    expect(at.x).toBeGreaterThanOrEqual(8);
    expect(at.x + popup.w).toBeLessThanOrEqual(viewport.w - 8);
    expect(at.y + popup.h).toBeLessThanOrEqual(viewport.h - 8);
  });
});
