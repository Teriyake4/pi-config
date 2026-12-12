import { requireSessionFile } from "../types.ts";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createEventChannel } from "../events.ts";
import type { HarnessEvents, HarnessRuntime, HarnessServices } from "../runtime/index.ts";
import type { AgentRecord, AgentRunner, ChildLaunch, InputReceipt, ManagedScope, RunnerEvents, RunnerRegistry } from "../sessions/index.ts";
import type { BlobReference, Cancellation } from "../types.ts";
import { createKeyedLock } from "../locks.ts";
import { fingerprintJson, makeApprovalBinding } from "../policy/bindings.ts";
import { isPolicyAttenuated } from "../policy/rules.ts";
import { assertChildLaunch, assertManagedScope } from "../runtime/scopes.ts";
import { launchManaged } from "../runtime/launcher.ts";
import { createPiHost } from "./host.ts";
import { createJsonlTransport, serveRunnerProtocol } from "./rpc.ts";
import { createRpcClient, createRpcRunner } from "./runners.ts";
import type { JsonlTransport, ManagedRunnerRegistry } from "./runners.ts";
import { configureManagedExtensions, loadManagedExtensions, remoteProfileStore } from "../runtime/composition.ts";
import { createChildContext, verifyAncestorChain } from "../runtime/child-context.ts";
import type { ProfileStore } from "../profiles/store.ts";
import type { ManagedExtension } from "./index.ts";

const eventNames: (keyof HarnessEvents)[] = ["agent.changed", "group.created", "run.settled", "approval.requested", "approval.resolved", "policy.changed", "input.accepted", "input.changed", "draft.restored", "workspace.changed", "transcript.changed"];
const runnerEventNames: (keyof RunnerEvents)[] = ["activity", "input", "settled", "exited", "approval"];
const serviceMethods: Record<string, readonly string[]> = {
  workspace: ["policyFor", "currentWorkingCopy", "snapshotPermittedState", "createChildCopy", "resolveTarget", "readAllowedFile", "listReadableFiles", "completeReadablePaths", "proposal", "diffFromBase", "commandScope"],
  policy: ["effective", "resolve", "install", "evaluate", "authorize"],
  sessions: ["requireAgent", "listAgents", "requireIdleChild", "parentPermissionCeiling", "registerGroup", "requireGroup", "createRun", "setStatus", "setProfile", "bindChildResources", "recordOutcome", "pendingResults", "acknowledgeDelivery", "consumeResult", "unconsumeResult", "saveDraft", "readDraft", "mergeDraft", "recordInterruption"],
  approvals: ["request", "pendingFor", "cancelPendingFor", "recheckPendingFor"],
  transcripts: ["findVisibleThreads", "requireReadable", "lastCompletedEntry", "readVisibleMessagesThrough", "readVisibleMessagesTailThrough"],
  attachments: ["captureThread", "readAuthorizedSnapshot", "storeGenerated", "prepareForSend", "acknowledgeSend", "queueDraftReference", "draftReferences", "removeDraftReference", "consumeDraftReferences"],
  commands: ["probe", "cancelFor"],
  journal: ["listIncomplete", "requireAppliedEntry"],
};
const longDeadline = 24 * 60 * 60 * 1000;
/** Expose only negotiated methods; optional service feature detection must not invent RPC calls. */
export function createBrokerServiceProxy<T extends object>(service: string, methods: readonly string[], call: (service: string, method: string, args: unknown[]) => Promise<unknown>): T {
  const supported = new Set(methods);
  const target = Object.create(null) as Record<string, unknown>;
  return new Proxy(target, {
    get(target, method) {
      if (method === "then") return undefined;
      if (Reflect.has(target, method)) return Reflect.get(target, method);
      if (typeof method !== "string" || !supported.has(method)) return undefined;
      return target[method] = (...args: unknown[]) => call(service, method, args);
    },
    has(target, method) { return Reflect.has(target, method) || (typeof method === "string" && supported.has(method)); },
  }) as T;
}

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Expected an RPC object.");
  return value as Record<string, unknown>;
}

/** Only pipe-connected children of this broker can reach this authority; no TCP/socket endpoint. */
export function serveWorkerBroker(options: {
  transport: JsonlTransport; runtime: HarnessRuntime; scope: ManagedScope;
  registryFor(scope: ManagedScope): RunnerRegistry; live: Map<string, AgentRunner>;
  putBlob(bytes: Uint8Array): Promise<BlobReference>;
  profileStore?: ProfileStore;
}) {
  const { runtime, transport, scope } = options;
  const releases = new Map<string, () => void>();
  const active = new AbortController();
  let closed = false;
  const descendant = async (id: unknown, includeSelf = true): Promise<void> => {
    if (typeof id !== "string") throw new Error("Missing scoped agent ID.");
    let agent = await runtime.sessions.requireAgent(id);
    if (includeSelf && agent.id === scope.agentId) return;
    while (agent.parentId) { if (agent.parentId === scope.agentId) return; agent = await runtime.sessions.requireAgent(agent.parentId); }
    throw new Error("Worker RPC agent is outside its ownership subtree.");
  };
  const currentCeiling = async (id: string): Promise<void> => {
    let agent = await runtime.sessions.requireAgent(id);
    while (agent.parentId) {
      if (!isPolicyAttenuated(await runtime.policy.effective(agent.id), await runtime.policy.effective(agent.parentId))) throw new Error("Ancestor permission ceiling tightened; worker must be reconfigured.");
      agent = await runtime.sessions.requireAgent(agent.parentId);
    }
  };
  const call = async (raw: unknown): Promise<unknown> => {
    const data = object(raw);
    if (closed) throw new Error("Worker broker closed.");
    if (data.service === "capabilities") {
      if (data.method !== "list" || !Array.isArray(data.args) || data.args.length) throw new Error("Invalid service capability query.");
      return Object.fromEntries(Object.entries(serviceMethods).map(([name, methods]) => [name, methods.filter((method) => {
        try { return typeof Reflect.get(Reflect.get(runtime, name) as object, method) === "function"; } catch { return false; }
      })]));
    }
    if (data.service === "profiles") {
      if (!options.profileStore || !Array.isArray(data.args)) throw new Error("Broker profile catalog is unavailable.");
      await currentCeiling(scope.agentId);
      const copy = await runtime.workspace.currentWorkingCopy(scope.agentId);
      const context = { registry: runtime.tools, rootIds: copy.roots.map((root) => root.id) };
      switch (data.method) {
        case "list": return options.profileStore.list(context);
        case "create": return options.profileStore.create(data.args[0], context);
        case "duplicate": if (typeof data.args[1] !== "string") throw new Error("Invalid profile name."); return options.profileStore.duplicate(data.args[0] as import("../policy/index.ts").ToolProfile, data.args[1], context);
        case "upsert": return options.profileStore.upsert(data.args[0], context);
        default: throw new Error("Unknown broker profile method.");
      }
    }
    if (data.service === "tools") {
      if (data.method !== "dispatch" || !Array.isArray(data.args)) throw new Error("Invalid broker tool call.");
      const [agentId, toolId, args] = data.args;
      await descendant(agentId);
      if (!["read", "list", "search", "write", "edit", "bash"].includes(String(toolId))) throw new Error("This tool requires its originating worker's managed controller.");
      const agent = await runtime.sessions.requireAgent(String(agentId));
      await currentCeiling(agent.id);
      return runtime.tools.dispatch(agent.id, String(toolId), object(args) as import("../types.ts").JsonObject, { signal: active.signal });
    }
    if (data.service === "child-context") {
      // Strictly self-scoped: no caller-chosen agent/source; the parent is derived broker-side.
      if (!["parentVisibleText", "verifyChain"].includes(String(data.method)) || !Array.isArray(data.args) || data.args.length) throw new Error("Invalid child context request.");
      await currentCeiling(scope.agentId);
      if (data.method === "verifyChain") { await verifyAncestorChain(runtime, scope.agentId); return null; }
      return readOwnParentVisibleText(runtime, scope);
    }
    if (data.service === "blobs") {
      if (data.method !== "put" || typeof data.base64 !== "string" || data.base64.length > 1_400_000) throw new Error("Invalid broker blob request.");
      return options.putBlob(Buffer.from(data.base64, "base64"));
    }
    if (data.service === "input-lock") {
      if (data.method === "release") { const release = releases.get(String(data.lease)); if (!release) throw new Error("Unknown input lease."); releases.delete(String(data.lease)); release(); return null; }
      await descendant(data.agentId);
      const lease = randomUUID();
      return new Promise((resolve, reject) => {
        void runtime.sessions.withInputLock(String(data.agentId), async () => {
          if (closed) throw new Error("Worker broker closed.");
          const held = new Promise<void>((release) => { releases.set(lease, release); });
          resolve({ lease }); await held;
        }).catch(reject);
      });
    }
    if (data.service === "runners") {
      const own = await runtime.sessions.requireAgent(scope.agentId);
      const currentScope: ManagedScope = { ...scope, policyRevision: own.policyRevision, workingCopyId: own.workingCopyId };
      const registry = options.registryFor(currentScope);
      if (data.method === "startChild") {
        const launch = data.launch as ChildLaunch;
        assertChildLaunch(currentScope, own, launch);
        await registry.startChild(launch); return { agentId: launch.agent.id };
      }
      if (data.method === "openExistingSession") { await descendant(data.agentId, false); const runner = await registry.openExistingSession(String(data.agentId)); return { agentId: runner.agentId }; }
      await descendant(data.agentId);
      const runner = options.live.get(String(data.agentId)); if (!runner) throw new Error("Agent runner is not live.");
      const args = Array.isArray(data.args) ? data.args : [];
      if (!["submit", "promptUntilSettled", "clearQueuedInput", "abortAndWait", "setVisibleTools"].includes(String(data.method))) throw new Error("Worker runner method forbidden.");
      const method = Reflect.get(runner, String(data.method)) as (...args: unknown[]) => unknown;
      return Reflect.apply(method, runner, args);
    }
    const serviceName = String(data.service); const methodName = String(data.method);
    if (!serviceMethods[serviceName]?.includes(methodName) || !Array.isArray(data.args)) throw new Error("Broker method is not exposed to workers.");
    const args: unknown[] = data.args;
    if (serviceName === "approvals" && methodName === "pendingFor" && args[0] === undefined) args[0] = scope.agentId;
    let id: unknown = args[0];
    if (["resolveTarget", "authorize", "evaluate", "request"].includes(methodName)) id = object(args[0]).agentId;
    if (methodName === "writeStaged") id = object(object(args[0]).request).agentId;
    if (methodName === "recordOutcome") id = object(args[0]).agentId;
    if (methodName === "storeGenerated") id = object(args[0]).ownerId;
    if (serviceName === "policy" && methodName === "resolve") id = object(args[0]).agentId;
    if (serviceName === "commands" && methodName === "run") id = object(args[0]).agentId;
    const unscopedRead = (serviceName === "commands" && methodName === "probe") || (serviceName === "sessions" && ["listAgents", "requireAgent", "requireGroup"].includes(methodName));
    if (!unscopedRead) await descendant(id);
    if (serviceName === "workspace" || serviceName === "attachments" || serviceName === "transcripts" || (serviceName === "policy" && methodName === "authorize") || (serviceName === "sessions" && methodName === "registerGroup")) await currentCeiling(String(id));
    if (serviceName === "sessions" && methodName === "listAgents") {
      const agents = await runtime.sessions.listAgents(scope.rootAgentId);
      const allowed = new Set([scope.agentId]);
      for (const agent of agents) if (agent.parentId && allowed.has(agent.parentId)) allowed.add(agent.id);
      return agents.filter((agent) => allowed.has(agent.id));
    }
    if (serviceName === "sessions" && methodName === "requireAgent") {
      // Full records only for self and owned descendants. Strict ancestors get a minimal
      // binding view (no task, session file, activity or options); siblings/others are denied.
      if (typeof args[0] !== "string") throw new Error("Missing agent ID.");
      try { await descendant(args[0]); return await runtime.sessions.requireAgent(args[0]); } catch { /* not owned */ }
      let cursor = await runtime.sessions.requireAgent(scope.agentId);
      while (cursor.parentId) {
        const ancestor = await runtime.sessions.requireAgent(cursor.parentId);
        if (ancestor.id === args[0]) return ancestorBinding(ancestor);
        cursor = ancestor;
      }
      throw new Error("Agent is outside this worker's ownership subtree.");
    }
    if (serviceName === "sessions" && methodName === "requireGroup") {
      const group = await runtime.sessions.requireGroup(String(args[0])); await descendant(group.parentId); return group;
    }
    if (serviceName === "approvals" && methodName === "pendingFor" && args[0] === undefined) args[0] = scope.agentId;
    // These DTOs cannot carry a live AbortSignal through JSON. One out-of-band controller
    // per worker cancels broker operations immediately on pipe exit.
    const cancellationIndex = serviceName === "policy" && methodName === "authorize" ? 1 : serviceName === "approvals" && methodName === "request" ? 2 : serviceName === "commands" && methodName === "run" ? 1 : -1;
    if (cancellationIndex >= 0) args[cancellationIndex] = { signal: active.signal };
    if (serviceName === "sessions" && methodName === "registerGroup") {
      args[3] = { ...(args[3] === undefined ? {} : object(args[3])), signal: active.signal };
    }
    const service = Reflect.get(runtime, serviceName) as object;
    const method = Reflect.get(service, methodName) as (...args: unknown[]) => unknown;
    return Reflect.apply(method, service, args);
  };
  // Events are scoped to self + owned descendants BEFORE serialization. A serial queue keeps
  // broker order while ownership is resolved; any lookup failure drops the event (fail closed).
  const ownedApprovals = new Set<string>();
  const owner = (name: keyof HarnessEvents, event: unknown): string | undefined => {
    const data = event as Record<string, unknown>;
    switch (name) {
      case "agent.changed": return data.id as string;
      case "group.created": return data.parentId as string;
      case "approval.requested": return (data.binding as Record<string, unknown> | undefined)?.agentId as string;
      case "approval.resolved": return undefined;
      default: return data.agentId as string;
    }
  };
  let delivery = Promise.resolve();
  const unsubscribe = eventNames.map((name) => runtime.events.subscribe(name, (event) => {
    const payload = structuredClone(event);
    delivery = delivery.then(async () => {
      if (closed) return;
      if (name === "approval.resolved") {
        const id = (payload as { id: string }).id;
        if (!ownedApprovals.delete(id)) return;
      } else {
        try { await descendant(owner(name, payload)); } catch { return; }
        if (name === "approval.requested") ownedApprovals.add((payload as { id: string }).id);
      }
      try { transport.send({ type: "harness_event", event: name, data: payload }); } catch { /* Closed pipes revoke the worker separately. */ }
    }).catch(() => {});
  }));
  const off = transport.subscribe((raw) => {
    if (!raw || typeof raw !== "object") return;
    const message = raw as Record<string, unknown>;
    if (message.type !== "broker" || typeof message.id !== "string") return;
    void call(message.data).then((data) => transport.send({ type: "response", id: message.id, success: true, data }), () => transport.send({ type: "response", id: message.id, success: false, error: "Broker rejected worker operation." })).catch(() => {});
  });
  const close = (): void => { if (closed) return; closed = true; active.abort(); off(); for (const release of releases.values()) release(); releases.clear(); for (const off of unsubscribe) off(); void Promise.allSettled([runtime.approvals.cancelPendingFor(scope.agentId), runtime.commands.cancelFor(scope.agentId)]); };
  const offExit = transport.onExit(close);
  return () => { close(); offExit(); };
}

/** Ancestor view for in-worker ceiling/ownership checks: identity, level, workspace and policy binding only. */
export function ancestorBinding(agent: AgentRecord): AgentRecord {
  return { id: agent.id, ...(agent.parentId ? { parentId: agent.parentId } : {}), level: agent.level, task: "", model: agent.model, workspaceId: agent.workspaceId,
    workingCopyId: agent.workingCopyId, session: { id: "", file: "" }, profileId: agent.profileId, policyRevision: agent.policyRevision, status: agent.status, updatedAt: agent.updatedAt };
}

async function readOwnParentVisibleText(runtime: HarnessRuntime, scope: ManagedScope) {
  const { readManagedParentVisibleText } = await import("./history.ts");
  const { privateFile } = await import("./private.ts");
  const { readFile, stat } = await import("node:fs/promises");
  const { parseSessionEntries, SessionManager } = await import("@earendil-works/pi-coding-agent");
  return readManagedParentVisibleText(runtime, scope.agentId, async (parent) => {
    await privateFile(scope.configuration.privateStoreDirectory, requireSessionFile(parent.session));
    if ((await stat(requireSessionFile(parent.session))).size > 32 * 1024 * 1024) throw new Error("Parent transcript exceeds its read budget.");
    return SessionManager.inMemory(undefined, undefined, parseSessionEntries(await readFile(requireSessionFile(parent.session), "utf8")));
  });
}

export type ManagedWorkerLaunch = ChildLaunch | (Omit<ChildLaunch, "run"> & { readonly reopen: true; readonly run?: never });

export function assertManagedWorkerLaunch(parentScope: ManagedScope, parent: AgentRecord, launch: ManagedWorkerLaunch): void {
  if (!("reopen" in launch)) { assertChildLaunch(parentScope, parent, launch); return; }
  assertManagedScope(parentScope); assertManagedScope(launch.scope);
  const child = launch.agent;
  if (launch.reopen !== true || launch.run !== undefined || parent.id !== parentScope.agentId || parent.level >= 3 ||
      parent.workingCopyId !== parentScope.workingCopyId || parent.policyRevision !== parentScope.policyRevision ||
      fingerprintJson(parentScope.configuration) !== fingerprintJson(launch.scope.configuration) ||
      launch.scope.rootAgentId !== parentScope.rootAgentId || launch.scope.parentId !== parent.id ||
      child.id !== launch.scope.agentId || child.parentId !== parent.id || child.level !== parent.level + 1 ||
      child.workspaceId !== parent.workspaceId || child.workingCopyId !== launch.scope.workingCopyId || child.workingCopyId === parent.workingCopyId ||
      child.session.id === parent.session.id || child.session.file === parent.session.file || child.policyRevision !== launch.scope.policyRevision ||
      child.activeRunId || !["idle", "completed", "failed", "interrupted"].includes(child.status) ||
      launch.parentCeiling.agentId !== parent.id || launch.parentCeiling.revision !== parent.policyRevision) throw new Error("Managed worker reopen ownership, status or configuration mismatch.");
}

export async function spawnManagedWorker(options: {
  launch: ManagedWorkerLaunch; runtime: HarnessRuntime; configurationRevision: string;
  registryFor(scope: ManagedScope): ManagedRunnerRegistry; live: Map<string, AgentRunner>;
  profileStore?: ProfileStore;
  onInputReceipt?(receipt: InputReceipt): void;
  onTranscriptEntry?(agentId: string, entryId: string): void;
  putBlob(bytes: Uint8Array): Promise<BlobReference>;
}, cancellation?: Cancellation): Promise<AgentRunner> {
  cancellation?.signal?.throwIfAborted();
  const { launch, runtime } = options;
  const recorded = await runtime.sessions.requireAgent(launch.agent.id);
  const parentRecord = await runtime.sessions.requireAgent(launch.scope.parentId!);
  const parentScope: ManagedScope = { ...runtime.scope, agentId: parentRecord.id, ...(parentRecord.parentId ? { parentId: parentRecord.parentId } : {}), workingCopyId: parentRecord.workingCopyId, policyRevision: parentRecord.policyRevision };
  assertManagedWorkerLaunch(parentScope, parentRecord, launch);
  if (fingerprintJson(recorded) !== fingerprintJson(launch.agent)) throw new Error("Worker startup does not match the broker-owned agent record.");
  const current = await runtime.policy.effective(recorded.id);
  const parent = await runtime.policy.effective(recorded.parentId!);
  if (launch.scope.configuration.revision !== options.configurationRevision || launch.scope.configuration.revision !== runtime.scope.configuration.revision || current.revision !== launch.agent.policyRevision || !isPolicyAttenuated(current, parent)) throw new Error("Worker policy/configuration is stale or widens its parent ceiling.");
  const env: NodeJS.ProcessEnv = { PATH: "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin", PI_OFFLINE: "1", LANG: "C.UTF-8" };
  // SDK hosts need model credentials; sandbox requests never inherit these variables.
  const credentialNames: Readonly<Record<string, readonly string[]>> = { anthropic: ["ANTHROPIC_API_KEY"], openai: ["OPENAI_API_KEY"], google: ["GEMINI_API_KEY", "GOOGLE_API_KEY"], openrouter: ["OPENROUTER_API_KEY"] };
  for (const key of credentialNames[recorded.model.provider] ?? []) if (process.env[key]) env[key] = process.env[key];
  const child = spawn(process.execPath, ["--experimental-strip-types", launch.scope.configuration.launcherPath, "--managed-worker"], { cwd: launch.scope.configuration.projectDirectory, env, shell: false, stdio: ["pipe", "pipe", "pipe"] });
  let exited = false;
  const exitedPromise = new Promise<void>((resolve) => { child.once("close", () => { exited = true; resolve(); }); });
  // Discard child stderr rather than copying arbitrary provider errors/credentials into metadata.
  child.stderr.resume();
  const transport = createJsonlTransport(child.stdout, child.stdin, async () => {
    if (exited) return;
    child.kill("SIGTERM");
    const timer = setTimeout(() => { child.kill("SIGKILL"); }, 1000);
    try { await exitedPromise; } finally { clearTimeout(timer); }
  });
  child.once("error", () => { child.stdout.destroy(); child.stdin.destroy(); });
  const stopBroker = serveWorkerBroker({ transport, runtime, scope: launch.scope, registryFor: options.registryFor, live: options.live, putBlob: options.putBlob, ...(options.profileStore ? { profileStore: options.profileStore } : {}) });
  const client = createRpcClient(transport);
  const events = createEventChannel<RunnerEvents>();
  const offApproval = runtime.events.subscribe("approval.requested", (approval) => { if (approval.binding.agentId === recorded.id) events.publish("approval", approval); });
  const offExited = transport.onExit(() => {
    events.publish("exited", { agentId: recorded.id, reason: "worker pipe closed" });
    void runtime.sessions.requireAgent(recorded.id).then(async (agent) => {
      if (agent.activeRunId) await runtime.sessions.recordInterruption(agent.id);
    }).catch(() => {});
  });
  const off = client.subscribe((event) => {
    if (event.type === "input_receipt") { const receipt = event.data as InputReceipt; if (receipt.agentId === recorded.id) options.onInputReceipt?.(receipt); return; }
    if (event.type === "transcript_changed" && event.agentId === recorded.id && typeof event.entryId === "string") { options.onTranscriptEntry?.(recorded.id, event.entryId); return; }
    if (event.type !== "runner_event" || !runnerEventNames.includes(event.event as keyof RunnerEvents)) return;
    const name = event.event as keyof RunnerEvents;
    events.publish(name, event.data as RunnerEvents[typeof name]);
  });
  const abort = (): void => { void client.close().catch(() => {}); };
  cancellation?.signal?.addEventListener("abort", abort, { once: true });
  try {
    await client.request("initialize", { protocol: 1, launch });
    const ready = object(await client.request("ready", {}));
    if (ready.agentId !== recorded.id || ready.protocol !== 1) throw new Error("Managed worker readiness identity mismatch.");
  } catch (error) { stopBroker(); off(); offApproval(); offExited(); await client.close(); throw error; }
  finally { cancellation?.signal?.removeEventListener("abort", abort); }
  const runner = createRpcRunner(recorded.id, client, events.source);
  return { ...runner, async close() { try { await runner.close(); } finally { stopBroker(); off(); offApproval(); offExited(); } } };
}

/** Worker-side facades carry DTOs only. No durable store handles or root credentials cross IPC. */
export async function runManagedWorker(transport: JsonlTransport, options: { extensions?: readonly ManagedExtension[]; hostFactory?: typeof createPiHost } = {}): Promise<void> {
  const initialization = await new Promise<{ id: string; launch: ManagedWorkerLaunch }>((resolve, reject) => {
    const timeout = setTimeout(() => { off(); offExit(); reject(new Error("Worker initialization timed out.")); }, 30_000);
    const off = transport.subscribe((raw) => {
      if (!raw || typeof raw !== "object") return;
      const message = raw as Record<string, unknown>;
      if (message.type !== "initialize" || typeof message.id !== "string") return;
      const data = object(message.data);
      if (data.protocol !== 1 || !data.launch) { reject(new Error("Unsupported worker initialization.")); return; }
      clearTimeout(timeout); off(); offExit(); resolve({ id: message.id, launch: data.launch as ManagedWorkerLaunch });
    });
    const offExit = transport.onExit(() => { clearTimeout(timeout); off(); reject(new Error("Parent closed during initialization.")); });
  });
  const launch = initialization.launch;
  if (launch.scope.agentId === launch.scope.rootAgentId || !launch.scope.parentId || launch.agent.id !== launch.scope.agentId) throw new Error("Only broker-owned child scopes may start in worker mode.");
  const client = createRpcClient(transport);
  const events = createEventChannel<HarnessEvents>();
  const call = (service: string, method: string, args: unknown[] = []) => client.request("broker", { service, method, args: JSON.parse(JSON.stringify(args, (key, value: unknown) => key === "signal" ? undefined : value)) as unknown[] }, longDeadline);
  const capabilities = object(await call("capabilities", "list"));
  const proxy = <T extends object>(service: string): T => {
    const methods = capabilities[service];
    if (!Array.isArray(methods) || methods.some((method) => typeof method !== "string" || !serviceMethods[service]?.includes(method))) throw new Error("Invalid broker service capabilities.");
    return createBrokerServiceProxy<T>(service, methods as string[], call);
  };
  const workspace = proxy<HarnessServices["workspace"]>("workspace");

  const remotePolicy = proxy<HarnessServices["policy"]>("policy");
  Object.defineProperty(remotePolicy, "bindApproval", { value: makeApprovalBinding });
  const sessions = proxy<HarnessServices["sessions"]>("sessions");
  const inputLocks = createKeyedLock();
  const withInputLock: HarnessServices["sessions"]["withInputLock"] = async (id, action) => inputLocks.withLock(id, async () => {
    const lease = object(await client.request("broker", { service: "input-lock", method: "acquire", agentId: id }, longDeadline));
    try { return await action(); }
    finally { await client.request("broker", { service: "input-lock", method: "release", lease: lease.lease }); }
  });
  const remoteSessions = new Proxy(sessions, { get(target, key) { return key === "withInputLock" ? withInputLock : Reflect.get(target, key); } });
  const commands = proxy<HarnessServices["commands"]>("commands");
  const { createSandboxToolRegistry } = await import("../../extensions/sandbox/index.ts");
  const localTools = createSandboxToolRegistry({ workspace, policy: remotePolicy, commands, putBlob: async (bytes) => await client.request("broker", { service: "blobs", method: "put", base64: Buffer.from(bytes).toString("base64") }) as BlobReference });
  const tools = new Proxy(localTools, { get(target, key) {
    if (key === "dispatch") return (agentId: string, toolId: string, args: import("../types.ts").JsonObject, cancellation?: Cancellation) => {
      cancellation?.signal?.throwIfAborted();
      if (["read", "list", "search", "write", "edit", "bash"].includes(toolId)) return call("tools", "dispatch", [agentId, toolId, args]);
      return target.dispatch(agentId, toolId, args, cancellation);
    };
    const value: unknown = Reflect.get(target, key, target);
    return typeof value === "function" ? value.bind(target) : value;
  } });
  tools.register({ capability: { id: "thread-read", kind: "other", operations: ["thread-read"], execution: "policy-backed", exposure: "indirect" }, async describeOperation() { throw new Error("Thread reads use the transcript authorization port."); }, async execute() { throw new Error("Thread reads are not a callable model tool."); } });
  let ownRunner: AgentRunner | undefined;
  const remoteRunners = new Map<string, AgentRunner>();
  const runnerFor = (id: string): AgentRunner => {
    if (ownRunner?.agentId === id) return ownRunner;
    let runner = remoteRunners.get(id);
    if (!runner) {
      const channel = createEventChannel<RunnerEvents>();
      const rpc = async (method: string, args: unknown[]) => client.request("broker", { service: "runners", method, agentId: id, args }, longDeadline);
      runner = { agentId: id, kind: "rpc", events: channel.source,
        submit: async (input) => await rpc("submit", [input]) as Awaited<ReturnType<AgentRunner["submit"]>>,
        promptUntilSettled: async (run, input) => await rpc("promptUntilSettled", [run, input]) as Awaited<ReturnType<AgentRunner["promptUntilSettled"]>>,
        clearQueuedInput: async () => await rpc("clearQueuedInput", []) as Awaited<ReturnType<AgentRunner["clearQueuedInput"]>>,
        abortAndWait: async () => { await rpc("abortAndWait", []); }, setVisibleTools: async (ids) => { await rpc("setVisibleTools", [ids]); }, async close() {},
      };
      remoteRunners.set(id, runner);
    }
    return runner;
  };
  const runners: RunnerRegistry = { for: runnerFor,
    async startChild(childLaunch) { await client.request("broker", { service: "runners", method: "startChild", launch: childLaunch }, longDeadline); return runnerFor(childLaunch.agent.id); },
    async openExistingSession(id) { await client.request("broker", { service: "runners", method: "openExistingSession", agentId: id }, longDeadline); return runnerFor(id); },
    async closeAll() { await ownRunner?.close(); },
  };
  const off = client.subscribe((event) => { if (event.type === "harness_event" && eventNames.includes(event.event as keyof HarnessEvents)) { const name = event.event as keyof HarnessEvents; events.publish(name, event.data as HarnessEvents[typeof name]); } });
  let server: ReturnType<typeof serveRunnerProtocol> | undefined;
  let protocolShutdown = false;
  const extensions = configureManagedExtensions(options.extensions ?? await loadManagedExtensions(), {
    profileStore: remoteProfileStore(launch.scope.configuration, (method, args) => call("profiles", method, args)),
  });
  const managed = await launchManaged({ mode: "rpc", scope: launch.scope, extensions,
    host: (options.hostFactory ?? createPiHost)({ requireExistingSession: "reopen" in launch,
      childContext: createChildContext({ sessions: remoteSessions, policy: remotePolicy, workspace,
        parentVisibleText: async () => await call("child-context", "parentVisibleText") as import("../runtime/child-context.ts").ParentVisibleText,
        verifyChain: async () => { await call("child-context", "verifyChain"); } }), onInputReceipt(receipt) { transport.send({ type: "input_receipt", data: receipt }); }, onTranscriptEntry(agentId, entryId) { transport.send({ type: "transcript_changed", agentId, entryId }); }, attach(runner) { ownRunner = runner; }, async rpc({ runner }) { server = serveRunnerProtocol(transport, runner, { async shutdown() { protocolShutdown = true; await managed.close(); } }); await server.wait(); } }),
    async createServices() { return { services: { workspace, policy: remotePolicy, sessions: remoteSessions, approvals: proxy("approvals"), transcripts: proxy("transcripts"), attachments: proxy("attachments"), commands, journal: proxy("journal"), runners, tools }, events: events.source, async dispose() { off(); if (!protocolShutdown) server?.close(); } }; },
  });
  const waiting = managed.wait();
  transport.send({ type: "response", id: initialization.id, success: true, data: { protocol: 1 } });
  try { await waiting; } finally { await managed.close(); await client.close(); }

}
