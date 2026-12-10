/**
 * npm installs the terminal's native module (@lydell/node-pty) only for the
 * machine it runs on. Building the app for another architecture, as the macOS
 * job does for Intel on an Apple Silicon runner, needs that architecture's
 * package as well. This fetches exactly the tarball package-lock.json pins,
 * checks it against the lock's hash, and unpacks it into node_modules.
 *
 *   node build/add-native.mjs darwin-x64
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";

const target = process.argv[2];
if (!/^[a-z0-9]+-[a-z0-9]+$/.test(target ?? "")) throw new Error("usage: node build/add-native.mjs <platform>-<arch>");
const name = `@lydell/node-pty-${target}`;
const dest = path.join("node_modules", name);
const entry = JSON.parse(fs.readFileSync("package-lock.json", "utf8")).packages[`node_modules/${name}`];
if (!entry?.resolved || !entry.integrity) throw new Error(`${name} is not in package-lock.json`);

if (fs.existsSync(path.join(dest, "package.json"))) {
  console.log(`${name} is already installed`);
} else {
  const res = await fetch(entry.resolved);
  if (!res.ok) throw new Error(`${entry.resolved} answered ${res.status}`);
  const tarball = Buffer.from(await res.arrayBuffer());
  const [algorithm, expected] = entry.integrity.split("-", 2);
  if (createHash(algorithm).update(tarball).digest("base64") !== expected) throw new Error(`${name}: the download does not match package-lock.json`);
  fs.mkdirSync(dest, { recursive: true });
  execFileSync("tar", ["-xzf", "-", "-C", dest, "--strip-components=1"], { input: tarball });
  console.log(`${name}@${entry.version} added`);
}
