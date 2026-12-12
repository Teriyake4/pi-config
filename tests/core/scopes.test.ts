import assert from "node:assert/strict";
import { join } from "node:path";
import test from "node:test";
import { assertChildLaunch, assertManagedScope, privateStoreDirectory } from "../../core/runtime/scopes.ts";
import type { ChildLaunch } from "../../core/sessions/index.ts";
import { testAgent, testPolicy, testScope } from "../helpers/runtime.ts";

function childLaunch(): ChildLaunch {
  return {
    scope: { ...testScope(), agentId: "child", parentId: "root", workingCopyId: "child-copy", policyRevision: "child-policy" },
    agent: { ...testAgent(), id: "child", parentId: "root", level: 2, workingCopyId: "child-copy", policyRevision: "child-policy", session: { id: "pi-child", file: "private/child.jsonl" } },
    run: { id: "child-run", agentId: "child", startedAt: "2026-01-01T00:00:00Z" },
    parentCeiling: testPolicy(),
  };
}

test("scopes: configurable private storage stays inside project and outside Git metadata", () => {
  const project = testScope().configuration.projectDirectory;
  assert.equal(privateStoreDirectory(project), join(project, ".harness"));
  assert.equal(privateStoreDirectory(project, ".test-tmp/private"), join(project, ".test-tmp/private"));
  for (const invalid of [".", "../escape", "/tmp/escape", ".git/private", "nested/.git/private"]) {
    assert.throws(() => privateStoreDirectory(project, invalid));
  }
});

test("scopes: root ownership and required identities are validated", () => {
  assert.doesNotThrow(() => assertManagedScope(testScope()));
  assert.throws(() => assertManagedScope({ ...testScope(), agentId: "child" }), /root/);
  assert.throws(() => assertManagedScope({ ...testScope(), policyRevision: "" }), /policyRevision/);
  assert.throws(() => assertManagedScope({ ...testScope(), configuration: { ...testScope().configuration, privateStoreDirectory: ".harness" } }), /absolute/);
  assert.throws(() => assertManagedScope({ ...testScope(), agentId: "child", parentId: "" }), /parentId/);
});

test("scopes: child RPC preserves exact managed configuration and attenuated ownership", () => {
  assert.doesNotThrow(() => assertChildLaunch(testScope(), testAgent(), childLaunch()));
  const original = childLaunch();
  const changes: ChildLaunch[] = [
    { ...original, scope: { ...original.scope, configuration: { ...original.scope.configuration, revision: "other" } } },
    { ...original, scope: { ...original.scope, configuration: { ...original.scope.configuration, extensionIds: [] } } },
    { ...original, scope: { ...original.scope, parentId: "other" } },
    { ...original, scope: { ...original.scope, workingCopyId: "wrong" } },
    { ...original, agent: { ...original.agent, level: 3 } },
    { ...original, agent: { ...original.agent, workspaceId: "other-workspace" } },
    { ...original, agent: { ...original.agent, session: testAgent().session } },
    { ...original, scope: { ...original.scope, workingCopyId: "root-copy" }, agent: { ...original.agent, workingCopyId: "root-copy" } },
    { ...original, run: { ...original.run, agentId: "other" } },
    { ...original, parentCeiling: { ...original.parentCeiling, revision: "stale" } },
  ];
  for (const changed of changes) assert.throws(() => assertChildLaunch(testScope(), testAgent(), changed));
  assert.throws(() => assertChildLaunch(testScope(), { ...testAgent(), level: 3 }, original));
});
