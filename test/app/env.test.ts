import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { adoptShellEnv, parseEnv, readShellEnv } from "../../src/app/env";
import { isNewer } from "../../src/app/version";

const M = "__MARK__";

describe("parseEnv", () => {
  it("reads NUL-separated entries and ignores what the shell printed around them", () => {
    const out = `Welcome back!\nFAKE=1\n${M}PATH=/a:/b\0MULTI=one\ntwo\0EMPTY=\0WITH_EQ=a=b\0${M}\nbye`;
    expect(parseEnv(out, M)).toEqual({ PATH: "/a:/b", MULTI: "one\ntwo", EMPTY: "", WITH_EQ: "a=b" });
  });

  it("reads one entry per line, joining a value's extra lines back on", () => {
    const out = `${M}PATH=/a:/b\nMULTI=one\n  two\nLAST=x\n${M}`;
    expect(parseEnv(out, M)).toEqual({ PATH: "/a:/b", MULTI: "one\n  two", LAST: "x" });
  });

  it("drops exported shell functions", () => {
    const out = `${M}PATH=/a\0BASH_FUNC_nvm%%=() {  echo hi\n}\0${M}`;
    expect(parseEnv(out, M)).toEqual({ PATH: "/a" });
  });

  it("gives up without both markers or without a PATH", () => {
    expect(parseEnv("PATH=/a", M)).toBeNull();
    expect(parseEnv(`${M}PATH=/a`, M)).toBeNull();
    expect(parseEnv(`${M}HOME=/root\0${M}`, M)).toBeNull();
  });
});

describe.skipIf(process.platform === "win32")("readShellEnv", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "codecork-env-"));
  afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));
  const shell = (name: string, body: string): string => {
    const file = path.join(dir, name);
    fs.writeFileSync(file, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
    return file;
  };

  it("returns what a login shell exports, noise and all", async () => {
    // Stands in for a shell whose startup files print a banner and set up PATH.
    const sh = shell("noisy", `echo "banner PATH=/wrong"\nPATH="/from/profile:$PATH"; FROM_RC="a b"; export PATH FROM_RC\neval "$2"`);
    const env = await readShellEnv(sh);
    expect(env?.FROM_RC).toBe("a b");
    expect(env?.PATH?.startsWith("/from/profile:")).toBe(true);
    // Set only for the probe; not part of the user's environment.
    expect(env).not.toHaveProperty("DISABLE_AUTO_UPDATE");
  });

  it("gives up on a shell that hangs, and kills it", async () => {
    const pidFile = path.join(dir, "pid");
    const sh = shell("hang", `echo $$ > "${pidFile}"\nexec sleep 30`);
    const started = Date.now();
    expect(await readShellEnv(sh, 400)).toBeNull();
    expect(Date.now() - started).toBeLessThan(3000);
    const pid = Number(fs.readFileSync(pidFile, "utf8"));
    await new Promise((r) => setTimeout(r, 100));
    expect(() => process.kill(pid, 0)).toThrow();
  });

  it("survives a shell that does not exist", async () => {
    expect(await readShellEnv(path.join(dir, "missing"))).toBeNull();
  });

  it("adopts the shell's environment into process.env, and never throws", async () => {
    const before = { ...process.env };
    try {
      process.env.SHELL = shell("rc", `ADOPTED_BY_TEST=yes; export ADOPTED_BY_TEST\neval "$2"`);
      process.env.CODECORK_SHELL_ENV = "1";
      const lines: string[] = [];
      await adoptShellEnv((l) => lines.push(l));
      expect(process.env.ADOPTED_BY_TEST).toBe("yes");
      expect(lines.join("\n")).toMatch(/adopted \d+ variables/);

      process.env.SHELL = shell("broken", "exit 3");
      await adoptShellEnv((l) => lines.push(l), 1000);
      expect(lines.at(-1)).toMatch(/could not read it/);
    } finally {
      for (const key of Object.keys(process.env)) if (!(key in before)) delete process.env[key];
      Object.assign(process.env, before);
    }
  });
});

describe("isNewer", () => {
  it("compares release versions", () => {
    expect(isNewer("0.3.0", "0.2.0")).toBe(true);
    expect(isNewer("v0.2.1", "0.2.0")).toBe(true);
    expect(isNewer("1.0.0", "0.99.99")).toBe(true);
    expect(isNewer("0.10.0", "0.9.0")).toBe(true);
    expect(isNewer("0.2.0", "0.2.0")).toBe(false);
    expect(isNewer("0.1.9", "0.2.0")).toBe(false);
  });

  it("puts pre-releases before their release", () => {
    expect(isNewer("1.0.0", "1.0.0-beta.2")).toBe(true);
    expect(isNewer("1.0.0-beta.2", "1.0.0")).toBe(false);
    expect(isNewer("1.0.0-beta.10", "1.0.0-beta.2")).toBe(true);
    expect(isNewer("1.0.0-beta", "1.0.0-alpha.5")).toBe(true);
    expect(isNewer("1.0.0-beta.1", "1.0.0-beta")).toBe(true);
  });

  it("never calls something it cannot read newer", () => {
    expect(isNewer("nightly", "0.2.0")).toBe(false);
    expect(isNewer("1.2", "0.2.0")).toBe(false);
    expect(isNewer("9.9.9", "dev")).toBe(false);
  });
});
