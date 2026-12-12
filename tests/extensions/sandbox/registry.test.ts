import assert from "node:assert/strict";
import test from "node:test";
import type { AuthorizedOperation } from "../../../core/policy/index.ts";
import type { PolicyBackedTool } from "../../../core/tools/index.ts";
import type { JsonObject } from "../../../core/types.ts";
import { SANDBOX_TOOL_IDS } from "../../../extensions/sandbox/index.ts";
import { memoryServices } from "./fixtures.ts";

test("registry: exact six built-in capabilities; unknown, disabled and undeclared tools never execute", async () => {
  const f = memoryServices();
  assert.deepEqual(f.tools.capabilities().map((capability) => capability.id), SANDBOX_TOOL_IDS);
  assert.deepEqual(f.tools.capabilities().map((capability) => [capability.id, capability.kind, capability.operations]), [
    ["read", "read", ["read"]], ["list", "list", ["list"]], ["search", "search", ["search"]],
    ["write", "write", ["write"]], ["edit", "write", ["write", "read"]], ["bash", "command", ["command", "command-network"]],
  ]);
  await assert.rejects(f.tools.dispatch("root", "powershell", {}), /no policy-backed/);
  f.current = { ...f.current, toolIds: [] };
  await assert.rejects(f.tools.dispatch("root", "bash", { command: "touch bypass" }), /denied/);
  assert.equal(f.commandsRun.length, 0); assert.equal(f.requests.length, 0);
  assert.deepEqual(f.tools.directToolsAllowedBy(f.current), []);
});

test("registry: all caller arguments bind approval, not just describeOperation's subset; proof identity is preserved", async () => {
  const f = memoryServices(); let executed: JsonObject | undefined; let issued: AuthorizedOperation | undefined;
  const registered: PolicyBackedTool = {
    capability: { id: "delegate", kind: "delegate", operations: ["read"], execution: "policy-backed", exposure: "both" },
    async describeOperation(agentId) { return { id: "ignored", agentId, operation: "read", toolId: "delegate", target: { kind: "file", file: { workspaceId: "workspace", rootId: "main", path: "file.txt" }, copyId: "copy", area: "staged" }, parameters: { subset: true } }; },
    async execute(authorization, args) { assert.equal(authorization, issued); executed = args; assert.ok(Object.isFrozen(args)); return { text: "done" }; },
  };
  f.tools.register(registered); f.current = { ...f.current, toolIds: [...f.current.toolIds, "delegate"] };
  f.setAfterAuthorize((authorization) => { issued = authorization; });
  const args: JsonObject = { tasks: [{ text: "task", model: { id: "selected" } }], mode: "blocking", limit: 3 };
  const result = await f.tools.dispatch("root", "delegate", args);
  assert.equal(result.text, "done"); assert.deepEqual(executed, args);
  assert.deepEqual(f.requests[0]!.parameters.arguments, args);
  assert.throws(() => f.tools.register(registered), /Duplicate/);
  assert.throws(() => Reflect.apply(Array.prototype.push, f.tools.capabilities()[0]!.operations, ["write"]), TypeError);
});

test("registry: nested routes default deny; policy revisions invalidate installed indirect routes", async () => {
  const f = memoryServices();
  await assert.rejects(f.tools.dispatchIndirect("root", "read", { path: "file.txt" }), /route denied/);
  await f.tools.setIndirectPolicy("root", f.current);
  assert.match((await f.tools.dispatchIndirect("root", "read", { path: "file.txt" })).text, /one/);
  const stale = f.current; f.current = { ...stale, revision: "policy-2" };
  await assert.rejects(f.tools.dispatchIndirect("root", "read", { path: "file.txt" }), /route denied/);
  await assert.rejects(f.tools.setIndirectPolicy("root", stale), /stale/);
  await f.tools.setIndirectPolicy("root", f.current);
  await assert.rejects(f.tools.dispatchIndirect("root", "codemode", {}), /no policy-backed/);
});

for (const change of ["policy", "target", "deny"] as const) test(`registry: ${change} change after authorization fails closed`, async () => {
  const f = memoryServices();
  f.setAfterAuthorize(() => {
    if (change === "target") f.setVersion("v2");
    else f.current = { ...f.current, revision: "policy-2", ...(change === "deny" ? { toolIds: [] } : {}) };
  });
  await assert.rejects(f.tools.dispatch("root", "write", { path: "file.txt", content: "should not write" }), /Authorization changed/);
  assert.equal(f.images.length, 0); assert.equal(f.blobs.size, 0);
});

test("registry: read, literal search and listing go through workspace; traversal and broker-rejected links never leak", async () => {
  const f = memoryServices();
  const read = await f.tools.dispatch("root", "read", { path: "file.txt", startLine: 2, endLine: 2 });
  assert.equal(read.text, "two needle");
  assert.equal(f.reads[0]!.request, f.requests[0], "read must retain the original issued request/proof");
  assert.equal((await f.tools.dispatch("root", "list", { path: "src" })).text, "src/other.txt");
  assert.equal(f.lists[0]!.request, f.requests.find((request) => request.operation === "list"));
  assert.equal(f.requests.filter((request) => request.operation === "list").length, 1, "listing children needs no redundant approval");
  assert.match((await f.tools.dispatch("root", "search", { query: "needle" })).text, /file.txt:2:two needle/);
  assert.equal((await f.tools.dispatch("root", "search", { query: "n.*e" })).text, "");
  const bounded = await f.tools.dispatch("root", "search", { query: "needle", maxBytes: 10 });
  assert.ok(Buffer.byteLength(bounded.text) <= 10); assert.equal(bounded.details?.truncated, true);
  for (const path of ["../escape", "/absolute", "a//b", "a\\b", "a/../b"]) await assert.rejects(f.tools.dispatch("root", "read", { path }), /POSIX/);
  await assert.rejects(f.tools.dispatch("root", "read", { path: "escape-link" }), /broker/);
});

test("registry: write/edit use injected shared blob references, preserve mode and require unique complete text", async () => {
  const f = memoryServices();
  await f.tools.dispatch("root", "write", { path: "new.txt", content: "new contents" });
  assert.equal(f.files.get("new.txt"), "new contents");
  assert.ok(f.images[0]!.content!.id.startsWith("test-store:"));
  await f.tools.dispatch("root", "edit", { path: "file.txt", oldText: "two", newText: "three" });
  assert.equal(f.files.get("file.txt"), "one\nthree needle\n");
  assert.equal(f.images[1]!.version.kind === "file" && f.images[1]!.version.mode, 0o640);
  assert.deepEqual(f.requests.filter((request) => request.toolId === "edit").map((request) => request.operation), ["write", "read"]);
  const readProof = f.reads.at(-1)!;
  assert.equal(readProof.request.operation, "read");
  assert.equal(readProof.request.parameters.maxBytes, 1048576);
  assert.equal(readProof.request.parameters.oldText, undefined, "read authorization must describe its actual read budget, not inherited write arguments");
  await assert.rejects(f.tools.dispatch("root", "edit", { path: "file.txt", oldText: "missing", newText: "no" }), /exactly once/);
  f.files.set("duplicates.txt", "aa aa");
  await assert.rejects(f.tools.dispatch("root", "edit", { path: "duplicates.txt", oldText: "aa", newText: "no" }), /exactly once/);
  await assert.rejects(f.tools.dispatch("root", "edit", { path: "file.txt", oldText: "one", newText: "no", maxBytes: 2 }), /truncated/);
});

test("registry: separate network authorization; policy/scope changes prevent command execution", async () => {
  const f = memoryServices();
  await f.tools.dispatch("root", "bash", { command: "echo safe" });
  assert.equal(f.commandsRun[0]!.network, "off");
  await assert.rejects(f.tools.dispatch("root", "bash", { command: "fetch", network: "approved" }), /denied/);
  assert.equal(f.commandsRun.length, 1);
  assert.deepEqual(f.requests.slice(-2).map((request) => request.operation), ["command", "command-network"]);
  f.current = { ...f.current, revision: "policy-2", commandNetwork: "approved" };
  await f.tools.dispatch("root", "bash", { command: "fetch", network: "approved", timeoutMs: 1234, maxOutputBytes: 99 });
  const request = f.commandsRun[1]!;
  assert.equal(request.network, "approved"); assert.equal(request.timeoutMs, 1234); assert.equal(request.maxOutputBytes, 99);
  const binding = f.requests.at(-2)!.parameters;
  assert.deepEqual(binding.scope, f.scope);
  f.setAfterAuthorize((authorization) => { if (authorization.request.operation === "command-network") f.current = { ...f.current, revision: "policy-3", commandNetwork: "off" }; });
  await assert.rejects(f.tools.dispatch("root", "bash", { command: "fetch", network: "approved" }), /Authorization changed/);
  assert.equal(f.commandsRun.length, 2);
  f.setAfterAuthorize(() => { f.scope = { ...f.scope, mounts: [{ ...f.scope.mounts[0]!, writable: false }] }; });
  await assert.rejects(f.tools.dispatch("root", "bash", { command: "mutate" }), /scope changed/);
  assert.equal(f.commandsRun.length, 2);
});

test("registry: cancellation propagates without executing a tool; malformed arguments cannot enter dispatch", async () => {
  const f = memoryServices(); const controller = new AbortController(); controller.abort();
  await assert.rejects(f.tools.dispatch("root", "bash", { command: "never" }, { signal: controller.signal }), /abort/i);
  assert.equal(f.commandsRun.length, 0);
  await assert.rejects(f.tools.dispatch("root", "read", [] as unknown as JsonObject), /JSON object/);
});
