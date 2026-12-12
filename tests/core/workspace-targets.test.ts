import assert from "node:assert/strict";
import { symlink } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import type { OperationRequest, RootRule } from "../../core/policy/index.ts";
import { ruleEffect } from "../../core/policy/rules.ts";
import { file, policy, staged, wholePlan, workspaceFixture } from "./workspace-fixtures.ts";

test("workspace targets: list/search resolve canonical roots and directories without weakening file operations", async (t) => {
  const f = await workspaceFixture(t, { "nested/file.txt": "content\n", ".env": "secret" });
  const copy = await f.create();
  const request = (path: string, operation: OperationRequest["operation"], area: "staged" | "publish" = "staged"): OperationRequest => ({
    id: "target-request", agentId: "root", operation, toolId: operation,
    target: { kind: "file", file: file(path), copyId: copy.id, area }, parameters: {},
  });
  for (const operation of ["list", "search"] as const) {
    for (const area of ["staged", "publish"] as const) {
      const root = area === "staged" ? copy.roots[0]!.stagedDirectory : f.source;
      for (const path of ["", "nested"]) {
        const resolved = await f.backend.workspace.resolveTarget(request(path, operation, area), policy());
        assert.deepEqual(resolved.canonicalPaths, [path ? join(root, path) : root]);
        assert.ok(resolved.fingerprint.length > 0);
        assert.equal(resolved.reference.kind, "file");
      }
    }
    for (const path of ["../outside", "/outside", "nested/../nested", ".env", ".harness", ".git", "node_modules"]) {
      await assert.rejects(f.backend.workspace.resolveTarget(request(path, operation), policy()));
    }
  }
  for (const operation of ["read", "write", "publish"] as const) {
    await assert.rejects(f.backend.workspace.resolveTarget(request("", operation), policy()), /Unsafe relative path/);
    await assert.rejects(f.backend.workspace.resolveTarget(request("nested", operation), policy()), /Directory targets/);
  }
  await assert.rejects(f.backend.workspace.readAllowedFile("root", file(""), { maxBytes: 100 }), /Unsafe relative path/);
  await assert.rejects(f.backend.workspace.readAllowedFile("root", file("nested"), { maxBytes: 100 }));
  const regular = await f.backend.workspace.resolveTarget(request("nested/file.txt", "read"), policy());
  assert.deepEqual(regular.canonicalPaths, [join(copy.roots[0]!.stagedDirectory, "nested/file.txt")]);
  await symlink(f.source, join(copy.roots[0]!.stagedDirectory, "linked-directory"));
  for (const operation of ["list", "search"] as const) {
    await assert.rejects(f.backend.workspace.resolveTarget(request("linked-directory", operation), policy()), /Symlink/);
  }
});

test("workspace rules: use central most-specific evaluation, including traversal through denied ancestors", async (t) => {
  const f = await workspaceFixture(t, {
    "src/private.txt": "denied",
    "src/open/a.txt": "allowed",
    "src/open/closed/b.txt": "denied",
    "src/open/closed/reopen/c.txt": "allowed again",
    "src/ask/allowed/d.txt": "allowed under prompt",
    "ties/e.txt": "equal specificity deny",
    "src-other/f.txt": "component boundary",
    ".env": "credential override must fail",
  });
  const rules: RootRule[] = [
    { rootId: "main", relativePrefix: "", effect: "deny" },
    { rootId: "main", relativePrefix: "src/open", effect: "allow" },
    { rootId: "main", relativePrefix: "src/open/closed", effect: "deny" },
    { rootId: "main", relativePrefix: "src/open/closed/reopen", effect: "allow" },
    { rootId: "main", relativePrefix: "src/ask", effect: "prompt" },
    { rootId: "main", relativePrefix: "src/ask/allowed", effect: "allow" },
    { rootId: "main", relativePrefix: "ties", effect: "allow" },
    { rootId: "main", relativePrefix: "ties", effect: "deny" },
    { rootId: "main", relativePrefix: ".env", effect: "allow" },
  ];
  f.policies.set("root", { ...policy(), read: rules, write: rules });
  const copy = await f.create();
  const permitted = ["src/ask/allowed/d.txt", "src/open/a.txt", "src/open/closed/reopen/c.txt"];
  assert.deepEqual((await f.backend.workspace.listReadableFiles("root", copy.id)).map((item) => item.file.path), permitted);
  for (const path of permitted) {
    assert.equal(ruleEffect(rules, "main", path), "allow");
    assert.ok((await f.backend.workspace.readAllowedFile("root", file(path), { maxBytes: 100 })).text);
  }
  for (const path of ["src/private.txt", "src/open/closed/b.txt", "ties/e.txt", "src-other/f.txt"]) {
    assert.equal(ruleEffect(rules, "main", path), "deny");
    await assert.rejects(f.backend.workspace.readAllowedFile("root", file(path), { maxBytes: 100 }), /permission denied/);
  }
  assert.equal(ruleEffect(rules, "main", ".env"), "allow");
  await assert.rejects(f.backend.workspace.readAllowedFile("root", file(".env"), { maxBytes: 100 }), /protected/);
  await staged(f.backend, "src/open/a.txt", "changed\n");
  await f.backend.publish(await wholePlan(f.backend));
  assert.equal((await f.backend.workspace.proposal("root")).changes.length, 0);
  f.policies.set("root", { ...policy(), revision: "wider-active-profile" });
  assert.deepEqual((await f.backend.workspace.listReadableFiles("root", copy.id)).map((item) => item.file.path), permitted);
  await assert.rejects(f.backend.workspace.readAllowedFile("root", file("src/private.txt"), { maxBytes: 100 }), /permission denied/);
});
