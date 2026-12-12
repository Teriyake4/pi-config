import { randomUUID, createHash } from "node:crypto";
import { realpath } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { join, resolve } from "node:path";
import { createEventChannel } from "../events.ts";
import type { HarnessEvents, HarnessRuntime, RuntimeLifetime } from "./index.ts";
import type { ManagedExtension } from "../pi/index.ts";
import { defineManagedExtension, EXTENSION_IDS } from "../pi/index.ts";
import { registerManagedProfiles } from "../pi/profile-registration.ts";
import { registerEditReview } from "../../extensions/edit-review/index.ts";
import type { EditReviewPorts } from "../review/contract.ts";
import { ToolProfilesController } from "../../extensions/tool-profiles/controller.ts";
import { ProfileStore } from "../profiles/store.ts";
import { availableProfile, BUILTIN_IDS } from "../profiles/schema.ts";
import type { ProfileStoreOptions } from "../profiles/store.ts";
import type { ProfileValidationContext } from "../profiles/schema.ts";
import { authorizeRepositoryMapAttachment } from "../../extensions/repository-map/index.ts";
import { createPiHost } from "../pi/host.ts";
import { assertSdkVersion, SDK_VERSION } from "../pi/sdk.ts";
import { createRunnerRegistry, createLazyRunner } from "../pi/runners.ts";
import { readManagedAgents, selectManagedRoot } from "../pi/recovery.ts";
import type { ManagedRunnerRegistry } from "../pi/runners.ts";
import { createPiTranscriptSource } from "../pi/transcripts.ts";
import { acquireManagedOwnerLock } from "../pi/private.ts";
import { openManagedAttachmentStorage } from "../pi/attachment-storage.ts";
import { ensurePrivateDirectory } from "../store/files.ts";
import { openMetadataStore } from "../sessions/metadata.ts";
import { createApprovalService } from "../sessions/approvals.ts";
import { activeOwnedChildRunIn, createSessionSupervisor } from "../sessions/supervisor.ts";
import { createTranscriptIndex } from "../sessions/transcripts.ts";
import type { AgentRecord, ManagedScope, AgentRunner } from "../sessions/index.ts";
import { createPolicyService, installedPolicyRevision } from "../policy/service.ts";
import type { ConcretePolicyService } from "../policy/service.ts";
import type { PolicySnapshot, ToolProfile } from "../policy/index.ts";
import { fingerprintJson } from "../policy/bindings.ts";
import { requireCachedChildCopy } from "./child-context.ts";
import { createWorkspaceServices } from "../workspace/service.ts";
import { assertSandboxSettingsValid, loadSandboxSettings } from "../policy/deny-list.ts";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import type { WorkspaceService, WorkspaceSnapshot } from "../workspace/index.ts";
import { launchManaged } from "./launcher.ts";
import type { ManagedLaunch } from "./launcher.ts";
import { privateStoreDirectory } from "./scopes.ts";
import type { ModelSelection } from "../types.ts";

export interface CompositionOptions {
  projectDirectory: string;
  model?: ModelSelection;
  resume?: string;
  /** Trusted transport injection for offline native-worker integration tests. */
  workerFactory?: typeof import("../pi/workers.ts").spawnManagedWorker;
  container?: { runtimePath: string; image: string };
  presentation?: "tui" | "console";
  /** Trusted bootstrap injection, not a third-party extension discovery path. */
  extensions?: readonly ManagedExtension[];
  workspaceFactory?: typeof createWorkspaceServices;
  hostFactory?: typeof createPiHost;
  profileStoreFactory?: (options: ProfileStoreOptions) => ProfileStore;
  /** Pi agent directory for global pi-config/sandbox.json; defaults to getAgentDir(). */
  agentDir?: string;
}

export interface ManagedExtensionAdapters extends EditReviewPorts {
  readonly profileStore: ProfileStore;
}

/** Preserve pinned identities/order while injecting concrete composition-only ports. */
export function configureManagedExtensions(extensions: readonly ManagedExtension[], adapters: ManagedExtensionAdapters): readonly ManagedExtension[] {
  return extensions.map((extension) => {
    if (extension.implementation !== "ready") return extension;
    if (extension.id === "edit-review") return defineManagedExtension("edit-review", (pi, runtime) => { registerEditReview(pi, runtime, adapters); });
    if (extension.id === "tool-profiles") return defineManagedExtension("tool-profiles", (pi, runtime) => {
      registerManagedProfiles(pi, runtime, new ToolProfilesController({ runtime, store: adapters.profileStore }), {
        // Bootstrap has already installed the selected, attenuated policy. Worker startup
        // can be inside its parent's input lock; never acquire that lock again over IPC.
        async startup() {
          const agent = await runtime.sessions.requireAgent(runtime.scope.agentId);
          const effective = await runtime.policy.effective(agent.id);
          const copy = await runtime.workspace.currentWorkingCopy(agent.id);
          const ceiling = await runtime.workspace.policyFor(agent.id);
          const context = { registry: runtime.tools, rootIds: copy.roots.map((root) => root.id) };
          const selected = (await adapters.profileStore.catalog(context, ceiling)).find((entry) => entry.id === agent.profileId);
          if (!selected || effective.profileId !== selected.id || effective.revision !== agent.policyRevision) throw new Error("Prepared startup profile does not match saved agent policy.");
          await runtime.tools.setIndirectPolicy(agent.id, effective);
          await runtime.runners.for(agent.id).setVisibleTools(runtime.tools.directToolsAllowedBy(effective));
          return { selected };
        },
      });
    });
    return extension;
  });
}

/** Constructor injection without worker filesystem access; contexts are rebuilt by the broker. */
export function remoteProfileStore(options: ProfileStoreOptions, call: (method: string, args: unknown[]) => Promise<unknown>): ProfileStore {
  class RemoteProfileStore extends ProfileStore {
    override async catalog(): Promise<readonly ToolProfile[]> { return await call("list", []) as readonly ToolProfile[]; }
    override async list(): Promise<readonly ToolProfile[]> {
      return (await this.catalog()).filter(profile => !BUILTIN_IDS.some(id => id === profile.id));
    }
    override async create(draft: unknown, _context: ProfileValidationContext): Promise<ToolProfile> { return await call("create", [draft]) as ToolProfile; }
    override async duplicate(source: ToolProfile, name: string, _context: ProfileValidationContext): Promise<ToolProfile> { return await call("duplicate", [source, name]) as ToolProfile; }
    override async upsert(profile: unknown, _context: ProfileValidationContext): Promise<ToolProfile> { return await call("upsert", [profile]) as ToolProfile; }
    override async update(): Promise<never> { throw new Error("Profile editing is not available over managed worker RPC."); }
    override async delete(): Promise<never> { throw new Error("Profile deletion is not available over managed worker RPC."); }
  }
  return new RemoteProfileStore(options);
}

/** Adapt the existing worker catalog RPC without giving workers filesystem access. */
export function brokerProfileStore(store: ProfileStore, options: ProfileStoreOptions, workspacePolicy: () => Promise<PolicySnapshot>): ProfileStore {
  class WorkerProfileStore extends ProfileStore {
    override async list(context: ProfileValidationContext): Promise<readonly ToolProfile[]> {
      return store.catalog(context, await workspacePolicy());
    }
    override create(...args: Parameters<ProfileStore["create"]>) { return store.create(...args); }
    override duplicate(...args: Parameters<ProfileStore["duplicate"]>) { return store.duplicate(...args); }
    override upsert(...args: Parameters<ProfileStore["upsert"]>) { return store.upsert(...args); }
  }
  return new WorkerProfileStore(options);
}

export async function loadManagedExtensions(): Promise<readonly ManagedExtension[]> {
  const modules = await Promise.all(EXTENSION_IDS.map((id) => import(new URL(`../../extensions/${id}/index.ts`, import.meta.url).href) as Promise<{ default: ManagedExtension }>));
  const extensions = modules.map((module) => module.default);
  if (extensions.some((extension, index) => extension.id !== EXTENSION_IDS[index])) throw new Error("Pinned managed extension identities do not match the executable.");
  const pending = extensions.filter((extension) => extension.implementation !== "ready").map((extension) => extension.id);
  if (pending.length) throw new Error(`All pinned managed extensions must be ready before launch. Pending: ${pending.join(", ")}.`);
  return extensions;
}

/** One broker owns workspace, policy, approvals and persistence. Workers never open these stores. */
export async function composeManaged(options: CompositionOptions): Promise<ManagedLaunch> {
  await assertSdkVersion();
  const extensions = options.extensions ?? await loadManagedExtensions();
  const project = await realpath(resolve(options.projectDirectory));
  const privateStore = privateStoreDirectory(project);
  await ensurePrivateDirectory(project, privateStore);
  const releaseOwner = await acquireManagedOwnerLock(privateStore);
  const cleanup: (() => Promise<void>)[] = [releaseOwner];
  let disposed: Promise<void> | undefined;
  const dispose = (): Promise<void> => {
    disposed ??= (async () => {
      const errors: unknown[] = [];
      for (const close of [...cleanup].reverse()) try { await close(); } catch (error) { errors.push(error); }
      if (errors.length) throw new AggregateError(errors, "Managed composition cleanup failed.");
    })();
    return disposed;
  };
  try {
    const events = createEventChannel<HarnessEvents>();
    const observerError = (): void => { process.stderr.write("Managed runtime observer failed.\n"); };
    const notify = <K extends keyof HarnessEvents>(name: K, event: HarnessEvents[K]): void => { for (const _error of events.publish(name, event)) observerError(); };
    const store = await openMetadataStore({ projectDirectory: project, privateStoreDirectory: privateStore });
    cleanup.push(() => store.close());
    let policy!: ConcretePolicyService;
    let sessions!: ReturnType<typeof createSessionSupervisor>;

    const savedAgents = await readManagedAgents(store);
    const savedRoot = options.resume ? selectManagedRoot(savedAgents, options.resume) : undefined;
    if (!savedRoot && !options.model) throw new Error("Explicit --provider and --model are required for a new root.");
    if (savedRoot && options.model && fingerprintJson(savedRoot.model) !== fingerprintJson(options.model)) throw new Error("Managed resume preserves the saved model; do not override it.");
    const rootId = savedRoot?.id ?? randomUUID();
    const profileStore = options.profileStoreFactory?.({ projectDirectory: project, privateStoreDirectory: privateStore }) ?? new ProfileStore({ projectDirectory: project, privateStoreDirectory: privateStore });
    const approvals = createApprovalService({
      store, events, onObserverError: observerError,
      currentPolicyRevision: async (id) => (await policy.effective(id)).revision,
      policyRevisionIn: installedPolicyRevision,
      childRuns: { rootId, activeRunIn: (draft, child) => !disposed ? activeOwnedChildRunIn(draft, rootId, child) : undefined },
      async authorizeActor(actor, approval) {
        if (actor !== rootId) return false;
        let agent = await sessions.requireAgent(approval.binding.agentId);
        while (agent.parentId) agent = await sessions.requireAgent(agent.parentId);
        return agent.id === rootId;
      },
    });
    cleanup.push(() => approvals.close());
    // Managed startup has no Pi project-trust decision: project sandbox.json is ignored (fail-closed to global + defaults).
    const sandboxSettings = loadSandboxSettings({ agentDir: options.agentDir ?? getAgentDir(), projectTrusted: false });
    assertSandboxSettingsValid(sandboxSettings);
    const workspaceBackend = await (options.workspaceFactory ?? createWorkspaceServices)({
      projectDirectory: project, sandboxSettings, privateDirectory: privateStore, events, onObserverError: observerError,
      policyResolver: (id) => policy.effective(id),
      withCurrentPolicyRevisions: (expected, commit) => policy.withCurrentRevisions(expected, commit),
      revalidateAuthorization: (authorization) => policy.revalidate(authorization),
      authorizeOperation: (request, cancellation) => policy.authorize(request, cancellation),
      async resolveThreadTarget(request, snapshot) {
        if (request.target.kind !== "thread" || request.agentId !== snapshot.agentId) throw new Error("Invalid thread target.");
        const source = await sessions.requireAgent(request.target.sourceAgentId);
        return { reference: request.target, fingerprint: fingerprintJson({ target: request.target, session: source.session.id, workspaceId: source.workspaceId }), canonicalPaths: [] };
      },
    });
    cleanup.push(() => workspaceBackend.close());
    const rootRule = { rootId: "project", relativePrefix: "", effect: "allow" as const };
    const profile: ToolProfile = { schemaVersion: 1, id: "write", name: "Write", tools: ["read", "list", "search", "write", "edit", ...(options.container ? ["bash"] : []), "subagents", "thread-read", "publish"], read: [rootRule], write: [rootRule], command: options.container ? "prompt" : "deny", commandNetwork: "off" };
    const bootstrapPolicies = new Map<string, PolicySnapshot>();
    policy = createPolicyService({
      workspacePolicyFor: async (id) => bootstrapPolicies.get(id) ?? await workspaceBackend.workspace.policyFor(id),
      store, approvals, events, onObserverError: observerError, sandboxSettings,
      resolveTarget: (request, snapshot) => workspaceBackend.workspace.resolveTarget(request, snapshot),
      async canReadThread(request) {
        if (request.target.kind !== "thread") return { outcome: "deny", reason: "Invalid thread target." };
        const receiver = await sessions.requireAgent(request.agentId);
        const source = await sessions.requireAgent(request.target.sourceAgentId);
        const agents = await sessions.listAgents(rootId);
        return receiver.workspaceId === source.workspaceId && agents.some((agent) => agent.id === receiver.id) && agents.some((agent) => agent.id === source.id) ? { outcome: "allow" } : { outcome: "deny", reason: "Thread is outside this managed tree." };
      },

    });
    const basePolicy = (id: string): PolicySnapshot => ({ schemaVersion: 1, agentId: id, revision: randomUUID(), profileId: profile.id, toolIds: profile.tools, read: profile.read, write: profile.write, command: profile.command, commandNetwork: "off" });
    const snapshots = new Map<string, WorkspaceSnapshot>();
    const prepared = new Map<string, WorkspaceSnapshot & { readonly strict?: boolean }>();
    // Only the broker may roll back a child after proving it was never registered.
    const { discardUnregisteredChildCopy: _discard, ...workspacePorts } = workspaceBackend.workspace;
    const workspace: WorkspaceService = {
      ...workspacePorts,
      async snapshotPermittedState(id) { const snapshot = await workspaceBackend.workspace.snapshotPermittedState(id); snapshots.set(id, snapshot); return snapshot; },
      async createChildCopy(id, base, snapshot, copyOptions) {
        const prior = prepared.get(id);
        if (prior) {
          if (fingerprintJson({ copyId: prior.copyId, revision: prior.revision, files: prior.files }) !== fingerprintJson({ copyId: base.copyId, revision: base.revision, files: base.files })) throw new Error("Child snapshot differs from its broker-prepared base.");
          return requireCachedChildCopy(await workspaceBackend.workspace.currentWorkingCopy(id), id, prior.strict, copyOptions);
        }
        const copy = await workspaceBackend.workspace.createChildCopy(id, base, snapshot, ...(copyOptions ? [copyOptions] : []));
        await sessions.bindChildResources(id, { workingCopyId: copy.id, policyRevision: snapshot.revision });
        prepared.set(id, { ...base, strict: copyOptions?.requireDetachedGit === true }); return copy;
      },
      async commandScope(id, snapshot) {
        const scope = await workspaceBackend.workspace.commandScope(id, snapshot);
        // HOME is supplied internally by the container backend, not an accepted request env key.
        const { HOME: _home, ...env } = scope.env;
        return { ...scope, env };
      },
    };
    const sessionReference = (id: string) => ({ id: randomUUID(), file: join(privateStore, "pi", id, "session.jsonl") });
    sessions = createSessionSupervisor({
      store, events, onObserverError: observerError, policyFor: (id) => policy.effective(id), cancelApprovals: (id) => approvals.cancelPendingFor(id),
      async prepareChild(input) {
        const parentCopy = await workspace.currentWorkingCopy(input.parent.id);
        const workspaceCeiling = await workspace.policyFor(input.parent.id);
        const context: ProfileValidationContext = { registry: tools, rootIds: parentCopy.roots.map((root) => root.id) };
        const catalog = await profileStore.catalog(context, workspaceCeiling);
        const selectedId = input.task.profileId ?? input.parent.profileId;
        const selected = catalog.find((entry) => entry.id === selectedId);
        if (!selected) throw new Error(`Unknown child profile: ${selectedId}. No profile fallback is permitted.`);
        const ceiling = { ...workspaceCeiling, agentId: input.id, revision: randomUUID() }; bootstrapPolicies.set(input.id, ceiling);
        const snapshot = await policy.resolve({ agentId: input.id, selected: availableProfile(selected, tools), workspace: ceiling, parentCeiling: input.ceiling });
        await policy.install(input.id, snapshot);
        const base = snapshots.get(input.parent.id) ?? await workspace.snapshotPermittedState(input.parent.id);
        const copy = await workspaceBackend.workspace.createChildCopy(input.id, base, snapshot, ...(input.childOptions?.isolation === "worktree" ? [{ requireDetachedGit: true }] : []));
        prepared.set(input.id, { ...base, strict: input.childOptions?.isolation === "worktree" }); bootstrapPolicies.delete(input.id);
        return { workingCopyId: copy.id, policy: snapshot, session: sessionReference(input.id) };
      },
    });
    await approvals.recoverAfterRestart(); await sessions.recoverAfterRestart();
    const launcherPath = fileURLToPath(new URL("../../bin/pi-harness.ts", import.meta.url));
    const revision = createHash("sha256").update(JSON.stringify({ pi: SDK_VERSION, extensions: extensions.map((extension) => extension.id), profile, container: options.container ?? null, launcherPath })).digest("hex");

    const { ContainerCommandBackend, createSandboxToolRegistry } = await import("../../extensions/sandbox/index.ts");
    const commands = options.container ? new ContainerCommandBackend({ ...options.container, uid: process.getuid?.() ?? 65534, gid: process.getgid?.() ?? 65534, projectDirectory: project, sandboxSettings, stagingDirectory: join(privateStore, "workspace", "copies"), revalidateAuthorization: (authorization) => policy.revalidate(authorization), permittedMounts: async (request) => (await workspace.commandScope(request.agentId, await policy.effective(request.agentId))).mounts }) : {
      async probe() { return { available: false, reason: "No container runtime/image explicitly configured; commands are denied." }; },
      async run() { throw new Error("Commands require an explicitly configured, locally available container runtime/image."); }, async cancelFor() {},
    };
    if (options.container) { const probe = await commands.probe(); if (!probe.available) throw new Error("Configured container isolation is unavailable; refusing managed startup."); }
    const tools = createSandboxToolRegistry({ workspace, policy, commands, putBlob: (bytes) => workspaceBackend.blobs.put(bytes) });
    tools.register({ capability: { id: "thread-read", kind: "other", operations: ["thread-read"], execution: "policy-backed", exposure: "indirect" }, async describeOperation() { throw new Error("Thread reads use the transcript authorization port."); }, async execute() { throw new Error("Thread reads are not a callable model tool."); } });
    const defaultManagedWriteTools = () => [...new Set([...tools.capabilities().map(tool => tool.id).sort(), ...profile.tools])];
    if (!savedRoot) {
      const rootCeiling = basePolicy(rootId); bootstrapPolicies.set(rootId, rootCeiling);
      const selected = (await profileStore.catalog({ registry: tools, rootIds: ["project"] }, rootCeiling, profile.tools))[0]!;
      const initial = await policy.resolve({ agentId: rootId, selected, workspace: rootCeiling });
      await policy.install(rootId, initial);
      const copy = await workspace.createRootCopy(rootId, [{ id: "project", workspaceId: "project", publishDirectory: project, publishTargetId: "project" }], initial, undefined, rootCeiling);
      await sessions.registerRoot({ id: rootId, level: 1, task: "Managed interactive session", model: options.model!, workspaceId: copy.workspaceId, workingCopyId: copy.id, session: sessionReference(rootId), profileId: initial.profileId, policyRevision: initial.revision, status: "idle", updatedAt: new Date().toISOString() });
      bootstrapPolicies.delete(rootId);
    }
    const live = new Map<string, AgentRunner>();
    const refreshPolicy = async (id: string): Promise<AgentRecord> => {
      const agent = await sessions.requireAgent(id);
      const copy = await workspace.currentWorkingCopy(id);
      if (copy.id !== agent.workingCopyId || copy.agentId !== id || copy.workspaceId !== agent.workspaceId) throw new Error("Managed resume working-copy ownership mismatch.");
      const ceiling = await workspace.policyFor(id);
      const context = { registry: tools, rootIds: copy.roots.map((root) => root.id) };
      const selected = (await profileStore.catalog(context, ceiling, defaultManagedWriteTools())).find((entry) => entry.id === agent.profileId);
      if (!selected) throw new Error("Managed resume saved profile is unavailable; no profile fallback is permitted.");
      const parentCeiling = await sessions.parentPermissionCeiling(id);
      const available = selected.id === "write" && !options.container ? { ...selected, command: "deny" as const } : selected;
      const effective = await policy.resolve({ agentId: id, selected: available, workspace: ceiling, ...(parentCeiling ? { parentCeiling } : {}) });
      await policy.install(id, effective); await sessions.setProfile(id, selected.id, effective.revision);
      await tools.setIndirectPolicy(id, effective);
      await live.get(id)?.setVisibleTools(tools.directToolsAllowedBy(effective));
      return sessions.requireAgent(id);
    };

    const root = await sessions.requireAgent(rootId);
    const scope: ManagedScope = { configuration: { id: "managed-pi-v1", revision, launcherPath, projectDirectory: project, privateStoreDirectory: privateStore, extensionIds: extensions.map((extension) => extension.id) }, rootAgentId: rootId, agentId: rootId, workingCopyId: root.workingCopyId, policyRevision: root.policyRevision };
    const transcripts = createTranscriptIndex({ source: createPiTranscriptSource({ sessions, rootAgentId: rootId, privateStoreDirectory: privateStore }), async canRead(receiver, source) {
      try { await policy.authorize({ id: randomUUID(), agentId: receiver, operation: "thread-read", toolId: "thread-read", target: { kind: "thread", sourceAgentId: source }, parameters: {} }); return true; } catch { return false; }
    } });
    const { createAttachmentService } = await import("../../extensions/context-attachments/index.ts");
    const attachmentStorage = await openManagedAttachmentStorage(project, privateStore);
    cleanup.push(() => attachmentStorage.persistence.close());
    const attachments = await createAttachmentService({ scope, workspace, policy, transcripts, ...attachmentStorage,
      async requireDestination(id) { await sessions.requireAgent(id); await policy.effective(id); },
      async requireGeneratedReadable(id, attachment) {
        if (attachment.source.producer !== "repository-map") throw new Error("Unknown generated context producer.");
        await authorizeRepositoryMapAttachment({ workspace, policy }, id, attachment);
      },
    });
    cleanup.push(() => attachments.close());
    const { spawnManagedWorker } = await import("../pi/workers.ts");
    let runtime!: HarnessRuntime;
    const observeInput = (runner: AgentRunner): void => {
      const off = runner.events.subscribe("input", (event) => { if (event.state !== "queued") notify("input.changed", { agentId: event.agentId, inputId: event.inputId, state: event.state }); });
      cleanup.push(async () => off());
    };
    const registries = new Map<string, ManagedRunnerRegistry>();
    const registryFor = (parentScope: ManagedScope): ManagedRunnerRegistry => {
      let registry = registries.get(parentScope.agentId);
      if (!registry) {
        registry = createRunnerRegistry({ scope: parentScope, sessions,
          async spawn(launch, cancellation) {
            const runner = await (options.workerFactory ?? spawnManagedWorker)({ launch, runtime, configurationRevision: revision, registryFor, live, profileStore: brokerProfileStore(profileStore, launch.scope.configuration, () => workspace.policyFor(launch.scope.agentId)), onInputReceipt: (receipt) => { notify("input.accepted", receipt); }, onTranscriptEntry: (agentId, through) => { notify("transcript.changed", { agentId, through }); }, putBlob: (bytes) => workspaceBackend.blobs.put(bytes) }, cancellation);
            live.set(runner.agentId, runner); observeInput(runner);
            const off = runner.events.subscribe("exited", () => { if (live.get(runner.agentId) === runner) live.delete(runner.agentId); off(); });
            return runner;
          },
          async reopen(id, cancellation) {
            const existing = live.get(id); if (existing) return existing;
            const chain: AgentRecord[] = []; let current = await sessions.requireAgent(id);
            while (true) { chain.unshift(current); if (!current.parentId) break; current = await sessions.requireAgent(current.parentId); }
            if (chain[0]?.id !== rootId) throw new Error("Managed resume agent is outside the selected tree.");
            for (const agent of chain) await refreshPolicy(agent.id);
            const agent = await sessions.requireAgent(id);
            const launch = { reopen: true as const, scope: { ...scope, agentId: id, parentId: agent.parentId!, workingCopyId: agent.workingCopyId, policyRevision: agent.policyRevision }, agent, parentCeiling: await policy.effective(agent.parentId!) };
            const runner = await (options.workerFactory ?? spawnManagedWorker)({ launch, runtime, configurationRevision: revision, registryFor, live, profileStore: brokerProfileStore(profileStore, launch.scope.configuration, () => workspace.policyFor(launch.scope.agentId)), onInputReceipt: (receipt) => notify("input.accepted", receipt), onTranscriptEntry: (agentId, through) => notify("transcript.changed", { agentId, through }), putBlob: (bytes) => workspaceBackend.blobs.put(bytes) }, cancellation);
            live.set(id, runner); observeInput(runner);
            const off = runner.events.subscribe("exited", () => { if (live.get(id) === runner) live.delete(id); off(); });
            return runner;
          },
        });
        registries.set(parentScope.agentId, registry);
      }
      return registry;
    };
    const rootRegistry = registryFor(scope);
    const known = new Set((await sessions.listAgents(rootId)).map((agent) => agent.id));
    const lazy = new Map<string, AgentRunner>();
    events.source.subscribe("agent.changed", (agent) => { if (agent.id === rootId || (agent.parentId && known.has(agent.parentId))) known.add(agent.id); });
    const reopen = async (id: string, cancellation?: import("../types.ts").Cancellation): Promise<AgentRunner> => {
      if (!known.has(id) || id === rootId) throw new Error("Managed resume target is not a child of the selected tree.");
      const agent = await sessions.requireAgent(id); const parent = await sessions.requireAgent(agent.parentId!);
      return registryFor({ ...scope, agentId: parent.id, ...(parent.parentId ? { parentId: parent.parentId } : {}), workingCopyId: parent.workingCopyId, policyRevision: parent.policyRevision }).openExistingSession(id, cancellation);
    };
    const runners = { ...rootRegistry,
      // Worker-backed RPC children expose no exact-run queue route; adding one would widen the
      // worker protocol's authority, so this host does not offer model steering.
      exactRunQueue: false,
      openExistingSession: reopen,
      for(id: string) {
        const runner = live.get(id); if (runner) return runner;
        if (!known.has(id) || id === rootId) throw new Error("No live managed runner for agent.");
        let deferred = lazy.get(id);
        if (!deferred) { deferred = createLazyRunner(id, (cancellation) => reopen(id, cancellation)); lazy.set(id, deferred); }
        return deferred;
      },
      async closeAll() { const result = await Promise.allSettled([...registries.values()].map((registry) => registry.closeAll())); const errors = result.filter((item) => item.status === "rejected").map((item) => item.reason); if (errors.length) throw new AggregateError(errors, "Worker cleanup failed."); },
    };
    const lifetime: RuntimeLifetime = { services: { workspace, policy, sessions, approvals, runners, transcripts, attachments, tools, commands, journal: workspaceBackend.journal }, events: events.source, dispose };
    const host = (options.hostFactory ?? createPiHost)({ presentation: options.presentation ?? "tui", requireExistingSession: !!savedRoot, async prepareHistory() {
          if (savedRoot) for (const agent of [...await sessions.listAgents(rootId)].sort((a, b) => a.level - b.level)) await refreshPolicy(agent.id);
        }, onInputReceipt(receipt) { notify("input.accepted", receipt); }, onTranscriptEntry(agentId, through) { notify("transcript.changed", { agentId, through }); }, attach(runner) { rootRegistry.attach(runner); live.set(runner.agentId, runner); observeInput(runner); } });
    const configuredExtensions = configureManagedExtensions(extensions, { profileStore, recover: (agentId, journalId) => workspaceBackend.recover(agentId, journalId) });
    const launch = await launchManaged({ mode: "interactive", scope, extensions: configuredExtensions, host, async createServices() { return lifetime; } });
    runtime = launch.runtime;
    return launch;
  } catch (error) { await dispose(); throw error; }
}
