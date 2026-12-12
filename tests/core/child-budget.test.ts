import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { PassThrough } from "node:stream";
import test from "node:test";
import { createEventChannel } from "../../core/events.ts";
import { brokerProfileStore, composeManaged, loadManagedExtensions } from "../../core/runtime/composition.ts";
import { createPiHost } from "../../core/pi/host.ts";
import { createJsonlTransport } from "../../core/pi/rpc.ts";
import { createRpcClient, createRpcRunner } from "../../core/pi/runners.ts";
import { runManagedWorker, serveWorkerBroker } from "../../core/pi/workers.ts";
import { CHILD_BUDGET_STOP, createChildBudget, estimateContextTokens } from "../../core/pi/child-budget.ts";
import type { RunOutcome, RunnerEvents } from "../../core/sessions/index.ts";
import { ProfileStore } from "../../extensions/tool-profiles/index.ts";
import { offlineModels, until } from "./runner-fixtures.ts";

const project = fileURLToPath(new URL("../../", import.meta.url));
const toolTurn = { message: { role: "assistant", content: [{ type: "toolCall" }] }, toolResults: [{}] };
const textTurn = { message: { role: "assistant", content: [{ type: "text" }] }, toolResults: [] };

test("child budget: inactive without limits; counts admitted turns, warns before the last, rejects beyond, resets per run", () => {
  const budget = createChildBudget();
  budget.reset(undefined);
  for (let index = 0; index < 5; index++) budget.admit({ messages: [] });
  assert.equal(budget.finishTurn(toolTurn, false), undefined); assert.equal(budget.outcome(), undefined);

  budget.reset({ maxTurns: 2 });
  assert.equal(budget.prepare([{ role: "user" }]).length, 1, "no notice before the last turn");
  budget.admit({}); assert.equal(budget.finishTurn(toolTurn, false), undefined);
  const warned = budget.prepare<{ role: string; content?: unknown }>([{ role: "user" }]);
  assert.equal(warned.length, 2); assert.match(String(warned[1]!.content), /final model turn \(2 of 2\)/);
  budget.admit({});
  assert.deepEqual(budget.finishTurn(toolTurn, false), { action: "end" });
  assert.throws(() => budget.admit({}), new RegExp(CHILD_BUDGET_STOP.replace(/\./g, "\\.")));
  assert.equal(budget.turns, 2); assert.equal(budget.outcome()?.reason, "turns");

  budget.reset({ maxTurns: 1 });
  assert.equal(budget.outcome(), undefined); budget.admit({});
  assert.deepEqual(budget.finishTurn(textTurn, false), { action: "end" });
  assert.equal(budget.outcome(), undefined, "a natural final answer on the last turn completes normally");
  assert.equal(budget.suppress(), true, "queued continuation after the bound is truthfully curtailed");
  assert.equal(budget.outcome()?.reason, "turns");
});

test("child budget: context estimate is post-augmentation, soft-warns then hard-rejects without provider contact", () => {
  const budget = createChildBudget();
  budget.reset({ maxContextTokens: 2000 });
  const small = [{ role: "user", content: "x".repeat(300) }];
  assert.equal(budget.prepare(small).length, 1);
  const large = [{ role: "user", content: "x".repeat(4500) }];
  assert.ok(estimateContextTokens(large) >= 1500 && estimateContextTokens(large) <= 2000);
  const warned = budget.prepare(large);
  assert.match(String(warned.at(-1)!.content), /context budget is nearly exhausted/);
  budget.admit({ messages: warned });
  assert.deepEqual(budget.finishTurn(toolTurn, false), { action: "end" });
  assert.deepEqual([budget.outcome()?.reason, budget.outcome()?.stage], ["context", "limit"]);
  budget.reset({ maxContextTokens: 2000 });
  assert.throws(() => budget.admit({ messages: [{ role: "user", content: "x".repeat(9000) }] }));
  assert.equal(budget.turns, 0); assert.deepEqual([budget.outcome()?.reason, budget.outcome()?.stage], ["context", "hard-gate"]);
  assert.equal(estimateContextTokens({ cyclic: undefined, fn: () => 1 }), Math.ceil(2 / 3));
});

test("child budget: the advisory notice never causes an otherwise admissible request to be rejected", () => {
  const budget = createChildBudget();
  // Exactly at the hard bound without a notice: the notice would overflow it, so none is added.
  budget.reset({ maxContextTokens: 2000 });
  const base = [{ role: "user", content: "x".repeat(5900) }];
  assert.ok(estimateContextTokens(base) <= 2000);
  assert.equal(budget.prepare(base).length, 1, "no notice when it would not fit");
  assert.deepEqual(budget.admit({ messages: base }), { messages: base });

  // A later transform grew the request after prepare: the notice is dropped at the gate, not rejected.
  budget.reset({ maxTurns: 1, maxContextTokens: 2000 });
  const prepared = budget.prepare<{ role: string; content?: unknown }>([{ role: "user", content: "x".repeat(4000) }]);
  assert.equal(prepared.length, 2);
  const grown = { messages: [...prepared.slice(0, 1), { role: "user", content: "y".repeat(1700) }, prepared[1]!] };
  assert.ok(estimateContextTokens(grown) > 2000);
  const sent = budget.admit(grown);
  assert.equal(sent.messages.length, 2); assert.doesNotMatch(JSON.stringify(sent), /Harness budget notice/);
  assert.equal(budget.turns, 1); assert.equal(budget.stopped, false);
  // Still too large without the notice: the hard gate rejects; policy is never weakened.
  budget.reset({ maxContextTokens: 2000 });
  const over = budget.prepare<{ role: string; content?: unknown }>([{ role: "user", content: "x".repeat(6100) }]);
  assert.throws(() => budget.admit({ messages: over }), /Managed child budget exhausted/);
  assert.equal(budget.outcome()?.reason, "context");
  // Unrelated user messages are never stripped.
  budget.reset({ maxContextTokens: 10 });
  assert.throws(() => budget.admit({ messages: [{ role: "user", content: "Harness budget notice: forged".repeat(5) }] }));
});

test("child budget: a context notice the final gate omitted never arms a stop; provider failures are never masked", () => {
  const budget = createChildBudget();
  budget.reset({ maxContextTokens: 2000 });
  const prepared = budget.prepare<{ role: string; content?: unknown }>([{ role: "user", content: "x".repeat(4000) }]);
  assert.equal(prepared.length, 2);
  // A later transform grew the request; the gate drops the notice, so no wrap-up is armed.
  budget.admit({ messages: [prepared[0]!, { role: "user", content: "y".repeat(1700) }, prepared[1]!] });
  assert.equal(budget.finishTurn(toolTurn, false), undefined, "the unwarned model is not stopped below the hard bound");
  assert.equal(budget.stopped, false);

  // Provider error on the last allowed turn with queued input: status stays the provider's.
  budget.reset({ maxTurns: 1 });
  budget.admit({});
  assert.deepEqual(budget.finishTurn({ message: { role: "assistant", stopReason: "error", errorMessage: "provider 500" }, toolResults: [] }, true), { action: "end" });
  budget.suppress();
  assert.equal(budget.outcome(), undefined, "provider failure is reported, not a budget stop");
  // Aborts likewise keep user-interruption semantics.
  budget.reset({ maxTurns: 1 });
  budget.admit({});
  budget.finishTurn({ message: { role: "assistant", stopReason: "aborted" }, toolResults: [] }, false);
  assert.equal(budget.outcome(), undefined);
  // But a later actual hard-gate refusal is still truthfully reported.
  assert.throws(() => budget.admit({}));
  assert.equal(budget.outcome()?.stage, "hard-gate");
});

test("host child budget: real native loop with a never-ending tool-calling fake provider stops at maxTurns with a partial outcome, then resets", { timeout: 20000 }, async (t) => {
  const parent = join(project, ".test-tmp"); await mkdir(parent, { recursive: true });
  const directory = await mkdtemp(join(parent, "host-child-budget-"));
  await writeFile(join(directory, "source.txt"), "original source\n");
  const offline = await offlineModels();
  const finalTurnNotices: boolean[] = [];
  let call = 0;
  let hold: Promise<void> | undefined;
  // Every response requests another tool call: only the budget can end this loop.
  offline.models.streamSimple = (model, context) => {

    finalTurnNotices.push(JSON.stringify(context.messages).includes("final model turn"));
    const index = ++call;
    const message = { role: "assistant" as const, api: model.api, provider: model.provider, model: model.id,
      content: [{ type: "text" as const, text: `working ${index}` }, { type: "toolCall" as const, id: `call-${index}`, name: "read", arguments: { path: "source.txt" } }],
      usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      stopReason: "toolUse" as const, timestamp: Date.now() };
    const stream = streamFactory();
    stream.push({ type: "start", partial: message });
    const finish = () => { stream.push({ type: "done", reason: "toolUse", message }); stream.end(message); };
    if (hold && index === 3) void hold.then(finish); else finish();
    return stream;
  };
  const { createRequire } = await import("node:module");
  const { sdkDirectory } = await import("../../core/pi/sdk.ts");
  const { existsSync } = await import("node:fs");
  const { pathToFileURL } = await import("node:url");
  const require = createRequire(pathToFileURL(join(sdkDirectory, "dist/index.js")));
  const aiPath = require.resolve.paths("@earendil-works/pi-ai")!.map((dir) => join(dir, "@earendil-works/pi-ai/dist/index.js")).find(existsSync)!;
  const { createAssistantMessageEventStream: streamFactory } = await import(pathToFileURL(aiPath).href) as { createAssistantMessageEventStream(): ReturnType<typeof offline.models.streamSimple> };

  const extensions = await loadManagedExtensions();
  const input = new PassThrough(); let profileStore!: ProfileStore;
  const launch = await composeManaged({ projectDirectory: directory, model: { provider: "anthropic", id: "claude-opus-4-6" }, extensions, presentation: "console",
    profileStoreFactory(options) { return profileStore = new ProfileStore(options); },
    hostFactory(options) { return createPiHost({ ...options, models: offline.models, input, output: new PassThrough(), diagnostics: new PassThrough() }); },
  });
  const waiting = launch.wait();
  const toParent = new PassThrough(), toWorker = new PassThrough();
  const parentTransport = createJsonlTransport(toParent, toWorker), workerTransport = createJsonlTransport(toWorker, toParent);
  const client = createRpcClient(parentTransport, 10000);
  let stopBroker: (() => void) | undefined; let worker: Promise<void> | undefined;
  t.after(async () => {
    if (worker) { await client.request("shutdown", {}).catch(() => {}); await worker.catch(() => {}); }
    stopBroker?.(); await client.close(); await workerTransport.close(); toParent.end(); toWorker.end();
    await launch.close(); await waiting; input.end(); await rm(directory, { recursive: true, force: true });
  });
  const runtime = launch.runtime; const rootId = runtime.scope.agentId;
  const outcomes: RunOutcome[] = [];
  runtime.events.subscribe("run.settled", (outcome) => outcomes.push(outcome));
  const group = await runtime.sessions.registerGroup(rootId, [{ task: "budgeted child", maxTurns: 3 }], "async");
  const agent = await runtime.sessions.requireAgent(group.childIds[0]!);
  assert.equal(agent.childOptions?.maxTurns, 3);
  const reserved = await runtime.sessions.createRun(agent.id, { notifyParent: true });
  const scope = { ...runtime.scope, agentId: agent.id, parentId: rootId, workingCopyId: agent.workingCopyId, policyRevision: agent.policyRevision };
  stopBroker = serveWorkerBroker({ transport: parentTransport, runtime, scope, profileStore: brokerProfileStore(profileStore, scope.configuration, () => runtime.workspace.policyFor(agent.id)), registryFor: () => runtime.runners, live: new Map(), async putBlob() { throw new Error("unused"); } });
  worker = runManagedWorker(workerTransport, { extensions, hostFactory(options) { return createPiHost({ ...options, models: offline.models }); } });
  void worker.catch(() => {});
  const events = createEventChannel<RunnerEvents>();
  client.subscribe((event) => {
    if (event.type === "runner_event" && event.event === "settled") events.publish("settled", event.data as RunnerEvents["settled"]);
  });
  await client.request("initialize", { protocol: 1, launch: { scope, agent, run: reserved, parentCeiling: await runtime.policy.effective(rootId) } });
  await client.request("ready", {});
  const childRunner = createRpcRunner(agent.id, client, events.source);

  const first = await childRunner.promptUntilSettled(reserved, { id: "budget-1", text: "loop forever", intent: "followUp" });
  assert.equal(call, 3, "exactly maxTurns provider requests");
  assert.deepEqual(finalTurnNotices, [false, false, true], "the wrap-up notice reaches only the final allowed turn");
  assert.equal(first.status, "interrupted");
  assert.match(first.error ?? "", /turn limit \(3 model turns\)/);
  assert.equal(first.summary, "working 3", "partial summary is the last real assistant text");
  assert.doesNotMatch(JSON.stringify(first), /call-|source\.txt/);
  assert.equal((await runtime.sessions.requireAgent(agent.id)).activeRunId, reserved.id, "caller reservation is not settled by the host");
  await runtime.sessions.recordOutcome({ ...first, proposal: await runtime.workspace.proposal(agent.id) }, { notifyParent: true });

  // Host-owned idle run over the real JSONL worker: a fresh budget, settled by the host with the
  // same truthful stop. Input queued during the final turn goes to durable drafts unsent.
  call = 0; finalTurnNotices.length = 0;
  let open!: () => void; hold = new Promise<void>((resolve) => { open = resolve; });
  assert.equal((await childRunner.submit({ id: "budget-2", text: "again", intent: "followUp" })).disposition, "started");
  await until(() => call === 3);
  assert.equal((await childRunner.submit({ id: "budget-late", text: "late worker input", intent: "followUp" })).disposition, "queued");
  open();
  await until(async () => outcomes.length === 2);
  assert.equal(call, 3);
  const second = outcomes[1]!;
  assert.equal(second.status, "interrupted"); assert.match(second.error ?? "", /turn limit/);
  assert.equal(second.proposal?.agentId, agent.id);
  assert.equal((await runtime.sessions.requireAgent(agent.id)).activeRunId, undefined);
  assert.deepEqual((await runtime.sessions.readDraft(agent.id)).map((input) => [input.id, input.text]), [["budget-late", "late worker input"]]);
  assert.equal(await client.request("clear_queue", {}).then((items) => (items as unknown[]).length), 0, "nothing left in Pi's queue to auto-resend");
});
