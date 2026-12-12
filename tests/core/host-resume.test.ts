import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { PassThrough } from "node:stream";
import test from "node:test";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import type { AgentSession } from "@earendil-works/pi-coding-agent";
import { composeManaged } from "../../core/runtime/composition.ts";
import type { CompositionOptions } from "../../core/runtime/composition.ts";
import { createPiHost } from "../../core/pi/host.ts";
import { listManagedSessions } from "../../core/pi/recovery.ts";
import { createEventChannel } from "../../core/events.ts";
import { createJsonlTransport } from "../../core/pi/rpc.ts";
import { createRpcClient, createRpcRunner } from "../../core/pi/runners.ts";
import { assertManagedWorkerLaunch, runManagedWorker, serveWorkerBroker } from "../../core/pi/workers.ts";
import { createManagedHistoryProjection, RUN_PROVENANCE_ENTRY, VISIBLE_ASSISTANT_ENTRY } from "../../core/pi/history.ts";
import { fingerprintJson } from "../../core/policy/bindings.ts";
import type { RunOutcome, RunnerEvents, InputReceipt } from "../../core/sessions/index.ts";
import { ProfileStore, ToolProfilesController } from "../../extensions/tool-profiles/index.ts";
import subagentsExtension from "../../extensions/subagents/index.ts";
import { canSteerOnHost } from "../../extensions/subagents/registration.ts";
import { offlineModels, until } from "./runner-fixtures.ts";

const project = fileURLToPath(new URL("../../", import.meta.url));
const executable = fileURLToPath(new URL("../../bin/pi-harness.ts", import.meta.url));
const exec = promisify(execFile);
async function fixture(t: import("node:test").TestContext) {
  const parent = join(project, ".test-tmp"); await mkdir(parent, { recursive: true });
  const directory = await mkdtemp(join(parent, "host-resume-"));
  await writeFile(join(directory, "source.ts"), "export const HISTORICAL_FILE_BODY = 'must not replay';\n");
  const offline = await offlineModels(); const contexts: string[] = []; const sessions: AgentSession[] = [];
  const stream = offline.models.streamSimple.bind(offline.models);
  offline.models.streamSimple = (model, context, options) => { contexts.push(JSON.stringify(context)); return stream(model, context, options); };
  let store!: ProfileStore; const inputs: PassThrough[] = [];
  const options: Omit<CompositionOptions, "model" | "resume"> = { projectDirectory: directory, presentation: "console",
    profileStoreFactory(options) { return store = new ProfileStore(options); },
    hostFactory(options) { const input = new PassThrough(); inputs.push(input); return createPiHost({ ...options, models: offline.models, input, output: new PassThrough(), diagnostics: new PassThrough() }); },
    async workerFactory(options) {
      const parent = await options.runtime.sessions.requireAgent(options.launch.scope.parentId!);
      assertManagedWorkerLaunch({ ...options.runtime.scope, agentId: parent.id, ...(parent.parentId ? { parentId: parent.parentId } : {}), workingCopyId: parent.workingCopyId, policyRevision: parent.policyRevision }, parent, options.launch);
      const toParent = new PassThrough(), toWorker = new PassThrough();
      const parentTransport = createJsonlTransport(toParent, toWorker), workerTransport = createJsonlTransport(toWorker, toParent);

      const stop = serveWorkerBroker({ ...options, scope: options.launch.scope, transport: parentTransport });
      const client = createRpcClient(parentTransport, 5000); const events = createEventChannel<RunnerEvents>();
      const off = client.subscribe((event) => {
        if (event.type === "input_receipt") options.onInputReceipt?.(event.data as InputReceipt);
        if (event.type === "transcript_changed") options.onTranscriptEntry?.(String(event.agentId), String(event.entryId));
        if (event.type === "runner_event") { const name = event.event as keyof RunnerEvents; events.publish(name, event.data as RunnerEvents[typeof name]); }
      });
      const worker = runManagedWorker(workerTransport, { hostFactory(hostOptions) { return createPiHost({ ...hostOptions, models: offline.models, async rpc(context) { sessions.push(context.session); await hostOptions.rpc!(context); } }); } });
      void worker.catch(() => {});
      const cleanup = async () => { stop(); off(); await client.close(); await workerTransport.close(); toParent.end(); toWorker.end(); };
      try {
        await Promise.race([client.request("initialize", { protocol: 1, launch: options.launch }), worker.then(() => { throw new Error("Worker closed during startup"); })]);
        await client.request("ready", {});
      } catch (error) { await cleanup(); throw error; }
      const runner = createRpcRunner(options.launch.agent.id, client, events.source);
      let closing: Promise<void> | undefined;
      return { ...runner, close() { return closing ??= (async () => { try { await runner.close(); await worker; } finally { await cleanup(); } })(); } };
    },
  };
  const launches: Awaited<ReturnType<typeof composeManaged>>[] = [];
  t.after(async () => { offline.releaseAll(); for (const launch of launches.reverse()) await launch.close(); for (const input of inputs) input.end(); await rm(directory, { recursive: true, force: true }); });
  return { directory, offline, contexts, sessions, options, get store() { return store; }, async open(resume?: string) {
    const launch = await composeManaged({ ...options, ...(resume ? { resume } : { model: { provider: "anthropic", id: "claude-opus-4-6" } }) }); launches.push(launch); return launch;
  } };
}

test("resume all-eight: exact worker exit/reopen and broker restart preserve root tree/copies/models/profiles, interrupt unfinished work, reconcile result receipts once and wake only on live settles", { timeout: 25000 }, async (t) => {
  const f = await fixture(t); const first = await f.open(); const runtime = first.runtime; const rootId = runtime.scope.agentId;
  await runtime.runners.for(rootId).submit({ id: "original-root-input", text: "remember @source.ts", intent: "followUp" });
  await until(async () => (await runtime.sessions.requireAgent(rootId)).status === "completed");
  assert.ok(f.contexts[0]!.includes("HISTORICAL_FILE_BODY"));
  const profiles = new ToolProfilesController({ runtime, store: f.store });
  const custom = await profiles.duplicate("write", "Resume exact custom profile"); await profiles.activate(custom.id);
  const group = await runtime.sessions.registerGroup(rootId, [{ task: "persisted child" }], "async");
  const id = group.childIds[0]!; const child = await runtime.sessions.requireAgent(id); const run = await runtime.sessions.createRun(id, { notifyParent: true });
  const runner = await runtime.runners.startChild({ scope: { ...runtime.scope, agentId: id, parentId: rootId, workingCopyId: child.workingCopyId, policyRevision: child.policyRevision }, agent: await runtime.sessions.requireAgent(id), run, parentCeiling: await runtime.policy.effective(rootId) });

  const outcome = await runner.promptUntilSettled(run, { id: "original-child-input", text: "original child prompt", intent: "followUp" });

  await runtime.sessions.recordOutcome({ ...outcome, proposal: await runtime.workspace.proposal(id) }, { notifyParent: true });

  await runner.close();
  const requestsBeforeOpen = f.offline.requests;
  const reopened = runtime.runners.for(id);
  assert.equal(f.offline.requests, requestsBeforeOpen, "looking up a dormant runner must not start it");
  await runtime.sessions.withInputLock(id, () => reopened.submit({ id: "live-child-follow-up", text: "live child follow-up after exit", intent: "followUp" }));
  assert.equal(f.sessions.length, 2);
  assert.equal(f.sessions.at(-1)!.sessionManager.getSessionFile(), child.session.file);
  // Managed worker hosts hide the subagent tools (no broker-owned delegation proof on that route).
  assert.deepEqual([...f.sessions.at(-1)!.getActiveToolNames()].sort(), [...runtime.tools.directToolsAllowedBy(await runtime.policy.effective(id))].filter((name) => name !== "subagents").sort());
  await until(async () => (await runtime.sessions.requireAgent(id)).status === "completed");
  assert.equal((await runtime.sessions.requireAgent(id)).session.id, child.session.id);
  await reopened.close();
  // The idle root was woken by the child's settled runs (one batched triggerTurn) and consumed them.
  await until(async () => (await runtime.sessions.pendingResults(rootId)).length === 0 && (await runtime.sessions.requireAgent(rootId)).status === "completed");
  assert.ok(f.offline.requests > requestsBeforeOpen, "an idle parent is woken by a settled background child");
  const oldPending = await runtime.sessions.createRun(id, { notifyParent: true });
  await runtime.sessions.recordOutcome({ runId: oldPending.id, agentId: id, status: "completed", summary: "OLD_UNDELIVERED_RESULT_BODY" }, { notifyParent: true });
  // Closing within the hold window disposes the binding: no wake send, the result stays pending.
  const pending = await runtime.sessions.pendingResults(rootId);
  assert.equal(pending.length, 1);
  const crash = await runtime.sessions.createRun(id, { notifyParent: true });
  const savedRoot = await runtime.sessions.requireAgent(rootId);
  const requestsBeforeRestart = f.offline.requests;
  await first.close();
  // Simulate the supported append-before-ack crash window without rewriting any transcript.
  const manager = SessionManager.open(savedRoot.session.file!);
  manager.appendCustomMessageEntry("subagents.result.v1", "OLD_RESULT_BODY_NOT_MODEL_CONTEXT", true, { deliveryId: pending[0]!.deliveryId, parentId: rootId, runId: pending[0]!.outcome.runId, agentId: id });
  const before = await readFile(savedRoot.session.file!, "utf8");
  const listed = await listManagedSessions(f.directory);
  assert.deepEqual(listed.map((root) => [root.id, root.agents, root.profileId]), [[rootId, 2, custom.id]]);
  const cliList = await exec(process.execPath, ["--experimental-strip-types", executable, "--list-sessions"], { cwd: f.directory, timeout: 10000 });
  assert.equal((JSON.parse(cliList.stdout) as { id: string }[])[0]!.id, rootId);
  // The real CLI reopens this root and exits without any model/provider request.

  const cli = execFile(process.execPath, ["--experimental-strip-types", executable, "--resume", rootId, "--console"], { cwd: f.directory, timeout: 10000 });
  let cliText = "", cliError = ""; cli.stderr!.on("data", (data: Buffer) => { cliError += data; }); cli.stdout!.on("data", (data: Buffer) => { cliText += data; if (cliText.includes(`Managed root ${rootId} resumed`)) cli.stdin!.end("/quit\n"); });
  await new Promise<void>((resolve, reject) => { cli.once("error", reject); cli.once("exit", (code) => code === 0 ? resolve() : reject(new Error(`CLI resume exit ${code}: ${cliText} ${cliError}`))); });
  assert.ok(cliText.includes(`Managed root ${rootId} resumed`));


  const second = await f.open("latest"); const restored = second.runtime;
  assert.equal(restored.scope.rootAgentId, rootId); assert.equal(f.offline.requests, requestsBeforeRestart);
  const root = await restored.sessions.requireAgent(rootId), savedChild = await restored.sessions.requireAgent(id);
  assert.equal(root.profileId, custom.id); assert.equal(root.workingCopyId, savedRoot.workingCopyId); assert.deepEqual(root.model, savedRoot.model);
  assert.equal(savedChild.status, "interrupted"); assert.equal(savedChild.activeRunId, undefined);
  assert.deepEqual(savedChild.session, child.session); assert.equal(savedChild.workingCopyId, child.workingCopyId); assert.equal(savedChild.profileId, custom.id);
  const results = await restored.sessions.pendingResults(rootId);
  assert.ok(!results.some((result) => result.deliveryId === pending[0]!.deliveryId));
  assert.equal(results.filter((result) => result.outcome.runId === crash.id).length, 1);
  assert.equal(results.find((result) => result.outcome.runId === crash.id)!.outcome.status, "interrupted");

  const native = await restored.sessions.withInputLock(id, () => restored.runners.openExistingSession(id));
  assert.equal(f.offline.requests, requestsBeforeRestart, "opening a worker must not run its task");
  await restored.sessions.withInputLock(id, () => native.submit({ id: "post-restart-child", text: "explicit child continuation", intent: "followUp" }));
  await until(async () => (await restored.sessions.requireAgent(id)).status === "completed");
  const childEntries = SessionManager.open(child.session.file!).getEntries();
  assert.equal(childEntries.filter((entry) => entry.type === "message" && entry.message.role === "user").length, 3);
  const oldRuns = new Set(results.map((result) => result.outcome.runId));
  const liveResult = (await restored.sessions.pendingResults(rootId)).find((result) => !oldRuns.has(result.outcome.runId));
  assert.ok(liveResult);
  await restored.runners.for(rootId).submit({ id: "post-restart-root", text: "continue the saved root", intent: "followUp" });
  await until(async () => (await restored.sessions.requireAgent(rootId)).status === "completed");
  const context = f.contexts.at(-1)!;
  assert.ok(context.includes(`Subagent ${(await restored.sessions.requireAgent(id)).name ?? "subagent"}: completed`) && !context.includes(liveResult.outcome.runId), "new live results retain the normal supervised model-delivery path");
  assert.ok(context.includes("remember @source.ts")); assert.ok(context.includes("Historical attachment context withheld"));
  assert.ok(!context.includes("HISTORICAL_FILE_BODY")); assert.ok(!context.includes("OLD_RESULT_BODY_NOT_MODEL_CONTEXT"));
  assert.ok(!context.includes("OLD_UNDELIVERED_RESULT_BODY"), "a historical result delivered after reopen must still be omitted from model context");
  const after = await readFile(savedRoot.session.file!, "utf8"); assert.ok(after.startsWith(before), "resume must append to, never rewrite/fork the original transcript");
  const receipts = SessionManager.open(savedRoot.session.file!).getEntries().filter((entry) => entry.type === "custom_message" && entry.customType === "subagents.result.v1" && (entry.details as { deliveryId?: string })?.deliveryId === pending[0]!.deliveryId);
  assert.equal(receipts.length, 1);
  assert.equal((await restored.sessions.listAgents(rootId)).length, 2);
});

test("managed root over the real worker broker: no exact-run queue route, so steer_subagent is not advertised", { timeout: 25000 }, async (t) => {
  const f = await fixture(t); const { runtime } = await f.open(); const rootId = runtime.scope.agentId;
  assert.equal(runtime.runners.exactRunQueue, false);
  assert.equal(canSteerOnHost(runtime), false);
  const names: string[] = [];
  const pi = { on() { return () => {}; }, registerTool(tool: { name: string }) { names.push(tool.name); }, registerCommand() {}, registerMessageRenderer() {}, registerEntryRenderer() {}, registerShortcut() {}, sendMessage() {} };
  // The real root already registered the `subagents` capability; re-run only the Pi-facing registration.
  const tools = Object.assign(Object.create(runtime.tools) as typeof runtime.tools, { register() {} });
  await subagentsExtension.forManagedStartup({ ...runtime, tools })(pi as never);
  assert.deepEqual(names.sort(), ["agent", "get_subagent_result", "list_models"]);
  // The worker-backed child runner itself has no exact-run queue: a running child cannot be steered.
  const group = await runtime.sessions.registerGroup(rootId, [{ task: "worker child" }], "async");
  const id = group.childIds[0]!; const child = await runtime.sessions.requireAgent(id); const run = await runtime.sessions.createRun(id, { notifyParent: true });
  const runner = await runtime.runners.startChild({ scope: { ...runtime.scope, agentId: id, parentId: rootId, workingCopyId: child.workingCopyId, policyRevision: child.policyRevision }, agent: await runtime.sessions.requireAgent(id), run, parentCeiling: await runtime.policy.effective(rootId) });
  t.after(() => runner.close());
  assert.equal(runner.queueForRun, undefined);
  assert.equal(runner.queueForRunWithAdmission, undefined);
});

test("managed Write override survives resume and bounds newly prepared children", async (t) => {
  const f = await fixture(t);
  const first = await f.open();
  const id = first.runtime.scope.agentId;
  const controller = new ToolProfilesController({ runtime: first.runtime, store: f.store });
  const [write] = await controller.list();
  const { id: _id, schemaVersion: _version, ...draft } = write!;
  await controller.edit(write!, { ...draft, tools: [] });
  await first.close();

  const { runtime } = await f.open(id);
  assert.deepEqual((await runtime.policy.effective(id)).toolIds, []);
  const group = await runtime.sessions.registerGroup(id, [{ task: "No callable tools" }], "blocking");
  assert.deepEqual((await runtime.policy.effective(group.childIds[0]!)).toolIds, []);
  assert.equal(f.offline.requests, 0);
});

test("resume projection: known completed text only; tools, thinking and old attachment bodies cannot reach the real SDK request", { timeout: 15000 }, async (t) => {
  const f = await fixture(t); const launch = await f.open(); const id = launch.runtime.scope.agentId;
  await launch.runtime.runners.for(id).submit({ id: "seed", text: "seed history", intent: "steer" });
  await until(async () => (await launch.runtime.sessions.requireAgent(id)).status === "completed");
  const agent = await launch.runtime.sessions.requireAgent(id); await launch.close();
  const manager = SessionManager.open(agent.session.file!);
  const provenance = manager.getEntries().findLast((entry) => entry.type === "custom" && entry.customType === RUN_PROVENANCE_ENTRY)!;
  const response = manager.getEntries().find((entry) => entry.type === "message" && entry.message.role === "assistant"); assert.ok(response?.type === "message" && response.message.role === "assistant");
  const message = { ...response.message, content: [{ type: "text" as const, text: "known completed visible answer" }, { type: "thinking" as const, thinking: "PRIVATE_THINKING" }, { type: "toolCall" as const, id: "old-tool", name: "read", arguments: { path: "PRIVATE_TOOL_ARGUMENT" } }] };
  const entryId = manager.appendMessage(message);
  manager.appendCustomEntry(VISIBLE_ASSISTANT_ENTRY, { entryId, provenanceId: provenance.id, messageHash: fingerprintJson(message) });
  manager.appendMessage({ role: "toolResult", toolCallId: "old-tool", toolName: "read", content: [{ type: "text", text: "PRIVATE_TOOL_RESULT" }], isError: false, timestamp: Date.now() });
  const resumed = await f.open(id);
  await resumed.runtime.runners.for(id).submit({ id: "projected", text: "use visible history only", intent: "steer" });
  await until(async () => (await resumed.runtime.sessions.requireAgent(id)).status === "completed");
  const context = f.contexts.at(-1)!;
  assert.ok(context.includes("known completed visible answer"));
  for (const secret of ["PRIVATE_THINKING", "PRIVATE_TOOL_ARGUMENT", "PRIVATE_TOOL_RESULT"]) assert.ok(!context.includes(secret));
});

for (const damage of ["unknown-user", "unknown-assistant", "unknown-custom", "narrow-read", "compaction"] as const) {
  test(`resume fails closed before model access: ${damage}`, { timeout: 10000 }, async (t) => {
    const f = await fixture(t); const launch = await f.open(); const id = launch.runtime.scope.agentId;
    await launch.runtime.runners.for(id).submit({ id: "seed", text: "known input", intent: "steer" });
    await until(async () => (await launch.runtime.sessions.requireAgent(id)).status === "completed");
    const agent = await launch.runtime.sessions.requireAgent(id); await launch.close();
    const manager = SessionManager.open(agent.session.file!);
    if (damage === "unknown-user") manager.appendMessage({ role: "user", content: "UNPROVENANCED_BODY", timestamp: Date.now() });
    if (damage === "unknown-assistant") {
      const prior = manager.getEntries().find((entry) => entry.type === "message" && entry.message.role === "assistant"); assert.ok(prior?.type === "message" && prior.message.role === "assistant");
      manager.appendMessage({ ...prior.message, content: [{ type: "text", text: "UNPROVENANCED_BODY" }] });
    }
    if (damage === "unknown-custom") manager.appendCustomMessageEntry("unmanaged", "UNPROVENANCED_BODY", true);
    if (damage === "compaction") manager.appendCompaction("UNPROVENANCED_BODY", manager.getBranch().find((entry) => entry.type === "message")!.id, 1);
    if (damage === "narrow-read") {
      const original = f.options.workspaceFactory ?? (await import("../../core/workspace/service.ts")).createWorkspaceServices;
      f.options.workspaceFactory = async (options) => {
        const services = await original(options);
        return { ...services, workspace: { ...services.workspace, async policyFor(id) { return { ...await services.workspace.policyFor(id), read: [] }; } } };
      };
    }
    const requests = f.offline.requests;
    await assert.rejects(f.open(id), /Managed history rejected/);
    assert.equal(f.offline.requests, requests);
  });
}

test("resumed SDK revalidates historical authority on every model request, not just startup", { timeout: 15000 }, async (t) => {
  const f = await fixture(t); const first = await f.open(); const id = first.runtime.scope.agentId;
  await first.runtime.runners.for(id).submit({ id: "seed", text: "known readable history", intent: "steer" });
  await until(async () => (await first.runtime.sessions.requireAgent(id)).status === "completed");
  await first.close();
  const resumed = await f.open(id); const runtime = resumed.runtime;
  const current = await runtime.policy.effective(id);
  const narrowed = await runtime.policy.resolve({ agentId: id, workspace: await runtime.workspace.policyFor(id), selected: {
    schemaVersion: 1, id: "minimal", name: "No historical read access", tools: [], read: [], write: [], command: "deny", commandNetwork: "off",
  } });
  assert.notEqual(current.revision, narrowed.revision);
  await runtime.policy.install(id, narrowed); await runtime.sessions.setProfile(id, narrowed.profileId, narrowed.revision);
  const requests = f.offline.requests;
  await runtime.runners.for(id).submit({ id: "after-revocation", text: "must not replay revoked history", intent: "steer" });
  await until(async () => (await runtime.sessions.requireAgent(id)).status === "failed");
  assert.equal(f.offline.requests, requests, "revoked history must not reach the stream/provider boundary");
});

test("explicit child reopen reattenuates ancestor permissions and denies stale historical material without rebinding resources or allowing foreign/deeper ownership", { timeout: 15000 }, async (t) => {
  const f = await fixture(t); const launch = await f.open(); const runtime = launch.runtime; const rootId = runtime.scope.agentId;
  const group = await runtime.sessions.registerGroup(rootId, [{ task: "child history" }], "blocking");
  const id = group.childIds[0]!; const child = await runtime.sessions.requireAgent(id); const run = await runtime.sessions.createRun(id);
  const runner = await runtime.runners.startChild({ scope: { ...runtime.scope, agentId: id, parentId: rootId, workingCopyId: child.workingCopyId, policyRevision: child.policyRevision }, agent: await runtime.sessions.requireAgent(id), run, parentCeiling: await runtime.policy.effective(rootId) });
  const outcome = await runner.promptUntilSettled(run, { id: "child-seed", text: "known child history", intent: "followUp" });
  await runtime.sessions.recordOutcome(outcome, { notifyParent: false }); await runner.close();
  const copy = await runtime.workspace.currentWorkingCopy(rootId);
  const restricted = await f.store.create({ name: "Restricted ancestor", tools: [], read: [], write: [], command: "deny", commandNetwork: "off" }, { registry: runtime.tools, rootIds: copy.roots.map((root) => root.id) });
  await new ToolProfilesController({ runtime, store: f.store }).activate(restricted.id);
  const requests = f.offline.requests;
  await assert.rejects(runtime.sessions.withInputLock(id, () => runtime.runners.openExistingSession(id)), /Managed history rejected/);
  assert.equal(f.offline.requests, requests);
  assert.deepEqual((await runtime.sessions.requireAgent(id)).session, child.session);
  assert.equal((await runtime.sessions.requireAgent(id)).workingCopyId, child.workingCopyId);
  assert.deepEqual(await runtime.workspace.listReadableFiles(id, child.workingCopyId), []);
  await assert.rejects(runtime.runners.openExistingSession(rootId), /not a child/);
  await assert.rejects(runtime.runners.openExistingSession("foreign-root"), /not a child/);
  const parent = await runtime.sessions.requireAgent(rootId);
  const bad = { reopen: true as const, scope: { ...runtime.scope, agentId: id, parentId: rootId, workingCopyId: child.workingCopyId, policyRevision: (await runtime.policy.effective(id)).revision }, agent: { ...await runtime.sessions.requireAgent(id), level: 3 as const }, parentCeiling: await runtime.policy.effective(rootId) };
  assert.throws(() => assertManagedWorkerLaunch({ ...runtime.scope, policyRevision: parent.policyRevision }, parent, bad), /ownership.*mismatch/);
});

test("guarded SessionManager rejects switching to an unvalidated historical branch instead of treating old entries as fresh live messages", async (t) => {
  const f = await fixture(t); const launch = await f.open(); const runtime = launch.runtime; const id = runtime.scope.agentId;
  await runtime.runners.for(id).submit({ id: "seed", text: "validated branch", intent: "steer" });
  await until(async () => (await runtime.sessions.requireAgent(id)).status === "completed");
  const manager = SessionManager.open((await runtime.sessions.requireAgent(id)).session.file!);
  const selected = manager.getLeafId()!;
  const unvalidated = manager.appendMessage({ role: "user", content: "UNKNOWN_OTHER_BRANCH", timestamp: Date.now() });
  manager.branch(selected);
  const projection = await createManagedHistoryProjection(runtime, manager);
  assert.ok(!JSON.stringify(projection.manager.buildSessionProjection().messages).includes("UNKNOWN_OTHER_BRANCH"));
  manager.branch(unvalidated);
  assert.throws(() => projection.manager.buildSessionProjection(), /Managed history rejected/);
});
