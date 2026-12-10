/** startHost, the one entry point Electron and `node dist/server.js` share: the whole host with every service registered. */
import * as fs from "node:fs";
import * as net from "node:net";
import * as path from "node:path";
import { describe, expect, it } from "vitest";
import { startHost, type Host } from "../../src/host";
import type { AppState } from "../../src/shell/protocol";
import { FAKE, FakeLog, makeProject, tmp, waitFor } from "../fixtures/harness";
import { makeDist } from "../fixtures/host";

const log = new FakeLog();

function dataDir(): string {
  const dir = tmp("codecork-data-");
  fs.writeFileSync(path.join(dir, "settings.json"), JSON.stringify({ claudePath: FAKE, projectsFolder: tmp("codecork-projects-") }));
  return dir;
}

const state = (host: Host): Promise<AppState> => host.app.call("app", "state", []) as Promise<AppState>;

describe("startHost", () => {
  it("serves the window on a loopback port and answers calls, then stops cleanly", async () => {
    const host = await startHost({ dataDir: dataDir(), dist: makeDist(), version: "1.2.3", port: 0, token: "boot-token", fresh: true });
    try {
      expect(host.port).toBeGreaterThan(0);
      expect(host.origin).toBe(`http://127.0.0.1:${host.port}`);
      expect(host.url).toBe(`${host.origin}/?t=boot-token`);
      const redirect = await fetch(host.url, { redirect: "manual" });
      expect(redirect.status).toBe(302);
      const page = await fetch(host.origin, { headers: { cookie: "codecork=boot-token" } });
      expect(page.status).toBe(200);
      expect(await page.text()).toContain("window.__BOOT__=");
      expect(await state(host)).toMatchObject({ version: "1.2.3", project: null });
      // The files service is there, and like every service refuses to work without a project.
      await expect(host.app.call("files", "list", [])).rejects.toThrow("No project is open");
      await expect(host.app.call("nope", "x", [])).rejects.toThrow("Unknown call nope.x");
    } finally {
      const stopping = host.stop();
      expect(host.stop()).toBe(stopping);
      await stopping;
    }
    await expect(fetch(host.origin)).rejects.toThrow();
  });

  it("opens the folder it is given, and next time the one that was open last, unless told to start fresh", async () => {
    const dir = dataDir();
    const dist = makeDist();
    const root = makeProject();
    log.clear();
    const first = await startHost({ dataDir: dir, dist, version: "t", port: 0, fresh: true, open: root });
    await waitFor(async () => (await state(first)).project?.path === root, "the project to open");
    expect(first.url).toMatch(/\?t=[0-9a-f]{48}$/);
    await first.stop();
    await log.gone();

    const second = await startHost({ dataDir: dir, dist, version: "t", port: 0 });
    await waitFor(async () => (await state(second)).project?.path === root, "the last project to come back");
    expect((await state(second)).projects).toMatchObject([{ path: root, current: true }]);
    await second.stop();

    const third = await startHost({ dataDir: dir, dist, version: "t", port: 0, fresh: true });
    await new Promise((r) => setTimeout(r, 50));
    expect((await state(third)).project).toBeNull();
    expect((await state(third)).projects).toMatchObject([{ path: root }]);
    await third.stop();
    await log.gone();
  });

  it("fails to start, without leaving anything behind, when its port is taken", async () => {
    const blocker = net.createServer();
    const port = await new Promise<number>((resolve) => blocker.listen(0, "127.0.0.1", () => resolve((blocker.address() as net.AddressInfo).port)));
    try {
      await expect(startHost({ dataDir: dataDir(), dist: makeDist(), version: "t", port, fresh: true })).rejects.toThrow(/EADDRINUSE/);
    } finally {
      await new Promise((r) => blocker.close(r));
    }
  });
});
