import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const project = fileURLToPath(new URL("../", import.meta.url));
const result = spawnSync(process.execPath, [
  "node_modules/typescript/bin/tsc", "--noEmit", "--target", "ES2023", "--module", "NodeNext",
  "--moduleResolution", "NodeNext", "--strict", "--exactOptionalPropertyTypes", "--noUncheckedIndexedAccess",
  "--skipLibCheck", "--allowImportingTsExtensions", "--verbatimModuleSyntax", "--erasableSyntaxOnly",
  "bin/pi-harness.ts",
], { cwd: project, stdio: "inherit", shell: false, timeout: 30_000 });
if (result.error) { console.error("Launcher typecheck could not complete:", result.error.message); process.exitCode = 1; }
else process.exitCode = result.status ?? 1;
