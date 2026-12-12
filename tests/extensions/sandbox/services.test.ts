import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import test from "node:test";
import type { TestContext } from "node:test";
import { createEventChannel } from "../../../core/events.ts";
import type { OperationRequest, PolicySnapshot, ToolProfile } from "../../../core/policy/index.ts";
import { createPolicyService } from "../../../core/policy/service.ts";
import type { HarnessEvents } from "../../../core/runtime/index.ts";
import { createApprovalService, openMetadataStore } from "../../../core/sessions/service.ts";
import type { PendingApproval } from "../../../core/sessions/index.ts";
import { createWorkspaceServices } from "../../../core/workspace/service.ts";
import type { CommandBackend, CommandRequest } from "../../../core/workspace/index.ts";
import { ContainerCommandBackend, createSandboxToolRegistry } from "../../../extensions/sandbox/index.ts";
import type { JsonObject } from "../../../core/types.ts";
import type { WorkspaceService } from "../../../core/workspace/index.ts";
import { fakeRuntime, snapshot } from "./fixtures.ts";

async function fixture(t: TestContext, command: ToolProfile["command"] = "allow") {
  const project = await mkdtemp(fileURLToPath(new URL("./.tmp-services-", import.meta.url))); const source = join(project, "source"); await mkdir(join(source, "src"), { recursive: true });
  await writeFile(join(source, "hello.txt"), "hello needle\n"); await writeFile(join(source, "src", "other.txt"), "other needle\n");
  await writeFile(join(source, ".env"), "credential-never-stage");
  const base = snapshot({ command });
  const selected: ToolProfile = { schemaVersion: 1, id: "test", name: "Test", tools: base.toolIds, read: base.read, write: base.write, command, commandNetwork: "off" };
  const events = createEventChannel<HarnessEvents>();
  const store = await openMetadataStore({ projectDirectory: project, privateStoreDirectory: join(project, ".harness", "metadata") });
  const policyRef: { current?: ReturnType<typeof createPolicyService> } = {};
  const approvals = createApprovalService({ store, events, authorizeActor: async (actor) => actor === "root", currentPolicyRevision: async (agent) => (await policyRef.current!.effective(agent)).revision });
  const backend = await createWorkspaceServices({
    projectDirectory: project, policyResolver: async (agent) => policyRef.current ? policyRef.current.effective(agent) : base,
    revalidateAuthorization: (authorization) => policyRef.current!.revalidate(authorization),
    authorizeOperation: (request, cancellation) => policyRef.current!.authorize(request, cancellation),
  });
  const policy = createPolicyService({ store, approvals, events, resolveTarget: (request, current) => backend.workspace.resolveTarget(request, current) }); policyRef.current = policy;
  const install = async (profile = selected): Promise<PolicySnapshot> => {
    const current = await policy.resolve({ agentId: "root", selected: profile, workspace: base }); await policy.install("root", current); return current;
  };
  const initial = await install();
  const copy = await backend.workspace.createRootCopy("root", [{ id: "main", workspaceId: "workspace", publishDirectory: source, publishTargetId: "publish" }], initial);
  const executions: CommandRequest[] = [];
  const commands: CommandBackend = { probe: async () => ({ available: true }), async run(request) { executions.push(request); return { exitCode: 0, stdout: "isolated", stderr: "", truncated: false, termination: "exited" }; }, async cancelFor() {} };
  const tools = createSandboxToolRegistry({ policy, workspace: backend.workspace, commands, putBlob: (bytes) => backend.blobs.put(bytes) });
  const nextApproval = () => new Promise<PendingApproval>((resolve) => { const off = events.source.subscribe("approval.requested", (pending) => { off(); resolve(pending); }); });
  t.after(async () => {
    try { await approvals.close(); await backend.close(); await store.close(); }
    finally { await rm(project, { recursive: true, force: true }); }
  });
  const approveDuring = async <T>(action: () => Promise<T>) => {
    const seen: PendingApproval[] = [];
    const responses: Promise<unknown>[] = [];
    const failures: unknown[] = [];
    const off = events.source.subscribe("approval.requested", (pending) => {
      seen.push(pending);
      responses.push(approvals.resolve("root", pending.id, pending.binding, "approve").catch((error: unknown) => { failures.push(error); }));
    });
    try {
      const value = await action(); await Promise.all(responses);
      if (failures.length) throw new AggregateError(failures, "Test approval failed");
      return { value, seen };
    } finally { off(); }
  };
  return { project, source, backend, tools, copy, selected, install, policy, approvals, events, commands, nextApproval, approveDuring, executions };
}

test("sandbox services: real .harness staging supports root/directory list/search, exact shared blobs and protected/symlink denial", async (t) => {
  const f = await fixture(t);
  assert.equal((await f.tools.dispatch("root", "read", { path: "hello.txt" })).text, "hello needle\n");
  assert.equal((await f.tools.dispatch("root", "list", {})).text, "hello.txt\nsrc/other.txt");
  assert.equal((await f.tools.dispatch("root", "list", { path: "src" })).text, "src/other.txt");
  assert.match((await f.tools.dispatch("root", "search", { query: "needle" })).text, /src\/other.txt:1:other needle/);
  await f.tools.dispatch("root", "write", { path: "new.txt", content: "shared blob content" });
  await f.tools.dispatch("root", "edit", { path: "hello.txt", oldText: "hello", newText: "edited" });
  const images = (await f.backend.workspace.snapshotPermittedState("root")).files;
  const image = images.find((entry) => entry.file.path === "new.txt")!;
  assert.equal(Buffer.from(await f.backend.blobs.get(image.content!)).toString(), "shared blob content");
  assert.equal(await readFile(join(f.source, "hello.txt"), "utf8"), "hello needle\n", "user files remain unpublished");
  await assert.rejects(f.tools.dispatch("root", "read", { path: ".env" }), /protected/i);
  const staged = f.copy.roots[0]!.stagedDirectory;
  await symlink(join(f.source, ".env"), join(staged, "escape"));
  await assert.rejects(f.tools.dispatch("root", "read", { path: "escape" }), /Symlink|Unsafe staged/);
  await assert.rejects(f.tools.dispatch("root", "list", {}), /Symlink|Unsafe staged/);
});

test("sandbox services: durable command approvals bind arguments/scope; policy changes and cancellation prevent execution", { timeout: 10000 }, async (t) => {
  const f = await fixture(t, "prompt");
  let next = f.nextApproval();
  const allowed = f.tools.dispatch("root", "bash", { command: "echo approved", timeoutMs: 1010, maxOutputBytes: 99 });
  let pending = await next;
  assert.match(pending.binding.operationFingerprint, /^[a-f0-9]{64}$/);
  assert.equal(pending.binding.operation, "command"); assert.equal(pending.binding.agentId, "root");
  await f.approvals.resolve("root", pending.id, pending.binding, "approve");
  assert.equal((await allowed).text, "isolated"); assert.equal(f.executions.length, 1);
  assert.equal(f.executions[0]!.command, "echo approved"); assert.equal(f.executions[0]!.timeoutMs, 1010);
  next = f.nextApproval();
  const stale = f.tools.dispatch("root", "bash", { command: "echo stale" });
  const staleCheck = assert.rejects(stale, /stale|changed|cancel|approval/i);
  pending = await next;
  await f.install();
  await assert.rejects(f.approvals.resolve("root", pending.id, pending.binding, "approve"), /stale|pending|resolved|revision/i);
  await staleCheck; assert.equal(f.executions.length, 1);
  next = f.nextApproval(); const controller = new AbortController();
  const cancelled = f.tools.dispatch("root", "bash", { command: "echo cancelled" }, { signal: controller.signal });
  const cancelCheck = assert.rejects(cancelled, /abort|cancel/i);
  await next; controller.abort(); await cancelCheck;
  assert.equal((await f.approvals.pendingFor("root")).length, 0); assert.equal(f.executions.length, 1);
});

for (const toolId of ["read", "write", "list"] as const) test(`sandbox services: prompted ${toolId} consumes the original proof with exactly one approval`, { timeout: 10000 }, async (t) => {
  const f = await fixture(t);
  const staged = join(f.copy.roots[0]!.stagedDirectory, "hello.txt");
  if (toolId === "write") await chmod(staged, 0o755);
  const rules = [{ rootId: "main", relativePrefix: "", effect: "prompt" as const }];
  await f.install({ ...f.selected, ...(toolId === "write" ? { write: rules } : { read: rules }) });
  const args: JsonObject = toolId === "write" ? { path: "hello.txt", content: "approved body\n" } : toolId === "read" ? { path: "hello.txt", startLine: 1, endLine: 1, maxBytes: 64 } : {};
  const { value, seen } = await f.approveDuring(() => f.tools.dispatch("root", toolId, args, { signal: AbortSignal.timeout(5000) }));
  assert.equal(seen.length, 1, "workspace must not prompt again or discard the supplied proof");
  assert.equal(seen[0]!.binding.operation, toolId);
  assert.equal((await f.approvals.pendingFor("root")).length, 0);
  if (toolId === "write") {
    assert.equal(await readFile(staged, "utf8"), "approved body\n");
    assert.equal((await stat(staged)).mode & 0o777, 0o755, "original write proof must preserve the exact existing mode");
  } else assert.equal(value.text, toolId === "read" ? "hello needle\n" : "hello.txt\nsrc/other.txt");
});

test("sandbox services: prompted search metadata proof cannot replace per-file content proofs", { timeout: 10000 }, async (t) => {
  const f = await fixture(t);
  await f.install({ ...f.selected, read: [{ rootId: "main", relativePrefix: "", effect: "prompt" }] });
  const { value, seen } = await f.approveDuring(() => f.tools.dispatch("root", "search", { query: "needle", maxBytes: 100 }, { signal: AbortSignal.timeout(5000) }));
  assert.match(value.text, /hello.txt:1:hello needle/); assert.match(value.text, /src\/other.txt:1:other needle/);
  assert.equal(seen.length, 3, "one metadata approval plus one exact read approval per file");
  assert.ok(seen.every((pending) => pending.binding.operation === "search"));
  assert.equal(new Set(seen.map((pending) => pending.binding.targetFingerprint)).size, 3);
});

test("sandbox services: edit retains its separate exact-budget read proof under prompt-only reads", { timeout: 10000 }, async (t) => {
  const f = await fixture(t);
  await f.install({ ...f.selected, read: [{ rootId: "main", relativePrefix: "", effect: "prompt" }] });
  assert.equal((await f.backend.workspace.snapshotPermittedState("root")).files.length, 0, "background snapshots must not read prompt-only content");
  const { seen } = await f.approveDuring(() => f.tools.dispatch("root", "edit", { path: "hello.txt", oldText: "hello", newText: "edited", maxBytes: 64 }, { signal: AbortSignal.timeout(5000) }));
  assert.equal(seen.length, 1); assert.equal(seen[0]!.binding.operation, "read");
  assert.equal(await readFile(join(f.copy.roots[0]!.stagedDirectory, "hello.txt"), "utf8"), "edited needle\n");
});

test("sandbox services: unavailable prompt-only mode metadata cannot silently change file mode", { timeout: 10000 }, async (t) => {
  const f = await fixture(t);
  const staged = join(f.copy.roots[0]!.stagedDirectory, "hello.txt"); await chmod(staged, 0o755);
  await f.install({ ...f.selected, read: [{ rootId: "main", relativePrefix: "", effect: "prompt" }] });
  await assert.rejects(f.approveDuring(() => f.tools.dispatch("root", "edit", { path: "hello.txt", oldText: "hello", newText: "not written" }, { signal: AbortSignal.timeout(5000) })), /image differs from authorized write parameters/i);
  assert.equal(await readFile(staged, "utf8"), "hello needle\n");
  assert.equal((await stat(staged)).mode & 0o777, 0o755);
});

for (const toolId of ["read", "write", "list"] as const) test(`sandbox services: pending ${toolId} approval cannot survive a policy revision change`, { timeout: 10000 }, async (t) => {
  const f = await fixture(t);
  const rules = [{ rootId: "main", relativePrefix: "", effect: "prompt" as const }];
  const selected = { ...f.selected, ...(toolId === "write" ? { write: rules } : { read: rules }) };
  await f.install(selected);
  const next = f.nextApproval();
  const args: JsonObject = toolId === "write" ? { path: "hello.txt", content: "not authorized" } : toolId === "read" ? { path: "hello.txt" } : {};
  const operation = f.tools.dispatch("root", toolId, args, { signal: AbortSignal.timeout(5000) });
  const rejected = assert.rejects(operation, /stale|changed|cancel|approval/i);
  const pending = await next;
  await f.install(selected);
  await assert.rejects(f.approvals.resolve("root", pending.id, pending.binding, "approve"), /stale|pending|resolved|revision/i);
  await rejected;
  assert.equal(await readFile(join(f.copy.roots[0]!.stagedDirectory, "hello.txt"), "utf8"), "hello needle\n");
});

test("sandbox services: original read proof executes once; clones and metadata-proof reuse fail closed", async (t) => {
  const f = await fixture(t);
  const file = { workspaceId: "workspace", rootId: "main", path: "hello.txt" };
  const request: OperationRequest = { id: "read-proof", agentId: "root", operation: "read", toolId: "read", target: { kind: "file", file, copyId: f.copy.id, area: "staged" }, parameters: { maxBytes: 64 } };
  const proof = await f.policy.authorize(request);
  await assert.rejects(f.backend.workspace.readAllowedFile("root", file, { copyId: f.copy.id, maxBytes: 64, authorization: structuredClone(proof) }), /not issued/);
  assert.equal((await f.backend.workspace.readAllowedFile("root", file, { copyId: f.copy.id, maxBytes: 64, authorization: proof })).text, "hello needle\n");
  await assert.rejects(f.backend.workspace.readAllowedFile("root", file, { copyId: f.copy.id, maxBytes: 64, authorization: proof }), /already been executed/);
  const root = { ...file, path: "" };
  const metadata = await f.policy.authorize({ ...request, id: "metadata-proof", operation: "search", toolId: "search", target: { kind: "file", file: root, copyId: f.copy.id, area: "staged" } });
  await f.backend.workspace.listReadableFiles("root", f.copy.id, { authorization: metadata });
  await assert.rejects(f.backend.workspace.readAllowedFile("root", file, { copyId: f.copy.id, maxBytes: 64, authorization: metadata }), /wrong operation or exact target|already been executed/);
});


test("sandbox services: policy changing at the workspace read boundary invalidates the original issued proof", async (t) => {
  const f = await fixture(t);
  const workspace: WorkspaceService = { ...f.backend.workspace,
    async readAllowedFile(agentId, file, options) {
      await f.install();
      return f.backend.workspace.readAllowedFile(agentId, file, options);
    },
  };
  const tools = createSandboxToolRegistry({ workspace, policy: f.policy, commands: f.commands, putBlob: (bytes) => f.backend.blobs.put(bytes) });
  await assert.rejects(tools.dispatch("root", "read", { path: "hello.txt" }), /stale/);
});

test("sandbox services: same-mount policy revision during container probing is rejected before create", async (t) => {
  const f = await fixture(t); const runtime = fakeRuntime();
  const workspace: WorkspaceService = { ...f.backend.workspace,
    async commandScope(agentId, policy) {
      const scope = await f.backend.workspace.commandScope(agentId, policy);
      const { HOME: _home, ...env } = scope.env;
      return { ...scope, env };
    },
  };
  const commands = new ContainerCommandBackend({
    runtimePath: "/trusted/docker", image: "prebuilt:local", projectDirectory: f.project,
    stagingDirectory: join(f.backend.privateDirectory, "workspace", "copies"), spawn: runtime.spawn,
    permittedMounts: async (request) => (await workspace.commandScope(request.agentId, await f.policy.effective(request.agentId))).mounts,
    revalidateAuthorization: (authorization) => f.policy.revalidate(authorization),
  });
  runtime.setHandler((call) => {
    if (call.args[0] === "image") void f.install().then(() => runtime.normal(call), (error: unknown) => call.process.emit("error", error));
    else runtime.normal(call);
  });
  const tools = createSandboxToolRegistry({ workspace, policy: f.policy, commands, putBlob: (bytes) => f.backend.blobs.put(bytes) });
  await assert.rejects(tools.dispatch("root", "bash", { command: "never" }), /stale/);
  assert.ok(runtime.calls.some((call) => call.args[0] === "image"));
  assert.ok(!runtime.calls.some((call) => call.args[0] === "create" || call.args[0] === "start"));
});

test("sandbox services: partial command mount rules intentionally fail closed before backend invocation", async (t) => {
  const f = await fixture(t);
  await f.install({ ...f.selected, write: [{ rootId: "main", relativePrefix: "src", effect: "allow" }] });
  await assert.rejects(f.tools.dispatch("root", "bash", { command: "never" }), /partial rules fail closed/);
  assert.equal(f.executions.length, 0);
});
