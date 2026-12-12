import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, renameSync, statSync, writeFileSync } from "node:fs";
import { chmod, link, mkdir, readFile, readdir, rename, rmdir, stat, symlink, unlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { Readable } from "node:stream";
import test, { type TestContext } from "node:test";
import { createEventChannel } from "../../core/events.ts";
import { OsCommandBackend, type NativeSupervisor } from "../../core/execution/os-backend.ts";
import type { NativeScope } from "../../core/execution/os-runtime.ts";
import type { CommandRequest, WorkspaceService } from "../../core/workspace/index.ts";
import { PolicyToolRegistry } from "../../core/execution/registry.ts";
import { registerSandboxTools, type SandboxToolsOptions } from "../../core/execution/tools.ts";
import { createNativeSandboxToolRegistry } from "../../core/runtime/native-sandbox.ts";
import type { AuthorizedOperation, OperationRequest, PolicySnapshot, RootRule } from "../../core/policy/index.ts";
import { createPolicyService, type ConcretePolicyService } from "../../core/policy/service.ts";
import type { HarnessEvents } from "../../core/runtime/index.ts";
import { createApprovalService, openMetadataStore } from "../../core/sessions/service.ts";
import { openAtomicJsonStore } from "../../core/store/index.ts";
import { AtomicMutationConflictError } from "../../core/store/mutations.ts";
import type { JsonObject } from "../../core/types.ts";
import { nativeSafety } from "../../native/index.ts";
import { hash } from "../../core/workspace/diff.ts";
import { createWorkspaceServices, type WorkspaceServices, type WorkspaceServicesOptions } from "../../core/workspace/service.ts";
import { WorkspacePermissionError } from "../../core/workspace/paths.ts";
import { file, policy, staged, whole, workspaceFixture } from "./workspace-fixtures.ts";

const sparseCommand = async (ws: WorkspaceService, copyId: string, snapshot: PolicySnapshot, command = "true"): Promise<OperationRequest> => {
  const { cwd, mounts, env } = await ws.commandScope("root", snapshot, { sparseReadOnly: true });
  return { id: randomUUID(), agentId: "root", operation: "command", toolId: "bash", target: { kind: "command", copyId, cwd: file("") },
    parameters: { command, network: "off", scope: { cwd, mounts: mounts.map(mount => ({ ...mount })), env: { ...env } }, timeoutMs: 2000, maxOutputBytes: 64 } };
};

const roots = (source: string) => [{ id: "main", workspaceId: "workspace", publishDirectory: source, publishTargetId: "files" }];
const request = (copyId: string, operation: "read" | "write" | "list", path: string): OperationRequest => ({
  id: randomUUID(), agentId: "root", operation, toolId: operation, target: { kind: "file", file: file(path), copyId, area: "staged" }, parameters: { maxBytes: 32 },
});

async function unbornCheckout(source: string): Promise<string> {
  const git = join(source, ".git");
  await mkdir(join(git, "objects"), { recursive: true });
  await mkdir(join(git, "refs"));
  await writeFile(join(git, "HEAD"), "ref: refs/heads/main\n");
  return git;
}

async function brokerFixture(t: TestContext, checkPermission?: WorkspaceServicesOptions["checkPermission"], native = false) {
  let issuer: ConcretePolicyService;
  let closePolicy: (() => Promise<void>) | undefined;
  t.after(() => closePolicy?.());
  const f = await workspaceFixture(t, { "dir/source.txt": "start\n", "unrelated/huge": Buffer.alloc(4096), ".env": "secret" }, {
    sparseLiveRoots: true, maxFileBytes: 64, ...(checkPermission ? { checkPermission } : {}),
    gitAdapter: { async detect() { throw new Error("Sparse root ran Git detection."); }, async prepare() { throw new Error("Sparse root imported Git."); } },
    policyResolver: id => issuer.effective(id),
    revalidateAuthorization: auth => issuer.revalidate(auth),
  });
  const events = createEventChannel<HarnessEvents>();
  const store = await openMetadataStore({ projectDirectory: f.project, privateStoreDirectory: join(f.project, ".harness", "policy") });
  const approvals = createApprovalService({ store, events, authorizeActor: async () => false, currentPolicyRevision: async (id) => (await issuer.effective(id)).revision });
  closePolicy = async () => { await approvals.close(); await store.close(); };
  issuer = createPolicyService({ store, approvals, events, resolveTarget: f.backend.workspace.resolveTarget });
  const ceiling = { ...policy(), toolIds: ["read", "write", "edit", "list", "search", "bash", "subagents"] };
  const install = async (read: readonly RootRule[] = ceiling.read, command: PolicySnapshot["command"] = "allow") => {
    const snapshot = await issuer.resolve({ agentId: "root", workspace: ceiling, selected: {
      schemaVersion: 1, id: "test", name: "Test", tools: ceiling.toolIds, read, write: ceiling.write, command, commandNetwork: "off",
    } });
    await issuer.install("root", snapshot);
    return snapshot;
  };
  const effective = await install();
  const git = await unbornCheckout(f.source);
  // Even an otherwise unsafe entry under an unrelated directory cannot affect binding.
  await link(join(f.source, "unrelated/huge"), join(f.source, "unrelated/linked"));
  const ws = f.backend.workspace;
  const copy = await ws.createRootCopy("root", roots(f.source), effective, "live");
  const ports = { ...ws, async currentWorkingCopy(): Promise<never> { throw new Error("Exact tools must use metadata."); } };
  const options: SandboxToolsOptions = { policy: issuer, workspace: ports, putBlob: f.backend.blobs.put.bind(f.backend.blobs), commands: {
    async probe() { return { available: true }; }, async run() { assert.fail("Sparse command route ran."); }, async cancelFor() {},
  } };
  const tools = native ? createNativeSandboxToolRegistry(options) : new PolicyToolRegistry(options);
  if (!native) registerSandboxTools(tools, options);
  return { ...f, issuer, effective, install, ws, copy, git, dispatch: tools.dispatch.bind(tools) };
}

test("native sparse write creates only the exact missing parent chain", async t => {
  const { source, copy, ws, dispatch } = await brokerFixture(t, undefined, true);
  const path = "dir/new/nested/leaf.txt";
  assert.equal((await dispatch("root", "write", { path, content: "created\n" })).text, `Wrote ${path}`);
  assert.equal(await readFile(join(source, path), "utf8"), "created\n");
  assert.equal(await readFile(join(copy.roots[0]!.stagedDirectory, path), "utf8"), "created\n");
  assert.deepEqual(await readdir(join(source, "dir", "new")), ["nested"]);
  assert.deepEqual((await ws.proposal("root")).changes.map(change => change.after[0]!.file.path), [path]);
});

test("sparse read-only delegation bypasses the Bash command gate but cannot authorize mutation or seed Bash", async t => {
  const { ws, copy, issuer, install } = await brokerFixture(t);
  const effective = await install(undefined, "deny");
  const makeRequest = (tool: string, arguments_: JsonObject): OperationRequest => ({
    id: randomUUID(), agentId: "root", toolId: "subagents", operation: "delegate",
    target: { kind: "command", copyId: copy.id, cwd: file("") },
    parameters: { tool, arguments: arguments_, requester: "root" },
  });
  const readOnly = makeRequest("list_models", {});
  const authorization = await issuer.authorize(readOnly);
  const resultRead = await issuer.authorize(makeRequest("get_subagent_result", { name: "child" }));
  assert.equal(authorization.request.operation, "delegate");
  assert.deepEqual(authorization.target.reference, readOnly.target);
  assert.deepEqual(authorization.target.canonicalPaths, [copy.roots[0]!.stagedDirectory]);
  assert.ok(authorization.target.fingerprint.length > 0, "delegation proof binds copy, checkout, root identity, and policy");
  assert.equal(effective.command, "deny");
  await assert.rejects(issuer.authorize(makeRequest("agent", { prompt: "run child" })), /Delegation requires command authority/);
  await assert.rejects(ws.prepareSparseLiveCommand!(authorization), /original, unused sparse command authorization/);
  await assert.rejects(ws.prepareSparseLiveCommand!(resultRead), /original, unused sparse command authorization/);

  await install([], "deny");
  await assert.rejects(issuer.authorize(makeRequest("list_models", {})), /not readable under the persisted and current policy/);
  await assert.rejects(issuer.authorize(makeRequest("get_subagent_result", { name: "child" })), /not readable under the persisted and current policy/);
});

test("sparse live binds without Git import or copying; exact tools see current checkout and bulk routes fail closed", async t => {
  const { backend, ws, copy, source, git, dispatch, effective } = await brokerFixture(t);
  assert.equal(copy.liveBacking, "sparse-v1");
  const stage = copy.roots[0]!.stagedDirectory;
  assert.deepEqual(await readdir(stage), []);
  assert.equal((await ws.proposal("root")).changes.length, 0);
  assert.equal((await ws.currentWorkingCopy("root")).revision, copy.revision);
  await writeFile(join(source, "dir/source.txt"), "user changed\n");
  await chmod(join(source, "dir/source.txt"), 0o755);
  await writeFile(join(source, "dir/untracked"), "new checkout file\n");
  assert.equal((await dispatch("root", "read", { path: "dir/untracked" })).text, "new checkout file\n");
  assert.equal((await dispatch("root", "list", { path: "dir" })).text, "dir/source.txt\ndir/untracked");
  assert.equal((await dispatch("root", "list", {})).text, "dir/source.txt\ndir/untracked");
  assert.equal((await dispatch("root", "search", { path: "dir", query: "checkout" })).text, "dir/untracked:1:new checkout file");
  assert.deepEqual((await ws.completeReadablePaths("root", "dir/untracked", 3, { match: "exact" })).map(row => row.display), ["dir/untracked"]);
  await ws.validateReadableDirectory!("root", file("dir"), copy.id);
  await symlink(join(source, "dir/source.txt"), join(source, "alias"));
  await assert.rejects(dispatch("root", "read", { path: "alias" }), /Symlink/);
  await assert.rejects(dispatch("root", "read", { path: ".env" }), /protected/);
  await assert.rejects(dispatch("root", "bash", { command: "true" }), /complete workspace view/);
  await assert.rejects(ws.commandScope("root", effective, { privateView: true }), /complete workspace view/);
  await assert.rejects(ws.prepareLiveCommand!("root", copy.id, effective.revision), /complete workspace view/);
  await assert.rejects(ws.snapshotPermittedState("root"), /Unsupported child snapshot entry \(symlink\)/);
  await assert.rejects(dispatch("root", "edit", { path: "missing/leaf", oldText: "old", newText: "new" }), /existing project parent/);
  await assert.rejects(stat(join(source, "missing")), { code: "ENOENT" });
  await dispatch("root", "edit", { path: "dir/source.txt", oldText: "changed", newText: "edited" });
  await dispatch("root", "write", { path: "dir/added", content: "added\n" });
  assert.equal(await readFile(join(source, "dir/source.txt"), "utf8"), "user edited\n");
  assert.equal((await stat(join(source, "dir/source.txt"))).mode & 0o777, 0o755);
  assert.deepEqual((await readdir(join(stage, "dir"))).sort(), ["added", "source.txt"]);
  assert.deepEqual(await readdir(stage), ["dir"]);
  const proposal = await ws.proposal("root");
  assert.deepEqual(proposal.changes.map(change => change.kind), ["add", "modify"]);
  const reject = await backend.publish(await ws.prepareLiveDecision!("root", proposal.revision, [], whole(proposal)));
  assert.equal(await readFile(join(source, "dir/source.txt"), "utf8"), "user changed\n");
  await assert.rejects(stat(join(source, "dir/added")), { code: "ENOENT" });
  await backend.publish(await ws.prepareLiveDecisionUndo!("root", reject.id));
  assert.equal(await readFile(join(source, "dir/added"), "utf8"), "added\n");
  const restored = await ws.proposal("root");
  const kept = await backend.publish(await ws.prepareLiveDecision!("root", restored.revision, whole(restored), []));
  assert.deepEqual((await ws.proposal("root")).changes, []);
  await backend.publish(await ws.prepareLiveDecisionUndo!("root", kept.id));
  assert.equal((await ws.proposal("root")).changes.length, 2);
  const pending = await ws.proposal("root");
  await backend.publish(await ws.prepareLiveDecision!("root", pending.revision, [], whole(pending)));
  await writeFile(join(source, "dir/added"), "editor now owns this name\n");
  assert.equal((await dispatch("root", "read", { path: "dir/added" })).text, "editor now owns this name\n");
  await assert.rejects(dispatch("root", "write", { path: "dir/added", content: "should not recapture" }), /changed outside review/);
  await writeFile(join(git, "HEAD"), "ref: refs/heads/switched\n");
  await assert.rejects(ws.currentWorkingCopyMetadata!("root"), /different Git checkout/);
});

test("sparse command seeding is lazy, allow-only, and uses no staged or protected file bytes", async t => {
  const inspected: string[] = [];
  const { ws, issuer, copy, source, install } = await brokerFixture(t, async ({ file, area }) => {
    inspected.push(`${area}:${file.path}`);
    if (area === "publish" && file.path === "dir/deny-by-hook") throw new WorkspacePermissionError("denied by workspace hook");
  });
  const stage = copy.roots[0]!.stagedDirectory;
  await writeFile(join(source, "dir", "deny-by-hook"), Buffer.alloc(4096));
  await symlink(join(source, "unrelated"), join(source, "dir", "prompt"));
  await symlink(join(source, "unrelated"), join(source, "dir", "denied-link"));
  await link(join(source, "unrelated", "huge"), join(source, "dir", "denied-hardlink"));
  await writeFile(join(source, "dir", "late"), "a current untracked file");
  const active = await install([...policy().read,
    { rootId: "main", relativePrefix: "unrelated", effect: "deny" },
    { rootId: "main", relativePrefix: "dir/prompt", effect: "prompt" },
    { rootId: "main", relativePrefix: "dir/denied-link", effect: "deny" },
    { rootId: "main", relativePrefix: "dir/denied-hardlink", effect: "deny" },
  ]);
  const operation = await sparseCommand(ws, copy.id, active);
  assert.deepEqual(operation.parameters.scope, { cwd: stage, mounts: [], env: {} });
  const authorization = await issuer.authorize(operation);
  assert.deepEqual(authorization.target.canonicalPaths, [stage]);
  assert.equal(inspected.length, 0, "scope and proof do not traverse the workspace");
  assert.deepEqual(await readdir(stage), []);
  await assert.rejects(ws.prepareSparseLiveCommand!(structuredClone(authorization)), /not issued/);
  const view = await ws.prepareSparseLiveCommand!(authorization);
  try {
    assert.notEqual(view.directory, stage);
    assert.notEqual(view.directory, source);
    assert.equal(view.logicalPrefix, "source");
    assert.deepEqual(await readdir(view.directory), ["dir"]);
    assert.deepEqual((await readdir(join(view.directory, "dir"))).sort(), ["late", "source.txt"]);
    assert.equal(await readFile(join(view.directory, "dir", "late"), "utf8"), "a current untracked file");
    assert.ok(inspected.includes("staged:dir/late") && inspected.includes("publish:dir/late"));
    assert.ok(!inspected.some(path => /prompt|denied-link|denied-hardlink|unrelated|\.env|\.git/.test(path)));
    await view.revalidate();
    await assert.rejects(ws.prepareSparseLiveCommand!(authorization), /unused/);
    await install();
    await assert.rejects(view.revalidate(), /stale/);
    assert.deepEqual(await readdir(stage), []);
  } finally { await view.dispose(); }
  await assert.rejects(stat(dirname(view.directory)), { code: "ENOENT" });
});

test("sparse command proofs fence scope, limits, policy changes during copying, checkout and root identity", async t => {
  let changePolicy: (() => Promise<unknown>) | undefined;
  const { ws, issuer, copy, source, git, effective, install } = await brokerFixture(t, async ({ file, area }) => {
    if (file.path === "dir/source.txt" && area === "publish") await changePolicy?.();
  });
  const rootDenied = await install([{ rootId: "main", relativePrefix: "", effect: "deny" }]);
  await assert.rejects(ws.commandScope("root", rootDenied, { sparseReadOnly: true }), /root is protected or denied/);
  const restoredPolicy = await install(effective.read);
  const operation = await sparseCommand(ws, copy.id, restoredPolicy);
  await assert.rejects(issuer.authorize({ ...operation, parameters: { ...operation.parameters, network: "approved" } }), /networking off/);
  await assert.rejects(issuer.authorize({ ...operation, parameters: { ...operation.parameters, scope: { cwd: source, mounts: [], env: {} } } }), /exact brokered root/);
  await assert.rejects(issuer.authorize({ ...operation, target: { kind: "command", copyId: copy.id, cwd: file("dir") } }), /exact brokered root/);
  const unsafe = await issuer.authorize(operation);
  await assert.rejects(ws.prepareSparseLiveCommand!(unsafe), /Unsupported live command entry \(hardlink\)/);
  const overLimit = await issuer.authorize(operation);
  await unlink(join(source, "unrelated", "linked"));
  await assert.rejects(ws.prepareSparseLiveCommand!(overLimit), /byte budget/);
  await unlink(join(source, "unrelated", "huge"));
  const stale = await issuer.authorize(operation);
  changePolicy = () => install();
  await assert.rejects(ws.prepareSparseLiveCommand!(stale), /stale/);
  changePolicy = undefined;
  const current = await issuer.effective("root");
  const next = await sparseCommand(ws, copy.id, current);
  const rootChanged = await issuer.authorize(next);
  await writeFile(join(source, "new-root-entry"), "changed after approval");
  await assert.rejects(ws.prepareSparseLiveCommand!(rootChanged), /stale/);
  const staleCheckout = await issuer.authorize(next);
  const staleAnchor = await issuer.authorize(next);
  const anchor = copy.roots[0]!.stagedDirectory;
  await rename(anchor, `${anchor}.previous`);
  await mkdir(anchor);
  await assert.rejects(ws.prepareSparseLiveCommand!(staleAnchor), /identity/i);
  await assert.rejects(ws.commandScope("root", current, { sparseReadOnly: true }), /identity/i);
  await rmdir(anchor);
  await rename(`${anchor}.previous`, anchor);
  await writeFile(join(git, "HEAD"), "ref: refs/heads/switched\n");
  await assert.rejects(ws.prepareSparseLiveCommand!(staleCheckout), /different Git checkout/);
});

test("sparse commands use the workspace broker's read-only view and never run an anchor fallback", { timeout: 8000 }, async t => {
  const { ws, issuer, copy, project, source, install } = await brokerFixture(t);
  const snapshot = await install([...policy().read, { rootId: "main", relativePrefix: "unrelated", effect: "deny" }]);
  const anchor = copy.roots[0]!.stagedDirectory;
  const command = '# Bash script\nvalues=(one two)\n[[ ${values[1]} == two ]] && printf "%s\\n" "${values[1]}"\nexit 130';
  const operation = await sparseCommand(ws, copy.id, snapshot, command);
  const request: CommandRequest = { id: operation.id, agentId: "root", copyId: copy.id, cwd: anchor, mounts: [], env: {}, command, network: "off", timeoutMs: 2000, maxOutputBytes: 64 };
  let payload: { scope: NativeScope; verifyStart: string } | undefined;
  let closed: Promise<unknown>, prepared = 0, launches = 0;
  let verified = true, replaceView = false;
  let privateView: string;
  const supervisor: NativeSupervisor = {
    probe: async () => true,
    supportsLiveViews: () => false,
    launch(_file, _args, options) {
      launches++;
      assert.equal(options.cwd, privateView);
      // Inspect the private worker protocol without relying on OS sandbox availability.
      const child = spawn(process.execPath, ["-e", "const fs = require('node:fs'); fs.writeFileSync(4, fs.readFileSync(3)); process.stdout.write('two\\n')"],
        { stdio: ["ignore", "pipe", "pipe", "pipe", "pipe"] });
      const chunks: Buffer[] = [];
      (child.stdio[4] as Readable).on("data", chunk => chunks.push(chunk));
      closed = once(child, "close").then(() => { payload = JSON.parse(Buffer.concat(chunks).toString()); });
      return child;
    },
    async completion() { await closed; return 130; },
    verifiedExit: () => verified ? 130 : undefined,
    async dispose() { await closed; },
  };
  const options = {
    stagingDirectory: dirname(dirname(anchor)), readOnlyProject: () => project, permittedMounts: async () => [],
    revalidateAuthorization: issuer.revalidate, denyProtected: [], systemReadPaths: [], supervisor,
    runtimeModule: "data:text/javascript,export const SandboxManager={checkDependencies(){},initialize(){},wrapWithSandbox(){},cleanupAfterCommand(){},reset(){}}",
    prepareSparseLiveCommand: async (...args: Parameters<NonNullable<typeof ws.prepareSparseLiveCommand>>) => {
      prepared++;
      const view = await ws.prepareSparseLiveCommand!(...args);
      privateView = view.directory;
      assert.equal(await readFile(join(privateView, "dir", "source.txt"), "utf8"), "start\n");
      if (replaceView) {
        await rename(privateView, `${privateView}.old`);
        await mkdir(privateView, { mode: 0o700 });
      }
      return view;
    },
  };
  const backend = new OsCommandBackend(options);
  const run = async (executor = backend) => executor.run(request, { authorization: await issuer.authorize(operation), retainOutputOrder: true });
  const result = await run();
  assert.deepEqual(result, { exitCode: 130, stdout: "two\n", stderr: "", orderedOutput: "two\n", truncated: false, termination: "exited" });
  assert.equal(payload?.verifyStart, "read-only");
  assert.equal(payload?.scope.command, command);
  assert.equal(payload?.scope.cwd, privateView!);
  assert.deepEqual(payload?.scope.read, [privateView!, payload.scope.env.TMPDIR]);
  assert.deepEqual(payload?.scope.write, [payload.scope.env.TMPDIR]);
  assert.equal(payload?.scope.runtimeTempDir, payload?.scope.env.TMPDIR);
  assert.deepEqual(payload?.scope.deny, [project]);
  assert.deepEqual(payload?.scope.denyWrite, [project]);
  assert.deepEqual(payload?.scope.hosts, []);
  assert.equal(payload?.scope.unixSockets, undefined);
  await assert.rejects(stat(dirname(privateView!)), { code: "ENOENT" });
  await assert.rejects(stat(payload!.scope.env.TMPDIR!), { code: "ENOENT" });

  verified = false;
  await assert.rejects(run(), /did not report a verified normal exit/);
  replaceView = true;
  await assert.rejects(run(), /identity/i);
  await assert.rejects(stat(dirname(privateView!)), { code: "ENOENT" });
  const { verifiedExit: _receipt, ...unverified } = supervisor;
  await assert.rejects(run(new OsCommandBackend({ ...options, supervisor: unverified })), /verified sparse command view unavailable/i);
  const { prepareSparseLiveCommand: _broker, ...noBroker } = options;
  await assert.rejects(run(new OsCommandBackend(noBroker)), /verified sparse command view unavailable/i);
  const retry = { validateOnce: async () => { assert.fail("Sparse command must not consume a retry grant."); } };
  await assert.rejects(backend.runScopedOnce(request, { authorization: await issuer.authorize(operation) }, retry), /cannot use network or retry/);
  replaceView = false;
  await assert.rejects(run(new OsCommandBackend({ ...options, additionalScope: async () => ({ readPaths: [source], ...retry }) })), /cannot add filesystem or network/);
  await assert.rejects(run(new OsCommandBackend({ ...options, systemReadPaths: [project] })), /overlap/i);
  const systemAlias = join(dirname(source), "root-alias");
  await symlink("/", systemAlias);
  await assert.rejects(run(new OsCommandBackend({ ...options, systemReadPaths: [systemAlias] })), /unsafe canonical system read path/i);
  const wildcardTarget = join(project, "not-an-exact-path[*]");
  await mkdir(wildcardTarget);
  const wildcardAlias = join(project, "looks-exact");
  await symlink(wildcardTarget, wildcardAlias);
  await assert.rejects(run(new OsCommandBackend({ ...options, systemReadPaths: [wildcardAlias] })), /unsafe canonical system read path/i);
  assert.equal(prepared, 7);
  assert.equal(launches, 2);
  assert.deepEqual(await readdir(anchor), []);
  assert.equal(await readFile(join(source, "dir", "source.txt"), "utf8"), "start\n");
});

test("sparse live bounds size diagnostics and exact captures to the current original proof", async t => {
  const { ws, issuer, copy, source, effective, install, dispatch } = await brokerFixture(t);
  const path = "oversized";
  await writeFile(join(source, path), Buffer.alloc(83));
  await assert.doesNotReject(ws.resolveTarget(request(copy.id, "read", path), effective));
  const genericLimit = (error: Error) => error.message === "Read limit exceeded: File too large" &&
    "code" in error && error.code === "EFBIG" && !("actualBytes" in error);
  await assert.rejects(dispatch("root", "read", { path }), genericLimit);
  await assert.rejects(dispatch("root", "write", { path, content: "small" }), genericLimit);
  await assert.rejects(ws.readAllowedFile("root", file(path), { maxBytes: 32, allowOnly: true }), { code: "EFBIG", message: /83 bytes; read limit 64 bytes/ });
  const auth = await issuer.authorize(request(copy.id, "write", "dir/source.txt"));
  await assert.rejects(ws.writeBeforeImage!(structuredClone(auth)), /not issued/);
  await rename(join(source, "dir/source.txt"), join(source, "dir/saved.txt"));
  await writeFile(join(source, "dir/source.txt"), "start\n");
  await assert.rejects(ws.writeBeforeImage!(auth), /stale|changed/i);
  await install([{ rootId: "main", relativePrefix: "", effect: "deny" }]);
  await assert.rejects(dispatch("root", "read", { path }), (error: Error) => /outside the permitted scope/.test(error.message) && !("actualBytes" in error));
  await assert.rejects(dispatch("root", "write", { path, content: "small" }), /read permission denied/);
});

function duringCheckoutAfterCapture(t: TestContext, leaf: string, change: () => void, checkout = 1) {
  const native = nativeSafety();
  let captures = 0;
  let checkouts = 0;
  for (const method of ["inspect", "inspectWithSizeDiagnostics"] as const) {
    const original = native[method];
    t.mock.method(native, method, (fd: number, name: string, body: boolean, maximum: number) => {
      if (body && name === leaf) captures++;
      if (body && captures && name === "HEAD" && ++checkouts === checkout) change();
      return original(fd, name, body, maximum);
    });
  }
  return () => assert.equal(captures, 1, "capture is not retried during revalidation");
}

for (const [name, content, diagnostic] of [
  ["bytes", "approved bytes\n", undefined],
  ["size", Buffer.alloc(83), { code: "EFBIG", message: /83 bytes; read limit 64 bytes/ }],
  ["binary", Buffer.from([0xff]), { message: "Binary files cannot be read as text." }],
  ["missing", undefined, { code: "ENOENT", message: /File does not exist/ }],
] as const) test(`allow-only sparse read fences ${name} when policy changes during the final checkout check`, async t => {
  const path = "dir/target.txt";
  const f = await workspaceFixture(t, { "dir/other.txt": "unrelated", ...(content === undefined ? {} : { [path]: content }) }, {
    sparseLiveRoots: true, maxFileBytes: 64,
  });
  await unbornCheckout(f.source);
  const ws = f.backend.workspace;
  const copy = await ws.createRootCopy("root", roots(f.source), policy(), "live");
  const read = () => ws.readAllowedFile("root", file(path), { copyId: copy.id, maxBytes: 32, allowOnly: true });
  if (diagnostic) await assert.rejects(read(), diagnostic);
  else assert.equal((await read()).text, content);

  let revoked = false;
  const assertCapture = duringCheckoutAfterCapture(t, "target.txt", () => {
    revoked = true;
    f.policies.set("root", { ...policy(), revision: "revoked", read: [] });
  });
  await assert.rejects(read(), (error: unknown) => error instanceof WorkspacePermissionError && !Object.hasOwn(error, "actualBytes") && !Object.hasOwn(error, "cause"));
  assert.ok(revoked);
  assertCapture();
});

for (const cancelAt of ["permission", "capture"] as const) test(`sparse read skips final checkout when cancelled during ${cancelAt}`, async t => {
  const controller = new AbortController();
  const reason = new Error("read cancelled");
  const f = await brokerFixture(t, async ({ area, operation }) => {
    if (cancelAt === "permission" && area === "publish" && operation === "read") controller.abort(reason);
  });
  const native = nativeSafety();
  const bodyReads: string[] = [];
  let cancelledCheckouts = 0;
  for (const method of ["inspect", "inspectWithSizeDiagnostics"] as const) {
    const original = native[method];
    t.mock.method(native, method, (fd: number, name: string, body: boolean, maximum: number) => {
      if (name === ".git" && controller.signal.aborted) cancelledCheckouts++;
      if (body && ["source.txt", "huge", "linked"].includes(name)) bodyReads.push(name);
      const entry = original(fd, name, body, maximum);
      if (cancelAt === "capture" && body && name === "source.txt") controller.abort(reason);
      return entry;
    });
  }
  await assert.rejects(f.ws.readAllowedFile("root", file("dir/source.txt"), { maxBytes: 32, allowOnly: true, signal: controller.signal }),
    (error: unknown) => error === reason);
  assert.deepEqual(bodyReads, cancelAt === "capture" ? ["source.txt"] : []);
  assert.equal(cancelledCheckouts, 0);
});

test("sparse read preserves cancellation during the final checkout check", async t => {
  const f = await brokerFixture(t);
  const controller = new AbortController();
  const reason = new Error("read cancelled");
  const assertCapture = duringCheckoutAfterCapture(t, "source.txt", () => controller.abort(reason));
  await assert.rejects(f.ws.readAllowedFile("root", file("dir/source.txt"), { maxBytes: 32, allowOnly: true, signal: controller.signal }),
    (error: unknown) => error === reason);
  assertCapture();
});

test("sparse authorized read masks capture and verifier errors when policy is revoked during checkout", async t => {
  const path = "target.txt";
  let authorization: AuthorizedOperation;
  let revoked = false;
  const f = await workspaceFixture(t, { [path]: Buffer.from([0xff]) }, {
    sparseLiveRoots: true,
    async revalidateAuthorization(proof) {
      assert.equal(proof, authorization);
      if (revoked) throw new Error("private verifier diagnostic");
    },
  });
  await unbornCheckout(f.source);
  const ws = f.backend.workspace;
  const active = policy();
  const copy = await ws.createRootCopy("root", roots(f.source), active, "live");
  const operation = request(copy.id, "read", path);
  authorization = { request: operation, target: await ws.resolveTarget(operation, active), policyRevision: active.revision };
  const assertCapture = duringCheckoutAfterCapture(t, path, () => {
    revoked = true;
    f.policies.set("root", { ...active, revision: "revoked", read: [] });
  });
  const read = () => ws.readAllowedFile("root", file(path), { maxBytes: 32, authorization });
  await assert.rejects(read(), (error: unknown) => error instanceof WorkspacePermissionError &&
    !/binary|private verifier/.test(error.message) && !Object.hasOwn(error, "cause"));
  assert.ok(revoked);
  await assert.rejects(read(), /already been executed/);
  assertCapture();
});

test("sparse read revalidates the original proof at release without recapturing or allowing replay", async t => {
  const { ws, copy, issuer, source } = await brokerFixture(t);
  const path = "dir/source.txt";
  const operation = request(copy.id, "read", path);
  const unchanged = await issuer.authorize(operation);
  assert.equal((await ws.readAllowedFile("root", file(path), { maxBytes: 32, authorization: unchanged })).text, "start\n");

  const authorization = await issuer.authorize({ ...operation, id: randomUUID() });
  let replaced = false;
  const assertCapture = duringCheckoutAfterCapture(t, "source.txt", () => {
    renameSync(join(source, path), join(source, "dir/original.txt"));
    writeFileSync(join(source, path), "start\n");
    replaced = true;
  }, 3); // The read checkout plus the broker's two checkout checks around exact target resolution.
  const read = () => ws.readAllowedFile("root", file(path), { maxBytes: 32, authorization });
  await assert.rejects(read(), /stale|changed after authorization/);
  assert.ok(replaced);
  await assert.rejects(read(), /already been executed/);
  assertCapture();
});

test("sparse reads, listings and completions honor both logical and publish restrictions", async t => {
  const f = await brokerFixture(t, async ({ area, file: target, operation }) => {
    if (area === "publish" && (target.path === "dir/source.txt" || (target.path === "dir" && operation === "list"))) {
      throw new WorkspacePermissionError("Publish backing denied.");
    }
    if (area === "staged" && target.path === "logical-block") throw new WorkspacePermissionError("Logical route denied.");
  });
  const { ws, copy, source, dispatch } = f;
  await writeFile(join(source, "logical-block"), "logical\n");
  await writeFile(join(source, "dir/allowed"), "allowed\n");
  await assert.rejects(dispatch("root", "read", { path: "dir/source.txt" }), /Publish backing denied/);
  await assert.rejects(dispatch("root", "read", { path: "logical-block" }), /Logical route denied/);
  await assert.rejects(dispatch("root", "list", { path: "dir" }), /Publish backing denied/);
  await assert.rejects(ws.readAllowedFile("root", file("dir/source.txt"), { maxBytes: 32, allowOnly: true }), /Publish backing denied/);
  await assert.rejects(ws.validateReadableDirectory!("root", file("dir"), copy.id), /Publish backing denied/);
  await assert.rejects(ws.readPublishTargets("root", [file("dir/source.txt")]), /Publish backing denied/);
  assert.deepEqual((await ws.listReadableFiles("root", copy.id)).map(row => row.file.path), ["dir/allowed"]);
  assert.deepEqual(await ws.completeReadablePaths("root", "dir/source.txt", 10, { match: "exact" }), []);
  assert.deepEqual(await ws.completeReadablePaths("root", "dir", 10, { kind: "directory" }), []);
  assert.deepEqual((await ws.previewReadableFiles!("root", { cwd: source, preferred: [{ path: "dir/source.txt" }], limit: 10 })).map(row => row.display), ["unrelated/"]);
});

const staleCheckoutCalls: Record<string, (f: Awaited<ReturnType<typeof brokerFixture>>) => Promise<unknown>> = {
  read: ({ ws }) => ws.readAllowedFile("root", file("dir/source.txt"), { maxBytes: 32 }),
  oversized: async ({ ws, source }) => {
    await writeFile(join(source, "dir/source.txt"), Buffer.alloc(83));
    return ws.readAllowedFile("root", file("dir/source.txt"), { maxBytes: 32, allowOnly: true });
  },
  list: ({ ws, copy }) => ws.listReadableFiles("root", copy.id),
  completion: ({ ws }) => ws.completeReadablePaths("root", "dir", 10),
  exact: ({ ws }) => ws.completeReadablePaths("root", "dir/source.txt", 10, { match: "exact" }),
  preview: ({ ws, source }) => ws.previewReadableFiles!("root", { cwd: source, preferred: [], limit: 10 }),
  validation: ({ ws, copy }) => ws.validateReadableDirectory!("root", file("dir"), copy.id),
  "publish read": ({ ws }) => ws.readPublishTargets("root", [file("dir/source.txt")]),
  "child snapshot": async ({ ws, install }) => {
    await install([{ rootId: "main", relativePrefix: "dir/source.txt", effect: "allow" }]);
    return ws.snapshotPermittedState("root");
  },
};
for (const [name, call] of Object.entries(staleCheckoutCalls)) test(`sparse proofless ${name} fences a HEAD switch during permission checking`, async t => {
  let head: string | undefined;
  let switched = false;
  const f = await brokerFixture(t, async ({ area }) => {
    if (head && area === "publish" && !switched) {
      switched = true;
      await writeFile(head, "ref: refs/heads/switched\n");
    }
  });
  head = join(f.git, "HEAD");
  await assert.rejects(call(f), (error: Error) => /different Git checkout/.test(error.message) && !("actualBytes" in error));
  assert.ok(switched);
});

test("sparse write admission requires staged-read permission before any exact capture", async t => {
  const f = await brokerFixture(t, async check => {
    if (check.area === "staged" && check.operation === "read") throw new WorkspacePermissionError("Private mirror read denied.");
  });
  const native = nativeSafety();
  const probes = [t.mock.method(native, "inspect"), t.mock.method(native, "inspectWithSizeDiagnostics")];
  await assert.rejects(f.dispatch("root", "write", { path: "dir/source.txt", content: "agent\n" }), /Private mirror read denied/);
  const auth = await f.issuer.authorize({ ...request(f.copy.id, "write", "dir/source.txt"), parameters: { content: "agent\n" } });
  const content = await f.backend.blobs.put("agent\n");
  await assert.rejects(f.ws.writeStaged(auth, { file: file("dir/source.txt"), content,
    version: { kind: "file", mode: 0o644, sha256: content.sha256, sizeBytes: content.sizeBytes } }), /Private mirror read denied/);
  assert.ok(probes.every(probe => !probe.mock.calls.some(call => call.arguments[1] === "source.txt" && call.arguments[2])));
  assert.deepEqual(await f.backend.journal.listIncomplete("root"), []);
  assert.deepEqual(await readdir(f.copy.roots[0]!.stagedDirectory), []);
  assert.equal(await readFile(join(f.source, "dir/source.txt"), "utf8"), "start\n");
});

test("sparse commit and recovery both recheck staged-read permission before mirroring", async t => {
  let denied = false;
  let switched = false;
  const f = await workspaceFixture(t, { "file": "original\n" }, { sparseLiveRoots: true,
    async checkPermission(check) {
      if (denied && check.area === "staged" && check.operation === "read") throw new WorkspacePermissionError("Private mirror read denied.");
    },
    async fault({ point }) { if (point === "after-progress" && !switched) { switched = true; denied = true; } },
  });
  const { backend } = f;
  const copy = await backend.workspace.createRootCopy("root", roots(f.source), policy(), "live");
  await assert.rejects(staged(backend, "file", "agent\n"), /Private mirror read denied/);
  const [pending] = await backend.journal.listIncomplete("root");
  assert.equal(pending?.status, "recovery-required");
  assert.deepEqual(await readdir(copy.roots[0]!.stagedDirectory), []);
  const reopened = await f.open();
  await assert.rejects(reopened.recover("root", pending.id), /Private mirror read denied/);
  assert.deepEqual(await readdir(copy.roots[0]!.stagedDirectory), []);
  denied = false;
  assert.equal((await reopened.recover("root", pending.id)).status, "applied");
  assert.equal(await readFile(join(copy.roots[0]!.stagedDirectory, "file"), "utf8"), "agent\n");
});

for (const decision of ["keep", "reject"] as const) test(`fresh exact edit after ${decision} uses current bytes and retains Undo`, async t => {
  const f = await brokerFixture(t);
  const { ws, backend, source, dispatch } = f;
  const path = "dir/source.txt";
  const sourceFile = join(source, path);
  const original = "first\npad1\npad2\npad3\npad4\nlast\npad5\npad6\npad7\ntail\n";
  await writeFile(sourceFile, original);
  await dispatch("root", "edit", { path, oldText: "first", newText: "agent" });
  const withEditor = original.replace("first", "agent").replace("last", "editor");
  await writeFile(sourceFile, withEditor);
  await assert.rejects(dispatch("root", "edit", { path, oldText: "tail", newText: "fresh" }), /changed outside review/);
  const pending = await ws.proposal("root");
  const review = await backend.publish(await ws.prepareLiveDecision!("root", pending.revision,
    decision === "keep" ? whole(pending) : [], decision === "reject" ? whole(pending) : []));
  const settled = decision === "keep" ? withEditor : withEditor.replace("agent", "first");
  assert.equal(await readFile(sourceFile, "utf8"), settled);
  await dispatch("root", "edit", { path, oldText: "tail", newText: "fresh" });
  assert.equal(await readFile(sourceFile, "utf8"), settled.replace("tail", "fresh"));
  const proposal = await ws.proposal("root");
  assert.equal(Buffer.from(await backend.blobs.get(proposal.changes[0]!.before[0]!.content!)).toString(), settled);
  await backend.publish(await ws.prepareLiveDecisionUndo!("root", review.id));
  assert.equal(await readFile(sourceFile, "utf8"), withEditor.replace("tail", "fresh"));
  const undone = await ws.proposal("root");
  assert.equal(Buffer.from(await backend.blobs.get(undone.changes[0]!.before[0]!.content!)).toString(), original.replace("last", "editor"));
});

for (const point of ["after-publish-exchange", "after-publish-write", "after-progress", "after-stage-rebase"] as const) test(`sparse ${point} refuses a same-byte later save at commit or recovery`, async t => {
  let source: string;
  const f = await workspaceFixture(t, { "file": "old\n" }, { sparseLiveRoots: true, async fault({ point: at }) {
    if (at !== point) return;
    await rename(join(source, "file"), join(source, "installed"));
    await writeFile(join(source, "file"), "agent\n");
    if (at === "after-publish-exchange") throw new Error("interrupted after exchange");
  } });
  source = f.source;
  const { backend } = f;
  const ws = backend.workspace;
  await ws.createRootCopy("root", roots(source), policy(), "live");
  await assert.rejects(staged(backend, "file", "agent\n"), point === "after-publish-exchange" ? /interrupted after exchange/ : /Installed live destination identity changed/);
  const [pending] = await backend.journal.listIncomplete("root");
  assert.equal(pending?.status, "recovery-required");
  const editor = await stat(join(source, "file"), { bigint: true });
  const reopened = await f.open();
  await assert.rejects(reopened.recover("root", pending.id), /Installed live destination identity changed/);
  assert.equal((await stat(join(source, "file"), { bigint: true })).ino, editor.ino);
  assert.equal(await readFile(join(source, "file"), "utf8"), "agent\n");
  assert.deepEqual((await reopened.workspace.proposal("root")).changes, []);
});

test("an unrelated pending journal blocks a sparse exact write without reading other file bodies", async t => {
  const f = await workspaceFixture(t, { "unrelated": "before\n", "target": "target\n" }, { sparseLiveRoots: true, async fault({ point, file: target }) {
    if (point === "after-publish-exchange" && target.path === "unrelated") throw new Error("interrupt unrelated publish");
  } });
  const { backend } = f;
  await backend.workspace.createRootCopy("root", roots(f.source), policy(), "live");
  await assert.rejects(staged(backend, "unrelated", "after\n"), /interrupt unrelated publish/);
  const native = nativeSafety();
  const probes = [t.mock.method(native, "inspect"), t.mock.method(native, "inspectWithSizeDiagnostics")];
  await assert.rejects(staged(backend, "target", "not written\n"), /unresolved live publication blocks sparse writes/);
  assert.ok(probes.every(probe => !probe.mock.calls.some(call => call.arguments[1] === "unrelated" && call.arguments[2])));
  assert.equal(await readFile(join(f.source, "target"), "utf8"), "target\n");
  assert.equal((await backend.journal.listIncomplete("root")).length, 1);
});

test("an unrelated pending journal blocks sparse Reject without reading other file bodies", async t => {
  const f = await workspaceFixture(t, { "unrelated": "before\n", "target": "original\n" }, { sparseLiveRoots: true, async fault({ point, file: target }) {
    if (point === "after-publish-exchange" && target.path === "unrelated") throw new Error("interrupt unrelated publish");
  } });
  const { backend } = f;
  const ws = backend.workspace;
  await ws.createRootCopy("root", roots(f.source), policy(), "live");
  await staged(backend, "target", "agent edit\n");
  const proposal = await ws.proposal("root");
  const reject = await ws.prepareLiveDecision!("root", proposal.revision, [], whole(proposal));
  await assert.rejects(staged(backend, "unrelated", "after\n"), /interrupt unrelated publish/);
  const pending = await backend.journal.listIncomplete("root");
  assert.equal(pending.length, 1);
  const native = nativeSafety();
  const probes = [t.mock.method(native, "inspect"), t.mock.method(native, "inspectWithSizeDiagnostics")];
  await assert.rejects(backend.publish(reject), /recover.*owning session/i);
  assert.ok(probes.every(probe => !probe.mock.calls.some(call => call.arguments[1] === "unrelated" && call.arguments[2])));
  assert.equal(await readFile(join(f.source, "target"), "utf8"), "agent edit\n");
  assert.deepEqual(await backend.journal.listIncomplete("root"), pending);
});

test("sparse first-touch races preserve editor changes without leaving a stale baseline", async t => {
  let source: string;
  let race = true;
  const f = await workspaceFixture(t, { "file": "original\n" }, { sparseLiveRoots: true, async fault({ point }) {
    if (race && point === "after-publish-preflight") { race = false; await writeFile(join(source, "file"), "editor\n"); }
  } });
  source = f.source;
  const { backend } = f;
  const ws = backend.workspace;
  const copy = await ws.createRootCopy("root", roots(source), policy(), "live");
  await assert.rejects(staged(backend, "file", "agent\n"), /changed/);
  assert.equal(await readFile(join(source, "file"), "utf8"), "editor\n");
  assert.deepEqual((await ws.proposal("root")).changes, []);
  assert.deepEqual(await readdir(copy.roots[0]!.stagedDirectory), []);
  assert.deepEqual(await backend.journal.listIncomplete("root"), []);
  await staged(backend, "file", "agent\n");
  const proposal = await ws.proposal("root");
  assert.equal(Buffer.from(await backend.blobs.get(proposal.changes[0]!.before[0]!.content!)).toString(), "editor\n");
  await unlink(join(copy.roots[0]!.stagedDirectory, "file"));
  await assert.rejects(staged(backend, "file", "cannot repair by fallback\n"), /changed outside review/);
  assert.equal(await readFile(join(source, "file"), "utf8"), "agent\n");
});

for (const route of ["write", "reject"] as const) test(`sparse ${route} preserves a same-byte replacement at the exchange boundary`, async t => {
  const original = "original\ncommon 1\ncommon 2\ncommon 3\ncommon 4\nlast\n";
  const f = await workspaceFixture(t, { "dir/victim.txt": original }, { sparseLiveRoots: true });
  const { backend, source } = f;
  const ws = backend.workspace;
  await ws.createRootCopy("root", roots(source), policy(), "live");
  const leaf = join(source, "dir/victim.txt");
  const moved = join(source, "dir/original-inode");
  let outgoing = original;
  if (route === "reject") {
    await staged(backend, "dir/victim.txt", original.replace("original", "agent"));
    outgoing = original.replace("original", "agent").replace("last", "editor save");
    await writeFile(join(source, "dir/editor-temp"), outgoing);
    await rename(join(source, "dir/editor-temp"), leaf);
  }
  const admitted = await stat(leaf, { bigint: true });
  const native = nativeSafety(); const mutate = native.mutate;
  let replacement: bigint | undefined;
  t.mock.method(native, "mutate", (from: number, name: string, to: number, dest: string, exchange: boolean) => {
    if (!replacement && name === "slot" && dest === "victim.txt" && exchange) {
      renameSync(leaf, moved);
      writeFileSync(leaf, outgoing);
      replacement = statSync(leaf, { bigint: true }).ino;
    }
    return mutate(from, name, to, dest, exchange);
  });
  const publish = async () => {
    if (route === "write") return staged(backend, "dir/victim.txt", "agent bytes\n");
    const proposal = await ws.proposal("root");
    const plan = await ws.prepareLiveDecision!("root", proposal.revision, [], whole(proposal));
    assert.equal(Buffer.from(await backend.blobs.get(plan.expected[0]!.content!)).toString(), outgoing);
    return backend.publish(plan);
  };
  await assert.rejects(publish(), AtomicMutationConflictError);
  assert.ok(replacement && replacement !== admitted.ino);
  assert.equal(await readFile(leaf, "utf8"), outgoing);
  assert.equal((await stat(leaf, { bigint: true })).ino, replacement);
  assert.equal((await stat(moved, { bigint: true })).ino, admitted.ino);
  const [pending] = await backend.journal.listIncomplete("root");
  assert.equal(pending?.status, "recovery-required");
  assert.deepEqual(pending.plan.sparseOutgoing?.rows[0]?.identity, { dev: String(admitted.dev), ino: String(admitted.ino) });
  const [recovery] = await backend.recoveryDetails("root", pending.id);
  const manifest = JSON.parse(await readFile(join(recovery!.operationDirectory, "manifest.json"), "utf8"));
  assert.deepEqual(JSON.parse(manifest.signature).expected.identity, pending.plan.sparseOutgoing?.rows[0]?.identity);
  assert.equal(await readFile(join(recovery!.operationDirectory, "restore-0"), "utf8"), outgoing);
  const snapshot = recovery!.retained.find(({ name }) => name === "restore-0")?.image?.content;
  assert.ok(snapshot);
  assert.equal(Buffer.from(await backend.blobs.get(snapshot)).toString(), outgoing);
  const reopened = await f.open();
  await assert.rejects(reopened.recover("root", pending.id), /explicit conflict resolution/);
  assert.equal((await stat(leaf, { bigint: true })).ino, replacement);
  assert.equal(await readFile(leaf, "utf8"), outgoing);
});

test("sparse review and snippet preflight cannot adopt a same-byte inode replacement", async t => {
  const f = await workspaceFixture(t, { "file": "before\n" }, { sparseLiveRoots: true });
  const { backend, source } = f;
  const ws = backend.workspace;
  await ws.createRootCopy("root", roots(source), policy(), "live");
  await staged(backend, "file", "after\n");
  const proposal = await ws.proposal("root");
  const change = proposal.changes[0]!;
  const plan = await ws.prepareLiveDecision!("root", proposal.revision, [], whole(proposal));
  const snapshot = await ws.readLiveHunk!("root", proposal.revision, change.id, change.hunks[0]!.id);
  await writeFile(join(source, "user-temp"), "after\n");
  await rename(join(source, "user-temp"), join(source, "file"));
  await assert.rejects(backend.publish(plan), /no longer matches its preflight/);
  await assert.rejects(ws.prepareLiveHunkEdit!("root", proposal.revision, change.id, change.hunks[0]!.id, snapshot, "snippet\n"), /changed while the editor was open/);
  assert.equal(await readFile(join(source, "file"), "utf8"), "after\n");
  assert.deepEqual(await backend.journal.listIncomplete("root"), []);
});

for (const newer of [false, true]) test(`sparse addition cleanup in a moved parent ${newer ? "preserves a newer save" : "parks only its candidate"}`, async t => {
  const f = await workspaceFixture(t, { "dir/other": "user data\n" }, { sparseLiveRoots: true });
  const { backend, source } = f;
  await backend.workspace.createRootCopy("root", roots(source), policy(), "live");
  const dir = join(source, "dir"); const moved = join(source, "moved");
  const native = nativeSafety(); const mutate = native.mutate;
  let switched = false;
  t.mock.method(native, "mutate", (from: number, name: string, to: number, dest: string, exchange: boolean) => {
    mutate(from, name, to, dest, exchange);
    if (!switched && name === "slot" && dest === "added" && !exchange) {
      switched = true;
      renameSync(dir, moved);
      mkdirSync(dir);
      writeFileSync(join(dir, "added"), "replacement parent bytes\n");
      if (newer) {
        writeFileSync(join(moved, "editor-temp"), "newer editor bytes\n");
        renameSync(join(moved, "editor-temp"), join(moved, "added"));
      }
    }
  });
  await assert.rejects(staged(backend, "dir/added", "agent candidate\n"), AtomicMutationConflictError);
  assert.ok(switched);
  assert.equal(await readFile(join(dir, "added"), "utf8"), "replacement parent bytes\n");
  assert.equal(await readFile(join(moved, "other"), "utf8"), "user data\n");
  if (newer) assert.equal(await readFile(join(moved, "added"), "utf8"), "newer editor bytes\n");
  else await assert.rejects(stat(join(moved, "added")), { code: "ENOENT" });
  const [pending] = await backend.journal.listIncomplete("root");
  assert.equal(pending?.status, "recovery-required");
  assert.ok(pending.plan.sparseOutgoing?.rows[0] && !("identity" in pending.plan.sparseOutgoing.rows[0]));
  const [evidence] = await backend.recoveryDetails("root", pending.id);
  assert.equal(evidence?.retained.some(({ name }) => name === "restore-addition"), !newer);
});

test("sparse ownership persists the parent and cannot review or rewrite identical bytes in a replacement directory", async t => {
  const f = await workspaceFixture(t, { "dir/file": "original\n" }, { sparseLiveRoots: true });
  const ws = f.backend.workspace;
  await ws.createRootCopy("root", roots(f.source), policy(), "live");
  await staged(f.backend, "dir/file", "first agent change\n");
  const first = await ws.proposal("root");
  const rejected = await f.backend.publish(await ws.prepareLiveDecision!("root", first.revision, [], whole(first)));
  await staged(f.backend, "dir/pending", "pending\n");
  await rename(join(f.source, "dir"), join(f.source, "moved"));
  await mkdir(join(f.source, "dir"));
  await writeFile(join(f.source, "dir/file"), "original\n");
  await writeFile(join(f.source, "dir/pending"), "pending\n");
  const reopened = await f.open();
  const review = reopened.workspace;
  const pending = await review.proposal("root");
  await assert.rejects(review.prepareLiveDecision!("root", pending.revision, whole(pending), []), /Owned live parent identity/);
  await assert.rejects(review.prepareLiveDecision!("root", pending.revision, [], whole(pending)), /Owned live parent identity/);
  await assert.rejects(review.prepareLiveDecisionUndo!("root", rejected.id), /Owned live parent identity/);
  await assert.rejects(staged(reopened, "dir/pending", "no replacement\n"), /Owned live parent identity/);
  assert.equal(await readFile(join(f.source, "dir/pending"), "utf8"), "pending\n");
  assert.equal(await readFile(join(f.source, "dir/file"), "utf8"), "original\n");
  assert.equal(await readFile(join(f.source, "moved/pending"), "utf8"), "pending\n");
});

test("sparse recovery refuses identical published bytes in a replacement owned parent", async t => {
  let interrupt = false;
  const f = await workspaceFixture(t, { "dir/file": "original\n" }, { sparseLiveRoots: true, async fault({ point }) {
    if (interrupt && point === "after-publish-exchange") throw new Error("interrupt after exchange");
  } });
  const ws = f.backend.workspace;
  await ws.createRootCopy("root", roots(f.source), policy(), "live");
  await staged(f.backend, "dir/file", "first\n");
  interrupt = true;
  await assert.rejects(staged(f.backend, "dir/file", "interrupted\n"), /interrupt after exchange/);
  const [pending] = await f.backend.journal.listIncomplete("root");
  assert.equal(pending?.status, "recovery-required");
  await rename(join(f.source, "dir"), join(f.source, "moved"));
  await mkdir(join(f.source, "dir"));
  await writeFile(join(f.source, "dir/file"), "interrupted\n");
  const reopened = await f.open();
  await assert.rejects(reopened.recover("root", pending!.id), /Owned live parent identity/);
  assert.equal(await readFile(join(f.source, "dir/file"), "utf8"), "interrupted\n");
  assert.equal((await reopened.journal.listIncomplete("root"))[0]?.status, "recovery-required");
});

for (const sparse of [true, false]) test(`${sparse ? "sparse first-touch" : "legacy dense"} recovery keeps its persisted backing and before-image`, async t => {
  let interrupt = true;
  const settings: Partial<WorkspaceServicesOptions> = { sparseLiveRoots: sparse, async fault({ point }) {
    if (interrupt && point === "after-publish-exchange") { interrupt = false; throw new Error("interrupt after exchange"); }
  } };
  const f = await workspaceFixture(t, { "file": "old\n", "unrelated": "untouched\n" }, settings);
  const copy = await f.backend.workspace.createRootCopy("root", roots(f.source), policy(), "live");
  await assert.rejects(staged(f.backend, "file", "new\n"), /interrupt after exchange/);
  assert.equal(await readFile(join(f.source, "file"), "utf8"), "new\n");
  const [pending] = await f.backend.journal.listIncomplete("root");
  assert.equal(pending?.status, "recovery-required");
  assert.equal(pending.plan.sparseOutgoing?.schemaVersion, sparse ? 1 : undefined);
  const reopened = await createWorkspaceServices({ ...f.options, sparseLiveRoots: !sparse });
  t.after(() => reopened.close());
  assert.equal((await reopened.workspace.currentWorkingCopyMetadata!("root")).liveBacking, sparse ? "sparse-v1" : undefined);
  assert.equal((await reopened.recover("root", pending!.id)).status, "applied");
  const ws = reopened.workspace;
  const proposal = await ws.proposal("root");
  await reopened.publish(await ws.prepareLiveDecision!("root", proposal.revision, [], whole(proposal)));
  assert.equal(await readFile(join(f.source, "file"), "utf8"), "old\n");
  assert.deepEqual((await readdir(copy.roots[0]!.stagedDirectory)).sort(), sparse ? ["file"] : ["file", "unrelated"]);
});

for (const tamper of ["outgoing receipt", "outgoing row", "first-touch receipt", "first-touch flag", "journal version"] as const) test(`sparse recovery refuses a changed or stripped ${tamper}`, async t => {
  const f = await workspaceFixture(t, { "file": "old\n" }, { sparseLiveRoots: true, async fault({ point }) {
    if (point === "after-publish-exchange") throw new Error("interrupt after exchange");
  } });
  const { backend } = f;
  const copy = await backend.workspace.createRootCopy("root", roots(f.source), policy(), "live");
  await assert.rejects(staged(backend, "file", "new\n"), /interrupt after exchange/);
  const [pending] = await backend.journal.listIncomplete("root");
  assert.ok(pending?.plan.sparseOutgoing);
  await backend.close();
  const store = await openAtomicJsonStore<JsonObject>({ projectDirectory: f.project, directory: join(backend.privateDirectory, "workspace"), name: "workspace.json", initialValue: {} });
  try {
    await store.transaction(draft => {
      const entry = (draft.journals as Record<string, JsonObject>)[pending.id]!;
      const { plan } = entry.transaction as { plan: JsonObject };
      if (tamper === "outgoing receipt") delete plan.sparseOutgoing;
      if (tamper === "outgoing row") (plan.sparseOutgoing as { rows: { file: { path: string } }[] }).rows[0]!.file.path = "different";
      if (tamper === "first-touch receipt") delete entry.sparseWrite;
      if (tamper === "first-touch flag") (entry.sparseWrite as { firstTouch: boolean }).firstTouch = false;
      if (tamper === "journal version") delete entry.sparseIntent;
    });
  } finally { await store.close(); }
  if (tamper === "outgoing receipt") {
    const path = join(backend.privateDirectory, "native-operations", `${pending.id}-publish-0`, "manifest.json");
    const manifest = JSON.parse(await readFile(path, "utf8"));
    const signature = JSON.parse(manifest.signature);
    delete signature.expected.identity;
    manifest.signature = JSON.stringify(signature);
    await writeFile(path, JSON.stringify(manifest));
  }
  const reopened = await f.open();
  await assert.rejects(reopened.recover("root", pending.id), /sparse (publication|first-touch|journal)/i);
  assert.equal((await reopened.journal.listIncomplete("root"))[0]?.status, "recovery-required");
  assert.equal(await readFile(join(f.source, "file"), "utf8"), "new\n");
  await assert.rejects(stat(join(copy.roots[0]!.stagedDirectory, "file")), { code: "ENOENT" });
});

async function editSparseJournals(f: { project: string; backend: WorkspaceServices }, edit: (journals: Record<string, JsonObject>) => void) {
  await f.backend.close();
  const store = await openAtomicJsonStore<JsonObject>({ projectDirectory: f.project, directory: join(f.backend.privateDirectory, "workspace"), name: "workspace.json", initialValue: {} });
  try { await store.transaction(draft => edit(draft.journals as Record<string, JsonObject>)); }
  finally { await store.close(); }
}

for (const route of ["apply", "commit", "stale recovery"] as const) for (const stage of ["stageBefore", "stageAfter"] as const) {
  for (const damage of ["path", "count"] as const) test(`sparse ${route} rejects ${stage} ${damage} with recomputed fingerprint`, async t => {
    const f = await workspaceFixture(t, { file: "old\n", other: "unrelated\n" }, { sparseLiveRoots: true });
    const ws = f.backend.workspace;
    const copy = await ws.createRootCopy("root", roots(f.source), policy(), "live");
    await staged(f.backend, "file", "new\n");
    const proposal = await ws.proposal("root");
    const plan = await ws.prepareLiveDecision!("root", proposal.revision, whole(proposal), []);
    const pending = await f.backend.journal.recordPending(plan);
    if (route !== "apply") await ws.applyOrRecover(pending);
    await editSparseJournals(f, journals => {
      const entry = journals[pending.id]!;
      const rows = entry[stage] as { file: { path: string } }[];
      if (damage === "path") rows[0]!.file.path = "other";
      else rows.pop();
      const { baselineRevision, stageBefore, stageAfter, liveParents } = entry;
      entry.sparseIntent = { schemaVersion: 1, fingerprint: hash({ id: pending.id, plan, baselineRevision, stageBefore, stageAfter, liveParents }) };
    });
    if (route === "stale recovery") await writeFile(join(f.source, "file"), "editor save\n");
    const backend = await f.open();
    await assert.rejects(route === "apply" ? backend.workspace.applyOrRecover(pending) : route === "commit" ?
      backend.journal.commitAndUpdateReviewBaseline("root", pending.id, { rebaseStagedDraft: false }) : backend.recover("root", pending.id),
    new RegExp(`Invalid sparse ${stage === "stageBefore" ? "stage-before" : "stage-after"} image receipt`));
    assert.equal((await backend.journal.listIncomplete("root"))[0]?.status, "recovery-required");
    assert.equal(await readFile(join(f.source, "file"), "utf8"), route === "stale recovery" ? "editor save\n" : "new\n");
    assert.equal(await readFile(join(f.source, "other"), "utf8"), "unrelated\n");
    assert.equal(await readFile(join(copy.roots[0]!.stagedDirectory, "file"), "utf8"), "new\n");
    assert.equal((await backend.workspace.proposal("root")).revision, proposal.revision);
  });
}

for (const evidence of ["manifest", "directory"] as const) test(`sparse recovery never rolls back an unrecorded exchange with missing native ${evidence}`, async t => {
  const f = await workspaceFixture(t, { file: "old\n" }, { sparseLiveRoots: true, async fault({ point }) {
    if (point === "after-publish-exchange") throw new Error("interrupt after exchange");
  } });
  const copy = await f.backend.workspace.createRootCopy("root", roots(f.source), policy(), "live");
  await assert.rejects(staged(f.backend, "file", "new\n"), /interrupt after exchange/);
  const [pending] = await f.backend.journal.listIncomplete("root");
  assert.ok(pending);
  assert.deepEqual(pending.appliedPaths, []);
  const receipt = join(f.backend.privateDirectory, "native-operations", `${pending.id}-publish-0`);
  const retained = evidence === "manifest" ? receipt : `${receipt}-retained`;
  if (evidence === "manifest") await unlink(join(receipt, "manifest.json"));
  else await rename(receipt, retained);
  await f.backend.close();
  const reopened = await f.open();
  await assert.rejects(reopened.recover("root", pending.id), evidence === "manifest" ? /manifest is missing.*retain/i : /destination identity changed/i);
  assert.equal((await reopened.journal.listIncomplete("root"))[0]?.status, "recovery-required");
  assert.equal(await readFile(join(f.source, "file"), "utf8"), "new\n");
  assert.equal(await readFile(join(retained, "slot"), "utf8"), "old\n");
  await assert.rejects(stat(join(copy.roots[0]!.stagedDirectory, "file")), { code: "ENOENT" });
});

for (const scenario of ["committed whole Keep", "committed hunk Keep", "corrupt inverse", "stripped versioned Keep", "pending Keep", "pending Keep without outgoing proof", "pending Keep after an editor save"] as const) {
  test(`sparse legacy journal: ${scenario}`, async t => {
    const f = await workspaceFixture(t, { file: "old\nmiddle\nlast\n" }, { sparseLiveRoots: true });
    const ws = f.backend.workspace;
    await ws.createRootCopy("root", roots(f.source), policy(), "live");
    const contents = "new\nmiddle\nLAST\n";
    await staged(f.backend, "file", contents);
    const proposal = await ws.proposal("root");
    const change = proposal.changes[0]!;
    const hunk = scenario === "committed hunk Keep" || scenario === "corrupt inverse";
    const plan = await ws.prepareLiveDecision!("root", proposal.revision,
      hunk ? [{ changeId: change.id, scope: { kind: "hunks", hunkIds: [change.hunks[0]!.id] } }] : whole(proposal), []);
    const pending = scenario.startsWith("pending");
    const entry = pending ? await f.backend.journal.recordPending(plan) : await f.backend.publish(plan);
    if (pending) await ws.applyOrRecover(entry); // Keeps can have recorded checks but no native exchanges.
    assert.match(entry.id, /^journal-v1-/u);
    const id = scenario === "stripped versioned Keep" ? entry.id : entry.id.replace("journal-v1-", "journal-");
    await editSparseJournals(f, journals => {
      const stored = journals[entry.id]!;
      const transaction = stored.transaction as JsonObject;
      const plan = transaction.plan as JsonObject;
      if (!pending || scenario === "pending Keep without outgoing proof") delete plan.sparseOutgoing;
      if (scenario === "corrupt inverse") {
        const images = (plan.liveReview as JsonObject).images as JsonObject;
        (images.inverse as { baseline: { lines: string[] }[] }[])[0]!.baseline[0]!.lines = ["unrelated\n"];
      }
      delete stored.sparseIntent;
      delete journals[entry.id];
      journals[id] = { ...stored, transaction: { ...transaction, id } };
    });
    const editorSave = scenario === "pending Keep after an editor save";
    if (editorSave) await writeFile(join(f.source, "file"), "editor save\n");
    const reopened = await f.open();
    const review = reopened.workspace;
    if (pending) {
      if (scenario !== "pending Keep") {
        await assert.rejects(reopened.recover("root", id), /unversioned sparse journal.*manual reconciliation/i);
        assert.equal((await reopened.journal.listIncomplete("root"))[0]?.status, "recovery-required");
      } else {
        assert.equal((await reopened.recover("root", id)).status, "applied");
        assert.deepEqual((await review.proposal("root")).changes, []);
      }
    } else if (scenario === "corrupt inverse" || scenario === "stripped versioned Keep") {
      await assert.rejects(review.prepareLiveDecisionUndo!("root", id), scenario === "corrupt inverse" ? /unversioned sparse journal.*manual reconciliation/i : /missing versioned sparse journal intent/i);
    } else {
      await reopened.publish(await review.prepareLiveDecisionUndo!("root", id));
      assert.equal((await review.proposal("root")).revision, proposal.revision);
    }
    assert.equal(await readFile(join(f.source, "file"), "utf8"), editorSave ? "editor save\n" : contents);
  });
}

for (const undo of [false, true]) test(`stale metadata-only ${undo ? "Undo Keep" : "Keep"} after progress rolls back without touching the editor save`, async t => {
  let stop = false;
  const { backend, open, source } = await workspaceFixture(t, { file: "old\n", other: "before\n" }, { sparseLiveRoots: true, async fault({ point }) {
    if (stop && point === "after-progress") { stop = false; throw new Error("interrupted metadata-only review"); }
  } });
  const ws = backend.workspace;
  const copy = await ws.createRootCopy("root", roots(source), policy(), "live");
  await staged(backend, "file", "new\n");
  const proposal = await ws.proposal("root");
  const keep = await ws.prepareLiveDecision!("root", proposal.revision, whole(proposal), []);
  const plan = undo ? await ws.prepareLiveDecisionUndo!("root", (await backend.publish(keep)).id) : keep;
  const before = await ws.proposal("root");
  stop = true;
  await assert.rejects(backend.publish(plan), /interrupted metadata-only review/);
  const [pending] = await backend.journal.listIncomplete("root");
  assert.deepEqual(pending?.appliedPaths, [file("file")]);
  await assert.rejects(staged(backend, "other", "blocked\n"), /unresolved live publication/i);
  const leaf = join(source, "file");
  const save = join(source, "editor-tmp");
  await writeFile(save, "new\n"); // Same bytes, different identity.
  await rename(save, leaf);
  const editor = (await stat(leaf, { bigint: true })).ino;
  await backend.close();
  const reopened = await open();
  assert.equal((await reopened.recover("root", pending!.id)).status, "rolled-back");
  assert.deepEqual(await reopened.journal.listIncomplete("root"), []);
  await assert.rejects(reopened.journal.commitAndUpdateReviewBaseline("root", pending!.id, { rebaseStagedDraft: false }), /not pending/i);
  assert.equal((await reopened.workspace.proposal("root")).revision, before.revision);
  assert.equal((await stat(leaf, { bigint: true })).ino, editor);
  assert.equal(await readFile(join(copy.roots[0]!.stagedDirectory, "file"), "utf8"), "new\n");
  await staged(reopened, "other", "unblocked\n");
  assert.equal(await readFile(join(source, "other"), "utf8"), "unblocked\n");
});

test("sparse child snapshot uses only allow-only checkout bytes and keeps the root mirror and baseline untouched", async t => {
  const checks: string[] = [];
  const wholeRead = policy().read;
  const ceiling = { ...policy(), read: [...wholeRead, { rootId: "main", relativePrefix: "outside-ceiling", effect: "deny" as const }] };
  const f = await workspaceFixture(t, {
    "dir/file": "old\n", "dir/backing-denied": Buffer.alloc(65), "dir/logical-denied": Buffer.alloc(65),
    "other/large": Buffer.alloc(65), "outside-ceiling": Buffer.alloc(65), "prompted": Buffer.alloc(65), ".env": "secret",
  }, { sparseLiveRoots: true, maxFileBytes: 64, async authorizeOperation() { assert.fail("Snapshot must not prompt."); },
    async checkPermission({ area, file: target, operation }) {
      if (operation !== "read") return;
      checks.push(`${area}:${target.path}`);
      if ((area === "staged" && target.path === "dir/logical-denied") || (area === "publish" && target.path === "dir/backing-denied")) {
        throw new WorkspacePermissionError("Disallowed by additional restriction.");
      }
    },
  });
  const active = { ...policy(), read: [
    { rootId: "main", relativePrefix: "dir", effect: "allow" as const },
    { rootId: "main", relativePrefix: "outside-ceiling", effect: "allow" as const },
    { rootId: "main", relativePrefix: "prompted", effect: "prompt" as const },
    { rootId: "main", relativePrefix: ".env", effect: "allow" as const },
  ] };
  // Root creation requires attenuation. Later the active rules still cannot exceed the captured ceiling.
  const ws = f.backend.workspace;
  f.policies.set("root", ceiling);
  const copy = await ws.createRootCopy("root", roots(f.source), ceiling, "live");
  f.policies.set("root", { ...active, revision: "scoped" });
  await writeFile(join(f.source, "dir/file"), "checkout v1\n");
  await chmod(join(f.source, "dir/file"), 0o755);
  await writeFile(join(f.source, "dir/untracked"), "untracked\n");
  const stage = copy.roots[0]!.stagedDirectory;
  const before = await ws.proposal("root");
  const base = await ws.snapshotPermittedState("root");
  assert.deepEqual(base.files.map(image => image.file.path), ["dir/file", "dir/untracked"]);
  assert.equal(base.policyRevision, "scoped");
  assert.equal(base.files[0]!.version.kind === "file" && base.files[0]!.version.mode, 0o755);
  assert.equal(Buffer.from(await f.backend.blobs.get(base.files[0]!.content!)).toString(), "checkout v1\n");
  assert.deepEqual(checks, ["staged:dir/backing-denied", "publish:dir/backing-denied", "staged:dir/file", "publish:dir/file",
    "staged:dir/logical-denied", "staged:dir/untracked", "publish:dir/untracked"]);
  await writeFile(join(f.source, "dir/file"), "checkout v2\n");
  await assert.rejects(ws.createChildCopy("forged", { ...base, files: [] }, policy("forged")), /broker snapshot/);
  const sibling1 = await ws.createChildCopy("one", base, policy("one"));
  const reopened = (await f.open()).workspace;
  const sibling2 = await reopened.createChildCopy("two", structuredClone(base), policy("two"));
  for (const child of [sibling1, sibling2]) {
    assert.equal(child.kind, "directory");
    assert.equal(child.reviewMode, undefined);
    assert.equal(await readFile(join(child.roots[0]!.stagedDirectory, "dir/file"), "utf8"), "checkout v1\n");
  }
  assert.notEqual(sibling1.id, sibling2.id);
  assert.deepEqual((await reopened.diffFromBase("two", base)).changes, []);
  await staged(f.backend, "dir/file", "child changed\n", "one");
  await assert.rejects(ws.preparePublish("one", "unused", [], "child-merge"), /remain staged/);
  assert.deepEqual(await readdir(stage), []);
  assert.deepEqual(await ws.proposal("root"), before);
  assert.equal(await readFile(join(f.source, "dir/file"), "utf8"), "checkout v2\n");
});

test("child diffs require the exact sparse parent snapshot after reopen; legacy staged recovery stays usable", async t => {
  let interrupt = true;
  const f = await workspaceFixture(t, { file: "older checkout\n" }, { sparseLiveRoots: true, async fault({ point }) {
    if (interrupt && point === "after-publish-write") { interrupt = false; throw new Error("interrupt staged rejection"); }
  } });
  const ws = f.backend.workspace;
  await ws.createRootCopy("root", roots(f.source), policy(), "live");
  const older = await ws.snapshotPermittedState("root");
  await writeFile(join(f.source, "file"), "exact checkout\n");
  const base = await ws.snapshotPermittedState("root");
  const other = await ws.snapshotPermittedState("root");
  assert.notEqual(other.id, base.id);
  assert.equal(other.revision, base.revision);
  assert.deepEqual(other.files, base.files);
  const child = await ws.createChildCopy("child", base, policy("child"));
  const followUp = await ws.snapshotPermittedState("child");
  await f.backend.close();

  const reopened = await f.open();
  await assert.rejects(reopened.workspace.diffFromBase("child", older), /not the copy's permitted base/);
  await assert.rejects(reopened.workspace.diffFromBase("child", other), /not the copy's permitted base/);
  await staged(reopened, "file", "child edit\n", "child");
  assert.equal((await reopened.workspace.diffFromBase("child", base)).changes.length, 1);
  assert.equal((await reopened.workspace.diffFromBase("child", followUp)).changes.length, 1);
  const proposal = await reopened.workspace.proposal("child");
  const reject = await reopened.workspace.prepareReject!("child", proposal.revision, whole(proposal));
  await assert.rejects(reopened.publish(reject), /interrupt staged rejection/);
  const [pending] = await reopened.journal.listIncomplete("child");
  assert.ok(pending);
  await reopened.close();

  const store = await openAtomicJsonStore<JsonObject>({ projectDirectory: f.project, directory: join(reopened.privateDirectory, "workspace"), name: "workspace.json", initialValue: {} });
  try {
    await store.transaction(draft => {
      const copies = draft.copies as Record<string, JsonObject>;
      assert.equal(copies[child.id]?.parentSnapshotId, base.id);
      delete copies[child.id]!.parentSnapshotId;
    });
  } finally { await store.close(); }
  const legacy = await f.open();
  await assert.rejects(legacy.workspace.diffFromBase("child", base), /not the copy's permitted base/);
  assert.equal((await legacy.recover("child", pending.id)).status, "applied");
  assert.deepEqual((await legacy.workspace.diffFromBase("child", followUp)).changes, []);
  assert.deepEqual((await legacy.workspace.proposal("child")).changes, []);
});

test("sparse snapshot bounds oversized checkout capture and rejects strict worktree before child staging", async t => {
  const f = await workspaceFixture(t, { keep: "small\n", huge: Buffer.alloc(65) }, { sparseLiveRoots: true, maxFileBytes: 64 });
  const ws = f.backend.workspace;
  const copy = await ws.createRootCopy("root", roots(f.source), policy(), "live");
  const stage = copy.roots[0]!.stagedDirectory;
  assert.equal((await ws.readAllowedFile("root", file("keep"), { maxBytes: 32 })).text, "small\n");
  const metadata = join(f.backend.privateDirectory, "workspace", "workspace.json");
  const before = await readFile(metadata, "utf8");
  await assert.rejects(ws.snapshotPermittedState("root"), /Child snapshot exceeds its byte budget limit.*Narrow the parent profile/);
  assert.equal(await readFile(metadata, "utf8"), before);
  await unlink(join(f.source, "huge"));
  const base = await ws.snapshotPermittedState("root");
  const copies = dirname(dirname(stage));
  const beforeCopies = await readdir(copies);
  await assert.rejects(ws.createChildCopy("strict", base, policy("strict"), { requireDetachedGit: true }), /committed Git checkout/);
  assert.deepEqual(await readdir(copies), beforeCopies);
  assert.deepEqual(await readdir(stage), []);
  f.policies.set("root", { ...policy(), revision: "changed" });
  await assert.rejects(ws.createChildCopy("stale", base, policy("stale")), /parent read policy changed/);
  assert.deepEqual(await readdir(copies), beforeCopies);
});

for (const fence of ["cancel", "policy", "root", "in-place edit"] as const) test(`sparse child snapshot fences ${fence} during capture`, async t => {
  const abort = new AbortController();
  let during: (() => void | Promise<void>) | undefined;
  const f = await workspaceFixture(t, { a: "first\n", b: "second\n" }, { sparseLiveRoots: true,
    async checkPermission({ area, operation, file }) { if (area === "publish" && operation === "read" && file.path === "b") await during?.(); },
  });
  const ws = f.backend.workspace;
  const copy = await ws.createRootCopy("root", roots(f.source), policy(), "live");
  const metadata = join(f.backend.privateDirectory, "workspace", "workspace.json");
  const before = await readFile(metadata, "utf8");
  during = async () => {
    if (fence === "cancel") abort.abort();
    if (fence === "policy") f.policies.set("root", { ...policy(), revision: "changed", read: [] });
    if (fence === "in-place edit") await writeFile(join(f.source, "a"), "other\n");
    if (fence === "root") { await rename(f.source, `${f.source}-prior`); await mkdir(f.source); }
  };
  await assert.rejects(ws.snapshotPermittedState("root", { signal: abort.signal }), fence === "cancel" ? { name: "AbortError" } : /policy changed|directory identity|checkout changed/i);
  assert.equal(await readFile(metadata, "utf8"), before);
  assert.deepEqual(await readdir(copy.roots[0]!.stagedDirectory), []);
});

test("sparse opt-in does not change staged roots or their staged children", async t => {
  const f = await workspaceFixture(t, { "file": "staged\n" }, { sparseLiveRoots: true });
  const copy = await f.create();
  const ws = f.backend.workspace;
  assert.equal(copy.liveBacking, undefined);
  const snapshot = await ws.snapshotPermittedState("root");
  const child = await ws.createChildCopy("child", snapshot, policy("child"));
  assert.equal(child.liveBacking, undefined);
  assert.equal(await readFile(join(child.roots[0]!.stagedDirectory, "file"), "utf8"), "staged\n");
});
