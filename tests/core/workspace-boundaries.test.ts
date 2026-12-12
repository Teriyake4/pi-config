import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import type { OperationRequest } from "../../core/policy/index.ts";
import type { FileImage } from "../../core/workspace/index.ts";
import { file, policy, staged, wholePlan, workspaceFixture } from "./workspace-fixtures.ts";

test("workspace: injected Git adapter uses actual dirty contents and the same publisher without Git mutations", async (t) => {
  const calls: string[] = [];
  const f = await workspaceFixture(t, { "dirty.txt": "disk, not HEAD\n" }, {
    gitAdapter: {
      async detect(source) { calls.push(source); return true; },
      async prepare(input) { calls.push(input.stagedDirectory); },
    },
  });
  const copy = await f.create();
  assert.equal(copy.kind, "git");
  assert.equal(calls[0], f.source);
  assert.equal((await f.backend.workspace.readAllowedFile("root", file("dirty.txt"), { maxBytes: 100 })).text, "disk, not HEAD\n");
  await staged(f.backend, "dirty.txt", "changed\n");
  const accepted = await f.backend.publish(await wholePlan(f.backend));
  await f.backend.publish(await f.backend.workspace.prepareUndo("root", accepted.id));
  assert.equal(await readFile(join(f.source, "dirty.txt"), "utf8"), "disk, not HEAD\n");
});

test("workspace: custom private store is neither staged nor directly readable through a project-root mapping", async (t) => {
  const f = await workspaceFixture(t, { "a.txt": "source\n" });
  const copy = await f.backend.workspace.createRootCopy("wide", [{ id: "main", workspaceId: "workspace", publishDirectory: f.project, publishTargetId: "project" }], policy("wide"));
  const files = await f.backend.workspace.listReadableFiles("wide", copy.id);
  assert.deepEqual(files.map((item) => item.file.path), ["source/a.txt"]);
  await assert.rejects(f.backend.workspace.readPublishTargets("wide", [file(".private/workspace/workspace.json")]), /protected/);
});

test("workspace: creation ceiling cannot be widened by an active profile", async (t) => {
  const f = await workspaceFixture(t, { "public.txt": "public\n", "secret.txt": "secret\n" });
  const ceiling = { ...policy(), read: [...policy().read, { rootId: "main", relativePrefix: "secret.txt", effect: "deny" as const }], write: [] };
  f.policies.set("root", ceiling);
  const copy = await f.create();
  f.policies.set("root", { ...policy(), revision: "widened-profile" });
  assert.deepEqual((await f.backend.workspace.listReadableFiles("root", copy.id)).map((item) => item.file.path), ["public.txt"]);
  const reference = await f.backend.blobs.put("not allowed\n");
  const request: OperationRequest = { id: "request", agentId: "root", operation: "write", toolId: "write", target: { kind: "file", file: file("public.txt"), copyId: copy.id, area: "staged" }, parameters: {} };
  const target = await f.backend.workspace.resolveTarget(request, { ...policy(), revision: "widened-profile" });
  await assert.rejects(f.backend.workspace.writeStaged({ request, target, policyRevision: "widened-profile" }, { file: file("public.txt"), content: reference, version: { kind: "file", mode: 0o644, sha256: reference.sha256, sizeBytes: reference.sizeBytes } }), /permission denied/);
});

test("workspace: changed policy is checked immediately before each replacement", async (t) => {
  const f = await workspaceFixture(t, { "a.txt": "a\n", "b.txt": "b\n" }, {
    async fault(context) { if (context.point === "before-publish-write" && context.index === 1) f.policies.set("root", { ...policy(), revision: "revoked", write: [] }); },
  });
  await f.create(); await staged(f.backend, "a.txt", "A\n"); await staged(f.backend, "b.txt", "B\n");
  await assert.rejects(f.backend.publish(await wholePlan(f.backend)), /Policy changed immediately/);
  assert.equal(await readFile(join(f.source, "a.txt"), "utf8"), "A\n");
  assert.equal(await readFile(join(f.source, "b.txt"), "utf8"), "b\n");
  assert.equal((await f.backend.journal.listIncomplete("root"))[0]!.status, "recovery-required");
});

test("workspace: stale write authorization is rejected and image field order is not identity", async (t) => {
  const f = await workspaceFixture(t, { "a.txt": "base\n" });
  const copy = await f.create();
  const request: OperationRequest = { id: "request", agentId: "root", operation: "write", toolId: "write", target: { kind: "file", file: file("a.txt"), copyId: copy.id, area: "staged" }, parameters: {} };
  const target = await f.backend.workspace.resolveTarget(request, policy());
  const content = await f.backend.blobs.put("agent\n");
  const image: FileImage = { file: file("a.txt"), content, version: { sha256: content.sha256, sizeBytes: content.sizeBytes, mode: 0o644, kind: "file" } };
  await writeFile(join(copy.roots[0]!.stagedDirectory, "a.txt"), "command changed it\n");
  await assert.rejects(f.backend.workspace.writeStaged({ request, target, policyRevision: policy().revision }, image), /Stale write authorization/);
  const freshRequest = { ...request, parameters: { sha256: content.sha256, mode: 0o644 } };
  const fresh = await f.backend.workspace.resolveTarget(freshRequest, policy());
  await f.backend.workspace.writeStaged({ request: freshRequest, target: fresh, policyRevision: policy().revision }, image);
  await f.backend.publish(await wholePlan(f.backend));
  assert.equal(await readFile(join(f.source, "a.txt"), "utf8"), "agent\n");
});

test("workspace: independent handles serialize publication and observer failures cannot undo durable commits", async (t) => {
  const f = await workspaceFixture(t, { "a.txt": "a\n", "b.txt": "b\n" }, {
    events: { publish() { return [new Error("observer failed")]; } },
    onObserverError() { throw new Error("reporter failed too"); },
  });
  await f.create();
  await f.backend.workspace.createRootCopy("other", [{ id: "main", workspaceId: "workspace", publishDirectory: f.source, publishTargetId: "user-files" }], policy("other"));
  const other = await f.open();
  await staged(f.backend, "a.txt", "A\n"); await staged(other, "b.txt", "B\n", "other");
  const a = await wholePlan(f.backend);
  const b = await wholePlan(other, "other");
  const accepted = await Promise.all([f.backend.publish(a), other.publish(b)]);
  assert.ok(accepted.every((entry) => entry.status === "applied"));
  assert.equal(await readFile(join(f.source, "a.txt"), "utf8"), "A\n");
  assert.equal(await readFile(join(f.source, "b.txt"), "utf8"), "B\n");
});
