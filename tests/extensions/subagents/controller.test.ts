import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { createEventChannel } from "../../../core/events.ts";
import type { RunnerEvents } from "../../../core/sessions/index.ts";
import { SubagentController } from "../../../extensions/subagents/controller.ts";
import { deferred, fixture, tick, until } from "./fixtures.ts";

const timeout = { timeout: 30000 };

test("blocking siblings run concurrently from one dirty permitted base, with independent bound copies, models and sessions", timeout, async (t) => {
  const f = await fixture(t);
  await f.write("root", "dirty parent\nsecond\n");
  const gate = deferred(); t.after(() => gate.resolve());
  let entered = 0;
  f.behavior.prompt = async () => { entered++; await gate.promise; };
  const services = await f.servicesFor();
  const bases: string[] = []; let snapshots = 0;
  const controller = new SubagentController({ services: { ...services, workspace: { ...services.workspace,
    async snapshotPermittedState(id) { snapshots++; return services.workspace.snapshotPermittedState(id); },
    async createChildCopy(id, base, policy) { bases.push(base.id); return services.workspace.createChildCopy(id, base, policy); },
  } }, reportError: (error) => f.errors.push(error) });
  let finished = false;
  const completion = controller.spawnGroup("root", [{ task: "one" }, { task: "two", model: { provider: "other", id: "child-model" } }]).then((result) => { finished = true; return result; });
  await until(() => entered === 2);
  assert.equal(finished, false);
  assert.equal(f.launches.length, 2);
  assert.equal(new Set(f.launches.map((launch) => launch.agent.workingCopyId)).size, 2);
  assert.equal(new Set(f.launches.map((launch) => launch.agent.session.file)).size, 2);
  assert.equal(f.launches.find((launch) => launch.agent.task === "one")!.agent.model.id, "parent-model");
  assert.equal(f.launches.find((launch) => launch.agent.task === "two")!.agent.model.id, "child-model");
  assert.equal(snapshots, 1); assert.equal(bases.length, 2); assert.equal(new Set(bases).size, 1);
  for (const launch of f.launches) {
    assert.equal(launch.scope.configuration.revision, "config-1");
    assert.equal(launch.scope.configuration.privateStoreDirectory, join(f.project, ".harness"));
    assert.equal(launch.parentCeiling.revision, (await f.policy.effective("root")).revision);
    assert.equal((await f.sessions.requireAgent(launch.agent.id)).workingCopyId, launch.scope.workingCopyId);
    const staged = await f.backend.workspace.readAllowedFile(launch.agent.id, { workspaceId: "workspace", rootId: "main", path: "shared.txt" }, { maxBytes: 1024 });
    assert.equal(staged.text, "dirty parent\nsecond\n");
    f.scripts.get(launch.agent.id)!.emit({ type: "agent_end", messages: [], willRetry: true });
  }
  await tick(); assert.equal(finished, false, "agent_end must not settle either child");
  gate.resolve();
  const result = await completion;
  assert.deepEqual(result.results?.map((row) => row.outcome?.status), ["completed", "completed"]);
  assert.equal(await readFile(join(f.source, "shared.txt"), "utf8"), "original\nsecond\n");
  assert.deepEqual(await f.sessions.pendingResults("root"), []);
});

test("a startup failure and a diff failure are settled independently without discarding successful siblings", timeout, async (t) => {
  const f = await fixture(t);
  f.behavior.start = async (launch) => { if (launch.agent.task === "bad") throw new Error("managed launch failed"); };
  const services = await f.servicesFor();
  const controller = new SubagentController({ services: { ...services, workspace: { ...services.workspace,
    async diffFromBase(id, base) {
      if ((await f.sessions.requireAgent(id)).task === "diff-fails") throw new Error("cannot capture diff");
      return services.workspace.diffFromBase(id, base);
    },
  } }, reportError: (error) => f.errors.push(error) });
  const group = await controller.spawnGroup("root", [{ task: "bad" }, { task: "good" }, { task: "diff-fails" }]);
  assert.deepEqual(group.results?.map((row) => row.outcome?.status), ["failed", "completed", "failed"]);
  assert.match(group.results![0]!.outcome!.error!, /managed launch failed/);
  assert.match(group.results![2]!.outcome!.error!, /cannot capture diff/);
  assert.equal((await f.sessions.requireAgent(group.childIds[0]!)).status, "failed");
});

test("async spawn returns identifiers while blocked, and captures each outcome durably in the background", timeout, async (t) => {
  const f = await fixture(t);
  const gate = deferred(); t.after(() => gate.resolve());
  f.behavior.prompt = async () => { await gate.promise; };
  const controller = await f.controller();
  const group = await controller.spawnGroup("root", [{ task: "background" }], "async");
  assert.ok(group.groupId); assert.equal(group.childIds.length, 1); assert.equal(group.results, undefined);
  await until(() => f.scripts.size === 1);
  assert.deepEqual(await f.sessions.pendingResults("root"), []);
  gate.resolve(); await controller.waitForBackground();
  const [pending] = await f.sessions.pendingResults("root");
  assert.ok(pending); assert.equal(pending.outcome.status, "completed");
  assert.equal(pending.deliveryId, `result:${pending.outcome.runId}`);
  await f.restart();
  assert.deepEqual(await f.sessions.pendingResults("root"), [pending]);
});

test("root/child/grandchild depth is enforced and foreign ownership cannot be used for controls", timeout, async (t) => {
  const f = await fixture(t);
  const root = await f.controller();
  const first = await root.spawnGroup("root", [{ task: "child" }]);
  const childId = first.childIds[0]!;
  const child = await f.controller(childId);
  const second = await child.spawnGroup(childId, [{ task: "grandchild" }]);
  const grandId = second.childIds[0]!;
  assert.equal((await f.sessions.requireAgent(grandId)).level, 3);
  const grand = await f.controller(grandId);
  await assert.rejects(grand.spawnGroup(grandId, [{ task: "too deep" }]), /Level 3/);
  await assert.rejects(child.spawnGroup("root", [{ task: "forged actor" }]), /another managed agent/);
  await assert.rejects(root.followUp("root", grandId, "not direct owner"), /not owned/);
  await assert.rejects(child.interrupt("root"), /not a controlled descendant/);
  await assert.rejects(grand.mergeChild(grandId, childId, "any", []), /not owned/);
});

test("child approvals are routable and resolvable while the blocking parent waits", timeout, async (t) => {
  const f = await fixture(t);
  const approvalReady = deferred();
  f.events.source.subscribe("approval.requested", () => approvalReady.resolve());
  f.behavior.prompt = async (agent) => {
    const request = { id: `request:${agent.id}`, agentId: agent.id, operation: "command" as const, toolId: "subagents",
      target: { kind: "command" as const, copyId: agent.workingCopyId, cwd: { workspaceId: "workspace", rootId: "main", path: "" } }, parameters: { task: agent.task } };
    const policy = await f.policy.effective(agent.id);
    const target = await f.backend.workspace.resolveTarget(request, policy);
    await f.approvals.request(f.policy.bindApproval(request, target, policy), "Child asks independently");
  };
  const controller = await f.controller();
  let finished = false;
  const completion = controller.spawnGroup("root", [{ task: "wait for approval" }]).then((result) => { finished = true; return result; });
  await approvalReady.promise;
  assert.equal(finished, false);
  const [approval] = await f.approvals.pendingFor(); assert.ok(approval);
  assert.notEqual(approval.binding.agentId, "root");
  await controller.resolveApproval(approval, "approve");
  assert.equal((await completion).results![0]!.outcome!.status, "completed");
});

test("follow-up after restart reopens preserved session/copy with a new run; interrupted runs require explicit resume", timeout, async (t) => {
  const f = await fixture(t);
  const first = await (await f.controller()).spawnGroup("root", [{ task: "original" }]);
  const id = first.childIds[0]!;
  const before = await f.sessions.requireAgent(id);
  await f.restart();
  const controller = await f.controller();
  const followup = await controller.followUp("root", id, "continue");
  assert.equal(followup.outcome?.status, "completed");
  assert.notEqual(followup.outcome?.runId, first.results![0]!.outcome!.runId);
  assert.equal(f.reopened[0]!.workingCopyId, before.workingCopyId);
  assert.deepEqual(f.reopened[0]!.session, before.session);
  await f.sessions.createRun(id); await f.sessions.setStatus(id, "running");
  await f.restart();
  assert.equal((await f.sessions.requireAgent(id)).status, "interrupted");
  const restarted = await f.controller();
  const refused = await restarted.followUp("root", id, "not explicit");
  assert.match(refused.error!, /explicit resume/);
  const resumed = await restarted.followUp("root", id, "explicitly resume", "blocking", true);
  assert.equal(resumed.outcome?.status, "completed");
  assert.equal((await f.sessions.requireAgent(id)).workingCopyId, before.workingCopyId);
  assert.deepEqual((await f.sessions.requireAgent(id)).session, before.session);
});

test("interrupt affects only the selected child and does not race outcome capture", timeout, async (t) => {
  const f = await fixture(t);
  const gate = deferred(); t.after(() => gate.resolve());
  f.behavior.prompt = async () => { await gate.promise; };
  const controller = await f.controller();
  const group = await controller.spawnGroup("root", [{ task: "one" }, { task: "two" }], "async");
  await until(() => f.scripts.size === 2);
  await controller.interrupt(group.childIds[0]!);
  assert.equal(f.scripts.get(group.childIds[0]!)!.aborted, true);
  assert.equal(f.scripts.get(group.childIds[1]!)!.aborted, false);
  gate.resolve(); await controller.waitForBackground();
  const outcomes = await f.sessions.pendingResults("root");
  assert.deepEqual(outcomes.map((item) => item.outcome.status).sort(), ["completed", "interrupted"]);
  assert.deepEqual(f.errors, []);
});

test("interrupt preserves existing drafts, merges queued inputs by ID, and keeps drafts on an empty repeat", timeout, async (t) => {
  const f = await fixture(t);
  const group = await (await f.controller()).spawnGroup("root", [{ task: "draft preservation" }]);
  const childId = group.childIds[0]!;
  const existing = { id: "input-a", text: "A", intent: "followUp" as const, queuedAt: "2026-01-01T00:00:00Z" };
  const queued = [
    { id: "input-b", text: "B", intent: "steer" as const, queuedAt: "2026-01-01T00:00:01Z" },
    { ...existing },
  ];
  await f.sessions.saveDraft(childId, [existing]);
  const services = await f.servicesFor();
  let clearCount = 0;
  const runnerEvents = createEventChannel<RunnerEvents>();
  const controller = new SubagentController({ services: { ...services, runners: { ...services.runners,
    for: () => ({ agentId: childId, kind: "rpc" as const, events: runnerEvents.source,
      submit: async (input) => ({ id: input.id, agentId: childId, disposition: "queued" as const }),
      promptUntilSettled: async () => { throw new Error("Unused runner method."); },
      clearQueuedInput: async () => clearCount++ === 0 ? queued : [], abortAndWait: async () => {},
      setVisibleTools: async () => {}, close: async () => {}, }),
  } }, reportError: (error) => f.errors.push(error) });
  await f.sessions.createRun(childId);
  await controller.interrupt(childId);
  await assert.rejects(controller.interrupt(childId), /not valid/);
  assert.deepEqual(await f.sessions.readDraft(childId), [existing, queued[0]]);
});

test("reviewed child-merge uses publication journal into parent staging only; overlapping siblings conflict", timeout, async (t) => {
  const f = await fixture(t);
  f.behavior.prompt = async (agent) => { await f.write(agent.id, `${agent.task}\nsecond\n`); };
  const controller = await f.controller();
  const group = await controller.spawnGroup("root", [{ task: "child one" }, { task: "child two" }]);
  const proposal = group.results![0]!.outcome!.proposal!;
  const second = group.results![1]!.outcome!.proposal!;
  assert.equal(await readFile(join(f.source, "shared.txt"), "utf8"), "original\nsecond\n");
  const journalId = await controller.mergeChild("root", proposal.agentId, proposal.revision, proposal.changes.map((change) => ({ changeId: change.id, scope: { kind: "whole" } })));
  const journal = await f.backend.journal.requireAppliedEntry(proposal.agentId, journalId);
  assert.equal(journal.plan.kind, "child-merge");
  assert.match(journal.plan.targetId, /^staging:/);
  const rootCopy = await f.backend.workspace.currentWorkingCopy("root");
  assert.equal(await readFile(join(rootCopy.roots[0]!.stagedDirectory, "shared.txt"), "utf8"), "child one\nsecond\n");
  assert.equal(await readFile(join(f.source, "shared.txt"), "utf8"), "original\nsecond\n");
  await assert.rejects(controller.mergeChild("root", second.agentId, second.revision, second.changes.map((change) => ({ changeId: change.id, scope: { kind: "whole" } }))), /conflict|overlap/i);
  assert.equal(await readFile(join(rootCopy.roots[0]!.stagedDirectory, "shared.txt"), "utf8"), "child one\nsecond\n");
});

test("async follow-up of a blocking child persists its own interruption notification route", timeout, async (t) => {
  const f = await fixture(t);
  const controller = await f.controller();
  const group = await controller.spawnGroup("root", [{ task: "original blocking run" }]);
  const id = group.childIds[0]!;
  const gate = deferred(); t.after(() => gate.resolve());
  f.behavior.prompt = async () => { await gate.promise; };
  await controller.followUp("root", id, "async follow-up", "async");
  await until(async () => (await f.sessions.requireAgent(id)).status === "running");
  // Simulate broker recovery with the old invocation unable to finish before recovery.
  await f.sessions.recoverAfterRestart();
  const [result] = await f.sessions.pendingResults("root");
  assert.ok(result); assert.equal(result.outcome.status, "interrupted");
  assert.notEqual(result.outcome.runId, group.results![0]!.outcome!.runId);
  gate.resolve(); await controller.waitForBackground();
  assert.deepEqual(f.errors, []);
  await f.restart();
  assert.deepEqual(await f.sessions.pendingResults("root"), [result]);
});

test("blocking follow-up cancellation during reopen prevents reserving or prompting a new run", timeout, async (t) => {
  const f = await fixture(t);
  const initial = await (await f.controller()).spawnGroup("root", [{ task: "initial child" }]);
  const id = initial.childIds[0]!;
  const services = await f.servicesFor();
  const entered = deferred(), release = deferred(); t.after(() => release.resolve());
  let reopenSignal: AbortSignal | undefined;
  const controller = new SubagentController({ services: { ...services, runners: { ...services.runners,
    async openExistingSession(childId, cancellation) {
      reopenSignal = cancellation?.signal; entered.resolve(); await release.promise;
      return services.runners.openExistingSession(childId);
    },
  } }, reportError: (error) => f.errors.push(error) });
  t.after(() => controller.dispose());
  const caller = new AbortController();
  const completion = controller.followUp("root", id, "cancel during reopen", "blocking", false, { signal: caller.signal });
  await entered.promise; caller.abort(); release.resolve();
  const result = await completion;
  assert.ok(reopenSignal?.aborted); assert.match(result.error!, /abort/i);
  assert.equal((await f.sessions.requireAgent(id)).status, "completed");
  assert.equal((await f.sessions.requireAgent(id)).activeRunId, undefined);
  assert.deepEqual(f.scripts.get(id)?.inputs, []);
  assert.deepEqual(await f.sessions.pendingResults("root"), []);
  await assert.rejects(controller.followUp("root", id, "already cancelled", "blocking", false, { signal: caller.signal }), /abort/i);
});

test("blocking follow-up cancellation racing createRun captures the reserved run as interrupted without prompting", timeout, async (t) => {
  const f = await fixture(t);
  const initial = await (await f.controller()).spawnGroup("root", [{ task: "initial child" }]);
  const id = initial.childIds[0]!;
  const services = await f.servicesFor();
  const caller = new AbortController();
  const cancelled: string[] = [];
  const controller = new SubagentController({ services: { ...services,
    sessions: { ...services.sessions, async createRun(childId, options) {
      assert.deepEqual(options, { notifyParent: false });
      const run = await services.sessions.createRun(childId, options);
      caller.abort(); return run;
    } },
    approvals: { ...services.approvals, async cancelPendingFor(childId) { cancelled.push(`approval:${childId}`); await services.approvals.cancelPendingFor(childId); } },
    commands: { ...services.commands, async cancelFor(childId) { cancelled.push(`command:${childId}`); } },
  }, reportError: (error) => f.errors.push(error) });
  t.after(() => controller.dispose());
  const result = await controller.followUp("root", id, "cancel during reservation", "blocking", false, { signal: caller.signal });
  assert.equal(result.outcome?.status, "interrupted"); assert.ok(result.outcome?.runId);
  assert.notEqual(result.outcome.runId, initial.results![0]!.outcome!.runId);
  assert.equal((await f.sessions.requireAgent(id)).status, "interrupted");
  assert.equal((await f.sessions.requireAgent(id)).activeRunId, undefined);
  assert.deepEqual(f.scripts.get(id)?.inputs, []);
  assert.deepEqual(cancelled.sort(), [`approval:${id}`, `command:${id}`].sort());
  assert.deepEqual(await f.sessions.pendingResults("root"), []);
  assert.deepEqual(f.errors, []);
});

test("running relay uses exact queue-only run and fails closed without it", timeout, async (t) => {
  const f = await fixture(t);
  const services = await f.servicesFor();
  const gate = deferred(); t.after(() => gate.resolve());
  f.behavior.prompt = async () => { await gate.promise; };
  const attempts: Array<{ runId: string; id: string; agentId: string }> = [];
  let queueAvailable = true;
  const runners = { ...services.runners, for(agentId: string) {
    const runner = services.runners.for(agentId);
    if (!queueAvailable) return runner;
    return { ...runner, async queueForRun(runId: string, input: { id: string }) {
      attempts.push({ runId, id: input.id, agentId });
      return { id: input.id, agentId, disposition: "queued" as const };
    } };
  } };
  const controller = new SubagentController({ services: { ...services, runners }, reportError() {} });
  const group = await controller.spawnGroup("root", [{ task: "hold active" }], "async");
  const id = group.childIds[0]!;
  await until(async () => (await f.sessions.requireAgent(id)).status === "running");
  const { activeRunId } = await f.sessions.requireAgent(id);
  const receipt = await controller.sendToDescendant(id, { id: "exact-input", text: "continue", intent: "steer" });
  assert.deepEqual(attempts, [{ runId: activeRunId, id: "exact-input", agentId: id }]);
  assert.equal(receipt.disposition, "queued");
  queueAvailable = false;
  const refused = await controller.followUp("root", id, "don't start a second run", "async", true);
  assert.match(refused.error ?? "", /cannot safely queue/);
  assert.equal((await f.sessions.requireAgent(id)).activeRunId, activeRunId);
  gate.resolve(); await controller.waitForBackground();
});


test("an interrupted-run dispatch fence rejects after a replacement run starts and settles", timeout, async (t) => {
  const f = await fixture(t);
  const services = await f.servicesFor();
  const controller = new SubagentController({ services, reportError() {} });
  const group = await controller.spawnGroup("root", [{ task: "initial" }], "blocking");
  const id = group.childIds[0]!;
  const interrupted = await services.sessions.createRun(id);
  await services.sessions.recordInterruption(id);
  const replacement = await services.sessions.createRun(id);
  await services.sessions.recordInterruption(id);
  const saved = { id: "saved", text: "retained", intent: "followUp" as const, queuedAt: new Date().toISOString() };
  await services.sessions.saveDraft(id, [saved]);
  await assert.rejects(controller.sendToDescendant(id, { id: "selected", text: "stale action", intent: "followUp" }, { interruptedRunId: interrupted.id }), /run changed/);
  assert.deepEqual(await services.sessions.readDraft(id), [saved]);
  assert.equal((await services.sessions.latestOutcome?.(id))?.runId, replacement.id);
  await controller.dispose();
});


test("interrupt releases the stopping child lock before awaiting the runner", timeout, async t => {
  const f = await fixture(t);
  const group = await (await f.controller()).spawnGroup("root", [{ task: "delegate during stop" }]);
  const id = group.childIds[0]!;
  const services = await f.servicesFor();
  const run = await services.sessions.createRun(id);
  const nested = new SubagentController({ services: await f.servicesFor(id), reportError() {} });
  let authorized = false;
  const controller = new SubagentController({ services: { ...services, runners: { ...services.runners, for(target) {
    return { agentId: target, kind: "rpc" as const, events: createEventChannel<RunnerEvents>().source,
      async submit() { throw new Error("unused"); }, async promptUntilSettled() { throw new Error("unused"); },
      async clearQueuedInput() { return []; }, async setVisibleTools() {}, async close() {}, async abortAndWait() {
      await assert.rejects(nested.spawnGroup(id, [{ task: "must not start" }], "blocking", undefined, async () => { authorized = true; }), /actor stopped/);
    } };
  } } }, reportError() {} });
  await controller.interrupt(id);
  assert.equal(authorized, false);
  assert.equal((await services.sessions.latestOutcome?.(id))?.runId, run.id);
});
