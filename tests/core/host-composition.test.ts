import { SDK_VERSION } from "../../core/pi/sdk.ts";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { PassThrough } from "node:stream";
import test from "node:test";
import type { ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import { NativeSafetyUnavailableError } from "../../native/index.ts";
import { composeManaged, loadManagedExtensions } from "../../core/runtime/composition.ts";
import { defineManagedExtension, EXTENSION_IDS } from "../../core/pi/index.ts";
import type { WorkspaceService } from "../../core/workspace/index.ts";
import { createWorkspaceServices } from "../../core/workspace/service.ts";

import { createPiHost } from "../../core/pi/host.ts";

const project = fileURLToPath(new URL("../../", import.meta.url));
// Isolated empty Pi agent dir so tests never read the developer's real global sandbox.json.
const isolatedAgentDir = await mkdtemp(join(tmpdir(), "host-composition-agent-"));
test.after(() => rm(isolatedAgentDir, { recursive: true, force: true }));

test("host composition: default feature registrations boot against the concrete service graph offline", async () => {
  const parent = join(project, ".test-tmp"); await mkdir(parent, { recursive: true });
  const directory = await mkdtemp(join(parent, "host-features-"));
  await writeFile(join(directory, "source.txt"), "permitted project source\n");
  const input = new PassThrough(); const output = new PassThrough();
  let startupOutput = ""; output.on("data", (data: Buffer) => { startupOutput += data.toString(); });
  assert.deepEqual((await loadManagedExtensions()).map((extension) => extension.id), [...EXTENSION_IDS]);
  let launch: Awaited<ReturnType<typeof composeManaged>> | undefined;
  try {
    launch = await composeManaged({ projectDirectory: directory, agentDir: isolatedAgentDir, model: { provider: "anthropic", id: "claude-opus-4-6" }, presentation: "console", hostFactory(options) { return createPiHost({ ...options, input, output, diagnostics: new PassThrough(), onExtensionError(error) { startupOutput += `${error.extensionPath} ${error.event}: ${error.error}`; } }); } });
    assert.deepEqual(launch.runtime.scope.configuration.extensionIds, [...EXTENSION_IDS]);
    const current = await launch.runtime.policy.effective(launch.runtime.scope.agentId);
    assert.equal(current.profileId, "write");
    assert.equal((await launch.runtime.sessions.requireAgent(launch.runtime.scope.agentId)).policyRevision, current.revision);
    const waiting = launch.wait(); input.write("/quit\n"); await waiting;
  } catch (error) { throw new Error(`Ready-feature startup failed: ${startupOutput}`, { cause: error }); }
  finally { await launch?.close(); input.end(); await rm(directory, { recursive: true, force: true }); }
});
test("host composition: default managed TUI omits the legacy sidebar and retains working UI commands offline", { timeout: 15000 }, async () => {
  const parent = join(project, ".test-tmp"); await mkdir(parent, { recursive: true });
  const directory = await mkdtemp(join(parent, "host-eight-tui-")); await writeFile(join(directory, "notes.txt"), "permitted source\n");
  type Terminal = Parameters<Parameters<ExtensionUIContext["custom"]>[0]>[0]["terminal"];
  let input!: (data: string) => void; let output = "", stopped = false;
  const terminal: Terminal = {
    start(onInput) { input = onInput; }, stop() { stopped = true; }, async drainInput() {}, write(text) { output += text; },
    columns: 110, rows: 35, kittyProtocolActive: false,
    moveBy() {}, hideCursor() {}, showCursor() {}, clearLine() {}, clearFromCursor() {}, clearScreen() {}, setTitle() {}, setProgress() {}, setProgramStatus() {},
  };
  const errors: unknown[] = []; let launch: Awaited<ReturnType<typeof composeManaged>> | undefined; let waiting: Promise<void> | undefined;
  try {
    launch = await composeManaged({ projectDirectory: directory, agentDir: isolatedAgentDir, model: { provider: "anthropic", id: "claude-opus-4-6" },
      hostFactory(options) { return createPiHost({ ...options, terminal, diagnostics: new PassThrough(), onExtensionError(error) { errors.push(error); } }); },
    });
    assert.deepEqual(launch.runtime.scope.configuration.extensionIds, [...EXTENSION_IDS]);
    waiting = launch.wait();
    for (let attempt = 0; attempt < 300 && !output.includes("Managed Pi"); attempt++) await new Promise((resolve) => setTimeout(resolve, 10));
    assert.doesNotMatch(output, /Ctrl\+G to focus|Transcript: completed visible text only/,
      "the current Pi integration does not mount the legacy managed sidebar");
    input("/profile show"); input("\r");
    for (let attempt = 0; attempt < 300 && !output.includes("Callable tools:"); attempt++) await new Promise((resolve) => setTimeout(resolve, 10));
    assert.match(output, /Callable tools:/); assert.deepEqual(errors, []);
    input("/quit"); input("\r"); await waiting;
  } finally { await launch?.close(); await waiting; await rm(directory, { recursive: true, force: true }); }
  assert.equal(stopped, true);
});

test("host composition: native safety failure aborts before host exposure and releases broker ownership without a fallback", { timeout: 15000 }, async () => {
  const parent = join(project, ".test-tmp"); await mkdir(parent, { recursive: true });
  const directory = await mkdtemp(join(parent, "host-native-failure-")); const input = new PassThrough();
  let exposed = false; let launch: Awaited<ReturnType<typeof composeManaged>> | undefined;
  try {
    await assert.rejects(composeManaged({ projectDirectory: directory, agentDir: isolatedAgentDir, model: { provider: "anthropic", id: "claude-opus-4-6" },
      async workspaceFactory() { throw new NativeSafetyUnavailableError(); },
      hostFactory(options) { exposed = true; return createPiHost(options); },
    }), NativeSafetyUnavailableError);
    assert.equal(exposed, false);
    launch = await composeManaged({ projectDirectory: directory, agentDir: isolatedAgentDir, model: { provider: "anthropic", id: "claude-opus-4-6" }, presentation: "console",
      hostFactory(options) { return createPiHost({ ...options, input, output: new PassThrough(), diagnostics: new PassThrough() }); },
    });
    assert.deepEqual(launch.runtime.scope.configuration.extensionIds, [...EXTENSION_IDS]);
  } finally { await launch?.close(); input.end(); await rm(directory, { recursive: true, force: true }); }
});

test("host composition: concrete private workspace/store/policy/attachments, real SDK command, cleanup and no model network", async () => {
  const parent = join(project, ".test-tmp"); await mkdir(parent, { recursive: true });
  const directory = await mkdtemp(join(parent, "host-composition-"));
  await writeFile(join(directory, "hello.txt"), "dirty permitted contents\n");
  const input = new PassThrough(); const output = new PassThrough(); const diagnostics = new PassThrough();
  let text = ""; output.on("data", (chunk: Buffer) => { text += chunk.toString(); });
  let command = false;
  let brokerWorkspace: WorkspaceService | undefined, leafWorkspace: WorkspaceService | undefined;
  const launch = await composeManaged({
    projectDirectory: directory, agentDir: isolatedAgentDir, model: { provider: "anthropic", id: "claude-opus-4-6" }, presentation: "console",
    async workspaceFactory(options) {
      const backend = await createWorkspaceServices(options);
      brokerWorkspace = backend.workspace;
      return backend;
    },
    extensions: [defineManagedExtension("sandbox", (pi, runtime) => {
      leafWorkspace = runtime.workspace;
      pi.registerCommand("offline", { description: "Offline command", async handler() { command = true; } });
    })],
    hostFactory(options) { return createPiHost({ ...options, input, output, diagnostics }); },
  });
  try {
    assert.equal(typeof brokerWorkspace?.discardUnregisteredChildCopy, "function", "rollback remains available to the broker");
    assert.ok(leafWorkspace, "the managed extension received a workspace port");
    assert.equal("discardUnregisteredChildCopy" in leafWorkspace, false, "broker rollback must not reach the managed leaf");
    assert.equal("discardUnregisteredChildCopy" in launch.runtime.workspace, false);
    const copy = await launch.runtime.workspace.currentWorkingCopy(launch.runtime.scope.agentId);
    assert.notEqual(copy.roots[0]!.stagedDirectory, directory);
    assert.equal(await readFile(join(copy.roots[0]!.stagedDirectory, "hello.txt"), "utf8"), "dirty permitted contents\n");
    assert.equal((await launch.runtime.policy.effective(launch.runtime.scope.agentId)).command, "deny");
    const waiting = launch.wait();
    await new Promise((resolve) => setImmediate(resolve));
    input.write("/offline\n");
    for (let index = 0; index < 50 && !command; index++) await new Promise((resolve) => setTimeout(resolve, 5));
    assert.equal(command, true);
    input.write("/quit\n"); await waiting;
    assert.ok(text.includes(`Managed Pi ${SDK_VERSION} text console`));
    const agent = await launch.runtime.sessions.requireAgent(launch.runtime.scope.agentId);
    assert.ok(agent.session.file!.startsWith(join(directory, ".harness")));
    const metadata = await readFile(join(directory, ".harness", "session-policy.json"), "utf8");
    assert.ok(!metadata.includes("apiKey")); assert.ok(!metadata.includes("ANTHROPIC_API_KEY"));
  } finally { await launch.close(); input.end(); await rm(directory, { recursive: true, force: true }); }
});

test("host composition: managed mode refuses to start on an invalid global deny pattern or malformed sandbox.json", async () => {
  const parent = join(project, ".test-tmp"); await mkdir(parent, { recursive: true });
  for (const content of [JSON.stringify({ denyList: { patterns: ["a/./b"] } }), "[1,2"]) {
    const directory = await mkdtemp(join(parent, "host-badcfg-")), agentDir = await mkdtemp(join(parent, "host-badcfg-agent-"));
    await mkdir(join(agentDir, "pi-config")); await writeFile(join(agentDir, "pi-config", "sandbox.json"), content);
    let exposed = false;
    try {
      await assert.rejects(composeManaged({ projectDirectory: directory, agentDir, model: { provider: "anthropic", id: "claude-opus-4-6" }, presentation: "console",
        hostFactory(options) { exposed = true; return createPiHost(options); } }), /Sandbox deny-list configuration is invalid.*(Invalid deny pattern "a\/\.\/b"|not a valid JSON object)/s);
      assert.equal(exposed, false);
    } finally { await rm(directory, { recursive: true, force: true }); await rm(agentDir, { recursive: true, force: true }); }
  }
});

test("host composition: managed mode applies global agentDir sandbox.json deny patterns", async () => {
  const parent = join(project, ".test-tmp"); await mkdir(parent, { recursive: true });
  const directory = await mkdtemp(join(parent, "host-denylist-"));
  const agentDir = await mkdtemp(join(parent, "host-agentdir-"));
  await mkdir(join(agentDir, "pi-config"));
  await writeFile(join(agentDir, "pi-config", "sandbox.json"), JSON.stringify({ denyList: { patterns: ["*.custom"] } }));
  await writeFile(join(directory, "x.custom"), "HIDDEN"); await writeFile(join(directory, "ok.txt"), "ok");
  const input = new PassThrough();
  let launch: Awaited<ReturnType<typeof composeManaged>> | undefined;
  try {
    launch = await composeManaged({ projectDirectory: directory, agentDir, model: { provider: "anthropic", id: "claude-opus-4-6" }, presentation: "console",
      hostFactory(options) { return createPiHost({ ...options, input, output: new PassThrough(), diagnostics: new PassThrough() }); } });
    const id = launch.runtime.scope.agentId;
    const copy = await launch.runtime.workspace.currentWorkingCopy(id);
    const listed = (await launch.runtime.workspace.listReadableFiles(id, copy.id)).map(entry => entry.file.path);
    assert.ok(listed.includes("ok.txt")); assert.ok(!listed.includes("x.custom"));
    await assert.rejects(launch.runtime.workspace.readAllowedFile(id, { workspaceId: copy.workspaceId, rootId: copy.roots[0]!.id, path: "x.custom" }, { maxBytes: 100 }), /protected|deny list/i);
  } finally { await launch?.close(); input.end(); await rm(directory, { recursive: true, force: true }); await rm(agentDir, { recursive: true, force: true }); }
});
