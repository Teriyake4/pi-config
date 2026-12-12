import assert from "node:assert/strict";
import { chmod, rename, stat, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { nativeSafety } from "../../native/index.ts";
import type { PolicyService } from "../../core/policy/index.ts";
import type { WorkspaceService } from "../../core/workspace/index.ts";
import { RepositoryMapService } from "../../extensions/repository-map/map.ts";
import { TreeSitterSymbolIndexer } from "../../extensions/repository-map/tree-sitter.ts";
import { unavailableService } from "../helpers/runtime.ts";
import { file, policy, workspaceFixture } from "./workspace-fixtures.ts";

const source = "export const alpha = 1;\n";
const changedSource = "export const bravo = 2;\n";

function defaultMap(f: Awaited<ReturnType<typeof workspaceFixture>>, workspace: WorkspaceService = f.backend.workspace): RepositoryMapService {
  return new RepositoryMapService({ workspace,
    policy: { ...unavailableService<PolicyService>("policy"), effective: f.options.policyResolver },
    indexer: new TreeSitterSymbolIndexer(),
  });
}

test("workspace fingerprints: unchanged listing and captured read agree, including truncated/ranged reads", async (t) => {
  const f = await workspaceFixture(t, { "src/main.ts": source }); const copy = await f.create();
  const listed = (await f.backend.workspace.listReadableFiles("root", copy.id))[0]!;
  const full = await f.backend.workspace.readAllowedFile("root", listed.file, { maxBytes: 1000 });
  const partial = await f.backend.workspace.readAllowedFile("root", listed.file, { maxBytes: 5, range: { startLine: 1, endLine: 1 } });
  assert.equal(full.text, source);
  assert.equal(full.fingerprint, listed.fingerprint);
  assert.equal(partial.fingerprint, listed.fingerprint);
  assert.equal(partial.truncated, true);
  assert.equal((await f.backend.workspace.listReadableFiles("root", copy.id))[0]!.fingerprint, listed.fingerprint);
});

test("repository map: real workspace and default generator accept unchanged TypeScript and reauthorize the preview", async (t) => {
  const f = await workspaceFixture(t, { "src/main.ts": source, "notes.unknown": "notes" }); await f.create();
  const service = defaultMap(f);
  const map = await service.generate("root", 10000);
  assert.deepEqual(map.entries.map((entry) => entry.file.path), ["notes.unknown", "src/main.ts"]);
  assert.match(map.text, /src\/main\.ts/);
  assert.equal(map.entries.find((entry) => entry.file.path === "src/main.ts")!.supported, false, "default missing-grammar behavior remains path-only");
  await service.reauthorize(map);
  assert.equal((await service.generate("root", 10000)).entries[1]!.fingerprint, map.entries[1]!.fingerprint);
});

for (const mutation of ["in-place", "atomic-same-content", "mode"] as const) {
  test(`repository map: ${mutation} change between metadata listing and source read is rejected`, async (t) => {
    const f = await workspaceFixture(t, { "src/main.ts": source }); const copy = await f.create();
    const path = join(copy.roots[0]!.stagedDirectory, "src/main.ts");
    const fixed = new Date("2020-01-01T00:00:00Z"); await utimes(path, fixed, fixed);
    const original = f.backend.workspace.listReadableFiles; let mutated = false;
    t.mock.method(f.backend.workspace, "listReadableFiles", async (...args: Parameters<WorkspaceService["listReadableFiles"]>) => {
      const listed = await original(...args);
      if (!mutated) {
        mutated = true;
        if (mutation === "in-place") { await writeFile(path, changedSource); await utimes(path, fixed, fixed); }
        if (mutation === "atomic-same-content") { await writeFile(`${path}.save`, source, { mode: 0o644 }); await utimes(`${path}.save`, fixed, fixed); await rename(`${path}.save`, path); }
        if (mutation === "mode") await chmod(path, 0o600);
      }
      return listed;
    });
    await assert.rejects(defaultMap(f).generate("root", 10000), /changed while indexing/);
    assert.ok(mutated);
  });
}

test("workspace fingerprints: read token describes the inode actually read, not a later pathname stat", async (t) => {
  const f = await workspaceFixture(t, { "src/main.ts": source }); const copy = await f.create();
  const path = join(copy.roots[0]!.stagedDirectory, "src/main.ts");
  const listed = (await f.backend.workspace.listReadableFiles("root", copy.id))[0]!;
  const original = f.backend.blobs.put; let changed = false;
  t.mock.method(f.backend.blobs, "put", async (bytes: Uint8Array | string) => {
    if (!changed && Buffer.from(bytes).toString() === source) { changed = true; await writeFile(path, changedSource); }
    return original(bytes);
  });
  const read = await f.backend.workspace.readAllowedFile("root", file("src/main.ts"), { maxBytes: 1000 });
  assert.ok(changed);
  assert.equal(read.text, source);
  assert.equal(read.fingerprint, listed.fingerprint);
  assert.notEqual((await f.backend.workspace.listReadableFiles("root", copy.id))[0]!.fingerprint, read.fingerprint);
});

test("repository map fingerprints: stable modes agree, chmod invalidates previews, and policy is rechecked independently", async (t) => {
  const f = await workspaceFixture(t, { "src/main.ts": source }); const copy = await f.create();
  const path = join(copy.roots[0]!.stagedDirectory, "src/main.ts");
  await chmod(path, 0o600);
  const service = defaultMap(f); const map = await service.generate("root", 10000);
  const read = await f.backend.workspace.readAllowedFile("root", file("src/main.ts"), { maxBytes: 1000 });
  assert.equal(read.fingerprint, map.entries[0]!.fingerprint);
  f.policies.set("root", { ...policy(), revision: "allow-still-current" });
  await service.reauthorize(map);
  assert.equal((await f.backend.workspace.listReadableFiles("root", copy.id))[0]!.fingerprint, read.fingerprint);
  await chmod(path, 0o644);
  await assert.rejects(service.reauthorize(map), /changed/);
  const refreshed = await service.generate("root", 10000);
  assert.notEqual(refreshed.entries[0]!.fingerprint, map.entries[0]!.fingerprint);
  f.policies.set("root", { ...policy(), revision: "revoked", read: [] });
  await assert.rejects(service.reauthorize(refreshed), /changed|revoked/);
  assert.deepEqual(await f.backend.workspace.listReadableFiles("root", copy.id), []);
  await assert.rejects(f.backend.workspace.readAllowedFile("root", file("src/main.ts"), { maxBytes: 1000 }), /permission denied/);
  assert.equal((await stat(path)).mode & 0o777, 0o644);
});

test("repository map listing remains metadata-only and never reads denied source bodies", async (t) => {
  const f = await workspaceFixture(t, { "src/main.ts": source, "denied.ts": "export const SECRET = 1;\n" }); const copy = await f.create();
  f.policies.set("root", { ...policy(), revision: "restricted", read: [...policy().read, { rootId: "main", relativePrefix: "denied.ts", effect: "deny" }] });
  const native = nativeSafety(); const reads: string[] = [];
  for (const method of ["inspect", "inspectWithSizeDiagnostics"] as const) {
    const original = native[method];
    t.mock.method(native, method, (fd: number, leaf: string, body: boolean, maximum: number) => {
      if (body && leaf.endsWith(".ts")) reads.push(leaf);
      return original(fd, leaf, body, maximum);
    });
  }
  const listed = await f.backend.workspace.listReadableFiles("root", copy.id);
  assert.deepEqual(listed.map((entry) => entry.file.path), ["src/main.ts"]);
  assert.equal(reads.length, 0);
  const map = await defaultMap(f).generate("root", 10000);
  assert.equal(map.entries.length, 1);
  assert.ok(reads.includes("main.ts"));
  assert.ok(!reads.includes("denied.ts"));
});
