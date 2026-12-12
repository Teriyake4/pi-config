import assert from "node:assert/strict";
import { readFile, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { createEditReviewController } from "../../../extensions/edit-review/controller.ts";
import { policy, staged, workspaceFixture } from "../../core/workspace-fixtures.ts";
import type { ChangeSelection, PublishTransaction } from "../../../core/workspace/index.ts";
import { testPolicy } from "../../helpers/runtime.ts";
import { deferred, fixture, image, textChange } from "./fixture.ts";

const oneHunk: ChangeSelection = [{ changeId: "text", scope: { kind: "hunks", hunkIds: ["text-h1"] } }];
const safeBoundary = { aborted: false, isSafe: () => true };

async function concreteLiveController(t: Parameters<typeof workspaceFixture>[0]) {
  const { backend, source } = await workspaceFixture(t, { "a.txt": "one\nkeep\nthree\n" });
  const copy = await backend.workspace.createRootCopy("root", [{ id: "main", workspaceId: "workspace", publishDirectory: source, publishTargetId: "user-files" }], policy(), "live");
  const f = fixture();
  f.agents.set("root", { ...f.agents.get("root")!, workingCopyId: copy.id });
  const controller = createEditReviewController({ ...f.runtime, scope: { ...f.runtime.scope, workingCopyId: copy.id }, workspace: backend.workspace, journal: backend.journal });
  t.after(() => controller.dispose());
  await staged(backend, "a.txt", "ONE\nkeep\nTHREE\n");
  return { backend, controller, path: join(source, "a.txt"), agents: f.agents };
}

test("controller live decision accepts scoped mixed hunks, reports one journal, and undoes it", async t => {
  const { controller, path } = await concreteLiveController(t);
  const scope = await controller.scope("a.txt");
  const [change] = scope.proposal.changes;
  const hunk = (i: number): ChangeSelection => [{ changeId: change!.id, scope: { kind: "hunks", hunkIds: [change!.hunks[i]!.id] } }];
  const reported: string[] = [];
  const [id] = await controller.applyLiveDecision(scope, hunk(0), hunk(1), () => true, undefined, result => reported.push(...result.journalIds));
  assert.deepEqual(reported, [id]);
  assert.equal(await readFile(path, "utf8"), "ONE\nkeep\nthree\n");
  await assert.rejects(controller.applyLiveDecision(scope, hunk(0), [], () => true), /current|changed/);
  assert.ok(await controller.undoLiveDecision(() => true));
  assert.equal(await readFile(path, "utf8"), "ONE\nkeep\nTHREE\n");
  assert.equal(await controller.undoLiveDecision(() => true), undefined);
});

test("controller confirmed mixed-origin rejection keeps descendant operations staged", async t => {
  const { backend, controller, path, agents } = await concreteLiveController(t);
  const root = agents.get("root")!;
  const base = await backend.workspace.snapshotPermittedState("root");
  const child = await backend.workspace.createChildCopy("child", base, policy("child"));
  agents.set("child", { ...root, id: "child", parentId: "root", level: 2, workingCopyId: child.id });
  await staged(backend, "child.txt", "child draft\n", "child");
  const scope = await controller.scope();
  const selection: ChangeSelection = scope.proposal.changes.map(change => ({ changeId: change.id, scope: { kind: "whole" } }));
  await assert.rejects(controller.applyLiveDecision(scope, [], selection, () => true), /owned live change/);
  assert.equal((await controller.applyScope(scope, selection, "reject", () => true)).length, 2);
  assert.equal(await readFile(path, "utf8"), "one\nkeep\nthree\n");
  assert.equal((await backend.workspace.proposal("child")).changes.length, 0);
  assert.ok(await controller.undoLiveDecision(() => true));
  assert.equal(await readFile(path, "utf8"), "ONE\nkeep\nTHREE\n");
  assert.equal((await backend.workspace.proposal("child")).changes.length, 0);
});

test("controller uses the opened live snippet snapshot and refuses an overlapping later save", async t => {
  const { controller, path } = await concreteLiveController(t);
  const scope = await controller.scope();
  const change = scope.proposal.changes[0]!;
  const { id } = change.hunks[0]!;
  await assert.rejects(controller.saveLiveHunk(scope, change.id, id, "changed\n", () => true), /Open/);
  assert.equal(await controller.readLiveHunk(scope, change.id, id, () => true), "ONE\n");
  const before = await stat(path);
  assert.equal(await controller.saveLiveHunk(scope, change.id, id, "ONE\n", () => true), undefined);
  assert.equal((await stat(path)).ino, before.ino);
  await writeFile(path, "manual\nkeep\nTHREE\n");
  await assert.rejects(controller.saveLiveHunk(scope, change.id, id, "changed\n", () => true), /while the editor was open/);
  assert.equal(await readFile(path, "utf8"), "manual\nkeep\nTHREE\n");
});

for (const kind of ["directory", "git"] as const) {
  test(`controller ${kind}: selected hunk DTO uses locked preflight, pending/apply/commit; undo rebases`, async () => {
    const f = fixture(kind);
    const controller = createEditReviewController(f.runtime);
    await controller.refresh();
    controller.select(oneHunk);
    assert.equal(await controller.accept(), "journal-1");
    assert.deepEqual(f.prepared.map((item) => [item.selection, item.kind, item.locked]), [
      [oneHunk, "accept", false], [oneHunk, "accept", true],
    ]);
    assert.deepEqual(f.log.filter((line) => /^(lock:|prepare:|pending|apply:|progress:|commit:|unlock:)/.test(line)), [
      "prepare:accept:routing", "lock:user-files", "prepare:accept:locked", "pending", "apply:journal-1", "progress:journal-1", "commit:journal-1", "unlock:user-files",
    ]);
    assert.deepEqual(f.commits, [{ agentId: "root", journalId: "journal-1", rebaseStagedDraft: false }]);
    assert.equal(controller.snapshot().stale, true);
    assert.deepEqual(controller.knownJournalIds(), ["journal-1"]);
    assert.equal(await controller.undo("journal-1"), "journal-2");
    assert.deepEqual(f.commits[1], { agentId: "root", journalId: "journal-2", rebaseStagedDraft: true });
    assert.equal(f.transactions.get("journal-2")!.plan.undoOf, "journal-1");
    assert.deepEqual(controller.knownJournalIds(), ["journal-2", "journal-1"]);
    controller.dispose();
  });
}

test("controller: snapshots/selections are detached, refresh replaces selection and displays provider's remaining draft", async () => {
  const f = fixture();
  const controller = createEditReviewController(f.runtime);
  const snapshot = await controller.refresh();
  Object.assign(snapshot.proposal, { revision: "tampered" });
  const selection = structuredClone(oneHunk);
  controller.select(selection);
  Object.assign(selection[0]!, { changeId: "tampered" });
  assert.equal(controller.snapshot().proposal.revision, "rev-1");
  assert.deepEqual(controller.snapshot().selection, oneHunk);
  const remaining = { ...textChange(), hunks: [textChange().hunks[1]!] };
  f.proposals.set("root", { ...f.proposals.get("root")!, revision: "rev-2", baselineRevision: "base-2", changes: [remaining] });
  assert.equal(controller.snapshot().proposal.changes.length, 5);
  const refreshed = await controller.refresh();
  assert.equal(refreshed.proposal.changes[0]!.hunks.length, 1);
  assert.equal(refreshed.proposal.baselineRevision, "base-2");
  assert.deepEqual(refreshed.selection, []);
});

test("controller: invalid selections fail locally, binaries/renames/additions/deletions can be selected whole", async () => {
  const f = fixture();
  const controller = createEditReviewController(f.runtime);
  await assert.rejects(controller.accept(), /Open \/review/);
  await controller.refresh();
  await assert.rejects(controller.accept(), /Select at least one/);
  for (const selection of [
    [{ changeId: "missing", scope: { kind: "whole" } }],
    [oneHunk[0]!, oneHunk[0]!],
    [{ changeId: "text", scope: { kind: "hunks", hunkIds: [] } }],
    [{ changeId: "text", scope: { kind: "hunks", hunkIds: ["missing"] } }],
    [{ changeId: "text", scope: { kind: "hunks", hunkIds: ["text-h1", "text-h1"] } }],
    [{ changeId: "binary", scope: { kind: "hunks", hunkIds: ["h1"] } }],
    [{ changeId: "rename", scope: { kind: "hunks", hunkIds: ["h1"] } }],
  ] satisfies ChangeSelection[]) assert.throws(() => controller.select(selection), /selection|whole change/);
  controller.selectAll();
  assert.equal(controller.snapshot().selection.length, 5);
  await controller.accept();
  const plan = f.transactions.get("journal-1")!.plan;
  assert.ok(plan.writes.some((write) => write.file.path === "old.txt" && write.version.kind === "absent"));
  assert.ok(plan.writes.some((write) => write.file.path === "new.txt" && write.version.kind === "file"));
});

test("controller: workspace/policy events stale only the matching agent and force explicit refresh", async () => {
  const f = fixture();
  const controller = createEditReviewController(f.runtime);
  await controller.refresh(); controller.selectAll();
  f.channel.publish("workspace.changed", { agentId: "other", copyId: "other-copy", revision: "r" });
  assert.equal(controller.snapshot().stale, false);
  f.channel.publish("workspace.changed", { agentId: "root", copyId: "root-copy", revision: "r" });
  await assert.rejects(controller.accept(), /stale/);
  assert.equal(f.transactions.size, 0);
  await controller.refresh(); controller.select(oneHunk);
  f.channel.publish("policy.changed", testPolicy());
  await assert.rejects(controller.accept(), /stale/);
  assert.equal(f.log.includes("pending"), false);
});

for (const revision of ["revision", "baselineRevision", "copyId"] as const) {
  test(`controller: missed event still rejects changed ${revision} under publish lock`, async () => {
    const f = fixture();
    const controller = createEditReviewController(f.runtime);
    await controller.refresh(); controller.selectAll();
    f.hooks.lock = () => { f.proposals.set("root", { ...f.proposals.get("root")!, [revision]: "different" }); };
    await assert.rejects(controller.accept(), /stale/);
    assert.equal(f.transactions.size, 0);
    assert.ok(f.log.includes("lock:user-files"));
  });
}

test("controller: events during refresh or preflight are not swallowed by a new snapshot", async () => {
  const f = fixture();
  const controller = createEditReviewController(f.runtime);
  f.hooks.proposal = () => { f.channel.publish("workspace.changed", { agentId: "root", copyId: "root-copy", revision: "r" }); };
  assert.equal((await controller.refresh()).stale, true);
  delete f.hooks.proposal;
  await controller.refresh(); controller.selectAll();
  f.hooks.prepare = () => { f.channel.publish("policy.changed", testPolicy()); };
  await assert.rejects(controller.accept(), /stale/);
  assert.equal(f.log.includes("pending"), false);
});

for (const point of ["prepare", "pending", "apply", "commit"] as const) {
  test(`controller: ${point} failure is surfaced, never auto-retried, and only durable failures need recovery`, async () => {
    const f = fixture();
    const controller = createEditReviewController(f.runtime);
    await controller.refresh(); controller.selectAll(); controller.setMode("skip");
    f.hooks[point] = () => { throw new Error(`injected ${point} failure`); };
    await assert.rejects(controller.accept(), new RegExp(`injected ${point}`));
    assert.equal(controller.mode, "skip");
    assert.equal(f.commits.length, 0);
    const state = await controller.recovery();
    assert.equal(!!state.uncertainty, point !== "prepare");
    assert.equal(state.transactions.length, point === "apply" || point === "commit" ? 1 : 0);
    if (state.transactions.length) {
      assert.equal(state.transactions[0]!.status, "recovery-required");
      assert.ok(f.log.indexOf("recovery:journal-1") < f.log.indexOf("unlock:user-files"));
    }
    const before = f.log.filter((line) => line === "pending" || line.startsWith("apply:")).length;
    await controller.checkStartup();
    await controller.taskStarted(); controller.taskBeforeSettle("completed");
    if (point === "prepare") await controller.taskSettled(safeBoundary);
    else await assert.rejects(controller.taskSettled(safeBoundary), /could not verify the run-start/);
    assert.equal(f.log.filter((line) => line === "pending" || line.startsWith("apply:")).length, before);
    if (point !== "prepare") {
      await controller.refresh(); controller.selectAll();
      await assert.rejects(controller.accept(), /blocked/);
    }
  });
}

test("controller: partial progress stays durable; explicit injected recovery completes the same journal without a new pending plan", async () => {
  const f = fixture();
  const controller = createEditReviewController(f.runtime, f.ports);
  await controller.refresh(); controller.selectAll();
  f.hooks.apply = async () => {
    await f.runtime.journal.recordProgress("journal-1", [image("a.txt", "ONE").file]);
    throw new Error("second replacement failed");
  };
  await assert.rejects(controller.accept(), /second replacement/);
  assert.equal((await controller.checkStartup()).transactions[0]!.appliedPaths.length, 1);
  assert.equal(f.log.filter((line) => line.startsWith("apply:")).length, 1);
  delete f.hooks.apply;
  await assert.rejects(controller.recoverTransaction("other-id"), /Recovery state changed/);
  assert.equal(f.log.filter((line) => line.startsWith("recover-port:")).length, 0);
  assert.deepEqual(await controller.recoverTransaction("journal-1"), { id: "journal-1", status: "applied" });
  assert.equal(f.log.filter((line) => line === "pending").length, 1);
  assert.equal((await controller.recovery()).transactions.length, 0);
  assert.equal((await controller.recovery()).uncertainty, undefined);
  assert.equal(controller.mode, "review");
});

test("controller: missing recovery port is explicit; failed injected recovery remains blocked without another automatic attempt", async () => {
  const f = fixture();
  const first = createEditReviewController(f.runtime);
  await first.refresh(); first.selectAll();
  f.hooks.apply = () => { throw new Error("partial failure"); };
  await assert.rejects(first.accept());
  await assert.rejects(first.recoverTransaction("journal-1"), /Recovery is not wired/);
  const reopened = createEditReviewController(f.runtime, f.ports);
  f.hooks.recover = () => { throw new Error("overlapping editor change"); };
  await assert.rejects(reopened.recoverTransaction("journal-1"), /overlapping/);
  await reopened.checkStartup();
  assert.equal(f.log.filter((line) => line.startsWith("recover-port:")).length, 1);
  assert.equal((await reopened.recovery()).transactions.length, 1);
});

test("controller: uncertain recordPending failure requires explicit recheck even when no journal ID was returned", async () => {
  const f = fixture();
  const controller = createEditReviewController(f.runtime);
  await controller.refresh(); controller.selectAll();
  f.hooks.pending = () => { throw new Error("journal unavailable; commit outcome unknown"); };
  await assert.rejects(controller.accept());
  assert.ok((await controller.recovery()).uncertainty);
  assert.ok((await controller.checkStartup()).uncertainty);
  assert.equal((await controller.recovery("root", true)).uncertainty, undefined);
  delete f.hooks.pending;
  await controller.refresh(); controller.select(oneHunk);
  assert.equal(await controller.accept(), "journal-1");
});

test("controller: undo delegates reverse-patch conflicts/permissions without creating a journal", async () => {
  const f = fixture();
  const controller = createEditReviewController(f.runtime);
  await assert.rejects(controller.undo(""), /Choose an applied/);
  await assert.rejects(controller.undo("unknown"), /not an owned/);
  await controller.refresh(); controller.selectAll(); await controller.accept();
  f.hooks.prepare = () => { throw new Error("reverse patch overlaps editor change"); };
  await assert.rejects(controller.undo("journal-1"), /overlaps/);
  assert.equal(f.transactions.size, 1);
  assert.equal(f.commits.length, 1);
});

test("controller: same-controller double acceptance fails busy; independent controllers serialize and recheck baseline", async () => {
  const f = fixture();
  const a = createEditReviewController(f.runtime);
  const b = createEditReviewController(f.runtime);
  await a.refresh(); a.selectAll(); await b.refresh(); b.selectAll();
  const entered = deferred(); const release = deferred();
  f.hooks.lock = async () => { entered.resolve(); await release.promise; };
  f.hooks.commit = () => { f.proposals.set("root", { ...f.proposals.get("root")!, baselineRevision: "new-base" }); };
  const first = a.accept(); await entered.promise;
  await assert.rejects(a.accept(), /already in progress/);
  const second = assert.rejects(b.accept(), /stale/);
  release.resolve(); await first; await second;
  assert.equal(f.log.filter((line) => line === "pending").length, 1);
});

test("controller: parent checks idle child ownership and merges with child-merge; cannot publish a running/sibling child", async () => {
  const f = fixture(); f.addAgent("child", "root"); f.addAgent("sibling", "other");
  const controller = createEditReviewController(f.runtime);
  await assert.rejects(controller.refresh("sibling"), /ownership|owned descendant/);
  await controller.refresh("child"); controller.select(oneHunk, "child");
  assert.equal(await controller.accept("child"), "journal-1");
  assert.equal(f.transactions.get("journal-1")!.plan.kind, "child-merge");
  assert.ok(f.log.includes("lock:parent-stage"));
  await controller.undo("journal-1", "child");
  f.agents.set("child", { ...f.agents.get("child")!, status: "running" });
  await assert.rejects(controller.refresh("child"), /owned idle child/);
  const child = createEditReviewController({ ...f.runtime, scope: { ...f.runtime.scope, agentId: "child", parentId: "root", workingCopyId: "child-copy" } });
  assert.throws(() => child.setMode("skip"), /parent review/);
  await child.refresh(); child.selectAll();
  await assert.rejects(child.accept(), /parent must accept/);
});

test("controller: opaque aggregate target stays core-owned and is revalidated inside its lock", async () => {
  const f = fixture();
  const prepare = f.runtime.workspace.preparePublish;
  const runtime = { ...f.runtime, workspace: { ...f.runtime.workspace, async preparePublish(...args: Parameters<typeof prepare>) {
    return { ...await prepare(...args), targetId: "opaque:multi-root-target" };
  } } };
  const controller = createEditReviewController(runtime);
  await controller.refresh(); controller.selectAll();
  await controller.accept();
  assert.ok(f.log.includes("lock:opaque:multi-root-target"));
});

test("controller: mismatched plans/transactions fail closed before apply", async () => {
  for (const mismatch of ["kind", "target", "transaction"] as const) {
    const f = fixture();
    const prepare = f.runtime.workspace.preparePublish;
    let count = 0;
    const runtime = { ...f.runtime,
      workspace: { ...f.runtime.workspace, async preparePublish(...args: Parameters<typeof prepare>) {
        const plan = await prepare(...args); count++;
        return mismatch === "kind" ? { ...plan, kind: "undo" as const } :
          mismatch === "target" && count === 2 ? { ...plan, targetId: "changed-target" } : plan;
      } },
      journal: { ...f.runtime.journal, async recordPending(plan: Parameters<typeof f.runtime.journal.recordPending>[0]) {
        const transaction = await f.runtime.journal.recordPending(plan);
        return mismatch === "transaction" ? { ...transaction, plan: { ...transaction.plan, kind: "undo" as const } } : transaction;
      } },
    };
    const controller = createEditReviewController(runtime);
    await controller.refresh(); controller.selectAll();
    await assert.rejects(controller.accept(), /mismatched|invalid destination|requested pending/);
    assert.equal(f.log.some((line) => line.startsWith("apply:")), false);
  }
});

test("controller: skip mode starts disabled, arms only new tasks, publishes exactly once at a successful final boundary", async () => {
  const f = fixture();
  const controller = createEditReviewController(f.runtime);
  controller.taskStarted(); controller.setMode("skip");
  controller.taskStarted(); // A retry/continuation is still the task that began in review mode.
  controller.taskBeforeSettle("completed");
  assert.equal(await controller.taskSettled(safeBoundary), undefined);
  assert.equal(f.transactions.size, 0);
  await controller.taskStarted(); f.newTaskEdit(); controller.taskBeforeSettle("completed");
  assert.equal(f.transactions.size, 0, "before-settle is not the publish boundary");
  assert.equal(await controller.taskSettled(safeBoundary), "journal-1");
  assert.equal(f.transactions.get("journal-1")!.plan.kind, "yolo");
  assert.ok(f.prepared.every((item) => item.selection.every((selected) => selected.scope.kind === "whole")));
  assert.equal(await controller.taskSettled(safeBoundary), undefined);
  assert.deepEqual(f.commits, [{ agentId: "root", journalId: "journal-1", rebaseStagedDraft: false }]);
});

for (const reason of ["aborted", "error", "missing-outcome", "pending-input", "mode-changed", "new-task", "empty"] as const) {
  test(`controller: skip mode skips unsafe boundary (${reason})`, async () => {
    const f = fixture();
    const controller = createEditReviewController(f.runtime);
    controller.setMode("skip"); await controller.taskStarted();
    if (reason !== "missing-outcome") controller.taskBeforeSettle(reason === "error" ? "error" : "completed");
    if (reason === "mode-changed") { controller.setMode("review"); controller.setMode("skip"); }
    if (reason !== "empty") f.newTaskEdit();
    if (reason === "new-task") f.hooks.prepare = () => { void controller.taskStarted(); };
    const result = controller.taskSettled({ aborted: reason === "aborted", isSafe: () => reason !== "pending-input" });
    if (reason === "new-task") await assert.rejects(result, /boundary changed|before publication/);
    else assert.equal(await result, undefined);
    assert.equal(f.transactions.size, 0);
  });
}

test("controller: skip mode rechecks idle/queue/mode guard after asynchronous preflight; failure leaves skip enabled", async () => {
  const f = fixture();
  const controller = createEditReviewController(f.runtime);
  controller.setMode("skip"); await controller.taskStarted(); f.newTaskEdit(); controller.taskBeforeSettle("completed");
  let safe = true;
  f.hooks.prepare = () => { safe = false; };
  await assert.rejects(controller.taskSettled({ aborted: false, isSafe: () => safe }), /boundary changed/);
  assert.equal(controller.mode, "skip");
  assert.equal(f.log.includes("pending"), false);
});

test("controller: session switch/shutdown invalidates in-flight work and unsubscribes observers", async () => {
  const f = fixture();
  const controller = createEditReviewController(f.runtime);
  await controller.refresh(); controller.selectAll();
  f.hooks.prepare = () => { controller.resetSession(); };
  await assert.rejects(controller.accept(), /Task\/session|refresh|Open \/review/);
  assert.equal(f.transactions.size, 0);
  let changes = 0;
  controller.subscribe(() => { changes++; }); controller.dispose();
  const afterDispose = changes;
  f.channel.publish("workspace.changed", { agentId: "root", copyId: "root-copy", revision: "r" });
  assert.equal(changes, afterDispose);
  assert.throws(() => controller.snapshot(), /closed/);
  controller.dispose();
});

test("controller: a pre-existing incomplete journal blocks skip mode on reopen without invoking apply", async () => {
  const f = fixture();
  const controller = createEditReviewController(f.runtime);
  await controller.refresh(); controller.selectAll(); await controller.accept();
  const applied = f.transactions.get("journal-1")!;
  f.transactions.set(applied.id, { ...applied, status: "recovery-required" } satisfies PublishTransaction);
  const reopened = createEditReviewController(f.runtime);
  assert.equal((await reopened.checkStartup()).transactions.length, 1);
  reopened.setMode("skip"); await reopened.taskStarted(); reopened.taskBeforeSettle("completed");
  await assert.rejects(reopened.taskSettled(safeBoundary), /could not verify the run-start/);
  assert.equal(reopened.mode, "skip");
  assert.equal(f.log.filter((line) => line.startsWith("apply:")).length, 1);
});
