import assert from "node:assert/strict";
import { chmodSync, renameSync, utimesSync, writeFileSync } from "node:fs";
import { lstat, mkdir, mkdtemp, open, readFile, rename, rm, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import type { TestContext } from "node:test";
import { AtomicMutationConflictError, inspectMutationEvidence, mutateFile, mutationWasStarted, reconcileAtomicIntents } from "../../core/store/mutations.ts";
import { nativeSafety } from "../../native/index.ts";

const fileIdentity = async (path: string) => {
  const { dev, ino } = await lstat(path, { bigint: true });
  return { dev: String(dev), ino: String(ino) };
};
async function fixture(t: TestContext): Promise<string> {
  const parent = fileURLToPath(new URL("../../.test-tmp/", import.meta.url));
  await mkdir(parent, { recursive: true, mode: 0o700 });
  const root = await mkdtemp(join(parent, "store-mutations-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

async function replacement(t: TestContext) {
  const root = await fixture(t);
  const path = "record.txt", destination = join(root, path), save = join(root, "save.txt");
  const bytes = Buffer.from("before"), mode = 0o600;
  await writeFile(destination, bytes, { mode });
  await writeFile(save, bytes, { mode });
  const expected = { kind: "file" as const, bytes, mode, identity: await fileIdentity(destination) };
  const saved = await fileIdentity(save);
  assert.notDeepEqual(saved, expected.identity);
  const options = { root, path, bytes: Buffer.from("after"), mode, expected, operationId: "replace" };
  return { options, save, saved, destination, receipt: join(root, ".harness-native", options.operationId) };
}

test("identity-bound replacement refuses a same-byte save at final preflight without moving it", async t => {
  const { options, save, saved, destination, receipt } = await replacement(t);
  await assert.rejects(mutateFile({ ...options, afterPreflight: () => rename(save, destination) }), /Destination identity changed/);
  assert.deepEqual(await fileIdentity(destination), saved);
  assert.equal(inspectMutationEvidence(receipt, options), "prepared");
  const { identity: _identity, ...legacy } = options.expected;
  assert.throws(() => inspectMutationEvidence(receipt, { ...options, expected: legacy }), /intent or approved parent identity changed/);
});

for (const interrupted of [false, true]) {
  test(`identity-bound replacement rejects the same-byte inode actually displaced${interrupted ? " after restart" : ""}`, async t => {
    const { options, save, saved, destination, receipt } = await replacement(t);
    const native = nativeSafety(), mutate = native.mutate;
    let swapped = false;
    t.mock.method(native, "mutate", (...args: Parameters<typeof mutate>) => {
      if (!swapped && args[1] === "slot" && args[3] === options.path && args[4]) {
        swapped = true;
        renameSync(save, destination);
      }
      return mutate(...args);
    });
    const conflict = (error: unknown) => error instanceof AtomicMutationConflictError && error.restored && error.retained.some(({ name, entry }) =>
      name === "restore-0" && entry.bytes?.toString() === "before");
    if (interrupted) {
      await assert.rejects(mutateFile({ ...options, async afterMutation() { throw new Error("interrupted"); } }), /interrupted/);
      assert.throws(() => inspectMutationEvidence(receipt, options), /outgoing evidence differs/);
      await assert.rejects(reconcileAtomicIntents(options.root, options.path), conflict);
    } else {
      await assert.rejects(mutateFile(options), conflict);
    }
    assert.ok(swapped);
    assert.deepEqual(await fileIdentity(destination), saved);
    assert.equal(await readFile(destination, "utf8"), "before");
    assert.throws(() => inspectMutationEvidence(receipt, options), /explicit conflict resolution/);
  });
}

test("verified identity-bound evidence is recognized after interruption, and its slot remains bound", async t => {
  const { options, save, receipt } = await replacement(t);
  await assert.rejects(mutateFile({ ...options, async afterMutation() { throw new Error("interrupted"); } }), /interrupted/);
  assert.equal(inspectMutationEvidence(receipt, options), "exchanged");
  await reconcileAtomicIntents(options.root, options.path);
  assert.equal((await mutateFile(options)).recovered, true);
  await rename(save, join(receipt, "slot"));
  assert.throws(() => inspectMutationEvidence(receipt, options), /outgoing evidence differs/);
  await assert.rejects(mutateFile(options), /outgoing evidence differs/);
});

test("native operations distinguish an empty receipt directory from a missing manifest with exchange evidence", async t => {
  const { options, destination, receipt } = await replacement(t);
  await mkdir(receipt, { recursive: true, mode: 0o700 });
  assert.equal(mutationWasStarted(receipt), false);
  assert.equal(inspectMutationEvidence(receipt, options), "absent");
  await assert.rejects(mutateFile({ ...options, async afterMutation() { throw new Error("interrupted"); } }), /interrupted/);
  await unlink(join(receipt, "manifest.json"));
  const error = /manifest is missing.*retain/i;
  assert.throws(() => mutationWasStarted(receipt), error);
  assert.throws(() => inspectMutationEvidence(receipt, options), error);
  await assert.rejects(reconcileAtomicIntents(options.root, options.path), error);
  const { expected: _expected, ...withoutExpected } = options;
  await assert.rejects(mutateFile(withoutExpected), error);
  assert.equal(await readFile(destination, "utf8"), "after");
  assert.equal(await readFile(join(receipt, "slot"), "utf8"), "before");
  await assert.rejects(lstat(join(receipt, "manifest.json")), { code: "ENOENT" });
});

test("a restored replacement never looks prepared when the final conflict receipt is missing", async t => {
  const { options, save, saved, destination, receipt } = await replacement(t);
  const native = nativeSafety(), mutate = native.mutate, inspect = native.inspect;
  let raced = false;
  // Model a filesystem that retains the elevated mode during exchange.
  t.mock.method(native, "inspect", (...args: Parameters<typeof inspect>) => {
    const entry = inspect(...args);
    return raced && entry.dev === saved.dev && entry.ino === saved.ino ? { ...entry, mode: 0o4600 } : entry;
  });
  t.mock.method(native, "mutate", (...args: Parameters<typeof mutate>) => {
    if (!raced && args[1] === "slot" && args[3] === options.path && args[4]) {
      raced = true;
      renameSync(save, destination);
    }
    return mutate(...args);
  });
  await assert.rejects(mutateFile(options), (error: unknown) => error instanceof AtomicMutationConflictError && error.restored);
  assert.deepEqual(await fileIdentity(destination), saved);
  assert.equal(await readFile(join(receipt, "slot"), "utf8"), "after", "restoration returned the candidate to slot");
  await unlink(join(receipt, "conflict.json"));
  assert.throws(() => inspectMutationEvidence(receipt, options), /explicit conflict resolution/);
  await assert.rejects(mutateFile(options), /explicit conflict resolution/);
});

for (const change of ["bytes", "mode", "mtime", "bytes with mutable input"] as const) {
  test(`replacement restoration preserves a raced in-place candidate change to ${change}`, async t => {
    const { options, destination, receipt } = await replacement(t);
    const native = nativeSafety(), { create, mutate } = native;
    const originalTime = 946684800;
    t.mock.method(native, "create", (...args: Parameters<typeof create>) => {
      create(...args);
      if (args[1] === "slot") utimesSync(join(receipt, "slot"), originalTime, originalTime);
    });
    let candidate: Awaited<ReturnType<typeof fileIdentity>> | undefined;
    let raced = false;
    t.mock.method(native, "mutate", (...args: Parameters<typeof mutate>) => {
      if (!raced && candidate && args[1] === "slot" && args[3] === options.path && args[4]) {
        raced = true;
        if (change === "bytes" || change === "bytes with mutable input") {
          writeFileSync(destination, "saved");
          utimesSync(destination, originalTime, originalTime);
          if (change === "bytes with mutable input") options.bytes.write("saved");
        } else if (change === "mode") chmodSync(destination, 0o400);
        else utimesSync(destination, originalTime + 1, originalTime + 1);
      }
      return mutate(...args);
    });
    const savedBytes = change === "bytes" || change === "bytes with mutable input" ? "saved" : "after";
    const savedMode = change === "mode" ? 0o400 : options.mode;
    await assert.rejects(mutateFile({ ...options, async verifyAfterMutation() {
      candidate = await fileIdentity(destination);
      throw new Error("verification failed");
    } }), (error: unknown) => {
      assert.ok(error instanceof AtomicMutationConflictError);
      assert.equal(error.restored, false);
      assert.ok(error.retained.some(({ name, entry }) => name === "restore-1" && entry.bytes?.toString() === savedBytes && entry.mode === savedMode));
      return true;
    });
    assert.ok(raced);
    assert.deepEqual(await fileIdentity(destination), candidate);
    assert.equal(await readFile(destination, "utf8"), savedBytes);
    assert.equal((await lstat(destination)).mode & 0o777, savedMode);
    assert.equal((await lstat(destination)).mtimeMs, (originalTime + (change === "mtime" ? 1 : 0)) * 1000);
    assert.deepEqual(await fileIdentity(join(receipt, "slot")), options.expected.identity);
    assert.equal(await readFile(join(receipt, "slot"), "utf8"), "before");
  });
}

test("interrupted replacement does not exchange over an already edited candidate", async t => {
  const { options, destination, receipt } = await replacement(t);
  const native = nativeSafety(), mutate = native.mutate;
  t.mock.method(native, "mutate", (...args: Parameters<typeof mutate>) => {
    if (args[1] === "slot" && args[3] === options.path && args[4]) writeFileSync(destination, "first editor save");
    return mutate(...args);
  });
  await assert.rejects(mutateFile({ ...options, async afterMutation() { throw new Error("interrupted"); } }), /interrupted/);
  const candidate = await fileIdentity(destination);
  await writeFile(destination, "newer editor save");
  await assert.rejects(reconcileAtomicIntents(options.root, options.path), (error: unknown) =>
    error instanceof AtomicMutationConflictError && !error.restored);
  assert.deepEqual(await fileIdentity(destination), candidate);
  assert.equal(await readFile(destination, "utf8"), "newer editor save");
  assert.equal(await readFile(join(receipt, "slot"), "utf8"), "first editor save");
  assert.throws(() => inspectMutationEvidence(receipt, options), /explicit conflict resolution/);
});

test("an unverifiable save displaced during restoration remains explicit conflict evidence", async t => {
  const { options, destination, receipt } = await replacement(t);
  const native = nativeSafety(), { inspect, mutate } = native;
  let verifying = false, parked = false;
  t.mock.method(native, "mutate", (...args: Parameters<typeof mutate>) => {
    if (!verifying || args[1] !== "slot" || args[3] !== options.path || !args[4]) return mutate(...args);
    writeFileSync(destination, "new editor save");
    mutate(...args);
    parked = true;
  });
  t.mock.method(native, "inspect", (...args: Parameters<typeof inspect>) => {
    if (parked && args[1] === "slot" && args[2]) throw new Error("read changed while inspecting the save");
    return inspect(...args);
  });
  await assert.rejects(mutateFile({ ...options, async verifyAfterMutation() { verifying = true; throw new Error("verification failed"); } }), (error: unknown) => {
    assert.ok(error instanceof AtomicMutationConflictError);
    assert.equal(error.restored, false);
    assert.ok(error.retained.some(({ name, entry }) => name === "slot" && entry.kind === "file" && entry.bytes === undefined));
    return true;
  });
  assert.ok(parked);
  assert.equal(await readFile(join(receipt, "slot"), "utf8"), "new editor save");
  assert.throws(() => inspectMutationEvidence(receipt, options), /explicit conflict resolution/);
});

for (const deletion of [false, true]) {
  test(`uncertain ${deletion ? "deletion" : "replacement"} restoration retains the elevated-mode editor version`, async t => {
    const { options, destination, receipt } = await replacement(t);
    const { bytes: _bytes, ...remove } = options;
    const intent = deletion ? remove : options;
    const original = options.expected.identity;
    const native = nativeSafety(), { inspect, mutate } = native;
    let exchanged = false, restoredMove = false;
    let candidate: Awaited<ReturnType<typeof fileIdentity>> | undefined;
    t.mock.method(native, "inspect", (...args: Parameters<typeof inspect>) => {
      if (!deletion && restoredMove && args[1] === "slot" && args[2]) throw new Error("read changed while inspecting the save");
      const entry = inspect(...args);
      // Model special bits that survive rename without setting them on the fixture.
      return exchanged && entry.dev === original.dev && entry.ino === original.ino ? { ...entry, mode: 0o4600 } : entry;
    });
    t.mock.method(native, "mutate", (...args: Parameters<typeof mutate>) => {
      const restoring = args[1] === "slot" && args[3] === options.path;
      const initial = deletion ? args[1] === options.path && args[3] === "slot" : restoring && !exchanged;
      if (initial) writeFileSync(destination, "first editor save");
      if (restoring && exchanged && !deletion) writeFileSync(destination, "later editor save");
      mutate(...args);
      if (initial) exchanged = true;
      else if (restoring) {
        restoredMove = true;
        if (deletion) writeFileSync(destination, "later editor save");
      }
    });
    const conflict = (error: unknown) => {
      assert.ok(error instanceof AtomicMutationConflictError);
      assert.equal(error.restored, false);
      assert.ok(error.retained.some(({ name, entry }) => name === "restore-0" && entry.mode === 0o600 && entry.bytes?.toString() === "first editor save"));
      return true;
    };
    await assert.rejects(mutateFile({ ...intent, async afterMutation() { if (!deletion) candidate = await fileIdentity(destination); } }), conflict);
    assert.ok(restoredMove);
    assert.deepEqual(await fileIdentity(destination), original);
    assert.equal(await readFile(destination, "utf8"), deletion ? "later editor save" : "first editor save");
    assert.equal(await readFile(join(receipt, "restore-0"), "utf8"), "first editor save");
    if (!deletion) {
      assert.deepEqual(await fileIdentity(join(receipt, "slot")), candidate);
      assert.equal(await readFile(join(receipt, "slot"), "utf8"), "later editor save");
    }
    await unlink(join(receipt, "conflict.json"));
    assert.throws(() => inspectMutationEvidence(receipt, intent), conflict);
    await assert.rejects(reconcileAtomicIntents(options.root, options.path), conflict);
  });
}

for (const concurrentSave of [false, true]) {
  test(`deletion restoration uses no-replace${concurrentSave ? " against a concurrent save" : ""}`, async t => {
    const { options, destination, receipt } = await replacement(t);
    const { bytes: _bytes, ...deletion } = options;
    const native = nativeSafety(), mutate = native.mutate;
    if (concurrentSave) {
      t.mock.method(native, "mutate", (...args: Parameters<typeof mutate>) => {
        if (args[1] === "slot" && args[3] === options.path) writeFileSync(destination, "editor save", { mode: 0o400 });
        return mutate(...args);
      });
    }
    await assert.rejects(mutateFile({ ...deletion, async verifyAfterMutation() { throw new Error("verification failed"); } }), (error: unknown) =>
      error instanceof AtomicMutationConflictError && error.restored === !concurrentSave);
    assert.equal(await readFile(destination, "utf8"), concurrentSave ? "editor save" : "before");
    assert.equal((await lstat(destination)).mode & 0o777, concurrentSave ? 0o400 : options.mode);
    assert.equal(await readFile(join(receipt, "restore-0"), "utf8"), "before");
    if (concurrentSave) {
      assert.equal(await readFile(join(receipt, "restore-visible"), "utf8"), "editor save");
      assert.deepEqual(await fileIdentity(join(receipt, "slot")), options.expected.identity);
    } else {
      assert.deepEqual(await fileIdentity(destination), options.expected.identity);
      await assert.rejects(lstat(join(receipt, "slot")), { code: "ENOENT" });
    }
  });
}

for (const operation of ["replacement", "deletion"] as const) {
  test(`${operation} restoration keeps an open editor handle on the visible file`, async t => {
    const { options, destination, receipt } = await replacement(t);
    const { bytes: _bytes, ...deletion } = options;
    const editor = await open(destination, "r+");
    try {
      await assert.rejects(mutateFile({ ...(operation === "deletion" ? deletion : options),
        async verifyAfterMutation() { throw new Error("verification failed"); },
      }), (error: unknown) => error instanceof AtomicMutationConflictError && error.restored);
      assert.deepEqual(await fileIdentity(destination), options.expected.identity);
      await editor.write("edited", 0);
      assert.equal(await readFile(destination, "utf8"), "edited");
      assert.equal(await readFile(join(receipt, "restore-0"), "utf8"), "before");
    } finally { await editor.close(); }
  });

  for (const interrupted of [false, true]) {
    test(`${operation} retains an oversized displaced inode${interrupted ? " after interruption" : ""}`, async t => {
      const { options, destination, receipt } = await replacement(t);
      const { bytes: _bytes, ...deletion } = options;
      const intent = operation === "deletion" ? deletion : options;
      const size = 128 * 1024 * 1024 + 1;
      const marker = Buffer.from("editor tail");
      const slot = join(receipt, "slot");
      const conflict = (error: unknown) => {
        assert.ok(error instanceof AtomicMutationConflictError);
        assert.equal(error.restored, false);
        const entry = error.retained.find(({ name }) => name === "slot")?.entry;
        assert.equal(entry?.kind, "file");
        assert.equal(entry?.ino, options.expected.identity.ino);
        assert.equal(entry?.size, size);
        assert.equal(entry?.bytes, undefined);
        return true;
      };
      const run = mutateFile({ ...intent, async afterPreflight() {
        const editor = await open(destination, "r+");
        try {
          await editor.truncate(size);
          await editor.write(marker, 0, marker.length, size - marker.length);
        } finally { await editor.close(); }
      }, ...(interrupted ? { async afterMutation() { throw new Error("interrupted"); } } : {}) });
      if (interrupted) {
        await assert.rejects(run, /interrupted/);
        assert.throws(() => inspectMutationEvidence(receipt, intent), conflict);
        await assert.rejects(lstat(join(receipt, "conflict.json")), { code: "ENOENT" });
        await assert.rejects(reconcileAtomicIntents(options.root, options.path), conflict);
      } else await assert.rejects(run, conflict);
      assert.throws(() => inspectMutationEvidence(receipt, intent), conflict);
      await assert.rejects(mutateFile(intent), conflict);
      assert.match(await readFile(join(receipt, "conflict.json"), "utf8"), /exceeds the native verification limit/);
      await assert.rejects(lstat(join(receipt, "matched.json")), { code: "ENOENT" });
      assert.deepEqual(await fileIdentity(slot), options.expected.identity);
      const retained = await open(slot, "r");
      try {
        const tail = Buffer.alloc(marker.length);
        await retained.read(tail, 0, tail.length, size - tail.length);
        assert.deepEqual(tail, marker);
      } finally { await retained.close(); }
      if (operation === "deletion") await assert.rejects(lstat(destination), { code: "ENOENT" });
      else assert.equal(await readFile(destination, "utf8"), "after");
    });
  }
}

for (const phase of ["displaced", "interrupted", "restored"] as const) {
  test(`replacement keeps the original inode when reading the ${phase} editor file stays stale`, async t => {
    const { options, destination, receipt } = await replacement(t);
    const checkout = phase === "restored";
    const original = options.expected.identity;
    const leaf = checkout ? options.path : "slot";
    const path = checkout ? destination : join(receipt, "slot");
    const native = nativeSafety(), { inspect } = native;
    let exchanged = false, reads = 0;
    t.mock.method(native, "inspect", (...args: Parameters<typeof inspect>) => {
      const [fd, name, body, limit] = args;
      if (!exchanged || name !== leaf || !body || inspect(fd, name, false, limit).ino !== original.ino) return inspect(...args);
      return inspect(fd, name, body, limit, () => {
        writeFileSync(path, `save-${++reads}`);
        utimesSync(path, 946684800 + reads, 946684800 + reads);
      });
    });
    const unresolved = (error: unknown) => {
      assert.ok(error instanceof AtomicMutationConflictError);
      assert.equal(error.restored, false);
      if (checkout) {
        assert.ok(error.retained.some(({ name, entry }) => name === "restore-0" && entry.bytes?.toString() === "before"));
      } else {
        const entry = error.retained.find(({ name }) => name === "slot")?.entry;
        assert.equal(entry?.kind, "file");
        assert.equal(entry?.ino, original.ino);
        assert.equal(entry?.bytes, undefined);
      }
      return true;
    };
    const run = mutateFile({ ...options,
      async afterMutation() { exchanged = true; if (phase === "interrupted") throw new Error("interrupted"); },
      async verifyAfterMutation() { throw new Error("verification failed"); },
    });
    if (phase === "interrupted") {
      await assert.rejects(run, /interrupted/);
      assert.throws(() => inspectMutationEvidence(receipt, options), unresolved);
      await assert.rejects(lstat(join(receipt, "conflict.json")), { code: "ENOENT" });
      await assert.rejects(reconcileAtomicIntents(options.root, options.path), unresolved);
    } else await assert.rejects(run, unresolved);
    const conflict = JSON.parse(await readFile(join(receipt, "conflict.json"), "utf8"));
    assert.equal(conflict.restored, false);
    if (!checkout) assert.match(conflict.reason, /Displaced file changed during verification/);
    assert.throws(() => inspectMutationEvidence(receipt, options), unresolved);
    await assert.rejects(mutateFile(options), unresolved);
    await assert.rejects(lstat(join(receipt, "matched.json")), { code: "ENOENT" });
    assert.ok(reads > 1);
    assert.deepEqual(await fileIdentity(path), original);
    assert.equal(await readFile(path, "utf8"), `save-${reads}`);
    if (!checkout) assert.equal(await readFile(destination, "utf8"), "after");
  });
}

for (const operation of ["replacement", "deletion"] as const) {
  test(`${operation} retains outgoing evidence when the parent moves during successful verification`, async t => {
    const base = await fixture(t);
    const root = join(base, "checkout"), parent = join(root, "nested"), moved = join(base, "moved"), receipts = join(base, "receipts");
    const leaf = "record.txt", target = join(parent, leaf), movedTarget = join(moved, leaf);
    await mkdir(parent, { recursive: true });
    await mkdir(receipts, { mode: 0o700 });
    const bytes = Buffer.from("before"), mode = 0o600;
    await writeFile(target, bytes, { mode });
    const outgoing = await fileIdentity(target);
    const options = { root, path: `nested/${leaf}`, privateDirectory: receipts, operationId: operation,
      expected: { kind: "file" as const, bytes, mode, identity: outgoing },
      ...(operation === "replacement" ? { bytes: Buffer.from("installed"), mode } : {}) };
    await assert.rejects(mutateFile({ ...options, async verifyAfterMutation() {
      if (operation === "replacement") assert.equal(await readFile(target, "utf8"), "installed");
      else await assert.rejects(lstat(target), { code: "ENOENT" });
      await rename(parent, moved);
      await mkdir(parent);
      await writeFile(target, "newer checkout save");
      await writeFile(movedTarget, "newer save in moved parent");
    } }), (error: unknown) => {
      assert.ok(error instanceof AtomicMutationConflictError);
      assert.match(error.message, /Approved parent namespace changed/);
      assert.equal(error.restored, false);
      assert.ok(error.retained.some(({ name, entry }) => name === "slot" && entry.dev === outgoing.dev &&
        entry.ino === outgoing.ino && entry.bytes?.equals(bytes)));
      return true;
    });
    assert.equal(await readFile(target, "utf8"), "newer checkout save");
    assert.equal(await readFile(movedTarget, "utf8"), "newer save in moved parent");
    const receipt = join(receipts, options.operationId);
    assert.ok((await lstat(join(receipt, "conflict.json"))).isFile());
    assert.deepEqual(await fileIdentity(join(receipt, "slot")), outgoing);
    await assert.rejects(lstat(join(receipt, "matched.json")), { code: "ENOENT" });
  });
}

for (const change of ["move", "verification failure", "later save", "save during parking", "save blocks return"] as const) {
  test(`exclusive addition handles a moved parent: ${change}`, async t => {
    const base = await fixture(t);
    const root = join(base, "checkout"), parent = join(root, "nested"), moved = join(base, "moved"), receipts = join(base, "receipts");
    const leaf = "new.txt", path = `nested/${leaf}`, movedLeaf = join(moved, leaf), sentinel = join(parent, leaf);
    await mkdir(parent, { recursive: true });
    await mkdir(receipts, { mode: 0o700 });
    const options = { root, path, privateDirectory: receipts, operationId: "addition", expected: { kind: "absent" as const }, bytes: Buffer.from("installed") };
    const save = join(base, "save.txt");
    await writeFile(save, options.bytes, { mode: 0o600 });
    const saved = await fileIdentity(save);
    let installed: Awaited<ReturnType<typeof fileIdentity>> | undefined;
    const moveParent = async () => {
      installed = await fileIdentity(sentinel);
      await rename(parent, moved);
      await mkdir(parent);
      await writeFile(sentinel, "unrelated checkout save");
      if (change === "later save") await rename(save, movedLeaf);
    };
    if (change === "save during parking" || change === "save blocks return") {
      const native = nativeSafety(), mutate = native.mutate;
      t.mock.method(native, "mutate", (...args: Parameters<typeof mutate>) => {
        if (args[3] !== "restore-addition") return mutate(...args);
        renameSync(save, movedLeaf);
        mutate(...args);
        if (change === "save blocks return") writeFileSync(movedLeaf, "newest save");
      });
    }
    const preserved = change === "later save" || change === "save during parking" || change === "save blocks return";
    await assert.rejects(mutateFile({ ...options, ...(change === "verification failure" ? { async verifyAfterMutation() {
      await moveParent();
      throw new Error("checkout moved");
    } } : { afterMutation: moveParent }) }), (error: unknown) => {
      assert.ok(error instanceof AtomicMutationConflictError);
      assert.equal(error.restored, !preserved);
      assert.ok(error.retained.some(({ name, entry }) => name === "incoming" && entry.bytes?.equals(options.bytes)));
      return true;
    });
    assert.equal(await readFile(sentinel, "utf8"), "unrelated checkout save");
    const receipt = join(receipts, options.operationId);
    assert.ok((await lstat(join(receipt, "conflict.json"))).isFile());
    await assert.rejects(lstat(join(receipt, "matched.json")), { code: "ENOENT" });
    if (change === "save blocks return") {
      assert.equal(await readFile(movedLeaf, "utf8"), "newest save");
      assert.deepEqual(await fileIdentity(join(receipt, "restore-addition")), saved);
    } else if (preserved) {
      assert.deepEqual(await fileIdentity(movedLeaf), saved);
    } else {
      await assert.rejects(lstat(movedLeaf), { code: "ENOENT" });
      assert.deepEqual(await fileIdentity(join(receipt, "restore-addition")), installed);
    }
  });
}
