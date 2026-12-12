import assert from "node:assert/strict";
import { closeSync, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, symlinkSync, utimesSync, writeFileSync, writeSync } from "node:fs";
import { chmod, lstat, mkdir, readdir, readFile, rename, symlink, unlink, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import test from "node:test";
import { nativeSafety } from "../../native/index.ts";
import { file, policy, staged, whole, wholePlan, workspaceFixture } from "./workspace-fixtures.ts";

test("workspace: captures actual dirty/untracked bytes and modes, excluding credentials, dependencies and symlinks", async (t) => {
  const f = await workspaceFixture(t, { "dirty.txt": "actual dirty disk\n", "untracked.txt": "new\n", "run.sh": "#!/bin/sh\n", ".env": "SECRET", "node_modules/secret": "SECRET", ".harness/secret": "SECRET", "credentials.json": "SECRET" });
  await chmod(join(f.source, "run.sh"), 0o755);
  await symlink(join(f.source, "dirty.txt"), join(f.source, "linked.txt"));
  const copy = await f.create();
  const files = await f.backend.workspace.listReadableFiles("root", copy.id);
  assert.deepEqual(files.map((entry) => entry.file.path).sort(), ["dirty.txt", "run.sh", "untracked.txt"]);
  assert.equal((await f.backend.workspace.readAllowedFile("root", file("dirty.txt"), { maxBytes: 100 })).text, "actual dirty disk\n");
  assert.equal((await lstat(join(copy.roots[0]!.stagedDirectory, "run.sh"))).mode & 0o777, 0o755);
  assert.equal((await f.backend.workspace.proposal("root")).changes.length, 0);
  for (const path of [".env", "credentials.json", "../outside", "/outside", "nested/../../outside"]) {
    await assert.rejects(f.backend.workspace.readAllowedFile("root", file(path), { maxBytes: 10 }));
  }
});

test("workspace: public blob/write API, ranges, completion, dynamic permission revocation and stable workspace ceiling", async (t) => {
  const f = await workspaceFixture(t, { "path with spaces.txt": "first\nsecond\nthird\n" });
  const copy = await f.create();
  await staged(f.backend, "nested/new.txt", "new\n");
  assert.equal((await f.backend.workspace.readAllowedFile("root", file("path with spaces.txt"), { maxBytes: 100, range: { startLine: 2, endLine: 2 } })).text, "second\n");
  assert.equal((await f.backend.workspace.completeReadablePaths("root", "path ", 10))[0]!.display, "path with spaces.txt");
  // Files-only filter runs before the limit: folders never consume range-query slots.
  for (let index = 0; index < 5; index++) await staged(f.backend, `a-deep/n${index}.txt`, "x\n");
  assert.deepEqual((await f.backend.workspace.completeReadablePaths("root", "", 2, { kind: "file" })).map((item) => item.display), ["a-deep/n0.txt", "a-deep/n1.txt"]);
  // A folder that is only traversable toward a permitted child is not itself suggested; its readable children still are.
  f.policies.set("root", { ...policy(), read: [{ rootId: "main", relativePrefix: "", effect: "prompt" }, { rootId: "main", relativePrefix: "a-deep/n1.txt", effect: "allow" }] });
  assert.deepEqual((await f.backend.workspace.completeReadablePaths("root", "a-deep", 10, { match: "name-or-path" })).map((item) => item.display), ["a-deep/n1.txt"]);
  f.policies.delete("root");
  // Policy changes between the completion's first read and later reads: never advertise under a stale snapshot.
  const denyParent = { ...policy(), revision: "deny-parent", read: [{ rootId: "main", relativePrefix: "", effect: "allow" as const }, { rootId: "main", relativePrefix: "a-deep", effect: "deny" as const }, { rootId: "main", relativePrefix: "a-deep/n1.txt", effect: "allow" as const }] };
  const allowAll = { ...policy(), revision: "allow-all" };
  let reads = 0;
  const get = f.policies.get.bind(f.policies);
  f.policies.get = (id: string) => id === "root" ? (reads++ === 0 ? denyParent : allowAll) : get(id);
  await assert.rejects(f.backend.workspace.completeReadablePaths("root", "a-deep", 10, { match: "name-or-path" }), /policy changed/);
  f.policies.get = get;
  const unicode = await staged(f.backend, "unicode.txt", "😀é\n");
  assert.ok(unicode.content);
  assert.equal((await f.backend.workspace.readAllowedFile("root", file("unicode.txt"), { maxBytes: 3 })).text, "");
  await assert.rejects(f.backend.workspace.listReadableFiles("other", copy.id));
  f.policies.set("root", { ...policy(), revision: "revoked", read: [], write: [] });
  assert.equal((await f.backend.workspace.policyFor("root")).revision, "root-policy-1");
  await assert.rejects(f.backend.workspace.readAllowedFile("root", file("path with spaces.txt"), { maxBytes: 100 }), /permission denied/);
  assert.deepEqual(await f.backend.workspace.listReadableFiles("root", copy.id), []);
});

test("workspace preview: only the cwd root, shallow files, preferred first, nested preferred last, never other roots or protected", async (t) => {
  const f = await workspaceFixture(t, { "b.txt": "b\n", "a.txt": "a\n", ".env": "SECRET", "deep/x/nested.txt": "n\n", "deep/other.txt": "o\n" });
  const extra = join(f.project, "extra");
  await mkdir(extra);
  await writeFile(join(extra, "aaa-other-root.txt"), "x\n");
  const created = await f.backend.workspace.createRootCopy("root", [
    { id: "main", workspaceId: "workspace", publishDirectory: f.source, publishTargetId: "user-files" },
    { id: "extra", workspaceId: "workspace", publishDirectory: extra, publishTargetId: "extra-files" },
  ], policy());
  const preview = (cwd: string, preferred: { path: string; rootId?: string }[] = [], limit = 3) =>
    f.backend.workspace.previewReadableFiles!("root", { cwd, preferred, limit }).then((rows) => rows.map((row) => `${row.file.rootId}:${row.display}`));
  assert.deepEqual(await preview(f.source, [], 5), ["main:a.txt", "main:b.txt", "main:deep/"], "shallow only: readable top-level files and folders, no nested files, no protected, no other root");
  assert.deepEqual(await preview(f.source, [{ path: "b.txt" }, { path: "deep/x/nested.txt" }, { path: "aaa-other-root.txt", rootId: "extra" }, { path: "missing.txt" }, { path: ".env" }], 5),
    ["main:b.txt", "main:a.txt", "main:deep/", "main:deep/x/nested.txt"], "preferred cwd files lead; nested preferred fills; other-root/absent/protected dropped");
  // Readable empty folder is listed; a folder only traversable toward a permitted child is not.
  await mkdir(join(created.roots[0]!.stagedDirectory, "empty"));
  f.policies.set("root", { ...policy(), read: [{ rootId: "main", relativePrefix: "", effect: "allow" }, { rootId: "main", relativePrefix: "deep", effect: "prompt" }, { rootId: "main", relativePrefix: "deep/other.txt", effect: "allow" }] });
  assert.deepEqual(await preview(f.source, [], 5), ["main:a.txt", "main:b.txt", "main:empty/"]);
  f.policies.delete("root");
  assert.deepEqual(await preview(f.source, [{ path: "b.txt" }], 1), ["main:b.txt"]);
  assert.deepEqual(await preview(extra), ["extra:aaa-other-root.txt"]);
  assert.deepEqual(await preview(join(f.source, "deep")), [], "cwd that is not exactly an approved root fails closed");
  assert.deepEqual(await preview(f.project), []);
  f.policies.set("root", { ...policy(), read: [{ rootId: "main", relativePrefix: "", effect: "allow" }, { rootId: "main", relativePrefix: "b.txt", effect: "deny" }] });
  assert.deepEqual(await preview(f.source, [{ path: "b.txt" }]), ["main:a.txt", "main:deep/", "main:empty/"], "current policy is applied");
  const aborted = AbortSignal.abort();
  await assert.rejects(f.backend.workspace.previewReadableFiles!("root", { cwd: f.source, preferred: [], limit: 3, signal: aborted }));
});

test("workspace exact completion: probes only the named path per root, kinds, hidden, empty folders, denied and unsafe fail closed", async (t) => {
  const f = await workspaceFixture(t, { "src/app.ts": "m\n", "src/app.ts.bak": "noise\n", "src-app.ts": "noise\n", "lib/app.ts/x": "m\n", ".cfg/app.ts": "m\n" });
  const extra = join(f.project, "extra");
  for (const path of ["src", "lib", ".cfg"]) await mkdir(join(extra, path), { recursive: true });
  for (const path of ["src/app.ts", "src/app.tsx", "lib/app.ts", ".cfg/app.ts"]) await writeFile(join(extra, path), "e\n");
  const created = await f.backend.workspace.createRootCopy("root", [
    { id: "main", workspaceId: "workspace", publishDirectory: f.source, publishTargetId: "user-files" },
    { id: "extra", workspaceId: "workspace", publishDirectory: extra, publishTargetId: "extra-files" },
  ], policy());
  const exact = (query: string, limit = 2, options: { kind?: "file" | "directory"; hidden?: "exclude" } = {}) =>
    f.backend.workspace.completeReadablePaths("root", query, limit, { match: "exact", ...options }).then((rows) => rows.map((row) => `${row.file.rootId}:${row.file.path}:${row.display}`));
  assert.deepEqual(await exact("src/app.ts"), ["main:src/app.ts:src/app.ts", "extra:src/app.ts:src/app.ts"], "both roots despite fuzzy-collision noise");
  assert.deepEqual(await exact("src/app.ts", 1), ["main:src/app.ts:src/app.ts"]);
  assert.deepEqual(await exact("lib/app.ts"), ["main:lib/app.ts:lib/app.ts/", "extra:lib/app.ts:lib/app.ts"]);
  assert.deepEqual(await exact("lib/app.ts", 2, { kind: "file" }), ["extra:lib/app.ts:lib/app.ts"], "kind filters before limit");
  assert.deepEqual(await exact("lib/app.ts/", 2, { kind: "directory" }), ["main:lib/app.ts:lib/app.ts/"]);
  assert.deepEqual(await exact(".cfg/app.ts"), ["main:.cfg/app.ts:.cfg/app.ts", "extra:.cfg/app.ts:.cfg/app.ts"]);
  assert.deepEqual(await exact(".cfg/app.ts", 2, { hidden: "exclude" }), []);
  assert.deepEqual(await exact("missing.ts"), []);
  assert.deepEqual(await exact(".env"), [], "protected paths are never suggested");
  await mkdir(join(created.roots[1]!.stagedDirectory, "empty"));
  assert.deepEqual(await exact("empty", 2, { kind: "directory" }), ["extra:empty:empty/"], "authorized empty folder");
  // Denied in one root, and a folder only traversable toward a permitted child: omitted.
  f.policies.set("root", { ...policy(), read: [{ rootId: "main", relativePrefix: "", effect: "allow" }, { rootId: "extra", relativePrefix: "", effect: "allow" },
    { rootId: "extra", relativePrefix: "src", effect: "deny" }, { rootId: "main", relativePrefix: "lib", effect: "prompt" }, { rootId: "main", relativePrefix: "lib/app.ts/x", effect: "allow" }] });
  assert.deepEqual(await exact("src/app.ts"), ["main:src/app.ts:src/app.ts"]);
  assert.deepEqual(await exact("lib/app.ts"), ["extra:lib/app.ts:lib/app.ts"]);
  assert.deepEqual(await exact("lib/app.ts/x"), ["main:lib/app.ts/x:lib/app.ts/x"]);
  f.policies.delete("root");
  for (const bad of ["../x", "/abs", "a//b", ""]) await assert.rejects(exact(bad), /Invalid completion|Unsafe relative/);
  await symlink(join(f.source, "src-app.ts"), join(created.roots[1]!.stagedDirectory, "link.ts"));
  await assert.rejects(exact("link.ts"), /Symlink/, "integrity problems fail closed");
  const get = f.policies.get.bind(f.policies);
  let reads = 0;
  f.policies.get = (id: string) => id === "root" ? (reads++ === 0 ? policy() : { ...policy(), revision: "changed" }) : get(id);
  await assert.rejects(exact("src/app.ts"), /policy changed/);
  f.policies.get = get;
});

test("workspace: ordinary sparse abort after copy metadata exchange rolls back before returning a handle", async t => {
  const f = await workspaceFixture(t, { "nested/source.txt": "seeded bytes\n" }, { sparseLiveRoots: true });
  const { workspace } = f.backend;
  const root = await workspace.createRootCopy("root", [{ id: "main", workspaceId: "workspace", publishDirectory: f.source, publishTargetId: "user-files" }], policy(), "live");
  const base = await workspace.snapshotPermittedState("root");
  const copies = dirname(dirname(root.roots[0]!.stagedDirectory));
  const native = nativeSafety(), mutate = native.mutate;
  const controller = new AbortController(), reason = new Error("cancel after copy metadata exchange");
  const metadata = join(f.backend.privateDirectory, "workspace", "workspace.json");
  t.mock.method(native, "mutate", (...args: Parameters<typeof mutate>) => {
    mutate(...args);
    if (args[3] === "workspace.json" && JSON.parse(readFileSync(metadata, "utf8")).value.agents.aborted) controller.abort(reason);
  });
  await assert.rejects(workspace.createChildCopy("aborted", base, policy("aborted"), { signal: controller.signal }), error => error === reason);
  assert.deepEqual(await readdir(copies), [root.id]);
  const reopened = await f.open();
  await assert.rejects(reopened.workspace.currentWorkingCopy("aborted"), /does not own/);
  assert.equal((await reopened.workspace.createChildCopy("next", base, policy("next"))).kind, "directory");
});

for (const point of ["donor sync", "first custody exchange"] as const) {
  test(`workspace: failed ${point} rolls back an unpublished empty child stage`, async t => {
    const f = await workspaceFixture(t, { "source.txt": "seeded bytes\n" });
    const { workspace } = f.backend;
    const parent = await f.create();
    const base = await workspace.snapshotPermittedState("root");
    const copies = dirname(dirname(parent.roots[0]!.stagedDirectory));
    const depot = join(f.backend.privateDirectory, "native-operations");
    const native = nativeSafety(), pinAt = native.pinAt, sync = native.sync, mutate = native.mutate;
    let stageFd: number | undefined, fired = false;
    const failure = new Error(`forced ${point} failure`);
    t.mock.method(native, "pinAt", (...args: Parameters<typeof pinAt>) => {
      const pin = pinAt(...args);
      if (args[1].startsWith("child-cleanup-copy-")) stageFd = pin.fd;
      return pin;
    });
    t.mock.method(native, "sync", (fd: number) => {
      if (point === "donor sync" && !fired && fd === stageFd) { fired = true; throw failure; }
      sync(fd);
    });
    t.mock.method(native, "mutate", (...args: Parameters<typeof mutate>) => {
      if (point === "first custody exchange" && !fired && stageFd !== undefined && args[3] === "workspace.json") { fired = true; throw failure; }
      mutate(...args);
    });
    await assert.rejects(workspace.createChildCopy("failed", base, policy("failed")), error => error === failure);
    assert.ok(fired);
    const reopened = await f.open();
    await reopened.workspace.discardUnregisteredChildCopy!("failed", { parentCopyId: parent.id });
    await assert.rejects(reopened.workspace.currentWorkingCopy("failed"), /does not own/);
    assert.deepEqual(await readdir(copies), [parent.id]);
    assert.equal((await readdir(depot)).some(name => name.startsWith("child-cleanup-copy-")), false);
  });
}

for (const point of ["custody commit", "stage publication"] as const) {
  test(`workspace: lost acknowledgement after ${point} and failed rollback are retryable after reopen`, async t => {
    const f = await workspaceFixture(t, { "source.txt": "seeded bytes\n" });
    const { workspace } = f.backend;
    const parent = await f.create();
    const base = await workspace.snapshotPermittedState("root");
    const copies = dirname(dirname(parent.roots[0]!.stagedDirectory));
    const depot = join(f.backend.privateDirectory, "native-operations");
    const metadata = join(f.backend.privateDirectory, "workspace", "workspace.json");
    const pending = () => JSON.parse(readFileSync(metadata, "utf8")).value.childCleanups;
    const native = nativeSafety(), mutate = native.mutate;
    const failure = new Error(`lost acknowledgement after ${point}`);
    let id: string | undefined, failedCustodyWrite = false, interrupt = true;
    t.mock.method(native, "mutate", (...args: Parameters<typeof mutate>) => {
      if (interrupt && id && args[3] === "workspace.json") {
        failedCustodyWrite = true;
        throw new Error("first rollback write lost");
      }
      mutate(...args);
      if (interrupt && point === "custody commit" && args[3] === "workspace.json") {
        id = Object.keys(pending())[0];
        assert.ok(id);
        throw failure;
      }
      if (interrupt && point === "stage publication" && args[1] === `child-cleanup-${args[3]}`) {
        id = args[3];
        throw failure;
      }
    });
    await assert.rejects(workspace.createChildCopy("failed", base, policy("failed")), error => error === failure);
    assert.ok(id && failedCustodyWrite);
    const location = point === "custody commit" ? join(depot, `child-cleanup-${id}`) : join(copies, id);
    assert.equal(pending()[id].phase, "staged");
    assert.ok((await lstat(location)).isDirectory());
    interrupt = false;
    const reopened = await f.open();
    await assert.rejects(reopened.workspace.currentWorkingCopy("failed"), /does not own/);
    await reopened.workspace.discardUnregisteredChildCopy!("failed", { parentCopyId: parent.id });
    assert.deepEqual(await readdir(copies), [parent.id]);
    await assert.rejects(lstat(location), { code: "ENOENT" });
    assert.equal(pending()[id], undefined);
  });
}

test("workspace: unreadable custody metadata does not authorize deleting a private donor", async t => {
  const f = await workspaceFixture(t, {});
  const { workspace } = f.backend;
  const parent = await f.create();
  const base = await workspace.snapshotPermittedState("root");
  const depot = join(f.backend.privateDirectory, "native-operations");
  const metadata = join(f.backend.privateDirectory, "workspace", "workspace.json");
  const native = nativeSafety(), mutate = native.mutate, inspect = native.inspect;
  const loss = new Error("custody acknowledgement lost"), unreadable = new Error("custody read failed");
  let unreadableReads = 0, id: string | undefined, fault = true;
  t.mock.method(native, "mutate", (...args: Parameters<typeof mutate>) => {
    mutate(...args);
    if (fault && args[3] === "workspace.json") {
      id = Object.keys(JSON.parse(readFileSync(metadata, "utf8")).value.childCleanups)[0];
      throw loss;
    }
  });
  t.mock.method(native, "inspect", (...args: Parameters<typeof inspect>) => {
    if (fault && id && args[1] === "workspace.json" && args[2]) { unreadableReads++; throw unreadable; }
    return inspect(...args);
  });
  await assert.rejects(workspace.createChildCopy("failed", base, policy("failed")), error => error === loss);
  assert.ok(id && unreadableReads > 0);
  const donor = join(depot, `child-cleanup-${id}`);
  assert.ok((await lstat(donor)).isDirectory());
  assert.equal((await readdir(donor)).length, 1, "even the donor root must remain in custody");
  fault = false;
  const reopened = await f.open();
  await reopened.workspace.discardUnregisteredChildCopy!("failed", { parentCopyId: parent.id });
  await assert.rejects(lstat(donor), { code: "ENOENT" });
});

test("workspace: cleanup does not infer custody of a donor with no recorded identity", async t => {
  const f = await workspaceFixture(t, {});
  const { workspace } = f.backend;
  const parent = await f.create();
  const base = await workspace.snapshotPermittedState("root");
  const depot = join(f.backend.privateDirectory, "native-operations");
  const native = nativeSafety(), pinAt = native.pinAt;
  let unverified: string | undefined;
  const failedPin = t.mock.method(native, "pinAt", (...args: Parameters<typeof pinAt>) => {
    if (args[1].startsWith("child-cleanup-copy-")) {
      unverified = args[1];
      throw new Error("interrupted before donor identity was known");
    }
    return pinAt(...args);
  });
  await assert.rejects(workspace.createChildCopy("failed", base, policy("failed")), /before donor identity/);
  assert.ok(unverified);
  failedPin.mock.restore();
  await writeFile(join(depot, unverified, "unrelated.txt"), "preserve\n");
  const reopened = await f.open();
  await reopened.workspace.discardUnregisteredChildCopy!("failed", { parentCopyId: parent.id });
  assert.equal(await readFile(join(depot, unverified, "unrelated.txt"), "utf8"), "preserve\n");
});

test("workspace: cancellation quarantines the deepest readable workspace leaf", async t => {
  const path = [...Array<string>(63).fill("d"), "leaf.txt"].join("/");
  const f = await workspaceFixture(t, { [path]: "deep seed\n" });
  const { workspace } = f.backend;
  const parent = await f.create();
  const child = await workspace.createChildCopy("child", await workspace.snapshotPermittedState("root"), policy("child"));
  assert.deepEqual((await workspace.listReadableFiles(child.agentId, child.id)).map(row => row.file.path), [path]);
  const reopened = await f.open();
  await reopened.workspace.discardUnregisteredChildCopy!(child.agentId, { parentCopyId: parent.id });
  await assert.rejects(lstat(dirname(child.roots[0]!.stagedDirectory)), { code: "ENOENT" });
  const parked = join(f.backend.privateDirectory, "native-operations", `child-cleanup-${child.id}`, basename(child.roots[0]!.stagedDirectory));
  assert.equal(await readFile(join(parked, path), "utf8"), "deep seed\n");
});

for (const outcome of ["activated", "cancelled", "conflict"] as const) {
  test(`workspace: dense seed beyond cleanup depth is ${outcome === "activated" ? "usable and detached without deletion" : outcome === "cancelled" ? "retained after cancellation and a lost rollback write" : "rejected when an unexpected entry appears"}`, async t => {
    const path = [...Array<string>(65).fill("d"), "deep.txt"].join("/");
    const f = await workspaceFixture(t, { [path]: "deep dense seed\n" });
    const { workspace } = f.backend;
    const parent = await f.create();
    const base = await workspace.snapshotPermittedState("root");
    assert.deepEqual(base.files.map(image => image.file.path), [path]);
    const copies = dirname(dirname(parent.roots[0]!.stagedDirectory));
    const rootName = basename(parent.roots[0]!.stagedDirectory);
    const metadata = join(f.backend.privateDirectory, "workspace", "workspace.json");
    const depot = join(f.backend.privateDirectory, "native-operations");
    const database = () => JSON.parse(readFileSync(metadata, "utf8")).value;
    const native = nativeSafety(), mutate = native.mutate, list = native.list;
    const controller = new AbortController(), reason = new Error("cancel after oversized dense seed");
    let id: string | undefined, stageIno: bigint | undefined, stageWalks = 0, rollbackLost = false, interrupt = true;
    t.mock.method(native, "list", (...args: Parameters<typeof list>) => {
      if (controller.signal.aborted && stageIno !== undefined && fstatSync(args[0], { bigint: true }).ino === stageIno) stageWalks++;
      return list(...args);
    });
    t.mock.method(native, "mutate", (...args: Parameters<typeof mutate>) => {
      if (interrupt && controller.signal.aborted && args[3] === "workspace.json") {
        rollbackLost = true;
        throw new Error("oversized rollback write lost");
      }
      mutate(...args);
      if (args[1] === `child-cleanup-${args[3]}`) id = args[3];
      if (id && args[1].startsWith("child-seed-") && args[3] === "deep.txt") {
        if (outcome === "cancelled") {
          stageIno = lstatSync(join(copies, id), { bigint: true }).ino;
          controller.abort(reason);
        }
        if (outcome === "conflict") writeFileSync(join(copies, id, rootName, dirname(path), "untracked.txt"), "keep\n");
      }
    });
    const creating = workspace.createChildCopy("child", base, policy("child"), { signal: controller.signal });
    if (outcome === "activated") {
      const child = await creating;
      assert.equal(child.id, id);
      assert.ok(database().copies[child.id].childSeedEvidence.depot);
      assert.equal((await workspace.readAllowedFile(child.agentId, file(path), { maxBytes: 128 })).text, "deep dense seed\n");
    } else if (outcome === "cancelled") {
      await assert.rejects(creating, error => error === reason);
      assert.ok(rollbackLost);
      assert.equal(stageWalks, 0, "over-depth cancellation must not start another stage walk");
    } else await assert.rejects(creating, /unverified entry/);
    assert.ok(id);
    const parked = join(depot, `child-cleanup-${id}`, rootName, path);
    const before = await lstat(outcome === "conflict" ? parked : join(copies, id, rootName, path), { bigint: true });
    interrupt = false;
    const reopened = await f.open();
    await reopened.workspace.discardUnregisteredChildCopy!("child", { parentCopyId: parent.id });
    assert.equal(database().childCleanups[id].phase, "quarantined");
    if (outcome === "conflict") assert.equal(await readFile(join(dirname(parked), "untracked.txt"), "utf8"), "keep\n");
    await reopened.workspace.discardUnregisteredChildCopy!("child", id);
    await assert.rejects(reopened.workspace.currentWorkingCopy("child"), /does not own/);
    assert.equal((await lstat(parked, { bigint: true })).ino, before.ino);
    assert.equal(await readFile(parked, "utf8"), "deep dense seed\n");
  });
}

test("workspace: cancelling a populated seed does not walk descendants or reauthenticate its files", async t => {
  const f = await workspaceFixture(t, { "nested/a.txt": "one", "nested/b.txt": Buffer.alloc(1024 * 1024, 2) });
  const parent = await f.create();
  const { workspace } = f.backend;
  const base = await workspace.snapshotPermittedState("root");
  const copies = dirname(dirname(parent.roots[0]!.stagedDirectory));
  const rootName = basename(parent.roots[0]!.stagedDirectory);
  const native = nativeSafety(), mutate = native.mutate, list = native.list, inspect = native.inspect;
  const controller = new AbortController(), reason = new Error("cancel populated seed");
  let id: string | undefined, nestedIno: bigint | undefined;
  t.mock.method(native, "list", (...args: Parameters<typeof list>) => {
    if (controller.signal.aborted) assert.notEqual(fstatSync(args[0], { bigint: true }).ino, nestedIno);
    return list(...args);
  });
  t.mock.method(native, "inspect", (...args: Parameters<typeof inspect>) => {
    if (controller.signal.aborted) assert.ok(!["a.txt", "b.txt"].includes(args[1]), "cancel must not re-read staged files");
    return inspect(...args);
  });
  t.mock.method(native, "mutate", (...args: Parameters<typeof mutate>) => {
    mutate(...args);
    if (args[1] === `child-cleanup-${args[3]}`) id = args[3];
    if (id && args[1].startsWith("child-seed-") && args[3] === "b.txt") {
      nestedIno = lstatSync(join(copies, id, rootName, "nested"), { bigint: true }).ino;
      controller.abort(reason);
    }
  });
  await assert.rejects(workspace.createChildCopy("child", base, policy("child"), { signal: controller.signal }), error => error === reason);
  assert.ok(id && nestedIno);
  const parked = join(f.backend.privateDirectory, "native-operations", `child-cleanup-${id}`, rootName, "nested");
  assert.equal((await lstat(join(parked, "b.txt"))).size, 1024 * 1024);
  assert.equal(await readFile(join(parked, "a.txt"), "utf8"), "one");
});

test("workspace: dense activation rechecks seed stamps at the metadata exchange", async t => {
  const path = [...Array<string>(66).fill("d"), "deep.txt"].join("/");
  const f = await workspaceFixture(t, { [path]: "seed\n" });
  const parent = await f.create();
  const { workspace } = f.backend;
  const base = await workspace.snapshotPermittedState("root");
  const copies = dirname(dirname(parent.roots[0]!.stagedDirectory));
  const rootName = basename(parent.roots[0]!.stagedDirectory);
  const native = nativeSafety(), mutate = native.mutate, create = native.create;
  let id: string | undefined, edited = false;
  t.mock.method(native, "mutate", (...args: Parameters<typeof mutate>) => {
    mutate(...args);
    if (args[1] === `child-cleanup-${args[3]}`) id = args[3];
  });
  t.mock.method(native, "create", (...args: Parameters<typeof create>) => {
    create(...args);
    if (id && args[1] === "slot" && JSON.parse(args[2].toString()).value?.agents?.child === id && !edited) {
      edited = true;
      writeFileSync(join(copies, id, rootName, path), "edit\n");
    }
  });
  await assert.rejects(workspace.createChildCopy("child", base, policy("child")), /unverified entry/);
  assert.ok(id && edited);
  await assert.rejects(workspace.currentWorkingCopy("child"), /does not own/);
  const parked = join(f.backend.privateDirectory, "native-operations", `child-cleanup-${id}`, rootName, path);
  assert.equal(await readFile(parked, "utf8"), "edit\n");
});

test("workspace: a same-inode edit during seed installation is not owned", async t => {
  const f = await workspaceFixture(t, { "seed.txt": "seed\n" });
  const parent = await f.create();
  const { workspace } = f.backend;
  const base = await workspace.snapshotPermittedState("root");
  const copies = dirname(dirname(parent.roots[0]!.stagedDirectory));
  const native = nativeSafety(), mutate = native.mutate;
  let id: string | undefined, installed: string | undefined, before: bigint | undefined;
  t.mock.method(native, "mutate", (...args: Parameters<typeof mutate>) => {
    mutate(...args);
    if (args[1] === `child-cleanup-${args[3]}`) id = args[3];
    if (id && args[1].startsWith("child-seed-") && args[3] === "seed.txt") {
      installed = join(copies, id, basename(parent.roots[0]!.stagedDirectory), args[3]);
      const stamp = lstatSync(installed);
      before = lstatSync(installed, { bigint: true }).ino;
      writeFileSync(installed, "edit\n");
      utimesSync(installed, stamp.atime, stamp.mtime);
    }
  });
  await assert.rejects(workspace.createChildCopy("child", base, policy("child")), /seed file version changed/);
  assert.ok(id && installed && before !== undefined);
  const reopened = await f.open();
  await reopened.workspace.discardUnregisteredChildCopy!("child", { parentCopyId: parent.id });
  const parked = join(f.backend.privateDirectory, "native-operations", `child-cleanup-${id}`, basename(parent.roots[0]!.stagedDirectory), "seed.txt");
  assert.equal((await lstat(parked, { bigint: true })).ino, before);
  assert.equal(await readFile(parked, "utf8"), "edit\n");
});

test("workspace: quarantine keeps a writable inode reachable through an existing editor fd", async t => {
  const f = await workspaceFixture(t, { "seed.txt": "seed\n" });
  const parent = await f.create();
  const { workspace } = f.backend;
  const child = await workspace.createChildCopy("child", await workspace.snapshotPermittedState("root"), policy("child"));
  const root = child.roots[0]!.stagedDirectory;
  const depot = join(f.backend.privateDirectory, "native-operations", `child-cleanup-${child.id}`);
  const writer = openSync(join(root, "seed.txt"), "r+");
  try {
    const before = fstatSync(writer, { bigint: true });
    t.mock.method(nativeSafety(), "removeCleanupLeafAt", () => assert.fail("rollback must never unlink a file"));
    await workspace.discardUnregisteredChildCopy!(child.agentId, child.id);
    writeSync(writer, Buffer.from("edit\n"), 0, 5, 0);
    const reopened = await f.open();
    await reopened.workspace.discardUnregisteredChildCopy!(child.agentId, { parentCopyId: parent.id });
    const retained = join(depot, basename(root), "seed.txt");
    assert.equal((await lstat(retained, { bigint: true })).ino, before.ino);
    assert.equal(await readFile(retained, "utf8"), "edit\n");
    const metadata = JSON.parse(await readFile(join(f.backend.privateDirectory, "workspace", "workspace.json"), "utf8")).value;
    assert.equal(metadata.childCleanups[child.id].phase, "quarantined");
    assert.match(metadata.childCleanups[child.id].retention.reason, /Writer quiescence is unverified/);
    assert.equal(metadata.childCleanups[child.id].retention.stage, dirname(root));
    assert.equal(metadata.childCleanups[child.id].retention.depot, depot);
  } finally { closeSync(writer); }
});

for (const rollbackLost of [false, true]) {
  test(`workspace: seed conflict preserves the unexpected occupant${rollbackLost ? " when its rollback write is lost" : ""}`, async t => {
    const f = await workspaceFixture(t, { "leaf.txt": "same bytes\n" });
    const { workspace } = f.backend;
    const parent = await f.create();
    const base = await workspace.snapshotPermittedState("root");
    const copies = dirname(dirname(parent.roots[0]!.stagedDirectory));
    const rootName = basename(parent.roots[0]!.stagedDirectory);
    const native = nativeSafety(), mutate = native.mutate, inspect = native.inspect;
    let occupant: string | undefined, id: string | undefined, before: bigint | undefined, interrupted = false, failedRollback = false;
    t.mock.method(native, "mutate", (...args: Parameters<typeof mutate>) => {
      if (rollbackLost && interrupted && args[3] === "workspace.json") { failedRollback = true; throw new Error("rollback write lost"); }
      mutate(...args);
      if (args[1] === `child-cleanup-${args[3]}`) {
        id = args[3];
        occupant = join(copies, id, rootName, "leaf.txt");
        writeFileSync(occupant, "same bytes\n");
        before = lstatSync(occupant, { bigint: true }).ino;
      }
    });
    t.mock.method(native, "inspect", (...args: Parameters<typeof inspect>) => {
      const entry = inspect(...args);
      if (occupant && args[1] === "leaf.txt" && !args[2] && entry.kind === "file") interrupted = true;
      return entry;
    });
    await assert.rejects(workspace.createChildCopy("failed", base, policy("failed")), /Unexpected occupant in private child seed path/);
    assert.ok(id && before !== undefined);
    assert.equal(failedRollback, rollbackLost);
    interrupted = false;
    const reopened = await f.open();
    await reopened.workspace.discardUnregisteredChildCopy!("failed", { parentCopyId: parent.id });
    const parked = join(f.backend.privateDirectory, "native-operations", `child-cleanup-${id}`, rootName, "leaf.txt");
    assert.equal((await lstat(parked, { bigint: true })).ino, before);
    assert.equal(await readFile(parked, "utf8"), "same bytes\n");
  });
}

test("workspace: lost acknowledgement when entering seeding is retryable before the first seed", async t => {
  const f = await workspaceFixture(t, { "source.txt": "source\n" });
  const { workspace } = f.backend;
  const parent = await f.create();
  const base = await workspace.snapshotPermittedState("root");
  const copies = dirname(dirname(parent.roots[0]!.stagedDirectory));
  const depot = join(f.backend.privateDirectory, "native-operations");
  const metadata = join(f.backend.privateDirectory, "workspace", "workspace.json");
  const native = nativeSafety(), mutate = native.mutate;
  const failure = new Error("seeding phase acknowledgement lost");
  let id: string | undefined, failedRollback = false, fault = true;
  t.mock.method(native, "mutate", (...args: Parameters<typeof mutate>) => {
    if (fault && id && args[3] === "workspace.json") { failedRollback = true; throw new Error("rollback write lost"); }
    mutate(...args);
    if (fault && args[3] === "workspace.json") {
      const cleanups = JSON.parse(readFileSync(metadata, "utf8")).value.childCleanups;
      id = Object.keys(cleanups).find(copyId => cleanups[copyId].phase === "seeding");
      if (id) throw failure;
    }
  });
  await assert.rejects(workspace.createChildCopy("failed", base, policy("failed")), error => error === failure);
  assert.ok(id && failedRollback);
  assert.deepEqual(await readdir(join(copies, id, basename(parent.roots[0]!.stagedDirectory))), []);
  assert.equal(JSON.parse(readFileSync(metadata, "utf8")).value.childCleanups[id].phase, "seeding");
  fault = false;
  const reopened = await f.open();
  await reopened.workspace.discardUnregisteredChildCopy!("failed", { parentCopyId: parent.id });
  assert.deepEqual(await readdir(copies), [parent.id]);
  await assert.rejects(lstat(join(depot, `child-cleanup-${id}`)), { code: "ENOENT" });
  assert.equal(JSON.parse(readFileSync(metadata, "utf8")).value.childCleanups[id], undefined);
});

test("workspace: ordinary seed cancellation does not bless an untracked staged entry", async t => {
  const f = await workspaceFixture(t, { "seed.txt": "seed bytes\n" });
  const { workspace } = f.backend;
  const parent = await f.create();
  const base = await workspace.snapshotPermittedState("root");
  const copies = dirname(dirname(parent.roots[0]!.stagedDirectory));
  const native = nativeSafety(), mutate = native.mutate;
  const controller = new AbortController(), reason = new Error("cancel after seed");
  let id: string | undefined, untracked: string | undefined;
  t.mock.method(native, "mutate", (...args: Parameters<typeof mutate>) => {
    mutate(...args);
    if (args[1] === `child-cleanup-${args[3]}`) id = args[3];
    if (id && args[1].startsWith("child-seed-") && args[3] === "seed.txt") {
      untracked = join(copies, id, basename(parent.roots[0]!.stagedDirectory), "unrelated.txt");
      writeFileSync(untracked, "keep\n");
      controller.abort(reason);
    }
  });
  await assert.rejects(workspace.createChildCopy("aborted", base, policy("aborted"), { signal: controller.signal }), error => error === reason);
  assert.ok(id && untracked);
  const reopened = await f.open();
  await reopened.workspace.discardUnregisteredChildCopy!("aborted", { parentCopyId: parent.id });
  const parked = join(f.backend.privateDirectory, "native-operations", `child-cleanup-${id}`, basename(parent.roots[0]!.stagedDirectory));
  assert.equal(await readFile(join(parked, "unrelated.txt"), "utf8"), "keep\n");
  assert.equal(await readFile(join(parked, "seed.txt"), "utf8"), "seed bytes\n");
});

test("workspace: sparse cancellation at the deepest captured leaf retries after a lost rollback write", async t => {
  const path = [...Array<string>(64).fill("d"), "deep.txt"].join("/");
  const f = await workspaceFixture(t, { [path]: "deep sparse seed\n" }, { sparseLiveRoots: true });
  const { workspace } = f.backend;
  const parent = await workspace.createRootCopy("root", [{ id: "main", workspaceId: "workspace", publishDirectory: f.source, publishTargetId: "user-files" }], policy(), "live");
  const base = await workspace.snapshotPermittedState("root");
  assert.deepEqual(base.files.map(image => image.file.path), [path]);
  const copies = dirname(dirname(parent.roots[0]!.stagedDirectory));
  const depot = join(f.backend.privateDirectory, "native-operations");
  const metadata = join(f.backend.privateDirectory, "workspace", "workspace.json");
  const native = nativeSafety(), mutate = native.mutate;
  const controller = new AbortController(), reason = new Error("cancel after deepest sparse seed");
  let id: string | undefined, failedRollback = false, fault = true;
  t.mock.method(native, "mutate", (...args: Parameters<typeof mutate>) => {
    if (fault && controller.signal.aborted && args[3] === "workspace.json") { failedRollback = true; throw new Error("rollback write lost"); }
    mutate(...args);
    if (args[1] === `child-cleanup-${args[3]}`) id = args[3];
    if (args[1].startsWith("child-seed-") && args[3] === "deep.txt") controller.abort(reason);
  });
  await assert.rejects(workspace.createChildCopy("aborted", base, policy("aborted"), { signal: controller.signal }), error => error === reason);
  assert.ok(id && failedRollback);
  assert.equal(JSON.parse(readFileSync(metadata, "utf8")).value.childCleanups[id].phase, "seeding");
  assert.equal(await readFile(join(copies, id, basename(parent.roots[0]!.stagedDirectory), path), "utf8"), "deep sparse seed\n");
  fault = false;
  const reopened = await f.open();
  await reopened.workspace.discardUnregisteredChildCopy!("aborted", { parentCopyId: parent.id });
  assert.deepEqual(await readdir(copies), [parent.id]);
  const parked = join(depot, `child-cleanup-${id}`, basename(parent.roots[0]!.stagedDirectory), path);
  assert.equal(await readFile(parked, "utf8"), "deep sparse seed\n");
  assert.equal(await readFile(join(f.source, path), "utf8"), "deep sparse seed\n");
});

test("workspace: supervisor retry after activation does not adopt an untracked entry", async t => {
  const f = await workspaceFixture(t, { "seed.txt": "seed bytes\n" });
  const { workspace } = f.backend;
  const parent = await f.create();
  const base = await workspace.snapshotPermittedState("root");
  const copies = dirname(dirname(parent.roots[0]!.stagedDirectory));
  const rootName = basename(parent.roots[0]!.stagedDirectory);
  const depot = join(f.backend.privateDirectory, "native-operations");
  const metadata = join(f.backend.privateDirectory, "workspace", "workspace.json");
  const native = nativeSafety(), mutate = native.mutate;
  const controller = new AbortController(), reason = new Error("cancel after activation, before group commit");
  let id: string | undefined, failedRollback = false, fault = true;
  t.mock.method(native, "mutate", (...args: Parameters<typeof mutate>) => {
    if (fault && id && args[3] === "workspace.json") { failedRollback = true; throw new Error("rollback write lost"); }
    mutate(...args);
    if (fault && args[3] === "workspace.json") {
      id = JSON.parse(readFileSync(metadata, "utf8")).value.agents.aborted;
      if (id) {
        writeFileSync(join(copies, id, rootName, "untracked.txt"), "must preserve\n");
        symlinkSync(f.source, join(copies, id, rootName, "external-link"));
        controller.abort(reason);
      }
    }
  });
  await assert.rejects(workspace.createChildCopy("aborted", base, policy("aborted"), { signal: controller.signal }), error => error === reason);
  assert.ok(id && failedRollback);
  const active = JSON.parse(readFileSync(metadata, "utf8")).value.copies[id];
  assert.ok(active.childSeedEvidence.depot);
  const before = await lstat(join(copies, id, rootName, "untracked.txt"), { bigint: true });
  fault = false;
  const reopened = await f.open();
  await reopened.workspace.discardUnregisteredChildCopy!("aborted", { parentCopyId: parent.id });
  const parked = join(depot, `child-cleanup-${id}`, rootName);
  assert.equal((await lstat(join(parked, "untracked.txt"), { bigint: true })).ino, before.ino);
  assert.equal(await readFile(join(parked, "untracked.txt"), "utf8"), "must preserve\n");
  assert.ok((await lstat(join(parked, "external-link"))).isSymbolicLink());
  assert.equal(await readFile(join(f.source, "seed.txt"), "utf8"), "seed bytes\n");
  assert.equal(await readFile(join(parked, "seed.txt"), "utf8"), "seed bytes\n");
});

test("workspace: an activated child without exact seed evidence is retained", async t => {
  const f = await workspaceFixture(t, { "seed.txt": "seed bytes\n" });
  const parent = await f.create();
  const { workspace } = f.backend;
  const child = await workspace.createChildCopy("legacy", await workspace.snapshotPermittedState("root"), policy("legacy"));
  const metadata = join(f.backend.privateDirectory, "workspace", "workspace.json");
  const old = JSON.parse(await readFile(metadata, "utf8"));
  delete old.value.copies[child.id].childSeedEvidence;
  await writeFile(metadata, JSON.stringify(old));
  const untracked = join(child.roots[0]!.stagedDirectory, "untracked.txt");
  await writeFile(untracked, "must preserve\n");
  const reopened = await f.open();
  await assert.rejects(reopened.workspace.discardUnregisteredChildCopy!(child.agentId, { parentCopyId: parent.id }), /no exact seed evidence/);
  assert.equal(await readFile(untracked, "utf8"), "must preserve\n");
});

test("workspace: discarded child metadata does not delete a replaced stage", async t => {
  const f = await workspaceFixture(t, { "source.txt": "seeded bytes\n" });
  const { workspace } = f.backend;
  await f.create();
  const base = await workspace.snapshotPermittedState("root");
  const child = await workspace.createChildCopy("child", base, policy("child"));
  const root = child.roots[0]!.stagedDirectory;
  const moved = join(f.project, "moved-child-stage");
  await rename(root, moved);
  await mkdir(root, { mode: 0o700 });
  await writeFile(join(root, "replacement.txt"), "not from this child\n");
  await assert.rejects(workspace.discardUnregisteredChildCopy!(child.agentId, child.id), /stage root or Git metadata changed/);
  await assert.rejects(workspace.currentWorkingCopy(child.agentId), /does not own/);
  assert.equal(await readFile(join(root, "replacement.txt"), "utf8"), "not from this child\n");
  assert.equal(await readFile(join(moved, "source.txt"), "utf8"), "seeded bytes\n");
});

test("workspace: quarantine preserves a descendant replaced during custody transfer", async t => {
  const f = await workspaceFixture(t, { "nested/source.txt": "seeded bytes\n" });
  const { workspace } = f.backend;
  await f.create();
  const child = await workspace.createChildCopy("child", await workspace.snapshotPermittedState("root"), policy("child"));
  const depot = join(f.backend.privateDirectory, "native-operations");
  const displaced = join(f.project, "original-nested");
  const native = nativeSafety(), mutate = native.mutate;
  const parkedName = `child-cleanup-${child.id}`;
  const parkedRoot = join(depot, parkedName, basename(child.roots[0]!.stagedDirectory));
  let raced = false;
  t.mock.method(native, "mutate", (...args: Parameters<typeof mutate>) => {
    mutate(...args);
    if (args[1] === child.id && args[3] === parkedName) {
      const nested = join(parkedRoot, "nested");
      renameSync(nested, displaced);
      mkdirSync(nested);
      writeFileSync(join(nested, "unrelated.txt"), "unrelated\n");
      raced = true;
    }
  });
  await workspace.discardUnregisteredChildCopy!(child.agentId, child.id);
  assert.ok(raced);
  const reopened = await f.open();
  await reopened.workspace.discardUnregisteredChildCopy!(child.agentId, child.id);
  assert.equal(await readFile(join(parkedRoot, "nested", "unrelated.txt"), "utf8"), "unrelated\n");
  assert.equal(await readFile(join(displaced, "source.txt"), "utf8"), "seeded bytes\n");
});

test("workspace: verified empty cleanup retries after interrupted root claim and final rmdir", async t => {
  const f = await workspaceFixture(t, {});
  const { workspace } = f.backend;
  const parent = await f.create();
  const child = await workspace.createChildCopy("child", await workspace.snapshotPermittedState("root"), policy("child"));
  const depot = join(f.backend.privateDirectory, "native-operations");
  const metadata = join(f.backend.privateDirectory, "workspace", "workspace.json");
  const pending = async () => JSON.parse(await readFile(metadata, "utf8")).value.childCleanups[child.id];
  const native = nativeSafety(), mutate = native.mutate, removeEmpty = native.removeEmptyDirectoryAt;
  let interrupted = false;
  t.mock.method(native, "mutate", (...args: Parameters<typeof mutate>) => {
    mutate(...args);
    if (args[3].startsWith(`child-cleanup-${child.id}-empty-`) && !interrupted) {
      interrupted = true;
      throw new Error("interrupted after empty root claim");
    }
  });
  await assert.rejects(workspace.discardUnregisteredChildCopy!(child.agentId, child.id), /interrupted after empty root claim/);
  assert.equal((await pending()).phase, "emptying");
  await assert.rejects(workspace.currentWorkingCopy(child.agentId), /does not own/);
  let unlinkInterrupted = false;
  t.mock.method(native, "removeEmptyDirectoryAt", (...args: Parameters<typeof removeEmpty>) => {
    removeEmpty(...args);
    if (args[1] === `child-cleanup-${child.id}` && !unlinkInterrupted) {
      unlinkInterrupted = true;
      throw new Error("interrupted after empty stage rmdir");
    }
  });
  const reopened = await f.open();
  await assert.rejects(reopened.workspace.discardUnregisteredChildCopy!(child.agentId, { parentCopyId: parent.id }), /interrupted after empty stage rmdir/);
  assert.equal((await pending()).phase, "emptying");
  const retried = await f.open();
  await retried.workspace.discardUnregisteredChildCopy!(child.agentId, child.id);
  assert.equal(await pending(), undefined);
  assert.equal((await readdir(depot)).some(name => name.startsWith(`child-cleanup-${child.id}`)), false);
});

test("workspace: restart does not resume destructive legacy child cleanup", async t => {
  const f = await workspaceFixture(t, { "seed.txt": "legacy bytes\n" });
  const parent = await f.create();
  const { workspace } = f.backend;
  const child = await workspace.createChildCopy("child", await workspace.snapshotPermittedState("root"), policy("child"));
  const root = child.roots[0]!.stagedDirectory;
  const name = `child-cleanup-${child.id}`;
  const depot = join(f.backend.privateDirectory, "native-operations");
  const metadata = join(f.backend.privateDirectory, "workspace", "workspace.json");
  const old = JSON.parse(await readFile(metadata, "utf8"));
  const record = old.value.copies[child.id];
  const slot = join(depot, `${name}-legacy-slot`);
  await rename(dirname(root), join(depot, name));
  await rename(join(depot, name, basename(root), "seed.txt"), slot);
  delete old.value.agents[child.agentId];
  delete old.value.copies[child.id];
  old.value.childCleanups[child.id] = { agentId: child.agentId, parentCopyId: parent.id, phase: "isolated",
    stage: record.childStageIdentity, depot: record.childSeedEvidence.depot, roots: { [basename(root)]: record.identities.main.staged } };
  await writeFile(metadata, JSON.stringify(old));
  const reopened = await f.open();
  await reopened.workspace.discardUnregisteredChildCopy!(child.agentId, { parentCopyId: parent.id });
  assert.equal(await readFile(slot, "utf8"), "legacy bytes\n");
  const cleanup = JSON.parse(await readFile(metadata, "utf8")).value.childCleanups[child.id];
  assert.equal(cleanup.phase, "quarantined");
  assert.match(cleanup.retention.reason, /Interrupted legacy cleanup/);
});

test("workspace: a root that gains a file before rmdir is quarantined on retry", async t => {
  const f = await workspaceFixture(t, {});
  const { workspace } = f.backend;
  const parent = await f.create();
  const child = await workspace.createChildCopy("child", await workspace.snapshotPermittedState("root"), policy("child"));
  const depot = join(f.backend.privateDirectory, "native-operations");
  const native = nativeSafety(), removeEmpty = native.removeEmptyDirectoryAt;
  let retained: string | undefined;
  t.mock.method(native, "removeEmptyDirectoryAt", (...args: Parameters<typeof removeEmpty>) => {
    if (args[1].startsWith(`child-cleanup-${child.id}-empty-`) && !retained) {
      retained = join(depot, args[1], "new.txt");
      writeFileSync(retained, "keep\n");
    }
    removeEmpty(...args);
  });
  await assert.rejects(workspace.discardUnregisteredChildCopy!(child.agentId, child.id));
  const reopened = await f.open();
  await reopened.workspace.discardUnregisteredChildCopy!(child.agentId, { parentCopyId: parent.id });
  assert.ok(retained);
  assert.equal(await readFile(retained, "utf8"), "keep\n");
  const metadata = JSON.parse(await readFile(join(f.backend.privateDirectory, "workspace", "workspace.json"), "utf8")).value;
  assert.equal(metadata.childCleanups[child.id].phase, "quarantined");
  assert.match(metadata.childCleanups[child.id].retention.reason, /formerly empty root gained content/);
});

test("workspace: currentWorkingCopyId is metadata-only (no revision/content scan) and ownership-checked", async (t) => {
  const f = await workspaceFixture(t, { "a.txt": "a\n" });
  const copy = await f.create();
  assert.equal(await f.backend.workspace.currentWorkingCopyId!("root"), copy.id);
  // An unsafe staged entry breaks any full scan; the id lookup never walks the tree.
  await symlink(join(f.source, "a.txt"), join(copy.roots[0]!.stagedDirectory, "unsafe"));
  await assert.rejects(f.backend.workspace.currentWorkingCopy("root"));
  assert.equal(await f.backend.workspace.currentWorkingCopyId!("root"), copy.id);
  await assert.rejects(f.backend.workspace.currentWorkingCopyId!("stranger"), /does not own/);
});

test("workspace: metadata lookups reject replaced staged and publish directories", async (t) => {
  for (const area of ["stagedDirectory", "publishDirectory"] as const) {
    const f = await workspaceFixture(t, { "a.txt": "same\n" });
    const copy = await f.backend.workspace.createRootCopy("root", [{ id: "main", workspaceId: "workspace", publishDirectory: f.source, publishTargetId: "files" }], policy(), "live");
    const directory = copy.roots[0]![area];
    await rename(directory, `${directory}-original`);
    await mkdir(directory);
    await writeFile(join(directory, "a.txt"), "same\n");
    await assert.rejects(f.backend.workspace.currentWorkingCopyMetadata!("root"), /directory identity changed/);
    await assert.rejects(f.backend.workspace.currentWorkingCopyId!("root"), /directory identity changed/);
  }
});

test("workspace: hidden: \"exclude\" drops dot-prefixed files and folders (any segment) before limits; default unchanged", async (t) => {
  const f = await workspaceFixture(t, { ".eslintrc": "x\n", ".github/ci.yml": "x\n", "visible/.hidden/file.txt": "x\n", "visible/.cfg": "x\n", "visible/ok.txt": "x\n", "foo.bar": "x\n" });
  await f.create();
  const complete = (query: string, limit = 20, hidden?: "exclude") =>
    f.backend.workspace.completeReadablePaths("root", query, limit, { match: "name-or-path", ...(hidden ? { hidden } : {}) }).then((rows) => rows.map((row) => row.display));
  assert.deepEqual(await complete("", 20, "exclude"), ["foo.bar", "visible/", "visible/ok.txt"]);
  assert.deepEqual(await complete(".", 20, "exclude"), ["foo.bar", "visible/ok.txt"], "explicit dot query still hides dot segments");
  assert.deepEqual(await complete("", 1, "exclude"), ["foo.bar"], "hidden rows never consume limit slots");
  assert.ok((await complete("")).includes("visible/.hidden/file.txt"), "default callers still see dotfiles");
  const preview = (preferred: { path: string }[], hidden?: "exclude") =>
    f.backend.workspace.previewReadableFiles!("root", { cwd: f.source, preferred, limit: 10, ...(hidden ? { hidden } : {}) }).then((rows) => rows.map((row) => row.display));
  assert.deepEqual(await preview([{ path: "visible/.hidden/file.txt" }, { path: ".eslintrc" }, { path: "visible/ok.txt" }], "exclude"), ["foo.bar", "visible/", "visible/ok.txt"]);
  assert.ok((await preview([])).includes(".github/"), "default preview unchanged");
});

test("workspace: select one hunk, retain editor changes and remaining draft; undo retains later disjoint edits", async (t) => {
  const original = "one\nkeep\nthree\nmiddle\nfive\n";
  const f = await workspaceFixture(t, { "a.txt": original });
  await f.create();
  await staged(f.backend, "a.txt", "ONE\nkeep\nTHREE\nmiddle\nfive\n");
  await writeFile(join(f.source, "a.txt"), `${original}external\n`);
  const proposal = await f.backend.workspace.proposal("root");
  const change = proposal.changes[0]!;
  assert.equal(change.hunks.length, 2);
  const plan = await f.backend.workspace.preparePublish("root", proposal.revision, [{ changeId: change.id, scope: { kind: "hunks", hunkIds: [change.hunks[0]!.id] } }], "accept");
  const accepted = await f.backend.publish(plan);
  assert.equal(await readFile(join(f.source, "a.txt"), "utf8"), "ONE\nkeep\nthree\nmiddle\nfive\nexternal\n");
  assert.equal((await f.backend.workspace.proposal("root")).changes[0]!.hunks.length, 1);
  await writeFile(join(f.source, "a.txt"), "ONE\nkeep\nthree\nmiddle\nFIVE-EDITOR\nexternal\n");
  await f.backend.publish(await f.backend.workspace.prepareUndo("root", accepted.id));
  assert.equal(await readFile(join(f.source, "a.txt"), "utf8"), "one\nkeep\nthree\nmiddle\nFIVE-EDITOR\nexternal\n");
  assert.equal((await f.backend.workspace.readAllowedFile("root", file("a.txt"), { maxBytes: 1000 })).text, "one\nkeep\nTHREE\nmiddle\nFIVE-EDITOR\nexternal\n");
  assert.equal((await f.backend.workspace.proposal("root")).changes[0]!.hunks.length, 1);
});

test("workspace: stale proposals and overlapping editor changes reject without publication", async (t) => {
  const f = await workspaceFixture(t, { "a.txt": "base\n" });
  await f.create();
  await staged(f.backend, "a.txt", "agent\n");
  const stale = await f.backend.workspace.proposal("root");
  await staged(f.backend, "new.txt", "new\n");
  await assert.rejects(f.backend.workspace.preparePublish("root", stale.revision, whole(stale), "accept"), /Stale proposal/);
  await writeFile(join(f.source, "a.txt"), "editor\n");
  await assert.rejects(wholePlan(f.backend), /Overlapping/);
  assert.equal(await readFile(join(f.source, "a.txt"), "utf8"), "editor\n");
  assert.deepEqual(await f.backend.journal.listIncomplete("root"), []);
});

test("workspace: additions, binary replacements, exact modes, deletions and rename display share publisher and undo", async (t) => {
  const f = await workspaceFixture(t, { "gone.txt": "delete me\n", "old.txt": "rename me\n", "binary": Uint8Array.from([0, 1, 255]), "mode.txt": "mode\n" });
  const copy = await f.create();
  const root = copy.roots[0]!.stagedDirectory;
  await unlink(join(root, "gone.txt"));
  await rename(join(root, "old.txt"), join(root, "new.txt"));
  await staged(f.backend, "binary", Uint8Array.from([0, 42, 254]));
  await chmod(join(root, "mode.txt"), 0o751);
  await staged(f.backend, "nested/add.txt", "added\n");
  const proposal = await f.backend.workspace.proposal("root");
  assert.equal(proposal.changes.filter((change) => change.kind === "rename").length, 1);
  const binary = proposal.changes.find((change) => change.binary)!;
  assert.deepEqual(binary.hunks, []);
  await assert.rejects(f.backend.workspace.preparePublish("root", proposal.revision, [{ changeId: binary.id, scope: { kind: "hunks", hunkIds: ["invalid"] } }], "accept"), /Invalid hunk/);
  const accepted = await f.backend.publish(await wholePlan(f.backend));
  await assert.rejects(readFile(join(f.source, "gone.txt")), /ENOENT/);
  await assert.rejects(readFile(join(f.source, "old.txt")), /ENOENT/);
  assert.equal(await readFile(join(f.source, "new.txt"), "utf8"), "rename me\n");
  assert.deepEqual([...await readFile(join(f.source, "binary"))], [0, 42, 254]);
  assert.equal((await lstat(join(f.source, "mode.txt"))).mode & 0o777, 0o751);
  assert.equal((await f.backend.workspace.proposal("root")).changes.length, 0);
  await f.backend.publish(await f.backend.workspace.prepareUndo("root", accepted.id));
  assert.equal(await readFile(join(f.source, "old.txt"), "utf8"), "rename me\n");
  assert.equal(await readFile(join(f.source, "gone.txt"), "utf8"), "delete me\n");
  assert.deepEqual([...await readFile(join(f.source, "binary"))], [0, 1, 255]);
  await assert.rejects(readFile(join(f.source, "nested/add.txt")), /ENOENT/);
});

test("workspace: sibling snapshots are separate and merge only into parent staging", async (t) => {
  const f = await workspaceFixture(t, { "a.txt": "first\nmiddle\nlast\n" });
  const parent = await f.create();
  const base = await f.backend.workspace.snapshotPermittedState("root");
  const a = await f.backend.workspace.createChildCopy("child-a", base, policy("child-a"));
  const b = await f.backend.workspace.createChildCopy("child-b", base, policy("child-b"));
  assert.notEqual(a.id, b.id);
  assert.notEqual(a.roots[0]!.stagedDirectory, b.roots[0]!.stagedDirectory);
  assert.equal(a.roots[0]!.publishDirectory, parent.roots[0]!.stagedDirectory);
  await staged(f.backend, "a.txt", "FIRST\nmiddle\nlast\n", "child-a");
  await staged(f.backend, "a.txt", "first\nmiddle\nLAST\n", "child-b");
  await assert.rejects(wholePlan(f.backend, "child-a", "accept"), /child-merge/);
  await f.backend.publish(await wholePlan(f.backend, "child-a", "child-merge"));
  await f.backend.publish(await wholePlan(f.backend, "child-b", "child-merge"));
  assert.equal((await f.backend.workspace.readAllowedFile("root", file("a.txt"), { maxBytes: 100 })).text, "FIRST\nmiddle\nLAST\n");
  assert.equal(await readFile(join(f.source, "a.txt"), "utf8"), "first\nmiddle\nlast\n");
  await f.backend.publish(await wholePlan(f.backend));
  assert.equal(await readFile(join(f.source, "a.txt"), "utf8"), "FIRST\nmiddle\nLAST\n");
});

test("workspace: distinct additional roots retain identities and publish destinations", async (t) => {
  const f = await workspaceFixture(t, { "same.txt": "main\n" });
  const extra = join(f.project, "extra");
  await mkdir(extra);
  await writeFile(join(extra, "same.txt"), "extra\n");
  const copy = await f.backend.workspace.createRootCopy("root", [
    { id: "main", workspaceId: "workspace", publishDirectory: f.source, publishTargetId: "main-target" },
    { id: "extra", workspaceId: "workspace", publishDirectory: extra, publishTargetId: "extra-target" },
  ], policy());
  assert.notEqual(copy.roots[0]!.stagedDirectory, copy.roots[1]!.stagedDirectory);
  await staged(f.backend, "same.txt", "MAIN\n");
  await staged(f.backend, "same.txt", "EXTRA\n", "root", 0o644, "extra");
  await f.backend.publish(await wholePlan(f.backend));
  assert.equal(await readFile(join(f.source, "same.txt"), "utf8"), "MAIN\n");
  assert.equal(await readFile(join(extra, "same.txt"), "utf8"), "EXTRA\n");
});

test("workspace: symlink ancestors, protected custom store paths and stale authorization fail closed", async (t) => {
  const f = await workspaceFixture(t, { "a.txt": "base\n" });
  const copy = await f.create();
  await symlink(f.source, join(copy.roots[0]!.stagedDirectory, "unsafe"));
  await assert.rejects(staged(f.backend, "unsafe/a.txt", "escape\n"), /Symlink|Unsafe staged/);
  assert.equal(await readFile(join(f.source, "a.txt"), "utf8"), "base\n");
  await assert.rejects(f.backend.workspace.listReadableFiles("root", copy.id), /Unsafe staged/);
  await unlink(join(copy.roots[0]!.stagedDirectory, "unsafe"));
  await assert.rejects(f.backend.workspace.readPublishTargets("root", [file(".env")]));
  await staged(f.backend, "a.txt", "agent\n");
  const plan = await wholePlan(f.backend);
  f.policies.set("root", { ...policy(), revision: "new-revision" });
  await assert.rejects(f.backend.publish(plan), /stale/);
});

test("workspace: partial multi-file failure survives reopen and explicit recovery", async (t) => {
  let fail = true;
  const f = await workspaceFixture(t, { "a.txt": "a\n", "b.txt": "b\n" }, {
    async fault(context) { if (fail && context.point === "after-publish-write" && context.index === 0) { fail = false; throw new Error("injected crash gap"); } },
  });
  await f.create();
  await staged(f.backend, "a.txt", "A\n"); await staged(f.backend, "b.txt", "B\n");
  await assert.rejects(f.backend.publish(await wholePlan(f.backend)), /crash gap/);
  const pending = await f.backend.journal.listIncomplete("root");
  assert.equal(pending.length, 1);
  assert.equal(pending[0]!.status, "recovery-required");
  assert.equal(await readFile(join(f.source, "a.txt"), "utf8"), "A\n");
  assert.equal(await readFile(join(f.source, "b.txt"), "utf8"), "b\n");
  await f.backend.close();
  const reopened = await f.open();
  await reopened.recover("root", pending[0]!.id);
  assert.equal(await readFile(join(f.source, "b.txt"), "utf8"), "B\n");
  assert.deepEqual(await reopened.journal.listIncomplete("root"), []);
  assert.equal((await reopened.workspace.proposal("root")).changes.length, 0);
});

test("workspace: stage-rebase crash gap is reconciled without duplicate publication", async (t) => {
  let fail = true;
  const f = await workspaceFixture(t, { "a.txt": "base\n" }, {
    async fault(context) { if (fail && context.point === "after-stage-rebase") { fail = false; throw new Error("stage crash gap"); } },
  });
  await f.create();
  await staged(f.backend, "a.txt", "agent\n");
  await writeFile(join(f.source, "a.txt"), "base\neditor\n");
  await assert.rejects(f.backend.publish(await wholePlan(f.backend)), /stage crash gap/);
  const pending = (await f.backend.journal.listIncomplete("root"))[0]!;
  await f.backend.close();
  const reopened = await f.open();
  await reopened.recover("root", pending.id);
  assert.equal(await readFile(join(f.source, "a.txt"), "utf8"), "agent\neditor\n");
  assert.equal((await reopened.workspace.proposal("root")).changes.length, 0);
});

test("workspace: recovery never overwrites edits to an already journaled destination", async (t) => {
  let fail = true;
  const f = await workspaceFixture(t, { "a.txt": "a\n", "b.txt": "b\n" }, {
    async fault(context) { if (fail && context.point === "after-progress" && context.index === 0) { fail = false; throw new Error("stop after progress"); } },
  });
  await f.create(); await staged(f.backend, "a.txt", "A\n"); await staged(f.backend, "b.txt", "B\n");
  await assert.rejects(f.backend.publish(await wholePlan(f.backend)), /stop after progress/);
  await writeFile(join(f.source, "a.txt"), "a\n");
  const pending = (await f.backend.journal.listIncomplete("root"))[0]!;
  await assert.rejects(f.backend.recover("root", pending.id), /Previously published/);
  assert.equal(await readFile(join(f.source, "a.txt"), "utf8"), "a\n");
  assert.equal(await readFile(join(f.source, "b.txt"), "utf8"), "b\n");
});

test("workspace: command scope is credential-free and rejects unsafe or partial mounts", async (t) => {
  const f = await workspaceFixture(t, { "a.txt": "base\n" });
  const copy = await f.create();
  const scope = await f.backend.workspace.commandScope("root", policy());
  assert.equal(scope.mounts.length, 1);
  assert.equal(scope.mounts[0]!.hostPath, copy.roots[0]!.stagedDirectory);
  assert.equal(scope.mounts[0]!.writable, true);
  assert.deepEqual(Object.keys(scope.env).sort(), ["HOME", "LANG", "PATH"]);
  await writeFile(join(copy.roots[0]!.stagedDirectory, ".env"), "secret");
  await assert.rejects(f.backend.workspace.commandScope("root", policy()), /Protected staged/);
  await unlink(join(copy.roots[0]!.stagedDirectory, ".env"));
  const partial = { ...policy(), revision: "partial", write: [{ rootId: "main", relativePrefix: "a.txt", effect: "allow" as const }] };
  f.policies.set("root", partial);
  await assert.rejects(f.backend.workspace.commandScope("root", partial), /partial rules fail closed/);
});

test("workspace: captureNativeAuthority uses the metadata-only copy id (no currentWorkingCopy scan) with identical authority", async (t) => {
  const { captureNativeAuthority } = await import("../../core/pi/native-history.ts");
  const f = await workspaceFixture(t, { "a.txt": "a\n", "b.txt": "b\n" });
  const copy = await f.create();
  let scans = 0;
  const workspace = { ...f.backend.workspace, currentWorkingCopy: async (id: string) => { scans++; return f.backend.workspace.currentWorkingCopy(id); } };
  const policy = { effective: async () => policy_ };
  const policy_ = { revision: "r" } as never;
  const authority = await captureNativeAuthority({ policy, workspace } as never, "root");
  assert.equal(scans, 0);
  assert.ok(authority);
  assert.equal(authority.copyId, copy.id);
  assert.deepEqual(authority.files.map((entry) => entry.path).sort(), ["a.txt", "b.txt"]);
  const legacy = await captureNativeAuthority({ policy, workspace: { ...workspace, currentWorkingCopyId: undefined } } as never, "root");
  assert.equal(scans, 1);
  assert.deepEqual(legacy, authority);
  const metadata = await f.backend.workspace.currentWorkingCopyMetadata!("root");
  const { revision: _r, ...expected } = await f.backend.workspace.currentWorkingCopy("root");
  assert.deepEqual(metadata, expected);
  await assert.rejects(f.backend.workspace.currentWorkingCopyMetadata!("stranger"), /does not own/);
});
