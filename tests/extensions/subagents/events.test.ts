import assert from "node:assert/strict";
import test from "node:test";
import { installLifecycleBus, LIFECYCLE_CHANNEL, projectLifecycle } from "../../../extensions/subagents/view/events.ts";
import { COMPLETION_CARD_TYPE, completionNotifier } from "../../../extensions/subagents/view/completion.ts";
import { fixture, until } from "./fixtures.ts";

test("projection drops summaries, activity and transcript events", () => {
  const settled = projectLifecycle({ type: "settled", rootId: "root", parentId: "root", childId: "c", runId: "r", status: "completed", summary: "SECRET" });
  assert.deepEqual(settled, { version: 1, rootId: "root", parentId: "root", childId: "c", type: "settled", runId: "r", status: "completed" });
  assert.ok(Object.isFrozen(settled));
  const state = projectLifecycle({ type: "state", rootId: "root", parentId: "root", childId: "c", status: "running", activity: "bash rm -rf SECRET" });
  assert.doesNotMatch(JSON.stringify(state), /SECRET|activity/);
  assert.equal(projectLifecycle({ type: "transcript", rootId: "root", parentId: "root", childId: "c", through: "e" }), undefined);
});

test("bus emits owned redacted lifecycle, closes on abort and stops emitting", async (t) => {
  const f = await fixture(t);
  const runtime = await f.runtime();
  const emitted: unknown[] = [];
  const pi = { events: { emit: (channel: string, data: unknown) => { assert.equal(channel, LIFECYCLE_CHANNEL); emitted.push(data); }, on: () => () => {} } };
  const ac = new AbortController();
  const settled: unknown[] = [];
  installLifecycleBus(pi as never, runtime, ac.signal, e => settled.push(e));
  const controller = await f.controller();
  const result = await controller.spawnGroup("root", [{ task: "TASK-SECRET" }]);
  await until(() => settled.length === 1);
  assert.doesNotMatch(JSON.stringify(emitted), /TASK-SECRET|summary|activity/);
  assert.equal((settled[0] as { childId: string }).childId, result.childIds[0]);
  ac.abort();
  assert.deepEqual(emitted.at(-1), { version: 1, type: "closed", rootId: "root", reason: "shutdown" });
  const count = emitted.length;
  f.events.publish("run.settled", { agentId: result.childIds[0]!, runId: "later", status: "completed", summary: "" });
  await new Promise(r => setTimeout(r, 20));
  assert.equal(emitted.length, count);
});

test("bus fails closed when a listener throws", async (t) => {
  const f = await fixture(t);
  const runtime = await f.runtime();
  const emitted: { type: string }[] = [];
  const pi = { events: { emit: (_c: string, data: { type: string }) => { emitted.push(data); if (data.type !== "closed") throw new Error("boom"); }, on: () => () => {} } };
  installLifecycleBus(pi as never, runtime, new AbortController().signal);
  await (await f.controller()).spawnGroup("root", [{ task: "x" }]);
  await until(() => emitted.some(e => e.type === "closed"));
  assert.equal(emitted.filter(e => e.type !== "closed").length, 1);
});

test("completion cards persist once per run, survive resume dedupe, and carry status only", () => {
  const entries: unknown[] = [];
  const pi = { appendEntry: (type: string, data: unknown) => entries.push({ type: "custom", customType: type, data }) };
  const ctx = { hasUI: true, ui: { notify() {} }, sessionManager: { getEntries: () => entries } };
  const ac = new AbortController();
  const notify = completionNotifier(pi as never, ctx as never, ac.signal, id => id === "c" ? "rev" : undefined);
  notify({ childId: "c", runId: "r1", status: "completed" });
  notify({ childId: "c", runId: "r1", status: "completed" });
  notify({ childId: "c", runId: "r2", status: "failed" });
  assert.equal(entries.length, 2);
  assert.deepEqual((entries[0] as { data: unknown }).data, { version: 1, childId: "c", runId: "r1", status: "completed", label: "rev" });
  const resumed = completionNotifier(pi as never, ctx as never, ac.signal, () => undefined);
  resumed({ childId: "c", runId: "r1", status: "completed" });
  assert.equal(entries.length, 2);
  ac.abort();
  notify({ childId: "c", runId: "r3", status: "completed" });
  assert.equal(entries.length, 2);
  assert.ok(entries.every(e => (e as { customType: string }).customType === COMPLETION_CARD_TYPE));
});
