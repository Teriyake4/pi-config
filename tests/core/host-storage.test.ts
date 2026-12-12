import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, stat, symlink, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { openManagedAttachmentStorage } from "../../core/pi/attachment-storage.ts";
import { acquireManagedOwnerLock } from "../../core/pi/private.ts";

const project = fileURLToPath(new URL("../../", import.meta.url));
async function fixture() {
  const parent = join(project, ".test-tmp"); await mkdir(parent, { recursive: true });
  const directory = await mkdtemp(join(parent, "host-storage-"));
  const privateStore = join(directory, ".harness"); await mkdir(privateStore, { mode: 0o700 });
  return { directory, privateStore, async close() { await rm(directory, { recursive: true, force: true }); } };
}

test("host storage: native attachment adapter retains existing raw JSON, legacy hex blob IDs and private modes across reopen", async () => {
  const f = await fixture(); const home = join(f.privateStore, "context-attachments"); const blobs = join(home, "blobs");
  await mkdir(blobs, { recursive: true, mode: 0o700 });
  const text = "legacy queued context 💡\n"; const sha256 = createHash("sha256").update(text).digest("hex");
  const reference = { id: sha256, sha256, sizeBytes: Buffer.byteLength(text) };
  const metadata = { version: 1, untouched: { manifestVersion: 1, files: [{ fingerprint: "retained-verbatim" }] }, content: reference };
  await writeFile(join(home, "metadata.json"), JSON.stringify(metadata), { mode: 0o600 });
  await writeFile(join(blobs, sha256), text, { mode: 0o600 });
  const storage = await openManagedAttachmentStorage(f.directory, f.privateStore);
  try {
    assert.deepEqual(await storage.persistence.load(), metadata); assert.equal(await storage.blobs.get(reference), text);
    assert.deepEqual(await storage.blobs.put(text), reference);
    const next = { ...metadata, retainedDraftIds: ["first", "second"] }; await storage.persistence.save(next);
    await storage.persistence.close();
    const reopened = await openManagedAttachmentStorage(f.directory, f.privateStore);
    try {
      assert.deepEqual(await reopened.persistence.load(), next); assert.equal(await reopened.blobs.get(reference), text);
      assert.deepEqual(JSON.parse(await readFile(join(home, "metadata.json"), "utf8")), next);
      assert.equal((await stat(join(home, "metadata.json"))).mode & 0o077, 0);
      assert.equal((await stat(join(blobs, reference.id))).mode & 0o077, 0);
    } finally { await reopened.persistence.close(); }
    await assert.rejects(storage.persistence.load(), /closed/);
  } finally { await storage.persistence.close(); await f.close(); }
});

test("host storage: native attachment reads reject tampering and symlinks instead of resetting or following them", async () => {
  const f = await fixture(); const storage = await openManagedAttachmentStorage(f.directory, f.privateStore);
  try {
    const reference = await storage.blobs.put("authorized text"); const path = join(f.privateStore, "context-attachments", "blobs", reference.id);
    await writeFile(path, "tampered text"); await assert.rejects(storage.blobs.get(reference), /integrity/);
    const target = join(f.directory, "not-authorized.txt"); await writeFile(target, "never follow this");
    await unlink(path); await symlink(target, path); await assert.rejects(storage.blobs.get(reference));
    const metadata = join(f.privateStore, "context-attachments", "metadata.json"); await symlink(target, metadata);
    await assert.rejects(storage.persistence.load()); await assert.rejects(storage.persistence.save({ mustNotReplaceSymlink: true }));
    assert.equal(await readFile(target, "utf8"), "never follow this");
  } finally { await storage.persistence.close(); await f.close(); }
});

test("host owner lock: kernel ownership is exclusive, persistent and idempotently released; legacy PID/directory markers never auto-migrate", async () => {
  const f = await fixture(); const path = join(f.privateStore, "managed-owner.lock"); let release: (() => Promise<void>) | undefined;
  try {
    release = await acquireManagedOwnerLock(f.privateStore); const inode = (await stat(path)).ino;
    await assert.rejects(acquireManagedOwnerLock(f.privateStore), /OS lock is held/);
    await release(); await release(); assert.equal((await stat(path)).ino, inode);
    release = await acquireManagedOwnerLock(f.privateStore); await release();
    await writeFile(path, JSON.stringify({ pid: 12345 })); await assert.rejects(acquireManagedOwnerLock(f.privateStore), /Legacy managed-owner.lock/);
    assert.equal(await readFile(path, "utf8"), JSON.stringify({ pid: 12345 }));
    await unlink(path); await mkdir(path, { mode: 0o700 }); await assert.rejects(acquireManagedOwnerLock(f.privateStore));
    assert.ok((await stat(path)).isDirectory());
  } finally { await release?.(); await f.close(); }
});
