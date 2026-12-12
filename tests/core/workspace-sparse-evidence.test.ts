import assert from "node:assert/strict";
import { mkdir, readFile, readdir, rename, rmdir, stat, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import test, { type TestContext } from "node:test";
import { inspectMutationEvidence, mutateFile } from "../../core/store/mutations.ts";
import type { WorkspaceServicesOptions } from "../../core/workspace/service.ts";
import { policy, staged, whole, workspaceFixture } from "./workspace-fixtures.ts";

async function sparseFixture(t: TestContext, fault: WorkspaceServicesOptions["fault"], files: Record<string, string> = { "base/original.txt": "before\n" }) {
  const f = await workspaceFixture(t, files, { sparseLiveRoots: true, ...(fault ? { fault } : {}) });
  const ws = f.backend.workspace;
  const copy = await ws.createRootCopy("root", [{ id: "main", workspaceId: "workspace", publishDirectory: f.source, publishTargetId: "files" }], policy(), "live");
  return { ...f, ws, mirror: copy.roots[0]!.stagedDirectory, operations: join(f.backend.privateDirectory, "native-operations") };
}

test("sparse direct commit and restart require a stage exchange, not just matching mirror content", async t => {
  const path = "base/original.txt";
  let mirrorFile: string;
  const f = await sparseFixture(t, async ({ point, file }) => {
    if (point === "after-progress" && file.path === path) await writeFile(mirrorFile, "after\n", { mode: 0o644 });
  });
  await staged(f.backend, "base/sibling.txt", "sibling\n");
  mirrorFile = join(f.mirror, path);
  await assert.rejects(staged(f.backend, path, "after\n"), /Sparse staged rebase has no verified exchange evidence/);
  const [pending] = await f.backend.journal.listIncomplete("root");
  assert.equal(pending?.status, "recovery-required");
  await assert.rejects(stat(join(f.operations, `${pending.id}-stage-0`)), { code: "ENOENT" });
  assert.equal(await readFile(join(f.source, path), "utf8"), "after\n");
  assert.equal(await readFile(mirrorFile, "utf8"), "after\n");
  await f.backend.close();
  const reopened = await f.open();
  await assert.rejects(reopened.recover("root", pending.id), /Sparse staged rebase has no verified exchange evidence/);
  assert.deepEqual((await reopened.workspace.proposal("root")).changes.map(change => change.after[0]!.file.path), ["base/sibling.txt"]);
});

for (const replace of [false, true]) test(`sparse stage restart ${replace ? "refuses a new inode with identical content" : "recognizes an exchange before its matched receipt"}`, async t => {
  const path = "base/original.txt";
  let stop = false;
  const f = await sparseFixture(t, async ({ point }) => {
    if (stop && point === "after-stage-exchange") { stop = false; throw new Error("interrupted stage exchange"); }
  });
  await staged(f.backend, path, "first\n");
  stop = true;
  await assert.rejects(staged(f.backend, path, "after\n"), /interrupted stage exchange/);
  const [pending] = await f.backend.journal.listIncomplete("root");
  assert.ok(pending);
  const receipt = join(f.operations, `${pending.id}-stage-0`);
  await assert.rejects(stat(join(receipt, "matched.json")), { code: "ENOENT" });
  assert.equal(await readFile(join(receipt, "slot"), "utf8"), "first\n");
  await f.backend.close();
  const mirrorFile = join(f.mirror, path);
  if (replace) {
    await rename(mirrorFile, join(f.project, "original-stage-candidate"));
    await writeFile(mirrorFile, "after\n", { mode: 0o644 });
  }
  const reopened = await f.open();
  if (replace) {
    await assert.rejects(reopened.recover("root", pending.id), /Installed staged destination identity changed/);
    assert.equal((await reopened.journal.listIncomplete("root"))[0]?.status, "recovery-required");
  } else {
    assert.equal((await reopened.recover("root", pending.id)).status, "applied");
  }
  assert.equal(await readFile(mirrorFile, "utf8"), "after\n");
  assert.equal(await readFile(join(receipt, "slot"), "utf8"), "first\n");
});

for (const loss of ["direct lost slot", "restart lost manifest", "restart replaced slot", "restart replaced parent"] as const) test(`parked sparse Reject refuses ${loss} and resumes with intact evidence`, async t => {
  const path = "base/new/nested/added.txt";
  const direct = loss === "direct lost slot";
  const replacedParent = loss === "restart replaced parent";
  let displaced: string;
  let witness: string;
  let operations: string;
  let parentInode: bigint;
  const f = await sparseFixture(t, async ({ point, journalId, index }) => {
    if (point !== "after-directory-park" || index !== 1 || witness) return;
    if (replacedParent) {
      for (const name of await readdir(operations)) {
        const donor = join(operations, name);
        if (name.startsWith("live-parent-") && (await stat(donor, { bigint: true })).ino === parentInode) witness = donor;
      }
      assert.ok(witness!);
    } else {
      const receipt = join(operations, `${journalId}-publish-0`);
      witness = join(receipt, loss === "restart lost manifest" ? "manifest.json" : "slot");
    }
    if (direct) await rename(witness, displaced);
    else throw new Error("interrupted directory park");
  });
  operations = f.operations;
  displaced = join(f.project, "displaced-receipt");
  await staged(f.backend, path, "addition\n");
  parentInode = (await stat(join(f.source, "base/new/nested"), { bigint: true })).ino;
  const proposal = await f.ws.proposal("root");
  const plan = await f.ws.prepareLiveDecision!("root", proposal.revision, [], whole(proposal));
  await assert.rejects(f.backend.publish(plan), direct ? /Parked sparse publication has no verified exchange evidence/ : /interrupted directory park/);
  const [pending] = await f.backend.journal.listIncomplete("root");
  assert.ok(pending);
  await assert.rejects(stat(join(f.source, "base/new")), { code: "ENOENT" });
  await f.backend.close();
  if (!direct) {
    await rename(witness!, displaced);
    if (loss === "restart replaced slot") await writeFile(witness!, "addition\n", { mode: 0o644 });
    if (replacedParent) await mkdir(witness!, { mode: 0o700 });
  }
  const reopened = await f.open();
  await assert.rejects(reopened.recover("root", pending.id), replacedParent ? /Uncertain parked directory/ : /Parked sparse publication has no verified exchange evidence/);
  assert.equal((await reopened.journal.listIncomplete("root"))[0]?.status, "recovery-required");
  assert.equal((await reopened.workspace.proposal("root")).changes.length, 1);
  if (replacedParent) await rmdir(witness!);
  await rename(displaced, witness!);
  assert.equal((await reopened.recover("root", pending.id)).status, "applied");
  assert.equal((await reopened.workspace.proposal("root")).changes.length, 0);
  await assert.rejects(stat(join(f.source, "base/new")), { code: "ENOENT" });
});

for (const route of ["apply", "commit", "restart"] as const) {
  for (const area of ["publish", "stage"] as const) {
    test(`${route} refuses a prepared ${area} receipt on an unchanged live row before replaying an earlier changed row`, async t => {
      const kept = "base/original.txt", mixed = "base/aaa.txt";
      const original = "first\nspacer one\nspacer two\nspacer three\nspacer four\nlast\n";
      const partial = original.replace("first", "FIRST");
      const draft = partial.replace("last", "LAST");
      const f = await sparseFixture(t, undefined, { [kept]: "before\n", [mixed]: original });
      await staged(f.backend, kept, "kept\n");
      await staged(f.backend, mixed, draft);
      const proposal = await f.ws.proposal("root");
      const mixedChange = proposal.changes.find(change => change.after[0]!.file.path === mixed)!;
      assert.equal(mixedChange.hunks.length, 2);
      const hunk = (i: number) => ({ changeId: mixedChange.id, scope: { kind: "hunks" as const, hunkIds: [mixedChange.hunks[i]!.id] } });
      const decision = await f.ws.prepareLiveDecision!("root", proposal.revision,
        [hunk(0), ...whole(proposal).filter(item => item.changeId !== mixedChange.id)], [hunk(1)]);
      const plan = route === "restart" ? await f.ws.prepareLiveDecisionUndo!("root", (await f.backend.publish(decision)).id) : decision;
      assert.deepEqual(plan.writes.map(({ file }) => file.path), [mixed, kept]);
      const pending = await f.backend.journal.recordPending(plan);
      if (route === "commit") await f.ws.applyOrRecover(pending);

      const liveFile = join(f.source, kept), mirrorFile = join(f.mirror, kept);
      const [live, mirror] = await Promise.all([stat(liveFile, { bigint: true }), stat(mirrorFile, { bigint: true })]);
      const bytes = Buffer.from("kept\n"), mode = 0o644;
      const operationId = `${pending.id}-${area}-1`;
      const options = { privateDirectory: f.operations, operationId, bytes, mode,
        root: area === "publish" ? dirname(liveFile) : f.mirror,
        path: area === "publish" ? basename(liveFile) : kept,
        expected: { kind: "file" as const, bytes, mode, ...(area === "publish" ? { identity: { dev: String(live.dev), ino: String(live.ino) } } : {}) } };
      const receipt = join(f.operations, operationId);
      await assert.rejects(mutateFile({ ...options, async beforeReplace() { throw new Error("stop at preparation"); } }), /stop at preparation/);
      assert.equal(inspectMutationEvidence(receipt, options), "prepared");
      if (route === "restart") await f.backend.close();
      const backend = route === "restart" ? await f.open() : f.backend;
      const run = route === "apply" ? () => backend.workspace.applyOrRecover(pending) : route === "commit" ?
        () => backend.journal.commitAndUpdateReviewBaseline("root", pending.id, { rebaseStagedDraft: false }) :
        () => backend.recover("root", pending.id);
      await assert.rejects(run, /Unexpected native mutation evidence for unchanged live row/);
      assert.equal((await stat(liveFile, { bigint: true })).ino, live.ino);
      assert.equal((await stat(mirrorFile, { bigint: true })).ino, mirror.ino);
      assert.equal(inspectMutationEvidence(receipt, options), "prepared");
      assert.equal(await readFile(join(f.mirror, mixed), "utf8"), route === "restart" ? partial : draft);
      assert.equal(await readFile(join(f.source, mixed), "utf8"), route === "apply" ? draft : partial);
      const [saved] = await backend.journal.listIncomplete("root");
      assert.equal(saved?.status, "recovery-required");
      assert.deepEqual(saved.appliedPaths, route === "commit" ? plan.writes.map(({ file }) => file) : []);
    });
  }
}

test("sparse mixed Keep and Reject recheck the unchanged mirror after parking", async t => {
  const kept = "base/original.txt";
  const rejected = "base/new/nested/added.txt";
  let mirrorFile: string;
  const f = await sparseFixture(t, async ({ point, index }) => {
    if (point === "after-directory-park" && index === 1) await writeFile(mirrorFile, "changed during park\n", { mode: 0o644 });
  });
  mirrorFile = join(f.mirror, kept);
  await staged(f.backend, kept, "kept\n");
  await staged(f.backend, rejected, "addition\n");
  const proposal = await f.ws.proposal("root");
  const rejectId = proposal.changes.find(change => change.after[0]!.file.path === rejected)!.id;
  const selection = whole(proposal);
  const plan = await f.ws.prepareLiveDecision!("root", proposal.revision,
    selection.filter(item => item.changeId !== rejectId), selection.filter(item => item.changeId === rejectId));
  await assert.rejects(f.backend.publish(plan), /staged.*changed/i);
  const [pending] = await f.backend.journal.listIncomplete("root");
  assert.equal(pending?.status, "recovery-required");
  assert.equal((await f.ws.proposal("root")).revision, proposal.revision);
  assert.equal(await readFile(join(f.source, kept), "utf8"), "kept\n");
  assert.equal(await readFile(mirrorFile, "utf8"), "changed during park\n");
  await assert.rejects(stat(join(f.source, rejected)), { code: "ENOENT" });
  await writeFile(mirrorFile, "kept\n", { mode: 0o644 });
  await f.backend.close();
  const reopened = await f.open();
  assert.equal((await reopened.recover("root", pending.id)).status, "applied");
  assert.deepEqual((await reopened.workspace.proposal("root")).changes, []);
});
