import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdir, readFile, rename, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import type { OperationRequest } from "../../core/policy/index.ts";
import { openAtomicJsonStore } from "../../core/store/index.ts";
import type { JsonObject } from "../../core/types.ts";
import type { WorkspaceServicesOptions } from "../../core/workspace/service.ts";
import { file, policy, staged, whole, workspaceFixture } from "./workspace-fixtures.ts";

const local = "base/new/nested/leaf.txt";
const outer = "base/new", inner = "base/new/nested";
const inode = async (path: string) => (await stat(path, { bigint: true })).ino;

async function fixture(t: TestContext, options: Partial<WorkspaceServicesOptions> = {}) {
  const f = await workspaceFixture(t, { "base/preexisting": "user\n" }, { sparseLiveRoots: true, ...options });
  const ws = f.backend.workspace;
  const copy = await ws.createRootCopy("root", [{ id: "main", workspaceId: "workspace", publishDirectory: f.source, publishTargetId: "files" }], policy(), "live");
  return { ...f, ws, copy };
}

for (const race of ["ancestor", "absent component"] as const) test(`missing-parent authorization binds the ${race}`, async t => {
  const { backend, source, ws, copy } = await fixture(t);
  const request: OperationRequest = { id: randomUUID(), agentId: "root", operation: "write", toolId: "write",
    target: { kind: "file", file: file(local), area: "staged", copyId: copy.id }, parameters: { content: "agent\n" } };
  const target = await ws.resolveTarget(request, policy());
  const content = await backend.blobs.put("agent\n");
  if (race === "ancestor") {
    await rename(join(source, "base"), join(source, "moved"));
    await mkdir(join(source, "base"));
  } else await mkdir(join(source, outer));
  assert.notEqual((await ws.resolveTarget(request, policy())).fingerprint, target.fingerprint);
  await assert.rejects(ws.writeStaged({ request, target, policyRevision: policy().revision }, { file: file(local), content,
    version: { kind: "file", mode: 0o644, sha256: content.sha256, sizeBytes: content.sizeBytes } }), /stale write authorization/i);
  assert.deepEqual(await backend.journal.listIncomplete("root"), []);
  await assert.rejects(stat(join(source, inner)), { code: "ENOENT" });
});

test("missing parent intents need their own write permission before checkout mutation", async t => {
  const { backend, source, ws } = await fixture(t, { async checkPermission(check) {
    if (check.area === "publish" && check.file.path === inner) throw new Error("new directory is denied");
  } });
  await assert.rejects(staged(backend, local, "agent\n"), /new directory is denied/);
  assert.deepEqual(await backend.journal.listIncomplete("root"), []);
  assert.deepEqual((await ws.proposal("root")).changes, []);
  await assert.rejects(stat(join(source, outer)), { code: "ENOENT" });
});

for (const deniedIndex of [0, 1]) test(`sparse installation rechecks exact directory permission after the hook at index ${deniedIndex}`, async t => {
  const deniedPath = deniedIndex === 0 ? outer : inner;
  let revoked = false;
  const { backend, open, source } = await fixture(t, {
    async checkPermission({ file, area, operation }) {
      if (revoked && file.path === deniedPath && area === "publish" && operation === "write") throw new Error("directory write permission revoked");
    },
    async fault({ point, index }) { if (point === "before-directory-install" && index === deniedIndex) revoked = true; },
  });
  await assert.rejects(staged(backend, local, "agent\n"), /directory write permission revoked/);
  await assert.rejects(stat(join(source, deniedPath)), { code: "ENOENT" });
  const unresolved = await backend.journal.listIncomplete("root");
  assert.equal(unresolved.length, deniedIndex);
  if (deniedIndex === 1) {
    const installed = await inode(join(source, outer));
    await backend.close();
    const next = await open();
    await assert.rejects(next.recover("root", unresolved[0]!.id), /directory write permission revoked/);
    assert.equal(await inode(join(source, outer)), installed);
    await assert.rejects(stat(join(source, deniedPath)), { code: "ENOENT" });
  }
});

test("a checkout occupant before the first install rolls back only the untouched sparse intent", async t => {
  let source: string, id: string;
  const f = await fixture(t, { async fault({ point, journalId }) {
    if (point !== "before-directory-install") return;
    id = journalId;
    await mkdir(join(source, inner), { recursive: true });
    await writeFile(join(source, local), "editor owns this name\n");
  } });
  source = f.source;
  await assert.rejects(staged(f.backend, local, "agent\n"), /missing live parent changed/i);
  assert.equal((await f.backend.recover("root", id!)).status, "rolled-back");
  assert.equal(await readFile(join(source, local), "utf8"), "editor owns this name\n");
  await assert.rejects(stat(join(f.copy.roots[0]!.stagedDirectory, local)), { code: "ENOENT" });
  assert.deepEqual((await f.ws.proposal("root")).changes, []);
});

for (const stopIndex of [0, 1]) test(`restart resumes directory install ${stopIndex} before progress is recorded`, async t => {
  let stopped = false;
  const { backend, open, source, copy } = await fixture(t, { async fault({ point, index }) {
    if (!stopped && point === "after-directory-install" && index === stopIndex) { stopped = true; throw new Error("interrupted directory install"); }
  } });
  await assert.rejects(staged(backend, local, "agent\n"), /interrupted directory install/);
  const [pending] = await backend.journal.listIncomplete("root");
  assert.equal(pending?.status, "recovery-required");
  const { value } = JSON.parse(await readFile(join(backend.privateDirectory, "workspace", "workspace.json"), "utf8"));
  const entry = value.journals[pending!.id];
  assert.deepEqual(entry.missingParent, { ancestor: "base", identity: { dev: String((await stat(join(source, "base"), { bigint: true })).dev), ino: String(await inode(join(source, "base"))) }, components: ["new", "nested"] });
  assert.equal(entry.installedDirectories?.length ?? 0, stopIndex);
  assert.equal(entry.directories.length, 2);
  assert.deepEqual(entry.directories[1].parent, entry.directories[0].identity);
  assert.deepEqual(entry.liveParents, [entry.directories[1].identity]);
  await assert.rejects(stat(join(source, local)), { code: "ENOENT" });
  await backend.close();
  const next = await open();
  assert.equal((await next.recover("root", pending!.id)).status, "applied");
  for (const intent of entry.directories) assert.equal(String(await inode(join(source, intent.file.path))), intent.identity.ino);
  assert.equal(await readFile(join(source, local), "utf8"), "agent\n");
  assert.equal(await readFile(join(copy.roots[0]!.stagedDirectory, local), "utf8"), "agent\n");
});

test("SIGKILL between directory rename and progress leaves a recoverable pending exact write", { timeout: 15000 }, async t => {
  const { backend, open, project, source } = await fixture(t);
  await backend.close();
  const child = fork(new URL("./workspace-sparse-missing-parents-worker.ts", import.meta.url), [project, local], {
    execArgv: ["--experimental-strip-types"], stdio: ["ignore", "ignore", "inherit", "ipc"],
  });
  const exited = once(child, "exit");
  t.after(async () => { if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL"); await exited; });
  const [journalId] = await Promise.race([once(child, "message"), exited.then(() => { throw new Error("Worker exited before the install checkpoint."); })]);
  assert.equal(typeof journalId, "string");
  child.kill("SIGKILL");
  assert.equal((await exited)[1], "SIGKILL");
  const installed = await inode(join(source, outer));
  await assert.rejects(stat(join(source, inner)), { code: "ENOENT" });
  const next = await open();
  assert.equal((await next.journal.listIncomplete("root"))[0]?.status, "pending");
  assert.equal((await next.recover("root", journalId)).status, "applied");
  assert.equal(await inode(join(source, outer)), installed);
  assert.equal(await readFile(join(source, local), "utf8"), "agent\n");
});

test("recovery never adopts a directory occupying the remaining intent after a partial install", async t => {
  const { backend, open, source } = await fixture(t, { async fault({ point, index }) {
    if (point === "after-directory-install" && index === 0) throw new Error("interrupted first install");
  } });
  await assert.rejects(staged(backend, local, "agent\n"), /interrupted first install/);
  const [pending] = await backend.journal.listIncomplete("root");
  await mkdir(join(source, inner));
  const occupant = await inode(join(source, inner));
  await writeFile(join(source, inner, "user"), "editor\n");
  await backend.close();
  const next = await open();
  await assert.rejects(next.recover("root", pending!.id), /directory destination changed/);
  assert.equal(await inode(join(source, inner)), occupant);
  assert.equal(await readFile(join(source, inner, "user"), "utf8"), "editor\n");
  await assert.rejects(stat(join(source, local)), { code: "ENOENT" });
  assert.equal((await next.journal.listIncomplete("root"))[0]?.status, "recovery-required");
});

for (const stripIntents of [false, true]) test(`recovery refuses a stripped missing-parent proof${stripIntents ? " and intents" : ""}`, async t => {
  const { project, backend, open, source, copy } = await fixture(t, { async fault({ point, index }) {
    if (point === "after-directory-install" && index === 0) throw new Error("interrupted first install");
  } });
  await assert.rejects(staged(backend, local, "agent\n"), /interrupted first install/);
  const [pending] = await backend.journal.listIncomplete("root");
  assert.ok(pending);
  const installed = await inode(join(source, outer));
  await backend.close();
  const store = await openAtomicJsonStore<JsonObject>({ projectDirectory: project, directory: join(backend.privateDirectory, "workspace"), name: "workspace.json", initialValue: {} });
  try {
    await store.transaction(draft => {
      const entry = (draft.journals as Record<string, JsonObject>)[pending.id]!;
      delete entry.missingParent;
      if (stripIntents) delete entry.directories;
    });
  } finally { await store.close(); }
  const next = await open();
  await assert.rejects(next.recover("root", pending.id), /required missing-parent write receipt/);
  assert.equal((await next.journal.listIncomplete("root"))[0]?.status, "recovery-required");
  assert.equal(await inode(join(source, outer)), installed);
  await assert.rejects(stat(join(source, inner)), { code: "ENOENT" });
  await assert.rejects(stat(join(copy.roots[0]!.stagedDirectory, local)), { code: "ENOENT" });
});

test("sparse Reject and Undo preserve siblings and restore only the parked directory identities", async t => {
  const { backend, source, ws, open } = await fixture(t);
  await staged(backend, local, "agent\n");
  const sibling = join(inner, "second.txt");
  await staged(backend, sibling, "second\n");
  const dirs = await Promise.all([outer, inner].map(path => inode(join(source, path))));
  await writeFile(join(source, outer, "user.txt"), "editor\n");
  const proposal = await ws.proposal("root");
  const rejected = await backend.publish(await ws.prepareLiveDecision!("root", proposal.revision, [], whole(proposal)));
  assert.equal(await inode(join(source, outer)), dirs[0]);
  await assert.rejects(stat(join(source, inner)), { code: "ENOENT" });
  await backend.close();
  const next = await open();
  await next.publish(await next.workspace.prepareLiveDecisionUndo!("root", rejected.id));
  assert.equal(await inode(join(source, inner)), dirs[1]);
  assert.equal(await readFile(join(source, local), "utf8"), "agent\n");
  assert.equal(await readFile(join(source, sibling), "utf8"), "second\n");
  assert.equal(await readFile(join(source, outer, "user.txt"), "utf8"), "editor\n");
});

for (const nested of [false, true]) test(`Reject preserves a same-byte editor save of a later addition under ${nested ? "a descendant of " : ""}an owned directory`, async t => {
  const { backend, source, open } = await fixture(t);
  await staged(backend, local, "first\n");
  const parent = nested ? join(inner, "user-dir") : inner;
  if (nested) await mkdir(join(source, parent));
  const sibling = join(parent, "second.txt");
  await staged(backend, sibling, "second\n");
  const leaf = join(source, sibling);
  const original = await inode(leaf);
  const replacement = join(source, parent, "editor-tmp");
  await writeFile(replacement, "second\n");
  await rename(replacement, leaf);
  const editor = await inode(leaf);
  assert.notEqual(editor, original);
  await backend.close();
  const next = await open();
  const ws = next.workspace;
  const proposal = await ws.proposal("root");
  const selected = whole({ ...proposal, changes: proposal.changes.filter(change => change.after[0]?.file.path === sibling) });
  assert.equal(selected.length, 1);
  await assert.rejects(ws.prepareLiveDecision!("root", proposal.revision, [], selected), /addition changed outside review/);
  assert.equal(await inode(leaf), editor);
  assert.equal(await readFile(leaf, "utf8"), "second\n");
});

for (const interrupted of [false, true]) test(`fresh write can recreate a parked parent${interrupted ? " across recovery" : ""} without granting old Undo authority`, async t => {
  let stop = false;
  const { backend, ws, source, open } = await fixture(t, { async fault({ point, index }) {
    if (stop && point === "after-directory-install" && index === 0) { stop = false; throw new Error("interrupted fresh install"); }
  } });
  await staged(backend, local, "first\n");
  const previous = await inode(join(source, inner));
  const proposal = await ws.proposal("root");
  const rejected = await backend.publish(await ws.prepareLiveDecision!("root", proposal.revision, [], whole(proposal)));
  const undo = await ws.prepareLiveDecisionUndo!("root", rejected.id);
  await assert.rejects(stat(join(source, outer)), { code: "ENOENT" });
  stop = interrupted;
  let next = backend;
  if (interrupted) {
    await assert.rejects(staged(backend, local, "fresh\n"), /interrupted fresh install/);
    const [pending] = await backend.journal.listIncomplete("root");
    await backend.close();
    next = await open();
    assert.equal((await next.recover("root", pending!.id)).status, "applied");
  } else await staged(backend, local, "fresh\n");
  const replacement = await inode(join(source, inner));
  assert.notEqual(replacement, previous);
  await assert.rejects(next.workspace.prepareLiveDecisionUndo!("root", rejected.id), /parked directory/);
  await assert.rejects(next.publish(undo), /parked directory|stale live review snapshot/i);
  assert.equal(await inode(join(source, inner)), replacement);
  assert.equal(await readFile(join(source, local), "utf8"), "fresh\n");
});

for (const editorReplacement of [false, true]) test(`a settled sibling ${editorReplacement ? "refuses an editor replacement for" : "can reuse"} a broker-recreated parent`, async t => {
  const sibling = join(inner, "sibling.txt");
  let stop = false;
  const { backend, ws, source, open } = await fixture(t, { async fault({ point, file }) {
    if (stop && point === "after-publish-exchange" && file.path === sibling) { stop = false; throw new Error("interrupted sibling write"); }
  } });
  await staged(backend, local, "first\n");
  await staged(backend, sibling, "second\n");
  const original = await inode(join(source, inner));
  const proposal = await ws.proposal("root");
  const rejected = await backend.publish(await ws.prepareLiveDecision!("root", proposal.revision, [], whole(proposal)));
  await staged(backend, local, "fresh first\n");
  const replacement = await inode(join(source, inner));
  assert.notEqual(replacement, original);
  if (editorReplacement) {
    await rename(join(source, inner), join(source, "moved"));
    await mkdir(join(source, inner));
    await writeFile(join(source, inner, "editor.txt"), "preserve\n");
  }
  await backend.close();
  let next = await open();
  if (editorReplacement) {
    await assert.rejects(staged(next, sibling, "fresh second\n"), /owned live parent identity changed/i);
    await assert.rejects(stat(join(source, sibling)), { code: "ENOENT" });
    assert.equal(await readFile(join(source, inner, "editor.txt"), "utf8"), "preserve\n");
  } else {
    stop = true;
    await assert.rejects(staged(next, sibling, "fresh second\n"), /interrupted sibling write/);
    const [pending] = await next.journal.listIncomplete("root");
    await next.close();
    next = await open();
    assert.equal((await next.recover("root", pending!.id)).status, "applied");
    assert.equal(await readFile(join(source, sibling), "utf8"), "fresh second\n");
    assert.equal(await inode(join(source, inner)), replacement);
  }
  await assert.rejects(next.workspace.prepareLiveDecisionUndo!("root", rejected.id), /parked directory/);
});

for (const siblingWrite of [false, true]) test(`recovery requires the exact Reject parking receipt for ${siblingWrite ? "an attached sibling" : "a partially installed replacement"}`, async t => {
  let stopAt: "after-directory-install" | "after-publish-exchange" | undefined;
  const { backend, ws, source, copy, open, project } = await fixture(t, { async fault({ point, index }) {
    if (point === stopAt && index === 0) { stopAt = undefined; throw new Error("interrupted rebind"); }
  } });
  const sibling = join(inner, "sibling.txt");
  await staged(backend, local, "first\n");
  if (siblingWrite) await staged(backend, sibling, "second\n");
  const reject = async () => {
    const proposal = await ws.proposal("root");
    return backend.publish(await ws.prepareLiveDecision!("root", proposal.revision, [], whole(proposal)));
  };
  const earlier = await reject();
  await backend.publish(await ws.prepareLiveDecisionUndo!("root", earlier.id));
  const rejected = await reject();
  if (siblingWrite) await staged(backend, local, "fresh first\n");
  const path = siblingWrite ? sibling : local;
  stopAt = siblingWrite ? "after-publish-exchange" : "after-directory-install";
  await assert.rejects(staged(backend, path, "fresh bytes\n"), /interrupted rebind/);
  const [pending] = await backend.journal.listIncomplete("root");
  assert.ok(pending);
  const installed = await inode(join(source, outer));
  await backend.close();
  const store = await openAtomicJsonStore<JsonObject>({ projectDirectory: project, directory: join(backend.privateDirectory, "workspace"), name: "workspace.json", initialValue: {} });
  try {
    await store.transaction(draft => {
      const journals = draft.journals as Record<string, JsonObject>;
      const write = journals[pending.id]!.sparseWrite as { rebindParent: { rejectId: string } };
      assert.equal(write.rebindParent.rejectId, rejected.id);
      assert.ok(journals[earlier.id]!.parkedDirectories);
      delete journals[rejected.id]!.parkedDirectories;
    });
  } finally { await store.close(); }
  const next = await open();
  await assert.rejects(next.recover("root", pending.id), /original Reject parking evidence changed/i);
  assert.equal((await next.journal.listIncomplete("root"))[0]?.status, "recovery-required");
  assert.equal(await inode(join(source, outer)), installed);
  if (!siblingWrite) await assert.rejects(stat(join(source, inner)), { code: "ENOENT" });
  await assert.rejects(stat(join(copy.roots[0]!.stagedDirectory, path)), { code: "ENOENT" });
});

test("sparse Reject rechecks exact directory permission after the pre-park hook", async t => {
  let revoked = false, trigger = true;
  const { backend, source, ws } = await fixture(t, {
    async checkPermission({ file, area, operation }) {
      if (revoked && file.path === inner && area === "publish" && operation === "write") throw new Error("directory cleanup permission revoked");
    },
    async fault({ point, file }) {
      if (trigger && point === "before-directory-park" && file.path === inner) { trigger = false; revoked = true; }
    },
  });
  await staged(backend, local, "first\n");
  const original = await inode(join(source, inner));
  const proposal = await ws.proposal("root");
  await assert.rejects(backend.publish(await ws.prepareLiveDecision!("root", proposal.revision, [], whole(proposal))), /directory cleanup permission revoked/);
  const [pending] = await backend.journal.listIncomplete("root");
  assert.equal(await inode(join(source, inner)), original);
  await assert.rejects(backend.recover("root", pending!.id), /directory cleanup permission revoked/);
  assert.equal(await inode(join(source, inner)), original);
  revoked = false;
  assert.equal((await backend.recover("root", pending!.id)).status, "applied");
  await assert.rejects(stat(join(source, outer)), { code: "ENOENT" });
});

test("a settled sparse absence cannot rebind a parent moved by the editor rather than parked by Reject", async t => {
  const { backend, ws, source } = await fixture(t);
  await staged(backend, local, "first\n");
  await writeFile(join(source, inner, "user.txt"), "editor\n");
  const proposal = await ws.proposal("root");
  await backend.publish(await ws.prepareLiveDecision!("root", proposal.revision, [], whole(proposal)));
  await rename(join(source, inner), join(source, "moved"));
  await assert.rejects(staged(backend, local, "fresh\n"), /original Reject parking evidence changed/i);
  await assert.rejects(stat(join(source, inner)), { code: "ENOENT" });
  assert.equal(await readFile(join(source, "moved", "user.txt"), "utf8"), "editor\n");
});

for (const parkIndex of [0, 1]) test(`sparse Reject recovers nested park ${parkIndex} and Undo refuses an editor's replacement`, async t => {
  let stopped = false;
  const { backend, source, ws, open } = await fixture(t, { async fault({ point, index }) {
    if (!stopped && point === "after-directory-park" && index === parkIndex) { stopped = true; throw new Error("interrupted directory park"); }
  } });
  await staged(backend, local, "agent\n");
  const proposal = await ws.proposal("root");
  await assert.rejects(backend.publish(await ws.prepareLiveDecision!("root", proposal.revision, [], whole(proposal))), /interrupted directory park/);
  const [pending] = await backend.journal.listIncomplete("root");
  await backend.close();
  const next = await open();
  const rejected = await next.recover("root", pending!.id);
  await assert.rejects(stat(join(source, outer)), { code: "ENOENT" });
  const undo = await next.workspace.prepareLiveDecisionUndo!("root", rejected.id);
  await mkdir(join(source, inner), { recursive: true });
  await writeFile(join(source, local), "new editor file\n");
  await assert.rejects(next.publish(undo), /parked directory/);
  await assert.rejects(staged(next, local, "agent retry\n"), /owned live parent identity changed/i);
  assert.equal(await readFile(join(source, local), "utf8"), "new editor file\n");
});

test("Undo resumes a nested restore after the outer rename but before its progress is recorded", async t => {
  let stop = false;
  const { backend, ws, source, open } = await fixture(t, { async fault({ point, index }) {
    if (stop && point === "after-directory-install" && index === 0) { stop = false; throw new Error("interrupted nested restore"); }
  } });
  await staged(backend, local, "agent\n");
  const dirs = await Promise.all([outer, inner].map(path => inode(join(source, path))));
  const proposal = await ws.proposal("root");
  const rejected = await backend.publish(await ws.prepareLiveDecision!("root", proposal.revision, [], whole(proposal)));
  stop = true;
  await assert.rejects(backend.publish(await ws.prepareLiveDecisionUndo!("root", rejected.id)), /interrupted nested restore/);
  const [pending] = await backend.journal.listIncomplete("root");
  assert.equal(await inode(join(source, outer)), dirs[0]);
  await assert.rejects(stat(join(source, inner)), { code: "ENOENT" });
  await backend.close();
  const next = await open();
  assert.equal((await next.recover("root", pending!.id)).status, "applied");
  assert.equal(await inode(join(source, inner)), dirs[1]);
  assert.equal(await readFile(join(source, local), "utf8"), "agent\n");
});

for (const tamper of ["stripped cleanup", "reordered cleanup", "invalid donor", "missing parked donor", "stripped restore", "reordered restore", "stripped prior subset", "stripped both subsets"] as const) test(`directory recovery rejects ${tamper} before replay`, async t => {
  const restore = tamper.includes("restore") || tamper.includes("subset");
  const missingDonor = tamper === "missing parked donor";
  let stop: string | undefined;
  const { backend, ws, source, open, project } = await fixture(t, { async fault({ point, index }) {
    if (point === stop && index === (missingDonor ? 1 : 0)) { stop = undefined; throw new Error("interrupted directory review"); }
  } });
  await staged(backend, local, "agent\n");
  const proposal = await ws.proposal("root");
  const plan = await ws.prepareLiveDecision!("root", proposal.revision, [], whole(proposal));
  let priorId: string | undefined;
  if (restore) {
    priorId = (await backend.publish(plan)).id;
    stop = "before-directory-install";
    await assert.rejects(backend.publish(await ws.prepareLiveDecisionUndo!("root", priorId)), /interrupted directory review/);
  } else {
    stop = missingDonor ? "after-directory-park" : "before-directory-park";
    await assert.rejects(backend.publish(plan), /interrupted directory review/);
  }
  const [pending] = await backend.journal.listIncomplete("root");
  assert.ok(pending);
  const directory = join(backend.privateDirectory, "workspace");
  const attached = !restore && !missingDonor ? await inode(join(source, inner)) : undefined;
  await backend.close();
  const store = await openAtomicJsonStore<JsonObject>({ projectDirectory: project, directory, name: "workspace.json", initialValue: {} });
  let removedDonor: string | undefined;
  try {
    await store.transaction(draft => {
      const journals = draft.journals as Record<string, JsonObject>;
      const entry = journals[pending.id]!;
      if (tamper === "stripped cleanup") delete entry.cleanupDirectories;
      if (tamper === "reordered cleanup") (entry.cleanupDirectories as JsonObject[]).reverse();
      if (tamper === "invalid donor") (entry.cleanupDirectories as { donor: string }[])[0]!.donor = "../unrelated";
      if (missingDonor) removedDonor = (entry.cleanupDirectories as { donor: string }[])[0]!.donor;
      if (tamper === "stripped restore" || tamper === "stripped both subsets") delete entry.directories;
      if (tamper === "reordered restore") (entry.directories as JsonObject[]).reverse();
      if (tamper.includes("subset")) delete journals[priorId!]!.parkedDirectories;
    });
  } finally { await store.close(); }
  if (removedDonor) {
    const donor = join(backend.privateDirectory, "native-operations", removedDonor);
    await rename(donor, `${donor}-moved`);
  }
  const next = await open();
  await assert.rejects(next.recover("root", pending.id), /cleanup differs|restore differs|invalid live directory intent|parking evidence changed|parked directory evidence is missing/i);
  assert.equal((await next.journal.listIncomplete("root"))[0]?.status, "recovery-required");
  if (attached !== undefined) assert.equal(await inode(join(source, inner)), attached);
  else await assert.rejects(stat(join(source, outer)), { code: "ENOENT" });
  await assert.rejects(stat(join(source, local)), { code: "ENOENT" });
});

test("Reject skips parking when an editor creates a sibling at the cleanup boundary", async t => {
  let source: string;
  const f = await fixture(t, { async fault({ point, file }) {
    if (point === "before-directory-park" && file.path === inner) await writeFile(join(source, inner, "editor.txt"), "editor\n");
  } });
  source = f.source;
  await staged(f.backend, local, "agent\n");
  const parent = await inode(join(source, inner));
  const proposal = await f.ws.proposal("root");
  const rejected = await f.backend.publish(await f.ws.prepareLiveDecision!("root", proposal.revision, [], whole(proposal)));
  assert.equal(await inode(join(source, inner)), parent);
  assert.equal(await readFile(join(source, inner, "editor.txt"), "utf8"), "editor\n");
  await f.backend.publish(await f.ws.prepareLiveDecisionUndo!("root", rejected.id));
  assert.equal(await inode(join(source, inner)), parent);
  assert.equal(await readFile(join(source, inner, "editor.txt"), "utf8"), "editor\n");
  assert.equal(await readFile(join(source, local), "utf8"), "agent\n");
});

test("Keep and Undo Keep do not replace a file and a later Reject cannot remove an identical editor occupant", async t => {
  const { backend, source, ws } = await fixture(t);
  await staged(backend, local, "agent\n");
  const leaf = join(source, local);
  const original = await inode(leaf);
  const proposal = await ws.proposal("root");
  const kept = await backend.publish(await ws.prepareLiveDecision!("root", proposal.revision, whole(proposal), []));
  await backend.publish(await ws.prepareLiveDecisionUndo!("root", kept.id));
  assert.equal(await inode(leaf), original);
  const replacement = join(source, inner, "editor-tmp");
  await writeFile(replacement, "agent\n");
  await rename(replacement, leaf);
  const editor = await inode(leaf);
  assert.notEqual(editor, original);
  const pending = await ws.proposal("root");
  for (const decision of ["keep", "reject"] as const) {
    await assert.rejects(ws.prepareLiveDecision!("root", pending.revision, decision === "keep" ? whole(pending) : [], decision === "reject" ? whole(pending) : []), /addition changed outside review/);
  }
  assert.equal(await inode(leaf), editor);
});

test("restart after sparse leaf exchange never installs over a same-byte editor save", async t => {
  let source: string;
  const f = await fixture(t, { async fault({ point }) {
    if (point !== "after-publish-exchange") return;
    const replacement = join(source, inner, "editor-tmp");
    await writeFile(replacement, "agent\n");
    await rename(replacement, join(source, local));
    throw new Error("interrupted leaf exchange");
  } });
  source = f.source;
  await assert.rejects(staged(f.backend, local, "agent\n"), /interrupted leaf exchange/);
  const [pending] = await f.backend.journal.listIncomplete("root");
  const editor = await inode(join(source, local));
  await f.backend.close();
  const next = await f.open();
  await assert.rejects(next.recover("root", pending!.id), /installed live destination identity changed/i);
  assert.equal(await inode(join(source, local)), editor);
  assert.equal(await readFile(join(source, local), "utf8"), "agent\n");
});
