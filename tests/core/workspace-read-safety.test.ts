import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { fstatSync, renameSync, symlinkSync, unlinkSync } from "node:fs";
import { mkdir, readFile, rename, stat, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import type { TestContext } from "node:test";
import { nativeSafety } from "../../native/index.ts";
import { enumerate, readSource } from "../../core/workspace/paths.ts";
import { file, policy, workspaceFixture } from "./workspace-fixtures.ts";

/** Swap and restore inside the actual native call, after its parent descriptor is pinned. */
function switchAncestor(t: TestContext, parent: string, sentinel: string, leaf: string): () => boolean {
  const native = nativeSafety(); let switched = false;
  for (const method of ["inspect", "inspectWithSizeDiagnostics"] as const) {
    const original = native[method];
    t.mock.method(native, method, (fd: number, name: string, body: boolean, maximum: number) => {
      if (name !== leaf || !body || switched) return original(fd, name, body, maximum);
      switched = true;
      renameSync(parent, `${parent}-saved`); symlinkSync(sentinel, parent);
      try { return original(fd, name, body, maximum); }
      finally { unlinkSync(parent); renameSync(`${parent}-saved`, parent); }
    });
  }
  return () => switched;
}

for (const operation of ["read", "snapshot", "proposal", "resolve"] as const) {
  test(`severe read ancestor race: ${operation} cannot import restored excluded-host sentinel bytes`, async (t) => {
    const f = await workspaceFixture(t, { "nested/victim.txt": "approved staged bytes\n" });
    const copy = await f.create(); const root = copy.roots[0]!.stagedDirectory;
    const sentinel = join(f.project, ".aws"); await mkdir(sentinel); await writeFile(join(sentinel, "victim.txt"), "EXCLUDED HOST SENTINEL\n");
    const switched = switchAncestor(t, join(root, "nested"), sentinel, "victim.txt");
    if (operation === "read") assert.equal((await f.backend.workspace.readAllowedFile("root", file("nested/victim.txt"), { maxBytes: 100 })).text, "approved staged bytes\n");
    if (operation === "snapshot") {
      const snapshot = await f.backend.workspace.snapshotPermittedState("root");
      assert.equal(Buffer.from(await f.backend.blobs.get(snapshot.files[0]!.content!)).toString(), "approved staged bytes\n");
    }
    if (operation === "proposal") assert.equal((await f.backend.workspace.proposal("root")).changes.length, 0);
    if (operation === "resolve") {
      const target = await f.backend.workspace.resolveTarget({ id: "read", agentId: "root", operation: "read", toolId: "read", target: { kind: "file", copyId: copy.id, area: "staged", file: file("nested/victim.txt") }, parameters: {} }, policy());
      assert.ok(target.fingerprint);
    }
    assert.ok(switched());
    assert.equal(await readFile(join(sentinel, "victim.txt"), "utf8"), "EXCLUDED HOST SENTINEL\n");
    const forbidden = createHash("sha256").update("EXCLUDED HOST SENTINEL\n").digest("hex");
    await assert.rejects(stat(join(f.backend.privateDirectory, "blobs", forbidden.slice(0, 2), forbidden.slice(2))), { code: "ENOENT" });
    const images = (await f.backend.workspace.snapshotPermittedState("root")).files;
    assert.ok(images.every((image) => image.content?.sha256 !== forbidden));
  });
}

test("severe seeding ancestor race: root staging reads the pinned source, not an excluded sentinel", async (t) => {
  const f = await workspaceFixture(t, { "nested/victim.txt": "approved disk bytes\n" });
  const sentinel = join(f.project, ".azure"); await mkdir(sentinel); await writeFile(join(sentinel, "victim.txt"), "EXCLUDED HOST SENTINEL\n");
  const switched = switchAncestor(t, join(f.source, "nested"), sentinel, "victim.txt");
  await f.create();
  assert.ok(switched());
  assert.equal((await f.backend.workspace.readAllowedFile("root", file("nested/victim.txt"), { maxBytes: 100 })).text, "approved disk bytes\n");
});

test("severe enumeration ancestor race: listings stay on a pinned directory while its pathname switches and returns", async (t) => {
  const f = await workspaceFixture(t, { "nested/approved.txt": "allowed" }); const copy = await f.create();
  const parent = join(copy.roots[0]!.stagedDirectory, "nested"); const sentinel = join(f.project, ".docker");
  await mkdir(sentinel); await writeFile(join(sentinel, "HOST-SENTINEL.txt"), "EXCLUDED");
  const native = nativeSafety(); const original = native.list; let switched = false;
  const expected = native.pin(parent); const ino = expected.ino; native.close(expected.fd);
  t.mock.method(native, "list", (fd: number) => {
    if (String(fstatSync(fd).ino) !== ino || switched) return original(fd);
    switched = true;
    renameSync(parent, `${parent}-saved`); symlinkSync(sentinel, parent);
    try { return original(fd); }
    finally { unlinkSync(parent); renameSync(`${parent}-saved`, parent); }
  });
  const files = await f.backend.workspace.listReadableFiles("root", copy.id);
  assert.ok(switched);
  assert.deepEqual(files.map((item) => item.file.path), ["nested/approved.txt"]);
});

test("severe traversal race: replacing a child directory during enumeration cannot follow a symlink", async (t) => {
  const f = await workspaceFixture(t, { "nested/approved.txt": "allowed" });
  const sentinel = join(f.project, ".aws"); await mkdir(sentinel); await writeFile(join(sentinel, "HOST-SENTINEL.txt"), "EXCLUDED");
  let switched = false;
  await assert.rejects(enumerate(f.source, async (path, directory) => {
    if (path === "nested" && directory) { switched = true; await rename(join(f.source, path), join(f.project, "saved")); await symlink(sentinel, join(f.source, path)); }
    return true;
  }), /symlink/);
  assert.ok(switched);
  await assert.rejects(readSource(f.source, "nested/HOST-SENTINEL.txt", 100), /symlink/);
});

test("staged root identity: read, snapshot, listing and target resolution reject a replacement root inode", async (t) => {
  const f = await workspaceFixture(t, { "victim.txt": "approved" }); const copy = await f.create(); const root = copy.roots[0]!.stagedDirectory;
  await rename(root, `${root}-saved`); await mkdir(root); await writeFile(join(root, "victim.txt"), "HOST SENTINEL");
  await assert.rejects(f.backend.workspace.readAllowedFile("root", file("victim.txt"), { maxBytes: 100 }), /identity changed/);
  await assert.rejects(f.backend.workspace.snapshotPermittedState("root"), /identity changed/);
  await assert.rejects(f.backend.workspace.listReadableFiles("root", copy.id), /identity changed/);
  await assert.rejects(f.backend.workspace.resolveTarget({ id: "list", agentId: "root", operation: "list", toolId: "list", target: { kind: "file", copyId: copy.id, area: "staged", file: file("") }, parameters: {} }, policy()), /identity changed/);
});

test("listings are metadata-only and do not read or cache candidate file bodies", async (t) => {
  const f = await workspaceFixture(t, { "nested/approved.txt": "allowed" }); const copy = await f.create();
  const native = nativeSafety(); let bodyReads = 0;
  for (const method of ["inspect", "inspectWithSizeDiagnostics"] as const) {
    const original = native[method];
    t.mock.method(native, method, (fd: number, leaf: string, body: boolean, maximum: number) => { if (leaf === "approved.txt" && body) bodyReads++; return original(fd, leaf, body, maximum); });
  }
  assert.equal((await f.backend.workspace.listReadableFiles("root", copy.id)).length, 1);
  assert.equal(bodyReads, 0);
});
