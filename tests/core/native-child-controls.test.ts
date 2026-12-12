import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { SessionManager, SettingsManager } from "@earendil-works/pi-coding-agent";
import { createLazyRunner, createNativeRunner } from "../../core/pi/runners.ts";
import { assertSameSavedChildBranch, bindControlledStart, controlledQueue, createControlledLoader, createControlledSession } from "../../core/pi/sdk.ts";
import type { InputReceipt, RunnerEvents } from "../../core/sessions/index.ts";
import { gate, offlineModels, until } from "./runner-fixtures.ts";

const project = fileURLToPath(new URL("../../", import.meta.url));

test("controlled SDK queue checks the run again after input hooks and never starts a stale prompt", { timeout: 15000 }, async (t) => {
  const parent = join(project, ".test-tmp"); await mkdir(parent, { recursive: true });
  const directory = await mkdtemp(join(parent, "runner-controlled-"));
  const offline = await offlineModels();
  const entered = gate(), release = gate();
  const hookCalls: string[] = [];
  const loader = await createControlledLoader(directory, [pi => {
    pi.on("input", async event => {
      hookCalls.push(event.text);
      if (event.text === "stale") { entered.open(); await release.promise; return { action: "handled" }; }
      if (event.text === "handled") return { action: "handled" };
      return { action: "transform", text: `prepared:${event.text}` };
    });
  }]);
  const manager = SessionManager.inMemory(directory);
  const model = offline.models.getModels("anthropic")[0]!;
  const session = await createControlledSession({ cwd: directory, loader, manager, models: offline.models,
    settings: SettingsManager.inMemory({ compaction: { enabled: false }, retry: { enabled: false }, cacheWarming: "off" }), provider: model.provider, modelId: model.id });
  const delivered: string[] = [], receipts: string[] = [];
  const runner = createNativeRunner({ agentId: "child", kind: "rpc", session, controlledQueue: controlledQueue(session),
    async cancelFor() {}, async validateTools() {}, onDeliveredInput(input) { delivered.push(input.id); },
    onReceipt(receipt) { receipts.push(`${receipt.id}:${receipt.disposition}`); } });
  await session.bindExtensions({ mode: "rpc" });
  t.after(async () => { release.open(); offline.releaseAll(); await runner.close(); session.dispose(); await rm(directory, { recursive: true, force: true }); });
  const lazy = createLazyRunner("child", async () => { throw new Error("must not open"); }, async () => runner);
  const input = (id: string, intent: "steer" | "followUp" = "followUp") => ({ id, text: id, intent });
  const run = (id: string) => ({ id, agentId: "child", startedAt: new Date().toISOString() });
  offline.hold = true;
  const first = runner.promptUntilSettled(run("one"), input("initial"));
  await until(() => offline.pending.length === 1);
  await assert.rejects(lazy.queueForRun!("wrong", input("wrong")), /no longer/);
  const stale = lazy.queueForRun!("one", input("stale"));
  const rejected = assert.rejects(stale, /no longer/);
  await entered.promise;
  offline.releaseAll(); await first;
  offline.hold = true;
  const second = runner.promptUntilSettled(run("two"), input("second"));
  await until(() => offline.pending.length === 1);
  release.open(); await rejected;
  assert.deepEqual(receipts, ["initial:started", "second:started"], "stale handled preflight must not produce a receipt");
  assert.deepEqual(await lazy.queueForRun!("two", input("handled", "steer")), { id: "handled", agentId: "child", disposition: "handled" });
  assert.equal(receipts.at(-1), "handled:handled");
  await assert.rejects(lazy.queueForRun!("two", input("handled")), /duplicate/);
  assert.deepEqual(await lazy.queueForRun!("two", input("follow")), { id: "follow", agentId: "child", disposition: "queued" });
  assert.deepEqual(await lazy.queueForRun!("two", input("steer", "steer")), { id: "steer", agentId: "child", disposition: "queued" });
  await assert.rejects(lazy.queueForRun!("two", input("follow")), /duplicate/);
  await assert.rejects(lazy.queueForRun!("two", input("aborted"), { signal: AbortSignal.abort() }), { name: "AbortError" });
  offline.releaseAll(); await second;
  assert.deepEqual(delivered, ["initial", "second", "steer", "follow"]);
  assert.deepEqual(hookCalls, ["initial", "stale", "second", "handled", "follow", "steer"]);
  assert.equal(offline.requests, 4);
  await assert.rejects(lazy.queueForRun!("two", input("stopped")), /no longer/);
  assert.equal(offline.requests, 4);
});


test("controlled SDK settles exact idle handled receipts and rejects cancellation during async start preflight", { timeout: 10000 }, async (t) => {
  const offline = await offlineModels();
  const entered = gate(), release = gate();
  const loader = await createControlledLoader(project, [pi => {
    pi.on("input", async event => {
      if (event.text === "handled") return { action: "handled" };
      entered.open(); await release.promise; return { action: "continue" };
    });
  }]);
  const manager = SessionManager.inMemory(project);
  const model = offline.models.getModels("anthropic")[0]!;
  const session = await createControlledSession({ cwd: project, loader, manager, models: offline.models,
    settings: SettingsManager.inMemory({ cacheWarming: "off" }), provider: model.provider, modelId: model.id });
  const receipts: InputReceipt[] = [], settlements: RunnerEvents["settled"][] = [];
  const runner = createNativeRunner({ agentId: "child", kind: "rpc", session, bindStart: bindControlledStart(session),
    async cancelFor() {}, async validateTools() {}, onReceipt(receipt) { receipts.push(receipt); } });
  runner.events.subscribe("settled", event => settlements.push(event));
  await session.bindExtensions({ mode: "rpc" });
  t.after(async () => { release.open(); await runner.close(); session.dispose(); });
  const handled = await runner.promptUntilSettled({ id: "handled-run", agentId: "child", startedAt: new Date().toISOString() },
    { id: "handled-input", intent: "followUp", text: "handled" });
  assert.equal(handled.status, "completed");
  assert.deepEqual(receipts, [{ id: "handled-input", agentId: "child", disposition: "handled" }]);
  assert.deepEqual(settlements, [{ agentId: "child", runId: "handled-run", aborted: false, handledInput: receipts[0] }]);
  const controller = new AbortController();
  const work = runner.promptUntilSettled({ id: "preflight-run", agentId: "child", startedAt: new Date().toISOString() },
    { id: "preflight-input", intent: "followUp", text: "do not persist" }, { signal: controller.signal });
  await entered.promise;
  controller.abort();
  let stopped = false;
  const stop = runner.abortAndWait().then(() => { stopped = true; });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(stopped, false);
  release.open(); await stop;
  assert.deepEqual(await work, { runId: "preflight-run", agentId: "child", status: "interrupted", summary: "Child input stopped." });
  assert.equal(receipts.length, 1, "cancelled preflight must not emit a receipt");
  assert.deepEqual(settlements.at(-1), { agentId: "child", runId: "preflight-run", aborted: true });
  assert.equal(offline.requests, 0);
  assert.ok(!manager.getEntries().some(entry => entry.type === "message" && entry.message.role === "user"));
});

test("controlled SDK waits for exact unsent draft retention before acknowledging abort settlement", { timeout: 10000 }, async (t) => {
  const offline = await offlineModels();
  const saving = gate(), saved = gate();
  const stream = offline.models.streamSimple;
  offline.models.streamSimple = (model, context, options) => {
    const result = stream(model, context, options);
    options?.signal?.addEventListener("abort", () => offline.releaseAll(), { once: true });
    return result;
  };
  offline.hold = true;
  const loader = await createControlledLoader(project, []);
  const manager = SessionManager.inMemory(project);
  const model = offline.models.getModels("anthropic")[0]!;
  const session = await createControlledSession({ cwd: project, loader, manager, models: offline.models,
    settings: SettingsManager.inMemory({ cacheWarming: "off" }), provider: model.provider, modelId: model.id });
  let drafts: readonly { id: string }[] = [];
  const runner = createNativeRunner({ agentId: "child", kind: "rpc", session, bindStart: bindControlledStart(session), controlledQueue: controlledQueue(session),
    async cancelFor() {}, async validateTools() {}, async retainUnsent(inputs) { saving.open(); await saved.promise; drafts = inputs; } });
  await session.bindExtensions({ mode: "rpc" });
  t.after(async () => { saved.open(); offline.releaseAll(); await runner.close(); session.dispose(); });
  let settled = false;
  const work = runner.promptUntilSettled({ id: "held", agentId: "child", startedAt: new Date().toISOString() },
    { id: "seed", intent: "followUp", text: "initial" }).then(outcome => { settled = true; return outcome; });
  await until(() => offline.requests === 1);
  for (const [id, intent] of [["a", "steer"], ["b", "followUp"]] as const) {
    assert.equal((await runner.queueForRun!("held", { id, intent, text: "equal text" })).disposition, "queued");
  }
  const stop = runner.abortAndWait();
  await saving.promise;
  assert.equal(settled, false);
  assert.equal(drafts.length, 0);
  saved.open(); await stop;
  assert.equal((await work).status, "interrupted");
  assert.deepEqual(drafts.map(item => item.id), ["a", "b"]);
  assert.equal(offline.requests, 1);
});


test("real SDK managers reject valid-header truncation and same-ID replacement of a live branch", { timeout: 10000 }, async (t) => {
  const parent = join(project, ".test-tmp"); await mkdir(parent, { recursive: true });
  const directory = await mkdtemp(join(parent, "child-branch-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const file = join(directory, "branch.jsonl");
  const header = JSON.stringify({ type: "session", version: 3, id: "fixed-child", timestamp: new Date().toISOString(), cwd: directory });
  const user = { id: "saved-message", parentId: null, type: "message", timestamp: new Date().toISOString(),
    message: { role: "user", content: [{ type: "text", text: "original" }], timestamp: Date.now() } };
  await writeFile(file, `${header}\n${JSON.stringify(user)}\n`);
  const live = SessionManager.open(file);
  const canonical = await readFile(file, "utf8");
  assertSameSavedChildBranch(live, SessionManager.open(file));
  await writeFile(file, `${header}\n`);
  assert.throws(() => assertSameSavedChildBranch(live, SessionManager.open(file)), /diverges/);
  await writeFile(file, canonical.replace("original", "replaced"));
  assert.equal(SessionManager.open(file).getLeafId(), live.getLeafId());
  assert.throws(() => assertSameSavedChildBranch(live, SessionManager.open(file)), /diverges/);
});
