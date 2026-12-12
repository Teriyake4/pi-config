import assert from "node:assert/strict";
import test from "node:test";
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, stat, symlink } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { createAttachmentService } from "../../../extensions/context-attachments/service.ts";
import { openPrivateAttachmentStorage } from "../../../extensions/context-attachments/storage.ts";
import { fixture, budget, fileRef } from "./fixtures.ts";

async function directory(t: { after(callback: () => Promise<void>): void }): Promise<string> {
  const path = await mkdtemp(fileURLToPath(new URL("./.private-", import.meta.url)));
  t.after(() => rm(path, { recursive: true, force: true }));
  return path;
}

test("default scope private store survives restart with private atomic metadata and content-addressed blobs", async (t) => {
  const root = await directory(t);
  const f = await fixture();
  const { persistence: _p, blobs: _b, ...original } = f.options;
  const options = { ...original, scope: { ...original.scope, configuration: { ...original.scope.configuration, privateStoreDirectory: root } } };
  const first = await createAttachmentService(options);
  const snapshot = await first.captureThread("root", "source", budget);
  const generated = await first.storeGenerated({ ownerId: "root", title: "Map", text: "source signature", source: { producer: "repository-map", copyId: "root-copy", revision: "copy-1" } });
  await first.queueDraftReference("root", { kind: "generated", attachmentId: generated.id });
  const prepared = await first.prepareForSend("root", "persistent", [fileRef, { kind: "thread", snapshotId: snapshot.id }], budget);
  await first.acknowledgeSend("root", "persistent", "native-entry");
  const home = join(root, "context-attachments");
  assert.equal((await stat(home)).mode & 0o777, 0o700);
  assert.equal((await stat(join(home, "metadata.json"))).mode & 0o777, 0o600);
  const metadata = await readFile(join(home, "metadata.json"), "utf8");
  assert.doesNotMatch(metadata, /source signature|visible answer|first\\nsecond/);
  assert.equal((await readdir(home)).some((name) => name.startsWith(".write-")), false);
  await first.close();
  const second = await createAttachmentService(options);
  assert.deepEqual(await second.prepareForSend("root", "persistent", [fileRef, { kind: "thread", snapshotId: snapshot.id }], budget), prepared);
  assert.deepEqual(await second.readAuthorizedSnapshot("root", snapshot.id, budget), snapshot);
  assert.equal((await second.draftReferences("root")).length, 1);
  await second.acknowledgeSend("root", "persistent", "native-entry");
  await second.close();
});

test("private storage refuses concurrent owners and symlink escape directories", async (t) => {
  const root = await directory(t);
  const backend = await openPrivateAttachmentStorage(root);
  await assert.rejects(openPrivateAttachmentStorage(root), /EEXIST/);
  await backend.persistence.close?.();
  const target = join(root, "target");
  await mkdir(target, { mode: 0o700 });
  const link = join(root, "linked-store");
  await symlink(target, link);
  await assert.rejects(openPrivateAttachmentStorage(link), /Unsafe.*directory/);
  await assert.rejects(openPrivateAttachmentStorage("relative/store"), /absolute/);
});

test("blob IDs cannot escape the store and private reads reject symlinked/overexposed blobs", async (t) => {
  const root = await directory(t);
  const backend = await openPrivateAttachmentStorage(root);
  const blob = await backend.blobs.put("private text");
  await assert.rejects(backend.blobs.get({ ...blob, id: "../../outside" }), /Invalid.*ID/);
  const path = join(root, "context-attachments", "blobs", blob.id);
  assert.equal((await stat(path)).mode & 0o777, 0o600);
  await chmod(path, 0o644);
  await assert.rejects(backend.blobs.get(blob), /Unsafe.*file/);
  await chmod(path, 0o600);
  await rm(path);
  await symlink(join(root, "context-attachments", "metadata.json"), path);
  await assert.rejects(backend.blobs.get(blob));
  await backend.persistence.close?.();
});
