import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createRequire } from "node:module";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import type { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { PassThrough } from "node:stream";
import test from "node:test";
import { brokerProfileStore, composeManaged } from "../../core/runtime/composition.ts";
import { defineManagedExtension } from "../../core/pi/index.ts";
import { createPiHost, createEphemeralModelRuntime } from "../../core/pi/host.ts";
import { sdkDirectory } from "../../core/pi/sdk.ts";
import { currentManagedInput } from "../../core/pi/input-context.ts";
import { EXTENSION_IDS } from "../../core/pi/index.ts";
import { createJsonlTransport } from "../../core/pi/rpc.ts";
import { createRpcClient } from "../../core/pi/runners.ts";
import { createBrokerServiceProxy, runManagedWorker, serveWorkerBroker } from "../../core/pi/workers.ts";
import type { AttachmentService } from "../../core/attachments/index.ts";
import type { SessionSupervisor } from "../../core/sessions/index.ts";
import { ProfileStore } from "../../extensions/tool-profiles/index.ts";

const project = fileURLToPath(new URL("../../", import.meta.url));
test("host worker proxy: absent optional and unknown methods are undefined rather than fabricated RPC functions", async () => {
  const calls: unknown[] = [];
  const attachments = createBrokerServiceProxy<AttachmentService>("attachments", ["draftReferences"], async (...args) => { calls.push(args); return []; });
  assert.equal(attachments.queueDraftReference, undefined); assert.equal(attachments.removeDraftReference, undefined);
  assert.equal(attachments.consumeDraftReferences, undefined);
  assert.equal((attachments as unknown as Record<string, unknown>).unknownMethod, undefined);
  assert.equal("queueDraftReference" in attachments, false);
  assert.deepEqual(await attachments.draftReferences!("child"), []);
  const sessions = createBrokerServiceProxy<SessionSupervisor>("sessions", ["readDraft"], async (...args) => { calls.push(args); return []; });
  assert.equal(sessions.acknowledgeDraft, undefined, "draft acknowledgement is not part of the broker worker allowlist");
  assert.deepEqual(calls, [["attachments", "draftReferences", ["child"]]]);
});

test("host worker: all-eight ordinary RPC prompt reaches real persisted Pi user/assistant entries with an offline model stream, not silent handled", { timeout: 15000 }, async (t) => {
  const parent = join(project, ".test-tmp"); await mkdir(parent, { recursive: true });
  const directory = await mkdtemp(join(parent, "host-worker-ordinary-")); await writeFile(join(directory, "source.txt"), "permitted source\n");
  const input = new PassThrough(); let profileStore!: ProfileStore;
  const launch = await composeManaged({ projectDirectory: directory, model: { provider: "anthropic", id: "claude-opus-4-6" }, presentation: "console",
    profileStoreFactory(options) { return profileStore = new ProfileStore(options); },
    hostFactory(options) { return createPiHost({ ...options, input, output: new PassThrough(), diagnostics: new PassThrough() }); },
  });
  t.after(async () => { await launch.close(); input.end(); await rm(directory, { recursive: true, force: true }); });
  const inputContexts: unknown[] = [];
  const models = await createEphemeralModelRuntime();
  models.hasConfiguredAuth = () => true; models.getAuth = async () => undefined;
  const require = createRequire(pathToFileURL(join(sdkDirectory, "dist/index.js")));
  const aiPath = require.resolve.paths("@earendil-works/pi-ai")?.map((directory) => join(directory, "@earendil-works/pi-ai/dist/index.js")).find(existsSync);
  assert.ok(aiPath, "The pinned SDK's installed pi-ai event stream must be available offline.");
  const ai = await import(pathToFileURL(aiPath).href) as { createAssistantMessageEventStream(): ReturnType<ModelRuntime["streamSimple"]> };
  let streamed = 0;
  models.streamSimple = (model) => {
    streamed++;
    const stream = ai.createAssistantMessageEventStream();
    const message = { role: "assistant" as const, api: model.api, provider: model.provider, model: model.id, content: [{ type: "text" as const, text: "offline worker response" }],
      usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }, stopReason: "stop" as const, timestamp: Date.now() };
    stream.push({ type: "start", partial: message }); stream.push({ type: "done", reason: "stop", message }); stream.end(message);
    return stream;
  };
  const toParent = new PassThrough(), toWorker = new PassThrough();
  const parentTransport = createJsonlTransport(toParent, toWorker), workerTransport = createJsonlTransport(toWorker, toParent);
  const client = createRpcClient(parentTransport, 5000); const workerClient = createRpcClient(workerTransport, 5000);
  let stopBroker: (() => void) | undefined; let worker: Promise<void> | undefined;
  try {
    const runtime = launch.runtime; assert.deepEqual(runtime.scope.configuration.extensionIds, [...EXTENSION_IDS]);
    const group = await runtime.sessions.registerGroup(runtime.scope.agentId, [{ task: "ordinary worker" }], "blocking");
    const agent = await runtime.sessions.requireAgent(group.childIds[0]!); const run = await runtime.sessions.createRun(agent.id);
    const scope = { ...runtime.scope, agentId: agent.id, parentId: runtime.scope.agentId, workingCopyId: agent.workingCopyId, policyRevision: agent.policyRevision };
    stopBroker = serveWorkerBroker({ transport: parentTransport, runtime, scope, profileStore: brokerProfileStore(profileStore, scope.configuration, () => runtime.workspace.policyFor(agent.id)), registryFor: () => runtime.runners, live: new Map(), async putBlob() { throw new Error("unused"); } });
    worker = runManagedWorker(workerTransport, { hostFactory(options) { return createPiHost({ ...options, models, async rpc(context) {
          const off = context.session.subscribe((event) => { if (event.type === "message_start" && event.message.role === "user") inputContexts.push(currentManagedInput()); });
          try { await options.rpc!(context); } finally { off(); }
        } }); } }); void worker.catch(() => {});
    await client.request("initialize", { protocol: 1, launch: { scope, agent, run, parentCeiling: await runtime.policy.effective(runtime.scope.agentId) } });
    assert.equal((await client.request("ready", {}) as { agentId: string }).agentId, agent.id);
    assert.deepEqual(await workerClient.request("broker", { service: "attachments", method: "draftReferences", args: [agent.id] }), []);
    for (const method of ["queueDraftReference", "draftReferences", "removeDraftReference", "consumeDraftReferences"]) {
      await assert.rejects(workerClient.request("broker", { service: "attachments", method, args: [runtime.scope.agentId] }), /rejected/);
    }
    const outcome = await client.request("prompt_run", { run, input: { id: "ordinary-worker-input", text: "ordinary worker message", intent: "followUp" } }) as { status: string; summary: string };
    assert.equal(outcome.status, "completed"); assert.equal(outcome.summary, "offline worker response"); assert.equal(streamed, 1);
    assert.deepEqual(inputContexts, [{ id: "ordinary-worker-input", agentId: agent.id, runId: run.id }]);
    assert.equal(currentManagedInput(), undefined);
    const entries = SessionManager.open(agent.session.file!).getEntries();
    const users = entries.filter((entry) => entry.type === "message" && entry.message.role === "user");
    assert.equal(users.length, 1); assert.match(JSON.stringify(users[0]), /ordinary worker message/);
    assert.ok(entries.some((entry) => entry.type === "message" && entry.message.role === "assistant"));
    assert.ok(!entries.some((entry) => entry.type === "custom" && entry.customType === "context-attachments.rejected.v1"));
    await client.request("shutdown", {}); await worker;
  } finally {
    stopBroker?.(); await client.close(); await workerTransport.close(); toParent.end(); toWorker.end();
    await launch.close(); input.end(); await rm(directory, { recursive: true, force: true });
  }
});

test("host worker: real SDK child uses central durable services over JSONL; independent approval IPC and fail-closed broker scope", async () => {
  const parent = join(project, ".test-tmp"); await mkdir(parent, { recursive: true });
  const directory = await mkdtemp(join(parent, "host-worker-"));
  await writeFile(join(directory, "source.txt"), "permitted contents\n");
  const extensions = [defineManagedExtension("sandbox", (pi) => { pi.on("input", (event) => event.text === "/offline" ? { action: "handled" } : { action: "continue" }); })];
  const rootInput = new PassThrough();
  const launch = await composeManaged({ projectDirectory: directory, model: { provider: "anthropic", id: "claude-opus-4-6" }, extensions, presentation: "console", hostFactory(options) { return createPiHost({ ...options, input: rootInput, output: new PassThrough(), diagnostics: new PassThrough() }); } });
  const toParent = new PassThrough(); const toWorker = new PassThrough();
  const parentTransport = createJsonlTransport(toParent, toWorker);
  const workerTransport = createJsonlTransport(toWorker, toParent);
  const parentClient = createRpcClient(parentTransport, 5000);
  let stopBroker: (() => void) | undefined;
  let worker: Promise<void> | undefined;
  try {
    const runtime = launch.runtime;
    const group = await runtime.sessions.registerGroup(runtime.scope.agentId, [{ task: "offline child" }], "blocking");
    const agent = await runtime.sessions.requireAgent(group.childIds[0]!);
    const run = await runtime.sessions.createRun(agent.id);
    const scope = { ...runtime.scope, agentId: agent.id, parentId: runtime.scope.agentId, workingCopyId: agent.workingCopyId, policyRevision: agent.policyRevision };
    stopBroker = serveWorkerBroker({ transport: parentTransport, runtime, scope, registryFor() { return runtime.runners; }, live: new Map(), async putBlob() { throw new Error("unused"); } });
    worker = runManagedWorker(workerTransport, { extensions }); void worker.catch(() => {});
    await parentClient.request("initialize", { protocol: 1, launch: { scope, agent, run, parentCeiling: await runtime.policy.effective(runtime.scope.agentId) } });
    assert.deepEqual(await parentClient.request("ready", {}), { agentId: agent.id, protocol: 1 });
    const outcome = await parentClient.request("prompt_run", { run, input: { id: "input", text: "/offline", intent: "followUp" } }) as { status: string };
    assert.equal(outcome.status, "completed");
    // Exercise a worker -> broker request while a separate caller waits on durable approval.
    const workerClient = createRpcClient(workerTransport, 5000);
    try {
      const policy = await runtime.policy.effective(agent.id);
      // Exact-run approvals require a live, broker-reserved child run in running state.
      // The caller-reserved run is still active after prompt_run; bind it as genuinely running.
      assert.equal((await runtime.sessions.requireAgent(agent.id)).activeRunId, run.id);
      await runtime.sessions.setStatus(agent.id, "running");
      const binding = { requestId: randomUUID(), agentId: agent.id, operation: "read" as const, operationFingerprint: "operation", targetFingerprint: "target", policyRevision: policy.revision };
      const approvalSeen = new Promise<string>((resolve) => { const off = runtime.events.subscribe("approval.requested", (approval) => { if (approval.binding.requestId === binding.requestId) { off(); resolve(approval.id); } }); });
      const waiting = workerClient.request("broker", { service: "approvals", method: "request", args: [binding, "independent worker approval"] });
      const approvalId = await approvalSeen;
      // Parent's own protocol remains responsive even though the worker's approval call waits.
      assert.equal((await parentClient.request("ready", {}) as { agentId: string }).agentId, agent.id);
      await runtime.approvals.resolve(runtime.scope.agentId, approvalId, binding, "approve");
      assert.equal((await waiting as { id: string }).id, approvalId);
      await assert.rejects(workerClient.request("broker", { service: "approvals", method: "resolve", args: [runtime.scope.agentId, approvalId, binding, "approve"] }), /rejected/);
      await assert.rejects(workerClient.request("broker", { service: "workspace", method: "currentWorkingCopy", args: [runtime.scope.agentId] }), /rejected/);
      await runtime.sessions.recordOutcome({ runId: run.id, agentId: agent.id, status: "completed", summary: "approval exercised" }, { notifyParent: false });
    } finally { /* Worker owns this shared transport; do not close the extra correlation observer here. */ }
    await parentClient.request("shutdown", {}); await worker;
  } finally {
    stopBroker?.(); await parentClient.close(); await workerTransport.close(); toParent.end(); toWorker.end(); rootInput.end(); await launch.close(); await rm(directory, { recursive: true, force: true });
  }
});
