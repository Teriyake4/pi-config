import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import test from "node:test";
import type { TestContext } from "node:test";
import { createAgentSession, DefaultResourceLoader, SessionManager, SettingsManager } from "@earendil-works/pi-coding-agent";
import type { AgentSession, ExtensionAPI, ExtensionContext, ExtensionFactory, ExtensionUIContext, ModelRuntime } from "@earendil-works/pi-coding-agent";
import extension, { SubagentController, piResultDeliveryPort, ResultDeliveryLedger, RESULT_MESSAGE_TYPE } from "../../../extensions/subagents/index.ts";
import { subagentEnvelope } from "../../../extensions/subagents/tool.ts";
import { configureNativeServices, defineManagedExtension, EXTENSION_IDS, getNativeCoordinator } from "../../../core/pi/index.ts";
import { createNativeCompositionFactory } from "../../../core/runtime/native-composition.ts";
import type { HarnessRuntime } from "../../../core/runtime/index.ts";

import { gate, offlineModels, until } from "../../core/runner-fixtures.ts";
import { unavailableService } from "../../helpers/runtime.ts";

const timeout = { timeout: 45000 };
async function nativeFixture(t: TestContext, options: { interactive?: boolean; approve?: boolean } = {}) {
  const directory = await mkdtemp(fileURLToPath(new URL("./.native-", import.meta.url)));
  await mkdir(join(directory, ".harness"), { mode: 0o700 });
  await writeFile(join(directory, "source.txt"), "native subagent source\n");
  const offline = await offlineModels();
  const toolNames: string[][] = [];
  const toolSessions: (string | undefined)[] = [];
  const stream = offline.models.streamSimple.bind(offline.models);
  offline.models.streamSimple = (model, context, options) => {
    toolNames.push(context.tools?.map((tool) => tool.name) ?? []);
    toolSessions.push((options as { sessionId?: string } | undefined)?.sessionId);
    return stream(model, context, options);
  };
  const sessions = new Set<AgentSession>();
  let controller: SubagentController;
  const errors: string[] = [];
  const notices: string[] = [];
  let runtime!: HarnessRuntime, api!: ExtensionAPI, context!: ExtensionContext;
  const factory = createNativeCompositionFactory();
  // Only subagents is under test. The other seven native callbacks are lifecycle-only
  // stand-ins, not a claim that all eight native features/UI have migrated.
  const factories: ExtensionFactory[] = EXTENSION_IDS.map((id) => id === "subagents" ? extension : defineManagedExtension(id, () => {
    throw new Error("The native root must not use a managed callback.");
  }, (pi, access) => {
    if (id === "sandbox") { api = pi; configureNativeServices(pi, factory); }
    access.onLifecycle({ ready(value, host) { runtime = value; context = host.context; } });
  }));
  const start = async (manager?: SessionManager, reason: "startup" | "resume" = "startup") => {
    const settings = SettingsManager.inMemory({ compaction: { enabled: false }, retry: { enabled: false }, cacheWarming: "off" });
    const agentDir = join(directory, ".harness", "native-config");
    const loader = new DefaultResourceLoader({ cwd: directory, agentDir, settingsManager: settings,
      noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true, extensionFactories: factories });
    await loader.reload();
    const loaded = loader.getExtensions();
    assert.deepEqual(loaded.errors, []);
    const subagents = loaded.extensions.find((item) => item.tools.has("agent"));
    assert.ok(subagents, "native discovery registers the tool before service preparation");
    assert.equal(subagents.commands.has("subagents"), false);
    const { session } = await createAgentSession({ cwd: directory, agentDir, modelRuntime: offline.models,
      model: offline.models.getModel("anthropic", "claude-opus-4-6")!,
      sessionManager: manager ?? SessionManager.create(directory, join(directory, ".harness", "native-sessions")),
      settingsManager: settings, resourceLoader: loader, sessionStartEvent: { type: "session_start", reason } });
    sessions.add(session);
    const ui: ExtensionUIContext = { ...unavailableService<ExtensionUIContext>("scripted-native-ui"),
      notify(message) { notices.push(message); }, setStatus() {},
      // Scripted user answer for root approval prompts (delegation under a `command: "prompt"` profile).
      ...(options.approve ? { async select(title: string) { notices.push(title); return "Yes"; } } : {}),
    };
    await session.bindExtensions({ mode: options.interactive ? "tui" : "rpc", ...(options.interactive ? { uiContext: ui } : {}),
      onError(error) { errors.push(`${error.event}: ${error.error}`); } });
    const coordinator = getNativeCoordinator(api);
    assert.equal(coordinator.state, "ready", `native startup: ${String(coordinator.error)}; ${errors.join("; ")}`);
    assert.equal(coordinator.requireRuntime(context), runtime);
    controller = new SubagentController({ services: runtime, reportError(error) { errors.push(String(error)); } });
    return session;
  };
  const shutdown = async (session: AgentSession, reason: "quit" | "resume" = "quit") => {
    await controller.dispose();
    await session.extensionRunner.emit({ type: "session_shutdown", reason });
    session.dispose(); sessions.delete(session);
  };
  t.after(async () => {
    offline.releaseAll();
    for (const session of sessions) await shutdown(session);
    await rm(directory, { recursive: true, force: true });
  });
  return { directory, offline, get controller() { return controller; }, toolNames, toolSessions, errors, notices, start, shutdown, get runtime() { return runtime; }, get context() { return context; }, get api() { return api; } };
}

async function transcript(file: string): Promise<Record<string, unknown>[]> {
  return (await readFile(file, "utf8")).trim().split("\n").map((line: string) => JSON.parse(line));
}

test("ordinary SDK discovery binds subagents to native Pi; blocking controlled SDK children run concurrently and reopen exact saved resources", timeout, async (t) => {
  const f = await nativeFixture(t);
  const root = await f.start(), runtime = f.runtime, rootId = runtime.scope.agentId;
  const manager = root.sessionManager, model = root.model;
  assert.equal(f.offline.requests, 0);
  assert.ok((await runtime.policy.effective(rootId)).toolIds.includes("subagents"), "late tool registration refreshes the saved native profile");
  f.offline.hold = true;
  const blocking = f.controller.spawnGroup(f.runtime.scope.agentId, [{"task": "native child one"}, {"task": "native child two"}], "blocking");
  await until(() => f.offline.requests === 2);
  const children = (await runtime.sessions.listAgents(rootId)).filter((agent) => agent.parentId === rootId);
  assert.equal(children.length, 2);
  assert.equal(new Set(children.map((agent) => agent.workingCopyId)).size, 2);
  assert.equal(new Set(children.map((agent) => agent.session.file)).size, 2);
  for (const child of children) {
    assert.deepEqual(child.model, { provider: model!.provider, id: model!.id });
    assert.notEqual(child.session.id, manager.getSessionId());
    assert.equal((await runtime.workspace.currentWorkingCopy(child.id)).id, child.workingCopyId);
  }
  f.offline.releaseAll(); await blocking;
  await until(async () => (await runtime.sessions.listAgents(rootId)).filter((agent) => agent.parentId === rootId).every((agent) => agent.status === "completed"));
  assert.equal(root.sessionManager, manager); assert.equal(root.model, model);
  const child = children[0]!;
  assert.match(await readFile(child.session.file!, "utf8"), /native child/);
  await runtime.runners.for(child.id).close();
  await f.controller.followUp(rootId, child.id, "native explicit followup", "async");
  await until(async () => (await runtime.sessions.pendingResults(rootId)).some((row) => row.outcome.agentId === child.id));
  const reopened = await runtime.sessions.requireAgent(child.id);
  assert.deepEqual(reopened.session, child.session); assert.equal(reopened.workingCopyId, child.workingCopyId); assert.deepEqual(reopened.model, child.model);
  assert.equal(reopened.policyRevision, (await runtime.policy.effective(child.id)).revision);
  const entries = await transcript(child.session.file!);
  assert.equal(entries.filter((entry) => entry.type === "message" && typeof entry.message === "object" && entry.message !== null && "role" in entry.message && entry.message.role === "user").length, 2);
  assert.deepEqual(f.errors, []);
  const childSessions = new Set(children.map((agent) => agent.session.id));
  const childTools = f.toolNames.filter((_, index) => childSessions.has(f.toolSessions[index]!));
  assert.ok(childTools.length >= 3, "child requests are attributed by session");
  assert.ok(childTools.every((names) => names.includes("agent") && names.includes("read")), `controlled children inherit policy-backed tool names: ${JSON.stringify(childTools)}`);
  // The root's own requests (e.g. a background-result wake) are asserted separately: only the root session.
  assert.ok(f.toolSessions.every((session) => childSessions.has(session!) || session === manager.getSessionId()));
});

test("native list_models uses the bound session registry; spawn default and override reach the real child model runtime, one child per call", timeout, async (t) => {
  // The default Write profile prompts for delegation: the root user approves each call via the real UI path.
  const f = await nativeFixture(t, { interactive: true, approve: true });
  const root = await f.start(), runtime = f.runtime, rootId = runtime.scope.agentId;
  const parentModel = root.model!;
  // Pin the offline runtime's public available snapshot to two real catalog models (plus a virtual router that must be filtered).
  const second = f.offline.models.getModels(parentModel.provider).find((model) => model.id !== parentModel.id && model.api !== "pi-virtual")!;
  assert.ok(second);
  const virtual = { ...second, id: "virtual-router", api: "pi-virtual" } as typeof second;
  f.offline.models.getAvailableSnapshot = () => [parentModel, second, virtual];
  assert.ok(f.context.modelRegistry.getAvailable().some((model) => model.id === "virtual-router"));
  const available = f.context.modelRegistry.getAvailable().filter((model) => model.api !== "pi-virtual");
  const other = available.find((model) => model.provider !== parentModel.provider || model.id !== parentModel.id);
  assert.ok(other, "offline catalog offers a second physical model");
  const used: string[] = [];
  const stream = f.offline.models.streamSimple.bind(f.offline.models);
  f.offline.models.streamSimple = (model, context, options) => { used.push(`${model.provider}/${model.id}`); return stream(model, context, options); };
  const listed = JSON.parse((await runtime.tools.dispatch(rootId, "subagents", subagentEnvelope("list_models", { query: other.id.toUpperCase() }))).text);
  assert.ok(listed.models.includes(`${other.provider}/${other.id}`));
  assert.ok(listed.models.every((m: unknown) => typeof m === "string"), "only provider/id strings, no credentials/URLs");
  assert.ok(listed.models.length <= 50 && listed.matched >= listed.models.length);
  const all = JSON.parse((await runtime.tools.dispatch(rootId, "subagents", subagentEnvelope("list_models", {}))).text);
  assert.equal(all.matched, 2, "virtual router filtered");
  assert.ok(!all.models.some((m: string) => m.endsWith("/virtual-router")));
  const virtualSpawn = await runtime.tools.dispatch(rootId, "subagents", subagentEnvelope("agent", { prompt: "virtual", description: "virtual", model: `${virtual.provider}/${virtual.id}` })).then((r) => r.text, String);
  assert.match(virtualSpawn, /not an available model/);
  assert.equal(all.default, `${parentModel.provider}/${parentModel.id}`);
  assert.equal((await runtime.sessions.listAgents(rootId)).length, 1, "list_models allocates nothing");
  const bad = await runtime.tools.dispatch(rootId, "subagents", subagentEnvelope("agent", { prompt: "bad", description: "bad", model: `${other.provider}/${other.id}-missing` })).then((r) => r.text, String);
  assert.match(bad, /not an available model[\s\S]*list_models/);
  assert.equal((await runtime.sessions.listAgents(rootId)).length, 1, "invalid model rejected before child allocation");
  assert.equal(used.length, 0);
  await runtime.tools.dispatch(rootId, "subagents", subagentEnvelope("agent", { prompt: "inherit model", description: "inherit model" }));
  assert.deepEqual(used, [`${parentModel.provider}/${parentModel.id}`]);
  await runtime.tools.dispatch(rootId, "subagents", subagentEnvelope("agent", { prompt: "override model", description: "override model", name: "override", model: `${other.provider}/${other.id}` }));
  assert.deepEqual(used.slice(1), [`${other.provider}/${other.id}`]);
  const override = (await runtime.sessions.listAgents(rootId)).find((agent) => agent.name === "override")!;
  assert.deepEqual(override.model, { provider: other.provider, id: other.id });
  await runtime.runners.for(override.id).close();
  await runtime.tools.dispatch(rootId, "subagents", subagentEnvelope("agent", { prompt: "again", resume: "override" }));
  assert.deepEqual(used.slice(2), [`${other.provider}/${other.id}`], "resume keeps the child's saved model");
  assert.equal((await runtime.sessions.listAgents(rootId)).filter((agent) => agent.parentId === rootId).length, 2);
  await assert.rejects(runtime.tools.dispatch(rootId, "subagents", subagentEnvelope("agent", { prompt: "legacy", tasks: [{ task: "legacy" }] } as never)), /Unexpected agent argument: tasks/);
  assert.deepEqual(f.errors, []);
});

test("native safe-boundary delivery waits for persisted Pi entries and reconciles append-before-ack across ordinary native resume", timeout, async (t) => {
  const f = await nativeFixture(t);
  const first = await f.start(), runtime = f.runtime, id = runtime.scope.agentId;
  await f.controller.spawnGroup(f.runtime.scope.agentId, [{"task": "async durable native child"}], "async");
  await until(async () => (await runtime.sessions.pendingResults(id)).length === 1);
  const [pending] = await runtime.sessions.pendingResults(id); assert.ok(pending);
  assert.equal(first.sessionManager.getEntries().filter((entry) => entry.type === "custom_message" && entry.customType === RESULT_MESSAGE_TYPE).length, 0, "an idle child completion is not a parent decision boundary");
  // Fault only the existing acknowledgement operation, after the real Pi append.
  runtime.sessions.acknowledgeDelivery = async () => { throw new Error("native append-before-ack fault"); };
  await first.prompt("native parent decision boundary");
  const messages = first.sessionManager.getEntries().filter((entry) => entry.type === "custom_message" && entry.customType === RESULT_MESSAGE_TYPE);
  assert.equal(messages.length, 1);
  const resultMessage = messages[0]!;
  assert.equal(resultMessage.type, "custom_message");
  if (resultMessage.type === "custom_message") {
    assert.equal(resultMessage.display, true, "native result renders as the one themed notification card");
    const resultContent = resultMessage.content;
    assert.equal(typeof resultContent, "string");
    if (typeof resultContent === "string") {
      const name = (await runtime.sessions.requireAgent(pending.outcome.agentId)).name ?? "subagent";
      assert.ok(!resultContent.includes(pending.outcome.agentId) && !resultContent.includes(pending.outcome.runId), "no raw IDs in the delivered text");
      assert.equal(resultContent, `Subagent ${name}: ${pending.outcome.status}\n${pending.outcome.summary}\nChanges remain staged in the child; review and explicitly merge them.${name === "subagent" ? "" : ` Full result: get_subagent_result with agent "${name}".`}`);
      assert.doesNotMatch(resultContent, /async durable native child/, "delivery contains the settled outcome, not the child task or transcript");
    }
  }
  const file = first.sessionManager.getSessionFile()!;
  assert.equal((await transcript(file)).filter((entry) => entry.type === "custom_message" && entry.customType === RESULT_MESSAGE_TYPE).length, 1);
  assert.equal((await runtime.sessions.pendingResults(id)).length, 1);
  const requests = f.offline.requests;
  await f.shutdown(first, "resume");
  const resumed = await f.start(SessionManager.open(file), "resume");
  assert.equal(f.runtime.scope.agentId, id); assert.equal(f.offline.requests, requests, "resume must not rerun child tasks");
  assert.deepEqual(await f.runtime.sessions.pendingResults(id), []);
  await resumed.prompt("next native decision boundary");
  const saved = (await transcript(file)).filter((entry) => entry.type === "custom_message" && entry.customType === RESULT_MESSAGE_TYPE);
  assert.equal(saved.length, 1, "the stable run/delivery ID prevents a duplicate append after resume");
  assert.deepEqual(f.errors, []);
});

test("native result reconciliation does not acknowledge a Pi entry buffered before the first assistant response", timeout, async (t) => {
  const f = await nativeFixture(t);
  const root = await f.start(), runtime = f.runtime, id = runtime.scope.agentId;
  await f.controller.spawnGroup(f.runtime.scope.agentId, [{"task": "buffered receipt"}], "async");
  await until(async () => (await runtime.sessions.pendingResults(id)).length === 1);
  let acknowledgements = 0;
  const acknowledge = runtime.sessions.acknowledgeDelivery.bind(runtime.sessions);
  runtime.sessions.acknowledgeDelivery = async (...args) => { acknowledgements++; await acknowledge(...args); };
  const ledger = new ResultDeliveryLedger(runtime.sessions);
  const port = piResultDeliveryPort(f.api, f.context, { persisted: true });
  await ledger.flush(id, port, { send: true });
  await ledger.flush(id, port, { send: true, retryMissing: true });
  assert.equal(root.sessionManager.getEntries().filter((entry) => entry.type === "custom_message" && entry.customType === RESULT_MESSAGE_TYPE).length, 1);
  assert.equal((await port.entries())[0]?.persisted, false);
  assert.equal(acknowledgements, 0); assert.equal((await runtime.sessions.pendingResults(id)).length, 1);
  await root.prompt("first native assistant persistence boundary");
  await until(async () => (await runtime.sessions.pendingResults(id)).length === 0);
  assert.ok(acknowledgements > 0);
  assert.equal((await transcript(root.sessionManager.getSessionFile()!)).filter((entry) => entry.type === "custom_message" && entry.customType === RESULT_MESSAGE_TYPE).length, 1);
});

test("native lifetime shutdown cancels held child work, preserves interrupted outcomes, and resumes without launching it again", timeout, async (t) => {
  const f = await nativeFixture(t);
  const first = await f.start(), runtime = f.runtime, id = runtime.scope.agentId;
  await first.prompt("persist the ordinary native root");
  f.offline.hold = true;
  await f.controller.spawnGroup(f.runtime.scope.agentId, [{"task": "held native work"}], "async");
  await until(() => f.offline.requests === 2);
  const [child] = (await runtime.sessions.listAgents(id)).filter((agent) => agent.parentId === id); assert.ok(child);
  const file = first.sessionManager.getSessionFile()!;
  const closing = f.shutdown(first, "resume");
  f.offline.releaseAll(); await closing;
  const requests = f.offline.requests;
  const resumed = await f.start(SessionManager.open(file), "resume");
  const saved = await f.runtime.sessions.requireAgent(child.id);
  assert.equal(saved.status, "interrupted"); assert.deepEqual(saved.session, child.session); assert.equal(saved.workingCopyId, child.workingCopyId);
  assert.equal(f.offline.requests, requests);
  const [outcome] = await f.runtime.sessions.pendingResults(id); assert.ok(outcome); assert.equal(outcome.outcome.status, "interrupted");
  f.offline.hold = false;
  const sent = await f.controller.sendToDescendant(child.id, { id: "resume-exact", intent: "followUp", text: "resume exact saved child" });
  assert.equal(sent.agentId, child.id);
  f.offline.releaseAll();
  await f.controller.waitForBackground();
  const latest = await f.runtime.sessions.latestOutcome?.(child.id);
  assert.notEqual(latest?.runId, outcome.outcome.runId);
  assert.equal(f.offline.requests, requests + 1);
  assert.deepEqual(f.errors, []);
});

for (const waitingOn of ["model", "approval"] as const) {
  test(`ordinary native model-tool abort cancels blocking follow-up ${waitingOn} wait only; accepted async and sibling work survive`, timeout, async (t) => {
    const f = await nativeFixture(t, { interactive: true });
    const root = await f.start(), runtime = f.runtime, rootId = runtime.scope.agentId;

    await f.controller.spawnGroup(f.runtime.scope.agentId, [{ task: "target seed", name: "target" }, { task: "async seed", name: "async-seed" }, { task: "sibling seed", name: "sibling" }], "blocking");
    const children = (await runtime.sessions.listAgents(rootId)).filter((agent) => agent.parentId === rootId);
    const target = children.find((agent) => agent.task === "target seed")!;
    const asyncChild = children.find((agent) => agent.task === "async seed")!;
    const sibling = children.find((agent) => agent.task === "sibling seed")!;
    assert.equal(children.length, 3);

    const draft = { id: "saved-child-draft", text: "keep this draft", intent: "followUp" as const, queuedAt: "2026-01-01T00:00:00Z" };
    await runtime.sessions.saveDraft(target.id, [draft]);
    const cancelledCommands: string[] = [], cancelledApprovals: string[] = [];
    const cancelCommands = runtime.commands.cancelFor.bind(runtime.commands);
    runtime.commands.cancelFor = async (id) => { cancelledCommands.push(id); await cancelCommands(id); };
    const cancelApprovals = runtime.approvals.cancelPendingFor.bind(runtime.approvals);
    runtime.approvals.cancelPendingFor = async (id) => { cancelledApprovals.push(id); await cancelApprovals(id); };
    const approvalJobs: Promise<unknown>[] = [];
    const unsubscribe = runtime.events.subscribe("approval.requested", (approval) => {
      // Script only the root USER's explicit approval of the two delegation calls.
      // The target child's command approval intentionally remains unresolved.
      if (approval.binding.agentId !== rootId) return;
      const job = runtime.approvals.resolve(rootId, approval.id, approval.binding, "approve");
      approvalJobs.push(job); void job.catch(() => {});
    });
    t.after(unsubscribe);
    const require = createRequire(import.meta.resolve("@earendil-works/pi-coding-agent"));
    const aiPath = require.resolve.paths("@earendil-works/pi-ai")?.map((directory) => join(directory, "@earendil-works/pi-ai/dist/index.js")).find(existsSync);
    assert.ok(aiPath);
    const ai = await import(pathToFileURL(aiPath).href) as { createAssistantMessageEventStream(): ReturnType<ModelRuntime["streamSimple"]> };
    type Assistant = Awaited<ReturnType<ModelRuntime["completeSimple"]>>;
    const signals = new Map<string, AbortSignal>();
    const finishHeld = new Map<string, () => void>();
    f.offline.models.streamSimple = (model, context, options) => {
      const user = context.messages.filter((entry) => entry.role === "user").at(-1);
      assert.ok(user);
      const text = typeof user.content === "string" ? user.content : user.content.filter((part) => part.type === "text").map((part) => part.text).join("\n");
      assert.ok(options?.signal);
      if (!signals.has(text)) signals.set(text, options.signal);
      let content: Assistant["content"] = [{ type: "text", text: "offline followup finished" }];
      if (text === "root model-controlled followups" && !context.messages.some((entry) => entry.role === "toolResult" && entry.toolCallId === "blocking-followup")) content = [
        { type: "toolCall", id: "accepted-async-followup", name: "agent", arguments: { resume: "async-seed", prompt: "accepted async followup", run_in_background: true } },
        { type: "toolCall", id: "blocking-followup", name: "agent", arguments: { resume: "target", prompt: "blocking target followup" } },
      ];
      else if (text === "blocking target followup" && waitingOn === "approval" && !context.messages.some((entry) => entry.role === "toolResult" && entry.toolCallId === "child-command-awaiting-approval")) content = [
        { type: "toolCall", id: "child-command-awaiting-approval", name: "bash", arguments: { command: "printf must-not-execute" } },
      ];
      const message: Assistant = { role: "assistant", api: model.api, provider: model.provider, model: model.id, content,
        usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
        stopReason: content.some((part) => part.type === "toolCall") ? "toolUse" : "stop", timestamp: Date.now() };
      const stream = ai.createAssistantMessageEventStream(); stream.push({ type: "start", partial: message });
      let done = false;
      const finish = (aborted = false): void => {
        if (done) return;
        done = true;
        const result: Assistant = { ...message, stopReason: aborted ? "aborted" : message.stopReason };
        if (aborted) stream.push({ type: "error", reason: "aborted", error: result });
        else stream.push({ type: "done", reason: message.stopReason as "stop" | "toolUse", message: result });
        stream.end(result);
      };
      if (text === "accepted async followup" || text === "unrelated sibling followup" || (text === "blocking target followup" && waitingOn === "model")) {
        finishHeld.set(text, () => finish());
        f.offline.pending.push(() => finish()); // Also releases native streams on a failed assertion/fixture teardown.
        options.signal.addEventListener("abort", () => finish(true), { once: true });
        if (options.signal.aborted) finish(true);
      } else finish();
      return stream;
    };
    await f.controller.followUp(rootId, sibling.id, "unrelated sibling followup", "async");
    await until(() => signals.has("unrelated sibling followup"));

    const settled: boolean[] = [];
    const off = root.subscribe((event) => { if (event.type === "agent_settled") settled.push(event.aborted); });
    t.after(off);
    const running = root.prompt("root model-controlled followups"); void running.catch(() => {});
    await until(() => signals.has("blocking target followup") && signals.has("accepted async followup"));

    if (waitingOn === "approval") {
      await until(async () => (await runtime.approvals.pendingFor(target.id)).length === 1);
      assert.equal(f.notices.some((notice) => notice.includes("/subagents")), false);
    }
    const active = await runtime.sessions.requireAgent(target.id); assert.ok(active.activeRunId);
    const stopping = root.abort(); void stopping.catch(() => {});
    await until(() => signals.get("blocking target followup")!.aborted);

    await stopping; await running;

    await Promise.all(approvalJobs);
    await until(async () => (await runtime.sessions.requireAgent(target.id)).status === "interrupted");
    assert.ok(settled.includes(true), "the native root must emit agent_settled without releasing the target manually");
    assert.equal((await runtime.sessions.requireAgent(rootId)).status, "interrupted");
    assert.deepEqual(await runtime.approvals.pendingFor(target.id), []);
    assert.ok(cancelledCommands.includes(target.id)); assert.ok(cancelledApprovals.includes(target.id));
    for (const child of [asyncChild, sibling]) {
      assert.equal((await runtime.sessions.requireAgent(child.id)).status, "running");
      assert.ok(!cancelledCommands.includes(child.id)); assert.ok(!cancelledApprovals.includes(child.id));
    }
    assert.equal(signals.get("accepted async followup")!.aborted, false);
    assert.equal(signals.get("unrelated sibling followup")!.aborted, false);
    assert.deepEqual(await runtime.sessions.readDraft(target.id), [draft]);
    assert.ok(!(await runtime.sessions.pendingResults(rootId)).some((result) => result.outcome.runId === active.activeRunId), "blocking run notification routing stays false");
    finishHeld.get("accepted async followup")!(); finishHeld.get("unrelated sibling followup")!();
    await until(async () => (await runtime.sessions.pendingResults(rootId)).length === 2);
    const outcomes = await runtime.sessions.pendingResults(rootId);
    assert.deepEqual(outcomes.map((row) => row.outcome.agentId).sort(), [asyncChild.id, sibling.id].sort());
    assert.ok(outcomes.every((row) => row.outcome.status === "completed"));
    assert.deepEqual(f.errors, []);
  });
}

test("real controlled child can delegate once; the leaf model cannot see delegation", timeout, async (t) => {
  const f = await nativeFixture(t, { interactive: true });
  const first = await f.start();
  await first.prompt("persist native root for nested restart");
  const runtime = f.runtime, rootId = runtime.scope.agentId;
  const off = runtime.events.subscribe("approval.requested", (request) => {
    void runtime.approvals.resolve(rootId, request.id, request.binding, "approve").catch((error: unknown) => f.errors.push(String(error)));
  });
  t.after(off);
  const require = createRequire(import.meta.resolve("@earendil-works/pi-coding-agent"));
  const aiPath = require.resolve.paths("@earendil-works/pi-ai")?.map((directory) => join(directory, "@earendil-works/pi-ai/dist/index.js")).find(existsSync);
  assert.ok(aiPath);
  const ai = await import(pathToFileURL(aiPath).href) as { createAssistantMessageEventStream(): ReturnType<ModelRuntime["streamSimple"]> };
  type Assistant = Awaited<ReturnType<ModelRuntime["completeSimple"]>>;
  const seen = new Map<string, readonly string[]>();
  f.offline.models.streamSimple = (model, context) => {
    const last = context.messages.filter((entry) => entry.role === "user").at(-1);
    assert.ok(last);
    const text = typeof last.content === "string" ? last.content : last.content.filter((part) => part.type === "text").map((part) => part.text).join("");
    seen.set(text, context.tools?.map((tool) => tool.name) ?? []);
    const delegate = text === "delegate once" && !context.messages.some((entry) => entry.role === "toolResult" && entry.toolCallId === "spawn-leaf");
    const content: Assistant["content"] = delegate
      ? [{ type: "toolCall", id: "spawn-leaf", name: "agent", arguments: { prompt: "leaf task", description: "leaf task" } }]
      : [{ type: "text", text: "offline finished" }];
    const stopReason = delegate ? "toolUse" : "stop";
    const message: Assistant = { role: "assistant", api: model.api, provider: model.provider, model: model.id, content,
      usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      stopReason, timestamp: Date.now() };
    const stream = ai.createAssistantMessageEventStream();
    stream.push({ type: "start", partial: message }); stream.push({ type: "done", reason: stopReason, message }); stream.end(message);
    return stream;
  };
  const group = await f.controller.spawnGroup(rootId, [{ task: "delegate once" }]);
  const [leaf] = (await runtime.sessions.listAgents(rootId)).filter((agent) => agent.level === 3);
  const parent = await runtime.sessions.requireAgent(group.childIds[0]!);
  const results = (await transcript(parent.session.file!)).filter((entry) => entry.type === "message" && (entry.message as { role?: string } | undefined)?.role === "toolResult");
  assert.equal(leaf?.parentId, parent.id, JSON.stringify(results));
  assert.equal(leaf?.status, "completed");
  assert.ok(seen.get("delegate once")?.includes("agent"));
  assert.ok(seen.get("leaf task")?.includes("read"));
  assert.equal(seen.get("leaf task")?.includes("agent"), false);
  assert.deepEqual(f.errors, []);
  const oldRun = (await runtime.sessions.latestOutcome?.(leaf!.id))?.runId;
  const rootFile = first.sessionManager.getSessionFile()!;
  await f.shutdown(first, "resume");
  const resumedRoot = await f.start(SessionManager.open(rootFile), "resume");
  await assert.rejects(f.runtime.runners.openExistingSession(leaf!.id), /different parent/);
  await assert.rejects(f.runtime.runners.openControlledDescendant!(rootId), /already owned/);
  const denied = await f.controller.followUp(rootId, leaf!.id, "model cannot resume a grandchild", "async", true).catch(String);
  assert.match(String(denied), /not owned/);
  assert.equal((await f.controller.sendToDescendant(leaf!.id, { id: "nested-resume", intent: "followUp", text: "resume exact leaf" })).disposition, "started");
  await until(async () => (await f.runtime.sessions.requireAgent(leaf!.id)).status === "completed");
  const resumed = await f.runtime.sessions.requireAgent(leaf!.id);
  assert.deepEqual(resumed.session, leaf!.session);
  assert.equal(resumed.workingCopyId, leaf!.workingCopyId);
  assert.notEqual((await f.runtime.sessions.latestOutcome?.(leaf!.id))?.runId, oldRun);
  assert.match(await readFile(leaf!.session.file!, "utf8"), /resume exact leaf/);
  const canonical = await readFile(leaf!.session.file!, "utf8");
  const beforeCorruption = f.offline.requests;
  await writeFile(leaf!.session.file!, `${canonical.split("\n")[0]}\n`);
  await assert.rejects(f.runtime.runners.openControlledDescendant!(leaf!.id), /diverges from the live branch/);
  assert.equal(f.offline.requests, beforeCorruption);
  await writeFile(leaf!.session.file!, canonical);
  const exact = await f.runtime.runners.openControlledDescendant!(leaf!.id);
  assert.equal(exact.agentId, leaf!.id);
  await writeFile(leaf!.session.file!, "corrupt child transcript\n");
  await assert.rejects(f.runtime.runners.openControlledDescendant!(leaf!.id), /unavailable.*corrupt/);
  assert.ok(resumedRoot.sessionManager.getEntries().some(entry => entry.type === "custom" && entry.customType === "harness.child-reopen-unavailable.v1"));

});

test("missing saved child transcript fails closed across native root restart", timeout, async (t) => {
  const f = await nativeFixture(t);
  const first = await f.start();
  await first.prompt("persist root for corrupt-child fixture");
  const rootId = f.runtime.scope.agentId;
  const group = await f.controller.spawnGroup(rootId, [{ task: "keep original identity" }]);
  const child = await f.runtime.sessions.requireAgent(group.childIds[0]!);
  const rootFile = first.sessionManager.getSessionFile()!;
  await f.shutdown(first, "resume");
  await rm(child.session.file!);
  await f.start(SessionManager.open(rootFile), "resume");
  const before = f.offline.requests;
  const result = await f.controller.followUp(rootId, child.id, "do not substitute", "async", true);
  assert.ok(result.error);
  assert.equal(f.offline.requests, before);
  assert.deepEqual((await f.runtime.sessions.listAgents(rootId)).filter((agent) => agent.parentId === rootId).map((agent) => agent.id), [child.id]);
  assert.equal((await f.runtime.sessions.latestOutcome?.(child.id))?.runId, group.results?.[0]?.outcome?.runId);
});


test("stopping a reserved spawn before its first SDK prompt cannot create a replacement run", timeout, async t => {
  const f = await nativeFixture(t);
  await f.start();
  const runtime = f.runtime, rootId = runtime.scope.agentId;
  const entered = gate(), release = gate();
  t.after(() => release.open());
  const controller = new SubagentController({ services: { ...runtime, runners: { ...runtime.runners,
    async startChild(launch, cancellation) {
      const runner = await runtime.runners.startChild(launch, cancellation);
      return { ...runner, async promptUntilSettled(run, input, work) {
        entered.open(); await release.promise;
        return runner.promptUntilSettled(run, input, work);
      } };
    },
  } }, reportError() {} });
  const group = await controller.spawnGroup(rootId, [{ task: "must not persist or run" }], "async");
  const id = group.childIds[0]!;
  await entered.promise;
  const child = await runtime.sessions.requireAgent(id);
  assert.ok(child.activeRunId);
  await controller.interrupt(id);
  release.open(); await controller.waitForBackground();
  assert.equal((await runtime.sessions.latestOutcome?.(id))?.runId, child.activeRunId);
  assert.equal((await runtime.sessions.requireAgent(id)).status, "interrupted");
  assert.equal(f.offline.requests, 0);
  assert.ok(!(await transcript(child.session.file!)).some(entry => entry.type === "message"));
});

test("interrupt settles an exact spawn reservation before any SDK runner attaches", timeout, async t => {
  const f = await nativeFixture(t);
  await f.start();
  const runtime = f.runtime, rootId = runtime.scope.agentId;
  const waiting = gate(), release = gate();
  t.after(() => release.open());
  const lock = runtime.sessions.withInputLock.bind(runtime.sessions);
  let childLocks = 0;
  runtime.sessions.withInputLock = async (id, action) => {
    if (id !== rootId && ++childLocks === 2) { waiting.open(); await release.promise; }
    return lock(id, action);
  };
  const group = await f.controller.spawnGroup(rootId, [{ task: "never attach" }], "async");
  const id = group.childIds[0]!;
  await waiting.promise;
  const reserved = await runtime.sessions.requireAgent(id);
  assert.equal(reserved.status, "starting");
  assert.ok(reserved.activeRunId);
  try { await f.controller.interrupt(id); }
  finally { release.open(); }
  await f.controller.waitForBackground();
  const result = await runtime.sessions.latestOutcome?.(id);
  assert.equal(result?.runId, reserved.activeRunId);
  assert.equal(result?.status, "interrupted");
  assert.equal((await runtime.sessions.requireAgent(id)).activeRunId, undefined);
  assert.equal(f.offline.requests, 0);
  await assert.rejects(readFile(reserved.session.file!), { code: "ENOENT" });
});

test("active parent: a background result is steered in at the next turn boundary, once, before the next model request", timeout, async (t) => {
  const f = await nativeFixture(t, { interactive: true });
  const root = await f.start(), runtime = f.runtime, rootId = runtime.scope.agentId;
  const off = runtime.events.subscribe("approval.requested", (request) => {
    if (request.binding.agentId === rootId) void runtime.approvals.resolve(rootId, request.id, request.binding, "approve").catch((error: unknown) => f.errors.push(String(error)));
  });
  t.after(off);
  const require = createRequire(import.meta.resolve("@earendil-works/pi-coding-agent"));
  const aiPath = require.resolve.paths("@earendil-works/pi-ai")?.map((directory) => join(directory, "@earendil-works/pi-ai/dist/index.js")).find(existsSync);
  assert.ok(aiPath);
  const ai = await import(pathToFileURL(aiPath).href) as { createAssistantMessageEventStream(): ReturnType<ModelRuntime["streamSimple"]> };
  type Assistant = Awaited<ReturnType<ModelRuntime["completeSimple"]>>;
  const textOf = (message: { content: unknown }) => typeof message.content === "string" ? message.content
    : (message.content as { type: string; text?: string }[]).filter((part) => part.type === "text").map((part) => part.text).join("\n");
  const rootRequests: string[][] = [];
  let releaseFinal: (() => void) | undefined;
  f.offline.models.streamSimple = (model, context) => {
    const users = context.messages.filter((entry) => entry.role === "user").map(textOf);
    const isRoot = users[0] === "root steer parent";
    if (isRoot) rootRequests.push(users);
    let content: Assistant["content"] = [{ type: "text", text: isRoot ? "root plain answer" : "background child done" }];
    if (isRoot && rootRequests.length === 1) content = [{ type: "toolCall", id: "spawn-bg", name: "agent", arguments: { prompt: "steered background child", description: "steered background child", run_in_background: true } }];
    const message: Assistant = { role: "assistant", api: model.api, provider: model.provider, model: model.id, content,
      usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      stopReason: content.some((part) => part.type === "toolCall") ? "toolUse" : "stop", timestamp: Date.now() };
    const stream = ai.createAssistantMessageEventStream(); stream.push({ type: "start", partial: message });
    const finish = () => { stream.push({ type: "done", reason: message.stopReason as "stop" | "toolUse", message }); stream.end(message); };
    // Hold the parent's plain-output turn (it is about to settle) until the child result exists.
    if (isRoot && rootRequests.length === 2) { releaseFinal = finish; f.offline.pending.push(finish); } else finish();
    return stream;
  };
  const running = root.prompt("root steer parent");
  await until(() => releaseFinal !== undefined);
  await until(async () => (await runtime.sessions.pendingResults(rootId)).length === 1);
  const [pending] = await runtime.sessions.pendingResults(rootId); assert.ok(pending);
  const body = `Subagent ${(await runtime.sessions.requireAgent(pending.outcome.agentId)).name ?? "subagent"}: ${pending.outcome.status}`;
  assert.equal(rootRequests.length, 2);
  assert.ok(rootRequests.every((users) => !users.some((text) => text.startsWith(body))), "no dispatch mid-tool or mid-message");
  releaseFinal!();
  await running;
  assert.equal(rootRequests.length, 3, "the steer continues the run that would otherwise settle, with one more request");
  assert.equal(rootRequests[2]!.filter((text) => text.startsWith(body)).length, 1, "the result appears exactly once before the next model request");
  const entries = root.sessionManager.getBranch();
  const results = entries.filter((entry) => entry.type === "custom_message" && entry.customType === RESULT_MESSAGE_TYPE);
  assert.equal(results.length, 1);
  const index = entries.indexOf(results[0]!);
  const before = entries.slice(0, index).filter((entry) => entry.type === "message").at(-1);
  assert.ok(before?.type === "message" && before.message.role === "assistant" && textOf(before.message) === "root plain answer", "steer lands after the parent's assistant output, never between a tool call and its result");
  await until(async () => (await runtime.sessions.pendingResults(rootId)).length === 0);
  assert.equal((await transcript(root.sessionManager.getSessionFile()!)).filter((entry) => entry.type === "custom_message" && entry.customType === RESULT_MESSAGE_TYPE).length, 1);
  const requests = f.offline.requests;
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(f.offline.requests, requests, "an idle parent gets no unsolicited model call");
  assert.deepEqual(f.errors, []);
});

for (const clear of [true, false]) {
  test(`aborted parent run${clear ? " with a cleared queue" : ""}: no extra request; the first next parent model request carries the result exactly once`, timeout, async (t) => {
    const f = await nativeFixture(t);
    const root = await f.start(), runtime = f.runtime, rootId = runtime.scope.agentId;
    await root.prompt("persist the native root");
    const require = createRequire(import.meta.resolve("@earendil-works/pi-coding-agent"));
    const aiPath = require.resolve.paths("@earendil-works/pi-ai")?.map((directory) => join(directory, "@earendil-works/pi-ai/dist/index.js")).find(existsSync);
    assert.ok(aiPath);
    const ai = await import(pathToFileURL(aiPath).href) as { createAssistantMessageEventStream(): ReturnType<ModelRuntime["streamSimple"]> };
    type Assistant = Awaited<ReturnType<ModelRuntime["completeSimple"]>>;
    const textOf = (message: { content: unknown }) => typeof message.content === "string" ? message.content
      : (message.content as { type: string; text?: string }[]).filter((part) => part.type === "text").map((part) => part.text).join("\n");
    const rootRequests: string[][] = [];
    let heldSignal: AbortSignal | undefined;
    f.offline.models.streamSimple = (model, context, options) => {
      const users = context.messages.filter((entry) => entry.role === "user").map(textOf);
      const isRoot = users[0] === "persist the native root";
      if (isRoot) rootRequests.push(users);
      const message: Assistant = { role: "assistant", api: model.api, provider: model.provider, model: model.id, content: [{ type: "text", text: "offline" }],
        usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
        stopReason: "stop", timestamp: Date.now() };
      const stream = ai.createAssistantMessageEventStream(); stream.push({ type: "start", partial: message });
      let done = false;
      const finish = (aborted = false) => {
        if (done) return; done = true;
        const result: Assistant = { ...message, stopReason: aborted ? "aborted" : "stop" };
        if (aborted) stream.push({ type: "error", reason: "aborted", error: result }); else stream.push({ type: "done", reason: "stop", message: result });
        stream.end(result);
      };
      if (isRoot && users.at(-1) === "run to abort" && !heldSignal) {
        heldSignal = options?.signal; f.offline.pending.push(() => finish());
        options?.signal?.addEventListener("abort", () => finish(true), { once: true });
      } else finish();
      return stream;
    };
    const running = root.prompt("run to abort"); void running.catch(() => {});
    await until(() => heldSignal !== undefined);
    await f.controller.spawnGroup(rootId, [{ task: "aborted parent child" }], "async");
    await until(async () => (await runtime.sessions.pendingResults(rootId)).length === 1);
    const [pending] = await runtime.sessions.pendingResults(rootId); assert.ok(pending);
    const body = `Subagent ${(await runtime.sessions.requireAgent(pending.outcome.agentId)).name ?? "subagent"}: ${pending.outcome.status}`;
    const before = rootRequests.length;
    if (clear) root.clearQueue();
    await root.abort(); await running;
    assert.equal(rootRequests.length, before, "the aborted run makes no extra model request");
    await root.prompt("next prompt after abort");
    assert.equal(rootRequests.length, before + 1, "no unneeded continuation on the next run");
    assert.equal(rootRequests[before]!.filter((text) => text.startsWith(body)).length, 1, "the first next parent request carries the result exactly once");
    await until(async () => (await runtime.sessions.pendingResults(rootId)).length === 0);
    assert.equal((await transcript(root.sessionManager.getSessionFile()!)).filter((entry) => entry.type === "custom_message" && entry.customType === RESULT_MESSAGE_TYPE).length, 1);
    assert.deepEqual(f.errors, []);
  });
}

test("real SDK: a multi-child background batch wakes the idle root with exactly one model turn and one result card", timeout, async (t) => {
  const f = await nativeFixture(t);
  const root = await f.start(), runtime = f.runtime, rootId = runtime.scope.agentId;
  const rootSession = root.sessionManager.getSessionId();
  f.offline.hold = true;
  await f.controller.spawnGroup(rootId, [{ task: "bg one" }, { task: "bg two" }], "async");
  await until(() => f.offline.pending.length === 2);
  f.offline.releaseAll();
  const cards = () => root.sessionManager.getEntries().filter((entry) => entry.type === "custom_message" && entry.customType === "subagents.result.v1");
  await until(async () => cards().length >= 1 && (await runtime.sessions.pendingResults(rootId)).length === 0);
  await until(() => root.isStreaming === false);
  await new Promise((resolve) => setTimeout(resolve, 600));
  assert.equal(cards().length, 1, "one result card");
  const ids = cards().flatMap((entry) => { const d = (entry as { details?: { batch?: { deliveryId: string }[]; deliveryId: string } }).details; return d?.batch?.map((b) => b.deliveryId) ?? [d?.deliveryId]; });
  assert.equal(new Set(ids).size, 2); assert.equal(ids.length, 2, "no delivery id repeated");
  assert.equal(f.toolSessions.filter((session) => session === rootSession).length, 1, "exactly one root model turn");
  assert.deepEqual(f.errors, []);
});

test("real SDK: a user prompt sent before the nudge receives the results once; the later nudge run carries none", timeout, async (t) => {
  const f = await nativeFixture(t);
  const root = await f.start(), runtime = f.runtime, rootId = runtime.scope.agentId;
  await root.prompt("persist the native root");
  f.offline.hold = true;
  await f.controller.spawnGroup(rootId, [{ task: "bg one" }, { task: "bg two" }], "async");
  await until(() => f.offline.pending.length === 2);
  f.offline.hold = false;
  f.offline.releaseAll();
  await until(async () => (await runtime.sessions.pendingResults(rootId)).length === 2);
  await root.prompt("user prompt first"); // inside the hold window: before any nudge
  const cards = () => root.sessionManager.getEntries().filter((entry) => entry.type === "custom_message" && entry.customType === RESULT_MESSAGE_TYPE);
  await until(async () => (await runtime.sessions.pendingResults(rootId)).length === 0);
  await new Promise((resolve) => setTimeout(resolve, 800));
  await until(() => root.isStreaming === false);
  assert.equal(cards().length, 1, "one result card");
  const ids = cards().flatMap((entry) => { const d = (entry as { details?: { batch?: { deliveryId: string }[]; deliveryId: string } }).details; return d?.batch?.map((b) => b.deliveryId) ?? [d?.deliveryId]; });
  assert.equal(ids.length, 2, "both results, no repeat");
  assert.deepEqual(f.errors, []);
});

test("real SDK: a nudge whose run fails preparation after before_agent_start loses nothing; the next run delivers once", timeout, async (t) => {
  const f = await nativeFixture(t);
  const root = await f.start(), runtime = f.runtime, rootId = runtime.scope.agentId;
  await root.prompt("persist the native root");
  // Fail the next run's preparation right after the before_agent_start handlers.
  const session = root as unknown as { _preparePromptAndToolLoadout(options: unknown): unknown };
  const prepare = session._preparePromptAndToolLoadout.bind(root);
  let failures = 0;
  session._preparePromptAndToolLoadout = (options) => { if (failures++ === 0) throw new Error("injected preparation failure"); return prepare(options); };
  f.offline.hold = true;
  await f.controller.spawnGroup(rootId, [{ task: "bg one" }], "async");
  await until(() => f.offline.pending.length === 1);
  f.offline.hold = false;
  f.offline.releaseAll();
  await until(() => failures >= 1);
  await until(() => root.isStreaming === false);
  await new Promise((resolve) => setTimeout(resolve, 600));
  const cards = () => root.sessionManager.getEntries().filter((entry) => entry.type === "custom_message" && entry.customType === RESULT_MESSAGE_TYPE);
  assert.equal(cards().length, 0, "nothing appended by the failed run");
  assert.equal((await runtime.sessions.pendingResults(rootId)).length, 1, "still pending");
  await root.prompt("next prompt");
  await until(async () => (await runtime.sessions.pendingResults(rootId)).length === 0);
  assert.equal(cards().length, 1, "delivered exactly once");
});
