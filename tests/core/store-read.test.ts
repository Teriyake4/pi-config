import assert from "node:assert/strict";
import { chmodSync, linkSync, renameSync, symlinkSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import type { TestContext } from "node:test";
import { openAtomicJsonStore, openBlobStore } from "../../core/store/index.ts";
import { readRegularFile } from "../../core/store/files.ts";
import { nativeSafety } from "../../native/index.ts";

async function fixture(t: TestContext): Promise<string> {
  const parent = fileURLToPath(new URL("../../.test-tmp/", import.meta.url));
  await mkdir(parent, { recursive: true, mode: 0o700 });
  const project = await mkdtemp(join(parent, "store-read-"));
  t.after(() => rm(project, { recursive: true, force: true }));
  return project;
}

function afterRead(t: TestContext, leaf: string, action: () => void, every = false): void {
  const native = nativeSafety(); const original = native.inspect; let invoked = false;
  t.mock.method(native, "inspect", (fd: number, name: string, body: boolean, maximum: number) => {
    if (name !== leaf || !body || (invoked && !every)) return original(fd, name, body, maximum);
    invoked = true;
    return original(fd, name, body, maximum, action);
  });
}

test("store reads: the byte limit is inclusive and an oversized file reports an escaped leaf and exact sizes", async (t) => {
  const project = await fixture(t);
  const leaf = 'report"\n\u001b\u009b\u202e.txt'; const path = join(project, leaf);
  const bytes = Buffer.from("café");
  await writeFile(path, bytes, { mode: 0o600 });
  assert.deepEqual(await readRegularFile(path, 5), bytes);

  const native = nativeSafety();
  await assert.rejects(readRegularFile(path, 4), (error: Error) => {
    assert.equal(error.message, "Read limit exceeded: File too large");
    assert.ok("code" in error && error.code === "EFBIG");
    assert.ok(!("actualBytes" in error) && !("cause" in error));
    return true;
  });
  const inspect = t.mock.method(native, "inspectWithSizeDiagnostics");
  await assert.rejects(readRegularFile(path, 4, { sizeDiagnostics: true }), {
    code: "EFBIG",
    actualBytes: "5",
    message: String.raw`File too large: "report\"\n\u001b\u009b\u202e.txt" (5 bytes; read limit 4 bytes).`,
  });
  assert.equal(inspect.mock.callCount(), 1);
});

test("store reads: links are unsafe even when the target exceeds the read limit", async (t) => {
  const project = await fixture(t); const target = join(project, "target");
  await writeFile(target, "oversized");
  const symlink = join(project, "symlink"); const hardlink = join(project, "hardlink");
  symlinkSync(target, symlink); linkSync(target, hardlink);
  for (const sizeDiagnostics of [false, true]) {
    await assert.rejects(readRegularFile(symlink, 1, { sizeDiagnostics }), { message: "Unsafe regular file: symlink" });
    await assert.rejects(readRegularFile(hardlink, 1, { sizeDiagnostics }), { message: "Unsafe regular file: hardlink" });
  }
});

test("native reads: a hard link added after opening is stale, not a size error", async (t) => {
  const project = await fixture(t); const path = join(project, "record.txt");
  await writeFile(path, "one");
  const native = nativeSafety(); const pin = native.pin(project);
  try {
    assert.throws(() => native.inspectWithSizeDiagnostics(pin.fd, "record.txt", true, 3,
      () => linkSync(path, join(project, "linked.txt"))), { code: "ESTALE", message: /changed while reading/ });
  } finally { native.close(pin.fd); }
});

test("store reads: atomic rename during the native read retries a changed fd without mixing versions", async (t) => {
  const project = await fixture(t); const path = join(project, "record.json");
  await writeFile(path, "original payload", { mode: 0o600 });
  afterRead(t, "record.json", () => { writeFileSync(join(project, "save"), "replacement payload", { mode: 0o600 }); renameSync(join(project, "save"), path); });
  assert.equal((await readRegularFile(path)).toString(), "replacement payload");
});

test("store reads: repeated in-place writes exhaust bounded retries without returning changed bytes", async (t) => {
  const project = await fixture(t); const path = join(project, "record.json");
  await writeFile(path, "original", { mode: 0o600 });
  let generation = 0;
  afterRead(t, "record.json", () => { writeFileSync(path, (++generation).toString().padEnd(8)); const time = new Date(Date.now() + generation * 1000); utimesSync(path, time, time); }, true);
  await assert.rejects(readRegularFile(path), { code: "ESTALE", message: /changed while reading/ });
  assert.equal(generation, 4);
});

test("store reads: actual inode permissions are checked after a metadata race", async (t) => {
  const project = await fixture(t); const path = join(project, "record.json");
  await writeFile(path, "original", { mode: 0o600 });
  afterRead(t, "record.json", () => chmodSync(path, 0o644));
  await assert.rejects(readRegularFile(path, 100, { privateMode: true }), /private/);
});

test("store reads: symlink replacement remains forbidden and its target is untouched", async (t) => {
  const project = await fixture(t); const path = join(project, "record.json"); const other = join(project, "other.json");
  await writeFile(path, "original", { mode: 0o600 }); await writeFile(other, "private target", { mode: 0o600 });
  afterRead(t, "record.json", () => { unlinkSync(path); symlinkSync(other, path); });
  await assert.rejects(readRegularFile(path), /Unsafe/);
  assert.equal(await readFile(other, "utf8"), "private target");
});

test("store reads: new hard links during a read are rejected", async (t) => {
  const project = await fixture(t); const path = join(project, "record.json");
  await writeFile(path, "original", { mode: 0o600 });
  afterRead(t, "record.json", () => linkSync(path, join(project, "linked.json")));
  await assert.rejects(readRegularFile(path), /Unsafe/);
});

test("store reads: ancestor can switch to an excluded sentinel and back, but the read stays pinned", async (t) => {
  const project = await fixture(t); const parent = join(project, "allowed"); const sentinel = join(project, ".aws");
  await mkdir(parent); await mkdir(sentinel); await writeFile(join(parent, "record.json"), "approved", { mode: 0o600 });
  await writeFile(join(sentinel, "record.json"), "EXCLUDED HOST SENTINEL", { mode: 0o600 });
  const native = nativeSafety(); const original = native.inspect; let switched = false;
  t.mock.method(native, "inspect", (fd: number, leaf: string, body: boolean, maximum: number) => {
    if (leaf !== "record.json" || !body || switched) return original(fd, leaf, body, maximum);
    switched = true;
    renameSync(parent, join(project, "saved")); symlinkSync(sentinel, parent);
    try { return original(fd, leaf, body, maximum); }
    finally { unlinkSync(parent); renameSync(join(project, "saved"), parent); }
  });
  assert.equal((await readRegularFile(join(parent, "record.json"))).toString(), "approved");
  assert.ok(switched);
  assert.equal(await readFile(join(sentinel, "record.json"), "utf8"), "EXCLUDED HOST SENTINEL");
});

test("blobs: digest authorization and privacy apply to the pinned shard, never its swapped pathname", async (t) => {
  const project = await fixture(t); const directory = join(project, "blobs"); const blobs = await openBlobStore({ projectDirectory: project, directory });
  const reference = await blobs.put("approved blob"); const leaf = reference.sha256.slice(2); const shard = join(directory, reference.sha256.slice(0, 2));
  const sentinel = join(project, ".azure"); await mkdir(sentinel); await writeFile(join(sentinel, leaf), "HOST SENTINEL", { mode: 0o644 });
  const native = nativeSafety(); const original = native.inspect; let switched = false;
  t.mock.method(native, "inspect", (fd: number, name: string, body: boolean, maximum: number) => {
    if (name !== leaf || !body || switched) return original(fd, name, body, maximum);
    switched = true;
    renameSync(shard, join(project, "saved-shard")); symlinkSync(sentinel, shard);
    try { return original(fd, name, body, maximum); }
    finally { unlinkSync(shard); renameSync(join(project, "saved-shard"), shard); }
  });
  assert.equal(Buffer.from(await blobs.get(reference)).toString(), "approved blob");
  assert.ok(switched);
  assert.equal(await readFile(join(sentinel, leaf), "utf8"), "HOST SENTINEL");
});

test("blobs: concurrent identical puts safely converge on one verified content address", async (t) => {
  const project = await fixture(t); const directory = join(project, "blobs");
  const a = await openBlobStore({ projectDirectory: project, directory }); const b = await openBlobStore({ projectDirectory: project, directory });
  const references = await Promise.all(Array.from({ length: 12 }, (_value, index) => (index % 2 ? a : b).put("same bytes")));
  assert.ok(references.every((reference) => reference.sha256 === references[0]!.sha256));
  assert.equal(Buffer.from(await a.get(references[0]!)).toString(), "same bytes");
});

test("store identities: replacing the private directory cannot substitute a different valid JSON envelope", async (t) => {
  const project = await fixture(t); const directory = join(project, "private");
  const store = await openAtomicJsonStore({ projectDirectory: project, directory, initialValue: { secret: "approved" } });
  t.after(() => store.close());
  renameSync(directory, join(project, "saved-private")); await mkdir(directory, { mode: 0o700 });
  await writeFile(join(directory, "metadata.json"), JSON.stringify({ schemaVersion: 1, revision: 0, value: { secret: "HOST SENTINEL" } }), { mode: 0o600 });
  await assert.rejects(store.read(), /identity changed/);
});

test("store reads: concurrent atomic session-policy-sized updates return only coherent snapshots", { timeout: 15000 }, async (t) => {
  const project = await fixture(t);
  const payload = (generation: number): string => `${generation}:${"x".repeat(8192)}`;
  const options = { projectDirectory: project, directory: join(project, "private"), name: "session-policy.json", initialValue: { generation: 0, payload: payload(0) } };
  const writer = await openAtomicJsonStore(options); const reader = await openAtomicJsonStore(options);
  t.after(async () => { await writer.close(); await reader.close(); });
  const update = async (): Promise<void> => {
    for (let generation = 1; generation <= 24; generation++) await writer.transaction((draft) => { draft.generation = generation; draft.payload = payload(generation); });
  };
  const read = async (): Promise<void> => {
    for (let i = 0; i < 64; i++) { const snapshot = await reader.read(); assert.equal(snapshot.value.payload, payload(snapshot.value.generation)); assert.equal(snapshot.revision, snapshot.value.generation); }
  };
  const outcomes = await Promise.allSettled([update(), read(), read(), read()]);
  for (const outcome of outcomes) if (outcome.status === "rejected") throw outcome.reason;
  assert.equal((await reader.read()).value.generation, 24);
});
