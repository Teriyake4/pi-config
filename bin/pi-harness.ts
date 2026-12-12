#!/usr/bin/env node --experimental-strip-types
import { fileURLToPath } from "node:url";
import { resolve } from "node:path";
import { assertSdkVersion, SDK_VERSION } from "../core/pi/sdk.ts";
import { nativeSafety, NativeSafetyUnavailableError } from "../native/index.ts";

const help = `Managed Pi harness (reviewed exact Pi versions: 1.4.0 or 1.6.0)

node --experimental-strip-types bin/pi-harness.ts --provider PROVIDER --model MODEL [--console]
  [--container-runtime /absolute/path/to/docker --image LOCAL_IMAGE]
node --experimental-strip-types bin/pi-harness.ts --list-sessions
node --experimental-strip-types bin/pi-harness.ts --resume <root-id|latest> [--console]

Default UI: a controlled Pi-component terminal UI, not stock InteractiveMode.
--console: explicit line-oriented fallback (no custom TUI components).
--check: verify native safety, the installed SDK and controlled resources without a model request.
Build native safety first: node native/build.mjs (local compiler/Node headers; no download).
--help: show this help.

Model credentials are read from supported provider environment variables, never metadata.
No ordinary Pi resource discovery, native tools, clipboard attachments, or host shell fallback.
Commands are denied unless a container runtime and prebuilt local image are explicitly supplied.
Resume preserves the saved root/tree, model/profile and working copies. No task auto-runs.
Only provenance-checked visible history is projected; raw replay and unsupported history reject.
Historical tool/thinking/attachment bodies are not replayed; reattach sources for fresh context.
`;

export async function main(args: readonly string[] = process.argv.slice(2)): Promise<void> {
  if (args.includes("--help")) { process.stdout.write(help); return; }
  await assertSdkVersion();
  if (args.length === 1 && args[0] === "--check") {
    const { protocol } = nativeSafety();
    const { createControlledLoader } = await import("../core/pi/sdk.ts");
    const loader = await createControlledLoader(process.cwd(), []);
    if (loader.getExtensions().errors.length || loader.getAgentsFiles().agentsFiles.length || loader.getSkills().skills.length) throw new Error("Controlled resource loader check failed.");
    process.stdout.write(`Pi ${SDK_VERSION} and native safety protocol ${protocol} verified. Controlled inline-only resource loading passed; no model/network request made.\n`);
    return;
  }
  if (args.length === 1 && args[0] === "--managed-worker") {
    const { createJsonlTransport } = await import("../core/pi/rpc.ts");
    const { runManagedWorker } = await import("../core/pi/workers.ts");
    const transport = createJsonlTransport(process.stdin, process.stdout);
    try { await runManagedWorker(transport); } finally { await transport.close(); }
    return;
  }
  if (args.length === 1 && args[0] === "--list-sessions") {
    const { listManagedSessions } = await import("../core/pi/recovery.ts");
    process.stdout.write(`${JSON.stringify(await listManagedSessions(process.cwd()), null, 2)}\n`);
    return;
  }
  let provider: string | undefined, model: string | undefined, runtimePath: string | undefined, image: string | undefined, resume: string | undefined;
  let presentation: "tui" | "console" = "tui";
  for (let index = 0; index < args.length; index++) {
    const flag = args[index];
    if (flag === "--console") { presentation = "console"; continue; }
    if (!["--provider", "--model", "--container-runtime", "--image", "--resume"].includes(flag ?? "")) throw new Error("Unknown launcher option. Use --help.");
    const value = args[++index];
    if (!value || value.startsWith("--")) throw new Error("Launcher option requires a value. Use --help.");
    if (flag === "--provider") provider = value;
    else if (flag === "--model") model = value;
    else if (flag === "--container-runtime") runtimePath = value;
    else if (flag === "--image") image = value;
    else resume = value;
  }
  if (resume && (provider || model)) throw new Error("Managed resume preserves the saved model; omit --provider and --model.");
  if (!resume && (!provider || !model)) throw new Error("Explicit --provider and --model are required. Use --help.");
  if (Boolean(runtimePath) !== Boolean(image)) throw new Error("Container runtime and prebuilt local image must be configured together.");
  if (presentation === "tui" && (!process.stdin.isTTY || !process.stdout.isTTY)) throw new Error("The managed TUI requires a terminal. Use --console explicitly for non-TTY input.");
  const { composeManaged } = await import("../core/runtime/composition.ts");
  const launch = await composeManaged({ projectDirectory: process.cwd(), ...(resume ? { resume } : { model: { provider: provider!, id: model! } }), presentation, ...(runtimePath && image ? { container: { runtimePath, image } } : {}) });
  process.stdout.write(`Managed root ${launch.runtime.scope.rootAgentId}${resume ? " resumed; no tasks restarted" : ""}.\n`);
  const shutdown = (): void => { void launch.close().catch(() => { process.exitCode = 1; }); };
  process.once("SIGINT", shutdown); process.once("SIGTERM", shutdown);
  try { await launch.wait(); }
  finally { process.off("SIGINT", shutdown); process.off("SIGTERM", shutdown); await launch.close(); }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  void main().catch((error: unknown) => {
    // Never print nested SDK errors: some providers include auth request details.
    const safe = error instanceof NativeSafetyUnavailableError ? error.message : error instanceof Error && /^(Explicit --provider|Unknown launcher|Launcher option|Container runtime and|The managed TUI|All eight pinned|Managed harness requires|Configured container isolation|Restored model context|Managed resume|Managed history|Legacy managed-owner.lock)/.test(error.message) ? error.message : "Managed startup/session failed; no insecure fallback was opened.";
    process.stderr.write(`${safe}\n`); process.exitCode = 1;
  });
}
