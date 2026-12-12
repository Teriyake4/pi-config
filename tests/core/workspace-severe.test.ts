import assert from "node:assert/strict";
import { execFile, fork } from "node:child_process";
import { promisify } from "node:util";
import type { ChildProcess } from "node:child_process";
import { chmod, lstat, mkdir, readFile, rename, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import type { TestContext } from "node:test";
import { openAtomicJsonStore } from "../../core/store/index.ts";
import { atomicWriteFile, AtomicMutationConflictError, StoreLockedError } from "../../core/store/files.ts";
import { file, policy, staged, wholePlan, workspaceFixture } from "./workspace-fixtures.ts";

interface Worker { child: ChildProcess; ready: Promise<{ journalId?: string }>; exited: Promise<{ signal: NodeJS.Signals | null }> }
function worker(t: TestContext, mode: string, project: string): Worker {
  const child = fork(fileURLToPath(new URL("./workspace-sigkill-worker.ts", import.meta.url)), [mode, project], {
    execArgv: ["--experimental-strip-types"], stdio: ["ignore", "pipe", "pipe", "ipc"],
  });
  let output = "";
  child.stdout!.on("data", (bytes: Buffer) => { output += bytes.toString(); });
  child.stderr!.on("data", (bytes: Buffer) => { output += bytes.toString(); });
  const exited = new Promise<{ signal: NodeJS.Signals | null }>((resolve, reject) => {
    child.once("exit", (_code, signal) => resolve({ signal })); child.once("error", reject);
  });
  const message = new Promise<{ journalId?: string }>((resolve, reject) => {
    child.once("message", (value) => {
      if (typeof value === "object" && value !== null && "kind" in value && value.kind === "ready") resolve(value as { journalId?: string });
      else reject(new Error("Unexpected worker message"));
    });
  });
  const ready = Promise.race([message, exited.then(() => { throw new Error(`Worker exited before checkpoint: ${output}`); }),
    new Promise<never>((_resolve, reject) => { const timer = setTimeout(() => reject(new Error(`Worker checkpoint timed out: ${output}`)), 10000); timer.unref(); })]);
  t.after(async () => { if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL"); await exited; });
  return { child, ready, exited };
}

for (const deletion of [false, true]) {
  test(`severe ancestor race: pinned ${deletion ? "delete" : "replace"} never follows a swapped destination parent`, async (t) => {
    let swapped = false;
    const f = await workspaceFixture(t, { "nested/victim.txt": "matching baseline\n" }, {
      async fault(context) {
        if (context.point === "after-publish-preflight" && !swapped) {
          swapped = true;
          await rename(join(f.source, "nested"), join(f.project, "moved-parent"));
          await symlink(join(f.project, "unapproved"), join(f.source, "nested"));
        }
      },
    });
    await mkdir(join(f.project, "unapproved"));
    await writeFile(join(f.project, "unapproved/victim.txt"), "matching baseline\n");
    await f.create();
    await staged(f.backend, "nested/victim.txt", deletion ? null : "agent version\n");
    await assert.rejects(f.backend.publish(await wholePlan(f.backend)), AtomicMutationConflictError);
    assert.equal(swapped, true);
    assert.equal(await readFile(join(f.project, "unapproved/victim.txt"), "utf8"), "matching baseline\n");
    assert.equal(await readFile(join(f.project, "moved-parent/victim.txt"), "utf8"), "matching baseline\n");
    assert.equal((await f.backend.journal.listIncomplete("root"))[0]!.status, "recovery-required");
  });
}

for (const deletion of [false, true]) {
  test(`severe editor race: ${deletion ? "quarantine deletion" : "atomic exchange"} preserves the real outgoing save and reports conflict`, async (t) => {
    let saved = false;
    const f = await workspaceFixture(t, { "a.txt": "baseline\n" }, {
      async fault(context) {
        if (context.point === "after-publish-preflight" && !saved) {
          saved = true;
          const temporary = join(f.source, "editor-save");
          await writeFile(temporary, "EDITOR SAVE\n", { mode: 0o640 });
          await rename(temporary, join(f.source, "a.txt"));
        }
      },
    });
    await f.create();
    await staged(f.backend, "a.txt", deletion ? null : "AGENT VERSION\n");
    await assert.rejects(f.backend.publish(await wholePlan(f.backend)), AtomicMutationConflictError);
    assert.equal(await readFile(join(f.source, "a.txt"), "utf8"), "EDITOR SAVE\n");
    assert.equal((await lstat(join(f.source, "a.txt"))).mode & 0o777, 0o640);
    const pending = (await f.backend.journal.listIncomplete("root"))[0]!;
    const details = await f.backend.recoveryDetails("root", pending.id);
    const versions: string[] = [];
    for (const recovery of details) for (const retained of recovery.retained) {
      if (retained.image?.content) versions.push(Buffer.from(await f.backend.blobs.get(retained.image.content)).toString());
    }
    assert.ok(versions.includes("EDITOR SAVE\n"));
    if (!deletion) assert.ok(versions.includes("AGENT VERSION\n"));
    await assert.rejects(f.backend.recover("root", pending.id), /conflict resolution/);
    assert.equal(await readFile(join(f.source, "a.txt"), "utf8"), "EDITOR SAVE\n");
  });
}

test("severe metadata race: generic atomic write verifies displaced data instead of silently overwriting an editor", async (t) => {
  const f = await workspaceFixture(t, {});
  const path = join(f.project, "metadata.json");
  await writeFile(path, "old", { mode: 0o600 });
  await assert.rejects(atomicWriteFile(path, Buffer.from("agent"), {
    afterPreflight: async () => { const temporary = join(f.project, "save"); await writeFile(temporary, "editor", { mode: 0o600 }); await rename(temporary, path); },
  }), (error: unknown) => error instanceof AtomicMutationConflictError && error.retained.some((entry) => entry.entry.bytes?.toString() === "editor"));
  assert.equal(await readFile(path, "utf8"), "editor");
});

for (const deletion of [false, true]) {
  test(`severe second-editor race: ${deletion ? "delete" : "replace"} retains every displaced save and preserves the newest visible version`, async (t) => {
    let first = false; let second = false;
    const f = await workspaceFixture(t, { "a.txt": "baseline\n" }, {
      async fault(context) {
        const save = async (text: string): Promise<void> => { const temporary = join(f.source, "editor-save"); await writeFile(temporary, text); await rename(temporary, join(f.source, "a.txt")); };
        if (context.point === "after-publish-preflight" && !first) { first = true; await save("first editor\n"); }
        if (context.point === "after-publish-exchange" && !second) { second = true; await save("LATEST EDITOR\n"); }
      },
    });
    await f.create();
    await staged(f.backend, "a.txt", deletion ? null : "agent\n");
    await assert.rejects(f.backend.publish(await wholePlan(f.backend)), AtomicMutationConflictError);
    assert.equal(await readFile(join(f.source, "a.txt"), "utf8"), "LATEST EDITOR\n");
    const pending = (await f.backend.journal.listIncomplete("root"))[0]!;
    const versions: string[] = [];
    for (const recovery of await f.backend.recoveryDetails("root", pending.id)) for (const retained of recovery.retained) {
      if (retained.image?.content) versions.push(Buffer.from(await f.backend.blobs.get(retained.image.content)).toString());
    }
    assert.ok(versions.includes("first editor\n"));
    if (!deletion) { assert.ok(versions.includes("LATEST EDITOR\n")); assert.ok(versions.includes("agent\n")); }
  });
}

test("severe native availability: managed backend startup fails explicitly when the native build is unavailable", async (t) => {
  const f = await workspaceFixture(t, {});
  const module = new URL("../../core/workspace/service.ts", import.meta.url).href;
  const source = `Object.defineProperty(process, "arch", { value: "missing-test-build" }); const { createWorkspaceServices } = await import(${JSON.stringify(module)}); try { await createWorkspaceServices({ projectDirectory: ${JSON.stringify(f.project)}, privateDirectory: ${JSON.stringify(join(f.project, "missing-native"))}, policyResolver: async () => { throw new Error("must not reach policy"); } }); throw new Error("unsafe fallback"); } catch (error) { if (error.name !== "NativeSafetyUnavailableError") throw error; console.log(error.name); }`;
  const result = await promisify(execFile)(process.execPath, ["--experimental-strip-types", "--input-type=module", "-e", source], { timeout: 10000 });
  assert.match(result.stdout, /NativeSafetyUnavailableError/);
});

test("severe hidden-mode acceptance: selecting every content hunk never selects draft metadata", async (t) => {
  const f = await workspaceFixture(t, { "a.txt": "before\n" });
  await chmod(join(f.source, "a.txt"), 0o600);
  const copy = await f.create();
  await staged(f.backend, "a.txt", "after\n", "root", 0o666);
  const proposal = await f.backend.workspace.proposal("root");
  const change = proposal.changes[0]!;
  const plan = await f.backend.workspace.preparePublish("root", proposal.revision, [{ changeId: change.id, scope: { kind: "hunks", hunkIds: change.hunks.map((hunk) => hunk.id) } }], "accept");
  await f.backend.publish(plan);
  assert.equal(await readFile(join(f.source, "a.txt"), "utf8"), "after\n");
  assert.equal((await lstat(join(f.source, "a.txt"))).mode & 0o777, 0o600);
  assert.equal((await lstat(join(copy.roots[0]!.stagedDirectory, "a.txt"))).mode & 0o777, 0o666);
  const remaining = await f.backend.workspace.proposal("root");
  assert.equal(remaining.changes.length, 1);
  assert.equal(remaining.changes[0]!.hunks.length, 0);
  await f.backend.publish(await wholePlan(f.backend));
  assert.equal((await lstat(join(f.source, "a.txt"))).mode & 0o777, 0o666);
});

test("severe SIGKILL: an actual killed metadata-lock owner cannot block reopen or lose the previous committed state", { timeout: 15000 }, async (t) => {
  const f = await workspaceFixture(t, {});
  const options = { projectDirectory: f.project, directory: join(f.project, "kill-metadata"), initialValue: { count: 0 }, lockTimeoutMs: 100 };
  const store = await openAtomicJsonStore(options);
  t.after(() => store.close());
  const running = worker(t, "metadata", f.project);
  await running.ready;
  await assert.rejects(store.transaction((draft) => { draft.count++; }), StoreLockedError);
  running.child.kill("SIGKILL");
  assert.equal((await running.exited).signal, "SIGKILL");
  const reopened = await openAtomicJsonStore(options);
  assert.equal((await reopened.read()).value.count, 0);
  await reopened.transaction((draft) => { draft.count++; });
  assert.equal((await reopened.read()).value.count, 1);
  await reopened.close();
});

test("severe SIGKILL: metadata exchange is reconciled even when death precedes its verification receipt", { timeout: 15000 }, async (t) => {
  const f = await workspaceFixture(t, {});
  const options = { projectDirectory: f.project, directory: join(f.project, "kill-metadata"), initialValue: { count: 0 }, lockTimeoutMs: 100 };
  const store = await openAtomicJsonStore(options);
  t.after(() => store.close());
  const running = worker(t, "metadata-gap", f.project);
  await running.ready;
  await assert.rejects(store.transaction((draft) => { draft.count++; }), StoreLockedError);
  running.child.kill("SIGKILL");
  assert.equal((await running.exited).signal, "SIGKILL");
  const reopened = await openAtomicJsonStore(options);
  assert.equal((await reopened.read()).value.count, 1);
  await reopened.transaction((draft) => { draft.count++; });
  assert.equal((await reopened.read()).value.count, 2);
  await reopened.close();
});

for (const mode of ["live-before", "live-gap", "live-progress"]) {
  test(`severe SIGKILL: ${mode} recovers one live write without inferring ownership`, { timeout: 20000 }, async (t) => {
    const f = await workspaceFixture(t, { "a.txt": "dirty baseline\n", "b.txt": "b\n" });
    const running = worker(t, mode, f.project);
    const checkpoint = await running.ready;
    assert.ok(checkpoint.journalId);
    assert.equal(await readFile(join(f.source, "a.txt"), "utf8"), mode === "live-before" ? "dirty baseline\n" : "A\n");
    running.child.kill("SIGKILL");
    assert.equal((await running.exited).signal, "SIGKILL");
    const reopened = await f.open();
    assert.equal((await reopened.workspace.proposal("root")).changes.length, 0);
    await reopened.recover("root", checkpoint.journalId);
    assert.equal(await readFile(join(f.source, "a.txt"), "utf8"), "A\n");
    assert.equal(await readFile(join(f.source, "b.txt"), "utf8"), "b\n");
    assert.equal((await reopened.workspace.proposal("root")).changes.length, 1);
    assert.deepEqual(await reopened.journal.listIncomplete("root"), []);
  });
}

for (const mode of ["live-before", "live-prepared"]) {
  test(`severe SIGKILL: ${mode} abandons untouched intent after a manual save`, { timeout: 20000 }, async t => {
    const f = await workspaceFixture(t, { "a.txt": "dirty baseline\n", "b.txt": "b\n" });
    const running = worker(t, mode, f.project);
    const checkpoint = await running.ready;
    assert.ok(checkpoint.journalId);
    running.child.kill("SIGKILL");
    assert.equal((await running.exited).signal, "SIGKILL");
    await writeFile(join(f.source, "a.txt"), "manual save\n");
    const reopened = await f.open();
    if (mode === "live-prepared") assert.equal((await reopened.recover("root", checkpoint.journalId)).status, "rolled-back");
    await staged(reopened, "b.txt", "unrelated live edit\n");
    assert.equal(await readFile(join(f.source, "a.txt"), "utf8"), "manual save\n");
    assert.equal(await readFile(join(f.source, "b.txt"), "utf8"), "unrelated live edit\n");
    assert.deepEqual(await reopened.journal.listIncomplete("root"), []);
  });
}

for (const mode of ["publish-progress", "publish-gap"]) {
  test(`severe SIGKILL: ${mode} releases publish locks and reconciles durable outgoing evidence`, { timeout: 20000 }, async (t) => {
    const f = await workspaceFixture(t, { "a.txt": "a\n", "b.txt": "b\n" });
    const running = worker(t, mode, f.project);
    const checkpoint = await running.ready;
    assert.ok(checkpoint.journalId);
    assert.equal(await readFile(join(f.source, "a.txt"), "utf8"), "A\n");
    assert.equal(await readFile(join(f.source, "b.txt"), "utf8"), "b\n");
    running.child.kill("SIGKILL");
    assert.equal((await running.exited).signal, "SIGKILL");
    const reopened = await f.open();
    await reopened.recover("root", checkpoint.journalId);
    assert.equal(await readFile(join(f.source, "a.txt"), "utf8"), "A\n");
    assert.equal(await readFile(join(f.source, "b.txt"), "utf8"), "B\n");
    assert.deepEqual(await reopened.journal.listIncomplete("root"), []);
    assert.equal((await reopened.workspace.proposal("root")).changes.length, 0);
  });
}
