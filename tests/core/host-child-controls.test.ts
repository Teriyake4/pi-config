import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { PassThrough } from "node:stream";
import test from "node:test";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { createEventChannel } from "../../core/events.ts";
import { brokerProfileStore, composeManaged, loadManagedExtensions } from "../../core/runtime/composition.ts";
import { createPiHost } from "../../core/pi/host.ts";
import { defineManagedExtension, EXTENSION_IDS } from "../../core/pi/index.ts";
import { createJsonlTransport } from "../../core/pi/rpc.ts";
import { createRpcClient, createRpcRunner } from "../../core/pi/runners.ts";
import { runManagedWorker, serveWorkerBroker } from "../../core/pi/workers.ts";
import { VISIBLE_USER_ENTRY } from "../../core/pi/transcripts.ts";
import { interruptManagedAgent } from "../../core/pi/interrupt.ts";
import type { AgentRecord, InputReceipt, RunOutcome, RunnerEvents } from "../../core/sessions/index.ts";
import { SubagentController } from "../../core/sessions/child-controls.ts";
import { ProfileStore } from "../../extensions/tool-profiles/index.ts";
import { gate, offlineModels, until } from "./runner-fixtures.ts";

const project = fileURLToPath(new URL("../../", import.meta.url));
test("host managed child controls: native idle inputs own one durable notifying run; handled/queued and caller reservations never double-record", { timeout: 20000 }, async (t) => {
  const parent = join(project, ".test-tmp"); await mkdir(parent, { recursive: true });
  const directory = await mkdtemp(join(parent, "host-child-controls-"));
  await writeFile(join(directory, "source.txt"), "original source\n");
  const offline = await offlineModels();
  const before: AgentRecord[] = [], outcomes: RunOutcome[] = [], receipts: InputReceipt[] = [], errors: string[] = [];
  // Child-session only: the root may be woken by a background result at any point.
  let childId: string | undefined;
  const extensions = (await loadManagedExtensions()).map((extension) => extension.id !== "sandbox" ? extension : defineManagedExtension("sandbox", async (pi, runtime) => {
    await extension.forManagedStartup(runtime)(pi);
    pi.on("input", (event) => event.text === "handled without a run" ? { action: "handled" } : { action: "continue" });
    pi.on("before_agent_start", async () => { const record = await runtime.sessions.requireAgent(runtime.scope.agentId); if (record.id === childId) before.push(record); });
  }));
  const input = new PassThrough(); let profileStore!: ProfileStore;
  const launch = await composeManaged({ projectDirectory: directory, model: { provider: "anthropic", id: "claude-opus-4-6" }, extensions, presentation: "console",
    profileStoreFactory(options) { return profileStore = new ProfileStore(options); },
    hostFactory(options) { return createPiHost({ ...options, models: offline.models, input, output: new PassThrough(), diagnostics: new PassThrough(), onExtensionError(error) { errors.push(error.event); } }); },
  });
  const waiting = launch.wait();
  const toParent = new PassThrough(), toWorker = new PassThrough();
  const parentTransport = createJsonlTransport(toParent, toWorker), workerTransport = createJsonlTransport(toWorker, toParent);
  const client = createRpcClient(parentTransport, 10000);
  let stopBroker: (() => void) | undefined; let worker: Promise<void> | undefined;
  t.after(async () => {
    offline.releaseAll();
    if (worker) { await client.request("shutdown", {}).catch(() => {}); await worker.catch(() => {}); }
    stopBroker?.(); await client.close(); await workerTransport.close(); toParent.end(); toWorker.end();
    await launch.close(); await waiting; input.end(); await rm(directory, { recursive: true, force: true });
  });
  const runtime = launch.runtime; const rootId = runtime.scope.agentId;
  assert.deepEqual(runtime.scope.configuration.extensionIds, [...EXTENSION_IDS]);
  runtime.events.subscribe("run.settled", (outcome) => { if (outcome.agentId === childId) outcomes.push(outcome); });
  const group = await runtime.sessions.registerGroup(rootId, [{ task: "blocking child then external controls" }], "blocking");
  const agent = await runtime.sessions.requireAgent(group.childIds[0]!);
  childId = agent.id;
  const reserved = await runtime.sessions.createRun(agent.id, { notifyParent: false });
  const scope = { ...runtime.scope, agentId: agent.id, parentId: rootId, workingCopyId: agent.workingCopyId, policyRevision: agent.policyRevision };
  stopBroker = serveWorkerBroker({ transport: parentTransport, runtime, scope, profileStore: brokerProfileStore(profileStore, scope.configuration, () => runtime.workspace.policyFor(agent.id)), registryFor: () => runtime.runners, live: new Map(), async putBlob() { throw new Error("unused"); } });
  worker = runManagedWorker(workerTransport, { extensions, hostFactory(options) { return createPiHost({ ...options, models: offline.models, onExtensionError(error) { errors.push(error.event); } }); } });
  void worker.catch(() => {});
  const events = createEventChannel<RunnerEvents>();
  client.subscribe((event) => {
    if (event.type === "input_receipt") receipts.push(event.data as InputReceipt);
    if (event.type === "runner_event" && event.event === "input") events.publish("input", event.data as RunnerEvents["input"]);
    if (event.type === "runner_event" && event.event === "settled") events.publish("settled", event.data as RunnerEvents["settled"]);
  });
  await client.request("initialize", { protocol: 1, launch: { scope, agent, run: reserved, parentCeiling: await runtime.policy.effective(rootId) } });
  await client.request("ready", {});
  const childRunner = createRpcRunner(agent.id, client, events.source);
  // A live in-process pipe pair replaces only OS spawning. The command/view still use
  // the real managed RPC runner; reopening here returns that same live native session.
  const originalFor = runtime.runners.for.bind(runtime.runners);
  const originalOpen = runtime.runners.openExistingSession.bind(runtime.runners);
  runtime.runners.for = (id) => id === agent.id ? childRunner : originalFor(id);
  runtime.runners.openExistingSession = async (id, cancellation) => id === agent.id ? childRunner : originalOpen(id, cancellation);

  const initial = await childRunner.promptUntilSettled(reserved, { id: "initial-reserved", text: "initial caller-reserved prompt", intent: "followUp" });
  assert.equal(initial.status, "completed");
  assert.equal((await runtime.sessions.requireAgent(agent.id)).activeRunId, reserved.id, "host must not settle the extension's reservation");
  assert.equal(outcomes.length, 0);
  await runtime.sessions.recordOutcome({ ...initial, proposal: await runtime.workspace.proposal(agent.id) }, { notifyParent: false });
  assert.equal(outcomes.length, 1);
  assert.deepEqual(await runtime.sessions.pendingResults(rootId), []);

  offline.holdOnly(agent.session.id); // never hold the root (it may be woken by a background result)
  offline.hold = true;
  let sequence = 0;
  const send = (text: string) => childRunner.submit({ id: `external-child-${++sequence}`, intent: "followUp", text });
  const externalReceipt = await send("external idle child prompt");
  assert.equal(externalReceipt.disposition, "started");
  assert.ok(receipts.some((receipt) => receipt.id === externalReceipt.id && receipt.disposition === "started"));
  await until(() => offline.pendingFor(agent.session.id) === 1);
  const active = await runtime.sessions.requireAgent(agent.id);
  assert.equal(active.status, "running"); assert.ok(active.activeRunId); assert.notEqual(active.activeRunId, reserved.id);
  assert.equal(before.at(-1)?.activeRunId, active.activeRunId, "supervision must exist before any feature/model execution");
  assert.equal(before.at(-1)?.status, "running");
  await runtime.tools.dispatch(agent.id, "write", { path: "source.txt", content: "external run staged change\n" });
  assert.equal((await childRunner.submit({ id: "busy-follow-up", text: "queued continuation", intent: "followUp" })).disposition, "queued");
  assert.equal((await runtime.sessions.requireAgent(agent.id)).activeRunId, active.activeRunId);
  assert.equal(before.length, 2, "busy native input must not allocate another run");
  offline.releaseAll();
  await until(async () => (await runtime.sessions.requireAgent(agent.id)).status === "completed");
  assert.equal(outcomes.length, 2);
  const external = outcomes.find((outcome) => outcome.runId === active.activeRunId)!;
  assert.equal(external.status, "completed"); assert.equal(external.summary, "offline response");
  assert.equal(external.proposal?.agentId, agent.id); assert.equal(external.proposal?.copyId, agent.workingCopyId);
  assert.equal(external.proposal?.changes.length, 1);
  const pending = await runtime.sessions.pendingResults(rootId);
  assert.deepEqual(pending.map((result) => result.outcome.runId), [active.activeRunId], "per-run routing overrides the child's original blocking group");
  assert.equal(pending[0]?.deliveryId, `result:${active.activeRunId}`);
  assert.equal((await runtime.sessions.requireAgent(agent.id)).activeRunId, undefined);
  const entries = SessionManager.open(agent.session.file!).getEntries();
  const visible = entries.filter((entry) => entry.type === "custom" && entry.customType === VISIBLE_USER_ENTRY);
  for (const marker of visible) {
    assert.equal(marker.type, "custom");
    const data = marker.data as { entryId: string; inputId: string; text: string };
    assert.ok(data.inputId);
    assert.ok(entries.some((entry) => entry.type === "message" && entry.id === data.entryId && entry.message.role === "user"));
  }
  assert.equal(visible.length, 3);

  assert.equal((await childRunner.submit({ id: "handled-child", text: "handled without a run", intent: "followUp" })).disposition, "handled");
  assert.equal((await runtime.sessions.requireAgent(agent.id)).status, "completed");
  assert.equal(before.length, 2); assert.equal(outcomes.length, 2);

  offline.hold = true;
  assert.equal((await send("Agents-view completed-child follow-up")).disposition, "started");
  await until(() => offline.pendingFor(agent.session.id) === 1);
  const viewRun = await runtime.sessions.requireAgent(agent.id);
  assert.equal(viewRun.status, "running"); assert.ok(viewRun.activeRunId); assert.notEqual(viewRun.activeRunId, active.activeRunId);
  offline.releaseAll();
  await until(async () => (await runtime.sessions.requireAgent(agent.id)).status === "completed");
  assert.equal(outcomes.length, 3);
  assert.equal(outcomes.at(-1)?.runId, viewRun.activeRunId);
  assert.ok((await runtime.sessions.pendingResults(rootId)).some((result) => result.outcome.runId === viewRun.activeRunId));

  const laterReservation = await runtime.sessions.createRun(agent.id, { notifyParent: false });
  const later = await childRunner.promptUntilSettled(laterReservation, { id: "later-reserved", text: "caller owns later follow-up", intent: "followUp" });
  assert.equal((await runtime.sessions.requireAgent(agent.id)).activeRunId, laterReservation.id);
  assert.equal(outcomes.length, 3);
  await runtime.sessions.recordOutcome({ ...later, proposal: await runtime.workspace.proposal(agent.id) }, { notifyParent: false });
  assert.equal(outcomes.length, 4);
  assert.ok(!(await runtime.sessions.pendingResults(rootId)).some((result) => result.outcome.runId === laterReservation.id));
  offline.hold = true;
  await send("interrupt this external child run");
  await until(() => offline.pendingFor(agent.session.id) === 1);
  const interrupted = await runtime.sessions.requireAgent(agent.id);
  const stopping = childRunner.abortAndWait(); offline.releaseAll(); await stopping;
  assert.equal((await runtime.sessions.requireAgent(agent.id)).status, "interrupted");
  assert.equal(outcomes.length, 5); assert.equal(outcomes.at(-1)?.runId, interrupted.activeRunId);
  assert.equal(outcomes.at(-1)?.status, "interrupted"); assert.ok(outcomes.at(-1)?.proposal);
  assert.ok((await runtime.sessions.pendingResults(rootId)).some((result) => result.outcome.runId === interrupted.activeRunId));
  assert.deepEqual(before.map((record) => record.activeRunId), [reserved.id, active.activeRunId, viewRun.activeRunId, laterReservation.id, interrupted.activeRunId]);

  const controller = new SubagentController({ services: runtime, reportError(error) { errors.push(String(error)); } });
  try {
    const text = "handled without a run";
    const input = { id: "focused-handled", text, intent: "followUp" as const };
    const replacement = await runtime.sessions.createRun(agent.id, { notifyParent: false });
    await assert.rejects(controller.sendToDescendant(agent.id, input, replacement.id), /while starting/);
    await runtime.sessions.setStatus(agent.id, "running");
    await assert.rejects(controller.sendToDescendant(agent.id, input, { idleAfterRunId: replacement.id }), /run changed/);
    await runtime.sessions.setStatus(agent.id, "stopping");
    await assert.rejects(controller.sendToDescendant(agent.id, input, replacement.id), /while stopping/);
    await runtime.sessions.recordInterruption(agent.id);
    await assert.rejects(controller.sendToDescendant(agent.id, input, { idleAfterRunId: interrupted.activeRunId! }), /run changed/);
    await assert.rejects(controller.sendToDescendant(agent.id, input, { idleAfterRunId: null }), /run changed/);
    assert.equal((await runtime.sessions.requireAgent(agent.id)).lastRunId, replacement.id);
    // Only the child's session: the root may be woken by an earlier background result meanwhile.
    const requests = offline.requestsFor(agent.session.id);
    const transcript = SessionManager.open(agent.session.file!).getEntries();
    const handled = await controller.sendToDescendant(agent.id, input, { idleAfterRunId: replacement.id });
    assert.deepEqual(handled, { id: input.id, agentId: agent.id, disposition: "handled" });
    assert.deepEqual(receipts.filter(receipt => receipt.id === input.id), [handled]);
    const settled = await runtime.sessions.requireAgent(agent.id);
    assert.equal(settled.status, "completed");
    assert.equal(settled.activeRunId, undefined);
    assert.notEqual(settled.lastRunId, replacement.id);
    assert.deepEqual(SessionManager.open(agent.session.file!).getEntries(), transcript);
    assert.equal(offline.requestsFor(agent.session.id), requests);
    assert.ok(requests > 0, "requests are attributed to the child session");

    const open = runtime.runners.openExistingSession;
    runtime.runners.openExistingSession = async () => ({ ...childRunner, async promptUntilSettled(run) {
      return { runId: run.id, agentId: agent.id, status: "completed", summary: "Input handled without a model run." };
    } });
    try {
      await assert.rejects(controller.sendToDescendant(agent.id, { ...input, id: "no-receipt" }, null), /not accepted/);
    } finally { runtime.runners.openExistingSession = open; }
  } finally { await controller.dispose(); }
  assert.deepEqual(errors, []);
});

test("host managed interrupt: a user message held after native dequeue persists once with its exact marker, while only truly unsent input becomes a durable draft", { timeout: 15000 }, async (t) => {
  const parent = join(project, ".test-tmp"); await mkdir(parent, { recursive: true });
  const directory = await mkdtemp(join(parent, "host-inflight-draft-"));
  await writeFile(join(directory, "source.txt"), "permitted source\n");
  const offline = await offlineModels(); offline.hold = true;
  const started = gate(), release = gate(); const errors: string[] = [];
  const extensions = (await loadManagedExtensions()).map((extension) => extension.id !== "sandbox" ? extension : defineManagedExtension("sandbox", async (pi, runtime) => {
    await extension.forManagedStartup(runtime)(pi);
    pi.on("message_start", async (event) => {
      if (event.message.role === "user" && JSON.stringify(event.message.content).includes("equal queued prompt")) {
        started.open(); await release.promise;
      }
    });
  }));
  const input = new PassThrough();
  const launch = await composeManaged({ projectDirectory: directory, model: { provider: "anthropic", id: "claude-opus-4-6" }, extensions, presentation: "console",
    hostFactory(options) { return createPiHost({ ...options, models: offline.models, input, output: new PassThrough(), diagnostics: new PassThrough(), onExtensionError(error) { errors.push(error.event); } }); },
  });
  t.after(async () => { release.open(); offline.releaseAll(); await launch.close(); input.end(); await rm(directory, { recursive: true, force: true }); });
  const runtime = launch.runtime, id = runtime.scope.agentId; const runner = runtime.runners.for(id);
  const changes: string[] = [];
  runtime.events.subscribe("input.changed", (event) => changes.push(`${event.inputId}:${event.state}`));
  await runner.submit({ id: "initial-root", text: "initial root prompt", intent: "followUp" });
  await until(() => offline.pending.length === 1);
  for (const inputId of ["inflight-root", "unsent-root"]) {
    assert.equal((await runner.submit({ id: inputId, text: "equal queued prompt", intent: "followUp" })).disposition, "queued");
  }
  offline.hold = false; offline.pending.shift()!();
  await started.promise;
  assert.ok(!changes.includes("inflight-root:delivered"));
  const stopping = interruptManagedAgent(runtime, runner);
  await until(async () => (await runtime.sessions.readDraft(id)).length === 1);
  assert.deepEqual((await runtime.sessions.readDraft(id)).map((item) => item.id), ["unsent-root"]);
  assert.ok(!changes.includes("inflight-root:cancelled"));
  release.open();
  assert.deepEqual((await stopping).map((item) => item.id), ["unsent-root"]);
  assert.deepEqual((await runtime.sessions.readDraft(id)).map((item) => [item.id, item.text]), [["unsent-root", "equal queued prompt"]]);
  assert.equal(changes.filter((change) => change === "inflight-root:delivered").length, 1);
  assert.ok(!changes.includes("inflight-root:cancelled"));
  const agent = await runtime.sessions.requireAgent(id);
  assert.equal(agent.status, "interrupted"); assert.equal(agent.activeRunId, undefined);
  const entries = SessionManager.open(agent.session.file!).getEntries();
  const marker = entries.find((entry) => entry.type === "custom" && entry.customType === VISIBLE_USER_ENTRY && (entry.data as { inputId?: string }).inputId === "inflight-root");
  assert.ok(marker?.type === "custom");
  const data = marker.data as { entryId: string; text: string };
  assert.equal(data.text, "equal queued prompt");
  assert.ok(entries.some((entry) => entry.type === "message" && entry.id === data.entryId && entry.message.role === "user"));
  assert.equal(entries.filter((entry) => entry.type === "message" && entry.message.role === "user").length, 2);
  assert.ok(!entries.some((entry) => entry.type === "custom" && entry.customType === VISIBLE_USER_ENTRY && (entry.data as { inputId?: string }).inputId === "unsent-root"));
  assert.deepEqual(errors, []);
});
