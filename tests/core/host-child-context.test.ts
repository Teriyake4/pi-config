import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { PassThrough } from "node:stream";
import test from "node:test";
import { composeManaged, loadManagedExtensions } from "../../core/runtime/composition.ts";
import { createPiHost } from "../../core/pi/host.ts";
import { createJsonlTransport } from "../../core/pi/rpc.ts";
import { createRpcClient } from "../../core/pi/runners.ts";
import { serveWorkerBroker } from "../../core/pi/workers.ts";
import { offlineModels } from "./runner-fixtures.ts";

const project = fileURLToPath(new URL("../../", import.meta.url));

test("managed prepareChild: strict Git fails closed on plain roots; child-context broker endpoint is self-scoped", { timeout: 20000 }, async (t) => {
  const parent = join(project, ".test-tmp"); await mkdir(parent, { recursive: true });
  const directory = await mkdtemp(join(parent, "host-child-context-"));
  await writeFile(join(directory, "source.txt"), "original source\n");
  const offline = await offlineModels();
  const input = new PassThrough();
  const launch = await composeManaged({ projectDirectory: directory, model: { provider: "anthropic", id: "claude-opus-4-6" }, extensions: await loadManagedExtensions(), presentation: "console",
    hostFactory(options) { return createPiHost({ ...options, models: offline.models, input, output: new PassThrough(), diagnostics: new PassThrough() }); } });
  const waiting = launch.wait();
  const toParent = new PassThrough(), toWorker = new PassThrough();
  const parentTransport = createJsonlTransport(toParent, toWorker), workerTransport = createJsonlTransport(toWorker, toParent);
  const client = createRpcClient(workerTransport, 10000);
  let stop: (() => void) | undefined;
  t.after(async () => { offline.releaseAll(); stop?.(); await client.close(); await parentTransport.close(); toParent.end(); toWorker.end(); await launch.close(); await waiting; input.end(); await rm(directory, { recursive: true, force: true }); });
  const runtime = launch.runtime, rootId = runtime.scope.agentId;

  await assert.rejects(runtime.sessions.registerGroup(rootId, [{ task: "isolated", isolation: "worktree" }], "blocking"), /Worktree isolation requires/);
  const { childIds: [id] } = await runtime.sessions.registerGroup(rootId, [{ task: "plain" }], "blocking");
  assert.equal((await runtime.workspace.currentWorkingCopy(id!)).kind, "directory");
  const base = await runtime.workspace.snapshotPermittedState(rootId);
  await assert.rejects(runtime.workspace.createChildCopy(id!, base, await runtime.policy.effective(id!), { requireDetachedGit: true }), /strict Git|differs/);

  const agent = await runtime.sessions.requireAgent(id!);
  const scope = { ...runtime.scope, agentId: agent.id, parentId: rootId, workingCopyId: agent.workingCopyId, policyRevision: agent.policyRevision };
  stop = serveWorkerBroker({ transport: parentTransport, runtime, scope, registryFor: () => runtime.runners, live: new Map(), async putBlob() { throw new Error("unused"); } });
  const broker = (data: unknown) => client.request("broker", data);
  // Caller-chosen sources/args are rejected outright.
  await assert.rejects(broker({ service: "child-context", method: "parentVisibleText", args: [rootId] }), /rejected/);
  await assert.rejects(broker({ service: "child-context", method: "rawTranscript", args: [] }), /rejected/);
  // Inheritance not requested for this child: the endpoint refuses.
  await assert.rejects(broker({ service: "child-context", method: "parentVisibleText", args: [] }), /rejected/);
});

test("managed inheritance returns only receipt-verified original user input; expanded attachments and echoed assistant/tool text are excluded", { timeout: 20000 }, async (t) => {
  const { defineManagedExtension } = await import("../../core/pi/index.ts");
  const { readManagedParentVisibleText } = await import("../../core/pi/history.ts");
  const { SessionManager } = await import("@earendil-works/pi-coding-agent");
  const { until } = await import("./runner-fixtures.ts");
  const parent = join(project, ".test-tmp"); await mkdir(parent, { recursive: true });
  const directory = await mkdtemp(join(parent, "host-child-context-echo-"));
  await writeFile(join(directory, "source.txt"), "original source\n");
  const offline = await offlineModels();
  const input = new PassThrough();
  const extensions = (await loadManagedExtensions()).map((extension) => extension.id !== "sandbox" ? extension : defineManagedExtension("sandbox", async (pi, runtime) => {
    await extension.forManagedStartup(runtime)(pi);
    // Simulates attachment expansion: the persisted model message carries a private body.
    pi.on("input", (event) => ({ action: "transform", text: `${event.text}\n\nPRIVATE-ATTACHMENT-BODY` }));
  }));
  const launch = await composeManaged({ projectDirectory: directory, model: { provider: "anthropic", id: "claude-opus-4-6" }, extensions, presentation: "console",
    hostFactory(options) { return createPiHost({ ...options, models: offline.models, input, output: new PassThrough(), diagnostics: new PassThrough() }); } });
  const waiting = launch.wait();
  t.after(async () => { offline.releaseAll(); await launch.close(); await waiting; input.end(); await rm(directory, { recursive: true, force: true }); });
  const runtime = launch.runtime, rootId = runtime.scope.agentId;
  input.write("ORIGINAL-USER-ASK\n");
  await until(async () => (await runtime.sessions.requireAgent(rootId)).status !== "running" && offline.requests > 0);
  const root = await runtime.sessions.requireAgent(rootId);
  await until(async () => (await import("node:fs/promises")).readFile(root.session.file!, "utf8").then((text) => text.includes("offline response") && text.includes("managed-visible-user-v1"), () => false));
  const open = async () => SessionManager.open(root.session.file!);
  const { childIds: [plain] } = await runtime.sessions.registerGroup(rootId, [{ task: "no inheritance" }], "blocking");
  await assert.rejects(readManagedParentVisibleText(runtime, plain!, open), /not requested/);
  const { childIds: [id] } = await runtime.sessions.registerGroup(rootId, [{ task: "inherit", inheritContext: true }], "blocking");
  const result = await readManagedParentVisibleText(runtime, id!, open);
  const text = JSON.stringify(result.entries);
  assert.match(text, /ORIGINAL-USER-ASK/);
  assert.doesNotMatch(text, /PRIVATE-ATTACHMENT-BODY/);
  assert.doesNotMatch(text, /offline response/, "assistant replies (which may echo attachments/tool output) are never inherited");
  assert.ok(result.entries.every((entry) => entry.role === "user"));
});

test("worker broker: requireAgent is self/descendant scoped; ancestors get a minimal binding; siblings denied; mergeDraft is self-scoped", { timeout: 20000 }, async (t) => {
  const parent = join(project, ".test-tmp"); await mkdir(parent, { recursive: true });
  const directory = await mkdtemp(join(parent, "host-child-scope-"));
  await writeFile(join(directory, "source.txt"), "x\n");
  const offline = await offlineModels();
  const input = new PassThrough();
  const launch = await composeManaged({ projectDirectory: directory, model: { provider: "anthropic", id: "claude-opus-4-6" }, extensions: await loadManagedExtensions(), presentation: "console",
    hostFactory(options) { return createPiHost({ ...options, models: offline.models, input, output: new PassThrough(), diagnostics: new PassThrough() }); } });
  const waiting = launch.wait();
  const toParent = new PassThrough(), toWorker = new PassThrough();
  const parentTransport = createJsonlTransport(toParent, toWorker), workerTransport = createJsonlTransport(toWorker, toParent);
  const client = createRpcClient(workerTransport, 10000);
  let stop: (() => void) | undefined;
  t.after(async () => { offline.releaseAll(); stop?.(); await client.close(); await parentTransport.close(); toParent.end(); toWorker.end(); await launch.close(); await waiting; input.end(); await rm(directory, { recursive: true, force: true }); });
  const runtime = launch.runtime, rootId = runtime.scope.agentId;
  const { childIds: [self, sibling] } = await runtime.sessions.registerGroup(rootId, [{ task: "self" }, { task: "SIBLING-SECRET-TASK" }], "blocking");
  const agent = await runtime.sessions.requireAgent(self!);
  const scope = { ...runtime.scope, agentId: agent.id, parentId: rootId, workingCopyId: agent.workingCopyId, policyRevision: agent.policyRevision };
  stop = serveWorkerBroker({ transport: parentTransport, runtime, scope, registryFor: () => runtime.runners, live: new Map(), async putBlob() { throw new Error("unused"); } });
  const call = (method: string, args: unknown[]) => client.request("broker", { service: "sessions", method, args });
  const own = await call("requireAgent", [self]) as { task: string; session: { file: string } };
  assert.equal(own.task, "self"); assert.ok(own.session.file);
  const root = await call("requireAgent", [rootId]) as { id: string; task: string; session: { file: string }; policyRevision: string; latestActivity?: string };
  assert.equal(root.id, rootId); assert.equal(root.task, ""); assert.equal(root.session.file, ""); assert.ok(root.policyRevision);
  await assert.rejects(call("requireAgent", [sibling]), /rejected/);
  // Ceiling verification through the self-scoped endpoint still works (worker can run).
  assert.equal(await client.request("broker", { service: "child-context", method: "verifyChain", args: [] }), null);
  const grandchild = await call("registerGroup", [self, [{ task: "owned child" }], "blocking", { signal: new AbortController().signal }]) as { childIds: string[] };
  assert.equal((await runtime.sessions.requireAgent(grandchild.childIds[0]!)).parentId, self);
  const item = { id: "d1", text: "draft", intent: "followUp", queuedAt: new Date().toISOString() };
  await call("mergeDraft", [self, [item]]);
  await call("mergeDraft", [self, [{ ...item, id: "d2" }]]);
  assert.deepEqual((await runtime.sessions.readDraft(self!)).map((entry) => entry.id).sort(), ["d1", "d2"]);
  await assert.rejects(call("mergeDraft", [sibling, [item]]), /rejected/);
  await assert.rejects(call("mergeDraft", [rootId, [item]]), /rejected/);
});

test("worker broker forwards only self/descendant events; sibling task/result sentinels never cross the pipe", { timeout: 20000 }, async (t) => {
  const parent = join(project, ".test-tmp"); await mkdir(parent, { recursive: true });
  const directory = await mkdtemp(join(parent, "host-child-events-"));
  await writeFile(join(directory, "source.txt"), "x\n");
  const offline = await offlineModels();
  const input = new PassThrough();
  const launch = await composeManaged({ projectDirectory: directory, model: { provider: "anthropic", id: "claude-opus-4-6" }, extensions: await loadManagedExtensions(), presentation: "console",
    hostFactory(options) { return createPiHost({ ...options, models: offline.models, input, output: new PassThrough(), diagnostics: new PassThrough() }); } });
  const waiting = launch.wait();
  const toParent = new PassThrough(), toWorker = new PassThrough();
  const parentTransport = createJsonlTransport(toParent, toWorker);
  let wire = ""; toWorker.on("data", (chunk) => { wire += chunk.toString(); });
  let stop: (() => void) | undefined;
  t.after(async () => { offline.releaseAll(); stop?.(); await parentTransport.close(); toParent.end(); toWorker.end(); await launch.close(); await waiting; input.end(); await rm(directory, { recursive: true, force: true }); });
  const runtime = launch.runtime, rootId = runtime.scope.agentId;
  const { childIds: [self, sibling] } = await runtime.sessions.registerGroup(rootId, [{ task: "self" }, { task: "SIBLING-TASK-SENTINEL" }], "blocking");
  const agent = await runtime.sessions.requireAgent(self!);
  const scope = { ...runtime.scope, agentId: agent.id, parentId: rootId, workingCopyId: agent.workingCopyId, policyRevision: agent.policyRevision };
  stop = serveWorkerBroker({ transport: parentTransport, runtime, scope, registryFor: () => runtime.runners, live: new Map(), async putBlob() { throw new Error("unused"); } });
  const { childIds: [owned] } = await runtime.sessions.registerGroup(self!, [{ task: "OWNED-TASK-SENTINEL" }], "blocking");
  for (const id of [sibling!, owned!]) {
    const run = await runtime.sessions.createRun(id, { notifyParent: false });
    await runtime.sessions.recordOutcome({ runId: run.id, agentId: id, status: "completed", summary: id === sibling ? "SIBLING-RESULT-SENTINEL" : "OWNED-RESULT-SENTINEL" }, { notifyParent: false });
  }
  const { until } = await import("./runner-fixtures.ts");
  await until(() => wire.includes("OWNED-RESULT-SENTINEL"));
  assert.match(wire, /OWNED-TASK-SENTINEL/);
  assert.doesNotMatch(wire, /SIBLING-TASK-SENTINEL|SIBLING-RESULT-SENTINEL/);
  assert.ok(!wire.includes((await runtime.sessions.requireAgent(rootId)).session.file!), "root session path never forwarded");
  assert.ok(wire.indexOf("OWNED-TASK-SENTINEL") < wire.indexOf("OWNED-RESULT-SENTINEL"), "ordering preserved");
});
