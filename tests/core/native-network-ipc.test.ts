import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import type { Writable } from "node:stream";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { attachNetworkAsks } from "../../core/execution/os-backend.ts";
import { NetworkPermissions, type NetworkChoice, type SandboxNetworkSettings } from "../../core/policy/network.ts";

// Real os-worker child over the private IPC channel; injected runtime calls the ask callback, then
// reports the answers through the (unsandboxed, fixture-only) "wrapped" command's exit code.
const worker = fileURLToPath(new URL("../../core/execution/os-worker.ts", import.meta.url));
const settings: SandboxNetworkSettings = { allowedDomains: ["ok.com"], deniedDomains: ["evil.com"], allowAll: false };

function runtimeModule(hosts: string[]): string {
  return "data:text/javascript," + encodeURIComponent(`let answers = [];
  export const SandboxManager = {
    checkDependencies() { return { errors: [], warnings: [] }; },
    async initialize(_config, ask) { for (const host of ${JSON.stringify(hosts)}) answers.push(await ask({ host, port: 443 })); },
    async wrapWithSandbox() { return 'printf %s ' + JSON.stringify(answers.join(',')); },
    cleanupAfterCommand() {}, async reset() {},
  };`);
}
async function run(t: test.TestContext, hosts: string[], choice: NetworkChoice | "hang", opts: { endAfterFirstAsk?: boolean; disconnect?: boolean } = {}) {
  // detached like DefaultNativeSupervisor: the worker signals its own process group on parent loss.
  const child = spawn(process.execPath, ["--experimental-strip-types", worker], { stdio: ["ignore", "pipe", "pipe", "pipe", "ipc"], detached: true });
  t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL"); });
  const closed = once(child, "close"), exited = once(child, "exit");
  let output = "";
  child.stdout!.on("data", chunk => { output += chunk; });
  child.stderr!.resume();
  const asked: string[] = [];
  const permissions = new NetworkPermissions({ settings, agentDir: "/nonexistent", projectTrusted: false,
    prompt: async (request, signal) => {
      asked.push(request.host);
      if (opts.disconnect) { child.disconnect(); return new Promise(resolve => signal.addEventListener("abort", () => resolve(undefined))); }
      if (opts.endAfterFirstAsk) { invocation.end(); return "session"; }
      if (choice === "hang") return new Promise(resolve => signal.addEventListener("abort", () => resolve(undefined)));
      return choice;
    } });
  const invocation = attachNetworkAsks(child, permissions.begin("root"));
  child.on("message", message => {
    const type = (message as { type: string }).type;
    if (type.startsWith("command-") && child.connected) child.send({ type: "cleanup" });
  });
  (child.stdio[3] as Writable).end(JSON.stringify({ runtimeModule: runtimeModule(hosts),
    scope: { command: "true", cwd: process.cwd(), env: {}, read: [], write: [], deny: [], hosts: ["ok.com"], askNetwork: true } }));
  await (opts.disconnect ? exited : closed);
  invocation.end();
  return { output, asked, permissions };
}

test("IPC: worker asks are forwarded and answered; denied never prompted; once covers repeats", async t => {
  const { output, asked } = await run(t, ["new.com", "evil.com", "new.com", "ok.com"], "once");
  assert.equal(output, "true,false,true,true");
  assert.deepEqual(asked, ["new.com"]);
});
test("IPC: abort denies", async t => {
  assert.equal((await run(t, ["new.com"], "abort")).output, "false");
});
test("IPC: cancellation (invocation ended mid-prompt) denies and grants nothing", async t => {
  const { output, permissions } = await run(t, ["new.com", "new.com"], "session", { endAfterFirstAsk: true });
  assert.equal(output, "false,false");
  assert.ok(!permissions.current().allowedDomains.includes("new.com"));
});
test("IPC: parent disconnect makes the worker deny", async t => {
  const { asked, output } = await run(t, ["new.com"], "hang", { disconnect: true });
  assert.deepEqual(asked, ["new.com"]);
  assert.equal(output, "", "worker never ran the command after losing its parent");
});
