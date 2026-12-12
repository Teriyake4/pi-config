import assert from "node:assert/strict";
import { fstatSync, symlinkSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { createSandboxTools } from "../../core/execution/tools.ts";
import type { CommandBackend } from "../../core/workspace/index.ts";
import type { OperationRequest, PolicyService, PolicySnapshot } from "../../core/policy/index.ts";
import type { WorkspaceService } from "../../core/workspace/index.ts";
import { nativeSafety } from "../../native/index.ts";
import { createEnumerationBudget, enumerate } from "../../core/workspace/paths.ts";
import { file, workspaceFixture } from "./workspace-fixtures.ts";

const policySnapshot: PolicySnapshot = {
  schemaVersion: 1, agentId: "root", revision: "test-policy", profileId: "test",
  toolIds: ["search"], read: [{ rootId: "main", relativePrefix: "", effect: "allow" }], write: [],
  command: "deny", commandNetwork: "off",
};

function searchFixture(input: {
  readonly files: readonly { readonly path: string; readonly sizeBytes: number; readonly text: string }[];
  readonly reads: string[];
}) {
  const target = { kind: "file" as const, file: file(""), copyId: "copy", area: "staged" as const };
  const workspace = {
    currentWorkingCopy: async () => ({ id: "copy", agentId: "root", workspaceId: "workspace", kind: "directory" as const,
      revision: "1", baselineRevision: "1", roots: [{ id: "main", workspaceId: "workspace", stagedDirectory: "/staging/root", publishDirectory: "/project", publishTargetId: "project", writable: false }] }),
    resolveTarget: async (request: OperationRequest) => ({ reference: request.target, fingerprint: "fingerprint", canonicalPaths: ["/staging/root"] }),
    async listReadableFiles() {
      return input.files.map((entry) => ({ file: file(entry.path), copyId: "copy", fingerprint: `fingerprint:${entry.path}`, sizeBytes: entry.sizeBytes }));
    },
    async readAllowedFile(_agent: string, requested: { path: string }, options: { maxBytes: number; maxSourceBytes?: number }) {
      input.reads.push(requested.path);
      const entry = input.files.find((candidate) => candidate.path === requested.path)!;
      assert.equal(options.maxSourceBytes, 1024 * 1024);
      return { file: file(entry.path), copyId: "copy", fingerprint: `fingerprint:${entry.path}`, sizeBytes: entry.sizeBytes, text: entry.text, truncated: false };
    },
  } as unknown as WorkspaceService;
  const policy = {
    effective: async () => policySnapshot,
    async authorize(request: OperationRequest) {
      return { request, target: await workspace.resolveTarget(request, policySnapshot), policyRevision: policySnapshot.revision };
    },
    evaluate: async () => ({ outcome: "allow" as const }),
  } as unknown as PolicyService;
  const tools = createSandboxTools({ workspace, policy, commands: {} as CommandBackend, async putBlob() { throw new Error("not used"); } });
  return { search: tools.find((tool) => tool.capability.id === "search")!, workspace };
}

test("broad listing passes a remaining native entry cap and reports a clear budget error", async (t) => {
  const f = await workspaceFixture(t, { "a.txt": "a\n", "b.txt": "b\n" });
  const copy = await f.create();
  const root = copy.roots[0]!.stagedDirectory;
  const pin = nativeSafety().pin(root);
  const rootInode = pin.ino;
  nativeSafety().close(pin.fd);
  const native = nativeSafety();
  const original = native.list;
  let receivedCap: number | undefined;
  t.mock.method(native, "list", (fd: number, maxEntries?: number) => {
    if (fstatSync(fd).ino.toString() === rootInode) {
      receivedCap = maxEntries;
      return original(fd, 1);
    }
    return maxEntries === undefined ? original(fd) : original(fd, maxEntries);
  });

  await assert.rejects(f.backend.workspace.listReadableFiles("root", copy.id), /directory-entry budget/);
  assert.equal(receivedCap, 100_000);
});

test("scoped listing inspects only its prefix and excludes denied descendants", async (t) => {
  const f = await workspaceFixture(t, { "selected/allowed.txt": "ok", "selected/denied.txt": "no", "unselected/file.txt": "other" });
  const snapshot: PolicySnapshot = { ...policySnapshot, read: [
    { rootId: "main", relativePrefix: "", effect: "allow" },
    { rootId: "main", relativePrefix: "selected/denied.txt", effect: "deny" },
  ] };
  f.policies.set("root", snapshot);
  const copy = await f.create();
  symlinkSync("/outside-not-readable", join(copy.roots[0]!.stagedDirectory, "unselected-link"));
  const target = { kind: "file" as const, file: file("selected"), copyId: copy.id, area: "staged" as const };
  const request: OperationRequest = { id: "scoped-list", agentId: "root", operation: "list", toolId: "list", target, parameters: {} };
  const authorization = { request, target: await f.backend.workspace.resolveTarget(request, snapshot), policyRevision: snapshot.revision };

  const listed = await f.backend.workspace.listReadableFiles("root", copy.id, { authorization });
  assert.deepEqual(listed.map((entry) => entry.file.path), ["selected/allowed.txt"]);
});

test("an empty directory exactly at the depth limit is permitted", async (t) => {
  const f = await workspaceFixture(t, {});
  const copy = await f.create();
  const emptyPath = Array.from({ length: 64 }, () => "d").join("/");
  await mkdir(join(copy.roots[0]!.stagedDirectory, emptyPath), { recursive: true });
  assert.deepEqual(await f.backend.workspace.listReadableFiles("root", copy.id), []);
});

test("over-depth enumeration prefixes are rejected before walking the prefix", async (t) => {
  const f = await workspaceFixture(t, {});
  const copy = await f.create();
  await assert.rejects(enumerate(copy.roots[0]!.stagedDirectory, () => true, {
    prefix: Array.from({ length: 65 }, () => "d").join("/"),
    budget: createEnumerationBudget(100, 64, 100),
  }), /directory-depth budget/);
});

test("broad listing rejects a tree deeper than its inspection depth budget", async (t) => {
  const path = [...Array.from({ length: 65 }, () => "d"), "file.txt"].join("/");
  const f = await workspaceFixture(t, { [path]: "nested\n" });
  const copy = await f.create();
  await assert.rejects(f.backend.workspace.listReadableFiles("root", copy.id), /directory-depth budget/);
});

test("preview passes its own native entry cap and does not swallow budget failures", async (t) => {
  const f = await workspaceFixture(t, { "a.txt": "a\n", "b.txt": "b\n" });
  const copy = await f.create();
  const pin = nativeSafety().pin(copy.roots[0]!.stagedDirectory);
  const rootInode = pin.ino;
  nativeSafety().close(pin.fd);
  const native = nativeSafety();
  const original = native.list;
  let receivedCap: number | undefined;
  t.mock.method(native, "list", (fd: number, maxEntries?: number) => {
    if (fstatSync(fd).ino.toString() === rootInode) {
      receivedCap = maxEntries;
      return original(fd, 1);
    }
    return maxEntries === undefined ? original(fd) : original(fd, maxEntries);
  });

  await assert.rejects(f.backend.workspace.previewReadableFiles!("root", { cwd: f.source, preferred: [], limit: 10 }), /directory-entry budget/);
  assert.equal(receivedCap, 4_096);
});

test("search source bytes have an independent budget from emitted result bytes", async () => {
  const reads: string[] = [];
  const { search } = searchFixture({
    files: [
      { path: "a-unmatched.txt", sizeBytes: 1024 * 1024, text: "x".repeat(1024 * 1024) },
      { path: "b-hit.txt", sizeBytes: 6, text: "needle\n" },
    ],
    reads,
  });
  const request = await search.describeOperation("root", { query: "needle", maxBytes: 1 });
  const authorization = { request, target: { reference: request.target, fingerprint: "fingerprint", canonicalPaths: ["/staging/root"] }, policyRevision: policySnapshot.revision };
  const result = await search.execute(authorization, { query: "needle", maxBytes: 1 });

  assert.deepEqual(reads, ["a-unmatched.txt", "b-hit.txt"], "unmatched input consumes source budget while later output is separately bounded");
  assert.equal(result.text, "b");
  assert.deepEqual(result.details, { truncated: true });
});

test("search skips files over the per-file source cap without reading them", async () => {
  const reads: string[] = [];
  const { search } = searchFixture({ files: [
    { path: "too-large.txt", sizeBytes: 1024 * 1024 + 1, text: "needle\\n" },
    { path: "exact-fit.txt", sizeBytes: 1024 * 1024, text: "needle\\n" },
  ], reads });
  const request = await search.describeOperation("root", { query: "needle" });
  const authorization = { request, target: { reference: request.target, fingerprint: "fingerprint", canonicalPaths: ["/staging/root"] }, policyRevision: policySnapshot.revision };
  await search.execute(authorization, { query: "needle" });
  assert.deepEqual(reads, ["exact-fit.txt"]);
});

test("real backend search reads unchanged staged files under the metadata proof", async (t) => {
  const f = await workspaceFixture(t, { "unchanged.txt": "before needle after\n" });
  const copy = await f.create();
  const policy = {
    effective: async () => policySnapshot,
    async authorize(request: OperationRequest) {
      return { request, target: await f.backend.workspace.resolveTarget(request, policySnapshot), policyRevision: policySnapshot.revision };
    },
    evaluate: async () => ({ outcome: "allow" as const }),
  } as unknown as PolicyService;
  const search = createSandboxTools({ workspace: f.backend.workspace, policy, commands: {} as CommandBackend, async putBlob() { throw new Error("not used"); } })
    .find((tool) => tool.capability.id === "search")!;
  const request = await search.describeOperation("root", { query: "needle", maxBytes: 100 });
  const authorization = await policy.authorize(request);
  const result = await search.execute(authorization, { query: "needle", maxBytes: 100 });
  assert.match(result.text, /unchanged\.txt:1:before needle after/);
  assert.equal(result.details?.truncated, false);
  assert.equal((await f.backend.workspace.currentWorkingCopy("root")).id, copy.id);
});

test("real backend search enforces an exact cumulative source-byte boundary", async (t) => {
  const files = Object.fromEntries([
    ...Array.from({ length: 8 }, (_, index) => [`${String.fromCharCode(97 + index)}.txt`, "x".repeat(1024 * 1024)]),
    ["z-after.txt", "x"],
  ]);
  const f = await workspaceFixture(t, files);
  await f.create();
  const native = nativeSafety();
  const original = native.inspect;
  const bodyReads: string[] = [];
  t.mock.method(native, "inspect", (fd: number, leaf: string, readContents: boolean, maxBytes: number) => {
    if (readContents) bodyReads.push(leaf);
    return original(fd, leaf, readContents, maxBytes);
  });
  const policy = {
    effective: async () => policySnapshot,
    async authorize(request: OperationRequest) {
      return { request, target: await f.backend.workspace.resolveTarget(request, policySnapshot), policyRevision: policySnapshot.revision };
    },
    evaluate: async () => ({ outcome: "allow" as const }),
  } as unknown as PolicyService;
  const search = createSandboxTools({ workspace: f.backend.workspace, policy, commands: {} as CommandBackend, async putBlob() { throw new Error("not used"); } })
    .find((tool) => tool.capability.id === "search")!;
  const request = await search.describeOperation("root", { query: "needle" });
  const authorization = await policy.authorize(request);
  const result = await search.execute(authorization, { query: "needle" });
  const searchedBodies = bodyReads.filter((leaf) => leaf.endsWith(".txt"));
  assert.equal(searchedBodies.length, 8);
  assert.equal(searchedBodies.includes("z-after.txt"), false);
  assert.equal(result.text, "");
  assert.deepEqual(result.details, { truncated: true });
});

test("authorized source-byte cap applies when read options omit maxSourceBytes", async (t) => {
  const f = await workspaceFixture(t, { "large.txt": "0123456789" });
  const copy = await f.create();
  const target = { kind: "file" as const, file: file("large.txt"), copyId: copy.id, area: "staged" as const };
  const request: OperationRequest = { id: "bounded-search", agentId: "root", operation: "search", toolId: "search", target,
    parameters: { query: "needle", maxBytes: 10, maxSourceBytes: 4 } };
  const authorization = { request, target: await f.backend.workspace.resolveTarget(request, policySnapshot), policyRevision: policySnapshot.revision };
  await assert.rejects(f.backend.workspace.readAllowedFile("root", target.file, { copyId: copy.id, maxBytes: 10, authorization }),
    (error: unknown) => typeof error === "object" && error !== null && "code" in error && error.code === "EFBIG");
});

test("over-depth list targets are rejected before the target walk", async (t) => {
  const f = await workspaceFixture(t, {});
  const copy = await f.create();
  const target = { kind: "file" as const, file: file(Array.from({ length: 65 }, () => "d").join("/")), copyId: copy.id, area: "staged" as const };
  const request: OperationRequest = { id: "deep-list", agentId: "root", operation: "list", toolId: "list", target, parameters: {} };
  await assert.rejects(f.backend.workspace.resolveTarget(request, policySnapshot), /directory-depth budget/);
});

test("staged search target resolution proves metadata without reading file contents", async (t) => {
  const f = await workspaceFixture(t, { "large.txt": "x" }, { maxFileBytes: 4 });
  const copy = await f.create();
  await writeFile(join(copy.roots[0]!.stagedDirectory, "large.txt"), "12345");
  const target = { kind: "file" as const, file: file("large.txt"), copyId: copy.id, area: "staged" as const };
  const request: OperationRequest = { id: "search-proof", agentId: "root", operation: "search", toolId: "search", target, parameters: { query: "needle" } };
  const resolved = await f.backend.workspace.resolveTarget(request, policySnapshot);
  assert.deepEqual(resolved.reference, target);
  assert.equal(resolved.canonicalPaths[0], join(copy.roots[0]!.stagedDirectory, "large.txt"));
});

test("search still enforces the requested output byte limit", async () => {
  const reads: string[] = [];
  const { search } = searchFixture({ files: [{ path: "hit.txt", sizeBytes: 7, text: "needle\n" }], reads });
  const request = await search.describeOperation("root", { query: "needle", maxBytes: 3 });
  const authorization = { request, target: { reference: request.target, fingerprint: "fingerprint", canonicalPaths: ["/staging/root"] }, policyRevision: policySnapshot.revision };
  const result = await search.execute(authorization, { query: "needle", maxBytes: 3 });

  assert.equal(result.text, "hit");
  assert.deepEqual(result.details, { truncated: true });
  assert.deepEqual(reads, ["hit.txt"]);
});

test("workspace source-byte caps reject before exposing a larger body", async (t) => {
  const f = await workspaceFixture(t, { "large.txt": "0123456789" });
  const copy = await f.create();
  await assert.rejects(f.backend.workspace.readAllowedFile("root", file("large.txt"), { copyId: copy.id, maxBytes: 100, maxSourceBytes: 4 }),
    (error: unknown) => typeof error === "object" && error !== null && "code" in error && error.code === "EFBIG");
});
