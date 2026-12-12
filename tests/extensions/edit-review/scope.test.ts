import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { openMetadataStore } from "../../../core/sessions/metadata.ts";
import { createSessionSupervisor } from "../../../core/sessions/supervisor.ts";
import type { StoreSnapshot, TransactionalStore } from "../../../core/store/index.ts";
import type { JsonObject } from "../../../core/types.ts";
import { createEditReviewController } from "../../../extensions/edit-review/controller.ts";
import type { ReviewMutationOutcome, ReviewMutationReporter } from "../../../extensions/edit-review/controller.ts";
import { createWorkspaceServices, type WorkspaceServicesOptions } from "../../../core/workspace/service.ts";
import { parseReview, registerEditReview } from "../../../extensions/edit-review/index.ts";
import { policy, staged, workspaceFixture } from "../../core/workspace-fixtures.ts";
import { testAgent, testPolicy, testRuntime } from "../../helpers/runtime.ts";
import { deferred, stub } from "./fixture.ts";
import { beforeSettle, piFixture } from "./pi-fixture.ts";

async function sandbox(t: TestContext, fault?: NonNullable<WorkspaceServicesOptions["fault"]>) {
  const project = await realpath(await mkdtemp(join(import.meta.dirname, ".scope-test-")));
  t.after(() => rm(project, { recursive: true, force: true }));
  const source = join(project, "user");
  await mkdir(source);
  for (const name of ["status", "another file", "old name", "delete me"]) await writeFile(join(source, name), `${name}\nkeep\nlast\n`);
  const policyFor = async (id: string) => ({ ...testPolicy(), agentId: id,
      ...(id === "root" ? {} : { parentCeilingRevision: testPolicy().revision }),
    read: [{ rootId: "main", relativePrefix: "", effect: "allow" as const }],
    write: [{ rootId: "main", relativePrefix: "", effect: "allow" as const }],
  });
  const { runtime: base, channel } = testRuntime();
  const backend = await createWorkspaceServices({ projectDirectory: project, policyResolver: policyFor, events: channel, ...(fault ? { fault } : {}) });
  t.after(() => backend.close());
  const policy = await policyFor("root");
  const copy = await backend.workspace.createRootCopy("root", [{ id: "main", publishDirectory: source, publishTargetId: "user", workspaceId: "workspace" }], policy);
  const agents = new Map([["root", { ...testAgent(), workingCopyId: copy.id }]]);
  const runtime = { ...base, workspace: backend.workspace, journal: backend.journal, scope: { ...base.scope, workingCopyId: copy.id },
    policy: stub<typeof base.policy>({ effective: policyFor }),
    sessions: stub<typeof base.sessions>({ async withReviewReservation(_ids, action) { return action(); }, async listAgents() { return [...agents.values()]; }, async requireIdleChild(parent, id) {
      const agent = agents.get(id);
      if (!agent || agent.parentId !== parent || agent.activeRunId || agent.status !== "idle") throw new Error("Inactive ownership binding required");
      return agent;
    } }),
  };
  const p = piFixture();
  const review = registerEditReview(p.pi, runtime, { recover: backend.recover });
  t.after(() => review.dispose());
  const command = (args: string, confirm = false) => {
    if (confirm) p.confirms.push(true);
    return p.command("review", args, { ...p.ctx, mode: "rpc" });
  };
  return { backend, agents, policyFor, runtime, p, review, command, project, source, staged: copy.roots[0]!.stagedDirectory };
}

async function concreteScope(t: TestContext, fault?: NonNullable<WorkspaceServicesOptions["fault"]>) {
  const f = await sandbox(t, fault);
  const open = () => openMetadataStore({ projectDirectory: f.project });
  const store = await open();
  const second = await open();
  t.after(async () => { await Promise.all([store.close(), second.close()]); });
  const setup = (metadata: typeof store) => createSessionSupervisor({ store: metadata, policyFor: f.policyFor,
    now: () => testAgent().updatedAt, // Match timestamps deliberately: a new run still invalidates consent.
    async prepareChild({ id, parent }) {
      const policy = await f.policyFor(id);
      const copy = await f.backend.workspace.createChildCopy(id, await f.backend.workspace.snapshotPermittedState(parent.id), policy);
      return { policy, workingCopyId: copy.id, session: { id, file: `${id}.jsonl` } };
    },
  });
  const sessions = setup(store);
  const other = setup(second);
  await sessions.registerRoot(f.agents.get("root")!);
  const { childIds: [child] } = await sessions.registerGroup("root", [{ task: "child task" }], "async");
  assert.ok(child);
  const stagedChild = (await f.backend.workspace.currentWorkingCopy(child)).roots[0]!.stagedDirectory;
  const runtime = { ...f.runtime, sessions };
  const p = piFixture();
  const review = registerEditReview(p.pi, runtime, { recover: f.backend.recover });
  t.after(() => review.dispose());
  return { ...f, p, review, runtime, child, stagedChild, sessions, other };
}

for (const action of ["accept", "reject"] as const) {
  test(`${action}: child resume cannot pass a real journaled scope mutation`, { timeout: 10000 }, async (t) => {
    const reached = deferred(), release = deferred();
    const f = await concreteScope(t, async ({ point }) => {
      if (point === (action === "accept" ? "before-publish-write" : "after-stage-preflight")) {
        reached.resolve();
        await release.promise;
      }
    });
    await writeFile(join(f.stagedChild, "status"), "child draft\n");
    const scope = await f.review.scope();
    const selection = scope.proposal.changes.map(({ id }) => ({ changeId: id, scope: { kind: "whole" as const } }));
    const mutation = f.review.applyScope(scope, selection, action, () => true);
    // If publication fails before the gate, surface its actual error instead of hanging.
    await Promise.race([reached.promise, mutation.then(() => assert.fail("publication missed the gate"))]);
    let reserved = false;
    const resume = f.other.createRun(f.child).then(async (run) => {
      reserved = true;
      assert.equal((await f.backend.journal.listIncomplete(f.child)).length, 0, "resume must see the commit, not an in-flight journal");
      return run;
    });
    // Attach a handler immediately so failures are reported by the awaited promise below.
    void resume.catch(() => {});
    try {
      await delay(40);
      assert.equal(reserved, false);
      assert.equal((await f.sessions.requireAgent(f.child)).activeRunId, undefined);
    } finally { release.resolve(); }
    const [[id], run] = await Promise.all([mutation, resume]);
    assert.ok(id);
    assert.equal((await f.backend.journal.requireAppliedEntry(f.child, id)).plan.kind, action === "accept" ? "child-merge" : "reject");
    assert.equal((await f.sessions.requireAgent(f.child)).activeRunId, run.id);
    assert.equal(await readFile(join(f.staged, "status"), "utf8"), action === "accept" ? "child draft\n" : "status\nkeep\nlast\n");
    assert.equal(await readFile(join(f.source, "status"), "utf8"), "status\nkeep\nlast\n");
  });
}

test("in-memory supervisor rejects nested run reservation and releases on failure", { timeout: 2000 }, async () => {
  let snapshot: StoreSnapshot<JsonObject> = { schemaVersion: 1, revision: 0, value: {} };
  const store: TransactionalStore<JsonObject> = {
    async read() { return structuredClone(snapshot); },
    async transaction(update) {
      const value = structuredClone(snapshot.value);
      const result = await update(value);
      snapshot = { ...snapshot, value, revision: snapshot.revision + 1 };
      return { result, snapshot: structuredClone(snapshot) };
    },
    async close() {},
  };
  const setup = () => createSessionSupervisor({ store, policyFor: async () => testPolicy(),
    async prepareChild() { throw new Error("No child needed"); } });
  const sessions = setup(), other = setup();
  await sessions.registerRoot(testAgent());
  await assert.rejects(sessions.withReviewReservation(["root"], async () => other.createRun("root")), /Nested session mutation/);
  assert.equal((await other.requireAgent("root")).activeRunId, undefined);
  assert.equal((await other.createRun("root")).agentId, "root");
});

const reviewSignalQuery = "pi-config:edit-review:v1:operation-signal";
const replyReview = (request: unknown, signal: AbortSignal, report?: ReviewMutationReporter) =>
  (request as { reply(signal: AbortSignal, report?: ReviewMutationReporter): void }).reply(signal, report);

test("command cancellation after approval while waiting on the real workspace lock leaves no journal", { timeout: 10000 }, async (t) => {
  const f = await concreteScope(t);
  await writeFile(join(f.staged, "status"), "draft\n");
  const abort = new AbortController();
  let queries = 0;
  const outcomes: ReviewMutationOutcome[] = [];
  f.p.pi.events.on(reviewSignalQuery, (request) => {
    queries++;
    replyReview(request, abort.signal, (outcome) => outcomes.push(outcome));
  });
  const held = deferred(), release = deferred(), approved = deferred();
  const lock = f.backend.workspace.withPublishLock("independent", async () => { held.resolve(); await release.promise; });
  await held.promise;
  const ctx = { ...f.p.ctx, mode: "rpc" as const, ui: { ...f.p.ctx.ui, async confirm(_title: string, _message: string, opts?: { signal?: AbortSignal }) {
    assert.ok(opts?.signal);
    approved.resolve();
    return true;
  } } };
  try {
    const command = f.p.command("review", "accept -- status", ctx);
    await approved.promise;
    await delay(40);
    abort.abort();
    await command; // Must finish without waiting for the independent lock to release.
    assert.equal(queries, 1);
    assert.deepEqual(outcomes, []);
    assert.match(f.p.notices.at(-1)!.text, /canceled.*No new file writes/);
    assert.deepEqual(await f.backend.journal.listIncomplete("root"), []);
    assert.equal(await f.backend.journal.latestAppliedPublication!("root"), undefined);
    assert.equal(await readFile(join(f.source, "status"), "utf8"), "status\nkeep\nlast\n");
    await f.other.createRun("root"); // The command released its supervisor reservation.
  } finally { release.resolve(); await lock; }
});

for (const action of ["accept", "reject", "undo", "recovery"] as const) {
  test(`command ${action}: cancel after approval and file progress, before durable commit`, { timeout: 10000 }, async (t) => {
    const reached = deferred(), release = deferred();
    let pause = false;
    const f = await concreteScope(t, async ({ point }) => {
      if (pause && point === "after-progress") { reached.resolve(); await release.promise; }
    });
    await writeFile(join(f.staged, "status"), "draft\n");
    const proposal = await f.backend.workspace.proposal("root");
    const plan = await f.backend.workspace.preparePublish("root", proposal.revision,
      proposal.changes.map(({ id }) => ({ changeId: id, scope: { kind: "whole" } })), "accept");
    const original = action === "undo" ? await f.backend.publish(plan) : action === "recovery" ? await f.backend.journal.recordPending(plan) : undefined;
    const abort = new AbortController();
    const outcomes: ReviewMutationOutcome[] = [];
    f.p.pi.events.on(reviewSignalQuery, (request) => replyReview(request, abort.signal, (outcome) => {
      outcomes.push(outcome);
      throw new Error("observer failure must not replace the cancellation result");
    }));
    f.p.confirms.push(true);
    pause = true;
    const command = f.p.command("review", action, { ...f.p.ctx, mode: "rpc" });
    await Promise.race([reached.promise, command.then(() => assert.fail(f.p.notices.at(-1)?.text ?? "command missed pre-commit checkpoint"))]);
    abort.abort();
    release.resolve();
    await command;
    assert.equal(f.p.dialogs.length, 1);
    const [journal] = await f.backend.journal.listIncomplete("root");
    assert.ok(journal);
    assert.equal(journal.status, "recovery-required");
    assert.equal(journal.appliedPaths.length, 1);
    assert.deepEqual(outcomes, action === "recovery" ? [] : [{ kind: "recovery-required", journalIds: [journal.id] }]);
    assert.match(f.p.notices.at(-1)!.text, /partial writes.*\/review recovery/);
    assert.equal(await readFile(join(f.source, "status"), "utf8"), action === "reject" || action === "undo" ? "status\nkeep\nlast\n" : "draft\n");
    if (action === "recovery") assert.equal(journal.id, original?.id);
    await f.other.createRun("root");
  });
}

test("a command canceled after durable publication reports the committed journal", async (t) => {
  const f = await concreteScope(t);
  await writeFile(join(f.staged, "status"), "draft\n");
  const abort = new AbortController();
  const outcomes: ReviewMutationOutcome[] = [];
  f.p.pi.events.on(reviewSignalQuery, (request) => replyReview(request, abort.signal, async (outcome) => {
    outcomes.push(outcome);
    throw new Error("observer rejection must not replace a commit");
  }));
  const off = f.runtime.events.subscribe("workspace.changed", () => abort.abort());
  t.after(off);
  f.p.confirms.push(true);
  await f.p.command("review", "accept", { ...f.p.ctx, mode: "rpc" });
  assert.equal(abort.signal.aborted, true);
  const journal = await f.backend.journal.latestAppliedPublication!("root");
  assert.ok(journal);
  assert.deepEqual(outcomes, [{ kind: "committed", journalIds: [journal.id] }]);
  assert.equal(await readFile(join(f.source, "status"), "utf8"), "draft\n");
  assert.match(f.p.notices.at(-1)!.text, /^Applied selected proposals/);
});

test("a child reservation that wins the race blocks review before journaling", async (t) => {
  const f = await concreteScope(t);
  await writeFile(join(f.stagedChild, "status"), "child draft\n");
  const scope = await f.review.scope();
  await f.other.createRun(f.child);
  await assert.rejects(f.review.applyScope(scope, scope.proposal.changes.map(({ id }) => ({ changeId: id, scope: { kind: "whole" } })), "accept", () => true), /active/);
  assert.deepEqual(await f.backend.journal.listIncomplete(f.child), []);
  assert.equal(await readFile(join(f.staged, "status"), "utf8"), "status\nkeep\nlast\n");
});

test("reverse reservation orders and status mutations share the same agent locks", { timeout: 10000 }, async (t) => {
  const f = await concreteScope(t);
  const reached = deferred(), release = deferred();
  const first = f.sessions.withReviewReservation(["root", f.child], async () => {
    reached.resolve();
    await release.promise;
    throw new Error("release on failure");
  });
  void first.catch(() => {});
  await reached.promise;
  let secondEntered = false;
  const second = f.other.withReviewReservation([f.child, "root"], async () => { secondEntered = true; });
  const mark = f.other.setStatus(f.child, "starting");
  void second.catch(() => {});
  void mark.catch(() => {});
  try {
    await delay(40);
    assert.equal(secondEntered, false);
    assert.equal((await f.sessions.requireAgent(f.child)).status, "idle");
  } finally { release.resolve(); }
  await assert.rejects(first, /release on failure/);
  await mark;
  // Mark and the second reservation race only *after* the first releases; either may win.
  try { await second; } catch (error) { assert.match(String(error), /active/); }
  assert.equal((await f.sessions.requireAgent(f.child)).status, "starting");
});

test("confirmation holds no reservation and a same-timestamp child resume/settle invalidates it", { timeout: 10000 }, async (t) => {
  const f = await concreteScope(t);
  const settle = async () => {
    const run = await f.other.createRun(f.child);
    await f.other.recordOutcome({ runId: run.id, agentId: f.child, status: "completed", summary: "Done" }, { notifyParent: false });
  };
  await settle();
  await writeFile(join(f.stagedChild, "status"), "child draft\n");
  const ctx = { ...f.p.ctx, mode: "rpc" as const, ui: { ...f.p.ctx.ui, async confirm() { await settle(); return true; } } };
  await f.p.command("review", "accept -- status", ctx);
  assert.match(f.p.notices.at(-1)!.text, /snapshot changed/);
  assert.equal(await readFile(join(f.staged, "status"), "utf8"), "status\nkeep\nlast\n");
  assert.equal(await readFile(join(f.stagedChild, "status"), "utf8"), "child draft\n");
  assert.equal((await f.backend.journal.listIncomplete(f.child)).length, 0);
});

for (const cancelled of [true, false]) test(`live Keep ${cancelled ? "cancellation" : "failure"} after durable journaling and before apply`, async t => {
  const f = await workspaceFixture(t, { "a.txt": "before\n" }, { sparseLiveRoots: true });
  const copy = await f.backend.workspace.createRootCopy("root", [{ id: "main", workspaceId: "workspace", publishDirectory: f.source, publishTargetId: "files" }], policy(), "live");
  await staged(f.backend, "a.txt", "keep me\n");
  const dest = join(f.source, "a.txt"), mirror = join(copy.roots[0]!.stagedDirectory, "a.txt");
  const before = await stat(dest, { bigint: true });
  const proposal = await f.backend.workspace.proposal("root");
  const abort = new AbortController();
  let journalId: string | undefined;
  let failContext = false;
  const { runtime: base } = testRuntime();
  const runtime = { ...base, scope: { ...base.scope, workingCopyId: copy.id },
    policy: stub<typeof base.policy>({ async effective() { return policy(); } }),
    sessions: stub<typeof base.sessions>({ async withReviewReservation(_ids, action) { return action(); },
      async listAgents() { return [{ ...testAgent(), workingCopyId: copy.id }]; } }),
    workspace: { ...f.backend.workspace,
      async currentWorkingCopy(id: string) {
        if (failContext) throw new Error("review context interrupted");
        return f.backend.workspace.currentWorkingCopy(id);
      },
      async applyOrRecover(): Promise<void> { assert.fail("The controller must not reach apply"); },
    },
    journal: { ...f.backend.journal, async recordPending(...args: Parameters<typeof f.backend.journal.recordPending>) {
      const entry = await f.backend.journal.recordPending(...args);
      journalId = entry.id;
      assert.equal((await f.backend.journal.listIncomplete("root"))[0]?.id, journalId);
      if (cancelled) abort.abort(new Error("cancelled after pending"));
      else failContext = true;
      return entry;
    } },
  };
  const p = piFixture();
  const review = registerEditReview(p.pi, runtime);
  t.after(() => review.dispose());
  const outcomes: ReviewMutationOutcome[] = [];
  p.pi.events.on(reviewSignalQuery, request => replyReview(request, abort.signal, outcome => outcomes.push(outcome)));
  await p.command("review", "accept -- a.txt");
  assert.ok(journalId);
  await f.backend.close();
  const reopened = await f.open();
  const incomplete = await reopened.journal.listIncomplete("root");
  if (cancelled) {
    assert.deepEqual(incomplete.map(({ id, status, appliedPaths }) => ({ id, status, appliedPaths })),
      [{ id: journalId, status: "recovery-required", appliedPaths: [] }]);
    assert.deepEqual(outcomes, [{ kind: "recovery-required", journalIds: [journalId] }]);
    assert.match(p.notices.at(-1)!.text, /No new file writes were started.*\/review recovery/);
    assert.match(p.notices.at(-1)!.text, new RegExp(journalId));
  } else {
    assert.deepEqual(incomplete, []);
    assert.deepEqual(outcomes, []);
    assert.match(p.notices.at(-1)!.text, /review context interrupted/);
  }
  assert.equal((await reopened.workspace.proposal("root")).revision, proposal.revision);
  assert.equal((await reopened.recover("root", journalId)).status, cancelled ? "applied" : "rolled-back");
  const after = await stat(dest, { bigint: true });
  assert.deepEqual([after.ino, after.mtimeNs], [before.ino, before.mtimeNs]);
  assert.equal(await readFile(dest, "utf8"), "keep me\n");
  assert.equal(await readFile(mirror, "utf8"), "keep me\n");
});

test("cancellation after journaling releases the reservation and leaves recovery explicit", { timeout: 10000 }, async (t) => {
  const reached = deferred(), release = deferred();
  const f = await concreteScope(t, async ({ point }) => {
    if (point === "before-publish-write") { reached.resolve(); await release.promise; }
  });
  const abort = new AbortController();
  const review = createEditReviewController(f.runtime, { signal: abort.signal });
  t.after(() => review.dispose());
  await writeFile(join(f.stagedChild, "status"), "child draft\n");
  const scope = await review.scope();
  const mutation = review.applyScope(scope, scope.proposal.changes.map(({ id }) => ({ changeId: id, scope: { kind: "whole" } })), "accept", () => true);
  await Promise.race([reached.promise, mutation.then(() => assert.fail("publication missed the gate"))]);
  const resume = f.other.createRun(f.child);
  abort.abort();
  release.resolve();
  await assert.rejects(mutation, { name: "AbortError" });
  await resume;
  assert.equal((await f.backend.journal.listIncomplete(f.child))[0]?.status, "recovery-required");
  assert.equal(await readFile(join(f.staged, "status"), "utf8"), "status\nkeep\nlast\n");
});

test("status shows only scoped origins; skip publishes root-only disjoint edits and leaves descendant work staged", async (t) => {
  const f = await concreteScope(t);
  const command = (args: string) => f.p.command("review", args, { ...f.p.ctx, mode: "rpc" });
  const start = () => f.p.emit("agent_start", { type: "agent_start" });
  const finish = async () => {
    await f.p.emit("agent_before_settle", beforeSettle());
    await f.p.emit("agent_settled", { type: "agent_settled", aborted: false });
  };
  await writeFile(join(f.stagedChild, "status"), "child draft\n");
  await writeFile(join(f.staged, "another file"), "older root draft\n");
  await command("status -- status");
  assert.equal(f.p.notices.at(-1)!.text, `M main:"status" · Subagent 1`);
  await command("skip");
  await start();
  await writeFile(join(f.staged, "new"), "eligible\n");
  await finish();
  assert.equal(await readFile(join(f.source, "new"), "utf8"), "eligible\n");
  assert.equal(await readFile(join(f.source, "status"), "utf8"), "status\nkeep\nlast\n");
  assert.equal(await readFile(join(f.source, "another file"), "utf8"), "another file\nkeep\nlast\n");
  await start();
  await writeFile(join(f.staged, "status"), "overlapping root draft\n");
  await finish();
  assert.match(f.p.notices.at(-1)!.text, /descendant proposal overlaps/);
  assert.equal(await readFile(join(f.source, "status"), "utf8"), "status\nkeep\nlast\n");
  assert.equal((await f.backend.workspace.proposal(f.child)).changes.length, 1);
  assert.equal(f.review.mode, "skip");
});

test("review grammar preserves spaces and reserved paths", () => {
  assert.deepEqual(parseReview(" status "), { action: "status" });
  assert.deepEqual(parseReview("  -- status"), { action: "preview", path: "status" });
  assert.deepEqual(parseReview("accept -- a  b "), { action: "accept", path: "a  b " });
  assert.deepEqual(parseReview("status notes.txt"), { action: "preview", path: "status notes.txt" });
});

test("status classifies proposal changes only; exact accept and staged-only reject in non-TUI", async (t) => {
  const { source, staged, p, command, backend } = await sandbox(t);
  await writeFile(join(source, "unrelated user file"), "dirty\n");
  await writeFile(join(staged, "new file"), "new\n");
  await writeFile(join(staged, "status"), "proposal\nkeep\nlast\n");
  await rename(join(staged, "old name"), join(staged, "new name"));
  await rm(join(staged, "delete me"));
  await command("status");
  const text = p.notices.at(-1)!.text;
  assert.match(text, /A main:"new file"/);
  assert.match(text, /M main:"status"/);
  assert.match(text, /D main:"delete me"/);
  assert.match(text, /R main:"old name" -> main:"new name"/);
  assert.doesNotMatch(text, /Metadata|unrelated|@@/);
  await command("-- status");
  assert.match(p.notices.at(-1)!.text, /\+proposal/);
  assert.equal(p.dialogs.length, 0);
  await command("accept -- status", true);
  assert.match(p.notices.at(-1)!.text, /Applied/);
  assert.equal(await readFile(join(source, "status"), "utf8"), "proposal\nkeep\nlast\n");
  await command("reject");
  assert.equal((await backend.workspace.proposal("root")).changes.length, 3);
  await command("reject", true);
  assert.match(p.notices.at(-1)!.text, /Discarded/);
  assert.equal((await backend.workspace.proposal("root")).changes.length, 0);
  assert.equal(await readFile(join(source, "status"), "utf8"), "proposal\nkeep\nlast\n");
  assert.equal(await readFile(join(source, "unrelated user file"), "utf8"), "dirty\n");
  await assert.rejects(readFile(join(source, "new name")), { code: "ENOENT" });
});

for (const action of ["accept", "reject"]) {
  test(`${action} confirmation becomes stale even when the changed proposal is outside the selected file`, async (t) => {
    const { staged, source, p, backend } = await sandbox(t);
    await writeFile(join(staged, "status"), "draft\n");
    const ctx = { ...p.ctx, mode: "rpc" as const, ui: { ...p.ctx.ui, async confirm() {
      await writeFile(join(staged, "another file"), "changed during confirmation\n");
      return true;
    } } };
    await p.command("review", `${action} -- status`, ctx);
    assert.match(p.notices.at(-1)!.text, /snapshot changed/);
    assert.equal(await readFile(join(staged, "status"), "utf8"), "draft\n");
    assert.equal(await readFile(join(source, "status"), "utf8"), "status\nkeep\nlast\n");
    assert.equal((await backend.journal.listIncomplete("root")).length, 0);
  });
}

test("skip only publishes new disjoint task paths, stays enabled after overlap, and stops on /review on", async (t) => {
  const { staged, source, p, command, review } = await sandbox(t);
  const start = () => p.emit("agent_start", { type: "agent_start" });
  const finish = async () => {
    await p.emit("agent_before_settle", beforeSettle());
    await p.emit("agent_settled", { type: "agent_settled", aborted: false });
  };
  await writeFile(join(staged, "status"), "older proposal\n");
  await start();
  await command("skip");
  await writeFile(join(staged, "in-flight"), "not eligible\n");
  await finish();
  await assert.rejects(readFile(join(source, "in-flight")), { code: "ENOENT" });
  await start();
  await writeFile(join(staged, "eligible"), "new proposal\n");
  await finish();
  assert.equal(await readFile(join(source, "eligible"), "utf8"), "new proposal\n");
  assert.equal(await readFile(join(source, "status"), "utf8"), "status\nkeep\nlast\n");
  await start();
  await writeFile(join(staged, "status"), "overlap\n");
  await writeFile(join(staged, "blocked"), "new but ineligible\n");
  await finish();
  assert.match(p.notices.at(-1)!.text, /overlapped older pending/);
  await assert.rejects(readFile(join(source, "blocked")), { code: "ENOENT" });
  assert.equal(review.mode, "skip");
  await command("on");
  await start();
  await writeFile(join(staged, "disabled"), "stays staged\n");
  await finish();
  await assert.rejects(readFile(join(source, "disabled")), { code: "ENOENT" });
});

test("undo is authoritative across controller recreation and preserves disjoint later changes and pending paths", async (t) => {
  const { staged, source, command, runtime, backend } = await sandbox(t);
  await writeFile(join(staged, "another file"), "FIRST\nkeep\nlast\n");
  await command("accept -- another file", true);
  await writeFile(join(staged, "status"), "SECOND\nkeep\nlast\n");
  await command("accept -- status", true);
  await writeFile(join(staged, "new pending"), "pending\n");
  await writeFile(join(source, "status"), "SECOND\nkeep\nUSER\n");
  const p = piFixture();
  const reopened = registerEditReview(p.pi, runtime);
  t.after(() => reopened.dispose());
  p.confirms.push(true);
  await p.command("review", "undo");
  assert.match(p.notices.at(-1)!.text, /Undo committed/);
  assert.equal(await readFile(join(source, "status"), "utf8"), "status\nkeep\nUSER\n");
  assert.equal(await readFile(join(source, "another file"), "utf8"), "FIRST\nkeep\nlast\n");
  assert.equal((await backend.workspace.proposal("root")).changes[0]!.after[0]!.file.path, "new pending");
  await p.command("review", "undo");
  assert.match(p.notices.at(-1)!.text, /No latest publication/);
});

test("partial staged rejection requires explicit forward recovery and never writes publish paths", async (t) => {
  let fail = true;
  const { staged, source, p, command, backend } = await sandbox(t, async ({ point, index }) => {
    if (fail && point === "after-stage-exchange" && index === 0) throw new Error("injected rejection interruption");
  });
  await writeFile(join(staged, "status"), "one\n");
  await writeFile(join(staged, "another file"), "two\n");
  await command("reject", true);
  assert.match(p.notices.at(-1)!.text, /interruption/);
  const [pending] = await backend.journal.listIncomplete("root");
  assert.equal(pending?.plan.kind, "reject");
  assert.equal(pending?.status, "recovery-required");
  await command("accept", true);
  assert.match(p.notices.at(-1)!.text, /publication blocked/i);
  fail = false;
  await command("recovery", true);
  assert.match(p.notices.at(-1)!.text, /Recovery committed/);
  assert.equal((await backend.workspace.proposal("root")).changes.length, 0);
  assert.equal(await backend.journal.latestAppliedPublication!("root"), undefined);
  assert.equal(await readFile(join(source, "status"), "utf8"), "status\nkeep\nlast\n");
  assert.equal(await readFile(join(source, "another file"), "utf8"), "another file\nkeep\nlast\n");
});

test("owned descendant proposals remain attributed and cross one staging boundary per confirmed accept", async (t) => {
  const { staged, source, p, command, backend, agents, policyFor } = await sandbox(t);
  const child = await backend.workspace.createChildCopy("child", await backend.workspace.snapshotPermittedState("root"), await policyFor("child"));
  const leaf = await backend.workspace.createChildCopy("leaf", await backend.workspace.snapshotPermittedState("child"), await policyFor("leaf"));
  agents.set("child", { ...testAgent(), id: "child", parentId: "root", level: 2, workingCopyId: child.id });
  agents.set("leaf", { ...testAgent(), id: "leaf", parentId: "child", level: 3, workingCopyId: leaf.id });
  await writeFile(join(leaf.roots[0]!.stagedDirectory, "status"), "leaf proposal\n");
  await command("status");
  assert.match(p.notices.at(-1)!.text, /M main:"status" · Subagent 1/);
  agents.set("leaf", { ...agents.get("leaf")!, status: "running", activeRunId: "active" });
  await writeFile(join(staged, "another file"), "root draft\n");
  await command("accept -- another file");
  assert.match(p.notices.at(-1)!.text, /Wait for active descendants/);
  agents.set("leaf", { ...testAgent(), id: "leaf", parentId: "child", level: 3, workingCopyId: leaf.id });
  await command("accept -- status", true);
  assert.match(p.notices.at(-1)!.text, /Applied/);
  assert.equal(await readFile(join(child.roots[0]!.stagedDirectory, "status"), "utf8"), "leaf proposal\n");
  assert.equal(await readFile(join(staged, "status"), "utf8"), "status\nkeep\nlast\n");
  assert.equal(await readFile(join(source, "status"), "utf8"), "status\nkeep\nlast\n");
  assert.equal((await backend.workspace.proposal("leaf")).changes.length, 0);
  await command("status -- status");
  assert.match(p.notices.at(-1)!.text, /Subagent 1 via Subagent 2/);
  await command("accept -- status", true);
  await command("status -- status");
  assert.match(p.notices.at(-1)!.text, /This chat via Subagent 1, Subagent 2/);
  assert.equal(await readFile(join(source, "status"), "utf8"), "status\nkeep\nlast\n");
});

test("missing, stale, or ambiguous descendant bindings cannot mutate an otherwise valid root proposal", async (t) => {
  const { staged, source, p, command, agents, backend, policyFor } = await sandbox(t);
  const child = await backend.workspace.createChildCopy("child", await backend.workspace.snapshotPermittedState("root"), await policyFor("child"));
  const record = { ...testAgent(), id: "child", parentId: "root", level: 2 as const, workingCopyId: child.id };
  await writeFile(join(staged, "status"), "root draft\n");
  agents.set("child", { ...record, parentId: "missing" });
  await command("accept");
  assert.match(p.notices.at(-1)!.text, /ownership/);
  agents.set("child", { ...record, workingCopyId: "wrong" });
  await command("accept");
  assert.match(p.notices.at(-1)!.text, /stale copy/);
  agents.set("child", record); agents.set("duplicate", record);
  await command("reject");
  assert.match(p.notices.at(-1)!.text, /ambiguous/);
  assert.equal(p.dialogs.length, 0);
  assert.equal(await readFile(join(source, "status"), "utf8"), "status\nkeep\nlast\n");
  assert.equal(await readFile(join(staged, "status"), "utf8"), "root draft\n");
});

test("undo rejects changed targets during the dialog and overlapping pending drafts", async (t) => {
  const { staged, source, p, command } = await sandbox(t);
  await writeFile(join(staged, "status"), "PUBLISHED\nkeep\nlast\n");
  await command("accept -- status", true);
  const ctx = { ...p.ctx, mode: "rpc" as const, ui: { ...p.ctx.ui, async confirm() {
    await writeFile(join(source, "status"), "PUBLISHED\nkeep\nDIRTY\n");
    return true;
  } } };
  await p.command("review", "undo", ctx);
  assert.match(p.notices.at(-1)!.text, /targets changed/);
  assert.equal(await readFile(join(source, "status"), "utf8"), "PUBLISHED\nkeep\nDIRTY\n");
  await writeFile(join(staged, "status"), "PENDING\nkeep\nlast\n");
  await command("undo");
  assert.match(p.notices.at(-1)!.text, /conflict|overlaps unapplied/i);
  assert.equal(await readFile(join(staged, "status"), "utf8"), "PENDING\nkeep\nlast\n");
});
