import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { fileURLToPath } from "node:url";
import type { ChildProcess, SpawnOptions } from "node:child_process";
import type { TestContext } from "node:test";
import { createEventChannel } from "../../../core/events.ts";
import { makeApprovalBinding } from "../../../core/policy/bindings.ts";
import type { AuthorizedOperation, OperationRequest, PolicyService, PolicySnapshot, ResolvedTarget } from "../../../core/policy/index.ts";
import type { HarnessEvents, HarnessRuntime } from "../../../core/runtime/index.ts";
import type { BlobReference } from "../../../core/types.ts";
import type { CommandBackend, CommandRequest, CommandResult, FileImage, WorkingCopy, WorkspaceService } from "../../../core/workspace/index.ts";
import { ContainerCommandBackend, createSandboxToolRegistry } from "../../../extensions/sandbox/index.ts";
import type { CommandExecutionOptions } from "../../../extensions/sandbox/container-backend.ts";
import type { Cancellation } from "../../../core/types.ts";
import type { ContainerCommandBackendOptions } from "../../../extensions/sandbox/index.ts";
import { testScope, testServices, unavailableService } from "../../helpers/runtime.ts";

export async function temporaryProject(t: TestContext): Promise<string> {
  const parent = fileURLToPath(new URL("./", import.meta.url));
  const project = await mkdtemp(join(parent, ".tmp-"));
  t.after(() => rm(project, { recursive: true, force: true }));
  return project;
}
export function blob(bytes: Uint8Array): BlobReference {
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  return { id: `test-store:${sha256}`, sha256, sizeBytes: bytes.length };
}
export function snapshot(overrides: Partial<PolicySnapshot> = {}): PolicySnapshot {
  return { schemaVersion: 1, agentId: "root", revision: "policy-1", profileId: "test", toolIds: ["read", "list", "search", "write", "edit", "bash"], read: [{ rootId: "main", relativePrefix: "", effect: "allow" }], write: [{ rootId: "main", relativePrefix: "", effect: "allow" }], command: "allow", commandNetwork: "off", ...overrides };
}
export const copy: WorkingCopy = {
  id: "copy", agentId: "root", workspaceId: "workspace", kind: "directory", revision: "1", baselineRevision: "1",
  roots: [{ id: "main", workspaceId: "workspace", stagedDirectory: "/staging/root", publishDirectory: "/project/source", publishTargetId: "publish", writable: true }],
};

/** Strict test doubles: only the explicitly configured broker methods exist. */
export function memoryServices() {
  let current = snapshot();
  let version = "v1";
  let scope = { cwd: "/workspace/main", mounts: [{ hostPath: "/staging/root", guestPath: "/workspace/main", writable: true }], env: { LANG: "C.UTF-8" } };
  const requests: OperationRequest[] = [];
  const issued = new WeakSet<AuthorizedOperation>();
  const consumed = new WeakSet<AuthorizedOperation>();
  const reads: AuthorizedOperation[] = [];
  const lists: AuthorizedOperation[] = [];
  const consume = (authorization: AuthorizedOperation | undefined): AuthorizedOperation => {
    if (!authorization || !issued.has(authorization)) throw new Error("Expected the original issued proof");
    if (consumed.has(authorization)) throw new Error("Proof was replayed");
    consumed.add(authorization); return authorization;
  };
  const images: FileImage[] = [];
  const blobs = new Map<string, Uint8Array>();
  const commandsRun: CommandRequest[] = [];
  const files = new Map([["file.txt", "one\ntwo needle\n"], ["src/other.txt", "other needle\n"]]);
  const resolve = async (request: OperationRequest): Promise<ResolvedTarget> => ({ reference: request.target, fingerprint: version, canonicalPaths: ["/staging/root"] });
  let afterAuthorize: ((authorization: AuthorizedOperation) => void | Promise<void>) | undefined;
  const policy: PolicyService = {
    ...unavailableService<PolicyService>("policy"),
    effective: async () => current,
    bindApproval: makeApprovalBinding,
    evaluate: async (request, _target, selected) => selected.toolIds.includes(request.toolId) && (request.operation !== "command" || selected.command !== "deny") && (request.operation !== "command-network" || selected.commandNetwork === "approved") ? { outcome: "allow" } : { outcome: "deny", reason: "denied" },
    async authorize(request, cancellation) {
      cancellation?.signal?.throwIfAborted(); requests.push(request);
      const target = await resolve(request);
      const decision = await policy.evaluate(request, target, current);
      if (decision.outcome !== "allow") throw new Error("denied");
      const authorization: AuthorizedOperation = { request, target, policyRevision: current.revision };
      issued.add(authorization);
      await afterAuthorize?.(authorization);
      return authorization;
    },
  };
  const workspace: WorkspaceService = {
    ...unavailableService<WorkspaceService>("workspace"),
    currentWorkingCopy: async () => copy,
    resolveTarget: resolve,
    commandScope: async () => scope,
    async readAllowedFile(_agent, file, options) {
      options.signal?.throwIfAborted();
      reads.push(consume(options.authorization));
      if (!files.has(file.path)) throw new Error("symlink/protected/missing file rejected by broker");
      const source = files.get(file.path)!;
      const text = options.range ? source.split("\n").slice(options.range.startLine - 1, options.range.endLine).join("\n") : source;
      return { file, copyId: copy.id, fingerprint: version, text: text.slice(0, options.maxBytes), truncated: text.length > options.maxBytes, sizeBytes: Buffer.byteLength(source) };
    },
    async listReadableFiles(_agent, _copy, options) {
      lists.push(consume(options?.authorization));
      return [...files].map(([path, content]) => ({ file: { workspaceId: "workspace", rootId: "main", path }, copyId: copy.id, fingerprint: version, sizeBytes: Buffer.byteLength(content) }));
    },
    async snapshotPermittedState() {
      return { id: "snapshot", copyId: copy.id, revision: "1", files: [...files].map(([path, content]) => {
        const bytes = Buffer.from(content); const reference = blob(bytes);
        return { file: { workspaceId: "workspace", rootId: "main", path }, content: reference, version: { kind: "file", sha256: reference.sha256, sizeBytes: reference.sizeBytes, mode: 0o640 } };
      }) };
    },
    async writeStaged(authorization, image, cancellation) {
      cancellation?.signal?.throwIfAborted(); consume(authorization); images.push(image);
      const bytes = image.content && blobs.get(image.content.id);
      if (!bytes) throw new Error("Blob reference was not persisted in the shared store");
      files.set(image.file.path, Buffer.from(bytes).toString("utf8"));
    },
  };
  const result: CommandResult = { exitCode: 0, stdout: "sandbox output", stderr: "", truncated: false, termination: "exited" };
  const commands: CommandBackend = { probe: async () => ({ available: true }), async run(request, cancellation) { cancellation?.signal?.throwIfAborted(); commandsRun.push(request); return result; }, async cancelFor() {} };
  const tools = createSandboxToolRegistry({ workspace, policy, commands, async putBlob(bytes) { const reference = blob(bytes); blobs.set(reference.id, bytes); return reference; } });
  const channel = createEventChannel<HarnessEvents>();
  const cancelled: string[] = [];
  const runtime: HarnessRuntime = { apiVersion: 1, scope: { ...testScope(), workingCopyId: copy.id }, events: channel.source, ...testServices({ workspace, policy, commands, tools, approvals: { ...unavailableService("approvals"), recheckPendingFor: async () => {}, cancelPendingFor: async (id) => { cancelled.push(id); } } }) };
  return { runtime, tools, workspace, policy, commands, requests, reads, lists, images, files, blobs, commandsRun, channel, cancelled,
    get current() { return current; }, set current(next: PolicySnapshot) { current = next; },
    setVersion(next: string) { version = next; },
    get scope() { return scope; }, set scope(next: typeof scope) { scope = next; },
    setAfterAuthorize(handler: typeof afterAuthorize) { afterAuthorize = handler; },
  };
}

export interface SpawnCall { readonly executable: string; readonly args: readonly string[]; readonly options: SpawnOptions; readonly process: ChildProcess }
export function fakeRuntime() {
  const calls: SpawnCall[] = [];
  let onCall: ((call: SpawnCall) => void) | undefined;
  const spawn: NonNullable<ContainerCommandBackendOptions["spawn"]> = (executable, args, options) => {
    const process = new EventEmitter() as ChildProcess;
    Object.defineProperties(process, { stdout: { value: new PassThrough() }, stderr: { value: new PassThrough() }, stdin: { value: null }, kill: { value: () => { queueMicrotask(() => process.emit("close", null)); return true; } } });
    const call = { executable, args, options, process }; calls.push(call);
    queueMicrotask(() => {
      if (onCall) { onCall(call); return; }
      if (args[0] === "image") process.stdout!.emit("data", Buffer.from(JSON.stringify({ Id: `sha256:${"a".repeat(64)}`, Config: { Volumes: null } })));
      if (args[0] === "start") process.stdout!.emit("data", Buffer.from("ok\n"));
      process.emit("close", 0);
    });
    return process;
  };
  const normal = (call: SpawnCall): void => {
    if (call.args[0] === "image") call.process.stdout!.emit("data", Buffer.from(JSON.stringify({ Id: `sha256:${"a".repeat(64)}`, Config: { Volumes: null } })));
    call.process.emit("close", 0);
  };
  return { calls, spawn, normal, setHandler(handler: typeof onCall) { onCall = handler; } };
}

export async function containerFixture(t: TestContext) {
  const project = await temporaryProject(t);
  const staging = join(project, "staging"); const staged = join(staging, "copy");
  await mkdir(staged, { recursive: true });
  const runtime = fakeRuntime();
  const request: CommandRequest = { id: "request", agentId: "root", copyId: "copy", command: "printf safe", cwd: "/workspace/main", mounts: [{ hostPath: staged, guestPath: "/workspace/main", writable: false }], env: { LANG: "C.UTF-8", PATH: "/usr/local/bin:/usr/bin:/bin" }, network: "off", timeoutMs: 1000, maxOutputBytes: 1000 };
  const issued = new WeakSet<AuthorizedOperation>();
  let policyRevision = "policy-1";
  const executionFor = (input: CommandRequest, cancellation: Cancellation = {}): CommandExecutionOptions => {
    const operation: OperationRequest = {
      id: input.id, agentId: input.agentId, toolId: "bash", operation: "command",
      target: { kind: "command", copyId: input.copyId, cwd: { workspaceId: "workspace", rootId: "main", path: "" } },
      parameters: { command: input.command, network: input.network, timeoutMs: input.timeoutMs, maxOutputBytes: input.maxOutputBytes,
        scope: { cwd: input.cwd, mounts: input.mounts.map((mount) => ({ ...mount })), env: { ...input.env } } },
    };
    const authorization: AuthorizedOperation = { request: operation, target: { reference: operation.target, fingerprint: "version-1", canonicalPaths: [staged] }, policyRevision };
    issued.add(authorization);
    if (input.network !== "approved") return { ...cancellation, authorization };
    const networkAuthorization: AuthorizedOperation = { ...authorization, request: { ...operation, id: `${input.id}-network`, operation: "command-network" } };
    issued.add(networkAuthorization);
    return { ...cancellation, authorization, networkAuthorization };
  };
  const options: ContainerCommandBackendOptions = {
    runtimePath: "/trusted/docker", image: "prebuilt:local", projectDirectory: project, stagingDirectory: staging,
    permittedMounts: async () => request.mounts, spawn: runtime.spawn,
    async revalidateAuthorization(authorization) {
      if (!issued.has(authorization)) throw new Error("Proof was not issued by this broker");
      if (authorization.policyRevision !== policyRevision) throw new Error("Policy revision changed");
    },
  };
  const backend = (overrides: Partial<ContainerCommandBackendOptions> = {}) => {
    const concrete = new ContainerCommandBackend({ ...options, ...overrides });
    return { concrete, probe: () => concrete.probe(), cancelFor: (agent: string) => concrete.cancelFor(agent),
      run: (input: CommandRequest, cancellation?: Cancellation) => concrete.run(input, executionFor(input, cancellation)) };
  };
  return { project, staging, staged, runtime, request, options, executionFor, backend, changePolicy() { policyRevision = "policy-2"; } };
}
