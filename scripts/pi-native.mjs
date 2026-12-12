import { readFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { spawn } from "node:child_process";


const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
let sdkDirectory = dirname(fileURLToPath(import.meta.resolve("@earendil-works/pi-coding-agent")));
let sdkPackageJson;
while (sdkDirectory !== dirname(sdkDirectory)) {
  const candidate = resolve(sdkDirectory, "package.json");
  if (existsSync(candidate)) {
    const manifest = JSON.parse(await readFile(candidate, "utf8"));
    if (manifest.name === "@earendil-works/pi-coding-agent") {
      sdkPackageJson = candidate;
      break;
    }
  }
  sdkDirectory = dirname(sdkDirectory);
}
if (!sdkPackageJson) throw new Error("Could not locate the installed @earendil-works/pi-coding-agent package manifest.");
const sdk = JSON.parse(await readFile(sdkPackageJson, "utf8"));
const binPath = typeof sdk.bin === "string" ? sdk.bin : sdk.bin?.pi;
if (!binPath) throw new Error("Installed Pi SDK package does not declare a 'pi' executable.");

const cliPath = resolve(dirname(sdkPackageJson), binPath);
const extensions = [
  "extensions/edit-review/index.ts",
  "extensions/sandbox/index.ts",
  "extensions/tool-profiles/index.ts",
  "extensions/subagents/index.ts",
  "extensions/steering/index.ts",
  "extensions/context-attachments/index.ts",
];
// `--no-extensions` also drops Pi's built-in extensions; re-enable the ones profiles manage. Pi's MCP
// extension is loaded through pi-config's profiled wrapper (not `builtin:mcp`), so unselected MCP
// tools are hidden from the model, Code Mode and tool_search.
const builtins = [resolve(projectRoot, "core/pi/controlled-mcp-extension.ts"), "builtin:codemode", "builtin:tool-search"];
const args = [cliPath, "--no-extensions", ...builtins.flatMap((path) => ["--extension", path]),
  ...extensions.flatMap((path) => ["--extension", resolve(projectRoot, path)]), ...process.argv.slice(2)];
const child = spawn(process.execPath, args, { cwd: process.cwd(), env: process.env, stdio: "inherit" });
child.on("error", (error) => {
  console.error(`Could not start installed Pi CLI: ${error.message}`);
  process.exitCode = 1;
});
child.on("exit", (code, signal) => {
  if (signal) process.kill(process.pid, signal);
  else process.exitCode = code ?? 1;
});
