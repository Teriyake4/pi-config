import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdirSync, renameSync } from "node:fs";
import { readFile, readdir, rename, stat } from "node:fs/promises";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import type { OperationRequest, PolicySnapshot, RootRule } from "../../core/policy/index.ts";
import type { WorkspaceServicesOptions } from "../../core/workspace/service.ts";
import { nativeSafety } from "../../native/index.ts";
import { file, policy, staged, workspaceFixture } from "./workspace-fixtures.ts";

const aliasError = { code: "EALIAS" };
const restrictionError = /restrictive workspace rule/;

const live = async (t: TestContext, files: Record<string, string>, options?: Partial<WorkspaceServicesOptions>) => {
  const f = await workspaceFixture(t, files, { sparseLiveRoots: true, ...options });
  const create = async (ceiling: PolicySnapshot = policy()) => {
    f.policies.set("root", ceiling);
    return f.backend.workspace.createRootCopy("root", [{
      id: "main", workspaceId: "workspace", publishDirectory: f.source, publishTargetId: "fixture-files",
    }], ceiling, "live");
  };
  return { ...f, create };
};

function target(copyId: string, path: string, operation: "read" | "list" | "search" | "write"): OperationRequest {
  return { id: randomUUID(), agentId: "root", toolId: operation, operation,
    target: { kind: "file", file: file(path), copyId, area: "staged" },
    parameters: operation === "write" ? { content: "changed" } : { maxBytes: 32 } };
}

async function sameEntry(source: string, first: string, second: string): Promise<boolean> {
  const expected = await stat(join(source, first), { bigint: true });
  const actual = await stat(join(source, second), { bigint: true }).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
  });
  return actual?.ino === expected.ino && actual.dev === expected.dev;
}

for (const [kind, directory, alias] of [["case", "Reports", "reports"], ["Unicode", "Café", "Cafe\u0301"]] as const) {
  test(`exact sparse ${kind} spelling is required before reading, resolving metadata, or approving a write`, async t => {
    const f = await live(t, { [`${directory}/Note.txt`]: "fixture\n" });
    const [stored] = await readdir(f.source);
    assert.ok(stored);
    const alternate = stored === alias ? directory : alias;
    const aliasesOnVolume = await sameEntry(f.source, stored, alternate);
    if (aliasesOnVolume && process.platform !== "darwin") { t.skip("Non-Darwin fixture uses filesystem-specific name aliases."); return; }
    const native = nativeSafety();
    const checkout = native.pin(f.source); native.close(checkout.fd);
    const subdirectory = native.pin(join(f.source, stored)); native.close(subdirectory.fd);
    const originalList = native.list;
    const list = t.mock.method(native, "list", (fd: number, maximum?: number) => {
      // The store may reconcile private intents, but no exact operation may list the checkout.
      const metadata = native.pinAt(fd, "", false);
      try { assert.notEqual(metadata.ino, checkout.ino); assert.notEqual(metadata.ino, subdirectory.ino); }
      finally { native.close(metadata.fd); }
      return maximum === undefined ? originalList(fd) : originalList(fd, maximum);
    });
    const snapshot = policy();
    const copy = await f.create(snapshot);
    const ws = f.backend.workspace;
    const exact = `${stored}/Note.txt`;
    assert.equal((await ws.readAllowedFile("root", file(exact), { copyId: copy.id, maxBytes: 32, allowOnly: true })).text, "fixture\n");
    assert.deepEqual((await ws.resolveTarget(target(copy.id, exact, "read"), snapshot)).canonicalPaths, [join(f.source, exact)]);
    for (const operation of ["read", "list", "search", "write"] as const) {
      const path = operation === "read" ? `${alternate}/Note.txt` : operation === "write" ? `${alternate}/new/deep.txt` : alternate;
      if (aliasesOnVolume) await assert.rejects(ws.resolveTarget(target(copy.id, path, operation), snapshot), aliasError);
    }
    if (aliasesOnVolume) await assert.rejects(ws.readAllowedFile("root", file(`${alternate}/Note.txt`), { copyId: copy.id, maxBytes: 32, allowOnly: true }), aliasError);
    if (await sameEntry(f.source, exact, `${stored}/note.txt`) && process.platform === "darwin") {
      // A lexical grant or prompt for the alias is not authority over the actual entry.
      for (const effect of ["allow", "prompt"] as const) {
        const lexicalGrant = { ...snapshot, read: [{ rootId: "main", relativePrefix: `${stored}/note.txt`, effect }] };
        await assert.rejects(ws.resolveTarget(target(copy.id, `${stored}/note.txt`, "read"), lexicalGrant), aliasError);
      }
      await assert.rejects(staged(f.backend, `${stored}/note.txt`, "changed"), aliasError);
    }
    if (aliasesOnVolume) {
      const limited = { ...snapshot, revision: "alias-denied", read: [...snapshot.read, { rootId: "main", relativePrefix: alternate, effect: "deny" as const }] };
      f.policies.set("root", limited);
      await assert.rejects(ws.resolveTarget(target(copy.id, exact, "read"), limited), restrictionError);
      await assert.rejects(ws.readAllowedFile("root", file(exact), { copyId: copy.id, maxBytes: 32 }), restrictionError);
    }
    list.mock.restore();
    assert.deepEqual(await readdir(join(f.source, stored)), ["Note.txt"]);
    assert.equal(await readFile(join(f.source, exact), "utf8"), "fixture\n");
    if (!aliasesOnVolume) {
      await staged(f.backend, `${alternate}/new/deep.txt`, "distinct\n");
      assert.equal(await readFile(join(f.source, alternate, "new/deep.txt"), "utf8"), "distinct\n");
    }
  });
}

for (const binding of ["ceiling", "active"] as const) test(`restrictive aliases bind the ${binding} independently, including missing names`, async t => {
  const f = await live(t, { "Reports/Note.txt": "fixture\n", "Readme.txt": "visible\n" });
  const sameOnVolume = await sameEntry(f.source, "Reports", "reports");
  if (sameOnVolume && process.platform !== "darwin") { t.skip("Non-Darwin fixture uses filesystem-specific name aliases."); return; }
  const whole = policy();
  const restrictive: RootRule[] = [
    { rootId: "main", relativePrefix: "reports", effect: "deny" },
    { rootId: "main", relativePrefix: "planned/note.txt", effect: "deny" },
    { rootId: "main", relativePrefix: "readme.txt", effect: "prompt" },
  ];
  const limited = { ...whole, revision: "restricted", read: [...whole.read, ...restrictive], write: [...whole.write, ...restrictive] };
  const copy = await f.create(binding === "ceiling" ? limited : whole);
  const effective = binding === "active" ? limited : whole;
  f.policies.set("root", effective);
  const ws = f.backend.workspace;
  const write = async (path: string) => {
    const request = target(copy.id, path, "write");
    const resolved = await ws.resolveTarget(request, effective);
    const content = await f.backend.blobs.put("changed");
    await ws.writeStaged({ request, target: resolved, policyRevision: effective.revision }, {
      file: file(path), version: { kind: "file", mode: 0o644, sha256: content.sha256, sizeBytes: content.sizeBytes }, content,
    });
  };
  if (!sameOnVolume) {
    assert.equal((await ws.readAllowedFile("root", file("Reports/Note.txt"), { copyId: copy.id, maxBytes: 32 })).text, "fixture\n");
    await write("Planned/Note.txt");
    assert.equal(await readFile(join(f.source, "Planned/Note.txt"), "utf8"), "changed");
    return;
  }
  await assert.rejects(ws.readAllowedFile("root", file("Reports/Note.txt"), { copyId: copy.id, maxBytes: 32 }), restrictionError);
  await assert.rejects(ws.readAllowedFile("root", file("Readme.txt"), { copyId: copy.id, maxBytes: 32 }), restrictionError);
  for (const operation of ["list", "search"] as const) {
    await assert.rejects(ws.resolveTarget(target(copy.id, "Reports", operation), effective), restrictionError);
  }
  assert.deepEqual(await ws.listReadableFiles("root", copy.id), []);
  await assert.rejects(write("Reports/Note.txt"), restrictionError);
  await assert.rejects(write("Planned/Note.txt"), restrictionError);
  assert.deepEqual((await readdir(f.source)).sort(), ["Readme.txt", "Reports"]);
  await write("Unrelated/Note.txt");
  assert.equal(await readFile(join(f.source, "Unrelated/Note.txt"), "utf8"), "changed");
});

test("a name change during the native read cannot return bytes from the formerly exact entry", async t => {
  const f = await live(t, { "Note.txt": "fixture\n" });
  if (process.platform !== "darwin" || !await sameEntry(f.source, "Note.txt", "note.txt")) { t.skip("Requires a Darwin volume with case aliases."); return; }
  const native = nativeSafety();
  const pin = native.pin(f.source);
  try {
    assert.throws(() => native.inspect(pin.fd, "Note.txt", true, 32, () => {
      renameSync(join(f.source, "Note.txt"), join(f.source, "temporary"));
      renameSync(join(f.source, "temporary"), join(f.source, "note.txt"));
    }), (error: NodeJS.ErrnoException) => error.code === "ESTALE" || error.code === "EALIAS");
  } finally { native.close(pin.fd); }
  assert.equal(await readFile(join(f.source, "note.txt"), "utf8"), "fixture\n");
});

for (const change of ["rename", "replace"] as const) {
  test(`allow-only read rechecks ancestor ${change} after native capture even when the leaf parent is unchanged`, async t => {
    const path = "Reports/Nested/Note.txt";
    const f = await live(t, { [path]: "fixture\n" });
    const copy = await f.create();
    const native = nativeSafety();
    const original = native.inspectWithSizeDiagnostics;
    let changed = false;
    t.mock.method(native, "inspectWithSizeDiagnostics", (fd: number, leaf: string, body: boolean, maximum: number) => {
      if (!body || leaf !== "Note.txt" || changed) return original(fd, leaf, body, maximum);
      return original(fd, leaf, body, maximum, () => {
        changed = true;
        renameSync(join(f.source, "Reports"), join(f.source, "moved"));
        if (change === "rename") renameSync(join(f.source, "moved"), join(f.source, "reports"));
        else {
          mkdirSync(join(f.source, "Reports"));
          renameSync(join(f.source, "moved/Nested"), join(f.source, "Reports/Nested"));
        }
      });
    });
    const parent = await stat(join(f.source, "Reports/Nested"), { bigint: true });
    await assert.rejects(f.backend.workspace.readAllowedFile("root", file(path), { copyId: copy.id, maxBytes: 32, allowOnly: true }), /Read parent changed during capture/);
    assert.ok(changed);
    const current = await stat(join(f.source, change === "rename" ? "reports/Nested" : "Reports/Nested"), { bigint: true });
    assert.deepEqual([current.dev, current.ino], [parent.dev, parent.ino]);
  });
}

test("allow-only read suppresses size diagnostics if the exact parent changed during capture", async t => {
  const f = await live(t, { "Reports/Note.txt": "fixture\n" });
  const copy = await f.create();
  const native = nativeSafety();
  const original = native.inspectWithSizeDiagnostics;
  let changed = false;
  t.mock.method(native, "inspectWithSizeDiagnostics", (fd: number, leaf: string, body: boolean, maximum: number) => {
    if (!body || leaf !== "Note.txt" || changed) return original(fd, leaf, body, maximum);
    try { return original(fd, leaf, body, maximum); }
    finally { renameSync(join(f.source, "Reports"), join(f.source, "moved")); changed = true; }
  });
  await assert.rejects(f.backend.workspace.readAllowedFile("root", file("Reports/Note.txt"), {
    copyId: copy.id, maxBytes: 32, maxSourceBytes: 1, allowOnly: true,
  }), /Read parent changed during capture/);
  assert.ok(changed);
});

test("native exchange and interrupted workspace recovery cannot use a differently spelled entry", async t => {
  const f = await live(t, { "Note.txt": "fixture\n", "donor": "candidate\n" }, { async fault({ point }) {
    if (point === "after-publish-exchange") throw new Error("interrupted after exchange");
  } });
  if (process.platform !== "darwin" || !await sameEntry(f.source, "Note.txt", "note.txt")) { t.skip("Requires a Darwin volume with case aliases."); return; }
  const native = nativeSafety();
  const pin = native.pin(f.source);
  try {
    assert.throws(() => native.mutate(pin.fd, "note.txt", pin.fd, "parked", false), aliasError);
    assert.throws(() => native.mutate(pin.fd, "donor", pin.fd, "note.txt", true), aliasError);
    assert.throws(() => native.mutate(pin.fd, "donor", pin.fd, "note.txt", false), aliasError);
  } finally { native.close(pin.fd); }
  assert.equal(await readFile(join(f.source, "Note.txt"), "utf8"), "fixture\n");
  await f.create();
  await assert.rejects(staged(f.backend, "Note.txt", "installed\n"), /interrupted after exchange/);
  const [pending] = await f.backend.journal.listIncomplete("root");
  assert.ok(pending);
  await rename(join(f.source, "Note.txt"), join(f.source, "temporary"));
  await rename(join(f.source, "temporary"), join(f.source, "note.txt"));
  const installed = await stat(join(f.source, "note.txt"), { bigint: true });
  const reopened = await f.open();
  await assert.rejects(reopened.recover("root", pending.id), aliasError);
  assert.equal((await stat(join(f.source, "note.txt"), { bigint: true })).ino, installed.ino);
  assert.equal(await readFile(join(f.source, "note.txt"), "utf8"), "installed\n");
});
