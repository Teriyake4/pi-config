import assert from "node:assert/strict";
import test from "node:test";
import { subscribeChildActivity } from "../../../extensions/subagents/activity.ts";
import type { ChildActivity } from "../../../extensions/subagents/activity.ts";
import { fixture, until } from "./fixtures.ts";

test("adapter projects trusted events with exact ownership and run identities", async (t) => {
  const f = await fixture(t);
  const runtime = await f.runtime();
  const updates: ChildActivity[] = [], errors: unknown[] = [];
  const stop = subscribeChildActivity(runtime, (event) => updates.push(event), (error) => errors.push(error));
  t.after(stop);
  const controller = await f.controller();
  const result = await controller.spawnGroup("root", [{ task: "adapter state" }]);
  const childId = result.childIds[0]!, runId = result.results?.[0]?.outcome?.runId;
  f.events.publish("transcript.changed", { agentId: childId, through: "exact-entry" });
  await until(() => updates.some(({ type }) => type === "transcript"));
  assert.deepEqual(errors, []);
  assert.ok(updates.every((event) => event.rootId === "root" && event.parentId === "root" && event.childId === childId));
  assert.ok(updates.some((event) => event.type === "state" && event.runId === runId));
  assert.ok(updates.some((event) => event.type === "settled" && event.runId === runId));
  assert.ok(updates.some((event) => event.type === "transcript" && event.through === "exact-entry"));
  stop();
  f.events.publish("transcript.changed", { agentId: childId, through: "after-stop" });
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(updates.some((event) => event.type === "transcript" && event.through === "after-stop"), false);
});


test("coalesces repeated transcript notifications and explicitly closes on non-coalescible overflow", async t => {
  const f = await fixture(t);
  const controller = await f.controller();
  const [id] = (await controller.spawnGroup("root", [{ task: "burst" }])).childIds;
  const updates: ChildActivity[] = [], errors: unknown[] = [];
  const stop = subscribeChildActivity(await f.runtime(), event => updates.push(event), error => errors.push(error));
  t.after(stop);
  for (let i = 0; i < 500; i++) f.events.publish("transcript.changed", { agentId: id!, through: `entry-${i}` });
  await until(() => updates.length > 0);
  assert.deepEqual(updates.map(event => event.type === "transcript" && event.through), ["entry-499"]);
  for (let i = 0; i < 500; i++) f.events.publish("run.settled", { agentId: id!, runId: `burst-${i}`, status: "completed", summary: "" });
  assert.equal(errors.length, 1);
  assert.match(String(errors[0]), /reconcile from a baseline/);
});
