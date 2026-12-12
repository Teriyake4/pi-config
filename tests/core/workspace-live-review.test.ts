import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { execFileSync, type ChildProcess } from "node:child_process";
import { execFileGitProcess } from "../../core/workspace/git.ts";
import { PassThrough } from "node:stream";
import { chmod, mkdir, mkdtemp, readFile, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { createWorkspaceServices } from "../../core/workspace/service.ts";
import { dirname, join } from "node:path";
import test from "node:test";
import { OsCommandBackend } from "../../core/execution/os-backend.ts";
import { runtimeConfig, type NativeScope } from "../../core/execution/os-runtime.ts";
import { AtomicMutationConflictError } from "../../core/store/mutations.ts";
import type { ChangeSelection, CommandRequest, ProposedChange } from "../../core/workspace/index.ts";
import { policy, staged, whole, wholePlan, workspaceFixture } from "./workspace-fixtures.ts";

async function unbornRepository(source: string) {
  const git = join(source, ".git");
  await mkdir(join(git, "objects"), { recursive: true });
  await mkdir(join(git, "refs"));
  await writeFile(join(git, "HEAD"), "ref: refs/heads/main\n");
  return git;
}

async function liveFixture(t: Parameters<typeof workspaceFixture>[0], fault?: Parameters<typeof workspaceFixture>[2], commandBoundary = false) {
  const f = await workspaceFixture(t, { "dirty.txt": "dirty user baseline\n", "other.txt": "other\n" }, fault);
  if (commandBoundary) await unbornRepository(f.source);
  await f.backend.workspace.createRootCopy("root", [{ id: "main", workspaceId: "workspace", publishDirectory: f.source, publishTargetId: "user-files" }], policy(), "live");
  return f;
}

test("live nested parents are journaled before installation and recover with their original identities", async t => {
  let interrupted = false;
  const { backend, source, open } = await liveFixture(t, { async fault({ point, file }) {
    if (!interrupted && point === "before-publish-write" && file.path === "new/nested/script") {
      interrupted = true;
      throw new Error("interrupt nested write");
    }
  } });
  await assert.rejects(staged(backend, "new/nested/script", "agent bytes\n"), /interrupt nested write/);
  const ids = await Promise.all([stat(join(source, "new")), stat(join(source, "new", "nested"))]);
  await assert.rejects(readFile(join(source, "new", "nested", "script")), { code: "ENOENT" });
  const [entry] = await backend.journal.listIncomplete("root");
  assert.equal(entry?.status, "recovery-required");
  const reopened = await open();
  await reopened.recover("root", entry!.id);
  assert.equal(await readFile(join(source, "new", "nested", "script"), "utf8"), "agent bytes\n");
  assert.equal((await stat(join(source, "new"))).ino, ids[0].ino);
  assert.equal((await stat(join(source, "new", "nested"))).ino, ids[1].ino);
});

test("Reject parks owned empty parents; Undo restores their identities; Reject can park them again", async t => {
  const { backend, source } = await liveFixture(t);
  const ws = backend.workspace;
  const outer = join(source, "outer"), inner = join(outer, "inner"), leaf = join(inner, "file.txt");
  await staged(backend, "outer/inner/file.txt", "agent\n");
  const ids = await Promise.all([stat(outer), stat(inner)]);
  for (let i = 0; i < 2; i++) {
    const proposal = await ws.proposal("root");
    const rejected = await backend.publish(await ws.prepareLiveDecision!("root", proposal.revision, [], whole(proposal)));
    await assert.rejects(stat(outer), { code: "ENOENT" });
    if (i === 1) break;
    await backend.publish(await ws.prepareLiveDecisionUndo!("root", rejected.id));
    assert.equal(await readFile(leaf, "utf8"), "agent\n");
    assert.equal((await stat(outer)).ino, ids[0].ino);
    assert.equal((await stat(inner)).ino, ids[1].ino);
  }
});

test("Reject preserves preexisting parents, kept siblings, and later user files", async t => {
  const { backend, source } = await liveFixture(t);
  const ws = backend.workspace;
  const existing = join(source, "existing");
  await mkdir(existing);
  const original = await stat(existing);
  await staged(backend, "existing/kept/keep.txt", "kept\n");
  await staged(backend, "existing/kept/reject.txt", "reject\n");
  await staged(backend, "existing/user/reject.txt", "reject\n");
  await staged(backend, "existing/empty/reject.txt", "reject\n");
  await writeFile(join(existing, "user", "external.txt"), "external\n");
  const proposal = await ws.proposal("root");
  const keep = whole({ ...proposal, changes: proposal.changes.filter(change => change.after[0]?.file.path.endsWith("keep.txt")) });
  const reject = whole({ ...proposal, changes: proposal.changes.filter(change => change.after[0]?.file.path.endsWith("reject.txt")) });
  await backend.publish(await ws.prepareLiveDecision!("root", proposal.revision, keep, reject));
  assert.equal((await stat(existing)).ino, original.ino);
  assert.equal(await readFile(join(existing, "kept", "keep.txt"), "utf8"), "kept\n");
  assert.equal(await readFile(join(existing, "user", "external.txt"), "utf8"), "external\n");
  await assert.rejects(stat(join(existing, "empty")), { code: "ENOENT" });
});

test("Reject preserves a user file added after the directory was checked empty", async t => {
  let source: string;
  const f = await liveFixture(t, { async fault({ point, file }) {
    if (point === "before-directory-park" && file.path === "outer/inner") await writeFile(join(source, file.path, "raced.txt"), "user contents\n");
  } });
  source = f.source;
  await staged(f.backend, "outer/inner/file.txt", "agent\n");
  const ws = f.backend.workspace;
  const proposal = await ws.proposal("root");
  await f.backend.publish(await ws.prepareLiveDecision!("root", proposal.revision, [], whole(proposal)));
  assert.equal(await readFile(join(source, "outer", "inner", "raced.txt"), "utf8"), "user contents\n");
  await assert.rejects(stat(join(source, "outer", "inner", "file.txt")), { code: "ENOENT" });
});

test("Reject recovery resumes after parking a nested parent and Undo refuses a replacement", async t => {
  let stop = true;
  const { backend, source, open } = await liveFixture(t, { async fault({ point }) {
    if (stop && point === "after-directory-park") { stop = false; throw new Error("interrupted directory park"); }
  } });
  await staged(backend, "outer/inner/file.txt", "agent\n");
  const ws = backend.workspace;
  const proposal = await ws.proposal("root");
  await assert.rejects(backend.publish(await ws.prepareLiveDecision!("root", proposal.revision, [], whole(proposal))), /interrupted directory park/);
  assert.ok((await stat(join(source, "outer"))).isDirectory());
  await assert.rejects(stat(join(source, "outer", "inner")), { code: "ENOENT" });
  const [intent] = await backend.journal.listIncomplete("root");
  const reopened = await open();
  const rejected = await reopened.recover("root", intent!.id);
  await assert.rejects(stat(join(source, "outer")), { code: "ENOENT" });
  await mkdir(join(source, "outer"));
  await writeFile(join(source, "outer", "user.txt"), "user owns this\n");
  await assert.rejects(reopened.workspace.prepareLiveDecisionUndo!("root", rejected.id), /parked directory|unmoved/i);
  assert.equal(await readFile(join(source, "outer", "user.txt"), "utf8"), "user owns this\n");
});

test("Reject leaves a swapped ancestor and its moved original intact", async t => {
  const { backend, source } = await liveFixture(t);
  await staged(backend, "outer/inner/file.txt", "agent\n");
  await rename(join(source, "outer"), join(source, "moved"));
  await mkdir(join(source, "outer"));
  await rename(join(source, "moved", "inner"), join(source, "outer", "inner"));
  await writeFile(join(source, "outer", "external.txt"), "external\n");
  const ws = backend.workspace;
  const proposal = await ws.proposal("root");
  await backend.publish(await ws.prepareLiveDecision!("root", proposal.revision, [], whole(proposal)));
  assert.ok((await stat(join(source, "moved"))).isDirectory());
  assert.ok((await stat(join(source, "outer", "inner"))).isDirectory());
  assert.equal(await readFile(join(source, "outer", "external.txt"), "utf8"), "external\n");
});

test("non-Git command completion promotes a nested addition without copying the view wholesale", async t => {
  const source = await mkdtemp(join(await realpath(tmpdir()), "pi-command-nested-"));
  const backend = await createWorkspaceServices({ projectDirectory: source, policyResolver: async () => policy() });
  t.after(async () => { await backend.close(); await rm(source, { recursive: true, force: true }); });
  const ws = backend.workspace;
  const copy = await ws.createRootCopy("root", [{ id: "main", workspaceId: "workspace", publishDirectory: source, publishTargetId: "user-files" }], policy(), "live");
  const command = await ws.prepareLiveCommand!("root", copy.id, policy().revision);
  try {
    await mkdir(join(command.cwd, "outer", "inner"), { recursive: true });
    await writeFile(join(command.cwd, "outer", "inner", "new.txt"), "command bytes\n");
    await assert.rejects(stat(join(source, "outer")), { code: "ENOENT" });
    await command.complete();
    assert.equal(await readFile(join(source, "outer", "inner", "new.txt"), "utf8"), "command bytes\n");
    assert.equal((await ws.proposal("root")).changes.length, 1);
  } finally { await command.dispose(); }
});

test("Git command promotion uses only sealed pre-run ignore rules", async t => {
  const executable = process.platform === "darwin" ? execFileSync("/usr/bin/xcrun", ["--find", "git"], { encoding: "utf8", timeout: 2000 }).trim() : "/usr/bin/git";
  const f = await workspaceFixture(t, { ".gitignore": "cache/\n", "source.txt": "launch\n" }, {
    gitProcess: { run: call => execFileGitProcess.run({ ...call, executable }) },
  });
  const git = await unbornRepository(f.source);
  const ws = f.backend.workspace;
  const copy = await ws.createRootCopy("root", [{ id: "main", workspaceId: "workspace", publishDirectory: f.source, publishTargetId: "user-files" }], policy(), "live");
  const command = await ws.prepareLiveCommand!("root", copy.id, policy().revision);
  const sealed = join(dirname(command.cwd), "git-ignore");
  try {
    assert.ok((await stat(sealed)).isDirectory());
    assert.deepEqual(command.mounts.map(mount => mount.hostPath), [command.cwd]);
    await writeFile(join(f.source, ".gitignore"), "new.txt\n");
    await mkdir(join(command.cwd, "cache"));
    await writeFile(join(command.cwd, "cache", "build.bin"), "ignored\n");
    await writeFile(join(command.cwd, "new.txt"), "novel source\n");
    await writeFile(join(command.cwd, "source.txt"), "updated\n");
    await command.complete();
    assert.equal(await readFile(join(f.source, "source.txt"), "utf8"), "updated\n");
    assert.equal(await readFile(join(f.source, "new.txt"), "utf8"), "novel source\n");
    assert.equal(await readFile(join(f.source, ".gitignore"), "utf8"), "new.txt\n");
    await assert.rejects(stat(join(f.source, "cache")), { code: "ENOENT" });
    await assert.rejects(stat(join(git, "index")), { code: "ENOENT" });
    assert.deepEqual((await ws.proposal("root")).changes.map(change => change.after[0]?.file.path).sort(), ["new.txt", "source.txt"]);
  } finally { await command.dispose(); }
  await assert.rejects(stat(sealed), { code: "ENOENT" });
  const second = await ws.prepareLiveCommand!("root", copy.id, policy().revision);
  try {
    await writeFile(join(second.cwd, "future.txt"), "never promoted\n");
    f.policies.set("root", { ...policy(), revision: "revoked-command", command: "deny" });
    await assert.rejects(second.complete(), /policy or copy changed/);
    await assert.rejects(stat(join(f.source, "future.txt")), { code: "ENOENT" });
    await assert.rejects(stat(join(git, "index")), { code: "ENOENT" });
  } finally { await second.dispose(); }
});

test("verified command broker completion journals one batch and leaves unrelated saves unowned", async t => {
  const { backend, source } = await liveFixture(t, undefined, true);
  const ws = backend.workspace;
  const copy = await ws.currentWorkingCopy("root");
  const command = await ws.prepareLiveCommand!("root", copy.id, policy().revision);
  try {
    await writeFile(join(command.cwd, "dirty.txt"), "first command edit\n");
    await writeFile(join(command.cwd, "other.txt"), "second command edit\n");
    await writeFile(join(source, "external.txt"), "external save\n");
    assert.equal(await readFile(join(source, "dirty.txt"), "utf8"), "dirty user baseline\n");
    await command.complete();
    assert.equal(await readFile(join(source, "dirty.txt"), "utf8"), "first command edit\n");
    assert.equal(await readFile(join(source, "other.txt"), "utf8"), "second command edit\n");
    const proposal = await ws.proposal("root");
    assert.equal(proposal.changes.length, 2);
    assert.deepEqual(await backend.journal.listIncomplete("root"), []);
    await backend.publish(await ws.prepareLiveDecision!("root", proposal.revision, [], whole(proposal)));
    assert.equal(await readFile(join(source, "external.txt"), "utf8"), "external save\n");
    assert.equal(await readFile(join(source, "dirty.txt"), "utf8"), "dirty user baseline\n");
  } finally { await command.dispose(); }
});

test("interrupted command promotion retains a single recoverable batch", async t => {
  let interrupt = true;
  const { backend, source } = await liveFixture(t, { async fault({ point, index }) {
    if (interrupt && point === "after-progress" && index === 0) {
      interrupt = false;
      throw new Error("interrupted command promotion");
    }
  } }, true);
  const ws = backend.workspace;
  const copy = await ws.currentWorkingCopy("root");
  const command = await ws.prepareLiveCommand!("root", copy.id, policy().revision);
  try {
    await writeFile(join(command.cwd, "dirty.txt"), "command first\n");
    await writeFile(join(command.cwd, "other.txt"), "command second\n");
    await assert.rejects(command.complete(), /interrupted command promotion/);
    const pending = await backend.journal.listIncomplete("root");
    assert.equal(pending.length, 1);
    assert.equal(pending[0]?.status, "recovery-required");
    assert.equal(pending[0]?.plan.writes.length, 2);
    assert.equal(await readFile(join(source, "other.txt"), "utf8"), "other\n");
    await backend.recover("root", pending[0]!.id);
    assert.equal(await readFile(join(source, "other.txt"), "utf8"), "command second\n");
    assert.equal((await ws.proposal("root")).changes.length, 2);
  } finally { await command.dispose(); }
});

test("command cancellation before admission changes nothing; cancellation after first write follows through", async t => {
  let phase: "pre-admission" | "first-write" = "pre-admission";
  let controller = new AbortController();
  const { backend, source } = await liveFixture(t, { async fault({ point, index }) {
    if (phase === "pre-admission" && point === "before-command-admission" || phase === "first-write" && point === "after-publish-write" && index === 0) controller.abort();
  } }, true);
  const ws = backend.workspace;
  const copy = await ws.currentWorkingCopy("root");
  for (const late of [false, true]) {
    const command = await ws.prepareLiveCommand!("root", copy.id, policy().revision);
    try {
      await writeFile(join(command.cwd, "dirty.txt"), "command first\n");
      await writeFile(join(command.cwd, "other.txt"), "command second\n");
      if (late) await command.complete(controller.signal);
      else await assert.rejects(command.complete(controller.signal), /abort/i);
      assert.equal(controller.signal.aborted, true);
      assert.equal(await readFile(join(source, "dirty.txt"), "utf8"), late ? "command first\n" : "dirty user baseline\n");
      assert.equal(await readFile(join(source, "other.txt"), "utf8"), late ? "command second\n" : "other\n");
      assert.equal((await ws.proposal("root")).changes.length, late ? 2 : 0);
      assert.deepEqual(await backend.journal.listIncomplete("root"), []);
    } finally { await command.dispose(); }
    phase = "first-write";
    controller = new AbortController();
  }
});

test("command admission refuses an ancestor replaced after delta checks, even when the leaf remains absent", async t => {
  let source: string;
  const executable = process.platform === "darwin" ? execFileSync("/usr/bin/xcrun", ["--find", "git"], { encoding: "utf8", timeout: 2000 }).trim() : "/usr/bin/git";
  const f = await liveFixture(t, { gitProcess: { run: call => execFileGitProcess.run({ ...call, executable }) }, async fault({ point }) {
    if (point !== "before-command-admission") return;
    await rename(join(source, "established"), join(source, "moved"));
    await mkdir(join(source, "established"));
    await writeFile(join(source, "established", "user.txt"), "external\n");
  } }, true);
  source = f.source;
  await mkdir(join(source, "established"));
  const ws = f.backend.workspace;
  const copy = await ws.currentWorkingCopy("root");
  const command = await ws.prepareLiveCommand!("root", copy.id, policy().revision);
  try {
    await mkdir(join(command.cwd, "established", "novel"));
    await writeFile(join(command.cwd, "established", "novel", "file.txt"), "agent\n");
    await assert.rejects(command.complete(), /parent changed: established/);
    assert.equal(await readFile(join(source, "established", "user.txt"), "utf8"), "external\n");
    await assert.rejects(stat(join(source, "established", "novel")), { code: "ENOENT" });
    await assert.rejects(stat(join(source, "moved", "novel")), { code: "ENOENT" });
    assert.deepEqual(await f.backend.journal.listIncomplete("root"), []);
  } finally { await command.dispose(); }
});

test("command broker rejects overlapping saves and aborted completion before journal admission", async t => {
  const { backend, source } = await liveFixture(t, undefined, true);
  const ws = backend.workspace;
  const copy = await ws.currentWorkingCopy("root");
  for (const cancelled of [true, false]) {
    const command = await ws.prepareLiveCommand!("root", copy.id, policy().revision);
    try {
      await writeFile(join(command.cwd, "dirty.txt"), "command edit\n");
      if (!cancelled) await writeFile(join(source, "dirty.txt"), "user won\n");
      await assert.rejects(command.complete(cancelled ? AbortSignal.abort() : undefined), cancelled ? /abort/i : /overlaps/);
      assert.equal(await readFile(join(source, "dirty.txt"), "utf8"), cancelled ? "dirty user baseline\n" : "user won\n");
      assert.deepEqual((await ws.proposal("root")).changes, []);
      assert.deepEqual(await backend.journal.listIncomplete("root"), []);
    } finally { await command.dispose(); }
  }
});

test("live writes preserve the dirty preimage; Keep is metadata-only and Reject is scoped", async t => {
  const { backend, source } = await liveFixture(t);
  const dirty = join(source, "dirty.txt"); const other = join(source, "other.txt");
  await staged(backend, "dirty.txt", "first agent edit\n");
  await staged(backend, "dirty.txt", "second agent edit\n");
  await staged(backend, "other.txt", "kept\n");
  assert.equal(await readFile(dirty, "utf8"), "second agent edit\n");
  const proposal = await backend.workspace.proposal("root");
  assert.equal(proposal.changes.length, 2);
  const keep = proposal.changes.find(({ before }) => before[0]!.file.path === "other.txt")!;
  const info = await stat(other);
  const kept = await backend.publish(await backend.workspace.preparePublish("root", proposal.revision, whole({ ...proposal, changes: [keep] }), "accept"));
  assert.equal((await stat(other)).ino, info.ino);
  assert.equal(await readFile(other, "utf8"), "kept\n");
  const remainder = await backend.workspace.proposal("root");
  const rejected = await backend.publish(await backend.workspace.prepareReject!("root", remainder.revision, whole(remainder)));
  assert.equal(await readFile(dirty, "utf8"), "dirty user baseline\n");
  assert.equal(await readFile(other, "utf8"), "kept\n");
  assert.equal((await backend.journal.latestAppliedPublication!("root"))?.id, rejected.id);
  await backend.publish(await backend.workspace.prepareUndo("root", rejected.id));
  assert.equal(await readFile(dirty, "utf8"), "second agent edit\n");
  await backend.publish(await backend.workspace.prepareUndo("root", kept.id));
  assert.equal(await readFile(other, "utf8"), "kept\n");
  assert.equal((await backend.workspace.proposal("root")).changes.length, 2);
});

test("keeping one hunk leaves other live hunks pending and rejectable", async t => {
  const { backend, source } = await liveFixture(t);
  const spacer = Array.from({ length: 20 }, (_, i) => `line ${i}\n`).join("");
  await staged(backend, "dirty.txt", `old first\n${spacer}old last\n`);
  await backend.publish(await wholePlan(backend));
  await staged(backend, "dirty.txt", `new first\n${spacer}new last\n`);
  const proposal = await backend.workspace.proposal("root");
  const change = proposal.changes[0]!;
  assert.equal(change.hunks.length, 2);
  await backend.publish(await backend.workspace.preparePublish("root", proposal.revision, [{ changeId: change.id, scope: { kind: "hunks", hunkIds: [change.hunks[0]!.id] } }], "accept"));
  const path = join(source, "dirty.txt");
  assert.equal(await readFile(path, "utf8"), `new first\n${spacer}new last\n`);
  const rest = await backend.workspace.proposal("root");
  assert.equal(rest.changes[0]?.hunks.length, 1);
  await backend.publish(await backend.workspace.prepareReject!("root", rest.revision, [{ changeId: rest.changes[0]!.id,
    scope: { kind: "hunks", hunkIds: [rest.changes[0]!.hunks[0]!.id] } }]));
  assert.equal(await readFile(path, "utf8"), `new first\n${spacer}old last\n`);
});

const selectHunk = (change: ProposedChange, i: number): ChangeSelection => [{ changeId: change.id, scope: { kind: "hunks", hunkIds: [change.hunks[i]!.id] } }];
const original = "first\nseparator one\nsecond\nseparator two\nthird\nseparator three\nmanual\n";
const first = original.replace("first", "FIRST");
const firstSecond = first.replace("second", "SECOND");
const all = firstSecond.replace("third", "THIRD");

async function decisionFixture(t: Parameters<typeof workspaceFixture>[0], fault?: Parameters<typeof workspaceFixture>[2]) {
  const f = await workspaceFixture(t, { "review.txt": original, "other.txt": "other\n" }, fault);
  await f.backend.workspace.createRootCopy("root", [{ id: "main", workspaceId: "workspace", publishDirectory: f.source, publishTargetId: "user-files" }], policy(), "live");
  return { ...f, ws: f.backend.workspace, path: join(f.source, "review.txt") };
}

test("live whole Keep and Undo Keep are metadata-only; Undo Reject restores live and pending", async t => {
  const { backend, ws, path } = await decisionFixture(t);
  await staged(backend, "review.txt", all);
  const before = await stat(path);
  const proposal = await ws.proposal("root");
  const kept = await backend.publish(await ws.prepareLiveDecision!("root", proposal.revision, whole(proposal), []));
  assert.equal((await ws.proposal("root")).changes.length, 0);
  await backend.publish(await ws.prepareLiveDecisionUndo!("root", kept.id));
  assert.equal((await stat(path)).ino, before.ino);
  assert.equal(await readFile(path, "utf8"), all);
  const pending = await ws.proposal("root");
  assert.equal(pending.changes[0]!.id, proposal.changes[0]!.id);
  const rejected = await backend.publish(await ws.prepareLiveDecision!("root", pending.revision, [], whole(pending)));
  assert.equal(await readFile(path, "utf8"), original);
  await backend.publish(await ws.prepareLiveDecisionUndo!("root", rejected.id));
  assert.equal(await readFile(path, "utf8"), all);
  assert.equal((await ws.proposal("root")).changes[0]!.id, proposal.changes[0]!.id);
  assert.equal(await backend.journal.latestLiveDecision!("root"), undefined);
});

test("Reject All across paths is undone as one group", async t => {
  const { backend, ws, path, source } = await decisionFixture(t);
  await staged(backend, "review.txt", first);
  await staged(backend, "other.txt", "agent second file\n");
  const proposal = await ws.proposal("root");
  const reject = await backend.publish(await ws.prepareLiveDecision!("root", proposal.revision, [], whole(proposal)));
  const other = join(source, "other.txt");
  assert.equal(await readFile(path, "utf8"), original);
  assert.equal(await readFile(other, "utf8"), "other\n");
  assert.equal((await ws.proposal("root")).changes.length, 0);
  await backend.publish(await ws.prepareLiveDecisionUndo!("root", reject.id));
  assert.equal(await readFile(path, "utf8"), first);
  assert.equal(await readFile(other, "utf8"), "agent second file\n");
  assert.deepEqual((await ws.proposal("root")).changes.map(change => change.id), proposal.changes.map(change => change.id));
  assert.equal(await backend.journal.latestLiveDecision!("root"), undefined);
});

test("mixed same-file decisions and sequential undo preserve unselected hunks and disjoint saves", async t => {
  const { backend, ws, path, open } = await decisionFixture(t);
  await staged(backend, "review.txt", all);
  let proposal = await ws.proposal("root");
  const chosen = proposal.changes[0]!;
  await assert.rejects(ws.prepareLiveDecision!("root", proposal.revision, selectHunk(chosen, 0), selectHunk(chosen, 0)), /overlapping/);
  await writeFile(path, all.replace("manual", "external"));
  const mixed = await backend.publish(await ws.prepareLiveDecision!("root", proposal.revision, selectHunk(chosen, 0), selectHunk(chosen, 1)));
  assert.equal(await readFile(path, "utf8"), first.replace("third", "THIRD").replace("manual", "external"));
  proposal = await ws.proposal("root");
  assert.equal(proposal.changes[0]!.hunks.length, 1);
  const later = await backend.publish(await ws.prepareLiveDecision!("root", proposal.revision, whole(proposal), []));
  await assert.rejects(ws.prepareLiveDecisionUndo!("root", mixed.id), /latest/);
  await writeFile(path, first.replace("third", "THIRD").replace("manual", "later external"));
  const reopened = await open();
  assert.equal((await reopened.journal.latestLiveDecision!("root"))?.id, later.id);
  await reopened.publish(await reopened.workspace.prepareLiveDecisionUndo!("root", later.id));
  assert.equal((await reopened.journal.latestLiveDecision!("root"))?.id, mixed.id);
  await reopened.publish(await reopened.workspace.prepareLiveDecisionUndo!("root", mixed.id));
  assert.equal(await readFile(path, "utf8"), all.replace("manual", "later external"));
  assert.equal((await reopened.workspace.proposal("root")).changes[0]!.hunks.length, 3);
  assert.equal(await reopened.journal.latestLiveDecision!("root"), undefined);
});

test("repeated lines cannot move a selected Reject or its inverse onto an unselected hunk", async t => {
  const { backend, ws, path } = await decisionFixture(t);
  await staged(backend, "review.txt", "A\nB\n");
  await backend.publish(await wholePlan(backend));
  const body = "B\nA\nA\nB\nA\n";
  await staged(backend, "review.txt", body);
  const proposal = await ws.proposal("root");
  const change = proposal.changes[0]!;
  assert.deepEqual(change.hunks.map(hunk => hunk.newStart), [1, 3, 5]);
  const selection: ChangeSelection = [{ changeId: change.id, scope: { kind: "hunks", hunkIds: [change.hunks[0]!.id, change.hunks[1]!.id] } }];
  await writeFile(path, "B\nA\nU\nB\nA\n");
  await assert.rejects(ws.prepareLiveDecision!("root", proposal.revision, [], selection), /overlaps|Cannot safely map/);
  assert.equal(await readFile(path, "utf8"), "B\nA\nU\nB\nA\n");
  await writeFile(path, body);
  const rejected = await backend.publish(await ws.prepareLiveDecision!("root", proposal.revision, [], selection));
  assert.equal(await readFile(path, "utf8"), "A\nB\nA\n");
  await writeFile(path, "A\nB\nexternal\n");
  await backend.publish(await ws.prepareLiveDecisionUndo!("root", rejected.id));
  assert.equal(await readFile(path, "utf8"), "B\nA\nA\nB\nexternal\n");
});

test("new owned edits are not decisions; overlapping new edits and external saves block undo", async t => {
  const { backend, ws, path } = await decisionFixture(t);
  await staged(backend, "review.txt", first);
  const proposal = await ws.proposal("root");
  const kept = await backend.publish(await ws.prepareLiveDecision!("root", proposal.revision, whole(proposal), []));
  await staged(backend, "other.txt", "other agent edit\n");
  assert.equal((await backend.journal.latestLiveDecision!("root"))?.id, kept.id);
  await writeFile(path, first.replace("FIRST", "external overlap"));
  await assert.rejects(ws.prepareLiveDecisionUndo!("root", kept.id), /overlaps/);
  await writeFile(path, first);
  await staged(backend, "review.txt", first.replace("FIRST", "new owned overlap"));
  await assert.rejects(ws.prepareLiveDecisionUndo!("root", kept.id), /overlaps/);
  assert.equal((await ws.proposal("root")).changes.length, 2);
});

test("Undo Keep preserves a later disjoint pending edit on the same path without writing", async t => {
  const { backend, ws, path } = await decisionFixture(t);
  await staged(backend, "review.txt", first);
  const proposal = await ws.proposal("root");
  const kept = await backend.publish(await ws.prepareLiveDecision!("root", proposal.revision, whole(proposal), []));
  await staged(backend, "review.txt", firstSecond);
  const before = await stat(path);
  await backend.publish(await ws.prepareLiveDecisionUndo!("root", kept.id));
  assert.equal((await stat(path)).ino, before.ino);
  assert.equal(await readFile(path, "utf8"), firstSecond);
  assert.equal((await ws.proposal("root")).changes[0]!.hunks.length, 2);
});

test("a stale path aborts an entire live decision group before journaling or changing any file", async t => {
  const { backend, ws, path, source } = await decisionFixture(t);
  await staged(backend, "review.txt", first);
  await staged(backend, "other.txt", "new other\n");
  const proposal = await ws.proposal("root");
  const plan = await ws.prepareLiveDecision!("root", proposal.revision, [], whole(proposal));
  await writeFile(path, first.replace("FIRST", "external"));
  await assert.rejects(backend.publish(plan), /overlaps/);
  assert.equal(await readFile(join(source, "other.txt"), "utf8"), "new other\n");
  assert.equal(await backend.journal.latestLiveDecision!("root"), undefined);
  assert.deepEqual(await backend.journal.listIncomplete("root"), []);
});

test("live snippets are exact, keep mode and baseline, and refuse stale saves", async t => {
  const { backend, ws, path } = await decisionFixture(t);
  await staged(backend, "review.txt", firstSecond, "root", 0o755);
  const proposal = await ws.proposal("root");
  const change = proposal.changes[0]!;
  const hunkId = change.hunks[1]!.id;
  const snapshot = await ws.readLiveHunk!("root", proposal.revision, change.id, hunkId);
  assert.equal(snapshot.content, "SECOND\n");
  assert.equal(await ws.prepareLiveHunkEdit!("root", proposal.revision, change.id, hunkId, snapshot, snapshot.content), undefined);
  await writeFile(path, firstSecond.replace("SECOND", "editor overlap"));
  await assert.rejects(ws.prepareLiveHunkEdit!("root", proposal.revision, change.id, hunkId, snapshot, "changed\n"), /while the editor was open/);
  await writeFile(path, firstSecond.replace("manual", "external"));
  const reopened = await ws.readLiveHunk!("root", proposal.revision, change.id, hunkId);
  const plan = await ws.prepareLiveHunkEdit!("root", proposal.revision, change.id, hunkId, reopened, "edited in Vim\n");
  await backend.publish(plan!);
  assert.equal(await backend.journal.latestLiveDecision!("root"), undefined);
  assert.equal((await stat(path)).mode & 0o777, 0o755);
  const edited = first.replace("second", "edited in Vim").replace("manual", "external");
  assert.equal(await readFile(path, "utf8"), edited);
  const pending = await ws.proposal("root");
  const reject = await backend.publish(await ws.prepareLiveDecision!("root", pending.revision, [], selectHunk(pending.changes[0]!, 1)));
  assert.equal(await readFile(path, "utf8"), first.replace("manual", "external"));
  await backend.publish(await ws.prepareLiveDecisionUndo!("root", reject.id));
  assert.equal(await readFile(path, "utf8"), edited);
  assert.equal((await ws.proposal("root")).changes[0]!.hunks.length, 2);
});

test("a removed snippet starts empty and editing it does not edit context or the baseline", async t => {
  const { backend, ws, path } = await decisionFixture(t);
  await staged(backend, "review.txt", original.replace("second\n", ""));
  let proposal = await ws.proposal("root");
  const change = proposal.changes[0]!;
  const hunkId = change.hunks[0]!.id;
  const empty = await ws.readLiveHunk!("root", proposal.revision, change.id, hunkId);
  assert.equal(empty.content, "");
  await backend.publish((await ws.prepareLiveHunkEdit!("root", proposal.revision, change.id, hunkId, empty, "replacement\n"))!);
  assert.equal(await readFile(path, "utf8"), original.replace("second\n", "replacement\n"));
  proposal = await ws.proposal("root");
  await backend.publish(await ws.prepareLiveDecision!("root", proposal.revision, [], whole(proposal)));
  assert.equal(await readFile(path, "utf8"), original);
});

test("a live decision interrupted after exchange becomes undoable only after explicit recovery", async t => {
  let interrupt = false;
  const { backend, ws, path, open } = await decisionFixture(t, { async fault({ point }) {
    if (interrupt && point === "after-publish-exchange") { interrupt = false; throw new Error("interrupted exchange"); }
  } });
  await staged(backend, "review.txt", first);
  const proposal = await ws.proposal("root");
  interrupt = true;
  await assert.rejects(backend.publish(await ws.prepareLiveDecision!("root", proposal.revision, [], whole(proposal))), /interrupted exchange/);
  assert.equal(await backend.journal.latestLiveDecision!("root"), undefined);
  const [pending] = await backend.journal.listIncomplete("root");
  assert.equal(pending?.status, "recovery-required");
  const reopened = await open();
  await reopened.recover("root", pending!.id);
  assert.equal((await reopened.journal.latestLiveDecision!("root"))?.id, pending!.id);
  await reopened.publish(await reopened.workspace.prepareLiveDecisionUndo!("root", pending!.id));
  assert.equal(await readFile(path, "utf8"), first);
});

test("partial live recovery preserves later saves and does not fence an unrelated staged target", async t => {
  let interrupt = false;
  const { backend, ws, path, source, project } = await decisionFixture(t, { async fault({ point }) {
    if (interrupt && point === "after-publish-exchange") { interrupt = false; throw new Error("interrupted exchange"); }
  } });
  const unrelated = join(project, "unrelated");
  await mkdir(unrelated);
  await writeFile(join(unrelated, "draft.txt"), "before\n");
  await ws.createRootCopy("staged", [{ id: "main", workspaceId: "workspace", publishDirectory: unrelated, publishTargetId: "other-target" }], policy("staged"));
  await staged(backend, "draft.txt", "staged result\n", "staged");
  await staged(backend, "other.txt", "agent other\n");
  await staged(backend, "review.txt", first);
  const proposal = await ws.proposal("root");
  interrupt = true;
  await assert.rejects(backend.publish(await ws.prepareLiveDecision!("root", proposal.revision, [], whole(proposal))), /interrupted exchange/);
  const [entry] = await backend.journal.listIncomplete("root");
  assert.equal(await readFile(join(source, "other.txt"), "utf8"), "other\n");
  await writeFile(path, "later save\n");
  await assert.rejects(backend.recover("root", entry!.id), /Recovery publish content changed/);
  assert.equal(await readFile(path, "utf8"), "later save\n");
  assert.equal((await backend.journal.listIncomplete("root"))[0]!.status, "recovery-required");
  await backend.publish(await wholePlan(backend, "staged"));
  assert.equal(await readFile(join(unrelated, "draft.txt"), "utf8"), "staged result\n");
});

test("child edits stay staged, cannot transfer into a live root, and can be discarded", async t => {
  const { backend, source } = await liveFixture(t);
  const child = "child";
  const snapshot = await backend.workspace.snapshotPermittedState("root");
  await backend.workspace.createChildCopy(child, snapshot, policy(child));
  await staged(backend, "dirty.txt", "child draft\n", child);
  assert.equal(await readFile(join(source, "dirty.txt"), "utf8"), "dirty user baseline\n");
  assert.equal((await backend.workspace.proposal("root")).changes.length, 0);
  await assert.rejects(wholePlan(backend, child, "child-merge"), /Child changes remain staged/);
  const proposal = await backend.workspace.proposal(child);
  await backend.publish(await backend.workspace.prepareReject!(child, proposal.revision, whole(proposal)));
  assert.equal((await backend.workspace.proposal(child)).changes.length, 0);
});

test("native command launch sees the live mirror read-only and can write only to private temp", async t => {
  const { backend, source, project } = await liveFixture(t);
  await staged(backend, "dirty.txt", "live test input\n");
  const copy = await backend.workspace.currentWorkingCopy("root");
  const requestScope = await backend.workspace.commandScope("root", policy());
  const stage = requestScope.mounts[0]!.hostPath;
  const mounts = requestScope.mounts.map(mount => ({ ...mount, guestPath: mount.hostPath }));
  const command: CommandRequest = { id: "test-command", agentId: "root", copyId: copy.id, cwd: stage, mounts, env: {},
    command: "run-test", timeoutMs: 1000, maxOutputBytes: 4096, network: "off" };
  const proof = async (r: CommandRequest) => {
    const request = { id: r.id, agentId: r.agentId, operation: "command" as const, toolId: "bash", target: { kind: "command" as const, copyId: r.copyId,
      cwd: { workspaceId: "workspace", rootId: "main", path: "" } }, parameters: { command: r.command, timeoutMs: r.timeoutMs,
      maxOutputBytes: r.maxOutputBytes, network: r.network, scope: { mounts: r.mounts.map(({ hostPath, guestPath, writable, logicalPrefix }) => ({ hostPath, guestPath, writable, ...(logicalPrefix ? { logicalPrefix } : {}) })), cwd: r.cwd, env: { ...r.env } } } };
    return { request, policyRevision: policy().revision, target: await backend.workspace.resolveTarget(request, policy()) };
  };
  let scratch: string | undefined;
  let completion: Promise<number>;
  const os = new OsCommandBackend({ stagingDirectory: join(backend.privateDirectory, "workspace", "copies"),
    readOnlyProject: () => project, permittedMounts: async () => mounts, denyProtected: [], revalidateAuthorization: async () => {}, systemReadPaths: [],
    runtimeModule: "data:text/javascript,export const SandboxManager={checkDependencies(){},initialize(){},wrapWithSandbox(){},cleanupAfterCommand(){},reset(){}}",
    supervisor: { probe: async () => true, dispose: async () => {}, completion: async () => completion,
      launch() {
        const input = new PassThrough(), stdout = new PassThrough(), stderr = new PassThrough();
        completion = (async () => {
          const chunks: Buffer[] = [];
          for await (const chunk of input) chunks.push(Buffer.from(chunk));
          const { scope } = JSON.parse(Buffer.concat(chunks).toString()) as { scope: NativeScope };
          const { filesystem } = runtimeConfig(scope) as { filesystem: { allowRead: string[]; allowWrite: string[]; denyWrite: string[] } };
          scratch = scope.env.TMPDIR!;
          assert.equal(scope.cwd, stage);
          assert.deepEqual(filesystem.allowRead, [stage, scratch]);
          assert.deepEqual(filesystem.allowWrite, [scratch]);
          assert.ok(filesystem.denyWrite.includes(project));
          assert.equal(await readFile(join(scope.cwd, "dirty.txt"), "utf8"), "live test input\n");
          await writeFile(join(scratch, "test-artifact"), "generated\n");
          stdout.write("test passed");
          return 0;
        })();
        return Object.assign(new EventEmitter(), { stdout, stderr, stdio: [null, stdout, stderr, input] }) as unknown as ChildProcess;
      },
    },
  });
  const result = await os.run(command, { authorization: await proof(command) });
  assert.equal(result.stdout, "test passed");
  assert.ok(scratch);
  await assert.rejects(stat(scratch), { code: "ENOENT" });
  await assert.rejects(os.runScopedOnce(command, { authorization: await proof(command) }, {
    writePaths: [stage], validateOnce: async () => assert.fail("unsafe retry should not consume grant"),
  }), /Live commands cannot use network or retry grants\./);
  const proposal = await backend.workspace.proposal("root");
  await backend.publish(await backend.workspace.prepareReject!("root", proposal.revision, whole(proposal)));
  assert.equal(await readFile(join(source, "dirty.txt"), "utf8"), "dirty user baseline\n");
  await writeFile(join(source, "untracked-test-input.txt"), "not in the mirror\n");
  await assert.rejects(backend.workspace.commandScope("root", policy()), /including untracked files.*No command ran/);
});

test("manual saves do not become pending edits; an overlapping save blocks Keep, Reject, and subsequent writes", async t => {
  const { backend, source } = await liveFixture(t);
  await staged(backend, "dirty.txt", "agent edit\n");
  const dirty = join(source, "dirty.txt"); const other = join(source, "other.txt");
  const plan = await wholePlan(backend);
  await writeFile(dirty, "manual overlap\n");
  await writeFile(other, "unrelated manual save\n");
  const proposal = await backend.workspace.proposal("root");
  assert.deepEqual(proposal.changes.map(({ before }) => before[0]!.file.path), ["dirty.txt"]);
  await assert.rejects(backend.publish(plan), /overlaps/);
  await assert.rejects(backend.workspace.prepareReject!("root", proposal.revision, whole(proposal)), /overlaps/);
  await assert.rejects(staged(backend, "dirty.txt", "try again\n"), /changed outside review/);
  assert.equal(await readFile(dirty, "utf8"), "manual overlap\n");
  assert.equal(await readFile(other, "utf8"), "unrelated manual save\n");
});

test("a manual save after native preparation abandons an untouched intent and does not fence later writes", async t => {
  let save: string | undefined;
  const { backend, source } = await liveFixture(t, { async fault({ point }) {
    if (point === "after-publish-preflight" && save) {
      const path = save; save = undefined;
      await writeFile(path, "editor save\n");
    }
  } });
  save = join(source, "dirty.txt");
  // The pinned preflight must check the image again after asynchronous hooks.
  await assert.rejects(staged(backend, "dirty.txt", "agent write\n"), /Destination changed/);
  assert.deepEqual(await backend.journal.listIncomplete("root"), []);
  assert.equal(await readFile(join(source, "dirty.txt"), "utf8"), "editor save\n");
  await staged(backend, "other.txt", "next write\n");
  assert.equal(await readFile(join(source, "other.txt"), "utf8"), "next write\n");
});

test("live checkout binding rejects a changed HEAD but tolerates index refresh", async t => {
  const { backend, source } = await workspaceFixture(t, { "dirty.txt": "original\n" }, {
    gitAdapter: { async detect() { return false; }, async prepare() { throw new Error("Never run a Git command"); } },
  });
  const git = join(source, ".git");
  await mkdir(join(git, "objects"), { recursive: true });
  await mkdir(join(git, "refs", "heads"), { recursive: true });
  for (const ref of ["one", "two"]) await writeFile(join(git, "refs", "heads", ref), `${"a".repeat(40)}\n`);
  await writeFile(join(git, "HEAD"), "ref: refs/heads/one\n");
  await writeFile(join(git, "index"), "index fixture bytes\n");
  await backend.workspace.createRootCopy("root", [{ id: "main", workspaceId: "workspace", publishDirectory: source, publishTargetId: "user-files" }], policy(), "live");
  await staged(backend, "dirty.txt", "live edit\n");
  const pending = await backend.workspace.proposal("root");
  const reject = await backend.workspace.prepareReject!("root", pending.revision, whole(pending));
  await writeFile(join(git, "HEAD"), "ref: refs/heads/two\n");
  await assert.rejects(backend.publish(reject), /different Git checkout or index/);
  assert.equal(await readFile(join(source, "dirty.txt"), "utf8"), "live edit\n");
  assert.equal(await readFile(join(git, "index"), "utf8"), "index fixture bytes\n");
  await backend.workspace.createRootCopy("other", [{ id: "main", workspaceId: "workspace", publishDirectory: source, publishTargetId: "user-files" }], policy("other"), "live");
  await writeFile(join(git, "index"), "updated outside live review\n");
  assert.equal((await backend.workspace.proposal("other")).changes.length, 0);
  assert.equal(await readFile(join(source, "dirty.txt"), "utf8"), "live edit\n");
});

for (const kind of ["replace", "add", "add-with-editor-save"] as const) {
test(`a HEAD switch at native exchange handles ${kind} and retains recovery evidence`, async t => {
  let head: string | undefined;
  const { backend, source } = await workspaceFixture(t, { "dirty.txt": "original\n" }, {
    gitAdapter: { async detect() { return false; }, async prepare() { throw new Error("Never run a Git command"); } },
    async fault({ point }) {
      if (point === "after-publish-exchange" && head) {
        await writeFile(head, `${"b".repeat(40)}\n`);
        if (kind === "add-with-editor-save") await writeFile(join(source, "added.txt"), "editor save\n");
      }
    },
  });
  const git = join(source, ".git");
  await mkdir(join(git, "objects"), { recursive: true });
  await mkdir(join(git, "refs"), { recursive: true });
  head = join(git, "HEAD");
  await writeFile(head, `${"a".repeat(40)}\n`);
  await backend.workspace.createRootCopy("root", [{ id: "main", workspaceId: "workspace", publishDirectory: source, publishTargetId: "user-files" }], policy(), "live");
  await assert.rejects(staged(backend, kind === "replace" ? "dirty.txt" : "added.txt", "agent edit\n"), (error: unknown) => {
    assert.ok(error instanceof AtomicMutationConflictError);
    assert.ok(error.cause instanceof Error);
    assert.match(error.cause.message, /different Git checkout/);
    return true;
  });
  assert.equal(await readFile(join(source, "dirty.txt"), "utf8"), "original\n");
  if (kind === "add") await assert.rejects(stat(join(source, "added.txt")), { code: "ENOENT" });
  if (kind === "add-with-editor-save") assert.equal(await readFile(join(source, "added.txt"), "utf8"), "editor save\n");
  const pending = await backend.journal.listIncomplete("root");
  assert.equal(pending[0]?.status, "recovery-required");
  const [evidence] = await backend.recoveryDetails("root", pending[0]!.id);
  assert.equal(evidence?.area, "publish");
  const artifact = kind === "replace" ? "slot" : kind === "add" ? "restore-addition" : "incoming";
  assert.ok(evidence.retained.some(entry => entry.name === artifact));
});
}

test("live review refuses elevated project modes without changing bytes or permissions", async t => {
  const { backend, source } = await liveFixture(t);
  const path = join(source, "dirty.txt");
  await chmod(path, 0o1755);
  assert.equal((await stat(path)).mode & 0o7777, 0o1755);
  await assert.rejects(staged(backend, "dirty.txt", "must not replace\n"), /Elevated file mode/);
  assert.equal((await stat(path)).mode & 0o7777, 0o1755);
  assert.equal(await readFile(path, "utf8"), "dirty user baseline\n");
});

test("reopening after an interrupted exchange does not infer ownership; explicit recovery commits the pending change", async t => {
  let fault = true;
  const { backend, source, open } = await liveFixture(t, { async fault({ point }) {
    if (fault && point === "after-publish-exchange") { fault = false; throw new Error("interrupted exchange"); }
  } });
  await assert.rejects(staged(backend, "dirty.txt", "agent edit\n"), /interrupted exchange/);
  assert.equal(await readFile(join(source, "dirty.txt"), "utf8"), "agent edit\n");
  await backend.close();
  const reopened = await open();
  assert.equal((await reopened.workspace.proposal("root")).changes.length, 0);
  await assert.rejects(staged(reopened, "other.txt", "must not write\n"), /requires recovery/);
  const entries = await reopened.journal.listIncomplete("root");
  assert.equal(entries.length, 1);
  await reopened.recover("root", entries[0]!.id);
  const proposal = await reopened.workspace.proposal("root");
  assert.equal(proposal.changes.length, 1);
  await reopened.publish(await reopened.workspace.prepareReject!("root", proposal.revision, whole(proposal)));
  assert.equal(await readFile(join(source, "dirty.txt"), "utf8"), "dirty user baseline\n");
});
