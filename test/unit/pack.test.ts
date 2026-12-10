/** build/pack.cjs and build/signing.cjs: the packaging settings follow the signing credentials in the environment, and nothing else. */
import { execFileSync } from "node:child_process";
import * as path from "node:path";
import { describe, expect, it } from "vitest";

const REPO = path.resolve(__dirname, "../..");
const SIGNING = /^(CSC_|WIN_CSC_|APPLE_|AZURE_)/;

interface Loaded {
  config: { extends: string; forceCodeSigning: boolean; mac: Record<string, unknown>; win?: { azureSignOptions?: Record<string, string> } };
  plan: { mac: string; windows: string };
  env: Record<string, string>;
}

/** Loads the config in a fresh process that believes it is on the given platform. */
function load(platform: string, env: Record<string, string> = {}): Loaded {
  const clean = Object.fromEntries(Object.entries(process.env).filter(([name]) => !SIGNING.test(name)));
  const code = `
    Object.defineProperty(process, "platform", { value: ${JSON.stringify(platform)} });
    const config = require("./build/pack.cjs");
    const env = Object.fromEntries(Object.entries(process.env).filter(([n]) => ${SIGNING}.test(n)));
    console.log(JSON.stringify({ config, plan: require("./build/signing.cjs").plan, env }));`;
  return JSON.parse(execFileSync(process.execPath, ["-e", code], { cwd: REPO, env: { ...clean, ...env }, encoding: "utf8" })) as Loaded;
}

const MAC = { CSC_LINK: "base64cert", CSC_KEY_PASSWORD: "pw" };
const APPLE = { APPLE_ID: "a@example.com", APPLE_APP_SPECIFIC_PASSWORD: "abcd", APPLE_TEAM_ID: "TEAM123456" };
const AZURE = {
  AZURE_TENANT_ID: "t",
  AZURE_CLIENT_ID: "c",
  AZURE_CLIENT_SECRET: "s",
  AZURE_SIGN_ENDPOINT: "https://eus.codesigning.azure.net",
  AZURE_SIGN_ACCOUNT: "acct",
  AZURE_SIGN_PROFILE: "profile",
  AZURE_SIGN_PUBLISHER: "CodeCork",
};

describe("packaging and signing", () => {
  it("with no credentials: ad-hoc on macOS, unsigned on Windows, and no looking in the keychain", () => {
    for (const platform of ["darwin", "win32", "linux"]) {
      const { config, plan, env } = load(platform);
      expect(config.extends).toBe("electron-builder.yml");
      expect(config.forceCodeSigning, platform).toBe(false);
      expect(config.mac).toEqual({ identity: "-", hardenedRuntime: false, notarize: false });
      expect(config.win).toBeUndefined();
      expect(plan).toEqual({ mac: "ad-hoc", windows: "unsigned" });
      expect(env.CSC_IDENTITY_AUTO_DISCOVERY).toBe("false");
    }
  });

  it("empty credentials, as CI passes for secrets that do not exist, count as none and are removed", () => {
    const empty = Object.fromEntries([...Object.keys(MAC), ...Object.keys(APPLE), ...Object.keys(AZURE), "WIN_CSC_LINK", "WIN_CSC_KEY_PASSWORD"].map((n) => [n, n.length % 2 ? "" : "  "]));
    for (const platform of ["darwin", "win32"]) {
      const { config, plan, env } = load(platform, empty);
      expect(plan).toEqual({ mac: "ad-hoc", windows: "unsigned" });
      expect(config.mac.identity).toBe("-");
      expect(Object.keys(env)).toEqual(["CSC_IDENTITY_AUTO_DISCOVERY"]);
    }
  });

  it("a Developer ID certificate signs with the hardened runtime; notarizing needs the Apple account too", () => {
    const signed = load("darwin", MAC);
    expect(signed.plan.mac).toBe("signed, NOT notarized");
    expect(signed.config.forceCodeSigning).toBe(true);
    expect(signed.config.mac).toEqual({ hardenedRuntime: true, entitlements: "build/entitlements.mac.plist", entitlementsInherit: "build/entitlements.mac.plist", notarize: false });
    // The certificate is found by looking in the keychain the packager makes for it.
    expect(signed.env.CSC_IDENTITY_AUTO_DISCOVERY).toBeUndefined();

    for (const account of [APPLE, { APPLE_API_KEY: "/k.p8", APPLE_API_KEY_ID: "id", APPLE_API_ISSUER: "iss" }]) {
      const full = load("darwin", { ...MAC, ...account });
      expect(full.plan.mac).toBe("signed and notarized");
      expect(full.config.mac).not.toHaveProperty("notarize");
      expect(full.config.mac).not.toHaveProperty("identity");
    }
    // Part of an Apple account is not one.
    expect(load("darwin", { ...MAC, APPLE_ID: "a@example.com" }).plan.mac).toBe("signed, NOT notarized");
    // An Apple account with no certificate signs nothing.
    expect(load("darwin", APPLE).config.mac).toEqual({ identity: "-", hardenedRuntime: false, notarize: false });
  });

  it("a Mac certificate does nothing on Windows or Linux, and a Windows one nothing on macOS", () => {
    for (const platform of ["win32", "linux"]) {
      const { config, plan, env } = load(platform, { ...MAC, ...APPLE });
      expect(plan.mac).toBe("ad-hoc");
      expect(config.forceCodeSigning).toBe(false);
      expect(env.CSC_IDENTITY_AUTO_DISCOVERY).toBe("false");
    }
    const onMac = load("darwin", { WIN_CSC_LINK: "pfx", WIN_CSC_KEY_PASSWORD: "pw", ...AZURE });
    expect(onMac.plan).toEqual({ mac: "ad-hoc", windows: "unsigned" });
    expect(onMac.config.win).toBeUndefined();
  });

  it("Windows signs with a certificate file, or with Azure Trusted Signing when all of its settings are there", () => {
    const file = load("win32", { WIN_CSC_LINK: "pfx", WIN_CSC_KEY_PASSWORD: "pw" });
    expect(file.plan.windows).toBe("signed");
    expect(file.config.forceCodeSigning).toBe(true);
    expect(file.config.win).toBeUndefined();

    const azure = load("win32", AZURE);
    expect(azure.plan.windows).toBe("signed (Azure Trusted Signing)");
    expect(azure.config.win?.azureSignOptions).toEqual({ publisherName: "CodeCork", endpoint: "https://eus.codesigning.azure.net", codeSigningAccountName: "acct", certificateProfileName: "profile" });

    const { AZURE_SIGN_PROFILE: _gone, ...partial } = AZURE;
    const missing = load("win32", partial);
    expect(missing.plan.windows).toBe("unsigned");
    expect(missing.config.win).toBeUndefined();
  });
});
