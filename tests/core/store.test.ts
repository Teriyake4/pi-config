import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { chmod, link, lstat, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import test from "node:test";
import type { TestContext } from "node:test";
import { openAtomicJsonStore, openBlobStore } from "../../core/store/index.ts";
import { setTimeout as delay } from "node:timers/promises";
import { CommitUncertainError, StoreLockedError, withFileLock } from "../../core/store/files.ts";
import { nativeSafety } from "../../native/index.ts";
import { mutateFile, reconcileAtomicIntents } from "../../core/store/mutations.ts";

async function fixture(t: TestContext): Promise<string> {
  const parent = fileURLToPath(new URL("../../.test-tmp/", import.meta.url));
  await mkdir(parent, { recursive: true, mode: 0o700 });
  const root = await mkdtemp(join(parent, "store-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

function gate() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

test("file lock: delayed inherited continuation must contend with a new independent holder", { timeout: 5000 }, async (t) => {
  const root = await fixture(t);
  const start = gate(), held = gate(), release = gate();
  const options = { reentrant: true, timeoutMs: 1500 };
  let delayed!: Promise<void>;
  let entered = false;
  await withFileLock(root, "publish.lock", async () => {
    delayed = start.promise.then(() => withFileLock(root, "publish.lock", async () => { entered = true; }, options));
  }, options);
  const independent = withFileLock(root, "publish.lock", async () => { held.resolve(); await release.promise; }, options);
  await held.promise;
  start.resolve();
  try { await delay(40); assert.equal(entered, false); }
  finally { release.resolve(); await Promise.all([independent, delayed]); }
  assert.equal(entered, true);
});

test("file lock: overlapping reentry fails, sequential nesting works, and an active nested callback drains before release", { timeout: 5000 }, async (t) => {
  const root = await fixture(t);
  const started = gate(), release = gate(), bodyDone = gate();
  const lock = <T>(action: () => Promise<T>) => withFileLock(root, "publish.lock", action, { reentrant: true });
  const outer = lock(async () => {
    const child = lock(async () => { started.resolve(); await release.promise; await lock(async () => {}); });
    void child.catch(() => {});
    await started.promise;
    try { await assert.rejects(lock(async () => assert.fail("overlapping sibling entered")), StoreLockedError); }
    finally { bodyDone.resolve(); }
  });
  await bodyDone.promise;
  let acquired = false;
  const independent = lock(async () => { acquired = true; });
  try { await delay(40); assert.equal(acquired, false); }
  finally { release.resolve(); await Promise.all([outer, independent]); }
  assert.equal(acquired, true);
  await lock(async () => { await lock(async () => {}); await lock(async () => {}); });
});

test("store: durable revisions, private permissions, detached reads and rollback", async (t) => {
  const root = await fixture(t);
  const options = { projectDirectory: root, directory: join(root, "private"), initialValue: { count: 0 } };
  const store = await openAtomicJsonStore(options);
  assert.equal((await lstat(store.directory)).mode & 0o777, 0o700);
  assert.equal((await lstat(store.path)).mode & 0o777, 0o600);
  const result = await store.transaction((draft) => { draft.count++; return "committed"; });
  assert.equal(result.result, "committed");
  assert.equal(result.snapshot.revision, 1);
  result.snapshot.value.count = 99;
  assert.equal((await store.read()).value.count, 1);
  await assert.rejects(store.transaction((draft) => { draft.count = 42; throw new Error("rollback"); }), /rollback/);
  assert.equal((await store.read()).value.count, 1);
  await store.close();
  await assert.rejects(store.read(), /closed/);
  const reopened = await openAtomicJsonStore(options);
  assert.deepEqual(await reopened.read(), { schemaVersion: 1, revision: 1, value: { count: 1 } });
  await reopened.close();
});

test("store: independent handles serialize concurrent transactions without lost updates", async (t) => {
  const root = await fixture(t);
  const options = { projectDirectory: root, directory: join(root, "private"), initialValue: { count: 0 } };
  const a = await openAtomicJsonStore(options);
  const b = await openAtomicJsonStore(options);
  await Promise.all(Array.from({ length: 12 }, (_item, index) => (index % 2 ? a : b).transaction(async (draft) => {
    const old = draft.count;
    await new Promise((resolve) => setTimeout(resolve, 1));
    draft.count = old + 1;
  })));
  assert.equal((await a.read()).value.count, 12);
  assert.equal((await b.read()).revision, 12);
  await Promise.all([a.close(), b.close()]);
});

test("store: separate Node processes share the same durable lock", { timeout: 15000 }, async (t) => {
  const root = await fixture(t);
  const options = { projectDirectory: root, directory: join(root, "private"), initialValue: { count: 0 } };
  const module = new URL("../../core/store/index.ts", import.meta.url).href;
  const source = `import { openAtomicJsonStore } from ${JSON.stringify(module)}; const store = await openAtomicJsonStore(${JSON.stringify(options)}); for (let i = 0; i < 4; i++) await store.transaction(draft => { draft.count++; }); await store.close();`;
  await Promise.all([0, 1].map(() => promisify(execFile)(process.execPath, ["--experimental-strip-types", "--input-type=module", "-e", source], { timeout: 10000 })));
  const store = await openAtomicJsonStore(options);
  assert.equal((await store.read()).value.count, 8);
  await store.close();
});

test("native recovery: ignores regular .DS_Store but rejects unknown operation entries", async (t) => {
  const root = await fixture(t);
  await writeFile(join(root, "record.json"), "before", { mode: 0o600 });
  await mutateFile({ root, path: "record.json", bytes: Buffer.from("after"), expected: { kind: "file", bytes: Buffer.from("before"), mode: 0o600 } });
  const nativeDirectory = join(root, ".harness-native");
  await writeFile(join(nativeDirectory, ".DS_Store"), "harmless metadata", { mode: 0o600 });
  await reconcileAtomicIntents(root, "record.json");
  assert.equal(await readFile(join(root, "record.json"), "utf8"), "after");
  assert.equal(await readFile(join(nativeDirectory, ".DS_Store"), "utf8"), "harmless metadata");

  await writeFile(join(nativeDirectory, "unknown!"), "evidence", { mode: 0o600 });
  await assert.rejects(reconcileAtomicIntents(root, "record.json"), /Invalid native operation directory entry "unknown!"/);
  assert.equal(await readFile(join(nativeDirectory, "unknown!"), "utf8"), "evidence");
});

test("store: validation and invalid JSON values do not replace prior state", async (t) => {
  const root = await fixture(t);
  const store = await openAtomicJsonStore({
    projectDirectory: root, directory: join(root, "private"), initialValue: { count: 0 },
    validate(value) {
      if (typeof value !== "object" || value === null || !("count" in value) || typeof value.count !== "number" || value.count < 0) throw new Error("invalid count");
    },
  });
  await assert.rejects(store.transaction((draft) => { draft.count = -1; }), /invalid count/);
  await assert.rejects(store.transaction((draft) => { draft.count = Infinity; }), /finite JSON/);
  assert.equal((await store.read()).revision, 0);
  await store.close();
});

test("store: fault before rename rolls back, after rename reports uncertain commit", async (t) => {
  const root = await fixture(t);
  let point: "before-rename" | "after-rename" = "before-rename";
  const store = await openAtomicJsonStore({
    projectDirectory: root, directory: join(root, "private"), initialValue: { count: 0 },
    async fault(at) { if (at === point) throw new Error(`fault:${at}`); },
  });
  await assert.rejects(store.transaction((draft) => { draft.count++; }), /fault:before-rename/);
  assert.equal((await store.read()).value.count, 0);
  point = "after-rename";
  await assert.rejects(store.transaction((draft) => { draft.count++; }), CommitUncertainError);
  assert.equal((await store.read()).value.count, 1);
  await store.close();
});

test("store: OS locks are bounded, stale lock-file contents do not block, and nested transactions fail", async (t) => {
  const root = await fixture(t);
  const directory = join(root, "private");
  await mkdir(directory, { mode: 0o700 });
  await writeFile(join(directory, "metadata.json.lock"), "orphan", { mode: 0o600 });
  const native = nativeSafety();
  const parent = native.pin(directory);
  const fd = native.lockOpen(parent.fd, "metadata.json.lock");
  try {
    assert.equal(native.lockTry(fd, false), true);
    await assert.rejects(openAtomicJsonStore({ projectDirectory: root, directory, initialValue: {}, lockTimeoutMs: 5 }), StoreLockedError);
  } finally { native.close(fd); native.close(parent.fd); }
  const store = await openAtomicJsonStore({ projectDirectory: root, directory, initialValue: {} });
  await assert.rejects(store.transaction(async () => store.transaction(() => {})), /Nested transaction/);
  await store.close();
});

test("store: corrupt envelopes, symlink directories and external paths fail closed", async (t) => {
  const root = await fixture(t);
  const options = { projectDirectory: root, directory: join(root, "private"), initialValue: {} };
  const store = await openAtomicJsonStore(options);
  await store.close();
  await writeFile(store.path, "{bad", { mode: 0o600 });
  await assert.rejects(openAtomicJsonStore(options), /Cannot read JSON/);
  const actual = join(root, "actual");
  await mkdir(actual);
  await symlink(actual, join(root, "alias"));
  await assert.rejects(openAtomicJsonStore({ ...options, directory: join(root, "alias", "private") }), /real directory|symlink/);
  await assert.rejects(openAtomicJsonStore({ ...options, directory: join(root, "..", "escape") }), /inside the project/);
});

test("blobs: binary content deduplicates, survives reopen and verifies digest/size/permissions", async (t) => {
  const root = await fixture(t);
  const options = { projectDirectory: root, directory: join(root, "blobs") };
  const blobs = await openBlobStore(options);
  const bytes = Uint8Array.from([0, 1, 255, 42]);
  const reference = await blobs.put(bytes);
  assert.deepEqual(await blobs.put(bytes), reference);
  assert.deepEqual(Buffer.from(await (await openBlobStore(options)).get(reference)), Buffer.from(bytes));
  await assert.rejects(blobs.get({ ...reference, id: "../../secret" }), /Invalid blob/);
  await assert.rejects(blobs.get({ ...reference, sizeBytes: 1 }), /verification/);
  const path = join(options.directory, reference.sha256.slice(0, 2), reference.sha256.slice(2));
  assert.equal((await lstat(path)).mode & 0o777, 0o600);
  await chmod(path, 0o644);
  await assert.rejects(blobs.get(reference), /private/);
  await chmod(path, 0o600);
  await writeFile(path, "corrupt");
  await assert.rejects(blobs.get(reference), /verification/);
});

test("blobs: hard links, symlinked content and oversized content are rejected", async (t) => {
  const root = await fixture(t);
  const options = { projectDirectory: root, directory: join(root, "blobs"), maxBytes: 8 };
  const blobs = await openBlobStore(options);
  await assert.rejects(blobs.put("ninebytes"), /limit/);
  const reference = await blobs.put("content");
  const path = join(options.directory, reference.sha256.slice(0, 2), reference.sha256.slice(2));
  await link(path, join(root, "linked"));
  await assert.rejects(blobs.get(reference), /Unsafe/);
  await rm(join(root, "linked"));
  await rm(path);
  const target = join(root, "target");
  await writeFile(target, "content", { mode: 0o600 });
  await symlink(target, path);
  await assert.rejects(blobs.get(reference));
  assert.equal((await readFile(target)).toString(), "content");
});

test("blobs: put on an existing blob is metadata-only (no re-read/re-hash) and a size-mismatched blob fails closed", async (t) => {
  const root = await fixture(t);
  const options = { projectDirectory: root, directory: join(root, "blobs") };
  const blobs = await openBlobStore(options);
  const bytes = Buffer.from("existing blob content");
  const reference = await blobs.put(bytes);
  const native = nativeSafety();
  const original = native.inspect;
  let bodyReads = 0;
  (native as { inspect: typeof original }).inspect = (fd, leaf, body, max, after) => { if (body) bodyReads++; return after ? original(fd, leaf, body, max, after) : original(fd, leaf, body, max); };
  t.after(() => { (native as { inspect: typeof original }).inspect = original; });
  assert.deepEqual(await blobs.put(bytes), reference);
  assert.equal(bodyReads, 0);
  const path = join(options.directory, reference.sha256.slice(0, 2), reference.sha256.slice(2));
  await writeFile(path, "short");
  await assert.rejects(blobs.put(bytes), /verification/);
  await chmod(path, 0o644);
  await assert.rejects(blobs.put(bytes), /private/);
  await chmod(path, 0o600);
  // Read path still verifies content.
  await assert.rejects(blobs.get(reference), /verification/);
});
