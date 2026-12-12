import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, symlink } from "node:fs/promises";
import { join } from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import test from "node:test";
import type { TestContext } from "node:test";
import { createEventChannel } from "../../core/events.ts";
import type { HarnessEvents } from "../../core/runtime/index.ts";
import type { PolicySnapshot, ToolProfile } from "../../core/policy/index.ts";
import { createPolicyService } from "../../core/policy/service.ts";
import type { ConcretePolicyService } from "../../core/policy/service.ts";
import type { AgentRecord, PendingApproval, QueuedInput, RunOutcome, VisibleThread } from "../../core/sessions/index.ts";
import type { AtomicJsonStore, StoreSnapshot, TransactionalStore } from "../../core/store/index.ts";
import type { JsonObject } from "../../core/types.ts";
import { createSessionServices, createSessionSupervisor, createTranscriptIndex, openMetadataStore } from "../../core/sessions/service.ts";
import { activeOwnedChildRunIn } from "../../core/sessions/supervisor.ts";
import { memoryMetadataStore } from "../../core/sessions/metadata.ts";
import type { ChildPreparation, ChildResources, SessionServices, TranscriptEntry } from "../../core/sessions/service.ts";
import { isNoVisibleMessagesError, NoVisibleMessagesError } from "../../core/sessions/transcripts.ts";

const project = fileURLToPath(new URL("../../", import.meta.url));
const rules = [{ rootId: "files", relativePrefix: "", effect: "allow" as const }];
const full: ToolProfile = { schemaVersion: 1, id: "write", name: "Write", tools: ["read", "write", "bash"], read: rules, write: rules, command: "allow", commandNetwork: "off" };
const minimal: ToolProfile = { ...full, id: "minimal", name: "Minimal", tools: [], read: [], write: [], command: "deny" };
function workspace(agentId: string): PolicySnapshot {
  return { schemaVersion: 1, agentId, revision: "workspace", profileId: "workspace", toolIds: full.tools, read: rules, write: rules, command: "allow", commandNetwork: "off" };
}
function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}
async function fixture(t: TestContext, options: { prepare?: (input: ChildPreparation, allocate: () => Promise<ChildResources>) => Promise<ChildResources> } = {}) {
  await mkdir(join(project, ".test-tmp"), { recursive: true });
  const directory = await mkdtemp(join(project, ".test-tmp/sessions-service-"));
  const events = createEventChannel<HarnessEvents>();
  let policy: ConcretePolicyService;
  let services: SessionServices;
  const allocated: string[] = [];
  const discarded: string[] = [];
  const observerErrors: unknown[] = [];
  const profiles = new Map([full, minimal].map((profile) => [profile.id, profile]));
  const prepareChild = async (input: ChildPreparation): Promise<ChildResources> => {
    const allocate = async (): Promise<ChildResources> => {
      const selected = profiles.get(input.task.profileId ?? input.parent.profileId);
      if (!selected) throw new Error("Unknown profile");
      const snapshot = await policy.resolve({ agentId: input.id, selected, workspace: workspace(input.id), parentCeiling: input.ceiling });
      await policy.install(input.id, snapshot);
      allocated.push(input.id);
      return { workingCopyId: `planned:${input.id}`, session: { id: `pi:${input.id}`, file: join(directory, `${input.id}.jsonl`) }, policy: snapshot };
    };
    return options.prepare ? options.prepare(input, allocate) : allocate();
  };
  const open = async (): Promise<void> => {
    services = await createSessionServices({
      projectDirectory: project, privateStoreDirectory: directory, events, onObserverError: (error) => observerErrors.push(error),
      policyFor: async (id) => policy.effective(id), currentPolicyRevision: async (id) => (await policy.effective(id)).revision,
      authorizeActor: async (actor, pending) => actor === "root" && (await services.sessions.listAgents("root")).some((agent) => agent.id === pending.binding.agentId),
      childRuns: { rootId: "root", activeRunIn: (draft, child) => activeOwnedChildRunIn(draft, "root", child) },
      prepareChild, discardChild: async (input) => { discarded.push(input.id); },
      transcript: { source: { listThreads: async () => [], readEntries: async () => [] }, canRead: async () => false },
    });
    policy = createPolicyService({ store: services.store, approvals: services.approvals, events,
      resolveTarget: async (request) => ({ reference: request.target, fingerprint: "version", canonicalPaths: ["/stage/file.ts"] }) });
  };
  await open();
  const root = async (id = "root", selected = full): Promise<AgentRecord> => {
    const snapshot = await policy.resolve({ agentId: id, selected, workspace: workspace(id) });
    await policy.install(id, snapshot);
    const agent: AgentRecord = { id, level: 1, task: "root task", model: { provider: "test", id: "test-model" }, workspaceId: "workspace", workingCopyId: `${id}-copy`,
      session: { id: `${id}-pi`, file: join(directory, `${id}.jsonl`) }, profileId: snapshot.profileId, policyRevision: snapshot.revision, status: "idle", updatedAt: "2026-01-01T00:00:00Z" };
    await services.sessions.registerRoot(agent);
    return agent;
  };
  t.after(async () => { await services.close(); await rm(directory, { recursive: true, force: true }); });
  return {
    get services() { return services; }, get sessions() { return services.sessions; }, get policy() { return policy; }, root, events, directory, allocated, discarded, observerErrors,
    async restart() { await services.close(); await open(); },
  };
}

test("sessions: concurrent sibling preparation preserves stable task order, ownership and level-three limit", { timeout: 15000 }, async (t) => {
  const bothEntered = deferred();
  let entered = 0;
  const f = await fixture(t, { prepare: async (_input, allocate) => {
    if (++entered === 2) bothEntered.resolve();
    if (entered <= 2) await bothEntered.promise;
    return allocate();
  } });
  await f.root();
  const [group, secondGroup] = await Promise.all([
    f.sessions.registerGroup("root", [{ task: "one" }, { task: "two", model: { provider: "other", id: "small" } }], "blocking"),
    f.sessions.registerGroup("root", [{ task: "three" }], "async"),
  ]);
  assert.equal(group.childIds.length, 2);
  assert.equal(secondGroup.childIds.length, 1);
  const children = await Promise.all(group.childIds.map((id) => f.sessions.requireAgent(id)));
  assert.deepEqual(children.map((agent) => agent.task), ["one", "two"]);
  assert.deepEqual(children[1]!.model, { provider: "other", id: "small" });
  assert.ok(children.every((agent) => agent.parentId === "root" && agent.level === 2));
  const all = await f.sessions.listAgents("root");
  assert.equal(new Set(all.map((agent) => agent.workingCopyId)).size, all.length);
  assert.equal(new Set(all.map((agent) => agent.session.file)).size, all.length);
  const grand = await f.sessions.registerGroup(children[0]!.id, [{ task: "grandchild" }], "blocking");
  assert.equal((await f.sessions.requireAgent(grand.childIds[0]!)).level, 3);
  await assert.rejects(f.sessions.registerGroup(grand.childIds[0]!, [{ task: "too deep" }], "async"), /Level-three/);
  await assert.rejects(f.sessions.requireIdleChild("not-parent", children[0]!.id), /owned and idle/);
  const other = await f.root("other-root");
  assert.deepEqual((await f.sessions.listAgents(other.id)).map((agent) => agent.id), [other.id]);
  assert.equal((await f.sessions.parentPermissionCeiling(children[0]!.id))!.agentId, "root");
  assert.equal(await f.sessions.parentPermissionCeiling("root"), undefined);
  const unchanged = await f.sessions.requireGroup(group.id);
  await f.restart();
  assert.deepEqual(await f.sessions.requireGroup(group.id), unchanged);
});

type SessionFixture = Awaited<ReturnType<typeof fixture>>;
async function childApprovalBinding(f: SessionFixture, agentId: string, requestId: string) {
  return { requestId, agentId, operation: "command" as const, operationFingerprint: "command",
    targetFingerprint: "target", policyRevision: (await f.policy.effective(agentId)).revision };
}
async function requestChildApproval(f: SessionFixture, childId: string, requestId: string) {
  const binding = await childApprovalBinding(f, childId, requestId);
  const requested = new Promise<PendingApproval>(resolve => {
    const off = f.events.source.subscribe("approval.requested", pending => { off(); resolve(pending); });
  });
  const grant = f.services.approvals.request(binding, "child command");
  void grant.catch(() => {});
  return { pending: await requested, grant };
}

test("approvals: a child entering stopping before the decision transaction leaves cancellation in charge", { timeout: 5000 }, async (t) => {
  const f = await fixture(t);
  await f.root();
  const { childIds } = await f.sessions.registerGroup("root", [{ task: "needs approval" }], "async");
  const childId = childIds[0]!;
  const run = await f.sessions.createRun(childId);
  await f.sessions.setStatus(childId, "waiting-approval");
  const { store, approvals } = f.services;
  const outcomes: string[] = [];
  f.events.source.subscribe("approval.resolved", event => outcomes.push(event.outcome));
  const { pending, grant } = await requestChildApproval(f, childId, "stop-race");
  assert.equal(pending.childRunId, run.id);
  let executed = false;
  void grant.then(() => { executed = true; }, () => {});
  const transaction = store.transaction.bind(store);
  store.transaction = async (update) => {
    store.transaction = transaction;
    await f.sessions.setStatus(childId, "stopping");
    return transaction(update);
  };

  await assert.rejects(approvals.resolve("root", pending.id, pending.binding, "approve", { expectedRunId: run.id }), /selected child run/);
  assert.deepEqual(await approvals.pendingFor(childId), [pending]);
  assert.deepEqual(outcomes, []);
  assert.equal(executed, false);
  const cancelled = assert.rejects(grant, /cancelled/);
  await approvals.cancelPendingFor(childId);
  await cancelled;
  assert.deepEqual(outcomes, ["cancelled"]);
  assert.equal(executed, false);
});

test("approvals: replacing a settled run cannot release its pending waiter or consume its grant", { timeout: 5000 }, async (t) => {
  const f = await fixture(t);
  await f.root();
  const { childIds } = await f.sessions.registerGroup("root", [{ task: "needs approval" }], "async");
  const childId = childIds[0]!;
  const runA = await f.sessions.createRun(childId);
  await f.sessions.setStatus(childId, "running");
  const { approvals } = f.services;
  const issued = await requestChildApproval(f, childId, "issued-for-a");
  assert.equal((await approvals.resolve("root", issued.pending.id, issued.pending.binding, "approve")).outcome, "approved");
  const oldGrant = await issued.grant;
  const { pending, grant } = await requestChildApproval(f, childId, "pending-for-a");
  let released = false;
  void grant.then(() => { released = true; }, () => {});
  assert.equal(pending.childRunId, runA.id);
  await f.sessions.setStatus(childId, "stopping");
  await assert.rejects(approvals.consumeGrant(oldGrant, oldGrant.binding), /selected child run/);

  const cancelling = deferred(), allowCancellation = deferred();
  const cancel = approvals.cancelPendingFor;
  approvals.cancelPendingFor = async (id) => { cancelling.resolve(); await allowCancellation.promise; await cancel(id); };
  const settle = f.sessions.recordOutcome({ runId: runA.id, agentId: childId, status: "interrupted", summary: "stopped" }, { notifyParent: false });
  try {
    await cancelling.promise;
    const runB = await f.sessions.createRun(childId);
    await f.sessions.setStatus(childId, "waiting-approval");
    for (const options of [{ expectedRunId: runB.id }, { expectedRunId: runA.id }, undefined]) {
      await assert.rejects(approvals.resolve("root", pending.id, pending.binding, "approve", options), /selected child run/);
    }
    await assert.rejects(approvals.consumeGrant(oldGrant, oldGrant.binding), /selected child run/);
    assert.deepEqual(await approvals.pendingFor(childId), [pending]);
    assert.equal(released, false);

    const live = await requestChildApproval(f, childId, "pending-for-b");
    assert.equal(live.pending.childRunId, runB.id);
    assert.equal((await approvals.resolve("root", live.pending.id, live.pending.binding, "approve", { expectedRunId: runB.id })).outcome, "approved");
    await approvals.consumeGrant(await live.grant, live.pending.binding);
  } finally { allowCancellation.resolve(); await settle; approvals.cancelPendingFor = cancel; }
  await assert.rejects(grant, /cancelled/);
  assert.equal(released, false);
});

test("approvals: request admission never publishes a child request after its captured run stops", { timeout: 5000 }, async (t) => {
  for (const [phase, policyCheck] of [["before insert", 1], ["before publish", 2]] as const) await t.test(phase, async (t) => {
    const f = await fixture(t);
    await f.root();
    const { childIds } = await f.sessions.registerGroup("root", [{ task: "needs approval" }], "async");
    const childId = childIds[0]!;
    await f.sessions.createRun(childId);
    await f.sessions.setStatus(childId, "running");
    const binding = await childApprovalBinding(f, childId, "request-admission");
    const entered = deferred(), release = deferred();
    const effective = f.policy.effective;
    let checks = 0;
    f.policy.effective = async (id) => {
      if (id === childId && ++checks === policyCheck) { entered.resolve(); await release.promise; }
      return effective(id);
    };
    const requested: PendingApproval[] = [];
    f.events.source.subscribe("approval.requested", pending => requested.push(pending));
    const result = assert.rejects(f.services.approvals.request(binding, "child command"), /selected child run/);
    try {
      await entered.promise;
      await f.sessions.setStatus(childId, "stopping");
    } finally { release.resolve(); }
    await result;
    assert.deepEqual(requested, []);
    assert.deepEqual(await f.services.approvals.pendingFor(childId), []);
  });
});

test("sessions: failed preparation/attenuation never commits a partial group and cleans fulfilled allocations", async (t) => {
  const f = await fixture(t, { prepare: async (input, allocate) => {
    const resources = await allocate();
    return input.task.task === "malicious" ? { ...resources, policy: { ...resources.policy, commandNetwork: "approved" } } : resources;
  } });
  await f.root();
  await assert.rejects(f.sessions.registerGroup("root", [{ task: "good" }, { task: "malicious" }], "async"), /widens/);
  assert.equal((await f.sessions.listAgents("root")).length, 1);
  assert.equal(f.allocated.length, 2);
  assert.deepEqual(new Set(f.discarded), new Set(f.allocated));
});

for (const fence of ["preparation cancellation", "commit cancellation", "installed parent policy"] as const) {
  test(`sessions: group admission fences ${fence} and discards all uncommitted siblings`, { timeout: 15000 }, async (t) => {
    const bothAllocated = deferred(), atCommit = deferred(), release = deferred();
    const controller = new AbortController();
    let allocated = 0;
    const f = await fixture(t, { prepare: async (_input, allocate) => {
      const resources = await allocate();
      if (++allocated === 2) bothAllocated.resolve();
      if (fence === "preparation cancellation") await release.promise;
      return resources;
    } });
    const root = await f.root();
    const groups: string[] = [];
    f.events.source.subscribe("group.created", group => { groups.push(group.id); });
    const store = f.services.store as AtomicJsonStore<JsonObject>;
    const transaction = store.transaction.bind(store);
    store.transaction = async (update, signal) => {
      if (signal !== controller.signal) return transaction(update, signal);
      if (fence === "installed parent policy") { atCommit.resolve(); await release.promise; }
      return transaction(async draft => {
        const result = await update(draft);
        if (fence === "commit cancellation") { atCommit.resolve(); await release.promise; }
        return result;
      }, signal);
    };
    t.after(() => release.resolve());
    const rejection = assert.rejects(f.sessions.registerGroup(root.id, [{ task: "one" }, { task: "two" }], "async", { signal: controller.signal }),
      fence === "installed parent policy" ? /Installed parent policy changed/ : { name: "AbortError" });
    try {
      await (fence === "preparation cancellation" ? bothAllocated.promise : atCommit.promise);
      if (fence === "installed parent policy") {
        const changed = await f.policy.resolve({ agentId: root.id, selected: minimal, workspace: workspace(root.id) });
        await f.policy.install(root.id, changed);
        assert.equal((await f.policy.effective(root.id)).revision, changed.revision);
        assert.equal((await f.sessions.requireAgent(root.id)).policyRevision, root.policyRevision);
      } else controller.abort();
    } finally { release.resolve(); }
    await rejection;
    assert.deepEqual(await f.sessions.listAgents(root.id), [root]);
    assert.deepEqual(groups, []);
    assert.equal(f.allocated.length, 2);
    assert.deepEqual(new Set(f.discarded), new Set(f.allocated));
  });
}

test("sessions: injected policy is rechecked inside the group transaction when not stored centrally", async (t) => {
  const store = memoryMetadataStore();
  t.after(() => store.close());
  const original = workspace("root");
  const external = new Map([[original.agentId, original]]);
  const discarded: string[] = [];
  let rotate = false;
  const transaction = store.transaction.bind(store);
  store.transaction = (update) => transaction((draft) => {
    if (rotate) external.set(original.agentId, { ...original, revision: "external-change", command: "deny" });
    return update(draft);
  });
  const sessions = createSessionSupervisor({ store, policyFor: async id => external.get(id)!,
    async prepareChild(input) {
      const policy = { ...input.ceiling, agentId: input.id, parentCeilingRevision: input.ceiling.revision };
      external.set(input.id, policy);
      return { workingCopyId: `copy-${input.id}`, session: { id: input.id, file: join(project, `${input.id}.jsonl`) }, policy };
    },
    async discardChild(input) { discarded.push(input.id); },
  });
  const root: AgentRecord = { id: original.agentId, level: 1, task: "root", model: { provider: "test", id: "model" }, workspaceId: "workspace",
    workingCopyId: "root-copy", session: { id: "root", file: join(project, "root.jsonl") }, profileId: original.profileId,
    policyRevision: original.revision, status: "idle", updatedAt: "2026-01-01T00:00:00Z" };
  await sessions.registerRoot(root);
  const first = await sessions.registerGroup(root.id, [{ task: "allowed" }], "blocking");
  rotate = true;
  await assert.rejects(sessions.registerGroup(root.id, [{ task: "stale" }], "blocking"), /Installed parent policy changed/);
  assert.equal(discarded.length, 1);
  assert.deepEqual((await sessions.listAgents(root.id)).map(agent => agent.id), [root.id, first.childIds[0]]);
});

test("sessions: cancellation after the durable group commit keeps its children", async (t) => {
  const f = await fixture(t);
  await f.root();
  const controller = new AbortController();
  const store = f.services.store as AtomicJsonStore<JsonObject>;
  const transaction = store.transaction.bind(store);
  store.transaction = async (update, signal) => {
    const result = await transaction(update, signal);
    if (signal === controller.signal) controller.abort();
    return result;
  };
  const group = await f.sessions.registerGroup("root", [{ task: "committed child" }], "async", { signal: controller.signal });
  assert.equal(controller.signal.aborted, true);
  assert.deepEqual(await f.sessions.requireGroup(group.id), group);
  assert.deepEqual(f.discarded, []);
});

test("sessions: an uncertain committed group never discards its durable resources", async (t) => {
  const f = await fixture(t);
  await f.root();
  const store = f.services.store;
  const transaction = store.transaction.bind(store);
  let fail = true;
  store.transaction = async (update) => {
    const result = await transaction(update);
    const metadata = result.snapshot.value.sessions as { groups: unknown[] };
    if (fail && metadata.groups.length) { fail = false; throw new Error("commit uncertain after durable replacement"); }
    return result;
  };
  await assert.rejects(f.sessions.registerGroup("root", [{ task: "committed child" }], "async"), /commit uncertain/);
  assert.equal((await f.sessions.listAgents("root")).length, 2);
  assert.deepEqual(f.discarded, []);
  await f.restart();
  assert.equal((await f.sessions.listAgents("root")).length, 2);
});

test("sessions: profile references must be installed and cannot widen the inherited ceiling", async (t) => {
  const f = await fixture(t);
  await f.root("root", { ...full, command: "deny", write: [] });
  const group = await f.sessions.registerGroup("root", [{ task: "restricted child" }], "blocking");
  const child = await f.sessions.requireAgent(group.childIds[0]!);
  await assert.rejects(f.sessions.setProfile(child.id, "write", "invented-revision"), /installed central policy/);
  const selected = await f.policy.resolve({ agentId: child.id, selected: minimal, workspace: workspace(child.id), parentCeiling: (await f.sessions.parentPermissionCeiling(child.id))! });
  await f.policy.install(child.id, selected);
  await f.sessions.setProfile(child.id, selected.profileId, selected.revision);
  assert.equal((await f.sessions.requireAgent(child.id)).profileId, "minimal");
  // Switching away from Minimal restores the workspace scope, not additional parent permissions.
  const changed = await f.policy.resolve({ agentId: child.id, selected: full, workspace: workspace(child.id) });
  await f.policy.install(child.id, changed);
  await f.sessions.setProfile(child.id, changed.profileId, changed.revision);
  assert.equal(changed.command, "deny");
  assert.ok(changed.write.every((rule) => rule.effect === "deny"));
  await f.restart();
  assert.equal((await f.sessions.requireAgent(child.id)).policyRevision, changed.revision);
});

test("sessions: resource binding enforces independent identities and only precedes first execution", async (t) => {
  const f = await fixture(t);
  const root = await f.root();
  const group = await f.sessions.registerGroup("root", [{ task: "child" }, { task: "sibling" }], "blocking");
  const child = await f.sessions.requireAgent(group.childIds[0]!);
  const sibling = await f.sessions.requireAgent(group.childIds[1]!);
  const binding = { workingCopyId: "created-copy", policyRevision: child.policyRevision };
  await assert.rejects(f.sessions.bindChildResources("root", { ...binding, policyRevision: root.policyRevision }), /Only a child/);
  await assert.rejects(f.sessions.bindChildResources(child.id, { ...binding, workingCopyId: root.workingCopyId }), /Duplicate/);
  await assert.rejects(f.sessions.bindChildResources(child.id, { ...binding, session: sibling.session }), /Duplicate/);
  await assert.rejects(f.sessions.bindChildResources(child.id, { ...binding, policyRevision: "invented" }), /installed central policy/);
  await f.sessions.bindChildResources(child.id, binding);
  const run = await f.sessions.createRun(child.id);
  assert.equal((await f.sessions.requireAgent(child.id)).status, "starting");
  await f.sessions.bindChildResources(child.id, { ...binding, workingCopyId: "final-created-copy", session: { id: "actual-pi", file: join(f.directory, "actual.jsonl") } });
  await f.sessions.setStatus(child.id, "running");
  await assert.rejects(f.sessions.bindChildResources(child.id, binding), /before the first run/);
  await f.sessions.recordOutcome({ runId: run.id, agentId: child.id, status: "completed", summary: "done" }, { notifyParent: false });
  await assert.rejects(f.sessions.bindChildResources(child.id, binding), /before the first run/);
  await f.restart();
  const persisted = await f.sessions.requireAgent(child.id);
  assert.equal(persisted.workingCopyId, "final-created-copy");
  assert.equal(persisted.session.id, "actual-pi");
  assert.equal(persisted.parentId, child.parentId);
  assert.equal(persisted.level, child.level);
});

test("sessions: runs settle once and durable receipts deduplicate parent delivery across restart", async (t) => {
  const f = await fixture(t);
  await f.root();
  const group = await f.sessions.registerGroup("root", [{ task: "async child" }, { task: "other child" }], "async");
  const child = group.childIds[0]!;
  const attempts = await Promise.allSettled([f.sessions.createRun(child), f.sessions.createRun(child)]);
  assert.equal(attempts.filter((result) => result.status === "fulfilled").length, 1);
  const run = (await f.sessions.requireAgent(child)).activeRunId!;
  const outcome: RunOutcome = { runId: run, agentId: child, status: "completed", summary: "result" };
  await assert.rejects(f.sessions.setStatus(child, "completed"), /Settle the active run/);
  await assert.rejects(f.sessions.recordOutcome({ ...outcome, agentId: group.childIds[1]! }, { notifyParent: true }), /owned/);
  let settledEvents = 0;
  f.events.source.subscribe("run.settled", () => { settledEvents++; });
  await Promise.all([f.sessions.recordOutcome(outcome, { notifyParent: true }), f.sessions.recordOutcome(outcome, { notifyParent: true })]);
  assert.equal(settledEvents, 1);
  await assert.rejects(f.sessions.recordOutcome({ ...outcome, summary: "conflicting duplicate" }, { notifyParent: true }), /Conflicting/);
  await assert.rejects(f.sessions.recordOutcome(outcome, { notifyParent: false }), /Conflicting/);
  const pending = (await f.sessions.pendingResults("root"))[0]!;
  assert.equal(pending.deliveryId, `result:${run}`);
  assert.deepEqual(await f.sessions.pendingResults("root"), [pending]);
  await f.restart();
  assert.deepEqual(await f.sessions.pendingResults("root"), [pending]);
  await assert.rejects(f.sessions.acknowledgeDelivery(group.childIds[1]!, pending.deliveryId, "entry"), /does not belong/);
  await f.sessions.acknowledgeDelivery("root", pending.deliveryId, "entry");
  await f.sessions.acknowledgeDelivery("root", pending.deliveryId, "entry");
  await assert.rejects(f.sessions.acknowledgeDelivery("root", pending.deliveryId, "other-entry"), /different Pi entry/);
  await f.restart();
  assert.deepEqual(await f.sessions.pendingResults("root"), []);
  const followUp = await f.sessions.createRun(child);
  assert.notEqual(followUp.id, run);
  await f.sessions.recordOutcome({ ...outcome, runId: followUp.id, summary: "follow-up result" }, { notifyParent: true });
  assert.equal((await f.sessions.pendingResults("root"))[0]!.deliveryId, `result:${followUp.id}`);
});

test("sessions: follow-up notification overrides survive restart independently of the original group mode", async (t) => {
  const f = await fixture(t);
  await f.root();
  const blocking = await f.sessions.registerGroup("root", [{ task: "initial blocking task" }], "blocking");
  const asynchronous = await f.sessions.registerGroup("root", [{ task: "initial async task" }], "async");
  const blockingChild = blocking.childIds[0]!;
  const asyncChild = asynchronous.childIds[0]!;
  for (const [agentId, notifyParent] of [[blockingChild, false], [asyncChild, true]] as const) {
    const run = await f.sessions.createRun(agentId);
    await f.sessions.recordOutcome({ runId: run.id, agentId, status: "completed", summary: "original task complete" }, { notifyParent });
  }
  const originalResult = (await f.sessions.pendingResults("root"))[0]!;
  await f.sessions.acknowledgeDelivery("root", originalResult.deliveryId, "original-entry");
  const asyncFollowUp = await f.sessions.createRun(blockingChild, { notifyParent: true });
  const blockingFollowUp = await f.sessions.createRun(asyncChild, { notifyParent: false });
  const saved = (await f.services.store.read()).value.sessions as { runs: { run: { id: string }; notifyParent?: boolean }[] };
  assert.equal(saved.runs.find((row) => row.run.id === asyncFollowUp.id)!.notifyParent, true);
  assert.equal(saved.runs.find((row) => row.run.id === blockingFollowUp.id)!.notifyParent, false);
  await f.sessions.setStatus(blockingChild, "running");
  await f.sessions.setStatus(asyncChild, "running");
  await f.restart();
  const pending = await f.sessions.pendingResults("root");
  assert.deepEqual(pending.map((result) => result.outcome.runId), [asyncFollowUp.id]);
  assert.equal(pending[0]!.outcome.status, "interrupted");
  assert.equal((await f.sessions.requireAgent(asyncChild)).status, "interrupted");
  await f.restart();
  assert.deepEqual(await f.sessions.pendingResults("root"), pending, "recovery cannot deliver either follow-up twice");
});

test("sessions: explicit interruption and settlement respect per-run routing while legacy calls remain valid", async (t) => {
  const f = await fixture(t);
  await f.root();
  const blocking = await f.sessions.registerGroup("root", [{ task: "blocking child" }], "blocking");
  const asynchronous = await f.sessions.registerGroup("root", [{ task: "async child" }], "async");
  const first = await f.sessions.createRun(blocking.childIds[0]!, { notifyParent: true });
  const second = await f.sessions.createRun(asynchronous.childIds[0]!, { notifyParent: false });
  assert.equal(await f.sessions.isBackgroundRun!(first.agentId, first.id), true);
  assert.equal(await f.sessions.isBackgroundRun!(second.agentId, second.id), false);
  assert.equal(await f.sessions.isBackgroundRun!(second.agentId, first.id), false);
  await f.sessions.recordInterruption(first.agentId);
  await f.sessions.recordInterruption(second.agentId);
  assert.deepEqual((await f.sessions.pendingResults("root")).map((result) => result.outcome.runId), [first.id]);
  const explicit = await f.sessions.createRun(first.agentId, { notifyParent: false });
  const outcome: RunOutcome = { runId: explicit.id, agentId: explicit.agentId, status: "completed", summary: "follow-up" };
  await assert.rejects(f.sessions.recordOutcome(outcome, { notifyParent: true }), /notification routing/);
  assert.equal((await f.sessions.requireAgent(first.agentId)).activeRunId, explicit.id);
  await f.sessions.recordOutcome(outcome, { notifyParent: false });
  // The old one-argument API still allows completion to choose a different mode from its group.
  const legacy = await f.sessions.createRun(second.agentId);
  await f.sessions.recordOutcome({ ...outcome, runId: legacy.id, agentId: legacy.agentId }, { notifyParent: false });
  assert.equal((await f.sessions.pendingResults("root")).length, 1);
});

test("sessions: restart interrupts active workers exactly once while preserving copies, sessions and separate drafts", async (t) => {
  const f = await fixture(t);
  await f.root();
  const group = await f.sessions.registerGroup("root", [{ task: "first" }, { task: "second" }], "async");
  const first = group.childIds[0]!;
  const second = group.childIds[1]!;
  const original = await f.sessions.requireAgent(first);
  await Promise.all([f.sessions.createRun(first), f.sessions.createRun(second)]);
  await f.sessions.setStatus(first, "waiting-approval", "awaiting a decision");
  const draft = [{ id: "input-1", text: "same text", intent: "steer" as const, queuedAt: "2026-01-01T00:00:00Z" }];
  await f.sessions.saveDraft(first, draft);
  await f.sessions.saveDraft(second, [{ ...draft[0]!, id: "input-2", intent: "followUp" }]);
  await f.restart();
  const restored = await f.sessions.requireAgent(first);
  assert.equal(f.services.recovered.length, 2);
  assert.equal(restored.status, "interrupted");
  assert.equal(restored.activeRunId, undefined);
  assert.equal(restored.workingCopyId, original.workingCopyId);
  assert.deepEqual(restored.session, original.session);
  assert.deepEqual(await f.sessions.readDraft(first), draft);
  assert.equal((await f.sessions.readDraft(second))[0]!.id, "input-2");
  assert.equal((await f.sessions.pendingResults("root")).length, 2);
  assert.ok((await f.sessions.pendingResults("root")).every((pending) => pending.outcome.status === "interrupted"));
  assert.deepEqual(await f.sessions.recoverAfterRestart(), []);
  await f.restart();
  assert.equal((await f.sessions.pendingResults("root")).length, 2);
  const document = await readFile(join(f.directory, "session-policy.json"), "utf8");
  assert.ok(document.includes("input-1"));
  assert.ok(!document.includes("transcript"));
});

test("sessions: nested mutation requests fail before waiting on a lower agent ID", { timeout: 3000 }, async () => {
  let snapshot: StoreSnapshot<JsonObject> = { schemaVersion: 1, revision: 0, value: {} };
  const store: TransactionalStore<JsonObject> = {
    async read() { return structuredClone(snapshot); },
    async transaction(update) {
      const draft = structuredClone(snapshot.value);
      const result = await update(draft);
      snapshot = { ...snapshot, revision: snapshot.revision + 1, value: draft };
      return { result, snapshot: structuredClone(snapshot) };
    },
    async close() {},
  };
  const supervisor = () => createSessionSupervisor({ store, policyFor: async (id) => workspace(id),
    async prepareChild() { throw new Error("Unexpected group"); } });
  const first = supervisor(), second = supervisor();
  for (const id of ["a", "z"]) await first.registerRoot({ id, level: 1, task: "root", model: { provider: "test", id: "test" },
    workspaceId: "workspace", workingCopyId: `copy-${id}`, session: { id, file: `${id}.jsonl` }, profileId: "workspace",
    policyRevision: "workspace", status: "idle", updatedAt: "2026-01-01T00:00:00Z" });
  const lowerHeld = deferred(), higherHeld = deferred();
  const lower = first.withReviewReservation(["a"], async () => {
    lowerHeld.resolve();
    await higherHeld.promise;
    await assert.rejects(second.createRun("z"), /Nested session mutation/);
  });
  const higher = second.withReviewReservation(["z"], async () => {
    higherHeld.resolve();
    await lowerHeld.promise;
    await assert.rejects(first.withReviewReservation(["z", "a"], async () => assert.fail("nested callback ran")), /Nested session mutation/);
  });
  await Promise.all([lower, higher]);
  await first.withReviewReservation(["z", "a"], async () => {});
  assert.equal((await second.createRun("z")).agentId, "z");
});

test("sessions: mergeDraft retains a newer draft, orders new IDs, and rejects an entire conflicting batch", async (t) => {
  const f = await fixture(t);
  await f.root();
  const group = await f.sessions.registerGroup("root", [{ task: "child" }], "blocking");
  const child = group.childIds[0]!;
  const entry = (id: string, text: string): QueuedInput => ({ id, text, intent: "followUp", queuedAt: "2026-01-01T00:00:00Z" });
  const earlier = entry("earlier", "already queued"), newer = entry("newer", "latest draft"), restored = entry("restored", "latest draft");
  await f.sessions.saveDraft(child, [earlier]);
  const stale = await f.sessions.readDraft(child);
  await f.sessions.saveDraft(child, [earlier, newer]);
  await f.sessions.withInputLock(child, () => f.sessions.mergeDraft(child, [...stale, restored]));
  await f.sessions.mergeDraft(child, [restored]);
  assert.deepEqual(await f.sessions.readDraft(child), [earlier, newer, restored]);
  await assert.rejects(f.sessions.mergeDraft(child, [entry("extra", "never appended"), { ...newer, text: "stale conflicting text" }]), /conflicts/);
  await assert.rejects(f.sessions.mergeDraft(child, [restored, restored]), /Invalid draft inputs/);
  await assert.rejects(f.sessions.mergeDraft("foreign", [restored]), /Unknown agent/);
  assert.deepEqual(await f.sessions.readDraft(child), [earlier, newer, restored]);
  assert.deepEqual(await f.sessions.readDraft("root"), []);
  await f.sessions.saveDraft(child, []);
  assert.deepEqual(await f.sessions.readDraft(child), []);
});

test("sessions: acknowledgeDraft removes exact persisted IDs atomically and preserves unrelated drafts", async (t) => {
  const f = await fixture(t);
  await f.root();
  const group = await f.sessions.registerGroup("root", [{ task: "child" }], "blocking");
  const child = group.childIds[0]!;
  const entry = (id: string, text: string): QueuedInput => ({ id, text, intent: "followUp", queuedAt: "2026-01-01T00:00:00Z" });
  const first = entry("first", "accepted first"), sent = entry("sent", "accepted send"), later = entry("later", "newer draft");
  await f.sessions.saveDraft(child, [first, sent, later]);
  await f.sessions.saveDraft("root", [entry("root-only", "root draft")]);

  await f.sessions.acknowledgeDraft!(child, [sent.id, "already-removed"]);
  assert.deepEqual(await f.sessions.readDraft(child), [first, later]);
  assert.deepEqual(await f.sessions.readDraft("root"), [entry("root-only", "root draft")]);
  await f.restart();
  assert.deepEqual(await f.sessions.readDraft(child), [first, later], "unacknowledged IDs survive restart");
  await f.sessions.acknowledgeDraft!(child, [first.id, later.id]);
  await f.restart();
  assert.deepEqual(await f.sessions.readDraft(child), [], "acknowledged IDs do not reappear after restart");
  await f.sessions.acknowledgeDraft!(child, [first.id]);
  await assert.rejects(f.sessions.acknowledgeDraft!(child, [first.id, first.id]), /Invalid draft input IDs/);
  await assert.rejects(f.sessions.acknowledgeDraft!("missing", [first.id]), /Unknown agent/);
  assert.deepEqual(await f.sessions.readDraft("root"), [entry("root-only", "root draft")]);
});

test("sessions: per-agent input locks do not block siblings or deadlock draft persistence", { timeout: 15000 }, async (t) => {
  const f = await fixture(t);
  await f.root();
  const group = await f.sessions.registerGroup("root", [{ task: "child" }], "blocking");
  const child = group.childIds[0]!;
  const entered = deferred();
  const release = deferred();
  const order: string[] = [];
  const rootAction = f.sessions.withInputLock("root", async () => { order.push("root-first"); entered.resolve(); await release.promise; });
  await entered.promise;
  const queued = f.sessions.withInputLock("root", async () => { order.push("root-second"); await f.sessions.saveDraft("root", []); });
  await f.sessions.withInputLock(child, async () => { order.push("child"); await f.sessions.saveDraft(child, []); });
  assert.deepEqual(order, ["root-first", "child"]);
  release.resolve();
  await Promise.all([rootAction, queued]);
  assert.deepEqual(order, ["root-first", "child", "root-second"]);
});

test("transcripts: fixed endpoints exclude tools, attachment bodies, hidden and unfinished text; byte limits preserve Unicode", async () => {
  const entries: TranscriptEntry[] = [
    { entryId: "user", role: "user", completed: true, visible: true, blocks: [{ kind: "text", text: "hello" }, { kind: "attachment" }] },
    { entryId: "tool", role: "tool", completed: true, visible: true, blocks: [{ kind: "text", text: "tool secret" }] },
    { entryId: "hidden", role: "assistant", completed: true, visible: false, blocks: [{ kind: "text", text: "hidden secret" }] },
    { entryId: "assistant", role: "assistant", completed: true, visible: true, blocks: [{ kind: "text", text: "😀 world" }, { kind: "tool-call" }] },
    { entryId: "streaming", role: "assistant", completed: false, visible: true, blocks: [{ kind: "text", text: "partial" }] },
  ];
  const threads: VisibleThread[] = [{ agentId: "source", title: "Source", workspaceId: "workspace", status: "idle" }, { agentId: "secret", title: "Secret", workspaceId: "workspace", status: "completed" }];
  let allowed = true;
  const index = createTranscriptIndex({ source: { listThreads: async () => threads, readEntries: async () => entries }, canRead: async (receiver, source) => allowed && receiver === "receiver" && source === "source" });
  assert.equal(await index.lastCompletedEntry("receiver", "source"), "assistant");
  assert.deepEqual((await index.findVisibleThreads("receiver", "", 10)).map((thread) => thread.agentId), ["source"]);
  const all = await index.readVisibleMessagesThrough("receiver", "source", "assistant", 100);
  assert.deepEqual(all, { messages: [{ entryId: "user", role: "user", text: "hello" }, { entryId: "assistant", role: "assistant", text: "😀 world" }], truncated: false });
  const bounded = await index.readVisibleMessagesThrough("receiver", "source", "assistant", 8);
  assert.deepEqual(bounded, { messages: [{ entryId: "user", role: "user", text: "hello" }], truncated: true });
  assert.equal((await index.readVisibleMessagesThrough("receiver", "source", "assistant", 9)).messages[1]!.text, "😀");
  for (const endpoint of ["streaming", "tool", "hidden", "missing"]) await assert.rejects(index.readVisibleMessagesThrough("receiver", "source", endpoint, 100), /Endpoint/);
  await assert.rejects(index.readVisibleMessagesThrough("receiver", "source", "user", -1), /budget/);
  allowed = false;
  await assert.rejects(index.readVisibleMessagesThrough("receiver", "source", "assistant", 100), /not readable/);
  assert.deepEqual(await index.findVisibleThreads("receiver", "", 10), []);
  const revokedDuringRead = createTranscriptIndex({ source: { listThreads: async () => threads, readEntries: async () => { allowed = false; return entries; } }, canRead: async () => allowed });
  allowed = true;
  await assert.rejects(revokedDuringRead.lastCompletedEntry("receiver", "source"), /not readable/);
});

test("transcripts: only authorized history with no visible completed text reports NoVisibleMessagesError", async () => {
  const entry: TranscriptEntry = { entryId: "partial", role: "assistant", completed: false, visible: true, blocks: [{ kind: "text", text: "partial" }] };
  let entries: TranscriptEntry[] = [];
  let allowed = true;
  const index = createTranscriptIndex({ source: { listThreads: async () => [], readEntries: async () => entries }, canRead: async () => allowed });
  const last = () => index.lastCompletedEntry("receiver", "source");
  await assert.rejects(last(), NoVisibleMessagesError);
  entries = [entry];
  await assert.rejects(last(), NoVisibleMessagesError);
  allowed = false;
  await assert.rejects(last(), error => error instanceof Error && !isNoVisibleMessagesError(error) && /not readable/.test(error.message));
  allowed = true; entries = [entry, entry];
  await assert.rejects(last(), error => error instanceof Error && !isNoVisibleMessagesError(error) && /duplicate/.test(error.message));
});

test("transcripts: the trusted empty-history brand survives independent Jiti module loading", async () => {
  const require = createRequire(import.meta.resolve("@earendil-works/pi-coding-agent"));
  const { createJiti } = require("jiti") as { createJiti(id: string, options: { fsCache: boolean; moduleCache: boolean; tryNative: boolean }): (path: string) => unknown };
  const separate = createJiti(import.meta.url, { fsCache: false, moduleCache: false, tryNative: false })(fileURLToPath(new URL("../../core/sessions/transcripts.ts", import.meta.url))) as typeof import("../../core/sessions/transcripts.ts");
  assert.notEqual(separate.NoVisibleMessagesError, NoVisibleMessagesError);
  const index = separate.createTranscriptIndex({ source: { listThreads: async () => [], readEntries: async () => [] }, canRead: async () => true });
  await assert.rejects(index.lastCompletedEntry("receiver", "source"), error => !(error instanceof NoVisibleMessagesError) && isNoVisibleMessagesError(error));
  const local = new NoVisibleMessagesError();
  assert.equal(separate.isNoVisibleMessagesError(local), true);
  assert.equal(isNoVisibleMessagesError(Object.assign(new Error(local.message), { name: local.name })), false);
});

test("metadata: private storage rejects symlink paths and unsupported session schemas", async (t) => {
  await mkdir(join(project, ".test-tmp"), { recursive: true });
  const directory = await mkdtemp(join(project, ".test-tmp/session-schema-"));
  t.after(async () => { await rm(directory, { recursive: true, force: true }); });
  await mkdir(join(directory, "actual"));
  await symlink(join(directory, "actual"), join(directory, "link"));
  await assert.rejects(openMetadataStore({ projectDirectory: project, privateStoreDirectory: join(directory, "link") }), /symlink|real directory/i);
  const store = await openMetadataStore({ projectDirectory: project, privateStoreDirectory: join(directory, "private") });
  t.after(async () => { await store.close(); });
  await store.transaction((draft) => { draft.sessions = { schemaVersion: 999 }; });
  await assert.rejects(createSessionServices({ store, policyFor: async () => workspace("root"), currentPolicyRevision: async () => "revision", authorizeActor: async () => false,
    prepareChild: async () => { throw new Error("unused"); }, transcript: { source: { listThreads: async () => [], readEntries: async () => [] }, canRead: async () => false } }), /session metadata schema/);
  assert.equal((await store.read()).value.sessions !== undefined, true, "injected store remains caller-owned on factory failure");
});

test("sessions: child names and options are normalized, unique per tree, persisted and attenuated on reopen", { timeout: 15000 }, async (t) => {
  const f = await fixture(t);
  await f.root();
  const group = await f.sessions.registerGroup("root", [
    { task: "one", name: "Reviewer".toLowerCase(), inheritContext: true, skills: ["code-review"], isolation: "worktree", maxTurns: 5, maxContextTokens: 1000 },
    { task: "two" },
  ], "blocking");
  const [named, legacy] = await Promise.all(group.childIds.map((id) => f.sessions.requireAgent(id)));
  assert.equal(named!.name, "reviewer");
  assert.deepEqual(named!.childOptions, { inheritContext: true, skills: ["code-review"], isolation: "worktree", maxTurns: 5, maxContextTokens: 1000 });
  assert.ok(!("name" in legacy!) && !("childOptions" in legacy!), "legacy shape unchanged when nothing is requested");
  await assert.rejects(f.sessions.registerGroup("root", [{ task: "dup", name: "reviewer" }], "async"), /already used/);
  await assert.rejects(f.sessions.registerGroup("root", [{ task: "a", name: "x" }, { task: "b", name: "x" }], "async"), /Duplicate child name/);
  for (const bad of [{ name: "main" }, { name: "Reviewer" }, { maxTurns: 0 }, { maxContextTokens: 1.5 }, { skills: ["../x"] }, { isolation: "copy" }, { inheritContext: "yes" }, { extra: 1 }]) {
    await assert.rejects(f.sessions.registerGroup("root", [{ task: "bad", ...bad } as never], "async"), /Invalid|reserved|Unsupported|Unexpected/);
  }
  await f.restart();
  const reopened = await f.sessions.requireAgent(named!.id);
  assert.equal(reopened.name, "reviewer");
  assert.deepEqual(reopened.childOptions, named!.childOptions);
  // Grandchildren inherit isolation and limit ceilings and cannot widen them or add skills.
  await assert.rejects(f.sessions.registerGroup(named!.id, [{ task: "wider", maxTurns: 6 }], "async"), /exceeds/);
  await assert.rejects(f.sessions.registerGroup(named!.id, [{ task: "skill", skills: ["other"] }], "async"), /subset/);
  await assert.rejects(f.sessions.registerGroup(named!.id, [{ task: "same tree", name: "reviewer" }], "async"), /already used/);
  const grand = await f.sessions.registerGroup(named!.id, [{ task: "narrow", name: "helper", maxTurns: 2 }], "async");
  const child = await f.sessions.requireAgent(grand.childIds[0]!);
  assert.deepEqual(child.childOptions, { isolation: "worktree", maxTurns: 2, maxContextTokens: 1000 });
  // A separate root tree may reuse a name.
  await f.root("other");
  const other = await f.sessions.registerGroup("other", [{ task: "x", name: "reviewer" }], "async");
  assert.equal((await f.sessions.requireAgent(other.childIds[0]!)).name, "reviewer");
});
