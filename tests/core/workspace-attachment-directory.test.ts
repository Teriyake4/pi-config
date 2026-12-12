import assert from "node:assert/strict";
import { symlink } from "node:fs/promises";
import test from "node:test";
import { join } from "node:path";
import { policy, workspaceFixture } from "./workspace-fixtures.ts";

test("exact directory validation checks current policy, missing entries, and symlinks without listing", async (t) => {
  const f = await workspaceFixture(t, { "folder/file.txt": "body" });
  const copy = await f.create();
  const validate = f.backend.workspace.validateReadableDirectory!;
  await validate("root", { workspaceId: "workspace", rootId: "main", path: "folder" }, copy.id);

  await assert.rejects(validate("root", { workspaceId: "workspace", rootId: "main", path: "missing" }, copy.id), /accessible directory/);

  f.policies.set("root", { ...policy(), revision: "denied", read: [] });
  await assert.rejects(validate("root", { workspaceId: "workspace", rootId: "main", path: "folder" }, copy.id), /permission denied/);
  f.policies.set("root", policy());

  const staged = copy.roots[0]!.stagedDirectory;
  await symlink(join(staged, "folder"), join(staged, "linked"));
  await assert.rejects(validate("root", { workspaceId: "workspace", rootId: "main", path: "linked" }, copy.id), /Symlink, hard-linked or special path is forbidden/);
});
