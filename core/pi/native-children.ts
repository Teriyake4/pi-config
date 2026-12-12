import { requireSessionFile } from "../types.ts";
import { privateFile } from "./private.ts";
import { readRegularFile } from "../store/files.ts";
import { isPolicyAttenuated } from "../policy/rules.ts";
import { SDK_VERSION } from "./sdk.ts";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { createManagedHistoryProjection } from "./history.ts";
import { readNativeParentVisibleText } from "./native-history.ts";
import { createChildContext } from "../runtime/child-context.ts";
import type { ModelRegistry, ModelRuntime } from "@earendil-works/pi-coding-agent";
import type { HarnessRuntime } from "../runtime/index.ts";
import type { LiveChildTextSnapshot } from "./host.ts";
import type { NativeHostPorts } from "../runtime/native-services.ts";
import type { AgentRecord, AgentRunner, ChildLaunch, ManagedScope, RunnerRegistry } from "../sessions/index.ts";
import type { Cancellation } from "../types.ts";
import { assertChildLaunch } from "../runtime/scopes.ts";
import { launchManaged } from "../runtime/launcher.ts";

import { createLazyRunner } from "./runners.ts";
import { defineManagedExtension } from "./index.ts";
import type { ExtensionId, ManagedExtension } from "./index.ts";
import { registerManagedProfiles } from "./profile-registration.ts";
import { registerNativeSandboxAliases, registerNativeToolOverrides } from "./native-tools.ts";
import { createNativeSandboxToolRegistry } from "../runtime/native-sandbox.ts";
import type { ProfileStore } from "../profiles/store.ts";
import type { EditReviewPorts } from "../review/contract.ts";

interface NativeChildAdapters extends EditReviewPorts { profileStore: ProfileStore }
async function childExtensions(ids: readonly ExtensionId[], adapters: NativeChildAdapters): Promise<readonly ManagedExtension[]> {
  return Promise.all(ids.map(async id => {
    if (id === "sandbox") return defineManagedExtension(id, async (pi, runtime) => {
      const agent = await runtime.sessions.requireAgent(runtime.scope.agentId);
      registerNativeSandboxAliases(pi, { requireRuntime(context) {
        if (context.sessionManager.getSessionId() !== agent.session.id || context.sessionManager.getSessionFile() !== agent.session.file) throw new Error("Controlled child tool session binding mismatch.");
        return runtime;
      } });
    });
    if (id === "edit-review") {
      const { registerEditReview } = await import(new URL("../../extensions/edit-review/index.ts", import.meta.url).href) as typeof import("../../extensions/edit-review/index.ts");
      return defineManagedExtension(id, (pi, runtime) => { registerEditReview(pi, runtime, adapters); });
    }
    if (id === "tool-profiles") {
      const { ToolProfilesController } = await import(new URL("../../extensions/tool-profiles/controller.ts", import.meta.url).href) as typeof import("../../extensions/tool-profiles/controller.ts");
      return defineManagedExtension(id, (pi, runtime) => {
        registerManagedProfiles(pi, runtime, new ToolProfilesController({ runtime, store: adapters.profileStore }), {
          // Prepared policy is already installed; activation would reacquire the parent's input lock.
          async startup() {
            const agent = await runtime.sessions.requireAgent(runtime.scope.agentId);
            const effective = await runtime.policy.effective(agent.id), copy = await runtime.workspace.currentWorkingCopy(agent.id);
            const ceiling = await runtime.workspace.policyFor(agent.id);
            const context = { registry: runtime.tools, rootIds: copy.roots.map(root => root.id) };
            const selected = (await adapters.profileStore.catalog(context, ceiling)).find(profile => profile.id === agent.profileId);
            if (!selected || effective.profileId !== selected.id || effective.revision !== agent.policyRevision) throw new Error("Prepared child profile differs from saved policy; no reset is permitted.");
            return { selected };
          },
        });
      });
    }
    const { default: extension } = await import(new URL(`../../extensions/${id}/index.ts`, import.meta.url).href) as { default: ManagedExtension };
    if (extension.id !== id || extension.implementation !== "ready") throw new Error(`Invalid controlled child adapter: ${id}`);
    return extension;
  }));
}

type NativeModelContext = Parameters<ModelRegistry["streamSimple"]>[1];
/** Pi 1.4's Agent loop supplies a normalized transcript, not Context.tools. Resolve
 * its live tool deltas into the public compatibility field expected by configured
 * model runtimes. Strip deltas ONLY from this request view so normalization cannot
 * prepend duplicate declarations. Executable tools remain the child Agent's registry.
 */
function childModelContext(context: NativeModelContext): NativeModelContext {
  const tools = new Map((context.tools ?? []).map(tool => [tool.name, tool]));
  for (const message of context.messages) {
    if (message.role !== "system") continue;
    for (const tool of message.toolsRemoved ?? []) tools.delete(tool.name);
    for (const tool of message.toolsAdded ?? []) tools.set(tool.name, tool);
  }
  return { ...context, tools: [...tools.values()], messages: context.messages.map(message => {
    if (message.role !== "system") return message;
    const { toolsAdded: _added, toolsRemoved: _removed, ...rest } = message;
    return rest;
  }) };
}

/** A pinned-SDK compatibility facade over PUBLIC native registry methods. No auth
 * files, private runtime fields, environment keys, or credentials cross a worker IPC.
 * Unknown ModelRuntime operations reject instead of selecting an insecure fallback.
 */
export function nativeChildModelRuntime(registry: ModelRegistry): ModelRuntime {
  const modelFor = (provider: string, id?: string) => id ? registry.find(provider, id) : registry.getAll().find(model => model.provider === provider);
  const facade: Record<string, unknown> = {
    getModel: (provider: string, id: string) => modelFor(provider, id),
    getPhysicalModel: (provider: string, id: string) => { const model = modelFor(provider, id); return model?.api === "pi-virtual" ? undefined : model; },
    getModels: (provider?: string) => registry.getAll().filter(model => !provider || model.provider === provider),
    getAvailableSnapshot: () => registry.getAvailable(),
    getAvailable: async () => registry.getAvailable(),
    getModelsOfType: registry.getModelsOfType.bind(registry), getModelOfType: registry.getModelOfType.bind(registry),
    getAvailableOfType: registry.getAvailableOfType.bind(registry),
    classify: registry.classify.bind(registry), generateImages: registry.generateImages.bind(registry),
    getProviders: () => [...new Set(registry.getAll().map(model => model.provider))].map(provider => registry.getProvider(provider)).filter(Boolean),
    getProvider: (provider: string) => registry.getProvider(provider),
    getError: () => registry.getError(),
    getRegisteredProviderConfig: (provider: string) => registry.getRegisteredProviderConfig(provider),
    getRegisteredNativeProvider: (provider: string) => registry.getRegisteredNativeProvider(provider),
    getRegisteredProviderIds: () => registry.getRegisteredProviderIds(),
    hasConfiguredAuth: (provider: string) => { const model = modelFor(provider); return !!model && registry.hasConfiguredAuth(model); },
    isUsingOAuth: (provider: string) => { const model = modelFor(provider); return !!model && registry.isUsingOAuth(model); },
    getProviderAuthStatus: (provider: string) => registry.getProviderAuthStatus(provider),
    checkAuth: (provider: string) => registry.getProviderAuth(provider),
    async getAuth(model: Parameters<ModelRegistry["getApiKeyAndHeaders"]>[0] | string, options?: { signal?: AbortSignal }) {
      options?.signal?.throwIfAborted();
      if (typeof model === "string") return registry.getProviderAuth(model);
      const result = await registry.getApiKeyAndHeaders(model);
      options?.signal?.throwIfAborted();
      if (!result.ok) throw new Error("Native Pi authentication is unavailable for this child; use the native /login and model controls.");
      return { auth: { apiKey: result.apiKey, headers: result.headers, baseUrl: result.baseUrl }, env: result.env };
    },
    streamSimple: (model: Parameters<ModelRegistry["streamSimple"]>[0], context: NativeModelContext, options: Parameters<ModelRegistry["streamSimple"]>[2]) => registry.streamSimple(model, childModelContext(context), options),
    stream: (model: Parameters<ModelRegistry["stream"]>[0], context: NativeModelContext, options: Parameters<ModelRegistry["stream"]>[2]) => registry.stream(model, childModelContext(context), options),
    async resolveModel(model: { api: string }, _messages: unknown, options: { thinkingLevel: string }) {
      if (model.api === "pi-virtual") throw new Error("Controlled children cannot route virtual models through the public native registry; select a physical model in Pi.");
      return { model, thinkingLevel: options.thinkingLevel };
    },
  };
  // ModelRuntime has nominal private members. The concrete child SDK constructor
  // requires it, while public ModelRegistry exposes the request/auth operations.
  // This single version-checked boundary deliberately fails every unsupported call.
  return new Proxy(facade, { get(target, key) {
    if (key === "then") return undefined;
    if (typeof key !== "string" || key in target) return Reflect.get(target, key);
    return () => { throw new Error(`Unsupported public native child model-runtime operation: ${key}`); };
  } }) as unknown as ModelRuntime;
}

export function nativeConfiguration(project: string, privateStore: string, extensionIds: readonly string[]): ManagedScope["configuration"] {
  return { id: "native-pi-children-v1", revision: createHash("sha256").update(JSON.stringify({ pi: SDK_VERSION, project, extensionIds })).digest("hex"),
    // Compatibility identity for the controlled child contract, never a root launcher.
    launcherPath: fileURLToPath(import.meta.url), projectDirectory: project, privateStoreDirectory: privateStore, extensionIds };
}

/** Controlled SDK children run in the trusted plugin process. Only their commands
 * enter the OS sandbox. Root Pi, plugin JavaScript and provider/auth are trusted.
 */
export async function createNativeChildren(options: {
  host: NativeHostPorts;
  runtime(): HarnessRuntime;
  refreshPolicy(id: string): Promise<AgentRecord>;
  /** Issuer-owned authority crosses loader boundaries as an object, never a private-map lookup. */
  escalation: import("../execution/escalation.ts").EscalationAuthority;
  adapters: NativeChildAdapters;
  featureIds: readonly ExtensionId[];
  putBlob(bytes: Uint8Array): Promise<import("../types.ts").BlobReference>;
  onAttach?(runner: AgentRunner, tools: import("../tools/index.ts").ToolRegistry): void;
  notify<K extends keyof import("../runtime/index.ts").HarnessEvents>(name: K, event: import("../runtime/index.ts").HarnessEvents[K]): void;
}): Promise<RunnerRegistry & { readLiveChildText(id: string, runId: string): Promise<LiveChildTextSnapshot | undefined> }> {
  let adapters: Promise<readonly ManagedExtension[]> | undefined;
  const models = nativeChildModelRuntime(options.host.context.modelRegistry);
  const live = new Map<string, AgentRunner>();
  const liveResources = new WeakMap<AgentRunner, AgentRecord>();
  const readers = new WeakMap<AgentRunner, (runId: string) => Promise<LiveChildTextSnapshot | undefined>>();
  const liveHistory = new WeakMap<AgentRunner, (saved: SessionManager) => void>();
  const closingChildren = new Set<string>();
  const opening = new Map<string, Promise<AgentRunner>>();
  const deferred = new Map<string, AgentRunner>();
  let closed = false;
  const rootId = options.host.binding.rootAgentId;
  const requireLifetime = (cancellation?: Cancellation): void => {
    if (closed) throw new Error("Native children are closed.");
    options.host.signal.throwIfAborted();
    cancellation?.signal?.throwIfAborted();
  };
  const chainFor = async (owner: string, id: string): Promise<AgentRecord[]> => {
    const sessions = options.runtime().sessions;
    const chain = [await sessions.requireAgent(id)];
    while (chain[0]!.parentId) {
      if (chain.length >= 3) throw new Error("Invalid native child ownership chain.");
      chain.unshift(await sessions.requireAgent(chain[0]!.parentId!));
    }
    if (chain[0]!.id !== rootId || id === owner || !chain.some(agent => agent.id === owner) ||
        (owner !== rootId && chain.at(-1)!.parentId !== owner)) throw new Error("Native child runner is outside the requesting subtree.");
    return chain;
  };
  const requireDescendant = async (owner: string, id: string) => (await chainFor(owner, id)).at(-1)!;
  const sameResources = (a: AgentRecord, b: AgentRecord) => a.parentId === b.parentId && a.workingCopyId === b.workingCopyId &&
    a.workspaceId === b.workspaceId && a.session.id === b.session.id && a.session.file === b.session.file &&
    a.model.id === b.model.id && a.model.provider === b.model.provider;
  const validateAuthority = async (chain: readonly AgentRecord[]): Promise<void> => {
    const runtime = options.runtime();
    let parent;
    for (const agent of chain) {
      const effective = await runtime.policy.effective(agent.id);
      if (effective.agentId !== agent.id || effective.revision !== agent.policyRevision) throw new Error("Saved child policy binding is stale.");
      if (parent) {
        const copy = await runtime.workspace.currentWorkingCopy(agent.id);
        const ceiling = await runtime.sessions.parentPermissionCeiling(agent.id);
        if (copy.agentId !== agent.id || copy.id !== agent.workingCopyId || copy.workspaceId !== agent.workspaceId ||
            ceiling?.agentId !== parent.agentId || !isPolicyAttenuated(effective, ceiling) || !isPolicyAttenuated(effective, parent) ||
            !isPolicyAttenuated(effective, await runtime.workspace.policyFor(agent.id))) throw new Error("Saved child authority or working copy is unavailable.");
      }
      parent = effective;
    }
  };
  const validateSaved = async (owner: string, recorded: AgentRecord): Promise<AgentRecord> => {
    const chain = await chainFor(owner, recorded.id);
    const current = chain.at(-1)!;
    if (!sameResources(recorded, current) || current.activeRunId || !["idle", "completed", "failed", "interrupted"].includes(current.status)) {
      throw new Error("Saved child resources or settled state changed during reopen.");
    }
    await validateAuthority(chain);
    return current;
  };
  const open = async (owner: string, id: string, launch?: ChildLaunch, cancellation?: Cancellation): Promise<AgentRunner> => {
    requireLifetime(cancellation);
    const recorded = await requireDescendant(owner, id);
    requireLifetime(cancellation);
    const start = async (): Promise<AgentRunner> => {
      const runtime = options.runtime();
      let agent = recorded;
      if (!launch) {
        if (recorded.activeRunId || !["idle", "completed", "failed", "interrupted"].includes(recorded.status)) throw new Error("Explicit child reopen requires a settled saved session.");
        await privateFile(runtime.scope.configuration.privateStoreDirectory, requireSessionFile(recorded.session));
        const raw = await readRegularFile(requireSessionFile(recorded.session), 32 * 1024 * 1024, { privateMode: true });
        let entries: unknown[];
        try { entries = raw.toString("utf8").trimEnd().split("\n").map(line => JSON.parse(line)); }
        catch { throw new Error("Saved child transcript is corrupt."); }
        const [header, ...rest] = entries as ({ type?: string; id?: string } | null)[];
        if (header?.type !== "session" || header.id !== recorded.session.id || rest.some(entry => !entry || typeof entry.type !== "string" || typeof entry.id !== "string")) throw new Error("Saved child transcript is corrupt or has a different identity.");
        for (const item of (await chainFor(owner, id)).slice(1)) {
          requireLifetime(cancellation);
          await options.refreshPolicy(item.id);
        }
        agent = await validateSaved(owner, recorded);
      }
      requireLifetime(cancellation);
      const scope: ManagedScope = { ...runtime.scope, agentId: id, ...(agent.parentId ? { parentId: agent.parentId } : {}), workingCopyId: agent.workingCopyId, policyRevision: agent.policyRevision };
      if (launch) {
        const parent = await runtime.sessions.requireAgent(owner);
        assertChildLaunch({ ...runtime.scope, agentId: owner, ...(parent.parentId ? { parentId: parent.parentId } : {}), workingCopyId: parent.workingCopyId, policyRevision: parent.policyRevision }, parent, launch);
        // Refresh may legitimately rotate a policy revision, but immutable resources
        // and the broker-owned reserved run must still match exactly.
        if (launch.agent.id !== agent.id || launch.agent.session.id !== agent.session.id || launch.agent.session.file !== agent.session.file || launch.agent.workingCopyId !== agent.workingCopyId || launch.run.id !== agent.activeRunId) throw new Error("Native child launch resources differ from the broker reservation.");
      }
      if (closingChildren.has(id)) throw new Error("Child runner is still closing.");
      const existing = live.get(id);
      if (existing) {
        if (!sameResources(liveResources.get(existing)!, agent)) throw new Error("Live child runner does not match the saved resources.");
        if (!launch) {
          const saved = SessionManager.open(requireSessionFile(agent.session));
          liveHistory.get(existing)!(saved);
          await createManagedHistoryProjection({ ...runtime, scope }, saved);
        }
        requireLifetime(cancellation);
        return existing;
      }
      const extensions = await (adapters ??= childExtensions(options.featureIds, options.adapters));
      requireLifetime(cancellation);
      const tools = createNativeSandboxToolRegistry({ workspace: runtime.workspace, policy: runtime.policy, commands: runtime.commands, escalation: options.escalation,
        putBlob: options.putBlob });
      tools.register({ capability: { id: "thread-read", kind: "other", operations: ["thread-read"], execution: "policy-backed", exposure: "indirect" },
        async describeOperation() { throw new Error("Thread reads use the authorized transcript port."); }, async execute() { throw new Error("Not a model tool."); } });
      // Managed feature factories above are Node ESM imports. Load their controlled
      // host in that SAME graph, even when this bootstrap came from jiti, so input
      // AsyncLocalStorage and history issuer brands cannot split across loaders.
      const { createPiHost } = await import(new URL("./host.ts", import.meta.url).href) as typeof import("./host.ts");
      let attached!: AgentRunner;
      let readPartial: ((runId: string) => Promise<LiveChildTextSnapshot | undefined>) | undefined;
      let verifyHistory!: (saved: SessionManager) => void;
      let launched: Awaited<ReturnType<typeof launchManaged>> | undefined;
      try {
        const host = createPiHost({ models, requireExistingSession: !launch, controlledChildQueue: {
            ...(options.featureIds.includes("subagents") ? { liveText: {
              bind(read) { readPartial = read; },
              changed(runId) { if (!closed && !options.host.signal.aborted) options.notify("child.live.changed", { agentId: id, runId }); },
            } } : {}),
            bindHistory(verify) { verifyHistory = verify; },
            async validateRun(runId, starting) {
              requireLifetime();
              const chain = await chainFor(owner, id);
              await validateAuthority(chain);
              const current = await runtime.sessions.requireAgent(id);
              if (!sameResources(agent, current) || current.policyRevision !== chain.at(-1)!.policyRevision ||
                  current.activeRunId !== runId || !(starting ? ["starting", "running"] : ["running", "waiting-approval"]).includes(current.status)) throw new Error("Child run or its authority changed before enqueue.");
              requireLifetime();
            },
          },
          // Request-local inheritance/skills; parent text comes only from the fixed direct-parent endpoint.
          childContext: createChildContext({ sessions: runtime.sessions, policy: runtime.policy, workspace: runtime.workspace,
            parentVisibleText: childId => { if (childId !== id) throw new Error("Child context endpoint is self-scoped."); return readNativeParentVisibleText({ host: options.host, runtime, privateStoreDirectory: runtime.scope.configuration.privateStoreDirectory }, id); } }),
          attach(runner) { attached = runner; },
          onInputReceipt(receipt) { options.notify("input.accepted", receipt); },
          onTranscriptEntry(agentId, through) { options.notify("transcript.changed", { agentId, through }); },
          ...(options.featureIds.includes("subagents") ? { onRunMetrics(metrics: import("../runtime/index.ts").ChildRunMetrics) {
            if (!closed && !options.host.signal.aborted && metrics.agentId === id) options.notify("child.metrics.changed", metrics);
          } } : {}),
          // The child protocol is internal/in-process. Never start the unrestricted CLI RPC dispatcher.
          async rpc() {},
        });
        await tools.setIndirectPolicy(id, await runtime.policy.effective(id));
        launched = await launchManaged({ mode: "rpc", scope, extensions,
          host: { ...host, start(request) {
            return host.start({ ...request, extensions: [{ name: "native-child-tools", factory(pi) {
              registerNativeToolOverrides(pi, { ...(request.subagentTools ? { subagentTools: request.subagentTools } : {}), requireRuntime(context) {
                requireLifetime();
                if (context.sessionManager.getSessionId() !== agent.session.id || context.sessionManager.getSessionFile() !== agent.session.file) throw new Error("Controlled child tool session binding mismatch.");
                return request.runtime;
              } }, { managedShell: true });
            } }, ...request.extensions] });
          } },
          async createServices() {
            const { native, ...services } = runtime;
            // Controlled extensions retain their own tool routes, not root chat authority.
            const { sendChildInput: _send, readLiveChildText: _read, externalTools: _external, visibleToolIds: _visibility, ...childPorts } = native!;
            return { services: { ...services, native: childPorts, tools, runners: { ...registryFor(id), for: target => target === id && attached ? attached : registryFor(id).for(target) } }, events: runtime.events, async dispose() {} };
          },
        });
        if (!launch) await validateSaved(owner, recorded);
        requireLifetime(cancellation);
        let closing: Promise<void> | undefined;
        const active = launched;
        const runner: AgentRunner = { ...attached, close() {
          if (!closing) {
            closingChildren.add(id);
            closing = active.close().finally(() => { live.delete(id); closingChildren.delete(id); });
          }
          return closing;
        } };
        options.onAttach?.(runner, tools);
        liveResources.set(runner, agent);
        if (readPartial) readers.set(runner, readPartial);
        liveHistory.set(runner, verifyHistory);
        live.set(id, runner);
        return runner;
      } catch (error) { await launched?.close(); throw error; }
    };
    // Shared startup cannot transfer a previous caller's authority or cancellation.
    let pending = opening.get(id);
    if (!pending) { pending = start().finally(() => opening.delete(id)); opening.set(id, pending); }
    try {
      const runner = await pending;
      requireLifetime(cancellation);
      if (!launch) await validateSaved(owner, recorded);
      else {
        const current = await requireDescendant(owner, id);
        if (!sameResources(current, launch.agent) || current.activeRunId !== launch.run.id) throw new Error("Child launch reservation changed during startup.");
      }
      requireLifetime(cancellation);
      if (closingChildren.has(id) || live.get(id) !== runner) throw new Error("Child runner closed during open.");
      return runner;
    } catch (error) {
      if (!launch && !closed && !options.host.signal.aborted && !cancellation?.signal?.aborted) {
        options.host.history.appendMetadata("harness.child-reopen-unavailable.v1", { agentId: id, sessionId: recorded.session.id });
        throw new Error(`Saved child ${id} is unavailable: ${error instanceof Error ? error.message : "reopen failed"}`, { cause: error });
      }
      throw error;
    }
  };

  const registryFor = (owner: string): RunnerRegistry => ({
    for(id) {
      const key = `${owner}:${id}`;
      let runner = deferred.get(key);
      if (!runner) { runner = createLazyRunner(id, cancellation => open(owner, id, undefined, cancellation), async () => {
        requireLifetime();
        await requireDescendant(owner, id);
        requireLifetime();
        return closingChildren.has(id) ? undefined : live.get(id);
      }); deferred.set(key, runner); }
      return runner;
    },
    async startChild(launch, cancellation) {
      const parent = await options.runtime().sessions.requireAgent(owner);
      const scope = options.runtime().scope;
      assertChildLaunch({ ...scope, agentId: owner, ...(parent.parentId ? { parentId: parent.parentId } : {}), workingCopyId: parent.workingCopyId, policyRevision: parent.policyRevision }, parent, launch);
      const recorded = await options.runtime().sessions.requireAgent(launch.agent.id);
      if (JSON.stringify(recorded) !== JSON.stringify(launch.agent)) throw new Error("Child launch differs from its persisted reservation.");
      return open(owner, launch.agent.id, launch, cancellation);
    },
    async openExistingSession(id, cancellation) {
      const agent = await options.runtime().sessions.requireAgent(id);
      if (agent.parentId !== owner) throw new Error("Existing child session has a different parent.");
      return open(owner, id, undefined, cancellation);
    },
    ...(owner === rootId ? { openControlledDescendant(id: string, cancellation?: Cancellation) {
      return open(owner, id, undefined, cancellation);
    } } : {}),
    async closeAll() {
      if (owner === rootId) closed = true;
      const pending: Promise<AgentRunner>[] = [];
      for (const [id, promise] of opening) {
        try { await requireDescendant(owner, id); pending.push(promise); } catch { /* Never await this owner's own startup from its rollback. */ }
      }
      await Promise.allSettled(pending);
      const selected: AgentRunner[] = [];
      for (const runner of live.values()) {
        try { await requireDescendant(owner, runner.agentId); selected.push(runner); } catch { /* Other subtrees stay owned by their parent. */ }
      }
      const results = await Promise.allSettled(selected.map(runner => runner.close()));
      const errors = results.filter(result => result.status === "rejected").map(result => result.reason);
      if (errors.length) throw new AggregateError(errors, "Native child cleanup failed.");
    },
  });
return { ...registryFor(rootId), async readLiveChildText(id, runId) {
    requireLifetime();
    const runner = live.get(id);
    if (!runner || closingChildren.has(id)) return undefined;
    const child = await requireDescendant(rootId, id);
    if (child.activeRunId !== runId || !sameResources(child, liveResources.get(runner)!)) return undefined;
    const snapshot = await readers.get(runner)?.(runId);
    requireLifetime();
    if (!snapshot) return undefined;
    const isCurrent = () => live.get(id) === runner && !closingChildren.has(id) && snapshot.isCurrent();
    return isCurrent() ? { text: snapshot.text, isCurrent } : undefined;
  } };
}
