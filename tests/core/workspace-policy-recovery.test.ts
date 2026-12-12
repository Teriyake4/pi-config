import { createWorkspaceServices } from "../../core/workspace/service.ts";
import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { mkdir, readFile, rename, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import type { TestContext } from "node:test";
import type { PolicySnapshot } from "../../core/policy/index.ts";
import { openAtomicJsonStore } from "../../core/store/index.ts";
import type { JsonObject } from "../../core/types.ts";
import { file, policy, staged, wholePlan, workspaceFixture } from "./workspace-fixtures.ts";

const rotated = (revision = "reinstalled-after-deny-fence"): PolicySnapshot => ({ ...policy(), revision, parentCeilingRevision: "new-incidental-parent-pointer" });

async function pendingFixture(t: TestContext, overrides: Parameters<typeof workspaceFixture>[2] = {}) {
  const f = await workspaceFixture(t, { "a.txt": "a\n", "b.txt": "b\n" }, overrides);
  const copy = await f.create();
  await staged(f.backend, "a.txt", "A\n"); await staged(f.backend, "b.txt", "B\n");
  const pending = await f.backend.journal.recordPending(await wholePlan(f.backend));
  return { ...f, copy, pending };
}

function recoveryWorker(t: TestContext, project: string, journalId: string, point: string) {
  const child = fork(fileURLToPath(new URL("./workspace-policy-worker.ts", import.meta.url)), [project, journalId, rotated().revision, point], { execArgv: ["--experimental-strip-types"], stdio: ["ignore", "pipe", "pipe", "ipc"] });
  let output = "";
  child.stdout!.on("data", (bytes: Buffer) => { output += bytes.toString(); }); child.stderr!.on("data", (bytes: Buffer) => { output += bytes.toString(); });
  const exited = new Promise<NodeJS.Signals | null>((resolve, reject) => { child.once("exit", (_code, signal) => resolve(signal)); child.once("error", reject); });
  const ready = Promise.race([
    new Promise<void>((resolve, reject) => child.once("message", (value) => { if (typeof value === "object" && value !== null && "ready" in value && value.ready === true) resolve(); else reject(new Error("Unexpected recovery worker message")); })),
    exited.then(() => { throw new Error(`Recovery worker exited before checkpoint: ${output}`); }),
    new Promise<never>((_resolve, reject) => { const timer = setTimeout(() => reject(new Error(`Recovery checkpoint timed out: ${output}`)), 10000); timer.unref(); }),
  ]);
  t.after(async () => { if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL"); await exited; });
  return { child, ready, exited };
}

test("workspace policy recovery: explicit reopen reauthorizes an equivalent final profile and unblocks later publication", async (t) => {
  const f = await pendingFixture(t);
  f.policies.set("root", { ...policy(), revision: "temporary-deny-fence", toolIds: [], read: [], write: [] });
  f.policies.set("root", rotated());
  await f.backend.close(); const reopened = await f.open();
  assert.equal(await readFile(join(f.source, "a.txt"), "utf8"), "a\n", "reopen never replays a pending journal automatically");
  const applied = await reopened.recover("root", f.pending.id);
  assert.equal(applied.status, "applied"); assert.equal(applied.plan.policyRevision, policy().revision, "original plan and native intents stay immutable");
  assert.deepEqual(applied.plan, f.pending.plan);
  const authorizations = applied.policyReauthorizations!; assert.equal(authorizations.length, 1);
  assert.equal(authorizations[0]!.previous[0]!.revision, policy().revision);
  assert.equal(authorizations[0]!.revisions[0]!.revision, rotated().revision);
  assert.ok(authorizations[0]!.preflightFingerprint); assert.ok(authorizations[0]!.semanticFingerprint);
  assert.equal(await readFile(join(f.source, "b.txt"), "utf8"), "B\n");
  assert.deepEqual(await reopened.journal.listIncomplete("root"), []);
  assert.equal((await reopened.recover("root", f.pending.id)).policyReauthorizations!.length, 1);
  await writeFile(join(f.copy.roots[0]!.stagedDirectory, "a.txt"), "NEXT\n");
  await reopened.publish(await wholePlan(reopened));
  assert.equal(await readFile(join(f.source, "a.txt"), "utf8"), "NEXT\n");
});

test("receipt-only recovery rejects changed confirmation and new hard denies before any file is replaced", async (t) => {
  const f = await pendingFixture(t, { receiptRecoveryOwner: "root" });
  const stale = { ...f.pending, plan: { ...f.pending.plan, policyRevision: "wrong" } };
  await assert.rejects(f.backend.recoverFromReceipt!(stale), /journal or owner changed/);
  await f.backend.close();
  const denied = await createWorkspaceServices({ ...f.options,
    sandboxSettings: { denyPatterns: ["b.txt"], warnings: [], allowSSHAgentSocket: false } });
  try {
    await assert.rejects(denied.recoverFromReceipt!(f.pending), /protected|deny/i);
    assert.equal(await readFile(join(f.source, "a.txt"), "utf8"), "a\n");
    assert.equal(await readFile(join(f.source, "b.txt"), "utf8"), "b\n");
    assert.equal((await denied.journal.listIncomplete("root"))[0]!.policyReauthorizations, undefined);
  } finally { await denied.close(); }
});

test("workspace policy recovery: lower-level apply and baseline commit never implicitly rebind a changed revision", async (t) => {
  const f = await pendingFixture(t); f.policies.set("root", rotated());
  await assert.rejects(f.backend.workspace.applyOrRecover(f.pending), /policy revision changed/);
  assert.equal((await f.backend.journal.listIncomplete("root"))[0]!.policyReauthorizations, undefined);
  assert.equal(await readFile(join(f.source, "a.txt"), "utf8"), "a\n");
  const done = await f.backend.recover("root", f.pending.id); assert.equal(done.policyReauthorizations!.length, 1);
  await writeFile(join(f.copy.roots[0]!.stagedDirectory, "a.txt"), "SECOND\n");
  const next = await f.backend.journal.recordPending(await wholePlan(f.backend));
  await f.backend.workspace.applyOrRecover(next);
  f.policies.set("root", rotated("another-install"));
  await assert.rejects(f.backend.journal.commitAndUpdateReviewBaseline("root", next.id, { rebaseStagedDraft: false }), /Policy changed/);
  assert.equal((await f.backend.journal.listIncomplete("root"))[0]!.policyReauthorizations, undefined);
});

const changedPolicies: readonly [string, (base: PolicySnapshot) => PolicySnapshot][] = [
  ["deny selected writes", (base) => ({ ...base, write: [] })],
  ["deny selected reads", (base) => ({ ...base, read: [] })],
  ["tighten an unrelated path", (base) => ({ ...base, write: [...base.write, { rootId: "main", relativePrefix: "unselected", effect: "deny" }] })],
  ["widen to another root", (base) => ({ ...base, write: [...base.write, { rootId: "new-root", relativePrefix: "", effect: "allow" }] })],
  ["add a tool", (base) => ({ ...base, toolIds: [...base.toolIds, "new-tool"] })],
  ["remove a tool", (base) => ({ ...base, toolIds: base.toolIds.filter((id) => id !== "bash") })],
  ["change command permission", (base) => ({ ...base, command: "deny" })],
  ["enable network", (base) => ({ ...base, commandNetwork: "approved" })],
];
for (const [name, mutate] of changedPolicies) {
  test(`workspace policy recovery: ${name} is not equivalent and cannot reauthorize or replace anything`, async (t) => {
    const f = await pendingFixture(t); f.policies.set("root", mutate(rotated()));
    const reopened = await f.open();
    await assert.rejects(reopened.recover("root", f.pending.id), /not semantically equivalent/);
    const pending = (await reopened.journal.listIncomplete("root"))[0]!;
    assert.equal(pending.policyReauthorizations, undefined); assert.deepEqual(pending.appliedPaths, []);
    assert.equal(await readFile(join(f.source, "a.txt"), "utf8"), "a\n"); assert.equal(await readFile(join(f.source, "b.txt"), "utf8"), "b\n");
  });
}

test("workspace policy recovery: canonical rule/tool order and redundant equal-effect rules preserve exact permissions", async (t) => {
  const f = await pendingFixture(t);
  const base = rotated();
  f.policies.set("root", { ...base, profileId: "same-capabilities-new-label", toolIds: [...base.toolIds].reverse(),
    read: [...base.read].reverse().concat({ rootId: "main", relativePrefix: "nested", effect: "allow" }),
    write: [...base.write, ...base.write, { rootId: "unknown-denied-root", relativePrefix: "", effect: "deny" as const }].reverse(),
  });
  assert.equal((await f.backend.recover("root", f.pending.id)).status, "applied");
});

test("workspace policy recovery: revision flips after final file preflight deny replacement and retain verified progress", async (t) => {
  let flip = true;
  const f = await pendingFixture(t, { async fault(context) {
    if (flip && context.point === "after-publish-preflight" && context.index === 1) { flip = false; f.policies.set("root", rotated("changed-mid-recovery")); }
  } });
  f.policies.set("root", rotated());
  await assert.rejects(f.backend.recover("root", f.pending.id), /Policy changed immediately/);
  const pending = (await f.backend.journal.listIncomplete("root"))[0]!;
  assert.deepEqual(pending.appliedPaths, [file("a.txt")]); assert.equal(pending.policyReauthorizations!.length, 1);
  assert.equal(pending.policyReauthorizations![0]!.revisions[0]!.revision, rotated().revision);
  assert.equal(await readFile(join(f.source, "a.txt"), "utf8"), "A\n"); assert.equal(await readFile(join(f.source, "b.txt"), "utf8"), "b\n");
  const applied = await f.backend.recover("root", pending.id); assert.equal(applied.policyReauthorizations!.length, 2);
});

test("workspace policy recovery: a revision flip after stage replacement blocks baseline metadata commit", async (t) => {
  let flip = true;
  const f = await workspaceFixture(t, { "a.txt": "a\n" }, { async fault(context) {
    if (flip && context.point === "after-stage-rebase") { flip = false; f.policies.set("root", rotated("changed-before-baseline")); }
  } });
  await f.create(); await staged(f.backend, "a.txt", "A\n"); await writeFile(join(f.source, "a.txt"), "a\neditor\n");
  const pending = await f.backend.journal.recordPending(await wholePlan(f.backend)); f.policies.set("root", rotated());
  await assert.rejects(f.backend.recover("root", pending.id), /Policy changed before baseline/);
  assert.equal((await f.backend.journal.listIncomplete("root"))[0]!.status, "recovery-required");
  const applied = await f.backend.recover("root", pending.id); assert.equal(applied.policyReauthorizations!.length, 2);
  assert.equal((await f.backend.workspace.proposal("root")).changes.length, 0);
});

for (const target of ["publish-root", "staged-content", "publish-content", "desired-without-native-evidence"] as const) {
  test(`workspace policy recovery: changed ${target} rejects before durable reauthorization or any remaining file write`, async (t) => {
    const f = await pendingFixture(t); f.policies.set("root", rotated());
    if (target === "publish-root") { await rename(f.source, join(f.project, "moved-source")); await mkdir(f.source); await writeFile(join(f.source, "a.txt"), "a\n"); await writeFile(join(f.source, "b.txt"), "b\n"); }
    if (target === "staged-content") await writeFile(join(f.copy.roots[0]!.stagedDirectory, "b.txt"), "different draft\n");
    if (target === "publish-content") await writeFile(join(f.source, "b.txt"), "editor data\n");
    if (target === "desired-without-native-evidence") await writeFile(join(f.source, "b.txt"), "B\n");
    await assert.rejects(f.backend.recover("root", f.pending.id), /inode changed|content changed|outgoing evidence/);
    assert.equal((await f.backend.journal.listIncomplete("root"))[0]!.policyReauthorizations, undefined);
    assert.equal(await readFile(join(f.source, "a.txt"), "utf8"), "a\n");
  });
}

test("workspace policy recovery: legacy journals without semantic receipt fail closed even on the same revision", async (t) => {
  const f = await pendingFixture(t); await f.backend.close();
  const store = await openAtomicJsonStore<JsonObject>({ projectDirectory: f.project, directory: join(f.backend.privateDirectory, "workspace"), name: "workspace.json", initialValue: {} });
  await store.transaction((draft) => { const journals = draft.journals as Record<string, JsonObject>; delete journals[f.pending.id]!.policyReceipt; });
  await store.close(); const reopened = await f.open();
  await assert.rejects(reopened.recover("root", f.pending.id), /Legacy\/unknown journal/);
  assert.equal(await readFile(join(f.source, "a.txt"), "utf8"), "a\n");
});

for (const caller of ["explicit recovery", "overlapping publication"] as const) {
  for (const damage of ["unknown model", "null model", "missing receipt"] as const) {
    test(`${caller} cannot roll back a stale Keep with a ${damage}`, async t => {
      const f = await workspaceFixture(t, { "a.txt": "a\n", "b.txt": "b\n" }, { sparseLiveRoots: true });
      const copy = await f.backend.workspace.createRootCopy("root", [{ id: "main", workspaceId: "workspace", publishDirectory: f.source, publishTargetId: "files" }], policy(), "live");
      await staged(f.backend, "a.txt", "A\n");
      const pending = await f.backend.journal.recordPending(await wholePlan(f.backend));
      await f.backend.workspace.applyOrRecover(pending);
      let overlappingPlan;
      if (caller === "overlapping publication") {
        await f.create("publisher");
        await staged(f.backend, "b.txt", "would publish\n", "publisher");
        overlappingPlan = await wholePlan(f.backend, "publisher");
      }
      const leaf = join(f.source, "a.txt");
      await writeFile(leaf, "editor save\n");
      const before = await stat(leaf, { bigint: true });
      await f.backend.close();
      const store = await openAtomicJsonStore<JsonObject>({ projectDirectory: f.project, directory: join(f.backend.privateDirectory, "workspace"), name: "workspace.json", initialValue: {} });
      try {
        await store.transaction(draft => {
          const entry = (draft.journals as Record<string, JsonObject>)[pending.id]!;
          if (damage === "missing receipt") delete entry.policyReceipt;
          else (entry.policyReceipt as JsonObject).ruleModel = damage === "unknown model" ? "future-exact-v2" : null;
        });
      } finally { await store.close(); }
      const reopened = await f.open();
      const invalid = damage === "missing receipt" ? /no supported policy receipt/ : /unsupported journal policy rule model/i;
      if (overlappingPlan) {
        await assert.rejects(reopened.publish(overlappingPlan), /requires recovery in the owning session/);
        assert.deepEqual(await reopened.journal.listIncomplete("publisher"), []);
      } else await assert.rejects(reopened.recover("root", pending.id), invalid);
      await reopened.close();
      const [saved] = await (await f.open()).journal.listIncomplete("root");
      assert.equal(saved?.id, pending.id);
      assert.equal(saved.status, overlappingPlan ? "pending" : "recovery-required");
      if (!overlappingPlan) assert.match(saved.recoveryReason ?? "", invalid);
      assert.deepEqual(saved.appliedPaths, [file("a.txt")]);
      assert.equal(saved.policyReauthorizations, undefined);
      const after = await stat(leaf, { bigint: true });
      assert.deepEqual([after.ino, after.mtimeNs], [before.ino, before.mtimeNs]);
      assert.equal(await readFile(leaf, "utf8"), "editor save\n");
      assert.equal(await readFile(join(f.source, "b.txt"), "utf8"), "b\n");
      assert.equal(await readFile(join(copy.roots[0]!.stagedDirectory, "a.txt"), "utf8"), "A\n");
    });
  }
}

test("cancelled abandonment of a fresh stale Keep leaves its journal incomplete", async t => {
  const controller = new AbortController();
  let cancelOnStagedRead = false;
  const f = await workspaceFixture(t, { "a.txt": "a\n" }, { sparseLiveRoots: true,
    async checkPermission({ area, operation }) {
      if (cancelOnStagedRead && area === "staged" && operation === "read") controller.abort();
    },
  });
  const copy = await f.backend.workspace.createRootCopy("root", [{ id: "main", workspaceId: "workspace", publishDirectory: f.source, publishTargetId: "files" }], policy(), "live");
  await staged(f.backend, "a.txt", "A\n");
  const pending = await f.backend.journal.recordPending(await wholePlan(f.backend));
  const leaf = join(f.source, "a.txt");
  await writeFile(leaf, "editor save\n");
  const editor = await stat(leaf, { bigint: true });
  cancelOnStagedRead = true;
  await assert.rejects(f.backend.workspace.applyOrRecover(pending, { signal: controller.signal }), /Live destination identity changed/);
  assert.equal(controller.signal.aborted, true);
  const [saved] = await f.backend.journal.listIncomplete("root");
  assert.equal(saved?.id, pending.id);
  assert.equal(saved.status, "recovery-required");
  assert.deepEqual(saved.appliedPaths, []);
  assert.equal((await stat(leaf, { bigint: true })).ino, editor.ino);
  assert.equal(await readFile(leaf, "utf8"), "editor save\n");
  assert.equal(await readFile(join(copy.roots[0]!.stagedDirectory, "a.txt"), "utf8"), "A\n");
  cancelOnStagedRead = false;
  assert.equal((await f.backend.recover("root", pending.id)).status, "rolled-back");
});

for (const progressed of [false, true]) {
  test(`overlapping publication ${progressed ? "leaves a progressed stale Keep to its owner" : "does not roll back an untouched Keep after cancellation"}`, async t => {
    const controller = new AbortController();
    const reason = new Error("cancelled overlapping publication");
    let cancelOnStagedRead = false;
    const f = await workspaceFixture(t, { "a.txt": "a\n", "b.txt": "b\n" }, { sparseLiveRoots: true,
      async checkPermission({ agentId, area, operation }) {
        if (cancelOnStagedRead && agentId === "root" && area === "staged" && operation === "read") controller.abort(reason);
      },
    });
    const copy = await f.backend.workspace.createRootCopy("root", [{ id: "main", workspaceId: "workspace", publishDirectory: f.source, publishTargetId: "files" }], policy(), "live");
    await staged(f.backend, "a.txt", "A\n");
    const pending = await f.backend.journal.recordPending(await wholePlan(f.backend));
    if (progressed) await f.backend.workspace.applyOrRecover(pending);
    await f.create("publisher");
    await staged(f.backend, "b.txt", "would publish\n", "publisher");
    const overlappingPlan = await wholePlan(f.backend, "publisher");
    const leaf = join(f.source, "a.txt");
    await writeFile(leaf, "editor save\n");
    const before = await stat(leaf, { bigint: true });
    await f.backend.close();
    const reopened = await f.open();
    if (progressed) {
      await assert.rejects(reopened.publish(overlappingPlan), /requires recovery in the owning session/);
    } else {
      cancelOnStagedRead = true;
      await assert.rejects(reopened.journal.recordPending(overlappingPlan, controller.signal), error => error === reason);
      cancelOnStagedRead = false;
    }
    const [saved] = await reopened.journal.listIncomplete("root");
    assert.equal(saved?.id, pending.id);
    assert.equal(saved.status, "pending");
    assert.deepEqual(saved.appliedPaths, progressed ? [file("a.txt")] : []);
    assert.deepEqual(await reopened.journal.listIncomplete("publisher"), []);
    assert.equal((await reopened.recover("root", pending.id)).status, "rolled-back");
    const after = await stat(leaf, { bigint: true });
    assert.deepEqual([after.ino, after.mtimeNs], [before.ino, before.mtimeNs]);
    assert.equal(await readFile(leaf, "utf8"), "editor save\n");
    assert.equal(await readFile(join(f.source, "b.txt"), "utf8"), "b\n");
    assert.equal(await readFile(join(copy.roots[0]!.stagedDirectory, "a.txt"), "utf8"), "A\n");
  });
}

for (const route of ["original installed policy", "receipt-only policy", "rotated installed policy", "rotated policy on stale Keep",
  "overlapping publish", "rotation during staged check", "rotation at exchange fence", "original revisions at exchange fence", "cancellation at exchange fence", "equivalent modern rollback"] as const) {
  test(`Darwin policy recovery: ${route}`, { skip: process.platform !== "darwin" }, async t => {
    const live = route !== "original installed policy" && route !== "receipt-only policy" && route !== "rotated installed policy";
    const cancelled = route === "cancellation at exchange fence";
    const controller = new AbortController();
    const cancelReason = new Error("cancelled before rollback exchange");
    const fenced = cancelled || route === "rotation at exchange fence" || route === "original revisions at exchange fence" || route === "equivalent modern rollback";
    let duringStagedRead: (() => void) | undefined;
    let fenceCalls = 0;
    let revisionAtFence!: () => string;
    let rotate!: () => void;
    const f = await workspaceFixture(t, { "a.txt": "a\n", "b.txt": "b\n", "docs/Note.txt": "unrelated\n" }, {
      receiptRecoveryOwner: "root", sparseLiveRoots: live,
      async checkPermission({ agentId, area, operation }) {
        if (agentId === "root" && area === "staged" && operation === "read" && duringStagedRead) {
          await Promise.resolve();
          duringStagedRead();
          duringStagedRead = undefined;
        }
      },
      ...(fenced ? { async withCurrentPolicyRevisions(expected, exchange) {
        fenceCalls++;
        await Promise.resolve();
        if (route === "rotation at exchange fence") rotate();
        if (cancelled && fenceCalls === 1) controller.abort(cancelReason);
        assert.equal(expected[0]?.agentId, "root");
        assert.equal(expected[0]?.revision, "original-installed");
        if (expected[0]?.revision !== revisionAtFence()) throw new Error("Installed policy revision changed before admission.");
        exchange();
      } } : {}),
    });
    const base = policy();
    const alias = "docs/note.txt";
    const installed: PolicySnapshot = { ...base, revision: "original-installed", write: [...base.write,
      { rootId: "main", relativePrefix: "docs", effect: "deny" },
      { rootId: "main", relativePrefix: "docs/Note.txt", effect: "allow" },
      { rootId: "main", relativePrefix: alias, effect: "deny" },
    ] };
    rotate = () => { f.policies.set("root", { ...installed, revision: "rotated-installed" }); };
    revisionAtFence = () => f.policies.get("root")!.revision;
    const copy = live ? await f.backend.workspace.createRootCopy("root", [{ id: "main", workspaceId: "workspace", publishDirectory: f.source, publishTargetId: "files" }], base, "live") : await f.create();
    await staged(f.backend, "a.txt", "A\n");
    f.policies.set("root", installed);
    const pending = await f.backend.journal.recordPending(await wholePlan(f.backend));
    let overlappingPlan;
    if (route === "overlapping publish") {
      await f.create("publisher");
      await staged(f.backend, "b.txt", "would publish\n", "publisher");
      overlappingPlan = await wholePlan(f.backend, "publisher");
    }
    if (live) {
      await f.backend.workspace.applyOrRecover(pending);
      await writeFile(join(f.source, "a.txt"), "editor save\n");
    }
    const leaf = join(f.source, "a.txt");
    const before = await stat(leaf, { bigint: true });
    await f.backend.close();
    const store = await openAtomicJsonStore<JsonObject>({ projectDirectory: f.project, directory: join(f.backend.privateDirectory, "workspace"), name: "workspace.json", initialValue: {} });
    try {
      await store.transaction(draft => {
        const receipt = (draft.journals as Record<string, JsonObject>)[pending.id]!.policyReceipt as JsonObject;
        assert.equal(receipt.ruleModel, "darwin-exact-v1", "new receipts must declare the rule model");
        const { permissions } = (receipt.scopes as { permissions: { write: { relativePrefix: string }[] } }[])[0]!;
        assert.ok(permissions.write.some(rule => rule.relativePrefix === alias), "the new receipt preserves lexically redundant alias restrictions");
        if (route === "equivalent modern rollback") return;
        // Recreate the exact legacy lexical projection: the deny at docs/note.txt
        // was removed because docs already denied that spelling, not docs/Note.txt.
        permissions.write = permissions.write.filter(rule => rule.relativePrefix !== alias);
        delete receipt.ruleModel;
      });
    } finally { await store.close(); }
    if (route.startsWith("rotated") || route === "overlapping publish" || route === "equivalent modern rollback") rotate();
    if (route === "rotation during staged check") duringStagedRead = rotate;
    const reopened = await f.open();
    if (route === "original installed policy") {
      const applied = await reopened.recover("root", pending.id);
      assert.equal(applied.status, "applied");
      assert.equal(applied.policyReauthorizations, undefined);
      assert.deepEqual(await reopened.journal.listIncomplete("root"), []);
    } else if (route === "original revisions at exchange fence" || route === "equivalent modern rollback") {
      const rolledBack = await reopened.recover("root", pending.id);
      assert.equal(rolledBack.status, "rolled-back");
      assert.deepEqual(rolledBack.appliedPaths, [file("a.txt")]);
      assert.equal(rolledBack.policyReauthorizations, undefined);
      assert.deepEqual(await reopened.journal.listIncomplete("root"), []);
    } else if (cancelled) {
      await assert.rejects(reopened.recover("root", pending.id, { signal: controller.signal }), error => error === cancelReason);
      const [saved] = await reopened.journal.listIncomplete("root");
      assert.equal(saved?.status, "recovery-required");
      assert.deepEqual(saved.appliedPaths, [file("a.txt")]);
      assert.equal((await reopened.recover("root", pending.id)).status, "rolled-back");
    } else if (overlappingPlan) {
      await assert.rejects(reopened.publish(overlappingPlan), new RegExp(`requires recovery in the owning session: ${pending.id}`));
      assert.equal((await reopened.journal.listIncomplete("root"))[0]?.id, pending.id);
      assert.deepEqual(await reopened.journal.listIncomplete("publisher"), []);
      assert.equal(await readFile(join(f.source, "b.txt"), "utf8"), "b\n");
    } else {
      const expected = route === "receipt-only policy" ? /may omit alias restrictions.*cannot authorize receipt-only recovery/ : /requires the original installed policy revisions/;
      const recovery = route === "receipt-only policy" ? reopened.recoverFromReceipt!(pending) : reopened.recover("root", pending.id);
      await assert.rejects(recovery, expected);
      await reopened.close();
      const [saved] = await (await f.open()).journal.listIncomplete("root");
      assert.equal(saved?.status, "recovery-required");
      assert.match(saved?.recoveryReason ?? "", expected);
      assert.deepEqual(saved?.appliedPaths, live ? [file("a.txt")] : []);
      assert.equal(saved?.policyReauthorizations, undefined);
    }
    assert.equal(fenceCalls, cancelled ? 2 : route === "rotation at exchange fence" || route === "original revisions at exchange fence" ? 1 : 0);
    if (route === "rotation during staged check") assert.equal(duringStagedRead, undefined);
    assert.equal(await readFile(leaf, "utf8"), route === "original installed policy" ? "A\n" : live ? "editor save\n" : "a\n");
    if (live) {
      const after = await stat(leaf, { bigint: true });
      assert.deepEqual([after.ino, after.mtimeNs], [before.ino, before.mtimeNs]);
      assert.equal(await readFile(join(copy.roots[0]!.stagedDirectory, "a.txt"), "utf8"), "A\n");
    }
    assert.equal(await readFile(join(f.source, "docs/Note.txt"), "utf8"), "unrelated\n");
  });
}

test("workspace policy recovery: child merge explicitly reauthorizes both child and parent equivalent installed revisions", async (t) => {
  const f = await workspaceFixture(t, { "a.txt": "a\n" }); const parent = await f.create();
  const child = await f.backend.workspace.createChildCopy("child", await f.backend.workspace.snapshotPermittedState("root"), policy("child"));
  await staged(f.backend, "a.txt", "child bytes\n", "child");
  const pending = await f.backend.journal.recordPending(await wholePlan(f.backend, "child", "child-merge"));
  f.policies.set("root", rotated()); f.policies.set("child", { ...policy("child"), revision: "child-reinstalled" });
  const applied = await f.backend.recover("child", pending.id);
  assert.deepEqual(applied.policyReauthorizations![0]!.revisions.map(({ agentId, copyId }) => [agentId, copyId]), [["child", child.id], ["root", parent.id]]);
  assert.equal((await f.backend.workspace.readAllowedFile("root", file("a.txt"), { maxBytes: 100 })).text, "child bytes\n");
  assert.equal(await readFile(join(f.source, "a.txt"), "utf8"), "a\n");
});

test("workspace policy recovery: a child's equivalent profile cannot bypass a tightened parent staging policy", async (t) => {
  const f = await workspaceFixture(t, { "a.txt": "a\n" }); await f.create();
  await f.backend.workspace.createChildCopy("child", await f.backend.workspace.snapshotPermittedState("root"), policy("child"));
  await staged(f.backend, "a.txt", "child bytes\n", "child");
  const pending = await f.backend.journal.recordPending(await wholePlan(f.backend, "child", "child-merge"));
  f.policies.set("root", { ...rotated(), write: [] }); f.policies.set("child", { ...policy("child"), revision: "child-reinstalled" });
  await assert.rejects(f.backend.recover("child", pending.id), /not semantically equivalent/);
  assert.equal((await f.backend.journal.listIncomplete("child"))[0]!.policyReauthorizations, undefined);
  assert.equal((await f.backend.workspace.readAllowedFile("root", file("a.txt"), { maxBytes: 100 })).text, "a\n");
});

for (const point of ["after-policy-reauthorization", "after-publish-exchange", "after-stage-exchange"]) {
  test(`workspace policy recovery SIGKILL: ${point} resumes durable authorization/native outgoing evidence after reopen`, { timeout: 20000 }, async (t) => {
    const f = await workspaceFixture(t, { "a.txt": "a\n" }); await f.create(); await staged(f.backend, "a.txt", "A\n");
    if (point === "after-stage-exchange") await writeFile(join(f.source, "a.txt"), "a\neditor\n");
    const pending = await f.backend.journal.recordPending(await wholePlan(f.backend)); await f.backend.close();
    const running = recoveryWorker(t, f.project, pending.id, point); await running.ready;
    running.child.kill("SIGKILL"); assert.equal(await running.exited, "SIGKILL");
    f.policies.set("root", rotated()); const reopened = await f.open();
    const recorded = (await reopened.journal.listIncomplete("root"))[0]!;
    assert.equal(recorded.policyReauthorizations!.length, 1, "equivalent-policy authorization was durable before the checkpoint");
    if (point === "after-policy-reauthorization") assert.equal(await readFile(join(f.source, "a.txt"), "utf8"), "a\n");
    const applied = await reopened.recover("root", pending.id); assert.equal(applied.policyReauthorizations!.length, 1);
    assert.equal(await readFile(join(f.source, "a.txt"), "utf8"), point === "after-stage-exchange" ? "A\neditor\n" : "A\n");
    assert.equal((await reopened.workspace.proposal("root")).changes.length, 0);
  });
}
