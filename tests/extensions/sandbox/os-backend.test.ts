import assert from "node:assert/strict";
import test from "node:test";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { OsCommandBackend, DEFAULT_SYSTEM_READ_PATHS, type NativeScopeGrant } from "../../../extensions/sandbox/os-backend.ts";
import { loadRuntime, OS_RUNTIME_VERSION, runtimeConfig } from "../../../extensions/sandbox/os-runtime.ts";
import type { CommandRequest } from "../../../core/workspace/index.ts";
import type { AuthorizedOperation } from "../../../core/policy/index.ts";

const options = () => ({
  stagingDirectory: "/trusted/staging", systemReadPaths: ["/usr", "/bin"], denyProtected: ["/trusted/credentials"],
  permittedMounts: async () => [], revalidateAuthorization: async () => {},
});
const request = {
  id: "native-test", agentId: "agent", copyId: "copy", command: "echo forbidden", cwd: "/trusted/staging/copy",
  mounts: [], env: {}, network: "off", timeoutMs: 1000, maxOutputBytes: 100,
} as unknown as CommandRequest;
const requestDefault = request;
function proof(request: CommandRequest = requestDefault): AuthorizedOperation {
  return { request: {
    id: request.id, agentId: request.agentId, operation: "command", toolId: "command",
    target: { kind: "command", copyId: request.copyId }, parameters: {
      command: request.command, network: request.network, timeoutMs: request.timeoutMs, maxOutputBytes: request.maxOutputBytes,
      scope: { cwd: request.cwd, mounts: request.mounts, env: request.env },
    },
  }, policyRevision: "test" } as unknown as AuthorizedOperation;
}
test("native: concrete default supervisor reaches dependency check without an artificial gate", async t => {
  const backend = new OsCommandBackend({ ...options(), runtimeModule: "file:///nonexistent/os-runtime-missing.mjs" });
  const status = await backend.probe();
  assert.equal(status.available, false);
  if (status.reason?.includes("EPERM")) { t.skip("Runner sandbox blocks default process enumeration; no approval requested"); return; }
  assert.match(status.reason!, /os-runtime-missing/);
  assert.doesNotMatch(status.reason!, /supervisor unavailable/);
  await assert.rejects(backend.run(request, { authorization: proof() }), /os-runtime-missing/);
});
test("native: missing proof, changed request, replay and unexpected network proof fail closed", async () => {
  const backend = new OsCommandBackend({ ...options(), supervisor: { probe: async () => false, launch: () => { throw new Error("never"); }, dispose: async () => {} } });
  await assert.rejects(backend.run(request), /Missing/);
  await assert.rejects(backend.run({ ...request, command: "different" }, { authorization: proof() }), /differs/);
  const authorization = proof();
  await assert.rejects(backend.run(request, { authorization }), /supervision/);
  await assert.rejects(backend.run(request, { authorization }), /spent/);
  await assert.rejects(backend.run(request, { authorization: proof(), networkAuthorization: proof() }), /Unexpected network/);
});
test("native: central verifier sees original identity, and rejection prevents dependency launch", async () => {
  const authorization = proof();
  const backend = new OsCommandBackend({ ...options(), revalidateAuthorization: async original => {
    assert.equal(original, authorization); throw new Error("revoked");
  } });
  await assert.rejects(backend.run(request, { authorization }), /revoked/);
});
test("native: cancellation before invocation is fail closed", async () => {
  const signal = AbortSignal.abort();
  await assert.rejects(new OsCommandBackend(options()).run(request, { authorization: proof(), signal }), /abort/i);
});
test("native: broad system read roots and path patterns are rejected", () => {
  assert.throws(() => new OsCommandBackend({ ...options(), systemReadPaths: ["/"] }), /Unsafe/);
  assert.throws(() => new OsCommandBackend({ ...options(), stagingDirectory: "/tmp/../stage" }), /Unsafe/);
});
test("native runtime: exact version and mandatory API validation", async () => {
  assert.equal(OS_RUNTIME_VERSION, "0.0.81");
  await assert.rejects(loadRuntime("data:text/javascript,export const SandboxManager = {}"), /Invalid trusted/);
});
test("native runtime: denies by default, explicit host proxy list, no implicit tmp writes", () => {
  const config = runtimeConfig({ command: "true", cwd: "/stage/copy", env: {}, read: ["/stage/copy", "/usr"],
    write: ["/stage/copy"], deny: ["/stage/copy/.git"], hosts: [] }) as {
      filesystem: { denyRead: string[]; allowRead: string[]; denyWrite: string[]; allowWrite: string[] };
      network: { allowedDomains: string[]; allowAllUnixSockets: boolean; allowLocalBinding: boolean };
    };
  assert.deepEqual(config.network.allowedDomains, []);
  assert.equal(config.network.allowAllUnixSockets, false);
  assert.equal(config.network.allowLocalBinding, false);
  assert.deepEqual(config.filesystem.denyRead, ["/", "/stage/copy/.git"]);
  assert.ok(config.filesystem.denyWrite.includes("/tmp/claude"));
  assert.deepEqual(config.filesystem.allowWrite, ["/stage/copy"]);
});
test("native: canonical staged scopes reject alias mounts, protected files, symlinks, environment and wildcard networking", async t => {
  const root = await mkdtemp(path.resolve(".test-tmp/os-backend-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const staged = path.join(root, "copy");
  await mkdir(staged);
  let launches = 0;
  const runtimeModule = "data:text/javascript," + encodeURIComponent(`export const SandboxManager = {
    checkDependencies() { return { errors: [], warnings: [] }; },
    async initialize() {}, async wrapWithSandbox() {}, cleanupAfterCommand() {}, async reset() {}
  }`);
  const nativeRequest = { ...request, cwd: staged, mounts: [{ hostPath: staged, guestPath: staged, writable: true }] };
  const backend = new OsCommandBackend({
    ...options(), stagingDirectory: root, runtimeModule,
    permittedMounts: async r => r.mounts,
    approvedHosts: async () => ["*"],
    supervisor: { probe: async () => true, launch: () => { launches++; throw new Error("trusted launch marker"); }, dispose: async () => {} },
  });
  const run = (r: CommandRequest) => backend.run(r, { authorization: proof(r) });
  await assert.rejects(run({ ...nativeRequest, mounts: [{ ...nativeRequest.mounts[0]!, guestPath: "/workspace" }] }), /exact staged/);
  await assert.rejects(run({ ...nativeRequest, env: { ANTHROPIC_API_KEY: "must-not-inherit" } }), /environment/);
  await writeFile(path.join(staged, ".env"), "protected test data");
  await assert.rejects(run(nativeRequest), /Protected/);
  await rm(path.join(staged, ".env"));
  await symlink("/etc/passwd", path.join(staged, "escape"));
  await assert.rejects(run(nativeRequest), /Unsafe native filesystem/);
  await rm(path.join(staged, "escape"));
  const networkRequest = { ...nativeRequest, network: "approved" as const };
  const networkAuthorization = proof(networkRequest);
  const networkProof = { ...networkAuthorization, request: { ...networkAuthorization.request, operation: "command-network" } } as AuthorizedOperation;
  await assert.rejects(backend.run(networkRequest, { authorization: networkAuthorization, networkAuthorization: networkProof }), /Explicit approved DNS/);
  assert.equal(launches, 0);
  await assert.rejects(run(nativeRequest), /trusted launch marker/);
  assert.equal(launches, 1);
  await assert.rejects(run({ ...nativeRequest, env: { LANG: "C", TERM: "xterm", PATH: "/usr/bin:/bin" } }), /trusted launch marker/);
  await assert.rejects(run({ ...nativeRequest, env: { PATH: ".:/tmp/bin" } }), /PATH/);
  const original = proof(nativeRequest);
  await assert.rejects(backend.run(nativeRequest, { authorization: original }), /trusted launch marker/);
  let consumed = 0;
  const grant: NativeScopeGrant = { hosts: ["registry.example.com"], validateOnce: async () => { consumed++; } };
  await assert.rejects(backend.runScopedOnce(nativeRequest, { authorization: original }, grant), /trusted launch marker/);
  assert.equal(consumed, 1);
  await assert.rejects(backend.runScopedOnce(nativeRequest, { authorization: original }, grant), /spent parent scope/);
  await assert.rejects(backend.runScopedOnce(nativeRequest, { authorization: original }, { hosts: ["*"] } as unknown as NativeScopeGrant), /parent scope capability/);
});
test("native: usable read/toolchain defaults do not include home or whole filesystem", () => {
  assert.ok(DEFAULT_SYSTEM_READ_PATHS.includes("/usr"));
  assert.ok(DEFAULT_SYSTEM_READ_PATHS.includes("/System/Library"));
  assert.ok(!DEFAULT_SYSTEM_READ_PATHS.includes("/"));
  const { systemReadPaths: _explicitRoots, ...defaultOptions } = options();
  assert.doesNotThrow(() => new OsCommandBackend(defaultOptions));
});

