import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import type { TestContext } from "node:test";
import { createEventChannel } from "../../core/events.ts";
import { revalidateAuthorization } from "../../core/execution/registry.ts";
import type { HarnessEvents } from "../../core/runtime/index.ts";
import type { AuthorizedOperation, OperationRequest, PolicySnapshot, RootRule, ToolProfile } from "../../core/policy/index.ts";
import { createPolicyService } from "../../core/policy/service.ts";
import type { ConcretePolicyService } from "../../core/policy/service.ts";
import { createApprovalService, openMetadataStore } from "../../core/sessions/service.ts";
import type { PendingApproval } from "../../core/sessions/index.ts";
import type { FileImage } from "../../core/workspace/index.ts";
import { createWorkspaceServices } from "../../core/workspace/service.ts";
import { nativeSafety } from "../../native/index.ts";
import { file, policy as basePolicy, workspaceFixture } from "./workspace-fixtures.ts";

const allow: readonly RootRule[] = [{ rootId: "main", relativePrefix: "", effect: "allow" }];
const prompt: readonly RootRule[] = [{ rootId: "main", relativePrefix: "", effect: "prompt" }];
const tools = ["read", "write", "edit", "list", "search"];

async function fixture(t: TestContext, initialRead = allow, initialWrite = allow, maxFileBytes?: number) {
  let policy: ConcretePolicyService;
  let targetResolutions = 0;
  let directAuthorizations = 0;
  let closePolicy: (() => Promise<void>) | undefined;
  t.after(() => closePolicy?.());
  const f = await workspaceFixture(t, { "a.txt": "alpha\n", "b.txt": "beta\n", "nested/c.txt": "charlie\n", "blocked.txt": "blocked\n" }, {

    ...(maxFileBytes === undefined ? {} : { maxFileBytes }),
    policyResolver: (id) => policy.effective(id),
    revalidateAuthorization: (auth) => policy.revalidate(auth),
    authorizeOperation: (request, cancellation) => { directAuthorizations++; return policy.authorize(request, cancellation); },
  });
  const events = createEventChannel<HarnessEvents>();
  const store = await openMetadataStore({ projectDirectory: f.project, privateStoreDirectory: join(f.project, ".harness", "policy") });
  const approvals = createApprovalService({ store, events, authorizeActor: async (id) => id === "operator", currentPolicyRevision: async (id) => (await policy.effective(id)).revision });
  policy = createPolicyService({ store, approvals, events, protectedNames: [".private"], resolveTarget: (request, snapshot) => { targetResolutions++; return f.backend.workspace.resolveTarget(request, snapshot); } });
  const ceiling: PolicySnapshot = { ...basePolicy(), toolIds: tools, read: allow, write: allow, command: "deny" };
  const install = async (read = initialRead, write = initialWrite) => {
    const selected: ToolProfile = { schemaVersion: 1, id: "profile", name: "Profile", tools, read, write, command: "deny", commandNetwork: "off" };
    const snapshot = await policy.resolve({ agentId: "root", selected, workspace: ceiling });
    await policy.install("root", snapshot);
    return snapshot;
  };
  const snapshot = await install();
  const copy = await f.backend.workspace.createRootCopy("root", [{ id: "main", workspaceId: "workspace", publishDirectory: f.source, publishTargetId: "files" }], snapshot);
  let approvalCount = 0;
  events.source.subscribe("approval.requested", () => { approvalCount++; });
  const approve = async <T>(action: () => Promise<T>): Promise<T> => {
    const pending = new Promise<PendingApproval>((resolve) => { const unsubscribe = events.source.subscribe("approval.requested", (value) => { unsubscribe(); resolve(value); }); });
    const result = action();
    const item = await pending;
    await approvals.resolve("operator", item.id, item.binding, "approve");
    return result;
  };
  const request = (operation: OperationRequest["operation"], path: string, parameters: OperationRequest["parameters"] = { maxBytes: 100 }): OperationRequest => ({
    id: randomUUID(), agentId: "root", operation, toolId: operation, target: { kind: "file", file: file(path), copyId: copy.id, area: "staged" }, parameters,
  });
  const image = async (path: string, body: string): Promise<FileImage> => {
    const content = await f.backend.blobs.put(body);
    return { file: file(path), content, version: { kind: "file", mode: 0o644, sha256: content.sha256, sizeBytes: content.sizeBytes } };
  };
  closePolicy = async () => { await approvals.close(); await store.close(); };
  return { ...f, policy, copy, install, approve, request, image, get approvalCount() { return approvalCount; }, get directAuthorizations() { return directAuthorizations; }, get targetResolutions() { return targetResolutions; } };
}

test("workspace independently requires the original approval proof when its persisted read ceiling prompts", { timeout: 10000 }, async (t) => {
  const f = await fixture(t, prompt); // The copy retains this prompt ceiling.
  await writeFile(join(f.copy.roots[0]!.stagedDirectory, "a.txt"), "alpha\\n");
  await f.install(allow);
  const unapproved = await f.policy.authorize(f.request("read", "a.txt"));
  assert.equal(unapproved.approvalId, undefined);
  await assert.rejects(f.backend.workspace.readAllowedFile("root", file("a.txt"), { maxBytes: 100, authorization: unapproved }), /permission denied/);

  await f.install(prompt);
  const approved = await f.approve(() => f.policy.authorize(f.request("read", "a.txt")));
  assert.ok(approved.approvalId);
  const result = await f.backend.workspace.readAllowedFile("root", file("a.txt"), { maxBytes: 100, authorization: approved });
  assert.equal(result.text, "alpha\\n");
  assert.equal(f.approvalCount, 1);
});

test("workspace prompt: an original consumed read grant executes once without another approval", { timeout: 10000 }, async (t) => {
  const f = await fixture(t); await f.install(prompt);
  const auth = await f.approve(() => f.policy.authorize(f.request("read", "a.txt")));
  assert.ok(auth.approvalId);
  const result = await f.backend.workspace.readAllowedFile("root", file("a.txt"), { maxBytes: 100, authorization: auth });
  assert.equal(result.text, "alpha\n"); assert.equal(f.approvalCount, 1); assert.equal(f.directAuthorizations, 0);
  await assert.rejects(f.backend.workspace.readAllowedFile("root", file("a.txt"), { maxBytes: 100, authorization: auth }), /already been executed/);
  await f.policy.revalidate(auth); // Post-tool checks remain valid; only workspace execution is consumed.
});

test("workspace prompt: direct attachment reads use the central authorizer exactly once", { timeout: 10000 }, async (t) => {
  const f = await fixture(t); await f.install(prompt);
  const result = await f.approve(() => f.backend.workspace.readAllowedFile("root", file("a.txt"), { maxBytes: 100 }));
  assert.equal(result.text, "alpha\n"); assert.equal(f.approvalCount, 1); assert.equal(f.directAuthorizations, 1);
  await f.install([{ rootId: "main", relativePrefix: "", effect: "deny" }]);
  await assert.rejects(f.backend.workspace.readAllowedFile("root", file("a.txt"), { maxBytes: 100 }), /permission denied/);
  assert.equal(f.approvalCount, 1); assert.equal(f.directAuthorizations, 1);
});

test("workspace authorization: cloned, forged, stale and widened read proofs fail closed", { timeout: 10000 }, async (t) => {
  const f = await fixture(t); await f.install(prompt);
  const auth = await f.approve(() => f.policy.authorize(f.request("read", "a.txt", { maxBytes: 5, startLine: 1, endLine: 1 })));
  await assert.rejects(f.backend.workspace.readAllowedFile("root", file("a.txt"), { maxBytes: 5, range: { startLine: 1, endLine: 1 }, authorization: structuredClone(auth) }), /not issued/);
  const forged: AuthorizedOperation = { ...auth, approvalId: "invented" };
  await assert.rejects(f.backend.workspace.readAllowedFile("root", file("a.txt"), { maxBytes: 5, authorization: forged }), /not issued/);
  await assert.rejects(f.backend.workspace.readAllowedFile("root", file("b.txt"), { maxBytes: 5, authorization: auth }), /exact target/);
  await assert.rejects(f.backend.workspace.readAllowedFile("root", file("a.txt"), { maxBytes: 6, range: { startLine: 1, endLine: 1 }, authorization: auth }), /widen/);
  const range = await f.approve(() => f.policy.authorize(f.request("read", "a.txt", { maxBytes: 100, startLine: 1, endLine: 1 })));
  await assert.rejects(f.backend.workspace.readAllowedFile("root", file("a.txt"), { maxBytes: 100, authorization: range }), /widen/);
  const stale = await f.approve(() => f.policy.authorize(f.request("read", "b.txt")));
  await f.install(prompt);
  await assert.rejects(f.backend.workspace.readAllowedFile("root", file("b.txt"), { maxBytes: 100, authorization: stale }), /stale/);
});

function assertUndetailedSizeError(error: Error): true {
  assert.equal(error.message, "Read limit exceeded: File too large");
  assert.ok("code" in error && error.code === "EFBIG");
  assert.ok(!("actualBytes" in error) && !("cause" in error));
  return true;
}

test("workspace authorization: denied and approval-required probes do not disclose oversized file details", async (t) => {
  const f = await fixture(t, allow, allow, 16);
  const leaf = "a.txt"; const directory = f.copy.roots[0]!.stagedDirectory;
  await writeFile(join(directory, leaf), Buffer.alloc(83));
  await f.install([{ rootId: "main", relativePrefix: "", effect: "deny" }]);
  const beforeDenied = f.targetResolutions;
  await assert.rejects(f.policy.authorize(f.request("read", leaf)), /outside the permitted scope/);
  assert.equal(f.targetResolutions, beforeDenied, "lexically denied reads never resolve or size the target");

  await f.install([{ rootId: "main", relativePrefix: "", effect: "prompt" }]);
  await assert.rejects(f.policy.authorize(f.request("read", leaf)), assertUndetailedSizeError);
  assert.ok(f.targetResolutions > beforeDenied, "prompted reads still resolve for the existing approval binding");
  await writeFile(join(directory, "cert.p12"), Buffer.alloc(83));
  await assert.rejects(f.policy.authorize(f.request("read", "cert.p12")), { message: "Invalid or protected target path." });
  assert.equal(f.approvalCount, 0);
});

test("workspace authorization: a stale proof cannot reveal the size of a now-denied file", async (t) => {
  const f = await fixture(t, allow, allow, 16);
  const authorization = await f.policy.authorize(f.request("read", "a.txt"));
  await f.install([{ rootId: "main", relativePrefix: "", effect: "deny" }]);
  await writeFile(join(f.copy.roots[0]!.stagedDirectory, "a.txt"), Buffer.alloc(83));
  await assert.rejects(f.policy.revalidate(authorization), { message: "Authorization is stale." });
  // The execution gateway also resolves directly, outside the concrete policy service.
  await assert.rejects(revalidateAuthorization(f.policy, f.backend.workspace, authorization), assertUndetailedSizeError);
});

test("workspace authorization: concurrent execution of one proof has only one winner", async (t) => {
  const f = await fixture(t);
  const auth = await f.policy.authorize(f.request("read", "a.txt"));
  const results = await Promise.allSettled([0, 1].map(() => f.backend.workspace.readAllowedFile("root", file("a.txt"), { maxBytes: 100, authorization: auth })));
  assert.equal(results.filter((result) => result.status === "fulfilled").length, 1);
  assert.equal(results.filter((result) => result.status === "rejected").length, 1);
});

test("workspace authorization: reopening a backend handle cannot replay an original issued proof", async (t) => {
  const f = await fixture(t);
  const auth = await f.policy.authorize(f.request("read", "a.txt"));
  await f.backend.workspace.readAllowedFile("root", file("a.txt"), { maxBytes: 100, authorization: auth });
  const reopened = await f.open();
  await assert.rejects(reopened.workspace.readAllowedFile("root", file("a.txt"), { maxBytes: 100, authorization: auth }), /already been executed/);
});

test("workspace prompt write: consumed authorization binds bytes/mode/target and cannot replay", { timeout: 10000 }, async (t) => {
  const f = await fixture(t); await f.install(allow, prompt);
  const auth = await f.approve(() => f.policy.authorize(f.request("write", "a.txt", { content: "approved\n" })));
  await f.backend.workspace.writeStaged(auth, await f.image("a.txt", "approved\n"));
  assert.equal(await readFile(join(f.copy.roots[0]!.stagedDirectory, "a.txt"), "utf8"), "approved\n");
  assert.equal(f.approvalCount, 1);
  await assert.rejects(f.backend.workspace.writeStaged(auth, await f.image("a.txt", "replay\n")), /Stale|already been executed/);
  const other = await f.approve(() => f.policy.authorize(f.request("write", "b.txt", { content: "approved\n" })));
  await assert.rejects(f.backend.workspace.writeStaged(other, await f.image("a.txt", "approved\n")), /wrong operation or target/);
  await assert.rejects(f.backend.workspace.writeStaged(other, await f.image("b.txt", "UNAPPROVED\n")), /differs from authorized/);
  assert.equal(await readFile(join(f.copy.roots[0]!.stagedDirectory, "b.txt"), "utf8"), "beta\n");
  const modeAuth = await f.approve(() => f.policy.authorize(f.request("write", "b.txt", { content: "approved\n" })));
  const image = await f.image("b.txt", "approved\n");
  await assert.rejects(f.backend.workspace.writeStaged(modeAuth, { ...image, version: { ...image.version, kind: "file", mode: 0o666 } as typeof image.version }), /differs from authorized/);
});

test("workspace prompt list: exact directory proof exposes metadata only and cannot cross nested prompt/deny or another root", { timeout: 10000 }, async (t) => {
  const f = await fixture(t);
  await f.install([...prompt, { rootId: "main", relativePrefix: "nested", effect: "prompt" }, { rootId: "main", relativePrefix: "blocked.txt", effect: "deny" }]);
  const auth = await f.approve(() => f.policy.authorize(f.request("list", "")));
  const native = nativeSafety(); const original = native.inspect; let bodyReads = 0;
  t.mock.method(native, "inspect", (fd: number, leaf: string, body: boolean, maximum: number) => { if (["a.txt", "b.txt", "c.txt", "blocked.txt"].includes(leaf) && body) bodyReads++; return original(fd, leaf, body, maximum); });
  const listed = await f.backend.workspace.listReadableFiles("root", f.copy.id, { authorization: auth });
  assert.deepEqual(listed.map((item) => item.file.path), ["a.txt", "b.txt"]); assert.equal(bodyReads, 0); assert.equal(f.approvalCount, 1);
  await assert.rejects(f.backend.workspace.readAllowedFile("root", file("a.txt"), { maxBytes: 100, authorization: auth }), /operation or exact target/);
  await assert.rejects(f.backend.workspace.listReadableFiles("root", f.copy.id, { authorization: auth }), /already been executed/);
  const nested = await f.approve(() => f.policy.authorize(f.request("list", "nested")));
  assert.deepEqual((await f.backend.workspace.listReadableFiles("root", f.copy.id, { authorization: nested })).map((item) => item.file.path), ["nested/c.txt"]);
  const exact = await f.approve(() => f.policy.authorize(f.request("list", "a.txt")));
  assert.deepEqual((await f.backend.workspace.listReadableFiles("root", f.copy.id, { authorization: exact })).map((item) => item.file.path), ["a.txt"]);
  assert.equal(bodyReads, 0);
});

test("workspace prompt search: root traversal proof cannot read children; original exact per-file proof can", { timeout: 10000 }, async (t) => {
  const f = await fixture(t); await f.install(prompt);
  const root = await f.approve(() => f.policy.authorize(f.request("search", "", { query: "alpha", maxBytes: 100 })));
  await assert.rejects(f.backend.workspace.readAllowedFile("root", file("a.txt"), { maxBytes: 100, authorization: root }), /exact target/);
  assert.equal((await f.backend.workspace.listReadableFiles("root", f.copy.id, { authorization: root })).length, 4);
  const exact = await f.approve(() => f.policy.authorize(f.request("search", "a.txt", { query: "alpha", maxBytes: 100 })));
  assert.equal((await f.backend.workspace.readAllowedFile("root", file("a.txt"), { maxBytes: 100, authorization: exact })).text, "alpha\n");
  assert.equal(f.approvalCount, 2);
});

test("workspace authority: genuine current proofs never override the persisted creation ceiling or protected paths", async (t) => {
  const bounded = [...allow, { rootId: "main", relativePrefix: "blocked.txt", effect: "deny" as const }];
  const f = await fixture(t, bounded, bounded); await f.install(allow, allow);
  const auth = await f.policy.authorize(f.request("write", "blocked.txt", { content: "not allowed" }));
  await assert.rejects(f.backend.workspace.writeStaged(auth, await f.image("blocked.txt", "not allowed")), /permission denied/);
  await assert.rejects(f.backend.workspace.readAllowedFile("root", file("blocked.txt"), { maxBytes: 100 }), /permission denied/);
  for (const path of [".docker/config.json", ".azure/msal_token_cache.bin", "nested/cert.p12", "nested/cert.pfx"]) {
    await assert.rejects(f.backend.workspace.resolveTarget(f.request("read", path), await f.policy.effective("root")), /protected/);
  }
  assert.equal(f.approvalCount, 0);
});

test("workspace authorization: no verifier means no supplied proof can execute, even with allow rules", async (t) => {
  const f = await workspaceFixture(t, { "a.txt": "alpha\n" });
  const { revalidateAuthorization: _verifier, ...options } = f.options;
  const backend = await createWorkspaceServices(options); t.after(() => backend.close());
  const copy = await f.create(); const request: OperationRequest = { id: "forged", agentId: "root", operation: "read", toolId: "read", target: { kind: "file", file: file("a.txt"), copyId: copy.id, area: "staged" }, parameters: {} };
  const target = await f.backend.workspace.resolveTarget(request, basePolicy());
  await assert.rejects(backend.workspace.readAllowedFile("root", file("a.txt"), { maxBytes: 100, authorization: { request, target, policyRevision: basePolicy().revision, approvalId: "forged" } }), /verifier is unavailable/);
});

test("workspace allowOnly: allow reads, prompt/deny/protected and tightened policy fail without approval or grants", { timeout: 10000 }, async (t) => {
  const f = await fixture(t);
  const read = (path: string) => f.backend.workspace.readAllowedFile("root", file(path), { maxBytes: 100, allowOnly: true });
  assert.equal((await read("a.txt")).text, "alpha\n");
  await f.install(prompt);
  await assert.rejects(read("a.txt"), /not allowed without approval/);
  await f.install([{ rootId: "main", relativePrefix: "", effect: "allow" }, { rootId: "main", relativePrefix: "blocked.txt", effect: "deny" }]);
  await assert.rejects(read("blocked.txt"), /not allowed without approval/);
  await assert.rejects(read(".git/config"), /protected/);
  assert.equal(f.approvalCount, 0); assert.equal(f.directAuthorizations, 0);
  const auth = await f.approve(async () => { await f.install(prompt); return f.policy.authorize(f.request("read", "a.txt")); });
  await assert.rejects(f.backend.workspace.readAllowedFile("root", file("a.txt"), { maxBytes: 100, allowOnly: true, authorization: auth }), /cannot use an authorization/);
  await f.backend.workspace.readAllowedFile("root", file("a.txt"), { maxBytes: 100, authorization: auth }); // The rejected call did not consume it.
  await assert.rejects(f.backend.workspace.readAllowedFile("root", file("a.txt"), { maxBytes: 100, allowOnly: "yes" as never }), /Invalid allowOnly/);
});

test("workspace allowOnly: an allow→prompt change during the read rejects the result", { timeout: 10000 }, async (t) => {
  const f = await fixture(t);
  const original = f.backend.workspace.readAllowedFile;
  let tightened = false;
  const blobs = f.backend.blobs; const put = blobs.put.bind(blobs);
  t.mock.method(blobs, "put", async (...args: Parameters<typeof put>) => { if (!tightened) { tightened = true; await f.install(prompt); } return put(...args); });
  await assert.rejects(original("root", file("a.txt"), { maxBytes: 100, allowOnly: true }), /policy changed/);
  assert.ok(tightened); assert.equal(f.approvalCount, 0); assert.equal(f.directAuthorizations, 0);
});
