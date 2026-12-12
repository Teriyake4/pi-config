import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import type { TestContext } from "node:test";
import { createEventChannel } from "../../core/events.ts";
import { createKeyedLock } from "../../core/locks.ts";
import type { TransactionalStore } from "../../core/store/index.ts";
import type { JsonObject } from "../../core/types.ts";
import type { HarnessEvents } from "../../core/runtime/index.ts";
import type { OperationRequest, PolicySnapshot, ResolvedTarget, ToolProfile } from "../../core/policy/index.ts";
import { createPolicyService, installedPolicyRevision } from "../../core/policy/service.ts";
import type { ConcretePolicyService } from "../../core/policy/service.ts";
import { intersectRules, isPolicyAttenuated, protectedPath, ruleEffect } from "../../core/policy/rules.ts";
import { isProtectedPath } from "../../core/policy/protected.ts";
import { describeApprovalRequest } from "../../core/policy/description.ts";
import { createApprovalService, openMetadataStore } from "../../core/sessions/service.ts";
import type { PendingApproval } from "../../core/sessions/index.ts";
import { createWorkspaceServices } from "../../core/workspace/service.ts";

const project = fileURLToPath(new URL("../../", import.meta.url));
const scope = [{ rootId: "files", relativePrefix: "", effect: "allow" as const }];
const profile: ToolProfile = { schemaVersion: 1, id: "write", name: "Write", tools: ["read", "write", "bash", "thread", "list", "publish"], read: scope, write: scope, command: "allow", commandNetwork: "approved" };
function workspace(agentId = "root"): PolicySnapshot {
  return { schemaVersion: 1, agentId, revision: "workspace", profileId: "workspace", toolIds: profile.tools, read: scope, write: scope, command: "allow", commandNetwork: "approved" };
}
function request(id = "request", path = "src/main.ts", agentId = "root"): OperationRequest {
  return { id, agentId, operation: "write", toolId: "write", target: { kind: "file", file: { workspaceId: "workspace", rootId: "files", path }, copyId: `${agentId}-copy`, area: "staged" }, parameters: { text: "new", options: { mode: "replace" } } };
}
function canonical(input: OperationRequest, version = "v1"): ResolvedTarget {
  return { reference: input.target, fingerprint: version, canonicalPaths: input.target.kind === "thread" ? [] : [`/stage/${input.target.kind === "file" ? input.target.file.path : input.target.cwd.path}`] };
}
function gate() {
  let open!: () => void;
  const promise = new Promise<void>(resolve => { open = resolve; });
  return { promise, open };
}
function memoryStore(): TransactionalStore<JsonObject> {
  const lock = createKeyedLock();
  let value: JsonObject = {};
  let revision = 0;
  return {
    async read() { return { schemaVersion: 1, revision, value: structuredClone(value) }; },
    async transaction(update) {
      return lock.withLock("metadata", async () => {
        const draft = structuredClone(value);
        const result = await update(draft);
        value = draft;
        revision++;
        return { result, snapshot: { schemaVersion: 1 as const, revision, value: structuredClone(value) } };
      });
    },
    async close() {},
  };
}

async function fixture(t: TestContext) {
  await mkdir(join(project, ".test-tmp"), { recursive: true });
  const directory = await mkdtemp(join(project, ".test-tmp/policy-service-"));
  let store = await openMetadataStore({ projectDirectory: project, privateStoreDirectory: directory });
  const events = createEventChannel<HarnessEvents>();
  const observerErrors: unknown[] = [];
  let version = "v1";
  let policy: ConcretePolicyService;
  const makeApprovals = () => createApprovalService({ store, events, authorizeActor: async (actor) => actor === "root", currentPolicyRevision: async (id) => (await policy.effective(id)).revision });
  let approvals = makeApprovals();
  const makePolicy = () => createPolicyService({ store, approvals, events, onObserverError: (error) => observerErrors.push(error), resolveTarget: async (input) => canonical(input, version) });
  policy = makePolicy();
  const install = async (selected = profile, agentId = "root", ceiling?: PolicySnapshot, permissions = workspace(agentId)) => {
    const snapshot = await policy.resolve({ agentId, selected, workspace: permissions, ...(ceiling ? { parentCeiling: ceiling } : {}) });
    await policy.install(agentId, snapshot);
    return snapshot;
  };
  const nextApproval = () => new Promise<PendingApproval>((resolve) => {
    const unsubscribe = events.source.subscribe("approval.requested", (pending) => { unsubscribe(); resolve(pending); });
  });
  const grantFor = async (operation: OperationRequest) => {
    const snapshot = await policy.effective(operation.agentId);
    const target = canonical(operation, version);
    const binding = policy.bindApproval(operation, target, snapshot);
    const next = nextApproval();
    const pendingGrant = approvals.request(binding, "approve write");
    const pending = await next;
    await approvals.resolve("root", pending.id, pending.binding, "approve");
    return { grant: await pendingGrant, target, snapshot, pending };
  };
  t.after(async () => { await approvals.close(); await store.close(); await rm(directory, { recursive: true, force: true }); });
  return {
    directory, events, observerErrors, install, nextApproval, grantFor,
    get store() { return store; }, get policy() { return policy; }, get approvals() { return approvals; },
    setVersion(next: string) { version = next; },
    async restart() {
      // All mutations have completed: dropping the old objects models broker metadata reopening.
      await store.close();
      store = await openMetadataStore({ projectDirectory: project, privateStoreDirectory: directory });
      approvals = makeApprovals();
      policy = makePolicy();
      await approvals.recoverAfterRestart();
    },
  };
}

test("protected paths: centralized component and credential-location rules apply at any depth and with either separator", () => {
  const protectedResources = [
    ".git/config", ".harness/session-policy.json", ".harness-native/state", ".harness-native-probe/state", ".harness-write-temporary", "node_modules/package/index.js", ".DS_Store",
    ".ssh/id_rsa", ".aws/config", ".gnupg/private-keys-v1.d/key", ".kube/config", ".password-store/password.gpg",
    ".env", ".env.local", ".netrc", ".npmrc", ".pypirc", ".git-credentials", ".boto", ".s3cfg", ".pgpass", ".my.cnf", ".vault-token",
    "auth.json", "credentials", "credentials.json", "credentials.csv", "credentials.json.bak", "auth.json.backup",
    "keys/id_dsa", "keys/id_ed25519.pub", "keys/client.pem", "keys/client.key", "keys/client.p12", "keys/client.pfx", "keys/client.key.bak", "keys/client.pfx.backup",
    ".docker/config.json", ".docker/config.json.bak", ".azure/msal_token_cache.json", ".azure/msal_token_cache.bin", ".azure/accessTokens.json",
    ".config/gcloud/application_default_credentials.json", ".config/gcloud/credentials.db", ".config/gcloud/access_tokens.db", ".config/gcloud/legacy_credentials/account/token",
    ".config/gh/hosts.yml", ".config/rclone/rclone.conf", ".config/sops/age/keys.txt", ".config/age/keys.txt", ".config/pip/pip.conf",
    ".terraform.d/credentials.tfrc.json", ".local/share/keyrings/login.keyring", "Library/Keychains/login.keychain-db", "AppData/Roaming/gcloud/credentials.db",
  ];
  for (const prefix of ["", "nested/project/", "/home/user/", "~/", "C:/Users/user/"]) for (const resource of protectedResources) {
    const path = `${prefix}${resource}`;
    assert.equal(isProtectedPath(path), true, path);
    assert.equal(isProtectedPath(path.toUpperCase()), true, path);
    assert.equal(isProtectedPath(path.replaceAll("/", "\\")), true, path);
    assert.equal(protectedPath(path), true, "policy wrapper must use the shared protection rules");
  }
  assert.equal(isProtectedPath(".docker/./config.json"), true);
  assert.equal(protectedPath("nested/custom-private/file", ["custom-private"]), true);
  assert.equal(isProtectedPath("nested/custom-private/file"), false, "custom store names remain an explicit broker setting");
});

test("protected paths: source names and unrelated configuration are not broadly classified as credentials", () => {
  const readable = [
    "", "src/config.json", "config.json", "src/auth.ts", "src/credentials.ts", "src/credentials.test.ts", "src/credentials.json.ts", "docs/credentials.md",
    "src/key.ts", "src/private-key-parser.ts", "src/secret-manager.ts", "src/env.ts", "certificates.pem.ts", "pfx-reader.ts", "monkey.ts",
    ".gitignore", ".gitattributes", ".github/workflows/test.yml", ".ssh-config.ts", ".docker/Dockerfile", ".docker/daemon.json", ".docker/configuration.json",
    ".azure/config", ".azure/config.json", ".config/tool/config.json", ".config/gh/config.yml", "src/docker/config.json", "src/azure/msal_token_cache_handler.ts",
  ];
  for (const prefix of ["", "nested/project/", "/home/user/", "~/", "C:/Users/user/"]) for (const resource of readable) {
    assert.equal(isProtectedPath(`${prefix}${resource}`), false, `${prefix}${resource}`);
  }
});

test("policy: new credential exclusions deny reads, listings, staging writes and publication on every root", async () => {
  const store = memoryStore();
  const installed = workspace();
  const approvals = createApprovalService({ store, authorizeActor: async () => false, currentPolicyRevision: async () => installed.revision });
  const f = { policy: createPolicyService({ store, approvals, resolveTarget: async (input) => canonical(input) }) };
  const additional = { rootId: "additional", relativePrefix: "", effect: "allow" as const };
  const snapshot = { ...installed, read: [...installed.read, additional], write: [...installed.write, additional] };
  for (const rootId of ["files", "additional"]) for (const path of [".docker/config.json", ".azure/msal_token_cache.json", ".config/gcloud/credentials.db", "keys/client.p12", "keys/client.pfx"]) {
    for (const operation of ["read", "list", "write", "publish"] as const) {
      const input: OperationRequest = { id: `${rootId}:${operation}:${path}`, agentId: "root", operation, toolId: operation,
        target: { kind: "file", file: { workspaceId: "workspace", rootId, path }, copyId: "root-copy", area: operation === "publish" ? "publish" : "staged" }, parameters: {} };
      const decision = await f.policy.evaluate(input, canonical(input), snapshot);
      assert.equal(decision.outcome, "deny");
      if (decision.outcome === "deny") assert.match(decision.reason, /protected/i);
    }
  }
  // A root can itself be a credential directory: protect its resolved source/destination identity too.
  const innocent = { ...request("root-inside-docker", "config.json"), operation: "read" as const, toolId: "read" };
  assert.equal((await f.policy.evaluate(innocent, { ...canonical(innocent), canonicalPaths: ["/home/user/.docker/config.json"] }, installed)).outcome, "deny");
});

test("protected paths: verified private staging prefixes stay usable without exempting protected resource content", async () => {
  const store = memoryStore();
  const snapshot = workspace();
  const approvals = createApprovalService({ store, authorizeActor: async () => false, currentPolicyRevision: async () => snapshot.revision });
  let resolved: ResolvedTarget = canonical(request());
  const policy = createPolicyService({ store, approvals, resolveTarget: async () => resolved });
  for (const storage of [".harness", ".harness-native", ".harness-native-probe"]) {
    const operation = request(`staged:${storage}`);
    resolved = { reference: operation.target, fingerprint: "verified-copy", canonicalPaths: [`/project/${storage}/workspace/copies/root-copy/root/src/main.ts`] };
    assert.equal((await policy.evaluate(operation, resolved, snapshot)).outcome, "allow");
    assert.equal((await policy.evaluate(operation, { ...resolved, canonicalPaths: [`/project/${storage}/session-policy.json`] }, snapshot)).outcome, "deny");
    const resource = request(`protected:${storage}`, ".docker/config.json");
    const credential = { reference: resource.target, fingerprint: "credential", canonicalPaths: [`/project/${storage}/workspace/copies/root-copy/root/.docker/config.json`] };
    assert.equal((await policy.evaluate(resource, credential, snapshot)).outcome, "deny");
  }
});

test("policy: prefix intersections preserve nested exceptions, prompt severity and component boundaries", () => {
  const selected = [{ rootId: "files", relativePrefix: "src", effect: "allow" as const }, { rootId: "files", relativePrefix: "src/private", effect: "deny" as const }];
  const inherited = [{ rootId: "files", relativePrefix: "", effect: "allow" as const }, { rootId: "files", relativePrefix: "src/review", effect: "prompt" as const }];
  const result = intersectRules(selected, inherited);
  assert.equal(ruleEffect(result, "files", "src/file.ts"), "allow");
  assert.equal(ruleEffect(result, "files", "src/review/file.ts"), "prompt");
  assert.equal(ruleEffect(result, "files", "src/private/file.ts"), "deny");
  assert.equal(ruleEffect(result, "files", "src-other/file.ts"), "deny");
  assert.equal(ruleEffect(result, "other-root", "src/file.ts"), "deny");
  assert.equal(ruleEffect(intersectRules(selected, []), "files", "src/file.ts"), "deny");
});

test("policy: inherited ceilings survive profile switching, omitted ceilings and durable restart", async (t) => {
  const f = await fixture(t);
  const ceiling: PolicySnapshot = { ...workspace("parent"), revision: "inherited", toolIds: ["read", "write"], write: [{ rootId: "files", relativePrefix: "src", effect: "prompt" }], command: "deny", commandNetwork: "off" };
  const initial = await f.install(profile, "root", ceiling);
  assert.deepEqual(initial.toolIds, ["read", "write"]);
  assert.equal(initial.command, "deny");
  assert.equal(initial.commandNetwork, "off");
  assert.equal((await f.policy.evaluate(request(), canonical(request()), initial)).outcome, "prompt");
  await f.install({ ...profile, id: "minimal", tools: [], read: [], write: [] });
  await f.restart();
  const changed = await f.install(profile);
  assert.equal(changed.parentCeilingRevision, "inherited");
  assert.ok(isPolicyAttenuated(changed, ceiling));
  const widenedParent = { ...workspace("parent"), revision: "wider" };
  assert.ok(isPolicyAttenuated(await f.install(profile, "root", widenedParent), ceiling));
  const outside = request("outside", "other/file.ts");
  assert.equal((await f.policy.evaluate(outside, canonical(outside), changed)).outcome, "deny");
});

test("policy: true workspace ceiling is independent of selected profile and install rejects forged/stale candidates", async (t) => {
  const f = await fixture(t);
  const policy = createPolicyService({ store: f.store, approvals: f.approvals, resolveTarget: async (input) => canonical(input), workspacePolicyFor: async (id) => workspace(id) });
  const minimal = await policy.resolve({ agentId: "root", selected: { ...profile, id: "minimal", tools: [], read: [], write: [] }, workspace: workspace() });
  await policy.install("root", minimal);
  const wide = await policy.resolve({ agentId: "root", selected: profile, workspace: minimal });
  assert.deepEqual(wide.toolIds, profile.tools);
  await assert.rejects(policy.install("root", { ...wide, command: "deny" }), /fresh policy/);
  const stale = await policy.resolve({ agentId: "root", selected: profile, workspace: workspace() });
  await policy.install("root", wide);
  await assert.rejects(policy.install("root", stale), /fresh policy/);
  await assert.rejects(policy.install("root", workspace()), /fresh policy/);
});

test("policy: protected names, canonical symlink destinations, malformed paths and target kinds fail closed", async (t) => {
  const f = await fixture(t);
  const snapshot = await f.install();
  for (const path of [".git/config", ".env.local", "nested/auth.json", "nested/.ssh/id", "secret.pem", "../escape", "src/../escape", "a\\b", "/absolute", "a//b", "a\u0000b"]) {
    const operation = request(path, path);
    assert.equal((await f.policy.evaluate(operation, canonical(operation), snapshot)).outcome, "deny", path);
  }
  const operation = request();
  assert.equal((await f.policy.evaluate(operation, { ...canonical(operation), canonicalPaths: ["/user/.aws/credentials"] }, snapshot)).outcome, "deny");
  assert.equal((await f.policy.evaluate({ ...operation, toolId: "unknown" }, canonical(operation), snapshot)).outcome, "deny");
  assert.equal((await f.policy.evaluate({ ...operation, operation: "command" }, canonical(operation), snapshot)).outcome, "deny");
  const command: OperationRequest = { ...operation, operation: "command-network", toolId: "bash", target: { kind: "command", copyId: "root-copy", cwd: { workspaceId: "workspace", rootId: "files", path: "" } } };
  assert.equal((await f.policy.evaluate(command, canonical(command), { ...snapshot, commandNetwork: "off" })).outcome, "deny");
  const thread: OperationRequest = { ...operation, operation: "thread-read", toolId: "thread", target: { kind: "thread", sourceAgentId: "child" } };
  assert.equal((await f.policy.evaluate(thread, canonical(thread), snapshot)).outcome, "deny");
  await assert.rejects(f.policy.evaluate(operation, { ...canonical(operation), reference: thread.target }, snapshot), /different agent or unresolved target/);
});

test("policy: real private staged copies and child-merge destinations are allowed without exposing private resources", async (t) => {
  const f = await fixture(t);
  const source = join(f.directory, "project");
  await mkdir(join(source, "src"), { recursive: true });
  await writeFile(join(source, "src/main.ts"), "export const value = 1;\n");
  let policy: ConcretePolicyService;
  const backend = await createWorkspaceServices({ projectDirectory: source, policyResolver: async (id) => policy.effective(id) });
  t.after(() => backend.close());
  policy = createPolicyService({ store: f.store, approvals: f.approvals, resolveTarget: (operation, snapshot) => backend.workspace.resolveTarget(operation, snapshot) });
  const rootPolicy = await policy.resolve({ agentId: "root", selected: profile, workspace: workspace() });
  await policy.install("root", rootPolicy);
  const rootCopy = await backend.workspace.createRootCopy("root", [{ id: "files", workspaceId: "workspace", publishDirectory: source, publishTargetId: "source" }], rootPolicy);
  const rootRequest = request("staged-root");
  assert.equal(rootRequest.target.kind, "file");
  if (rootRequest.target.kind !== "file") throw new Error("file request required");
  const staged: OperationRequest = { ...rootRequest, operation: "read", toolId: "read", target: { ...rootRequest.target, copyId: rootCopy.id } };
  const target = await backend.workspace.resolveTarget(staged, rootPolicy);
  assert.ok(target.canonicalPaths[0]!.includes("/.harness/workspace/copies/"));
  assert.equal((await policy.evaluate(staged, target, rootPolicy)).outcome, "allow");
  await policy.revalidate(await policy.authorize(staged));
  const command: OperationRequest = { ...staged, id: "staged-command", operation: "command", toolId: "bash", target: { kind: "command", copyId: rootCopy.id, cwd: { workspaceId: "workspace", rootId: "files", path: "" } } };
  const cwd = await backend.workspace.resolveTarget(command, rootPolicy);
  assert.equal((await policy.evaluate(command, cwd, rootPolicy)).outcome, "allow");
  const childPolicy = await policy.resolve({ agentId: "child", selected: profile, workspace: workspace("child"), parentCeiling: rootPolicy });
  await policy.install("child", childPolicy);
  const childCopy = await backend.workspace.createChildCopy("child", await backend.workspace.snapshotPermittedState("root"), childPolicy);
  const childRequest = request("child-merge", "src/main.ts", "child");
  if (childRequest.target.kind !== "file") throw new Error("file request required");
  const childWrite: OperationRequest = { ...childRequest, target: { ...childRequest.target, copyId: childCopy.id } };
  assert.equal((await policy.authorize(childWrite)).request.agentId, "child");
  const publish: OperationRequest = { ...childWrite, id: "merge-into-parent", operation: "publish", toolId: "publish", target: { ...childRequest.target, copyId: childCopy.id, area: "publish" } };
  const destination = await backend.workspace.resolveTarget(publish, childPolicy);
  assert.equal(destination.canonicalPaths[0], target.canonicalPaths[0], "child publication goes to its parent's staged copy");
  assert.equal((await policy.evaluate(publish, destination, childPolicy)).outcome, "allow");
  await policy.authorize(publish);
  for (const path of [join(source, ".harness/session-policy.json"), join(source, ".harness/workspace/workspace.json"), target.canonicalPaths[0]!.replace(rootCopy.id, "unowned-copy"), join(source, ".harness/workspace/copies-other/file.ts")]) {
    assert.equal((await policy.evaluate(staged, { ...target, canonicalPaths: [path] }, rootPolicy)).outcome, "deny", path);
  }
  const forgedMerge = { ...destination, canonicalPaths: [destination.canonicalPaths[0]!.replace(rootCopy.id, "unowned-parent")] };
  assert.equal((await policy.evaluate(publish, forgedMerge, childPolicy)).outcome, "deny");
  const rootPublish: OperationRequest = { ...publish, agentId: "root", target: { ...childRequest.target, copyId: rootCopy.id, area: "publish" } };
  const rootDestination = await backend.workspace.resolveTarget(rootPublish, rootPolicy);
  assert.equal(rootDestination.canonicalPaths[0], join(source, "src/main.ts"));
  assert.equal((await policy.evaluate(rootPublish, rootDestination, rootPolicy)).outcome, "allow");
  assert.equal((await policy.evaluate(rootPublish, { ...rootDestination, canonicalPaths: target.canonicalPaths }, rootPolicy)).outcome, "deny", "a root publisher cannot redirect to staging");
  for (const path of [".harness/session-policy.json", ".git/config", ".env.local", "secrets/private.pem"]) {
    const protectedRequest: OperationRequest = { ...staged, target: { ...rootRequest.target, copyId: rootCopy.id, file: { ...rootRequest.target.file, path } } };
    assert.equal((await policy.evaluate(protectedRequest, { ...target, reference: protectedRequest.target, canonicalPaths: [join(cwd.canonicalPaths[0]!, path)] }, rootPolicy)).outcome, "deny", path);
  }
});

test("policy: custom private staging prefixes remain bounded to trusted resource identities", async (t) => {
  const f = await fixture(t);
  const snapshot = await f.install();
  const operation = request("custom-store");
  const resolved: ResolvedTarget = { reference: operation.target, fingerprint: "trusted-copy", canonicalPaths: [join(f.directory, "private-store/workspace/copies/root-copy/root/src/main.ts")] };
  const policy = createPolicyService({ store: f.store, approvals: f.approvals, protectedNames: ["private-store"], resolveTarget: async () => resolved });
  assert.equal((await policy.evaluate(operation, resolved, snapshot)).outcome, "allow");
  for (const path of [join(f.directory, "private-store/session-policy.json"), resolved.canonicalPaths[0]!.replace("src/main.ts", ".env.local"), resolved.canonicalPaths[0]!.replace("src/main.ts", "../root/src/main.ts")]) {
    assert.equal((await policy.evaluate(operation, { ...resolved, canonicalPaths: [path] }, snapshot)).outcome, "deny");
  }
});

test("policy: revision admission waits for an in-progress install on the same broker lock", { timeout: 5000 }, async () => {
  const writing = gate(), release = gate();
  let holdInstall = false;
  const backing = memoryStore();
  const store: TransactionalStore<JsonObject> = { ...backing, async transaction(update) {
    if (holdInstall) { holdInstall = false; writing.open(); await release.promise; }
    return backing.transaction(update);
  } };
  const approvals = createApprovalService({ store, authorizeActor: async () => false, currentPolicyRevision: async id => (await policy.effective(id)).revision });
  const policy = createPolicyService({ store, approvals, resolveTarget: async input => canonical(input) });
  const initial = await policy.resolve({ agentId: "root", workspace: workspace(), selected: profile });
  await policy.install("root", initial);
  const replacement = await policy.resolve({ agentId: "root", workspace: workspace(), selected: { ...profile, write: [] } });
  holdInstall = true;
  const install = policy.install("root", replacement);
  let admitted = 0;
  try {
    await writing.promise;
    assert.equal((await policy.effective("root")).revision, initial.revision);
    const rejected = assert.rejects(policy.withCurrentRevisions([initial], () => { admitted++; }), /policy revision changed before admission/);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(admitted, 0, "an admission must not pass while the earlier install owns the broker lock");
    release.open();
    await Promise.all([install, rejected]);
    assert.equal(admitted, 0);
    await policy.withCurrentRevisions([replacement], () => { admitted++; });
    assert.equal(admitted, 1);
  } finally { release.open(); await install; await approvals.close(); }
});

test("approvals: actor authorization, expected binding and independent originating-agent routing", async (t) => {
  const f = await fixture(t);
  await f.install({ ...profile, write: [{ ...scope[0]!, effect: "prompt" }] }, "worker");
  const operation = request("worker-request", "src/work.ts", "worker");
  const next = f.nextApproval();
  const authorization = f.policy.authorize(operation);
  const pending = await next;
  assert.equal(pending.binding.agentId, "worker");
  assert.equal((await f.approvals.pendingFor("worker")).length, 1);
  assert.equal((await f.approvals.pendingFor("root")).length, 0);
  await assert.rejects(f.approvals.resolve("worker", pending.id, pending.binding, "approve"), /Actor/);
  await assert.rejects(f.approvals.resolve("root", pending.id, { ...pending.binding, requestId: "other" }, "approve"), /binding/);
  const resolutions = await Promise.allSettled([
    f.approvals.resolve("root", pending.id, pending.binding, "approve"),
    f.approvals.resolve("root", pending.id, pending.binding, "approve"),
  ]);
  assert.equal(resolutions.filter((result) => result.status === "fulfilled").length, 1);
  assert.equal((await authorization).approvalId, pending.id);
  assert.deepEqual(await f.approvals.pendingFor(), []);
});

test("approvals: cancellation before decision admission preserves the pending request", { timeout: 5000 }, async (t) => {
  for (const phase of ["actor check", "policy check", "transaction", "service close"] as const) await t.test(phase, async () => {
    const entered = gate(), release = gate();
    let decisionPending = false;
    const pauseAt = async (current: string) => {
      if (!decisionPending || current !== (phase === "service close" ? "transaction" : phase)) return;
      decisionPending = false;
      entered.open(); await release.promise;
    };
    const backing = memoryStore();
    const store: TransactionalStore<JsonObject> = { ...backing, transaction(update) {
      return backing.transaction(async draft => { await pauseAt("transaction"); return update(draft); });
    } };
    const events = createEventChannel<HarnessEvents>();
    const approvals = createApprovalService({ store, events,
      async authorizeActor(actor) { await pauseAt("actor check"); return actor === "root"; },
      async currentPolicyRevision() { await pauseAt("policy check"); return snapshot.revision; },
    });
    const snapshot = workspace();
    const operation = request("approval-dialog");
    const binding = createPolicyService({ store, approvals, resolveTarget: async () => canonical(operation) }).bindApproval(operation, canonical(operation), snapshot);
    const requested = new Promise<PendingApproval>(resolve => events.source.subscribe("approval.requested", resolve));
    const resolved: string[] = [];
    events.source.subscribe("approval.resolved", event => resolved.push(event.outcome));
    const grant = approvals.request(binding, "pending dialog");
    const pending = await requested;
    const before = await store.read();
    const dialog = new AbortController();
    decisionPending = true;
    const decision = approvals.resolve("root", pending.id, pending.binding, phase === "transaction" ? "deny" : "approve", { signal: dialog.signal });
    const rejected = assert.rejects(decision, phase === "service close" ? /service is closed/ : { name: "AbortError" });
    await entered.promise;
    if (phase === "service close") {
      const denied = assert.rejects(grant, /cancelled/);
      const closing = approvals.close();
      release.open();
      await Promise.all([rejected, denied, closing]);
      assert.deepEqual(resolved, ["cancelled"]);
    } else {
      dialog.abort();
      release.open();
      await rejected;
      assert.deepEqual(await store.read(), before);
      assert.deepEqual(await approvals.pendingFor("root"), [pending]);
      assert.deepEqual(resolved, []);
      assert.equal((await approvals.resolve("root", pending.id, pending.binding, "approve")).outcome, "approved");
      assert.equal((await grant).id, pending.id);
      await approvals.close();
    }
  });
});

test("approvals: the locked decision checks the installed policy before pending approvals are invalidated", { timeout: 5000 }, async () => {
  const decisionWaiting = gate(), allowDecision = gate(), policyInstalled = gate(), allowInvalidation = gate();
  let pauseDecision = false;
  const backing = memoryStore();
  const store: TransactionalStore<JsonObject> = { ...backing, async transaction(update) {
    if (pauseDecision) { pauseDecision = false; decisionWaiting.open(); await allowDecision.promise; }
    return backing.transaction(update);
  } };
  const events = createEventChannel<HarnessEvents>();
  const operation = request("revision-race");
  const approvals = createApprovalService({ store, events, authorizeActor: async () => true,
    currentPolicyRevision: async id => (await policy.effective(id)).revision, policyRevisionIn: installedPolicyRevision });
  const policy = createPolicyService({ store, approvals, resolveTarget: async () => canonical(operation) });
  const initial = await policy.resolve({ agentId: "root", workspace: workspace(), selected: profile });
  await policy.install("root", initial);
  const replacement = await policy.resolve({ agentId: "root", workspace: workspace(), selected: { ...profile, write: [] } });
  const requested = new Promise<PendingApproval>(resolve => events.source.subscribe("approval.requested", resolve));
  const binding = policy.bindApproval(operation, canonical(operation), initial);
  const grant = approvals.request(binding, "policy race");
  const denied = assert.rejects(grant, /stale/);
  const pending = await requested;
  const recheck = approvals.recheckPendingFor;
  approvals.recheckPendingFor = async (...args) => { policyInstalled.open(); await allowInvalidation.promise; await recheck(...args); };
  pauseDecision = true;
  const decision = approvals.resolve("root", pending.id, pending.binding, "approve");
  await decisionWaiting.promise;
  const install = policy.install("root", replacement);
  try {
    await policyInstalled.promise;
    assert.deepEqual(await approvals.pendingFor(), [pending]);
    allowDecision.open();
    const [result] = await Promise.all([decision, denied]);
    assert.equal(result.outcome, "stale");
  } finally { allowDecision.open(); allowInvalidation.open(); await install; await approvals.close(); }
});

test("approvals: stored descriptions show the bound command, identity, network, mounts and revision without environment secrets", async (t) => {
  const store = memoryStore();
  const events = createEventChannel<HarnessEvents>();
  let policy: ConcretePolicyService;
  const approvals = createApprovalService({ store, events, authorizeActor: async (actor) => actor === "root", currentPolicyRevision: async (id) => (await policy.effective(id)).revision });
  policy = createPolicyService({ store, approvals, resolveTarget: async (input) => canonical(input) });
  const f = { policy, approvals, nextApproval: () => new Promise<PendingApproval>((resolve) => {
    const unsubscribe = events.source.subscribe("approval.requested", (pending) => { unsubscribe(); resolve(pending); });
  }) };
  t.after(() => approvals.close());
  const snapshot = await policy.resolve({ agentId: "worker", selected: { ...profile, command: "prompt" }, workspace: workspace("worker") });
  await policy.install("worker", snapshot);
  const command = "printf '%s\\n' 'secret-like command argument stays visible'; npm test";
  const operation: OperationRequest = {
    id: "inspect-command", agentId: "worker", operation: "command-network", toolId: "bash",
    target: { kind: "command", copyId: "worker-copy", cwd: { workspaceId: "workspace", rootId: "files", path: "src" } },
    parameters: { command, network: "approved", timeoutMs: 60000, maxOutputBytes: 4096,
      scope: { cwd: "/workspace/files/src", mounts: [{ hostPath: "/stage/worker", guestPath: "/workspace/files", writable: true }],
        env: { OPENAI_API_KEY: "test-only-model-key", PATH: "/usr/bin", CUSTOM: "test-only-arbitrary-env-value" } },
      headers: { Authorization: "Bearer test-only-header-value" }, nested: { client_secret: "test-only-client-secret", apiKey: "test-only-direct-key" } },
  };
  const next = f.nextApproval();
  const authorization = f.policy.authorize(operation);
  const rejection = assert.rejects(authorization, /denied|cancelled/);
  const pending = await next;
  assert.match(pending.description.split("\n")[0]!, /command-network.*worker.*bash/);
  const details = JSON.parse(pending.description.slice(pending.description.indexOf("\n") + 1));
  assert.equal(details.parameters.command, command);
  assert.equal(details.agentId, operation.agentId);
  assert.equal(details.operation, operation.operation);
  assert.equal(details.toolId, operation.toolId);
  assert.deepEqual(details.target, operation.target);
  assert.equal(details.parameters.network, "approved");
  assert.equal(details.commandNetwork, "approved");
  assert.equal(details.policyRevision, snapshot.revision);
  assert.deepEqual(details.parameters.scope.mounts, [{ hostPath: "/stage/worker", guestPath: "/workspace/files", writable: true }]);
  assert.deepEqual(details.parameters.scope.env, { OPENAI_API_KEY: "[REDACTED]", PATH: "[REDACTED]", CUSTOM: "[REDACTED]" });
  assert.deepEqual(details.parameters.nested, { client_secret: "[REDACTED]", apiKey: "[REDACTED]" });
  assert.deepEqual(details.binding, pending.binding);
  assert.deepEqual(pending.binding, f.policy.bindApproval(operation, canonical(operation), snapshot));
  assert.equal((await f.approvals.pendingFor("worker"))[0]!.description, pending.description);
  const document = JSON.stringify((await store.read()).value);
  for (const secret of ["test-only-model-key", "test-only-arbitrary-env-value", "test-only-header-value", "test-only-client-secret", "test-only-direct-key"]) {
    assert.ok(!pending.description.includes(secret), secret);
    assert.ok(!document.includes(secret), `description must not persist ${secret}`);
  }
  await f.approvals.resolve("root", pending.id, pending.binding, "deny");
  await rejection;
});

test("approval descriptions: include exact execution scope and full binding while redacting environment and credential fields", () => {
  const operation: OperationRequest = { ...request("review-command"), operation: "command-network", toolId: "bash",
    target: { kind: "command", copyId: "root-copy", cwd: { workspaceId: "workspace", rootId: "files", path: "src" } },
    parameters: { command: "printf '%s' 'token-like literal'; npm test", network: "approved", timeoutMs: 1000,
      scope: { cwd: "/workspace/src", mounts: [{ hostPath: "/stage/src", guestPath: "/workspace/src", writable: true }], env: { API_KEY: "fake-api-key", CUSTOM: "fake-unnamed-secret" } },
      nested: [{ refreshToken: "fake-refresh-token", maxTokens: 100 }], headers: { Authorization: "fake-authorization" } } };
  const snapshot = workspace();
  const resolved = canonical(operation);
  const description = describeApprovalRequest(operation, resolved, snapshot, "Review execution scope");
  const details = JSON.parse(description.slice(description.indexOf("\n") + 1));
  assert.equal(details.parameters.command, operation.parameters.command);
  assert.deepEqual(details.target, operation.target);
  assert.equal(details.policyRevision, snapshot.revision);
  assert.equal(details.parameters.network, "approved");
  assert.deepEqual(details.parameters.scope.mounts, [{ hostPath: "/stage/src", guestPath: "/workspace/src", writable: true }]);
  assert.deepEqual(details.parameters.scope.env, { API_KEY: "[REDACTED]", CUSTOM: "[REDACTED]" });
  assert.deepEqual(details.parameters.nested, [{ refreshToken: "[REDACTED]", maxTokens: 100 }]);
  assert.equal(details.parameters.headers.Authorization, "[REDACTED]");
  assert.equal(details.binding.agentId, operation.agentId);
  assert.equal(details.binding.requestId, operation.id);
  assert.equal(details.binding.policyRevision, snapshot.revision);
  assert.equal(details.binding.targetFingerprint, resolved.fingerprint);
  for (const secret of ["fake-api-key", "fake-unnamed-secret", "fake-refresh-token", "fake-authorization"]) assert.ok(!description.includes(secret));
  const commandScope = operation.parameters.scope as JsonObject;
  const environment = commandScope.env as JsonObject;
  const changed = describeApprovalRequest({ ...operation, parameters: { ...operation.parameters, scope: { ...commandScope, env: { ...environment, API_KEY: "different-key" } } } }, resolved, snapshot, "Review execution scope");
  const changedDetails = JSON.parse(changed.slice(changed.indexOf("\n") + 1));
  assert.deepEqual(changedDetails.parameters, details.parameters, "changing one secret produces the same redacted display parameters");
  assert.notEqual(changedDetails.binding.operationFingerprint, details.binding.operationFingerprint, "redaction must not weaken the bound parameters");
});

test("approval descriptions: escape terminal/bidi controls without changing the reviewed command or its binding", () => {
  const operation = { ...request("request\u202e"), toolId: "write\u001b[2J", parameters: { command: "printf '\u001b\u202e'", token: "test-only-token", maxTokens: 100 } };
  const snapshot = workspace();
  const description = describeApprovalRequest(operation, canonical(operation), snapshot, "reason\u001b[2J\u202e");
  assert.doesNotMatch(description, /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/u);
  const details = JSON.parse(description.slice(description.indexOf("\n") + 1));
  assert.equal(details.parameters.command, operation.parameters.command);
  assert.equal(details.parameters.token, "[REDACTED]");
  assert.equal(details.parameters.maxTokens, 100);
  assert.equal(details.binding.requestId, operation.id);
  assert.equal(details.toolId, operation.toolId);
});

test("approvals: denial, cancellation, policy refresh and restart close durable pending requests", async (t) => {
  const f = await fixture(t);
  await f.install({ ...profile, write: [{ ...scope[0]!, effect: "prompt" }] });
  for (const action of ["deny", "cancel", "refresh", "restart"] as const) {
    const next = f.nextApproval();
    const controller = new AbortController();
    const pendingOperation = f.policy.authorize(request(action), { signal: controller.signal });
    const rejection = assert.rejects(pendingOperation, action === "cancel" ? /cancelled|aborted/ : action === "refresh" ? /stale/ : action === "restart" ? /cancelled/ : /denied/);
    const pending = await next;
    if (action === "deny") await f.approvals.resolve("root", pending.id, pending.binding, "deny");
    if (action === "cancel") controller.abort();
    if (action === "refresh") await f.install({ ...profile, write: [{ ...scope[0]!, effect: "prompt" }] });
    if (action === "restart") await f.approvals.recoverAfterRestart();
    await rejection;
    assert.deepEqual(await f.approvals.pendingFor(), []);
    await assert.rejects(f.approvals.resolve("root", pending.id, pending.binding, "approve"), /no longer pending/);
  }
});

test("policy: approval re-resolves canonical identity/version and rejects mutations before execution", async (t) => {
  const f = await fixture(t);
  await f.install({ ...profile, write: [{ ...scope[0]!, effect: "prompt" }] });
  const next = f.nextApproval();
  const input = request();
  const authorization = f.policy.authorize(input);
  const rejection = assert.rejects(authorization, /stale|changed/);
  const pending = await next;
  f.setVersion("symlink-or-file-changed");
  await f.approvals.resolve("root", pending.id, pending.binding, "approve");
  await rejection;
  const allowedPolicy = await f.install();
  const allowed = await f.policy.authorize(request("allowed"));
  assert.ok(Object.isFrozen(allowed.request.parameters));
  await f.policy.revalidate(allowed);
  f.setVersion("again");
  await assert.rejects(f.policy.revalidate(allowed), /stale/);
  await assert.rejects(f.policy.revalidate({ ...allowed }), /not issued/);
  assert.equal(allowed.policyRevision, allowedPolicy.revision);
});

test("grants: durable single consumption rejects forgery, changed arguments, replay and refresh", async (t) => {
  const f = await fixture(t);
  await f.install({ ...profile, write: [{ ...scope[0]!, effect: "prompt" }] });
  const operation = request();
  const { grant, target, snapshot } = await f.grantFor(operation);
  await assert.rejects(f.policy.consumeApprovalOrReject({ ...grant, approvedAt: "forged" }, operation, target, snapshot), /invalid/);
  await assert.rejects(f.policy.consumeApprovalOrReject(grant, { ...operation, parameters: { text: "changed" } }, target, snapshot), /stale/);
  const results = await Promise.allSettled([
    f.policy.consumeApprovalOrReject(grant, operation, target, snapshot),
    f.policy.consumeApprovalOrReject(grant, operation, target, snapshot),
  ]);
  assert.equal(results.filter((result) => result.status === "fulfilled").length, 1);
  const unused = await f.grantFor(request("unused"));
  await f.restart();
  assert.equal((await f.policy.effective("root")).revision, snapshot.revision);
  await assert.rejects(f.policy.consumeApprovalOrReject(grant, operation, target, snapshot), /consumed/);
  await assert.rejects(f.policy.consumeApprovalOrReject(unused.grant, request("unused"), unused.target, snapshot), /cancelled/);
  const saved = JSON.parse(await readFile(join(f.directory, "session-policy.json"), "utf8")) as { value: { approvals: { rows: { status: string }[] } } };
  assert.deepEqual(saved.value.approvals.rows.map((row) => row.status), ["consumed", "cancelled"]);
  assert.equal((await stat(f.directory)).mode & 0o077, 0);
  assert.equal((await stat(join(f.directory, "session-policy.json"))).mode & 0o077, 0);
});

test("approvals: cancellation racing approval burns no execution permission and closes the unused grant", async (t) => {
  const f = await fixture(t);
  await f.install({ ...profile, write: [{ ...scope[0]!, effect: "prompt" }] });
  const controller = new AbortController();
  f.events.source.subscribe("approval.resolved", (resolution) => { if (resolution.outcome === "approved") controller.abort(); });
  const next = f.nextApproval();
  const authorization = f.policy.authorize(request("racing-cancel"), { signal: controller.signal });
  const rejection = assert.rejects(authorization, /aborted|cancelled/);
  const pending = await next;
  await f.approvals.resolve("root", pending.id, pending.binding, "approve");
  await rejection;
  const saved = (await f.store.read()).value.approvals as { rows: { status: string }[] };
  assert.equal(saved.rows[0]!.status, "cancelled");
});

test("grants: installed revisions invalidate approved-but-unused grants before consumption", async (t) => {
  const f = await fixture(t);
  const prompt = { ...profile, write: [{ ...scope[0]!, effect: "prompt" as const }] };
  await f.install(prompt);
  const operation = request("before-refresh");
  const issued = await f.grantFor(operation);
  await f.install(prompt);
  await assert.rejects(f.policy.consumeApprovalOrReject(issued.grant, operation, issued.target, issued.snapshot), /Policy changed/);
  await assert.rejects(f.approvals.consumeGrant(issued.grant, issued.grant.binding), /stale/);
});

test("policy: observer failures are reported after commit without hiding the installed policy", async (t) => {
  const f = await fixture(t);
  const error = new Error("broken observer");
  f.events.source.subscribe("policy.changed", () => { throw error; });
  let observed = false;
  f.events.source.subscribe("policy.changed", () => { observed = true; });
  const installed = await f.install();
  assert.equal((await f.policy.effective("root")).revision, installed.revision);
  assert.ok(observed);
  assert.deepEqual(f.observerErrors, [error]);
});

test("policy: a tool revoked between authorization passes is denied before target resolution", async (t) => {
  const f = await fixture(t);
  await f.install();
  let policy: ConcretePolicyService;
  const prepared = gate(), release = gate();
  let probes = 0;
  let replacement!: PolicySnapshot;
  policy = createPolicyService({ store: f.store, approvals: f.approvals, resolveTarget: async (input) => {
    probes++;
    if (probes === 1) { prepared.open(); await release.promise; }
    return canonical(input);
  } });
  replacement = await policy.resolve({ agentId: "root", selected: { ...profile, tools: profile.tools.filter((tool) => tool !== "write") }, workspace: workspace() });
  const authorization = policy.authorize(request());
  await prepared.promise;
  const revoke = policy.install("root", replacement);
  release.open();
  await revoke;
  await assert.rejects(authorization, /Tool is not enabled by the effective profile/);
  assert.equal(probes, 1, "the second authorization pass rejects the revoked tool without resolving the target");
});

test("policy: lexical file denials do not resolve the workspace target", async (t) => {
  const f = await fixture(t);
  await f.install();
  let probes = 0;
  const policy = createPolicyService({ store: f.store, approvals: f.approvals, resolveTarget: async (input) => { probes++; return canonical(input); } });
  await assert.rejects(policy.authorize({ ...request("denied-read", ".env"), operation: "read", toolId: "read" }), /blocked by deny list/);
  assert.equal(probes, 0);
});
