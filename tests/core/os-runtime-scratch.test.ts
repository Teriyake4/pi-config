import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Writable } from "node:stream";
import { fileURLToPath } from "node:url";
import test from "node:test";
import type { NativeScope } from "../../core/execution/os-runtime.ts";
import { generateProxyEnvVars } from "@anthropic-ai/sandbox-runtime/dist/sandbox/sandbox-utils.js";
import { canonicalCommandTempBase } from "../../core/execution/command-temp.ts";


const worker = fileURLToPath(new URL("../../core/execution/os-worker.ts", import.meta.url));

async function invoke(scope: NativeScope, t: test.TestContext): Promise<{ output: string; messages: { type: string; code?: number }[] }> {
  const runtimeModule = "data:text/javascript," + encodeURIComponent(`
    let allowedWrite;
    const quote = value => "'" + value.replaceAll("'", "'\\\\''") + "'";
    export const SandboxManager = {
      checkDependencies() { return { errors: [], warnings: [] }; },
      initialize(config) { allowedWrite = config.filesystem.allowWrite; },
      wrapWithSandbox() {
        const report = JSON.stringify({ runtimeScratch: process.env.CLAUDE_CODE_TMPDIR, allowedWrite });
        return "printf '%s' " + quote(report);
      },
      cleanupAfterCommand() {}, reset() {},
    };
  `);
  const child = spawn(process.execPath, ["--experimental-strip-types", worker], {
    env: { ...process.env, CLAUDE_CODE_TMPDIR: "/caller-controlled-path" },
    stdio: ["ignore", "pipe", "pipe", "pipe", "ipc"],
  });
  t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL"); });
  const closed = once(child, "close");
  let output = "";
  child.stdout!.setEncoding("utf8").on("data", chunk => { output += chunk; });
  child.stderr!.resume();
  const messages: { type: string; code?: number }[] = [];
  child.on("message", message => {
    const record = message as (typeof messages)[number];
    messages.push(record);
    if (record.type.startsWith("command-")) child.send({ type: "cleanup" });
  });
  (child.stdio[3] as Writable).end(JSON.stringify({ runtimeModule, scope }));
  await closed;
  return { output, messages };
}

test("worker passes broker scratch to the runtime wrapper",  { timeout: 5000 }, async t => {
  const scratch = await mkdtemp(join(tmpdir(), "pi-runtime-scratch-"));
  t.after(() => rm(scratch, { recursive: true, force: true }));
  const scope: NativeScope = {
    command: "true", cwd: process.cwd(), env: { TMPDIR: scratch }, runtimeTempDir: scratch,
    read: [], write: [scratch], deny: [], hosts: [],
  };
  const { output, messages } = await invoke(scope, t);
  const report = JSON.parse(output) as { runtimeScratch?: string; allowedWrite: string[] };
  assert.equal(report.runtimeScratch, scratch, "the runtime wrapper receives the broker-selected TMPDIR source");
  assert.deepEqual(report.allowedWrite, [scratch]);
  assert.deepEqual(messages.find(message => message.type.startsWith("command-")), { type: "command-exited", code: 0 });
  assert.ok(messages.some(message => message.type === "cleanup-complete"));
});

test("pinned sandbox-runtime renders broker scratch as wrapper TMPDIR without launching a sandbox", async t => {
  const scratch = await mkdtemp(join(tmpdir(), "pi-pinned-wrapper-"));
  const previous = process.env.CLAUDE_CODE_TMPDIR;
  process.env.CLAUDE_CODE_TMPDIR = scratch;
  t.after(async () => {
    if (previous === undefined) delete process.env.CLAUDE_CODE_TMPDIR; else process.env.CLAUDE_CODE_TMPDIR = previous;
    await rm(scratch, { recursive: true, force: true });
  });
  const env = generateProxyEnvVars(undefined, undefined, undefined, undefined, false);
  assert.ok(env.includes(`TMPDIR=${scratch}`));
});

test("canonical temp base rejects symlink aliases whose target contains glob syntax", async t => {
  const root = await mkdtemp(join(tmpdir(), "pi-temp-base-"));
  const target = join(root, "target[glob]");
  const alias = join(root, "safe-looking");
  await mkdir(target);
  await symlink(target, alias);
  const previous = process.env.TMPDIR;
  process.env.TMPDIR = alias;
  t.after(async () => {
    if (previous === undefined) delete process.env.TMPDIR; else process.env.TMPDIR = previous;
    await rm(root, { recursive: true, force: true });
  });
  await assert.rejects(canonicalCommandTempBase(), /safe literal path/);
});

test("worker rejects malformed and mismatched broker scratch before runtime loading",  { timeout: 10000 }, async t => {
  for (const [label, runtimeTempDir, env, write] of [
    ["glob in base", "/tmp/scratch[1]/leaf", "/tmp/scratch[1]/leaf", "/tmp/scratch[1]/leaf"],
    ["glob in final leaf", "/tmp/scratch/leaf*", "/tmp/scratch/leaf*", "/tmp/scratch/leaf*"],
    ["mismatched TMPDIR", "/tmp/broker-scratch", "/tmp/other-scratch", "/tmp/broker-scratch"],
    ["missing write scope", "/tmp/broker-scratch", "/tmp/broker-scratch", "/tmp/other-scratch"],
  ] as const) {
    const result = await invoke({ command: "true", cwd: process.cwd(), env: { TMPDIR: env }, runtimeTempDir, read: [], write: [write], deny: [], hosts: [] }, t);
    assert.equal(result.output, "", `${label}: runtime wrapper must not run`);
    assert.ok(result.messages.some(message => message.type === "command-incomplete"), `${label}: worker must fail closed`);
  }
});

test("legacy worker route clears caller-provided runtime scratch", { timeout: 5000 }, async t => {
  const { output, messages } = await invoke({
    command: "true", cwd: process.cwd(), env: {}, read: [], write: [], deny: [], hosts: [],
  }, t);
  const report = JSON.parse(output) as { runtimeScratch?: string; allowedWrite: string[] };
  assert.equal(report.runtimeScratch, undefined);
  assert.deepEqual(report.allowedWrite, []);
  assert.deepEqual(messages.find(message => message.type.startsWith("command-")), { type: "command-exited", code: 0 });
});
