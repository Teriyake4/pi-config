import type { PublishTransaction } from "../workspace/index.ts";
import { randomUUID } from "node:crypto";
import { realpath } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import { createEventChannel } from "../events.ts";
import type { HarnessEvents, HarnessRuntime } from "./index.ts";
import { assembleNativeRuntime, createNativeServiceFactory } from "./native-services.ts";
import type { NativeRetryProposal, NativeRuntimePorts, NativeServiceFactory } from "./native-services.ts";
import { privateStoreDirectory } from "./scopes.ts";
import { EXTENSION_IDS } from "../pi/index.ts";
import { assertSdkVersion } from "../pi/sdk.ts";
import { nativeSessionBinding } from "../pi/native-coordinator.ts";
import { createNativeRootRunner, onNativeEvent } from "../pi/native-root.ts";
import { createNativeChildren, nativeConfiguration } from "../pi/native-children.ts";
import { captureNativeAuthority, createNativeTranscriptSource, nativeAssistantRecorder, requirePriorNativeRoot } from "../pi/native-history.ts";
import { acquireManagedOwnerLock } from "../pi/private.ts";
import { readManagedAgents } from "../pi/recovery.ts";
import { openManagedAttachmentStorage } from "../pi/attachment-storage.ts";
import { ensurePrivateDirectory, inside } from "../store/files.ts";
import { memoryMetadataStore, openMetadataStore } from "../sessions/metadata.ts";
import { createApprovalService } from "../sessions/approvals.ts";
import { activeOwnedChildRunIn, createSessionSupervisor, initializeSessionMetadata } from "../sessions/supervisor.ts";
import { SubagentController } from "../sessions/child-controls.ts";
import { createTranscriptIndex } from "../sessions/transcripts.ts";
import type { AgentGroup, AgentRecord, AgentRunner, ManagedScope } from "../sessions/index.ts";
import { createPolicyService, installedPolicyRevision } from "../policy/service.ts";
import type { ConcretePolicyService } from "../policy/service.ts";
import { fingerprintJson } from "../policy/bindings.ts";
import { requireCachedChildCopy } from "./child-context.ts";
import { intersectRules, isPolicyAttenuated, restrict } from "../policy/rules.ts";
import type { PolicySnapshot, ToolProfile } from "../policy/index.ts";
import { createWorkspaceServices } from "../workspace/service.ts";
import { WorkingCopyNotFoundError, WorkspacePermissionError } from "../workspace/paths.ts";
import type { CommandBackend, CommandRequest, WorkingCopy, WorkspaceService, WorkspaceSnapshot } from "../workspace/index.ts";
import { ProfileStore } from "../profiles/store.ts";
import { nativeProfilePreferences } from "../profiles/preference.ts";
import { availableProfile, externalToolName, isNativeProfileToolId, isPiManagedToolName, originalAskProfile } from "../profiles/schema.ts";
import { APPROVAL_DESCRIPTION_MAX, assertPresentable, nativeApprovalPrompt, nativeChildApprovalPrompt, nativeNetworkPrompt, selectNetworkPrompt } from "../pi/approval-prompt.ts";
import { isNativeSandboxAlias, nativeExternalTools, nativeRootToolRegistry, nativeSandboxAlias, piManagedTools } from "../pi/native-tools.ts";
import { piToolNamesFor } from "../tools/index.ts";
import type { ProfileStoreOptions } from "../profiles/store.ts";
import { createAttachmentService } from "../attachments/service.ts";
import { UnavailableAttachmentReferenceError } from "../attachments/index.ts";

import { createNativeSandboxToolRegistry } from "./native-sandbox.ts";
import { EscalationAuthority } from "../execution/escalation.ts";
import { UnsandboxedOnceExecutor } from "../execution/escalation-executor.ts";
import { createNativeRetryBackend, nativeScopedRetry } from "../execution/native-command-backend.ts";
import { DefaultNativeSupervisor, OsCommandBackend } from "../execution/os-backend.ts";
import { SANDBOX_UNAVAILABLE_SUFFIX } from "../execution/setup-diagnostics.ts";
import { loadSandboxSettings, SandboxConfigError } from "../policy/deny-list.ts";
import { EMPTY_NETWORK_SETTINGS, NetworkPermissions } from "../policy/network.ts";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import type { OsCommandBackendOptions, PrepareLiveCommand } from "../execution/os-backend.ts";

type LiveCommandWorkspace = WorkspaceService & { prepareLiveCommand?: PrepareLiveCommand };

/** Startup root binding and profile refresh need copy identity, roots and review mode only, never a
 * scan revision; compat-injected workspaces without the metadata API fall back to the full copy. */
const workingCopyMetadata = (workspace: WorkspaceService, id: string): Promise<Omit<WorkingCopy, "revision">> =>
  workspace.currentWorkingCopyMetadata ? workspace.currentWorkingCopyMetadata(id) : workspace.currentWorkingCopy(id);

export interface NativeCompositionOptions {
  /** Trusted bootstrap injection only; never populated from tool or prompt arguments. */
  workspaceFactory?: typeof createWorkspaceServices;
  profileStoreFactory?: (options: ProfileStoreOptions) => ProfileStore;
  /** Pi agent directory for global pi-config/sandbox.json; defaults to getAgentDir(). */
  agentDir?: string;
  os?: Pick<OsCommandBackendOptions, "supervisor" | "runtimeModule" | "systemReadPaths" | "toolchainRoots" | "approvedHosts" | "setupProbe">;
  /** Explicit service seam for deterministic offline adapter tests. No host fallback. */
  commandBackend?: (options: OsCommandBackendOptions) => CommandBackend;

  /** Trusted sparse-root capability override for deterministic native tests. Defaults on only for
   * macOS TUI live roots using the built-in verified read-only command backend. */
  sparseLiveRoots?: boolean;
  /** Launch-time switch for user-initiated context Fetch. Enabled unless explicitly `false`
   * (production: `PI_CONTEXT_FETCH=0`). Does not change commandNetwork, sandbox ceilings,
   * children or shell egress. */
  contextFetch?: boolean;
}
export interface NativeWorkspaceService extends WorkspaceService {
  recover(id: string, journalId: string, cancellation?: import("../types.ts").Cancellation, confirmed?: PublishTransaction): Promise<PublishTransaction>;
}

/** Feature registration can obtain the concrete same-lifetime edit-review recovery port. */
export function nativeRecoveryPorts(runtime: HarnessRuntime): Pick<NativeWorkspaceService, "recover"> {
  const ports = runtime.native;
  if (!ports || ports.apiVersion !== 1 || ports.rootAgentId !== runtime.scope.rootAgentId) throw new Error("Native workspace recovery lifetime is unavailable.");
  return { recover: ports.recover };
}

/** Late feature tool registration must refresh the SAME durable selected profile,
 * not reset Write or assume registration grants authority. Ready hooks can await
 * this after register(); user-triggered activation still uses the profile controller.
 */
export async function refreshNativeProfile(runtime: HarnessRuntime, id = runtime.scope.agentId): Promise<AgentRecord> {
  const ports = runtime.native;
  if (!ports || ports.apiVersion !== 1 || ports.rootAgentId !== runtime.scope.rootAgentId) throw new Error("Native profile refresh lifetime is unavailable.");
  return ports.refreshProfile(id);
}

/** Normal Pi bootstrap. Never creates a root AgentSession/TUI/auth store, changes
 * Pi's selected model, rewrites native history, or launches an alternate root CLI.
 */
export function createNativeCompositionFactory(options: NativeCompositionOptions = {}): NativeServiceFactory {
  return createNativeServiceFactory(async host => {
    await assertSdkVersion(); host.signal.throwIfAborted();
    const actual = nativeSessionBinding(host.context);
    if (actual.id !== host.binding.id || actual.file !== host.binding.file || actual.cwd !== host.binding.cwd || actual.rootAgentId !== host.binding.rootAgentId ||
        host.history.sessionManager.getSessionId() !== actual.id || host.history.sessionManager.getSessionFile() !== actual.file) throw new Error("Native service ports do not match Pi's current root session.");
    const file = host.binding.file;
    const memory = file === undefined;
    if (file !== undefined && !isAbsolute(file)) throw new Error("Native transcript path must be absolute.");
    if (memory && (host.context.sessionManager !== host.history.sessionManager || host.context.sessionManager.getCwd() !== host.binding.cwd || !host.featureIds?.includes("tool-profiles"))) throw new Error("Memory-only native runtime requires the bound Pi manager and tool-profiles.");
    const project = await realpath(resolve(host.binding.cwd));
    if (project !== host.binding.cwd) throw new Error("Native harness requires a canonical project cwd.");
    const directory = privateStoreDirectory(project);
    await ensurePrivateDirectory(project, directory);
    const cleanup: (() => void | Promise<void>)[] = [await acquireManagedOwnerLock(directory)];
    let closing: Promise<void> | undefined;
    let profileFence = new AbortController();
    const childPreparationLifetime = new AbortController();
    const registeringGroups = new Set<Promise<AgentGroup>>();
    const dispose = () => closing ??= (async () => {
      childPreparationLifetime.abort();
      profileFence.abort();
      const errors: unknown[] = [];
      for (const close of [...cleanup].reverse()) try { await close(); } catch (error) { errors.push(error); }
      if (errors.length) throw new AggregateError(errors, "Native harness service cleanup failed.");
    })();
    try {
      const events = createEventChannel<HarnessEvents>();
      // Hard deny list + sandbox settings: global (getAgentDir()) ∪ trusted project (.harness/sandbox.json).
      let projectTrusted = false;
      try { projectTrusted = host.context.isProjectTrusted() === true; } catch { /* untrusted */ }
      const sandboxSettings = loadSandboxSettings({ agentDir: options.agentDir ?? getAgentDir(), projectDirectory: project, projectTrusted });
      const notifyOnce = (() => {
        const seen = new Set<string>();
        return (text: string, level: "warning" | "error" = "warning"): void => {
          if (seen.has(text)) return; seen.add(text);
          try { if (host.context.hasUI) host.context.ui.notify(text, level); } catch { /* UI unavailable */ }
        };
      })();
      for (const warning of sandboxSettings.warnings) notifyOnce(`[Sandbox config] ${warning}`);
      if (sandboxSettings.invalid?.length) {
        const error = new SandboxConfigError(sandboxSettings.invalid);
        notifyOnce(`[Sandbox config] ${error.message}`, "error");
        throw error;
      }
      const notify = <K extends keyof HarnessEvents>(name: K, event: HarnessEvents[K]): void => { events.publish(name, event); };
      const observerError = (): void => { /* No raw SDK/provider/credential errors in durable metadata. */ };
      const store = memory ? memoryMetadataStore() : await openMetadataStore({ projectDirectory: project, privateStoreDirectory: directory });
      cleanup.push(() => store.close());
      let policy!: ConcretePolicyService;
      let sessions!: ReturnType<typeof createSessionSupervisor>;
      let runtime!: HarnessRuntime;
      const rootId = host.binding.rootAgentId;
      const savedProfilePreferences = nativeProfilePreferences(store, host.binding.id);
      const profilePreferences = host.featureIds?.includes("tool-profiles") ? savedProfilePreferences : undefined;
      let startupNotice: string | undefined;
      // ACP binds SDK extensions in rpc mode, even when it supplies a dialog UI.
      const wantsLive = host.context.mode === "tui" && host.featureIds?.includes("edit-review") === true;
      const hasSandbox = host.featureIds?.includes("sandbox") === true;
      const externalEnabled = !memory && profilePreferences !== undefined && host.context.mode === "tui" && host.context.hasUI;
      const hasSubagents = host.featureIds?.includes("subagents") === true;
      let liveRoot = false;
      let privateCommandViews = false, sparseCommandViews = false;
      const owns = async (id: string): Promise<boolean> => {
        try { let agent = await sessions.requireAgent(id); while (agent.parentId) agent = await sessions.requireAgent(agent.parentId); return agent.id === rootId; }
        catch { return false; }
      };
      // Earlier same-project native roots: only the current root may receive them,
      // and only with Pi-bound file provenance. Other worktrees/clones are never opened.
      const priorContext = file === undefined ? undefined : { project, currentRootId: rootId, currentSessionFile: file };
      const threadPairAllowed = async (receiverId: string, sourceId: string): Promise<boolean> => {
        if (!priorContext) return false;
        if (await owns(receiverId) && await owns(sourceId)) return true;
        if (receiverId !== rootId || sourceId === rootId) return false;
        try { await requirePriorNativeRoot(sessions, priorContext, sourceId); return true; } catch { return false; }
      };
      const approvalAuthority = createApprovalService({ store, events, onObserverError: observerError,
        currentPolicyRevision: async id => (await policy.effective(id)).revision, policyRevisionIn: installedPolicyRevision,
        childRuns: { rootId, activeRunIn: (draft, child) => !host.signal.aborted && !closing ? activeOwnedChildRunIn(draft, rootId, child) : undefined },
        authorizeActor: (actor, approval) => actor === rootId ? owns(approval.binding.agentId) : Promise.resolve(false) });
      // A host-supplied port (ACP permission dialogs) wins; the Pi terminal falls back to ui.select.
      // An rpc host without a port cannot prompt, so its root approvals are denied immediately.
      const hostPrompt = nativeApprovalPrompt(host.pi);
      const approvals: typeof approvalAuthority = { ...approvalAuthority, async request(binding, description, cancellation) {
        host.signal.throwIfAborted();
        if (!host.context.hasUI) throw new Error("Native root user approval UI is unavailable; operation denied.");
        if (binding.agentId === rootId && !hostPrompt && host.context.mode !== "tui") throw new Error("Native root approval prompt is unavailable in this host; operation denied.");
        // Shown in full or not at all: an over-long description is rejected with a reason, never cut.
        const text = description.replace(/[\p{Cc}\p{Cf}]/gu, " ");
        if (text.length > APPROVAL_DESCRIPTION_MAX) throw new Error(`Approval request is too large to show in full (${text.length} > ${APPROVAL_DESCRIPTION_MAX} characters); operation denied.`);
        if (binding.agentId === rootId) {
          const live = liveRoot && binding.operation === "command";
          assertPresentable(hostPrompt, text);
          if (live && !hasSandbox) throw new Error("This live command requires explicit approval; no sandbox approval UI is active.");
          // Core is the single responder for root broker approvals: sandbox only owns its
          // escalation retry UI and subagents only resolves child approvals. Never leave one pending.
          const signal = cancellation?.signal ? AbortSignal.any([host.signal, cancellation.signal]) : host.signal;
          const title = live ? "Run in the private command workspace?" : `Allow ${binding.operation}?`;
          const off = events.source.subscribe("approval.requested", (entry) => {
            if (fingerprintJson(entry.binding) !== fingerprintJson(binding)) return;
            void (async () => {
              let allowed = false;
              try {
                signal.throwIfAborted();
                allowed = hostPrompt
                  ? await hostPrompt({ title, description: text, binding: entry.binding }, signal) === true
                  : (await host.context.ui.select(`${title} ${text}`, ["No", "Yes"], { signal })) === "Yes";
              } catch { /* No trusted UI confirmation means deny. */ }
              if (!signal.aborted) await approvalAuthority.resolve(rootId, entry.id, entry.binding, allowed ? "approve" : "deny");
            })().catch(() => {});
          });
          try { return await approvalAuthority.request(binding, description, { signal }); }
          finally { off(); }
        }
        if (binding.agentId !== rootId) {
          // Only the terminal agents view presents child approvals. Elsewhere (ACP/rpc) a queued child
          // approval would never be answered and a blocking nested call would hang: deny now, unless a
          // trusted host-supplied child presenter exists (offline fixtures only; never the ACP client).
          if (host.context.mode !== "tui") {
            const childPrompt = nativeChildApprovalPrompt(host.pi);
            if (!childPrompt) throw new Error("This host cannot present a subagent's approval request; the subagent's operation was denied. Use the terminal UI or a profile that allows it.");
            assertPresentable(childPrompt, text);
            const signal = cancellation?.signal ? AbortSignal.any([host.signal, cancellation.signal]) : host.signal;
            const off = events.source.subscribe("approval.requested", (entry) => {
              if (fingerprintJson(entry.binding) !== fingerprintJson(binding)) return;
              void (async () => {
                let allowed = false;
                try { signal.throwIfAborted(); allowed = await childPrompt({ title: `Allow ${binding.operation}?`, description: text, binding: entry.binding }, signal) === true; }
                catch { /* deny */ }
                if (!signal.aborted) await approvalAuthority.resolve(rootId, entry.id, entry.binding, allowed ? "approve" : "deny");
              })().catch(() => {});
            });
            try { return await approvalAuthority.request(binding, description, { signal }); }
            finally { off(); }
          }
        }
        return approvalAuthority.request(binding, description, cancellation);
      } };
      cleanup.push(() => approvals.close());
      const supervisor = options.os?.supervisor ?? new DefaultNativeSupervisor();
      const sparseLiveRoots = wantsLive && options.commandBackend === undefined && !sandboxSettings.allowSSHAgentSocket &&
        (options.os?.supervisor === undefined || options.sparseLiveRoots === true) &&
        typeof supervisor.verifiedExit === "function" && typeof supervisor.completion === "function" &&
        (options.sparseLiveRoots ?? process.platform === "darwin");
      const backend = await (options.workspaceFactory ?? createWorkspaceServices)({ projectDirectory: project, privateDirectory: directory, events, onObserverError: observerError,
        ...(sparseLiveRoots ? { sparseLiveRoots: true } : {}),
        ...(memory ? { receiptRecoveryOwner: rootId } : {}),
        protectedPaths: host.binding.file ? [host.binding.file] : [], sandboxSettings,
        policyResolver: id => policy.effective(id), revalidateAuthorization: proof => policy.revalidate(proof),
        withCurrentPolicyRevisions: (expected, commit) => policy.withCurrentRevisions(expected, commit),
        authorizeOperation: (request, cancellation) => policy.authorize(request, cancellation),
        async resolveThreadTarget(request) {
          if (request.target.kind !== "thread" || !await threadPairAllowed(request.agentId, request.target.sourceAgentId)) throw new Error("Thread is outside the current native tree.");
          const source = await sessions.requireAgent(request.target.sourceAgentId);
          return { reference: request.target, fingerprint: fingerprintJson({ target: request.target, session: source.session.id, workspaceId: source.workspaceId }), canonicalPaths: [] };
        },
      });
      cleanup.push(() => backend.close());
      cleanup.push(async () => { await Promise.allSettled(registeringGroups); });
      host.signal.throwIfAborted();
      const bootstrap = new Map<string, PolicySnapshot>();
      let tools: ReturnType<typeof nativeRootToolRegistry>;
      // Pi built-in MCP tools register lazily, so the root ceiling admits the selected profile's
      // built-in names as intent. They grant nothing by themselves: every route check also requires a
      // live tool with Code Mode/tool-search built-in or pi-config profiled-MCP provenance.
      let rootManagedIntent: readonly string[] = [];
      const policyFor = async (id: string) => {
        const ceiling = bootstrap.get(id) ?? await backend.workspace.policyFor(id);
        if (id !== rootId) return ceiling;
        return { ...ceiling, toolIds: [...new Set([...ceiling.toolIds.filter(id => !isNativeProfileToolId(id)),
          ...tools.capabilities().map(tool => tool.id).filter(isPiManagedToolName), ...rootManagedIntent])] };
      };
      policy = createPolicyService({ store, approvals, events, onObserverError: observerError, sandboxSettings,
        workspacePolicyFor: policyFor,
        resolveTarget: (request, snapshot) => backend.workspace.resolveTarget(request, snapshot),
        async canReadThread(request) {
          if (request.target.kind !== "thread" || !await threadPairAllowed(request.agentId, request.target.sourceAgentId)) return { outcome: "deny", reason: "Thread is outside the current native tree or earlier workspace sessions." };
          const receiver = await sessions.requireAgent(request.agentId), source = await sessions.requireAgent(request.target.sourceAgentId);
          if (receiver.workspaceId !== source.workspaceId) return { outcome: "deny", reason: "Thread workspace differs." };
          const destination = await policy.effective(receiver.id), sourcePolicy = await policy.effective(source.id);
          return isPolicyAttenuated({ ...destination, read: sourcePolicy.read }, destination) ? { outcome: "allow" } : { outcome: "deny", reason: "Source thread read scope exceeds the receiving agent's current access." };
        },
      });
      // Invalidate pending approvals before the broker can change the installed revision.
      let installing = 0;
      const profileSignal = () => profileFence.signal;
      const externalCandidates = new WeakMap<PolicySnapshot, readonly string[]>();
      let installedExternal: { revision: string; ids: ReadonlySet<string> } | undefined;
      const resolveRootSelection = async (request: Parameters<ConcretePolicyService["resolve"]>[0], intent: ToolProfile) => {
        const candidate = await policy.resolve(request);
        if (externalEnabled) externalCandidates.set(candidate, intent.tools.filter(id => externalToolName(id)));
        return candidate;
      };
      const install = policy.install;
      policy.install = async (id, snapshot) => {
        if (id !== rootId) return install(id, snapshot);
        installing++;
        profileFence.abort();
        installedExternal = undefined;
        try {
          await install(id, snapshot);
          const ids = externalCandidates.get(snapshot);
          if (ids?.length) installedExternal = { revision: snapshot.revision, ids: new Set(ids) };
        }
        finally { if (--installing === 0 && !closing && !host.signal.aborted) profileFence = new AbortController(); }
      };
      const prepared = new Map<string, { readonly baseFingerprint: string; readonly strict: boolean }>();
      // Unregistered rollback is a supervisor hook, not a native workspace route for committed children.
      const { discardUnregisteredChildCopy: _discard, ...workspacePorts } = backend.workspace;
      const workspace: NativeWorkspaceService = { ...workspacePorts, policyFor, async writeStaged(proof, image, cancellation) {
                if (proof.request.agentId === rootId && liveRoot && !wantsLive) throw new Error("Live root writes require Pi TUI with edit-review loaded.");
                return backend.workspace.writeStaged(proof, image, cancellation);
              }, async recover(id, journalId, cancellation, confirmed) {
          if (host.signal.aborted || closing) throw new Error("Native workspace recovery lifetime is unavailable: closed or replaced.");
          if (liveRoot && !wantsLive) throw new Error("Live recovery requires Pi TUI with edit-review loaded.");
          if (!await owns(id)) throw new Error("Recovery is outside the current native tree.");
          if (memory && confirmed) {
            if (confirmed.id !== journalId || confirmed.plan.agentId !== id || id !== rootId || host.context.mode !== "tui" || !host.context.hasUI || !host.featureIds?.includes("edit-review") || !backend.recoverFromReceipt) {
              throw new Error("Open this checkout in the Pi TUI with edit-review and tool-profiles for receipt recovery.");
            }
            const signals = [host.signal, profileSignal(), ...(cancellation?.signal ? [cancellation.signal] : [])];
            return backend.recoverFromReceipt(confirmed, { signal: AbortSignal.any(signals) });
          }
          return backend.recover(id, journalId, cancellation);
        },
        async snapshotPermittedState(id, cancellation) {
          const signal = AbortSignal.any([host.signal, ...(id === rootId ? [profileSignal()] : []), ...(cancellation?.signal ? [cancellation.signal] : [])]);
          return backend.workspace.snapshotPermittedState(id, { signal });
        },
        async createChildCopy(id, base, snapshot, copyOptions) {
          const child = await sessions.requireAgent(id);
          if (!child.parentId) throw new Error("Child copy requires a registered child.");
          const prior = prepared.get(id);
          if (prior) {
            if (prior.baseFingerprint !== fingerprintJson(base)) throw new Error("Child base differs from broker-prepared snapshot.");
            return requireCachedChildCopy(await backend.workspace.currentWorkingCopy(id), id, prior.strict, copyOptions);
          }
          if (!await owns(id)) throw new Error("Child copy is outside the current native tree.");
          const copy = await backend.workspace.createChildCopy(id, base, snapshot, ...(copyOptions ? [copyOptions] : []));
          await sessions.bindChildResources(id, { workingCopyId: copy.id, policyRevision: snapshot.revision }); prepared.set(id, { baseFingerprint: fingerprintJson(base), strict: copyOptions?.requireDetachedGit === true }); return copy;
        },
        async commandScope(id, snapshot) {
          // Preserve the backend's policy/tree validation; only its container aliases
          // are replaced at this trusted native boundary, BEFORE issuing proofs.
          const live = liveRoot && id === rootId;
          const scope = await backend.workspace.commandScope(id, snapshot, { privateView: live && privateCommandViews, sparseReadOnly: live && sparseCommandViews });
          if (live && sparseCommandViews && !scope.mounts.length) return scope;
          const mounts = scope.mounts.map(mount => ({ ...mount, guestPath: mount.hostPath }));
          if (!mounts.length) throw new Error("Native command scope has no staged roots.");
          return { cwd: mounts[0]!.hostPath, mounts, env: {} };
        },
      };
      // Bash network domains: config lists + in-memory session grants + user-saved grants, bound to THIS runtime.
      const hostNetworkPrompt = nativeNetworkPrompt(host.pi);
      const networkPermissions = new NetworkPermissions({ settings: sandboxSettings.network ?? EMPTY_NETWORK_SETTINGS, agentDir: options.agentDir ?? getAgentDir(),
        projectDirectory: project, projectTrusted, timeoutSeconds: sandboxSettings.permissionPromptTimeoutSeconds,
        onError: text => notifyOnce(`[Sandbox] ${text}`, "error"),
        // Warning level: shown verbatim by ACP and the TUI (ACP hides error-level text).
        onNotice: text => { try { if (host.context.hasUI) host.context.ui.notify(`[Sandbox] ${text}`, "warning"); } catch { /* UI unavailable */ } },
        prompt: hostNetworkPrompt ?? (host.context.hasUI && host.context.mode === "tui"
          ? (request, signal) => selectNetworkPrompt((title, labels, opts) => host.context.ui.select(title, labels, { signal: AbortSignal.any([host.signal, opts.signal]) }))(request, signal)
          : undefined) });
      const osOptions: OsCommandBackendOptions = { ...options.os, supervisor, sandboxSettings, networkPermissions, agentLabel: id => id === rootId ? "main agent" : `subagent ${id}`, stagingDirectory: join(directory, "workspace", "copies"),
        // Staging is inside the private store: deny private SIBLINGS, not the staging
        // ancestor itself. The backend independently applies central protected-path checks.
        denyProtected: [...(file === undefined ? [] : [file]), join(project, ".git"), join(directory, "session-policy.json"), join(directory, "tool-profiles.json"), join(directory, "context-attachments"), join(directory, "blobs")],
        readOnlyProject: request => liveRoot && request.agentId === rootId ? project : undefined,
        onCleanupFailure(phase, retained) {
          // Pi suppresses user_bash errors after Escape. Notify only the current persistent TUI, never with raw errors or temp paths.
          if (memory || closing || host.signal.aborted || host.context.mode !== "tui" || !host.context.hasUI) return;
          const detail = phase === "supervisor"
            ? `process teardown was not confirmed${retained?.scratch && retained.view ? "; temporary scratch and the private command view were left untouched"
              : retained?.scratch ? "; temporary scratch was left untouched" : ""}`
            : phase === "scratch" ? "could not remove temporary scratch" : "could not remove the private command view";
          try {
            if (host.context.sessionManager.getSessionId() === host.binding.id && host.context.sessionManager.getSessionFile() === file) {
              host.context.ui.notify(`[Sandbox] Command cleanup failed: ${detail}.`, "error");
            }
          } catch { /* The TUI may already be gone. */ }
        },
        prepareLiveCommand: (id, copyId, revision, signal) => {
          const broker: LiveCommandWorkspace = backend.workspace;
          if (!liveRoot || id !== rootId || !broker.prepareLiveCommand) throw new Error("Live command workspace broker is unavailable.");
          return broker.prepareLiveCommand(id, copyId, revision, signal);
        },
        ...(backend.workspace.prepareSparseLiveCommand ? { async prepareSparseLiveCommand(authorization, signal) {
          if (!liveRoot || authorization.request.agentId !== rootId) throw new Error("Sparse live command workspace broker is unavailable.");
          return backend.workspace.prepareSparseLiveCommand!(authorization, signal);
        } } : {}),
        checkAdditionalPaths(_request, paths) {
          const root = project.toLowerCase();
          if (liveRoot && paths.some(path => inside(root, path.toLowerCase(), true) || inside(path.toLowerCase(), root, true))) {
            throw new Error("Additional filesystem grants cannot overlap the live project or private copies.");
          }
        },
        revalidateAuthorization: proof => policy.revalidate(proof),
        permittedMounts: async request => (await workspace.commandScope(request.agentId, await policy.effective(request.agentId))).mounts };
      const os = options.commandBackend?.(osOptions) ?? new OsCommandBackend(osOptions);
      privateCommandViews = os instanceof OsCommandBackend && os.supportsLiveCommandViews();
      sparseCommandViews = os instanceof OsCommandBackend && os.supportsSparseLiveCommandViews();
      const escalation = new EscalationAuthority(owns);
      const inCommandView = <T>(request: CommandRequest, run: () => Promise<T>, signal?: AbortSignal): Promise<T> =>
        liveRoot && request.agentId === rootId && request.mounts.length > 0 && !privateCommandViews ? workspace.withPublishLock("native-live-command-view", run, signal) : run();
      const commands = createNativeRetryBackend({ backend: {
        probe: async () => {
          const availability = await os.probe();
          if (!availability.available && hasSandbox) notifyOnce(`[Sandbox] ${availability.reason ?? "Native sandbox unavailable."} ${SANDBOX_UNAVAILABLE_SUFFIX}`, "error");
          return availability;
        }, cancelFor: id => os.cancelFor(id),
        run: (request, execution) => inCommandView(request, () => os.run(request, execution), execution?.signal),
      }, authority: escalation, full: new UnsandboxedOnceExecutor(supervisor), signal: host.signal, revalidateAuthorization: proof => policy.revalidate(proof),
              prohibitRetry: request => liveRoot && request.agentId === rootId, ...(os instanceof OsCommandBackend ? { narrow: (request, execution, decision, validateOnce, signal) =>
        inCommandView(request, () => nativeScopedRetry(os)(request, execution, decision, validateOnce, signal), signal),
      } : {}) });
      // Missing sandbox runtime/supervisor blocks commands, NOT all file features.
      const localTools = createNativeSandboxToolRegistry({ workspace, policy, commands, escalation, putBlob: bytes => backend.blobs.put(bytes) });
      tools = nativeRootToolRegistry(localTools, { rootId, effective: policy.effective, signal: profileSignal,
        managedTools: () => memory ? [] : piManagedTools(host.pi), activeNames: () => { try { return host.pi.getActiveTools(); } catch { return []; } } });
      if (!memory) tools.register({ capability: { id: "thread-read", kind: "other", operations: ["thread-read"], execution: "policy-backed", exposure: "indirect" },
        async describeOperation() { throw new Error("Thread reads use the authorized transcript service."); }, async execute() { throw new Error("Not a model tool."); } });
      const profiles = options.profileStoreFactory?.({ projectDirectory: project, privateStoreDirectory: directory }) ?? new ProfileStore({ projectDirectory: project, privateStoreDirectory: directory });
      const sessionReference = (id: string) => ({ id: randomUUID(), file: join(directory, "pi", id, "session.jsonl") });
      const profileContext = (rootIds: readonly string[]) => ({ registry: tools, rootIds });
      const externalInventory = () => externalEnabled && !host.signal.aborted
        ? nativeExternalTools(host.pi, localTools.capabilities().map(tool => tool.id), hasSubagents) : [];
      const selectedExternal = (current: PolicySnapshot) => {
        const selection = installedExternal;
        return !profileSignal().aborted && selection?.revision === current.revision && current.agentId === rootId
          ? externalInventory().filter(({ id }) => selection.ids.has(id)) : [];
      };
      // A late registration must not authorize a differently sourced executable already snapshotted by Pi for this run.
      let runExternal: { revision: string; ids: ReadonlySet<string> } | undefined;
      const externalNames = (current: PolicySnapshot) => selectedExternal(current)
        .filter(({ id }) => runExternal?.revision !== current.revision || runExternal.ids.has(id)).map(({ tool }) => tool.name);
      const rootVisibleToolIds = (current: PolicySnapshot) => {
        const broker = tools.directToolsAllowedBy(current);
        if (memory) return broker;
        let registered: ReadonlySet<string> | undefined;
        try { registered = new Set(host.pi.getAllTools().map(tool => tool.name)); } catch { /* Unverified aliases stay off. */ }
        return [...broker.filter(id => !isNativeSandboxAlias(id) || registered?.has(id) === false || !!nativeSandboxAlias(host.pi, id)),
          ...externalNames(current)];
      };
      const closedProfile: ToolProfile = {
        schemaVersion: 1, id: "minimal", name: "Profile transition", tools: [], read: [], write: [], command: "deny", commandNetwork: "off",
      };
      sessions = createSessionSupervisor({ store, events, onObserverError: observerError, policyFor: id => policy.effective(id), cancelApprovals: id => approvals.cancelPendingFor(id),
        async prepareGroupBase(parent, requireDetachedGit, registration) {
          registration?.signal?.throwIfAborted();
          await workingCopyMetadata(workspace, parent.id);
          if (registration?.base && registration.base.policyRevision !== parent.policyRevision) throw new Error("Parent policy changed before group preparation; retry.");
          if (requireDetachedGit) {
            if (!workspace.preflightDetachedGit) throw new Error("Worktree isolation eligibility preflight is unavailable; no child was staged.");
            await workspace.preflightDetachedGit(parent.id, undefined, registration?.signal);
          }
          const base = registration?.base ? structuredClone(registration.base.snapshot) : await workspace.snapshotPermittedState(parent.id, registration);
          if (requireDetachedGit) await workspace.preflightDetachedGit!(parent.id, base, registration?.signal);

          registration?.signal?.throwIfAborted();
          host.signal.throwIfAborted();
          return base;
        },
        async prepareChild(input, base, signal) {
          if (memory) throw new Error("Child sessions are disabled without a root transcript.");
          if (!base) throw new Error("Child preparation requires the exact group snapshot.");
          signal?.throwIfAborted();
          const ceiling = await workspace.policyFor(input.parent.id);
          signal?.throwIfAborted();
          const selectedId = input.task.profileId ?? input.parent.profileId;
          const copy = await workingCopyMetadata(workspace, input.parent.id);
          signal?.throwIfAborted();
          const choices = await profiles.catalog(profileContext(copy.roots.map(root => root.id)), ceiling);
          signal?.throwIfAborted();
          const selected = choices.find(profile => profile.id === selectedId);
          if (!selected) throw new Error(`Unknown child profile ${selectedId}; no fallback is permitted.`);
          const childCeiling: PolicySnapshot = { ...ceiling, agentId: input.id, revision: randomUUID(),
            toolIds: ceiling.toolIds.filter(id => !isNativeProfileToolId(id)),
            command: input.parent.id === rootId && liveRoot && ceiling.command === "allow" ? "prompt" : ceiling.command };
          bootstrap.set(input.id, childCeiling);
          try {
            const effective = await policy.resolve({ agentId: input.id, selected: availableProfile(selected, localTools), workspace: childCeiling,
              parentCeiling: { ...input.ceiling, toolIds: input.ceiling.toolIds.filter(id => !isNativeProfileToolId(id)) } });
            signal?.throwIfAborted();
            await policy.install(input.id, effective);
            signal?.throwIfAborted();
            const strict = input.childOptions?.isolation === "worktree";
            const child = await backend.workspace.createChildCopy(input.id, base, effective, {
              ...(strict ? { requireDetachedGit: true } : {}), ...(signal ? { signal } : {}),
            });
            signal?.throwIfAborted();
            if (child.agentId !== input.id || child.workspaceId !== input.parent.workspaceId || child.id === base.copyId) {
              throw new Error("Prepared child copy does not belong to the new child and its workspace.");
            }
            if (strict && child.kind !== "git") throw new Error("Worktree isolation was requested but strict preparation returned a non-Git copy.");
            prepared.set(input.id, { baseFingerprint: fingerprintJson(base), strict });
            return { workingCopyId: child.id, policy: effective, session: sessionReference(input.id) };
          } finally { bootstrap.delete(input.id); }
        },
        async discardChild(input, resources) {
          prepared.delete(input.id);
          await backend.workspace.discardUnregisteredChildCopy?.(input.id, resources?.workingCopyId ?? { parentCopyId: input.parent.workingCopyId });
        },
      });
      await approvals.recoverAfterRestart(); await sessions.recoverAfterRestart();
      const saved = (await readManagedAgents(store)).find(agent => agent.id === rootId);
      host.signal.throwIfAborted();
      // The supervisor requires a ModelSelection. This is an explicit unselected
      // metadata marker, not a model choice; child creation below rejects until Pi selects one.
      const selection = () => host.context.model ? { provider: host.context.model.provider, id: host.context.model.id } : { provider: "native", id: "unselected" };
      if (saved) {
        if (saved.parentId || saved.session.id !== host.binding.id || saved.session.file !== host.binding.file) throw new Error("Persisted native session binding differs from Pi's current session.");
                liveRoot = (await workingCopyMetadata(workspace, rootId)).reviewMode === "live";
                if (liveRoot && !wantsLive) throw new Error("Resume this live review session in Pi TUI with edit-review loaded.");
      } else {
        const rule = { rootId: "project", relativePrefix: "", effect: "allow" as const };
        const approvedRoot = { id: "project", workspaceId: "project", publishDirectory: project, publishTargetId: "project" };
        const configuredCeiling: PolicySnapshot = { schemaVersion: 1, agentId: rootId, revision: randomUUID(), profileId: "write",
          toolIds: [...tools.capabilities().filter(tool => !memory || !tool.operations.includes("command")).map(tool => tool.id), ...(memory ? [] : ["subagents"]), "publish"], read: [rule], write: [rule],
          command: memory ? "deny" : wantsLive && !hasSandbox ? "allow" : "prompt", commandNetwork: "off" };
        // A previous attempt may have persisted the copy but not registered the root.
        // Reuse only a readable, correctly bound copy; corruption is not absence.
        const storedCeiling = await workspace.policyFor(rootId).catch(error => {
          if (!(error instanceof WorkingCopyNotFoundError)) throw error;
          return undefined;
        });
        const ceiling = storedCeiling ?? configuredCeiling;
        let selected: ToolProfile;
        try {
          const remembered = await profilePreferences?.last();
          const pending = await savedProfilePreferences.pending();
          if (pending.blocked) throw new Error(pending.blocked);
          const context = profileContext([approvedRoot.id]);
          const choices = await profiles.catalog(context, ceiling);
          const choice = remembered === undefined ? undefined : choices.find(profile => profile.id === remembered);
          if (pending.fallbackAsk || (remembered !== undefined && !choice)) {
            // Persist before installing, so an interrupted startup cannot restore customized Ask.
            if (!pending.fallbackAsk) await savedProfilePreferences.save({ ...pending, fallbackAsk: true });
            startupNotice = remembered !== undefined && !choice
              ? `Remembered profile ${remembered} is missing; using Ask (original read-only tools).`
              : "Using original read-only Ask.";
            selected = originalAskProfile(context, ceiling);
          } else {
            selected = choice ?? (memory ? closedProfile : choices.find(profile => profile.id === "write")!);
          }
        } catch (error) {
          if (!profilePreferences) throw error;
          startupNotice = error instanceof Error ? error.message : "Cannot initialize the native profile.";
          const pending = await profilePreferences.pending();
          if (!pending.blocked) await profilePreferences.save({ ...pending, blocked: startupNotice });
          selected = closedProfile;
        }
        if (wantsLive && hasSandbox && selected.command === "allow") selected = { ...selected, command: "prompt" };
        host.signal.throwIfAborted();
        bootstrap.set(rootId, ceiling);
        const rootSelected = availableProfile(selected, tools);
        rootManagedIntent = rootSelected.tools.filter(isPiManagedToolName);
        const initial = await resolveRootSelection({ agentId: rootId, selected: rootSelected, workspace: ceiling }, selected);
        await policy.install(rootId, initial);
        const storedCopy = storedCeiling ? await workingCopyMetadata(workspace, rootId) : undefined;
        if (memory && storedCopy?.reviewMode === "live" && !wantsLive) throw new Error("Reopen this workspace in Pi TUI with tool-profiles and edit-review to review or recover memory-session changes.");
        const copy = storedCopy ?? await workspace.createRootCopy(rootId, [approvedRoot], initial, wantsLive ? "live" : undefined, ceiling);
        if (!storedCopy && copy.liveBacking === "sparse-v1") await workingCopyMetadata(workspace, rootId);
        if (copy.agentId !== rootId || copy.workspaceId !== approvedRoot.workspaceId || copy.roots.length !== 1 ||
            Object.entries(approvedRoot).some(([key, value]) => copy.roots[0]![key as keyof typeof approvedRoot] !== value) ||
            (!memory && (copy.reviewMode === "live") !== wantsLive)) throw new Error("Interrupted native working copy does not match the root configuration.");
        liveRoot = copy.reviewMode === "live";
        host.signal.throwIfAborted();
        await tools.setIndirectPolicy(rootId, initial);
        await sessions.registerRoot({ id: rootId, level: 1, task: "Native Pi session", model: selection(), workspaceId: copy.workspaceId, workingCopyId: copy.id, session: file === undefined ? { id: host.binding.id, kind: "memory" } : { id: host.binding.id, file }, profileId: initial.profileId, policyRevision: initial.revision, status: "idle", updatedAt: new Date().toISOString() });
        bootstrap.delete(rootId);
      }
      const syncModel = async (): Promise<void> => {
        host.signal.throwIfAborted();
        const model = selection();
        await store.transaction(document => {
          initializeSessionMetadata(document);
          const rows = (document.sessions as unknown as { agents: AgentRecord[] }).agents;
          const index = rows.findIndex(agent => agent.id === rootId);
          if (index < 0 || rows[index]!.session.id !== host.binding.id || rows[index]!.session.file !== host.binding.file) throw new Error("Native model synchronization binding mismatch.");
          rows[index] = { ...rows[index]!, model };
          initializeSessionMetadata(document);
        });
      };
      await syncModel();
      const live = new Map<string, AgentRunner>();
      const toolRegistries = new Map<string, import("../tools/index.ts").ToolRegistry>([[rootId, tools]]);
      const resolveAvailable: ConcretePolicyService["resolve"] = input => {
        const { parentCeiling, ...request } = input;
        const registry = toolRegistries.get(input.agentId) ?? localTools;
        let selected = availableProfile(input.selected, registry);
        const isRoot = input.agentId === rootId;
        if (isRoot) {
          rootManagedIntent = selected.tools.filter(isPiManagedToolName);
          if (liveRoot && hasSandbox && selected.command === "allow") selected = { ...selected, command: "prompt" };
        }
        if (!parentCeiling) return isRoot ? resolveRootSelection({ ...request, selected }, input.selected) : policy.resolve({ ...request, selected });
        // Existing descendants already have a broker-owned inherited ceiling.
        // Intersect the selection with today's parent without persisting temporary
        // feature absence into that original ceiling. New children use prepareChild.
        return policy.resolve({ ...request, selected: {
          ...selected, tools: selected.tools.filter(id => parentCeiling.toolIds.includes(id)),
          read: intersectRules(selected.read, parentCeiling.read), write: intersectRules(selected.write, parentCeiling.write),
          command: restrict(selected.command, parentCeiling.command),
          commandNetwork: selected.commandNetwork === "approved" && parentCeiling.commandNetwork === "approved" ? "approved" : "off",
        } });
      };
      const refreshPolicy = async (id: string, attenuationOnly = false): Promise<AgentRecord> => {
        const agent = await sessions.requireAgent(id), copy = await workingCopyMetadata(workspace, id);
        if (copy.agentId !== id || copy.id !== agent.workingCopyId || copy.workspaceId !== agent.workspaceId) throw new Error("Native working-copy ownership mismatch.");
        const ceiling = await workspace.policyFor(id);
        const pending = id === rootId ? await savedProfilePreferences.pending() : undefined;
        if (pending?.blocked) throw new Error(pending.blocked);
        const context = profileContext(copy.roots.map(root => root.id));
        const choices = await profiles.catalog(context, ceiling);
        const selected = pending?.fallbackAsk ? originalAskProfile(context, ceiling) : choices.find(profile => profile.id === agent.profileId);
        if (!selected) throw new Error("Saved native profile is unavailable; no profile reset is permitted.");
        const parentCeiling = await sessions.parentPermissionCeiling(id);
        const effective = await resolveAvailable({ agentId: id, selected, workspace: ceiling, ...(parentCeiling ? { parentCeiling } : {}) });
        if (attenuationOnly && !isPolicyAttenuated(effective, await policy.effective(id))) {
          throw new Error("Saved child policy cannot be widened during passive startup.");
        }
        await policy.install(id, effective); await sessions.setProfile(id, selected.id, effective.revision); await tools.setIndirectPolicy(id, effective);
        await live.get(id)?.setVisibleTools(id === rootId ? rootVisibleToolIds(effective) : (toolRegistries.get(id) ?? tools).directToolsAllowedBy(effective));
        return sessions.requireAgent(id);
      };
      let root: AgentRecord;
      if (!saved) root = await sessions.requireAgent(rootId);
      else if (!profilePreferences) root = await refreshPolicy(rootId);
      else {
        try {
          root = await refreshPolicy(rootId);
        } catch (error) {
          // Keep the saved ID repairable, but never expose its stale permissions.
          startupNotice = error instanceof Error ? error.message : "Cannot restore the native profile.";
          const ceiling = await workspace.policyFor(rootId);
          const closed = await policy.resolve({ agentId: rootId, workspace: ceiling, selected: closedProfile });
          await policy.install(rootId, closed);
          await tools.setIndirectPolicy(rootId, closed);
          root = await sessions.requireAgent(rootId);
          // If metadata itself is invalid, keep the runtime repair UI available; the admission read also fails closed.
          const pending = await profilePreferences.pending().catch(() => undefined);
          if (pending && !pending.blocked) await profilePreferences.save({ ...pending, blocked: startupNotice });
        }
      }
      // Keep canonical order and the previous default bundle identity. Repository
      // map is a root opt-in; it has never been part of the controlled child set.
      const childFeatureIds = EXTENSION_IDS.filter(id => host.featureIds?.includes(id));
      if (!childFeatureIds.includes("subagents") && childFeatureIds.includes("context-attachments")) {
        // Removing a tool from the parent can also narrow the saved descendants'
        // current ceilings. Reconcile settled descendants in parent-first order
        // without opening runners or widening their previously installed policy.
        const descendants = (await sessions.listAgents(rootId)).filter(agent => agent.parentId).sort((a, b) => a.level - b.level);
        for (const agent of descendants) {
          host.signal.throwIfAborted();
          if (agent.activeRunId) continue;
          const installed = await policy.effective(agent.id);
          const ceiling = await sessions.parentPermissionCeiling(agent.id);
          if (ceiling && !isPolicyAttenuated(installed, ceiling)) {
            try { await refreshPolicy(agent.id, true); }
            catch { /* Unavailable saved authority stays unavailable; do not reset the profile. */ }
          }
        }
      }
      const scope: ManagedScope = { configuration: nativeConfiguration(project, directory, childFeatureIds), rootAgentId: rootId, agentId: rootId, workingCopyId: root.workingCopyId, policyRevision: root.policyRevision };
      const transcriptUnavailable = async (): Promise<never> => { throw new Error("Transcript-dependent services are disabled in memory-only sessions."); };
      const source = priorContext ? createNativeTranscriptSource({ host, sessions, runtime: () => runtime, privateStoreDirectory: directory,
        priorRoots: { context: priorContext, listAgents: () => readManagedAgents(store) } }) : { async listThreads() { return []; }, readEntries: transcriptUnavailable };
      const tuiRoot = (id: string) => {
        host.signal.throwIfAborted();
        if (id !== rootId || host.context.mode !== "tui" || !host.context.hasUI || !host.featureIds?.includes("context-attachments")) throw new UnavailableAttachmentReferenceError("Only the native TUI root with context attachments can use this attachment.");
      };
      const contextFetchOptIn = options.contextFetch !== false;
      const contextFetchAllowed = (): boolean => {
        try {
          return !memory && contextFetchOptIn && !host.signal.aborted && !closing && host.context.mode === "tui" && host.context.hasUI &&
            host.featureIds?.includes("context-attachments") === true && host.attachmentInputRegistered === true && host.context.isProjectTrusted() === true &&
            host.context.sessionManager.getSessionId() === host.binding.id && host.context.sessionManager.getSessionFile() === host.binding.file;
        } catch { return false; }
      };
      const canReadTranscript = async (receivingId: string, sourceId: string) => {
        try { await policy.authorize({ id: randomUUID(), agentId: receivingId, operation: "thread-read", toolId: "thread-read", target: { kind: "thread", sourceAgentId: sourceId }, parameters: {} }); return true; } catch { return false; }
      };
      const transcripts = createTranscriptIndex({ source, canRead: canReadTranscript });
      const storage = memory ? undefined : await openManagedAttachmentStorage(project, directory);
      if (storage) cleanup.push(() => storage.persistence.close());
      const attachments = storage ? await createAttachmentService({ scope, workspace, policy, transcripts, ...storage,
        async requireDestination(id) { host.signal.throwIfAborted(); if (!await owns(id)) throw new Error("Attachment destination is outside this native tree."); await policy.effective(id); },
        async requireSkillReadable(id, name) {
          tuiRoot(id);
          if (typeof name !== "string" || !name) throw new Error("Invalid skill name.");
          const commands = host.pi.getCommands();
          if (!commands.some(command => command.source === "skill" && command.name === `skill:${name}`)) throw new UnavailableAttachmentReferenceError("Skill is no longer available in this session.");
          await policy.effective(id);
          tuiRoot(id);
        },
        async requireGeneratedReadable(id, attachment) {
          if (attachment.source.producer === "context-fetch") {
            const unavailable = (message: string): never => { throw new UnavailableAttachmentReferenceError(message); };
            const bound = () => {
              tuiRoot(id);
              if (closing || !host.context.isProjectTrusted() || host.context.sessionManager.getSessionId() !== host.binding.id || host.context.sessionManager.getSessionFile() !== host.binding.file) unavailable("Fetched page session trust or binding changed.");
            };
            bound();
            const record = await sessions.requireAgent(id), copy = await workspace.currentWorkingCopy(id), current = await policy.effective(id);
            bound();
            if (attachment.ownerId !== id || record.session.id !== host.binding.id || record.session.file !== host.binding.file ||
                copy.id !== record.workingCopyId || copy.agentId !== id || current.agentId !== id || current.revision !== record.policyRevision || current.profileId !== record.profileId ||
                attachment.source.copyId !== copy.id || attachment.source.revision !== copy.revision || attachment.source.policyRevision !== current.revision) unavailable("Fetched page authority changed; fetch it again.");
            if (!contextFetchAllowed()) unavailable("Network access is not approved for this session.");
            return;
          }
          if (attachment.source.producer !== "repository-map") throw new Error("Unknown generated attachment producer.");
          if (!host.featureIds?.includes("repository-map")) throw new Error("Repository-map generated attachments are not enabled for this native session.");
          const { authorizeRepositoryMapAttachment } = await import("../../extensions/repository-map/attachments.ts");
          await authorizeRepositoryMapAttachment({ workspace, policy }, id, attachment);
        },
      }) : undefined;
      if (attachments) cleanup.push(() => attachments.close());
      const children = memory ? {
        for() { throw new Error("Children are disabled in memory-only sessions."); },
        startChild: transcriptUnavailable, openExistingSession: transcriptUnavailable, async closeAll() {}, readLiveChildText: transcriptUnavailable,
      } : await createNativeChildren({ host, featureIds: childFeatureIds, runtime: () => runtime, refreshPolicy: id => refreshPolicy(id), escalation, adapters: { profileStore: profiles, recover: workspace.recover },
        putBlob: bytes => backend.blobs.put(bytes), notify,
        onAttach(runner, childTools) { live.set(runner.agentId, runner); toolRegistries.set(runner.agentId, childTools);
          runner.events.subscribe("input", event => { if (event.state !== "queued") notify("input.changed", { agentId: event.agentId, inputId: event.inputId, state: event.state }); });
          runner.events.subscribe("exited", () => { if (live.get(runner.agentId) === runner) { live.delete(runner.agentId); toolRegistries.delete(runner.agentId); } });
        },
      });
      cleanup.push(() => children.closeAll());
      const nativeRoot = createNativeRootRunner(host, {
        async cancelFor() { await Promise.all([approvals.cancelPendingFor(rootId), commands.cancelFor(rootId)]); },
        async validateTools(ids) { const allowed = rootVisibleToolIds(await policy.effective(rootId)); if (ids.some(id => !allowed.includes(id))) throw new Error("Native active tools exceed installed policy."); },
      });
      cleanup.push(() => nativeRoot.close());
      live.set(rootId, nativeRoot);
      await nativeRoot.setVisibleTools(rootVisibleToolIds(await policy.effective(rootId)));
      // Pi's MCP extension registers tools after servers connect and may activate codemode or
      // tool_search itself. Re-derive the visible set from the installed profile before each run and
      // model request, so late or self-activated built-in tools stay hidden unless the profile has them.
      // Calls are gated independently by the tool_call route check.
      // Serialized so concurrent policy changes and resyncs cannot apply a stale set out of order.
      let visibleQueue: Promise<void> = Promise.resolve();
      let rootIntegrityFailure: string | undefined;
      let firstRootInputChecked = false;
      const applyLatest = (force: boolean, indirect = false) => visibleQueue = visibleQueue.catch(() => {}).then(async () => {
        if (host.signal.aborted || rootIntegrityFailure) return;
        const current = await policy.effective(rootId);
        if (host.signal.aborted || rootIntegrityFailure) return;
        if (indirect) await tools.setIndirectPolicy(rootId, current);
        if (host.signal.aborted || rootIntegrityFailure) return;
        const allowed = rootVisibleToolIds(current);
        if (!force) {
          const active = host.pi.getActiveTools();
          // Compare only against registered tools: Pi drops unknown names, which would otherwise re-trigger every turn.
          const registered = new Set(host.pi.getAllTools().map(tool => tool.name));
          const wanted = piToolNamesFor(allowed).filter(name => registered.has(name));
          if (active.length === wanted.length && active.every(name => wanted.includes(name))) return;
        }
        await nativeRoot.setVisibleTools(allowed);
      }).catch(() => { if (!host.signal.aborted) host.pi.setActiveTools([]); });
      const resyncVisible = () => applyLatest(false);
      cleanup.push(onNativeEvent(host, "before_agent_start", async (_event, context) => {
        if (!memory && !firstRootInputChecked) {
          try {
            const current = nativeSessionBinding(context);
            const ownedCopy = await workspace.currentWorkingCopyMetadata?.(rootId);
            host.signal.throwIfAborted();
            if (!ownedCopy || ownedCopy.agentId !== rootId || ownedCopy.id !== scope.workingCopyId ||
                current.id !== host.binding.id || current.file !== host.binding.file || current.cwd !== host.binding.cwd || current.rootAgentId !== host.binding.rootAgentId ||
                context.sessionManager.getSessionId() !== host.binding.id || context.sessionManager.getSessionFile() !== host.binding.file || context.sessionManager.getCwd() !== host.binding.cwd) {
              throw new Error("bound root or owned working-copy identity changed");
            }
            firstRootInputChecked = true;
          } catch {
            if (host.signal.aborted) return;
            rootIntegrityFailure = "Native root or working-copy identity changed before the first input; workspace routes are disabled. Reload the session to continue.";
            host.invalidate(new Error(rootIntegrityFailure));
            throw new Error(rootIntegrityFailure);
          }
        }
        if (externalEnabled) {
          const fence = profileSignal();
          const current = await policy.effective(rootId);
          runExternal = { revision: current.revision, ids: new Set(fence.aborted ? [] : selectedExternal(current).map(tool => tool.id)) };
        }
        await resyncVisible();
      }, { allowBindingMismatch: () => !firstRootInputChecked }));
      cleanup.push(onNativeEvent(host, "context", resyncVisible));
      cleanup.push(events.source.subscribe("policy.changed", snapshot => {
        if (snapshot.agentId !== rootId || host.signal.aborted) return;
        void applyLatest(true, true);
      }));
      // Root's CURRENT public native model is inherited at each explicit group creation.
      const nativeSessions = { ...sessions, async registerGroup(...[parentId, tasks, mode, registration]: Parameters<typeof sessions.registerGroup>) {
        const signal = AbortSignal.any([host.signal, childPreparationLifetime.signal, ...(registration?.signal ? [registration.signal] : [])]);
        signal.throwIfAborted();
        const operation = (async () => {
          if (memory) throw new Error("Children are disabled in memory-only sessions.");
          if (!host.context.model) throw new Error("Select a model using native Pi before starting a child.");
          if (!await owns(parentId)) throw new Error("Child registration is outside the current native tree.");
          signal.throwIfAborted();
          if (parentId === rootId) await syncModel();
          return sessions.registerGroup(parentId, tasks, mode, { ...registration, signal });
        })();
        registeringGroups.add(operation);
        try { return await operation; }
        finally { registeringGroups.delete(operation); }
      } };
      const requireLifetime = (): void => {
        if (host.signal.aborted || closing) throw new Error("Native service lifetime is unavailable.");
      };
      let sendChildInput: NativeRuntimePorts["sendChildInput"];
      let childInput: SubagentController | undefined;
      if (childFeatureIds.includes("subagents")) {
        // Construct lazily, once runtime has been assembled. Only UI callers get this port.
        const getChildInput = () => childInput ??= new SubagentController({ services: runtime, signal: host.signal, reportError: observerError });
        sendChildInput = async (id, input, fence, cancellation) => {
          requireLifetime();
          if (fence === undefined) throw new Error("Child input requires the displayed run or an idle fence.");
          return getChildInput().sendToDescendant(id, input, fence, cancellation);
        };
        cleanup.push(() => childInput?.dispose());
      }
      const nativePorts: NativeRuntimePorts = Object.freeze({ apiVersion: 1, rootAgentId: rootId, signal: host.signal, profileSignal, contextFetchAllowed,
        visibleToolIds: rootVisibleToolIds,
        ...(externalEnabled ? { externalTools: Object.freeze({
          inventory: externalInventory,
          visibleNames: externalNames,
          async admit(name, nested, context) {
            const candidate = externalInventory().find(({ tool }) => tool.name === name);
            if (!candidate) return false;
            const fence = profileSignal();
            const run = runExternal;
            const current = await policy.effective(rootId);
            requireLifetime();
            if (nested || fence.aborted || context.signal?.aborted || run !== runExternal || run?.revision !== current.revision || !run.ids.has(candidate.id) ||
                context.mode !== "tui" || !context.hasUI || context.sessionManager.getSessionId() !== host.binding.id ||
                context.sessionManager.getSessionFile() !== file || context.sessionManager.getCwd() !== host.binding.cwd ||
                !selectedExternal(current).some(({ id }) => id === candidate.id) || !host.pi.getActiveTools().includes(name)) {
              throw new Error(`Extension tool is not selected for this root model call: ${name}`);
            }
            return true;
          },
        } satisfies NonNullable<NativeRuntimePorts["externalTools"]>) } : {}),

        async refreshProfile(id: string) {
          requireLifetime();
          if (!await owns(id)) throw new Error("Profile refresh is outside the current native tree.");
          if (id === rootId) {
            const pending = await savedProfilePreferences.pending();
            // Late registrations do not change the original Ask loadout.
            if (pending.blocked || pending.fallbackAsk) return sessions.requireAgent(id);
            if (profilePreferences && !host.context.isIdle()) {
              await profilePreferences.save({ ...pending, refresh: true });
              return sessions.requireAgent(id);
            }
          }
          return refreshPolicy(id);
        },
        ...(profilePreferences ? { profiles: {
          last: () => { requireLifetime(); return profilePreferences.last(); },
          pending: () => { requireLifetime(); return profilePreferences.pending(); },
          save: (pending, explicitId) => { requireLifetime(); return profilePreferences.save(pending, explicitId); },
          ...(startupNotice ? { startupNotice } : {}),
        } satisfies NonNullable<NativeRuntimePorts["profiles"]> } : {}),
        recover: workspace.recover,
        ...(sendChildInput ? { sendChildInput, async readLiveChildText(id: string, runId: string) {
          requireLifetime();
          const fence = profileSignal();
          if (fence.aborted || id === rootId || !await owns(id)) return undefined;
          const child = await sessions.requireAgent(id).catch(() => undefined);
          if (!child || child.activeRunId !== runId || !["running", "waiting-approval"].includes(child.status) || !await canReadTranscript(rootId, id)) return undefined;
          const snapshot = await children.readLiveChildText(id, runId);
          requireLifetime();
          if (!snapshot || fence.aborted || !await owns(id) || !await canReadTranscript(rootId, id)) return undefined;
          const current = await sessions.requireAgent(id).catch(() => undefined);
          if (!current || fence.aborted || current.id !== child.id || current.parentId !== child.parentId ||
              current.workspaceId !== child.workspaceId || current.workingCopyId !== child.workingCopyId ||
              current.session.id !== child.session.id || current.session.file !== child.session.file ||
              current.model.provider !== child.model.provider || current.model.id !== child.model.id ||
              current.policyRevision !== child.policyRevision || current.activeRunId !== runId ||
              !["running", "waiting-approval"].includes(current.status)) return undefined;
          return snapshot.isCurrent() ? snapshot.text : undefined;
        } } : {}),
        sandbox: Object.freeze({
          supportsScopeProposals: true,
          bindRoot(ui: Parameters<typeof escalation.bindRoot>[0], signal: AbortSignal) { requireLifetime(); return escalation.bindRoot(ui, signal); },
          async retry(id: string, invocationId: string, reason: string, signal?: AbortSignal, proposal?: NativeRetryProposal) { requireLifetime(); return escalation.retry(id, invocationId, reason, signal, proposal); },
          async assertRouteAllowed(id: string, toolId: string, nested: boolean) { requireLifetime(); return tools.assertRouteAllowed(id, toolId, nested); },
        }),
      });
      const routeTools = { ...tools,
        async dispatch(...args: Parameters<typeof tools.dispatch>) { requireLifetime(); return tools.dispatch(...args); },
        async assertRouteAllowed(...args: Parameters<NonNullable<typeof tools.assertRouteAllowed>>) {
          requireLifetime();
          if (!tools.assertRouteAllowed) throw new Error("Native tool route check is unavailable.");
          return tools.assertRouteAllowed(...args);
        },
      };
      runtime = assembleNativeRuntime(host, { services: { workspace, policy: { ...policy, resolve: resolveAvailable }, sessions: nativeSessions, approvals, attachments: attachments ?? { captureThread: transcriptUnavailable, readAuthorizedSnapshot: transcriptUnavailable, storeGenerated: transcriptUnavailable, prepareForSend: transcriptUnavailable, acknowledgeSend: transcriptUnavailable }, tools: routeTools, commands, journal: backend.journal }, scope, events: events.source, native: nativePorts,
        adapters: { root: nativeRoot, children, transcripts: source }, canReadTranscript });
      const recorder = memory ? undefined : nativeAssistantRecorder(host);
      let authority: Awaited<ReturnType<typeof captureNativeAuthority>> | undefined;
      let ownedRun: Awaited<ReturnType<typeof sessions.createRun>> | undefined;
      let summary = "", failed = false;
      cleanup.push(onNativeEvent(host, "before_agent_start", async () => {
        recorder?.reconcile(); await syncModel();
        const agent = await sessions.requireAgent(rootId);
        if (!agent.activeRunId) ownedRun = await sessions.createRun(rootId);
        await sessions.setStatus(rootId, "running");
        authority = recorder ? await captureNativeAuthority(runtime, rootId) : undefined; summary = ""; failed = false;
      }));
      cleanup.push(onNativeEvent(host, "message_end", event => {
        if (!recorder || event.message.role !== "assistant") return;
        summary = event.message.content.filter((part: { type: string }) => part.type === "text").map((part: { text: string }) => part.text).join("\n");
        failed = event.message.stopReason === "error"; recorder.ended(event.message, authority);
      }));
      cleanup.push(onNativeEvent(host, "context", () => { recorder?.reconcile(); }));
      cleanup.push(onNativeEvent(host, "model_select", syncModel));
      cleanup.push(onNativeEvent(host, "agent_settled", async event => {
        runExternal = undefined;
        if (event.aborted) await Promise.all([commands.cancelFor(rootId), approvals.cancelPendingFor(rootId)]);
        recorder?.reconcile();
        if (ownedRun && (await sessions.requireAgent(rootId)).activeRunId === ownedRun.id) await sessions.recordOutcome({ runId: ownedRun.id, agentId: rootId, status: event.aborted ? "interrupted" : failed ? "failed" : "completed", summary }, { notifyParent: false });
        ownedRun = undefined; authority = undefined;
      }));
      cleanup.push(async () => {
        for (const agent of await sessions.listAgents(rootId)) {
          await commands.cancelFor(agent.id); await approvals.cancelPendingFor(agent.id);
          if (agent.activeRunId) await sessions.recordInterruption(agent.id);
        }
      });
      host.signal.throwIfAborted();
      return { runtime, dispose };
    } catch (error) {
      try { await dispose(); } catch (cleanupError) { throw new AggregateError([error, cleanupError], "Native service preparation and rollback failed."); }
      throw error;
    }
  });
}

export const nativeServicesFactory: NativeServiceFactory = createNativeCompositionFactory({ contextFetch: process.env.PI_CONTEXT_FETCH !== "0" });
