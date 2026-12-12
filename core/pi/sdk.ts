import { AsyncLocalStorage } from "node:async_hooks";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { readFile } from "node:fs/promises";
import { AgentSession, convertToLlm, createEventBus, createExtensionRuntime, VERSION } from "@earendil-works/pi-coding-agent";
import type { AgentSessionConfig, Extension, ExtensionFactory, ExtensionRunner, InlineExtension, LoadExtensionsResult, ModelRuntime, ResourceLoader, SessionManager, SettingsManager } from "@earendil-works/pi-coding-agent";
import { isSupportedPiVersion, SUPPORTED_PI_VERSIONS } from "./index.ts";
export { VERSION as SDK_VERSION };
import { fingerprintJson } from "../policy/bindings.ts";
import { isManagedHistoryProjection } from "./history.ts";
import type { ManagedHistoryProjection } from "./history.ts";
import type { ChildBudget } from "./child-budget.ts";

const sdkEntry = fileURLToPath(import.meta.resolve("@earendil-works/pi-coding-agent"));
export const sdkDirectory = dirname(dirname(sdkEntry));
export function assertSdkVersionPair(exportedVersion: unknown, manifestVersion: unknown): void {
  if (!isSupportedPiVersion(exportedVersion) || exportedVersion !== manifestVersion) {
    throw new Error(`Managed harness requires an exact reviewed Pi version (${SUPPORTED_PI_VERSIONS.join(" or ")}) with matching SDK export and manifest; got export ${String(exportedVersion)}, manifest ${String(manifestVersion)}.`);
  }
}
export async function assertSdkVersion(): Promise<void> {
  const manifest = JSON.parse(await readFile(join(sdkDirectory, "package.json"), "utf8")) as { version?: unknown };
  assertSdkVersionPair(VERSION, manifest.version);
}

type LoadFactory = (factory: ExtensionFactory, cwd: string, bus: ReturnType<typeof createEventBus>, runtime: LoadExtensionsResult["runtime"], path: string) => Promise<Extension>;
/** No DefaultResourceLoader: even its no-discovery flags still invoke package resolution. */
export async function createControlledLoader(cwd: string, factories: readonly InlineExtension[]): Promise<ResourceLoader> {
  await assertSdkVersion();
  // Pi does not export the inline-only loader from its public barrel. This exact-version
  // adapter deliberately uses its installed JS implementation, without jiti/discovery.
  const { loadExtensionFromFactory } = await import(pathToFileURL(join(sdkDirectory, "dist/core/extensions/loader.js")).href) as { loadExtensionFromFactory: LoadFactory };
  const runtime = createExtensionRuntime();
  const bus = createEventBus();
  const result: LoadExtensionsResult = { extensions: [], errors: [], runtime };
  for (const [index, input] of factories.entries()) {
    const name = typeof input === "function" ? String(index) : input.name;
    const factory = typeof input === "function" ? input : input.factory;
    result.extensions.push(await loadExtensionFromFactory(factory, cwd, bus, runtime, `<managed:${name}>`));
  }
  return {
    getExtensions: () => result,
    getSkills: () => ({ skills: [], diagnostics: [] }),
    getPrompts: () => ({ prompts: [], diagnostics: [] }),
    getThemes: () => ({ themes: [], diagnostics: [] }),
    getAgentsFiles: () => ({ agentsFiles: [] }),
    getSystemPrompt: () => "You are a managed coding assistant. Use only the provided policy-backed tools. Native file attachments and host shell access are unavailable.",
    getSystemPromptSource: () => undefined,
    getAppendSystemPrompt: () => [],
    getAppendSystemPromptSources: () => [],
    extendResources() { throw new Error("Dynamic resource discovery is forbidden in managed sessions."); },
    async reload() { throw new Error("Resource reload requires a new managed launch."); },
  };
}

type Agent = AgentSessionConfig["agent"];
interface AgentOptions {
  initialState: Partial<Agent["state"]>;
  streamFn: Agent["streamFunction"];
  convertToLlm: typeof convertToLlm;
  transformContext(messages: Agent["state"]["messages"], signal?: AbortSignal): Promise<Agent["state"]["messages"]>;
  finishTurn?: Agent["finishTurn"];
  sessionId: string;
}
type AgentMessages = Agent["state"]["messages"];
/** Trusted, non-authoritative request augmentation (e.g. child context/skills).
 * Runs after extension context hooks and before budgeting; managed history and
 * policy provenance are revalidated after it. It must not persist or grant anything. */
export type ControlledContextAugmentation = (messages: AgentMessages, signal?: AbortSignal) => Promise<AgentMessages>;

/** Pinned Pi 1.6.0 post-run hooks (private; verified present at construction). */
type PostRunHooks = { _handlePostAgentRun(): Promise<boolean>; _runBeforeSettleBoundary(): Promise<boolean> };
/** Pinned Pi 1.6.0 admission points (private): the exact native queue commits and run start. */
type AdmissionHooks = {
  _queueSteer(text: string, images?: unknown): Promise<void>;
  _queueFollowUp(text: string, images?: unknown): Promise<void>;
  _startRun(trigger: unknown, onStarted?: () => void): Promise<void>;
  _isEmittingAgentSettled: boolean;
  _emitAgentSettled(): Promise<void>;
};
export const BUDGET_ADMISSION_CLOSED = "Child budget closed input admission for this run; resubmit after it settles.";
export async function createControlledSession(options: {
  cwd: string; loader: ResourceLoader; manager: SessionManager; settings: SettingsManager; models: ModelRuntime;
  provider: string; modelId: string;
  history?: ManagedHistoryProjection;
  /** Controlled-child only: per-run turn/context budget (see child-budget.ts). */
  budget?: ChildBudget;
  /** Budget stop: move every unsent queued input to durable child drafts (exact IDs) and clear
   * Pi's queues. Late-bound by the runner; awaited before the run settles. Never re-queued. */
  budgetWithhold?: { current?: () => Promise<void>; failure?: unknown };
  augmentContext?: ControlledContextAugmentation;
}): Promise<AgentSession> {
  await assertSdkVersion();
  const sdkRequire = createRequire(sdkEntry);
  const modulePath = join(dirname(sdkRequire.resolve("@earendil-works/pi-agent-core/package.json")), "dist/index.js");
  const { Agent: AgentConstructor } = await import(pathToFileURL(modulePath).href) as { Agent: new (options: AgentOptions) => Agent };
  const model = options.models.getModel(options.provider, options.modelId);
  if (!model) throw new Error("Requested model is not in the pinned local Pi catalog.");
  // Raw SDK restoration is never enabled. Only the original manager's branded,
  // provenance-checked projection may restore managed visible history.
  if (options.history && !isManagedHistoryProjection(options.history, options.manager)) throw new Error("Managed history projection is not trusted for this session.");
  if (!options.history && options.manager.getEntries().some((entry) => ["message", "custom_message", "compaction", "branch_summary", "context_edit"].includes(entry.type))) {
    throw new Error("Restored model context is unsupported without a verified managed history projection; use the managed --resume selector.");
  }
  await options.history?.revalidate();
  const manager = options.history?.manager ?? options.manager;
  const runnerRef: { current?: ExtensionRunner } = {};
  const budget = options.budget;
  const agent: Agent = new AgentConstructor({
    initialState: { systemPrompt: "", model, thinkingLevel: "off", tools: [], messages: options.history ? manager.buildSessionProjection().messages : [] },
    convertToLlm,
    streamFn: (selected, context, requestOptions) => {
      // Hard bound: Pi converts this fixed error into an error response without any provider contact.
      return options.models.streamSimple(selected, budget ? budget.admit(context) : context, requestOptions);
    },
    transformContext: async (messages, signal) => {
      await options.history?.revalidate();
      let transformed = runnerRef.current ? await runnerRef.current.emitContext(messages) : messages;
      if (options.augmentContext) transformed = await options.augmentContext(transformed, signal);
      if (budget) transformed = budget.prepare(transformed);
      await options.history?.revalidate();
      return transformed;
    },
    ...(budget ? { finishTurn: (turn: Parameters<NonNullable<Agent["finishTurn"]>>[0]) => budget.finishTurn(turn, agent.hasQueuedMessages()) } : {}),
    sessionId: options.manager.getSessionId(),
  });
  // createAgentSession({tools: []}) also excludes managed extension tools forever.
  // AgentSession's real baseToolsOverride removes native implementations entirely
  // while leaving trusted managed registrations available for policy-based visibility.
  const session = new AgentSession({
    agent, sessionManager: manager, settingsManager: options.settings,
    cwd: options.cwd, resourceLoader: options.loader, modelRuntime: options.models,
    baseToolsOverride: {}, initialActiveToolNames: [], usesDefaultTools: false, extensionRunnerRef: runnerRef,
  });
  if (budget) {
    // Admission: CLOSED synchronously at the budget stop (before any draining, even if nothing
    // is queued) and kept closed through the fully awaited native settlement (_emitAgentSettled,
    // including extension/host handlers and deferred actions). While closed every entry and
    // every native commit point rejects. Attempts that entered before the stop carry an older
    // generation and stay rejected after reopening; only attempts entered afterwards are fresh.
    const admission = new AsyncLocalStorage<number>();
    let generation = 0;
    let closed = false;
    budget.onStop(() => { generation++; closed = true; });
    const native = session as unknown as AdmissionHooks;
    if (typeof native._queueSteer !== "function" || typeof native._queueFollowUp !== "function" || typeof native._startRun !== "function" || typeof native._emitAgentSettled !== "function" || typeof native._isEmittingAgentSettled !== "boolean") {
      throw new Error("Pinned Pi admission hooks are unavailable; managed child budgets cannot be enforced.");
    }
    const emitSettled = native._emitAgentSettled.bind(session);
    native._emitAgentSettled = async () => {
      try { await emitSettled(); }
      // Reopen only after the real session settlement completed, for fresh attempts only.
      finally { closed = false; }
    };
    const requireCurrent = (): void => {
      const captured = admission.getStore();
      if (closed || (captured !== undefined && captured !== generation)) throw new Error(BUDGET_ADMISSION_CLOSED);
    };
    for (const name of ["prompt", "steer", "followUp"] as const) {
      const entry = (session[name] as (...args: unknown[]) => Promise<unknown>).bind(session);
      (session as unknown as Record<string, unknown>)[name] = (...args: unknown[]) => {
        // Closed, or Pi is emitting agent_settled (it would defer the prompt and run it later
        // without acknowledgement): reject definitively, never defer.
        if (closed || (name === "prompt" && native._isEmittingAgentSettled)) return Promise.reject(new Error(BUDGET_ADMISSION_CLOSED));
        return admission.run(generation, () => entry(...args));
      };
    }
    const queueSteer = native._queueSteer.bind(session), queueFollowUp = native._queueFollowUp.bind(session), startRun = native._startRun.bind(session);
    // The check precedes Pi's first synchronous push; nothing is committed when it throws.
    native._queueSteer = (text, images) => { try { requireCurrent(); } catch (error) { return Promise.reject(error); } return queueSteer(text, images); };
    native._queueFollowUp = (text, images) => { try { requireCurrent(); } catch (error) { return Promise.reject(error); } return queueFollowUp(text, images); };
    native._startRun = (trigger, onStarted) => { try { requireCurrent(); } catch (error) { return Promise.reject(error); } return startRun(trigger, onStarted); };
    session.subscribe((event) => { if (event.type === "message_end") budget.observe(event.message as never); });
    const withhold = async (): Promise<void> => {
      if (!agent.hasQueuedMessages() && !session.getSteeringMessages().length && !session.getFollowUpMessages().length) return;
      budget.suppress();
      const sink = options.budgetWithhold?.current;
      // The runner keeps exact originals in memory until the durable merge succeeds; a
      // failure is recorded (never swallowed) and surfaced by host/runner settlement.
      if (!sink) { if (options.budgetWithhold) options.budgetWithhold.failure ??= new Error("Budget-withheld input has no durable draft retention."); return; }
      // Never raw-clear: each sink call synchronously captures Pi's queues into tracked
      // runner recovery before awaiting its write, so input accepted while a write is
      // pending is captured by the next pass (with receipts/IDs), not silently dropped.
      const queued = () => agent.hasQueuedMessages() || session.getSteeringMessages().length > 0 || session.getFollowUpMessages().length > 0;
      for (let pass = 0; pass === 0 || (queued() && pass < 64); pass++) {
        try { await sink(); } catch (error) { if (options.budgetWithhold) options.budgetWithhold.failure ??= error; }
      }
      if (queued() && options.budgetWithhold) options.budgetWithhold.failure ??= new Error("Budget-withheld input kept arriving; capture incomplete.");
    };
    // Backstop: any agent.continue() after the bound (queued input or a context-only
    // continuation) starts no turn and never contacts the provider.
    const nativeContinue = agent.continue.bind(agent);
    agent.continue = async () => {
      if (budget.stopped) { budget.suppress(); await withhold(); return; }
      return nativeContinue();
    };
    // End AgentSession's post-run loop once spent: no retry/queue/extension continuation.
    // agent_before_settle handlers still run exactly once; only their continue request is refused.
    const hooks = session as unknown as PostRunHooks;
    if (typeof hooks._handlePostAgentRun !== "function" || typeof hooks._runBeforeSettleBoundary !== "function") {
      throw new Error("Pinned Pi post-run hooks are unavailable; managed child budgets cannot be enforced.");
    }
    const postRun = hooks._handlePostAgentRun.bind(session), beforeSettle = hooks._runBeforeSettleBoundary.bind(session);
    hooks._handlePostAgentRun = async () => {
      const proceed = await postRun();
      if (!budget.stopped) return proceed;
      await withhold();
      return false;
    };
    hooks._runBeforeSettleBoundary = async () => {
      const proceed = await beforeSettle();
      if (!budget.stopped) return proceed;
      if (proceed) budget.suppress();
      await withhold();
      return false;
    };
  }
  return session;
}

/** Controlled text-only queue: prepare once through Pi's input hooks, then commit synchronously.
 * AgentSession.steer/followUp combine these steps across an await with no run fence.
 */
type ControlledQueueMessage = { role: "user"; content: string; timestamp: number };
export function controlledQueue(session: AgentSession) {
  return {
    get running() { return session.isStreaming && session.agent.state.isStreaming && !session.agent.signal?.aborted; },
    async prepare(text: string, intent: "steer" | "followUp", source: "rpc" | "interactive") {
      if (text.startsWith("/")) throw new Error("Queued child input cannot invoke commands.");
      const result = await session.extensionRunner.emitInput(text, undefined, source, intent);
      if (result.action === "handled") return undefined;
      if (result.action === "transform" && result.images?.length) throw new Error("Controlled child queue accepts text only.");
      return { role: "user" as const, content: result.action === "transform" ? result.text : text, timestamp: Date.now() };
    },
    enqueue(intent: "steer" | "followUp", message: ControlledQueueMessage) {
      session.agent[intent](message);
    },
    get pending() { return session.agent.hasQueuedMessages(); },
    takePending() {
      // Pi only previews the next batch (steering before follow-ups). Capture both
      // queues synchronously, without touching messages the loop already pulled.
      const agent = session.agent;
      const { steeringMode, followUpMode } = agent;
      try {
        agent.steeringMode = agent.followUpMode = "all";
        const first = agent.peekQueuedMessages();
        agent.clearSteeringQueue();
        const second = agent.peekQueuedMessages();
        return [...new Set([...first, ...second])];
      } finally { agent.steeringMode = steeringMode; agent.followUpMode = followUpMode; }
    },
  };
}

/** The pinned session invokes public Agent.prompt after input/auth preparation and
 * inside its settlement try/finally, before Agent emits or persists any message. */
export function bindControlledStart(session: AgentSession) {
  const gate = new AsyncLocalStorage<() => Promise<() => void>>();
  const nativePrompt = session.agent.prompt.bind(session.agent);
  session.agent.prompt = async (...args) => {
    const check = gate.getStore();
    if (check) (await check())();
    return Reflect.apply(nativePrompt, undefined, args) as Promise<void>;
  };
  return <T>(check: () => Promise<() => void>, prompt: () => T): T => gate.run(check, prompt);
}

/** A live manager may only be reused for the exact persisted branch it represents. */
export function assertSameSavedChildBranch(live: SessionManager, saved: SessionManager): void {
  // Pre-consolidation sessions could hold display-only cards until the next assistant response.
  // Allow that unpublished suffix, not changes to any persisted conversation entry.
  const entries = live.getEntries();
  const persisted = saved.getEntries();
  const suffix = entries.slice(persisted.length);
  const displayOnly = suffix.every(entry => entry.type === "custom" && entry.customType === "harness.agents-view.card.v1");
  if (saved.getSessionId() !== live.getSessionId() || !displayOnly ||
      (!suffix.length && saved.getLeafId() !== live.getLeafId()) ||
      JSON.stringify(persisted.map(entry => fingerprintJson(JSON.parse(JSON.stringify(entry))))) !==
      JSON.stringify(entries.slice(0, persisted.length).map(entry => fingerprintJson(JSON.parse(JSON.stringify(entry)))))) {
    throw new Error("Saved child transcript diverges from the live branch.");
  }
}
