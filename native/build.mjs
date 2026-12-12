import { existsSync } from "node:fs";
import { mkdir, rename } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";

if (!["darwin", "linux"].includes(process.platform)) throw new Error("Native filesystem safety requires macOS or Linux; no fallback is provided.");
const directory = dirname(fileURLToPath(import.meta.url));
const candidates = [process.env.PI_NODE_INCLUDE, "/opt/homebrew/include/node", "/usr/include/node", "/usr/local/include/node", resolve(dirname(process.execPath), "../include/node")].filter(Boolean);
const include = candidates.find((path) => existsSync(join(path, "node_api.h")));
if (!include) throw new Error("Local Node N-API headers are required. Set PI_NODE_INCLUDE; no download is attempted.");
const output = join(directory, ".build", `${process.platform}-${process.arch}`);
await mkdir(output, { recursive: true });
const temporary = join(output, `fs-safety-${process.pid}.node`);
const arguments_ = ["-std=c11", "-O2", "-Wall", "-Wextra", "-Werror", "-DNAPI_VERSION=8", "-fPIC", "-I", include,
  ...(process.platform === "darwin" ? ["-bundle", "-undefined", "dynamic_lookup"] : ["-shared"]), join(directory, "fs-safety.c"), "-o", temporary];
const result = spawnSync(process.env.CC ?? "cc", arguments_, {
  stdio: "inherit",
  env: { ...process.env, TMPDIR: output, TMP: output, TEMP: output, CLANG_MODULE_CACHE_PATH: join(output, "module-cache") },
});
if (result.status !== 0) throw new Error(`Native build failed (${result.status}). No unsafe backend will be selected.`);
await rename(temporary, join(output, "fs-safety.node"));
console.log(`Built ${join(output, "fs-safety.node")}`);
