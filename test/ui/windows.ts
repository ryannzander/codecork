/** What the window tests share: reading groups out of a layout snapshot, and checking the layout after each step. */
import { expect, type AppPage, type GroupSnap, type LayoutSnap } from "./harness";

export const live = (s: LayoutSnap): GroupSnap[] => s.groups.filter((g) => !g.gone);
export const focused = (s: LayoutSnap): GroupSnap => {
  const g = s.groups.find((x) => x.focused);
  if (!g) throw new Error("no group is focused");
  return g;
};
export const groupOf = (s: LayoutSnap, pane: string): GroupSnap => {
  const g = s.groups.find((x) => x.tabs.some((t) => t.pane === pane));
  if (!g) throw new Error(`${pane} is not open`);
  return g;
};
export const tabs = (g: GroupSnap): string[] => g.tabs.map((t) => t.pane);
export const all = (s: LayoutSnap): string[] => s.groups.flatMap(tabs).sort();
export const boxes = (s: LayoutSnap): Record<string, number[]> => Object.fromEntries(s.groups.map((g) => [g.id, [g.rect.x, g.rect.y, g.rect.w, g.rect.h].map((n) => Math.round(n))]));

/** The layout after an operation: settled, sound, and with the keyboard in the pane that is in front. */
export async function after(app: AppPage, opts: { keyboard?: boolean } = {}): Promise<LayoutSnap> {
  const s = await app.layout();
  if (opts.keyboard !== false) await keyboardIn(app, focused(s).active);
  return s;
}

/** Waits for the keyboard focus to be inside a pane (terminals and editors take it a moment after they load). */
export async function keyboardIn(app: AppPage, pane: string): Promise<void> {
  await expect.poll(async () => (await app.snap()).focus.pane, { message: `the keyboard should be in ${pane}` }).toBe(pane);
}

/** Says something in the chat, so that it is no longer the empty chat a "new chat" would reuse. */
export async function talk(app: AppPage): Promise<string> {
  const chat = await app.send("FAKE:chat-plain hello");
  await app.idle(chat);
  return `chat:${chat}`;
}

/** A bottom group with three tabs: two terminals and the log. */
export async function bottom(app: AppPage): Promise<LayoutSnap> {
  await app.press("mod+j");
  await expect(app.tab("term:1")).toBeVisible();
  await app.press("mod+shift+j");
  await expect(app.tab("term:2")).toBeVisible();
  await app.run("Show the dev server log");
  await expect(app.tab("logs")).toBeVisible();
  const s = await after(app);
  expect(tabs(groupOf(s, "logs"))).toEqual(["term:1", "term:2", "logs"]);
  expect(focused(s).active).toBe("logs");
  return s;
}
