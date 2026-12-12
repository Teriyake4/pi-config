// Offline development setup only; package.json retains portable registry pins.
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { lstat, mkdir, readFile, readdir, realpath, symlink } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const project = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const sdkArgument = process.argv[2];
if (!sdkArgument) {
  throw new Error("Usage: npm run bootstrap:local -- /absolute/path/to/@earendil-works/pi-coding-agent [npm-cache-directory]");
}
const sdk = await realpath(sdkArgument);
const sdkPackage = JSON.parse(await readFile(join(sdk, "package.json"), "utf8"));
const supportedPiVersions = ["1.4.0", "1.6.0"];
if (sdkPackage.name !== "@earendil-works/pi-coding-agent" || !supportedPiVersions.includes(sdkPackage.version)) {
  throw new Error(`Expected the actual @earendil-works/pi-coding-agent ${supportedPiVersions.join(" or ")} installation.`);
}
const cache = resolve(process.argv[3] ?? join(homedir(), ".npm"), "_cacache");
const wanted = new Map([
  ["typescript", { version: "5.9.3", tarball: "typescript/-/typescript-5.9.3.tgz" }],
  ["@types/node", { version: "22.19.19", tarball: "@types/node/-/node-22.19.19.tgz" }],
  ["undici-types", { version: "6.21.0", tarball: "undici-types/-/undici-types-6.21.0.tgz" }],
]);
const entries = new Map();
for (const file of await readdir(join(cache, "index-v5"), { recursive: true, withFileTypes: true })) {
  if (!file.isFile()) continue;
  const text = await readFile(join(file.parentPath, file.name), "utf8");
  for (const line of text.split("\n")) {
    const tab = line.indexOf("\t");
    if (tab === -1) continue;
    let entry;
    try { entry = JSON.parse(line.slice(tab + 1)); } catch { continue; }
    for (const [name, pin] of wanted) {
      if (entry.key !== `make-fetch-happen:request-cache:https://registry.npmjs.org/${pin.tarball}`) continue;
      if (entry.integrity && (!entries.has(name) || entry.time > entries.get(name).time)) entries.set(name, entry);
    }
  }
}

for (const [name, pin] of wanted) {
  const destination = join(project, "node_modules", name);
  if (existsSync(join(destination, "package.json"))) {
    if ((await lstat(destination)).isSymbolicLink()) throw new Error(`Refusing package symlink: ${destination}`);
    const installed = JSON.parse(await readFile(join(destination, "package.json"), "utf8"));
    if (installed.version !== pin.version) throw new Error(`${name}: expected ${pin.version}, found ${installed.version}`);
    continue;
  }
  const entry = entries.get(name);
  if (!entry) throw new Error(`Offline npm cache is missing ${name}@${pin.version}. No download attempted.`);
  const match = /^sha512-([A-Za-z0-9+/=]+)$/.exec(entry.integrity);
  if (!match) throw new Error(`Unsupported cached integrity for ${name}`);
  const digest = Buffer.from(match[1], "base64").toString("hex");
  const archive = join(cache, "content-v2", "sha512", digest.slice(0, 2), digest.slice(2, 4), digest.slice(4));
  const bytes = await readFile(archive);
  if (createHash("sha512").update(bytes).digest("hex") !== digest) throw new Error(`Corrupt cached tarball: ${name}`);
  const listing = spawnSync("tar", ["-tzf", archive], { encoding: "utf8" });
  if (listing.status !== 0) throw new Error(listing.stderr || `Cannot inspect cached ${name}`);
  for (const path of listing.stdout.trim().split("\n")) {
    if (path.startsWith("/") || path.split("/").includes("..")) throw new Error(`Unsafe archive path: ${path}`);
  }
  await mkdir(destination, { recursive: true });
  const unpack = spawnSync("tar", ["-xzf", archive, "--strip-components=1", "-C", destination], { encoding: "utf8" });
  if (unpack.status !== 0) throw new Error(unpack.stderr || `Cannot extract cached ${name}`);
  const installed = JSON.parse(await readFile(join(destination, "package.json"), "utf8"));
  if (installed.name !== name || installed.version !== pin.version) throw new Error(`Cached package mismatch: ${name}`);
  console.log(`Extracted cached ${name}@${pin.version}`);
}

const link = join(project, "node_modules", "@earendil-works", "pi-coding-agent");
await mkdir(dirname(link), { recursive: true });
try {
  await lstat(link);
  if (await realpath(link) !== sdk) throw new Error(`Refusing to replace existing SDK installation: ${link}`);
} catch (error) {
  if (error.code !== "ENOENT") throw error;
  await symlink(sdk, link, "dir");
}
console.log(`Linked actual Pi ${sdkPackage.version} SDK: ${sdk}`);
console.log("Ready: npm run check (no network, no scripts from cached packages).");
