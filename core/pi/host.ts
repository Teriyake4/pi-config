import { requireSessionFile } from "../types.ts";
import { enforceSubagentReservation, policyToolIdFor, UNBOUND_SUBAGENT_TOOLS } from "../tools/index.ts";
import { currentManagedInput } from "./input-context.ts";
import { randomUUID } from "node:crypto";
import { createInterface } from "node:readline";
import type { Readable, Writable } from "node:stream";
import { ModelRuntime, SessionManager, SettingsManager } from "@earendil-works/pi-coding-agent";
import type { AgentSession, BashOperations, ExtensionAPI, ExtensionError, ExtensionFactory, ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import type { ManagedPiStart, PiHostAdapter } from "./index.ts";
import type { AgentRunner, AgentRun, InputReceipt, PendingApproval, RunOutcome } from "../sessions/index.ts";
import type { WorkspaceSnapshot } from "../workspace/index.ts";
import { VISIBLE_USER_ENTRY } from "./transcripts.ts";
import { createManagedTui } from "./tui.ts";
import { interruptManagedAgent } from "./interrupt.ts";
import { createNativeRunner } from "./runners.ts";
import { createManagedHistoryProjection, recordRunProvenance, VISIBLE_ASSISTANT_ENTRY } from "./history.ts";
import { assertSdkVersion, assertSameSavedChildBranch, SDK_VERSION, createControlledLoader, createControlledSession, bindControlledStart, controlledQueue, sdkDirectory } from "./sdk.ts";
import type { ControlledContextAugmentation } from "./sdk.ts";
import { createChildBudget, isBudgetRejection } from "./child-budget.ts";
import type { QueuedInput } from "../sessions/index.ts";

/** Durable, ID-exact, idempotent atomic draft append. No read/save fallback: fail visibly. */
async function retainDraft(sessions: { mergeDraft?: (id: string, items: readonly QueuedInput[]) => Promise<void> }, agentId: string, inputs: readonly QueuedInput[]): Promise<void> {
  if (!inputs.length) return;
  if (typeof sessions.mergeDraft !== "function") throw new Error("Durable draft merge is unavailable; budget-withheld input was not saved.");
  await sessions.mergeDraft(agentId, inputs);
}
import { createSessionFile, privateFile } from "./private.ts";
import { fingerprintJson } from "../policy/bindings.ts";
import { stat } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { join } from "node:path";

export interface LiveChildTextSnapshot {
  readonly text: string;
  /** Recheck after the caller's asynchronous authorization, before exposing text. */
  isCurrent(): boolean;
}

export interface ConcreteHostOptions {
  attach(runner: AgentRunner): void;
  input?: Readable;
  output?: Writable;
  diagnostics?: Writable;
  models?: ModelRuntime;
  presentation?: "tui" | "console";
  requireExistingSession?: boolean;
  controlledChildQueue?: {
    validateRun(runId: string, starting?: boolean): Promise<void>;
    liveText?: {
      bind(read: (runId: string) => Promise<LiveChildTextSnapshot | undefined>): void;
      changed(runId: string): void;
    };
    bindHistory(verify: (saved: SessionManager) => void): void;
  };
  /** Trusted policy hydration after tool registration, before historical context is loaded. */
  prepareHistory?: () => Promise<void>;
  /** Trusted terminal injection for offline native-component integration tests. */
  terminal?: NonNullable<Parameters<typeof createManagedTui>[2]>["terminal"];
  /** Trusted diagnostic observer. Raw SDK errors are never printed or persisted by default. */
  onExtensionError?(error: ExtensionError): void;
  onInputReceipt?(receipt: InputReceipt): void;
  onTranscriptEntry?(agentId: string, entryId: string): void;
  /** Controlled children only: ephemeral display counters for the exact accepted run. */
  onRunMetrics?(metrics: import("../runtime/index.ts").ChildRunMetrics): void;
  /** Runs the restricted protocol, never Pi's unrestricted stock RPC dispatcher. */
  rpc?: (context: { request: ManagedPiStart; runner: AgentRunner; session: AgentSession }) => Promise<void>;
  /** Placeholder for the trusted child context/skills layer (controlled children only).
   * Receives the persisted agent record; returns a non-authoritative request augmentation. */
  childContext?: (agent: import("../sessions/index.ts").AgentRecord) => ControlledContextAugmentation | undefined;
}

export function policyBashOperations(runtime: ManagedPiStart["runtime"], signal: AbortSignal): BashOperations {
  return {
    async exec(command, _cwd, options) {
      const args: import("../types.ts").JsonObject = { command, network: "off" };
      if (options.timeout !== undefined) args.timeout = options.timeout;
      const result = await runtime.tools.dispatch(runtime.scope.agentId, "bash", args, { signal: AbortSignal.any([signal, ...(options.signal ? [options.signal] : [])]) });
      if (result.isError) throw new Error("Managed bash execution failed.");
      options.onData(Buffer.from(result.text));
      return { exitCode: typeof result.details?.exitCode === "number" ? result.details.exitCode : null };
    },
  };
}

/** Explicit UI commands run outside the runner ledger and any supervisor input lock. */
export function managedInputDispatcher(request: ManagedPiStart, session: AgentSession, runner: AgentRunner, print: (text: string) => void, onReceipt?: (receipt: InputReceipt) => void) {
  return async (raw: string, intent: "steer" | "followUp" = "steer"): Promise<InputReceipt> => {
    const text = raw.trim();
    if (text.startsWith("/")) {
      const name = text.slice(1).split(/\s/, 1)[0]!;
      if (!session.extensionRunner.getCommand(name)) throw new Error("Unknown managed command.");
      await session.prompt(text, { source: "interactive", expandPromptTemplates: true });
    } else if (text.startsWith("!")) {
      const excludeFromContext = text.startsWith("!!");
      const command = text.slice(excludeFromContext ? 2 : 1).trim();
      if (!command) throw new Error("Managed bash requires a command.");
      const result = await session.extensionRunner.emitUserBash({ type: "user_bash", command, excludeFromContext, cwd: session.sessionManager.getCwd() });
      if (result?.operations) await session.executeBash(command, print, { operations: result.operations, excludeFromContext });
      else if (result?.result) { session.recordBashResult(command, result.result, { excludeFromContext }); print(result.result.output); }
      else throw new Error("Managed bash has no policy-backed operations; local shell fallback is forbidden.");
    } else return runner.submit({ id: randomUUID(), text: raw, intent });
    const receipt: InputReceipt = { id: randomUUID(), agentId: request.scope.agentId, disposition: "handled" };
    onReceipt?.(receipt);
    return receipt;
  };
}

/** All API escape hatches belong to trusted adapters, never discovered extensions. */
function restrictFactory(factory: ExtensionFactory): ExtensionFactory {
  return (pi) => factory(new Proxy(pi, {
    get(target, key, receiver) {
      if (["exec", "registerProvider", "registerNativeProvider", "registerVirtualModel", "registerMcpServer"].includes(String(key))) {
        return () => { throw new Error(`Managed extension API ${String(key)} is forbidden.`); };
      }
      if (key === "on") return (name: string, handler: unknown) => {
        if (name === "resources_discover") throw new Error("Managed extensions cannot discover resources.");
        return Reflect.apply(target.on, target, [name, handler]);
      };
      return Reflect.get(target, key, receiver);
    },
  }) as ExtensionAPI);
}

export async function createEphemeralModelRuntime(): Promise<ModelRuntime> {
  await assertSdkVersion();
  const { AuthStorage } = await import(pathToFileURL(join(sdkDirectory, "dist/core/auth-storage.js")).href) as {
    AuthStorage: { inMemory(): NonNullable<Parameters<typeof ModelRuntime.create>[0]>["credentials"] };
  };
  return ModelRuntime.create({ credentials: AuthStorage.inMemory()!, modelsPath: null, allowModelNetwork: false });
}

export function createPiHost(options: ConcreteHostOptions): PiHostAdapter {
  return {
    version: SDK_VERSION,
    async start(request) {
      await assertSdkVersion();
      if (request.nativeOptions.noTools !== "all" || request.nativeOptions.tools.length ||
          request.startupPolicy.hostShell !== "forbidden" || request.startupPolicy.resourceDiscovery !== "disabled" ||
          request.startupPolicy.resources !== "explicit-policy-readable-only" ||
          request.startupPolicy.indirectTools !== "disabled-until-policy-backed" ||
          request.startupPolicy.restoredContext !== "policy-filtered-before-model" ||
          request.startupPolicy.nativeFileAttachments !== "disabled-or-intercepted-before-read") throw new Error("Unsupported managed startup policy.");
      if (request.mode === "rpc" && !options.rpc) throw new Error("Managed RPC requires the controlled transport.");
      const { runtime, scope } = request;
      const agent = await runtime.sessions.requireAgent(scope.agentId);
      const policy = await runtime.policy.effective(scope.agentId);
      const copy = await runtime.workspace.currentWorkingCopy(scope.agentId);
      if (agent.workingCopyId !== scope.workingCopyId || copy.id !== scope.workingCopyId || policy.revision !== scope.policyRevision || agent.policyRevision !== policy.revision) throw new Error("Managed agent, copy and installed policy differ from scope.");
      const cwd = copy.roots[0]?.stagedDirectory;
      if (!cwd) throw new Error("Managed working copy has no staged root.");
      const output = options.output ?? process.stdout;
      const diagnostics = options.diagnostics ?? process.stderr;
      const input = options.input ?? process.stdin;
      let session: AgentSession | undefined;
      let runner: AgentRunner | undefined;
      let io: ReturnType<typeof createConsole> | Awaited<ReturnType<typeof createManagedTui>> | undefined;
      let closing: Promise<void> | undefined;
      let startup = true;
      let startupError = false;
      const cleanups: (() => void)[] = [];
      const commandsLifetime = new AbortController();
      const close = (): Promise<void> => {
        closing ??= (async () => {
          commandsLifetime.abort();
          io?.close();
          for (const cleanup of cleanups) cleanup();
          try { await runner?.close(); }
          finally {
            if (session) {
              try { await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" }); }
              finally { session.dispose(); }
            }
          }
        })();
        return closing;
      };
      try {
        const notifyParent = scope.agentId !== scope.rootAgentId;
        // Controlled children only; the root is never budgeted.
        const budget = notifyParent ? createChildBudget() : undefined;
        let ownedRun: { run: AgentRun; base?: WorkspaceSnapshot } | undefined;
        let runSummary = "";
        let runFailed = false;
        let provenanceId: string | undefined;
        const liveText = options.controlledChildQueue?.liveText;
        let liveRunId: string | undefined;
        let partial: { readonly runId: string; readonly provenanceId: string; readonly text: string } | undefined;
        const clearPartial = () => {
          const prior = partial; partial = undefined;
          if (prior?.text) liveText?.changed(prior.runId);
        };
        const clearLiveRun = () => { liveRunId = undefined; clearPartial(); };
        type Metrics = { -readonly [K in keyof import("../runtime/index.ts").ChildRunMetrics]: import("../runtime/index.ts").ChildRunMetrics[K] };
        let metrics: Metrics | undefined;
        const emitMetrics = () => {
          if (!metrics || commandsLifetime.signal.aborted) return;
          try { options.onRunMetrics?.({ ...metrics }); } catch { /* Display counters never affect the run. */ }
        };
        const metricsActivity = (activity: Metrics["activity"], toolName?: string) => {
          if (!metrics || metrics.endedAt !== undefined || (metrics.activity === activity && metrics.toolName === toolName)) return;
          metrics.activity = activity;
          if (toolName) metrics.toolName = toolName; else delete metrics.toolName;
          emitMetrics();
        };
        if (liveText) {
          cleanups.push(runtime.events.subscribe("policy.changed", policy => {
            if ([scope.rootAgentId, scope.parentId, scope.agentId].includes(policy.agentId)) clearLiveRun();
          }), clearLiveRun);
          cleanups.push(runtime.events.subscribe("agent.changed", current => {
            if (current.id === scope.agentId && (current.activeRunId !== liveRunId || current.status === "stopping")) clearLiveRun();
          }));
          liveText.bind(async runId => {
            const snapshot = partial, sessionSnapshot = session;
            if (!snapshot?.text || snapshot.runId !== runId || !sessionSnapshot) return undefined;
            const manager = sessionSnapshot.sessionManager;
            const isCurrent = () => !commandsLifetime.signal.aborted && session === sessionSnapshot && session.sessionManager === manager &&
              partial === snapshot && liveRunId === runId && provenanceId === snapshot.provenanceId;
            const projection = await createManagedHistoryProjection(runtime, manager, snapshot.provenanceId);
            await projection.revalidate();
            await options.controlledChildQueue!.validateRun(runId);
            await runtime.transcripts.requireReadable(scope.rootAgentId, scope.agentId);
            return isCurrent() ? { text: snapshot.text, isCurrent } : undefined;
          });
        }
        const settleOwnedRun = async (status: RunOutcome["status"], summary: string, retentionError?: string): Promise<void> => {
          const owned = ownedRun; ownedRun = undefined;
          if (!owned) return;
          // An explicit interruption/recovery may already have settled this reservation.
          if ((await runtime.sessions.requireAgent(scope.agentId)).activeRunId !== owned.run.id) return;
          let outcome: RunOutcome = { runId: owned.run.id, agentId: scope.agentId, status, summary };
          const stop = budget?.outcome();
          if (stop && status !== "interrupted") outcome = { ...outcome, status: "interrupted", error: stop.error };
          if (retentionError) outcome = { ...outcome, status: "failed", error: outcome.error ? `${outcome.error} ${retentionError}` : retentionError };
          if (notifyParent) {
            try {
              const proposal = owned.base ? await runtime.workspace.diffFromBase(scope.agentId, owned.base) : await runtime.workspace.proposal(scope.agentId);
              const current = await runtime.sessions.requireAgent(scope.agentId);
              if (proposal.agentId !== scope.agentId || proposal.copyId !== current.workingCopyId) throw new Error("Invalid child proposal binding.");
              outcome = { ...outcome, proposal };
            } catch {
              outcome = { ...outcome, status: status === "interrupted" ? status : "failed", error: "Managed child proposal capture failed." };
            }
          }
          await runtime.sessions.recordOutcome(outcome, { notifyParent });
        };
        const budgetWithhold: { current?: () => Promise<void>; failure?: unknown } = {};
        const guard: ExtensionFactory = (pi) => {
          // Host ctx.abort() goes through the managed interrupt (input lock, async); the reservation
          // gate needs the run signal aborted before the provider request is issued.
          enforceSubagentReservation(pi, request.subagentTools ?? UNBOUND_SUBAGENT_TOOLS, () => session!.agent.abort());
          pi.on("before_agent_start", async () => {
            // This boundary runs only for accepted idle input, never handled input or
            // busy queues. Do not reacquire the caller's non-reentrant input lock.
            const current = await runtime.sessions.requireAgent(scope.agentId);
            const tracked = currentManagedInput()?.runId;
            if (tracked && (current.activeRunId !== tracked || !["starting", "running"].includes(current.status))) {
              return; // The controlled start gate rejects before Agent.prompt.
            }
            if (!tracked && !current.activeRunId) {
              ownedRun = { run: await runtime.sessions.createRun(scope.agentId, { notifyParent }) };
              if (notifyParent) ownedRun.base = await runtime.workspace.snapshotPermittedState(scope.agentId);
            }
            // Extension-reserved runs retain their caller's proposal/settlement owner.
            if (!tracked) await runtime.sessions.setStatus(scope.agentId, "running");
            provenanceId = await recordRunProvenance(runtime, session!.sessionManager);
            clearLiveRun();
            if (liveText) liveRunId = tracked ?? ownedRun?.run.id ?? current.activeRunId;
            const metricsRun = notifyParent && options.onRunMetrics ? tracked ?? ownedRun?.run.id ?? current.activeRunId : undefined;
            metrics = metricsRun ? { agentId: scope.agentId, runId: metricsRun, startedAt: Date.now(), toolUses: 0, tokens: 0, activity: "thinking" } : undefined;
            emitMetrics();
            runSummary = ""; runFailed = false;
            // Every accepted run starts a fresh budget from the persisted, attenuated options.
            budget?.reset(current.childOptions);
          });
          pi.on("message_end", (event) => {
            if (event.message.role !== "assistant") return;
            if (isBudgetRejection(event.message)) return; // never masks an earlier real provider failure
            runSummary = event.message.content.filter((part) => part.type === "text").map((part) => part.text).join("\n");
            runFailed = event.message.stopReason === "error";
            if (request.mode === "interactive" && runSummary) io?.print(runSummary);
          });
          pi.on("agent_settled", async (event) => {
            clearLiveRun();
            if (metrics) {
              metrics.endedAt = Date.now(); metrics.activity = "idle"; delete metrics.toolName;
              emitMetrics(); metrics = undefined;
            }
            // Budget-withheld input whose durable merge failed: one idempotent retry; if it
            // still fails the run is reported failed (exact originals remain held in memory).
            let retentionError: string | undefined;
            const lateQueued = session!.getSteeringMessages().length > 0 || session!.getFollowUpMessages().length > 0;
            // Also capture input committed to Pi's queue after the final withhold pass (tracked, never raw-cleared).
            if (budgetWithhold.failure !== undefined || (budget?.stopped && lateQueued)) {
              budgetWithhold.failure = undefined;
              try { await budgetWithhold.current?.(); }
              catch { retentionError = "Budget-withheld child input could not be saved to drafts."; }
            }
            if (retentionError) diagnostics.write(`${retentionError}\n`);
            await settleOwnedRun(event.aborted ? "interrupted" : runFailed ? "failed" : "completed", runSummary, retentionError);
          });
          pi.on("user_bash", () => ({ operations: policyBashOperations(runtime, commandsLifetime.signal) }));
          pi.on("tool_call", async (event) => {
            try {
              (request.subagentTools ?? UNBOUND_SUBAGENT_TOOLS).assert(pi, event.toolName);
              const toolId = policyToolIdFor(event.toolName);
              const tool = runtime.tools.requirePolicyBackedTool(toolId);
              const current = await runtime.policy.effective(scope.agentId);
              if (!current.toolIds.includes(toolId) || (event.parentToolCallId ? tool.capability.exposure === "direct" : tool.capability.exposure === "indirect")) throw new Error("Tool is outside the current capability ceiling.");
              provenanceId = await recordRunProvenance(runtime, session!.sessionManager);
            } catch { return { block: true, reason: "No permitted policy-backed route exists for this tool." }; }
            return undefined;
          });
          // Nothing here resolves @paths or dropped file names. Only managed input extensions
          // may turn references into authorized, bounded attachment content.
        };
        const factories = [
          { name: "host-guard", factory: guard },
          ...request.extensions.map((extension) => ({
            name: typeof extension === "function" ? "managed" : extension.name,
            factory: restrictFactory(typeof extension === "function" ? extension : extension.factory),
          })),
        ];
        const loader = await createControlledLoader(cwd, factories);
        await options.prepareHistory?.();
        if (options.requireExistingSession) await privateFile(scope.configuration.privateStoreDirectory, requireSessionFile(agent.session));
        else await createSessionFile(scope.configuration.privateStoreDirectory, requireSessionFile(agent.session), agent.session.id, cwd);
        if ((await stat(requireSessionFile(agent.session))).size > 32 * 1024 * 1024) throw new Error("Managed history transcript exceeds its read budget.");
        const manager = SessionManager.open(requireSessionFile(agent.session), undefined, cwd);
        if (manager.getSessionId() !== agent.session.id) throw new Error("Managed Pi session identity mismatch.");
        options.controlledChildQueue?.bindHistory(saved => assertSameSavedChildBranch(manager, saved));
        const settings = SettingsManager.inMemory({ compaction: { enabled: false }, retry: { enabled: false }, cacheWarming: "off" });
        const history = await createManagedHistoryProjection(runtime, manager);
        const childContext = notifyParent ? options.childContext?.(agent) : undefined;
        session = await createControlledSession({ cwd, loader, manager, settings, history, models: options.models ?? await createEphemeralModelRuntime(), provider: agent.model.provider, modelId: agent.model.id,
          ...(budget ? { budget, budgetWithhold } : {}), ...(childContext ? { augmentContext: childContext } : {}) });
        cleanups.push(session.subscribe((event) => {
          if (metrics) {
            if (event.type === "message_start" && event.message.role === "assistant") metricsActivity("thinking");
            else if (event.type === "message_update" && event.assistantMessageEvent.type === "text_delta") metricsActivity("writing");
            else if (event.type === "tool_execution_start" && metrics.endedAt === undefined) {
              metrics.toolUses++;
              const name = typeof event.toolName === "string" ? event.toolName.replace(/[^A-Za-z0-9_.-]/g, "").slice(0, 32) : "";
              metrics.activity = "tool";
              if (name) metrics.toolName = name; else delete metrics.toolName;
              emitMetrics();
            } else if (event.type === "tool_execution_end") metricsActivity("thinking");
            else if (event.type === "message_end" && event.message.role === "assistant" && metrics.endedAt === undefined) {
              const total = (event.message as { usage?: { totalTokens?: unknown } }).usage?.totalTokens;
              if (typeof total === "number" && Number.isFinite(total) && total > 0) { metrics.tokens += total; emitMetrics(); }
            }
          }
          // Pi serializes assistant start/update/end but copies message objects during
          // streaming. Use the message boundary, not the SDK message object's identity.
          if (event.type === "message_start" && event.message.role === "assistant") {
            clearPartial();
            if (liveRunId && provenanceId) partial = { runId: liveRunId, provenanceId, text: "" };
          } else if (partial && event.type === "message_update" && event.assistantMessageEvent.type === "text_delta") {
            partial = { ...partial, text: (partial.text + event.assistantMessageEvent.delta.slice(-16384)).slice(-16384) };
            liveText?.changed(partial.runId);
          }
          if (event.type !== "message_end" || event.message.role !== "assistant") return;
          // Pi emits message_end before appendMessage, but performs that append
          // synchronously before returning to the microtask queue. Normal message
          // persistence does not emit entry_appended in 1.4.0.
          clearPartial();
          const message = event.message;
          const authority = provenanceId;
          queueMicrotask(() => {
            const entry = manager.getBranch().findLast((candidate) => candidate.type === "message" && candidate.message === message);
            if (entry) {
              if (!authority) throw new Error("Managed assistant persistence lacks provenance.");
              manager.appendCustomEntry(VISIBLE_ASSISTANT_ENTRY, { entryId: entry.id, provenanceId: authority, messageHash: fingerprintJson(message) });
              options.onTranscriptEntry?.(scope.agentId, entry.id);
            }
          });
        }));
        runner = createNativeRunner({
          agentId: scope.agentId, kind: request.mode, session,
          ...(budget ? { budgetStop: () => budget.outcome(), budgetWithhold, async retainBudgetUnsent(inputs: readonly QueuedInput[]) { await retainDraft(runtime.sessions, scope.agentId, inputs); } } : {}),
          ...(options.controlledChildQueue ? { controlledQueue: controlledQueue(session), bindStart: bindControlledStart(session), validateQueuedRun: options.controlledChildQueue.validateRun,
            async retainUnsent(inputs) {
              await runtime.sessions.mergeDraft(scope.agentId, inputs);
            },
          } : {}),
          async cancelFor() {
            session!.abortBash();
            const results = await Promise.allSettled([runtime.approvals.cancelPendingFor(scope.agentId), runtime.commands.cancelFor(scope.agentId)]);
            const errors = results.filter((result) => result.status === "rejected").map((result) => result.reason);
            if (errors.length) throw new AggregateError(errors, "Managed cancellation failed.");
          },
          async validateTools(ids) {
            const current = await runtime.policy.effective(scope.agentId);
            const permitted = runtime.tools.directToolsAllowedBy(current);
            if (ids.some((id) => !permitted.includes(id))) throw new Error("Tool visibility exceeds current policy.");
          },
          onDeliveredInput(input, entryId) {
            if (!entryId) throw new Error("Managed delivery requires a native persisted entry ID.");
            const entry = manager.getEntry(entryId);
            if (!entry || entry.type !== "message" || !provenanceId) throw new Error("Managed user persistence lacks provenance.");
            manager.appendCustomEntry(VISIBLE_USER_ENTRY, { entryId, inputId: input.id, text: input.text, provenanceId, messageHash: fingerprintJson(entry.message) });
            options.onTranscriptEntry?.(scope.agentId, entryId);
          },
          onReceipt(receipt) { options.onInputReceipt?.(receipt); },
          onBackgroundError() {
            diagnostics.write("Managed Pi run failed after input acceptance.\n");
            void settleOwnedRun("failed", "Managed Pi run failed.").catch(() => diagnostics.write("Managed run settlement failed.\n"));
          },
        });
        options.attach(runner);
        const activeRunner = runner;

        const dispatch = managedInputDispatcher(request, session, runner, (text) => io?.print(text), options.onInputReceipt);
        io = request.mode === "interactive" ? options.presentation === "console" ? createConsole(input, output, diagnostics, request, runner, dispatch) : await createManagedTui(request, runner, { dispatch, ...(options.terminal ? { terminal: options.terminal } : {}) }) : undefined;
        await session.bindExtensions({
          mode: request.mode === "interactive" && options.presentation !== "console" ? "tui" : "rpc",
          ...(io ? { uiContext: io.ui } : {}),
          abortHandler: () => { void interruptManagedAgent(runtime, activeRunner).catch(() => diagnostics.write("Interrupt failed.\n")); },
          shutdownHandler: () => { io?.close(); },
          onError(error) {
            options.onExtensionError?.(error);
            startupError = true;
            if (!startup) { diagnostics.write("Managed extension failed; closing the session.\n"); void close().catch(() => {}); }
          },
        });
        if (startupError) throw new Error("Managed extension startup failed; no host session was opened.");
        await runner.setVisibleTools(runtime.tools.directToolsAllowedBy(await runtime.policy.effective(scope.agentId)));
        await history.revalidate();
        if (history.visible.length) {
          io?.print("Resumed managed conversation. Historical attachments are withheld; tasks do not restart automatically.");
          for (const message of history.visible) io?.print(`${message.role}: ${message.text}`);
        }
        startup = false;
        const readySession = session;
        let waiting: Promise<void> | undefined;
        return {
          wait() { waiting ??= request.mode === "rpc" ? options.rpc!({ request, runner: activeRunner, session: readySession }) : io!.run(); return waiting; },
          close,
        };
      } catch (error) { await close(); throw error; }
    },
  };
}

function createConsole(input: Readable, output: Writable, diagnostics: Writable, request: ManagedPiStart, runner: AgentRunner, dispatch: ReturnType<typeof managedInputDispatcher>) {
  const rl = createInterface({ input, output, terminal: false });
  rl.pause();
  let ended = false;
  let resolveEnd!: () => void;
  const done = new Promise<void>((resolve) => { resolveEnd = resolve; });
  const dialogs: { id: string; resolve(value: string | undefined): void }[] = [];
  const pendingApprovals = new Map<string, PendingApproval>();
  const cleanups: (() => void)[] = [];
  const showApproval = (approval: PendingApproval): void => {
    pendingApprovals.set(approval.id, approval);
    output.write(`\nApproval ${approval.id} for ${approval.binding.agentId}: ${approval.description}\n/approve ${approval.id} or /deny ${approval.id}\n`);
  };
  cleanups.push(request.runtime.events.subscribe("approval.requested", showApproval));
  cleanups.push(request.runtime.events.subscribe("approval.resolved", (resolution) => { pendingApprovals.delete(resolution.id); }));
  cleanups.push(runner.events.subscribe("activity", (event) => { diagnostics.write(`[${event.agentId}] ${event.text}\n`); }));
  const ask = async (title: string, options?: { signal?: AbortSignal; timeout?: number }): Promise<string | undefined> => {
    const id = randomUUID();
    output.write(`${title}\n/reply ${id} <answer>\n`);
    return new Promise((resolve) => {
      let settled = false;
      const finish = (value: string | undefined): void => {
        if (settled) return; settled = true;
        clearTimeout(timer); options?.signal?.removeEventListener("abort", cancel);
        const index = dialogs.findIndex((dialog) => dialog.id === id); if (index >= 0) dialogs.splice(index, 1);
        resolve(value);
      };
      const cancel = (): void => finish(undefined);
      const timer = options?.timeout === undefined ? undefined : setTimeout(cancel, options.timeout);
      dialogs.push({ id, resolve: finish });
      options?.signal?.addEventListener("abort", cancel, { once: true });
      if (options?.signal?.aborted) cancel();
    });
  };
  const noVisual = (): never => { throw new Error("This managed text console does not support Pi TUI components."); };
  const ui = new Proxy({
    select: async (title: string, choices: string[], options?: { signal?: AbortSignal; timeout?: number }) => { const answer = await ask(`${title}: ${choices.join(" | ")}`, options); return choices.includes(answer ?? "") ? answer : undefined; },
    confirm: async (title: string, message: string, options?: { signal?: AbortSignal; timeout?: number }) => (await ask(`${title}: ${message} [yes/no]`, options)) === "yes",
    input: async (title: string, _placeholder?: string, options?: { signal?: AbortSignal; timeout?: number }) => ask(title, options),
    editor: async (title: string) => ask(title),
    notify: (text: string) => { output.write(`${text}\n`); },
    custom: noVisual,
    getEditorText: () => "", getEditorComponent: () => undefined,
    getToolsExpanded: () => false, getAllThemes: () => [], getTheme: () => undefined,
    setTheme: () => ({ success: false, error: "Text console has no TUI theme." }),
    onTerminalInput: () => () => {},
    setStatus: (key: string, text: string | undefined) => { if (text) diagnostics.write(`${key}: ${text}\n`); },
    setWidget: (_key: string, content: unknown) => { if (Array.isArray(content)) diagnostics.write(`${content.join("\n")}\n`); },
    setWorkingMessage() {}, setWorkingVisible() {}, setWorkingIndicator() {}, setHiddenThinkingLabel() {},
    setFooter: noVisual, setHeader: noVisual, setTitle() {},
    pasteToEditor() {}, setEditorText() {}, addAutocompleteProvider() {},
    setEditorComponent: noVisual, setToolsExpanded() {},
  }, {
    get(target, key) {
      if (key in target) return Reflect.get(target, key);
      if (key === "theme") return undefined;
      if (["setStatus", "setWidget", "setWorkingMessage", "setTitle"].includes(String(key))) return (...args: unknown[]) => {
        const text = args.filter((value) => typeof value === "string").join(": ");
        if (text) diagnostics.write(`${text}\n`);
      };
      return () => {};
    },
  }) as unknown as ExtensionUIContext;
  const close = (): void => {
    if (ended) return;
    ended = true;
    for (const unsubscribe of cleanups) unsubscribe();
    while (dialogs.length) dialogs.shift()!.resolve(undefined);
    rl.close();
    // A paused piped stdin socket still keeps Node alive after readline has closed.
    if (input === process.stdin && "unref" in input && typeof input.unref === "function") input.unref();
    resolveEnd();
  };
  return {
    ui, close, print(text: string) { output.write(`${text}\n`); },
    async run() {
      output.write(`Managed Pi ${SDK_VERSION} text console. /quit exits; /abort interrupts. No native @file reads or host !bash.\n`);
      for (const approval of await request.runtime.approvals.pendingFor()) showApproval(approval);
      rl.on("close", close);
      rl.on("line", (line) => {
        // Each line is dispatched independently: approvals remain live during blocking commands.
        void (async () => {
          const text = line.trim();
          if (!text) return;
          if (text === "/quit") { close(); return; }
          if (text === "/abort") { await interruptManagedAgent(request.runtime, runner); return; }
          const reply = /^\/reply (\S+)\s*(.*)$/s.exec(text);
          if (reply) { const index = dialogs.findIndex((dialog) => dialog.id === reply[1]); if (index >= 0) dialogs.splice(index, 1)[0]!.resolve(reply[2]); return; }
          const approval = /^\/(approve|deny) (\S+)$/.exec(text);
          if (approval) {
            const pending = pendingApprovals.get(approval[2]!);
            if (!pending) throw new Error("Approval is not pending.");
            await request.runtime.approvals.resolve(request.scope.agentId, pending.id, pending.binding, approval[1] === "approve" ? "approve" : "deny"); return;
          }
          const receipt = await dispatch(line);
          output.write(`[${receipt.disposition}] ${receipt.id}\n`);
        })().catch(() => diagnostics.write("Managed input rejected.\n"));
      });
      rl.resume();
      await done;
    },
  };
}
