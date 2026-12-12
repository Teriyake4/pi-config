import assert from "node:assert/strict";
import test from "node:test";
import type { TestContext } from "node:test";
import { createSteeringController } from "../../../extensions/steering/controller.ts";
import type { InputReceipt, QueuedInput } from "../../../core/sessions/index.ts";
import { deferred, steeringFixture } from "./fixture.ts";

function setup(t: TestContext, actorId = "root") {
  const fixture = steeringFixture(actorId);
  const controller = createSteeringController(fixture.runtime);
  t.after(() => controller.dispose());
  return { ...fixture, controller };
}

const savedInput: QueuedInput = { id: "old-draft", text: "previous draft", intent: "steer", queuedAt: "2026-01-01T00:00:00Z" };

test("idle input starts immediately; busy input forwards each native intent without awaiting settlement", async (t) => {
  const f = setup(t);
  const first = await f.controller.sendInput({ intent: "followUp", text: "idle request" });
  assert.equal(first.disposition, "started");
  assert.equal(f.controller.inputs()[0]?.state, "started");
  const steering = await f.controller.sendInput({ intent: "steer", text: "change course" });
  const followUp = await f.controller.sendInput({ intent: "followUp", text: "next task" });
  assert.equal(steering.disposition, "queued");
  assert.equal(followUp.disposition, "queued");
  assert.deepEqual(f.runner("root").submitted.map(({ intent, text }) => ({ intent, text })), [
    { intent: "followUp", text: "idle request" }, { intent: "steer", text: "change course" }, { intent: "followUp", text: "next task" },
  ]);
  f.runner("root").deliver(steering.id);
  assert.equal(f.controller.inputs().find((input) => input.id === steering.id)?.state, "delivered");
  assert.equal(f.controller.inputs().find((input) => input.id === followUp.id)?.state, "queued");
  f.runner("root").deliver(followUp.id);
  assert.equal(f.controller.inputs().find((input) => input.id === followUp.id)?.state, "delivered");
});

test("duplicate text has independent IDs across intents and event-confirmed delivery/cancellation", async (t) => {
  const f = setup(t);
  f.runner("a").busy = true;
  const one = await f.controller.sendInput({ agentId: "a", intent: "steer", text: "same text" });
  const two = await f.controller.sendInput({ agentId: "a", intent: "steer", text: "same text" });
  const three = await f.controller.sendInput({ agentId: "a", intent: "followUp", text: "same text" });
  assert.equal(new Set([one.id, two.id, three.id]).size, 3);
  f.runner("a").deliver(two.id);
  const result = await f.controller.interrupt("a");
  assert.deepEqual(result.unsent.map((input) => input.id), [one.id, three.id]);
  assert.deepEqual(f.drafts.get("a")?.map((input) => input.text), ["same text", "same text"]);
  assert.deepEqual(f.controller.inputs("a").map((input) => input.state), ["cancelled", "delivered", "cancelled"]);
  f.runner("a").emit(two.id, "cancelled");
  f.runner("a").emit(one.id, "delivered");
  assert.deepEqual(f.controller.inputs("a").map((input) => input.state), ["cancelled", "delivered", "cancelled"]);
});

test("handled disposition is terminal and never waits for a model run or restores a draft", async (t) => {
  const f = setup(t);
  f.runner("root").onSubmit = async ({ id }) => ({ id, agentId: "root", disposition: "handled" });
  const receipt = await f.controller.sendInput({ intent: "steer", text: "intercepted" });
  assert.equal(receipt.disposition, "handled");
  assert.equal(f.controller.inputs()[0]?.state, "handled");
  f.runner("root").emit(receipt.id, "queued");
  await f.controller.interrupt();
  assert.equal(f.controller.inputs()[0]?.state, "handled");
  assert.equal(f.drafts.has("root"), false);
});

test("delivery before receipt and repeated shared events do not regress state", async (t) => {
  const f = setup(t);
  f.runner("a").onSubmit = async ({ id }) => {
    f.runner("a").emit(id, "delivered");
    return { id, agentId: "a", disposition: "started" };
  };
  const receipt = await f.controller.sendInput({ agentId: "a", intent: "steer", text: "fast delivery" });
  assert.equal(f.controller.inputs("a")[0]?.state, "delivered");
  assert.equal(f.controller.inputs("a")[0]?.disposition, "started");
  f.channel.publish("input.changed", { agentId: "a", inputId: receipt.id, state: "cancelled" });
  assert.equal(f.controller.inputs("a")[0]?.state, "delivered");
});

test("shared events use agent plus input ID, never text or the currently selected agent", async (t) => {
  const f = setup(t);
  f.runner("a").busy = true;
  const receipt = await f.controller.sendInput({ agentId: "a", intent: "followUp", text: "request" });
  f.channel.publish("input.changed", { agentId: "b", inputId: receipt.id, state: "delivered" });
  assert.equal(f.controller.inputs("a")[0]?.state, "queued");
  f.channel.publish("input.changed", { agentId: "a", inputId: receipt.id, state: "delivered" });
  assert.equal(f.controller.inputs("a")[0]?.state, "delivered");
});

test("an input event emitted after ambiguous submit failure still confirms actual delivery", async (t) => {
  const f = setup(t);
  let inputId = "";
  f.runner("root").onSubmit = async ({ id }) => { inputId = id; throw new Error("transport failed after acceptance"); };
  await assert.rejects(f.controller.sendInput({ intent: "steer", text: "request" }), /transport failed/);
  assert.equal(f.controller.inputs()[0]?.state, "failed");
  f.runner("root").emit(inputId, "delivered");
  assert.equal(f.controller.inputs()[0]?.state, "delivered");
});

test("interrupting one blocking sibling leaves root and other siblings independent", async (t) => {
  const f = setup(t);
  for (const id of ["root", "a", "b"]) {
    f.runner(id).busy = true;
    await f.controller.sendInput({ agentId: id, intent: "followUp", text: id });
  }
  const result = await f.controller.interrupt("a");
  assert.equal(result.aborted, true);
  assert.equal(result.recorded, true);
  assert.equal(result.draftSaved, true);
  assert.deepEqual(result.failures, []);
  assert.equal(f.runner("a").busy, false);
  assert.equal(f.runner("root").busy, true);
  assert.equal(f.runner("b").busy, true);
  assert.equal(f.runner("b").queue.length, 1);
  assert.equal(f.drafts.has("b"), false);
  assert.deepEqual(f.runner("a").completedToolResults, ["completed result"]);
  assert.deepEqual(f.runner("a").stagedChanges, ["staged edit"]);
  assert.deepEqual(f.trace.filter((item) => !item.startsWith("submit:")), [
    "clear-queues:a", "merge-draft:a", "cancel-approvals:a", "cancel-commands:a", "abort:a", "record-interruption:a",
  ]);
});

test("draft persistence merges existing IDs and preserves duplicate text, intent and order", async (t) => {
  const f = setup(t);
  f.drafts.set("a", [savedInput]);
  f.runner("a").busy = true;
  const receipt = await f.controller.sendInput({ agentId: "a", intent: "followUp", text: "previous draft" });
  await f.controller.interrupt("a");
  const draft = await f.controller.readDraft("a");
  assert.deepEqual(draft.map(({ id, text, intent }) => ({ id, text, intent })), [
    { id: savedInput.id, text: "previous draft", intent: "steer" },
    { id: receipt.id, text: "previous draft", intent: "followUp" },
  ]);
  await f.controller.interrupt("a");
  assert.deepEqual(await f.controller.readDraft("a"), draft);
});

test("root can address descendants; child can address itself/descendants but not siblings or ancestors", async (t) => {
  const root = setup(t);
  await root.controller.sendInput({ agentId: "grandchild", intent: "steer", text: "nested" });
  await assert.rejects(root.controller.interrupt("other-root"), /outside this managed root/);
  const child = setup(t, "a");
  await child.controller.sendInput({ intent: "steer", text: "self" });
  assert.equal(child.runner("a").submitted.length, 1);
  await child.controller.sendInput({ agentId: "grandchild", intent: "followUp", text: "owned" });
  for (const id of ["root", "b"]) {
    await assert.rejects(child.controller.sendInput({ agentId: id, intent: "steer", text: "forbidden" }), /cannot control/);
    await assert.rejects(child.controller.interrupt(id), /cannot control/);
    await assert.rejects(child.controller.readDraft(id), /cannot control/);
  }
  assert.equal(child.runner("b").submitted.length, 0);
  assert.equal(child.trace.some((item) => item.endsWith(":b") || item.endsWith(":root")), false);
});

test("bad ownership and unknown targets fail before queue or cancellation side effects", async (t) => {
  const f = setup(t);
  f.agents.set("a", { ...f.agents.get("a")!, parentId: "b" });
  await assert.rejects(f.controller.interrupt("a"), /ownership chain/);
  await assert.rejects(f.controller.interrupt("missing"), /Unknown agent/);
  assert.deepEqual(f.trace, []);
});

test("a stalled abort serializes the same agent, not siblings, and records only after acknowledgement", { timeout: 2000 }, async (t) => {
  const f = setup(t);
  const entered = deferred();
  const release = deferred();
  f.hooks.set("abort:a", async () => { entered.resolve(); await release.promise; });
  const interruption = f.controller.interrupt("a");
  await entered.promise;
  let submitted = false;
  const next = f.controller.sendInput({ agentId: "a", intent: "steer", text: "after interruption" }).then((value) => { submitted = true; return value; });
  const sibling = await f.controller.sendInput({ agentId: "b", intent: "steer", text: "independent" });
  assert.equal(sibling.disposition, "started");
  assert.equal(submitted, false);
  assert.equal(f.trace.includes("record-interruption:a"), false);
  release.resolve();
  await interruption;
  await next;
  assert.ok(f.trace.indexOf("record-interruption:a") < f.trace.indexOf("submit:a"));
});

test("same-agent submit/interrupt races clear the accepted queue under one lock", { timeout: 2000 }, async (t) => {
  const f = setup(t);
  f.runner("a").busy = true;
  const entered = deferred();
  const release = deferred();
  f.hooks.set("submit:a", async () => { entered.resolve(); await release.promise; });
  const submitted = f.controller.sendInput({ agentId: "a", intent: "steer", text: "racy" });
  await entered.promise;
  const interrupted = f.controller.interrupt("a");
  release.resolve();
  const receipt = await submitted;
  const result = await interrupted;
  assert.equal(result.unsent[0]?.id, receipt.id);
  assert.equal(f.controller.inputs("a")[0]?.state, "cancelled");
});

test("reentrant adapter callbacks reject promptly instead of deadlocking the non-reentrant lock", { timeout: 2000 }, async (t) => {
  const f = setup(t);
  f.runner("a").onSubmit = async ({ id }) => {
    await assert.rejects(f.controller.interrupt("a"), /Reentrant steering input lock/);
    return { agentId: "a", id, disposition: "handled" };
  };
  assert.equal((await f.controller.sendInput({ agentId: "a", intent: "steer", text: "nested" })).disposition, "handled");
});

test("deferred adapter callbacks can acquire a lock after the original action releases it", { timeout: 2000 }, async (t) => {
  const f = setup(t);
  const trigger = deferred();
  let later: Promise<InputReceipt> | undefined;
  f.runner("a").onSubmit = async ({ id }) => {
    later ??= trigger.promise.then(() => f.controller.sendInput({ agentId: "a", intent: "steer", text: "later" }));
    return { agentId: "a", id, disposition: "handled" };
  };
  await f.controller.sendInput({ agentId: "a", intent: "steer", text: "first" });
  trigger.resolve();
  assert.equal((await later)?.disposition, "handled");
  assert.equal(f.runner("a").submitted.length, 2);
});

for (const stage of ["clear-queues", "merge-draft", "cancel-approvals", "cancel-commands", "abort", "record-interruption"] as const) {
  test(`${stage} failure reports partial cleanup and still attempts later independent stages`, async (t) => {
    const f = setup(t);
    f.runner("a").busy = true;
    await f.controller.sendInput({ agentId: "a", intent: "followUp", text: "recover me" });
    f.failures.add(`${stage}:a`);
    const result = await f.controller.interrupt("a");
    assert.deepEqual(result.failures.map((failure) => failure.stage), [stage]);
    assert.ok(f.trace.includes("cancel-approvals:a"));
    assert.ok(f.trace.includes("cancel-commands:a"));
    assert.ok(f.trace.includes("abort:a"));
    assert.equal(result.aborted, stage !== "abort");
    assert.equal(result.recorded, stage !== "abort" && stage !== "record-interruption");
    assert.equal(f.trace.includes("record-interruption:a"), stage !== "abort");
    assert.equal(result.draftSaved, !["clear-queues", "merge-draft"].includes(stage));
    if (stage !== "clear-queues") assert.equal(result.unsent[0]?.text, "recover me");
  });
}

test("runner lookup failure still cancels approvals and sandbox commands without falsely recording a stop", async (t) => {
  const f = setup(t);
  f.failures.add("runner:a");
  const result = await f.controller.interrupt("a");
  assert.deepEqual(result.failures.map((failure) => failure.stage), ["runner"]);
  assert.deepEqual(f.trace, ["cancel-approvals:a", "cancel-commands:a"]);
  assert.equal(result.aborted, false);
  assert.equal(result.recorded, false);
});

test("multiple cleanup failures are all returned and a failed draft merge never overwrites prior input", async (t) => {
  const f = setup(t);
  f.drafts.set("a", [savedInput]);
  f.runner("a").busy = true;
  await f.controller.sendInput({ agentId: "a", intent: "steer", text: "unsent" });
  for (const stage of ["merge-draft", "cancel-approvals", "cancel-commands", "abort"]) f.failures.add(`${stage}:a`);
  const result = await f.controller.interrupt("a");
  assert.deepEqual(new Set(result.failures.map((failure) => failure.stage)), new Set(["merge-draft", "cancel-approvals", "cancel-commands", "abort"]));
  assert.deepEqual(f.drafts.get("a"), [savedInput]);
  assert.equal(result.unsent[0]?.text, "unsent");
});

test("approval and command cancellation are both initiated before awaiting either", { timeout: 2000 }, async (t) => {
  const f = setup(t);
  const commandsStarted = deferred();
  f.hooks.set("cancel-approvals:a", () => commandsStarted.promise);
  f.hooks.set("cancel-commands:a", async () => { commandsStarted.resolve(); });
  assert.equal((await f.controller.interrupt("a")).recorded, true);
});

test("observer errors cannot short-circuit interruption, and disposal removes subscriptions", async (t) => {
  const f = setup(t);
  const changes: string[] = [];
  f.controller.events.subscribe("input", () => { throw new Error("broken view"); });
  f.controller.events.subscribe("input", (input) => { changes.push(input.state); });
  const receipt = await f.controller.sendInput({ intent: "steer", text: "request" });
  assert.equal(f.controller.observerErrors.length, 2);
  assert.equal((await f.controller.interrupt()).recorded, true);
  f.controller.dispose();
  f.controller.dispose();
  f.runner("root").emit(receipt.id, "delivered");
  f.channel.publish("input.changed", { agentId: "root", inputId: receipt.id, state: "cancelled" });
  assert.deepEqual(changes, ["submitting", "started"]);
  await assert.rejects(f.controller.sendInput({ intent: "steer", text: "after shutdown" }), /disposed/);
});

test("invalid receipts and submission failures are reported without fabricated delivery", async (t) => {
  const f = setup(t);
  f.runner("root").onSubmit = async () => ({ id: "wrong", agentId: "root", disposition: "queued" });
  await assert.rejects(f.controller.sendInput({ intent: "steer", text: "request" }), /Invalid input receipt/);
  assert.equal(f.controller.inputs()[0]?.state, "failed");
  assert.equal(f.controller.inputs()[0]?.disposition, undefined);
  await assert.rejects(f.controller.sendInput({ intent: "steer", text: "   " }), /must not be empty/);
});


test("interrupt merges into the latest draft after a concurrent editor update", async (t) => {
  const f = setup(t);
  f.runner("a").busy = true;
  await f.controller.sendInput({ agentId: "a", intent: "followUp", text: "queued" });
  f.drafts.set("a", [savedInput]);
  const edited = { ...savedInput, text: "concurrently edited" };
  f.hooks.set("merge-draft:a", async () => { f.drafts.set("a", [edited]); });
  const result = await f.controller.interrupt("a");
  assert.equal(result.draftSaved, true);
  assert.deepEqual(f.drafts.get("a"), [edited, ...result.unsent]);
  assert.ok(!f.trace.includes("read-draft:a"));
});
