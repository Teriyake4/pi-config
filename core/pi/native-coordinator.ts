import { createHash, randomUUID } from "node:crypto";
import { DEFAULT_MAX_BYTES, DEFAULT_MAX_LINES, truncateTail } from "@earendil-works/pi-coding-agent";
import type { BashOperations, ExtensionAPI, ExtensionContext, SessionStartEvent, ToolInfo, UserBashEvent } from "@earendil-works/pi-coding-agent";
import { assertCommandText, DEFAULT_COMMAND_TIMEOUT_MS } from "../execution/limits.ts";
import { fingerprintJson } from "../policy/bindings.ts";
import type { AuthorizedOperation, OperationRequest } from "../policy/index.ts";
import type { CommandRequest } from "../workspace/index.ts";
import type { HarnessRuntime } from "../runtime/index.ts";
import type { NativeHostPorts, NativeServiceFactory, NativeServiceLifetime, NativeSessionBinding } from "../runtime/native-services.ts";
import { registerNativeToolOverrides } from "./native-tools.ts";
import { isSubagentToolName, SubagentToolBinding } from "../tools/index.ts";
import type { HarnessSubagentRegistrar, SubagentToolGuard } from "../tools/index.ts";

const CHANNEL = "pi-config:native-coordinator:v1";
const TRUNCATED_NOTICE = "[Sandbox output truncated]";
const SHELL_CLEANUP_FAILURE = {
  supervisor: "process teardown was not confirmed; scratch was left untouched",
  scratch: "could not remove temporary scratch",
  staging: "could not remove the staged project copy",
};
type ShellCleanupPhase = keyof typeof SHELL_CLEANUP_FAILURE;
export type { ExtensionId as NativeFeatureId } from "./index.ts";
import type { ExtensionId as NativeFeatureId } from "./index.ts";
export type NativeCleanup = () => void | Promise<void>;
export interface NativeLifecycle {
  ready?(runtime: HarnessRuntime, host: NativeHostPorts): void | NativeCleanup | Promise<void | NativeCleanup>;
}
export interface NativeFeatureAccess {
  readonly mode: "native";
  /** Checks readiness AND current native session identity. Never capture its result across replacement. */
  requireRuntime(context: ExtensionContext): HarnessRuntime;
  isMemoryOnly(context: ExtensionContext): boolean;
  onLifecycle(hooks: NativeLifecycle): void;
  /** Present only for the subagents feature: one-shot registrar for this coordinator's binding. */
  readonly claimSubagentRegistrar?: () => HarnessSubagentRegistrar;
  /** True for the current memory-only session once native services are installed. */
  hasMemoryRuntime?(context: ExtensionContext): boolean;
}

export type NativeRegistration = (pi: ExtensionAPI, access: NativeFeatureAccess) => void;
export type NativeBootstrapState = "collecting" | "starting" | "ready" | "memory-only" | "suspended" | "unavailable" | "disposed";

type SessionManager = ExtensionContext["sessionManager"];
interface MemoryBinding {
  readonly binding: NativeSessionBinding;
  readonly manager: SessionManager;
  readonly tui: boolean;
  readonly signal: AbortSignal;
  readonly pending: Set<Promise<unknown>>;
  declaredFor?: AbortSignal;
  declaredNames?: ReadonlySet<string>;
}

export function nativeSessionBinding(context: ExtensionContext): NativeSessionBinding {
  const id = context.sessionManager.getSessionId();
  const file = context.sessionManager.getSessionFile();
  if (!id) throw new Error("Native session has no ID.");
  return { id, file, cwd: context.cwd,
    rootAgentId: file === undefined ? "native-memory-project" : `native-${createHash("sha256").update(id).digest("hex")}` };
}

export class NativeCoordinator {
  readonly mode = "native" as const;
  state: NativeBootstrapState = "collecting";
  error: unknown;
  private readonly features = new Map<NativeFeatureId, NativeLifecycle[]>();
  private factory: NativeServiceFactory | undefined;
  private lifetime: NativeServiceLifetime | undefined;
  private host: NativeHostPorts | undefined;
  private controller: AbortController | undefined;
  private cleanups: NativeCleanup[] = [];
  private sequence: Promise<void> = Promise.resolve();
  private generation = 0;
  private registrationError: unknown;
  private attachmentInputRegistered = false;
  private pendingBinding: (NativeSessionBinding & { readonly memoryManager?: SessionManager }) | undefined;
  #memoryBinding: MemoryBinding | undefined;
  readonly #ownedTool: (name: string) => ToolInfo | undefined;
  /** Late observers (not features): e.g. the profiled MCP wrapper, which may load before or after features. */
  /** Observer -> generation it last ran `ready` for (never twice per bootstrap). */
  private readonly observers = new Map<NativeLifecycle, number>();
  /** Reserved subagent names: owned per coordinator (per native session wiring), never global. */
  readonly #subagentBinding = new SubagentToolBinding();
  readonly subagentTools: SubagentToolGuard = {
    assert: (pi, name) => {
      if (!this.features.has("subagents")) {
        if (isSubagentToolName(name)) throw new Error("Subagent tool is unavailable because the subagents feature is not loaded.");
        return;
      }
      this.#subagentBinding.assert(pi, name);
    },
    enforce: (pi) => {
      if (!this.features.has("subagents")) {
        // The native profile loadout owns these names only in the supported persistent TUI root.
        if (this.lifetime?.runtime.native?.externalTools) return true;
        const names = pi.getActiveTools();
        pi.setActiveTools(names.filter((name) => !isSubagentToolName(name)));
        return false;
      }
      return this.#subagentBinding.enforce(pi);
    },
    // Memory never activates subagents; their reserved names must not abort tool-free chat.
    collisions: (pi) => this.state !== "memory-only" && this.features.has("subagents") ? this.#subagentBinding.collisions(pi) : [],
  };

  constructor(pi?: ExtensionAPI) {
    this.#ownedTool = pi ? registerNativeToolOverrides(pi, this, {
      memoryShell: (event, context) => this.#memoryShell(pi, event, context),
      memoryTool: (context, name) => this.#memoryTool(context, name),
      externalSubagentNames: () => !this.features.has("subagents") && !!this.lifetime?.runtime.native?.externalTools,
    }) : () => undefined;
    if (!pi) return;
    // The TUI resolves renderers on streamed tool calls, before the dispatch guard can run.
    if ("registerToolRenderer" in pi && typeof pi.registerToolRenderer === "function") {
      pi.registerToolRenderer((_name, next) => this.#memoryBinding || this.pendingBinding?.memoryManager ? undefined : next());
    }
    pi.on("before_agent_start", async (event, ctx) => {
      if (ctx.sessionManager.getSessionFile() !== undefined) return;
      event.systemPromptOptions.selectedTools = (await this.#memoryTools(pi, ctx)).map(tool => tool.name);
    });
    pi.on("context_with_system", async (event, ctx) => {
      if (ctx.sessionManager.getSessionFile() !== undefined) return;
      const memory = this.#currentMemory(ctx);
      const tools = await this.#memoryTools(pi, ctx);
      const signal = ctx.signal;
      const declarations = (signal?.aborted ? [] : tools).map(({ name, description, parameters }) => ({ name, description, parameters: structuredClone(parameters) }));
      const messages: typeof event.messages = event.messages.map(message => {
        if (message.role !== "system") return message;
        const { toolsAdded, toolsRemoved, sections, ...rest } = message;
        if (!sections) return rest;
        const { mcp_servers, ...projected } = sections;
        if (typeof projected.tools === "string") projected.tools = `<tools>\n${tools.map(tool => `- ${tool.name}: ${tool.description}`).join("\n") || "(none)"}\n</tools>`;
        return { ...rest, sections: projected };
      });
      if (memory) {
        if (signal) memory.declaredFor = signal;
        else delete memory.declaredFor;
        memory.declaredNames = new Set(declarations.map(tool => tool.name));
      }
      const head = messages[0];
      if (declarations.length && head?.role === "system") messages[0] = { ...head, toolsAdded: declarations };
      else if (declarations.length) messages.unshift({ role: "system", content: "", timestamp: 0, toolsAdded: declarations });
      return { messages };
    });
    pi.on("message_end", async (event, ctx) => {
      if (event.message.role !== "assistant" || ctx.sessionManager.getSessionFile() !== undefined) return;
      const memory = this.#currentMemory(ctx);
      const declaredFor = memory?.declaredFor, names = memory?.declaredNames;
      if (memory) { delete memory.declaredFor; delete memory.declaredNames; }
      const calls = event.message.content.filter(part => part.type === "toolCall");
      if (!calls.length) return;
      if (declaredFor && declaredFor === ctx.signal && !declaredFor.aborted &&
          (await Promise.all(calls.map(call => names?.has(call.name) && this.#memoryTool(ctx, call.name)))).every(Boolean)) return;
      ctx.abort();
      if (ctx.hasUI && (ctx.mode === "tui" || ctx.mode === "rpc")) try {
        ctx.ui.notify("Model tool batch refused: a tool was not declared and permitted in this memory-only session.", "warning");
      } catch { /* Reporting must not affect dispatch. */ }
    });
  }

  configure(factory: NativeServiceFactory): void {
    if (this.factory && this.factory !== factory) throw new Error("Native service factory already installed.");
    if (this.state !== "collecting") throw new Error("Configure native services during extension loading.");
    this.factory = factory;
  }
  hasFeature(id: NativeFeatureId): boolean {
    return this.features.has(id);
  }
  register(id: NativeFeatureId, pi: ExtensionAPI, register?: NativeRegistration): void {
    if (this.features.has(id)) throw new Error(`Duplicate native feature: ${id}`);
    if (this.state !== "collecting") throw new Error("Register native features during extension loading.");
    const hooks: NativeLifecycle[] = [];
    this.features.set(id, hooks);
    try {
      if (!register) throw new Error(`Native adapter not registered for ${id}.`);
      // A draft queue port by itself cannot deliver anything to Pi. Record the
      // SDK input handler installed by the actual native attachment adapter.
      const api = id !== "context-attachments" ? pi : new Proxy(pi, { get: (target, key, receiver) => {
        if (key !== "on") return Reflect.get(target, key, receiver);
        return (event: string, handler: unknown) => {
          const off = Reflect.apply(target.on, target, [event, handler]);
          if (event === "input" && typeof handler === "function") this.attachmentInputRegistered = true;
          return off;
        };
      } });
      register(api, { mode: "native", requireRuntime: (ctx) => this.requireRuntime(ctx), isMemoryOnly: (ctx) => this.isMemoryOnly(ctx), onLifecycle: (hook) => {
        if (this.state !== "collecting") throw new Error("Register lifecycle hooks during extension loading.");
        hooks.push(hook);
      }, hasMemoryRuntime: ctx => this.isMemoryOnly(ctx) && !!this.lifetime,
      ...(id === "subagents" ? { claimSubagentRegistrar: () => this.#subagentBinding.claimRegistrar() } : {}) });
    } catch (error) { this.registrationError ??= error; }
  }
  /**
   * Observe runtime readiness without being a feature: callable at any time (also after loading),
   * runs `ready` now if a runtime is ready and on every later bootstrap. Cleanups run on release.
   * Grants no capability beyond the runtime the coordinator already hands to every feature.
   */
  observe(hooks: NativeLifecycle): () => void {
    if (this.state === "disposed") return () => {};
    if (!this.observers.has(hooks)) this.observers.set(hooks, -1);
    // Joins after any bootstrap in progress; a bootstrap that already ran observers is caught up here.
    this.sequence = this.sequence.then(() => this.runObserver(hooks, this.generation)).catch(() => undefined);
    return () => { this.observers.delete(hooks); };
  }
  private async runObserver(hooks: NativeLifecycle, generation: number): Promise<void> {
    if (generation !== this.generation || this.state !== "ready" || !this.lifetime || !this.host || this.observers.get(hooks) === generation) return;
    this.observers.set(hooks, generation);
    try {
      const cleanup = await hooks.ready?.(this.lifetime.runtime, this.host);
      if (cleanup) this.cleanups.push(cleanup);
    } catch { /* an observer stays fail-closed; it must not take features down */ }
  }
  #currentMemory(context: ExtensionContext): MemoryBinding | undefined {
    const memory = this.#memoryBinding;
    if (!memory || memory.signal.aborted || context.sessionManager !== memory.manager ||
        memory.manager.getSessionId() !== memory.binding.id || memory.manager.getSessionFile() !== undefined ||
        context.cwd !== memory.binding.cwd || memory.manager.getCwd() !== memory.binding.cwd) return;
    return memory;
  }
  isMemoryOnly(context: ExtensionContext): boolean { return this.#currentMemory(context) !== undefined; }
  async #memoryTool(context: ExtensionContext, name: string): Promise<ToolInfo | undefined> {
    try {
      const runtime = this.requireRuntime(context);
      if (!this.#currentMemory(context) || context.signal?.aborted) return;
      await runtime.tools.assertRouteAllowed!(runtime.scope.agentId, name, false);
      return this.requireRuntime(context) === runtime ? this.#ownedTool(name) : undefined;
    } catch { return; }
  }
  async #memoryTools(pi: ExtensionAPI, context: ExtensionContext): Promise<ToolInfo[]> {
    if (!this.#currentMemory(context)) return [];
    if (!this.lifetime) {
      try { pi.setActiveTools([]); } catch { /* Dispatch still denies every tool. */ }
      return [];
    }
    const active = pi.getActiveTools();
    const tools = (await Promise.all(active.map(name => this.#memoryTool(context, name)))).filter(tool => tool !== undefined);
    if (tools.length !== active.length) pi.setActiveTools(tools.map(tool => tool.name));
    return tools;
  }
  #memoryShell(pi: ExtensionAPI, event: UserBashEvent, context: ExtensionContext): BashOperations | undefined {
    const memory = this.#memoryBinding;
    const current = () => memory?.tui && this.#currentMemory(context) === memory && context.mode === "tui" && context.hasUI;
    if (!memory || !current() || event.cwd !== memory.binding.cwd) return;
    const requireCurrent = () => { if (!current()) throw new Error("Memory-only shell session was closed or replaced."); };
    // Pi prepends its configured prefix after emitting user_bash. Bind the exact resulting command.
    const prefix = pi.getSettings().shellCommandPrefix;
    const expected = prefix ? `${prefix}\n${event.command}` : event.command;
    let used = false;
    return { exec: async (command, cwd, options) => {
      requireCurrent();
      if (used || command !== expected || cwd !== memory.binding.cwd) throw new Error("Memory-only shell command does not match the admitted TUI invocation.");
      used = true;
      assertCommandText(command);
      const signal = options.signal ? AbortSignal.any([memory.signal, options.signal]) : memory.signal;
      signal.throwIfAborted();
      const cleanupFailures = new Set<ShellCleanupPhase>();
      const run = this.#runMemoryShell(memory.binding, command, context.isProjectTrusted() === true, requireCurrent, signal, options.onData,
        phase => { cleanupFailures.add(phase); });
      memory.pending.add(run);
      try {
        const result = await run;
        requireCurrent();
        return result;
      } catch (error) {
        // Pi's Bash executor suppresses operation errors when Escape aborts its signal.
        if (options.signal?.aborted && cleanupFailures.size) try {
          if (current()) context.ui.notify(`Memory-only shell cleanup failed: ${[...cleanupFailures].map(phase => SHELL_CLEANUP_FAILURE[phase]).join("; ")}.`, "error");
        } catch { /* A replaced or closing TUI must not receive this notice. */ }
        throw error;
      } finally { memory.pending.delete(run); }
    } };
  }
  async #runMemoryShell(binding: NativeSessionBinding, command: string, projectTrusted: boolean, requireCurrent: () => void,
      signal: AbortSignal, onData: (data: Buffer) => void, onCleanupFailure: (phase: ShellCleanupPhase) => void): Promise<{ exitCode: number | null }> {
    const assertLive = () => { signal.throwIfAborted(); requireCurrent(); };
    const [{ stageMemoryShellProject }, { OsCommandBackend }] = await Promise.all([
      import("./native-memory-shell.ts"), import("../execution/os-backend.ts"),
    ]);
    assertLive();
    const project = binding.cwd;
    const view = await stageMemoryShellProject(project, projectTrusted, signal, () => onCleanupFailure("staging"));
    try {
      assertLive();
      // This invocation is the entire authority: no profile, model tool, persistent proof or retry grant.
      const id = randomUUID(), copyId = id, agentId = binding.rootAgentId, cwd = view.cwd;
      const mounts = [{ hostPath: cwd, guestPath: cwd, writable: false }];
      const env = {}, network = "off", timeoutMs = DEFAULT_COMMAND_TIMEOUT_MS;
      // Bound bytes and lines below Pi's thresholds so it doesn't spill output to a separate log.
      const maxOutputBytes = DEFAULT_MAX_BYTES - Buffer.byteLength(TRUNCATED_NOTICE) - 1;
      const request: CommandRequest = { id, agentId, copyId, command, cwd, mounts, env, network, timeoutMs, maxOutputBytes };
      const operation: OperationRequest = { id, agentId, operation: "command", toolId: "native-user-bash",
        target: { kind: "command", copyId, cwd: { workspaceId: id, rootId: "project", path: "" } },
        parameters: { command, network, timeoutMs, maxOutputBytes, scope: { cwd, mounts, env } } };
      const authorization: AuthorizedOperation = { request: operation, policyRevision: id, target: {
        reference: operation.target, canonicalPaths: [cwd], fingerprint: fingerprintJson({ cwd, viewIdentity: view.viewIdentity, sourceIdentity: view.sourceIdentity }),
      } };
      const requestFingerprint = fingerprintJson(request), proofFingerprint = fingerprintJson(authorization);
      const checkRequest = (candidate: CommandRequest) => {
        assertLive();
        if (fingerprintJson(candidate) !== requestFingerprint) throw new Error("Memory-only shell request changed before launch.");
      };
      const backend = new OsCommandBackend({ stagingDirectory: view.staging, denyProtected: [project], sandboxSettings: view.sandboxSettings,
        requireVerifiedExit: true, onCleanupFailure,
        readOnlyProject(candidate) { checkRequest(candidate); return project; },
        async permittedMounts(candidate) { checkRequest(candidate); view.revalidate(); return mounts; },
        async revalidateAuthorization(proof) {
          assertLive();
          if (proof !== authorization || fingerprintJson(proof) !== proofFingerprint) throw new Error("Invalid memory-only shell authorization.");
        },
      });
      const result = await backend.run(request, { authorization, signal, retainOutputOrder: true });
      requireCurrent();
      if (result.orderedOutput === undefined) throw new Error("Sandbox did not return ordered shell output.");
      const output = truncateTail(result.orderedOutput, { maxLines: DEFAULT_MAX_LINES - 1 });
      let text = output.content;
      if (result.truncated || output.truncated) text += (text && !text.endsWith("\n") ? "\n" : "") + TRUNCATED_NOTICE;
      onData(Buffer.from(text));
      if (result.termination === "timed-out") throw new Error(`Sandboxed shell command timed out after ${timeoutMs / 1000}s.`);
      if (result.termination === "cancelled") {
        if (signal.aborted) return { exitCode: null };
        throw new Error("Sandboxed shell execution was interrupted before completion.");
      }
      if (result.exitCode === null) throw new Error("Sandboxed shell command did not exit normally.");
      return { exitCode: result.exitCode };
    } finally { await view.dispose(); }
  }
  requireRuntime(context: ExtensionContext): HarnessRuntime {
    if (context.sessionManager.getSessionFile() === undefined && (!this.#currentMemory(context) || !this.lifetime)) throw new Error(this.error ? `Memory workspace unavailable: ${String(this.error)} Fix the issue and run /reload.` : "Native harness is unavailable in Pi's memory-only session; load tool-profiles to enable it.");
    if ((this.state !== "ready" && this.state !== "memory-only") || !this.host || !this.lifetime || this.controller?.signal.aborted ||
      context.sessionManager.getSessionId() !== this.host.binding.id || context.sessionManager.getSessionFile() !== this.host.binding.file) {
      throw new Error(`Native harness unavailable (${this.state}): ${String(this.error ?? this.registrationError ?? "bootstrap not complete")}`);
    }
    return this.lifetime.runtime;
  }
  start(pi: ExtensionAPI, context: ExtensionContext, reason: SessionStartEvent["reason"]): Promise<void> {
    if (this.state === "disposed") return Promise.reject(new Error("Native coordinator is disposed; use the replacement extension runtime."));
    const binding = nativeSessionBinding(context);
    const memoryManager = binding.file === undefined ? context.sessionManager : undefined;
    if (memoryManager && reason === "startup" && !this.error && this.isMemoryOnly(context) && this.#memoryBinding?.manager === memoryManager && this.#memoryBinding.binding.cwd === binding.cwd) return this.sequence;
    if (this.state === "starting" && this.pendingBinding?.id === binding.id && this.pendingBinding.file === binding.file &&
        (!memoryManager || (reason === "startup" && this.pendingBinding.memoryManager === memoryManager && this.pendingBinding.cwd === binding.cwd))) return this.sequence;
    this.pendingBinding = memoryManager ? { ...binding, memoryManager } : binding;
    if (this.state === "ready" && this.host?.binding.id === binding.id && this.host.binding.file === binding.file) return Promise.resolve();
    const generation = ++this.generation;
    this.controller?.abort();
    this.state = "starting";
    const action = async () => {
      let hostInvalidated = false;
      let hostSignal: AbortSignal | undefined;
      try {
        await this.release();
        if (generation !== this.generation) return;
        if (this.registrationError) throw this.registrationError;
        this.controller = new AbortController();
        const signal = this.controller.signal;
        hostSignal = signal;
        if (memoryManager) {
          this.#memoryBinding = { binding, manager: memoryManager, tui: context.mode === "tui" && context.hasUI, signal, pending: new Set() };
          pi.setActiveTools([]);
          if (!this.hasFeature("tool-profiles")) { this.state = "memory-only"; return; }
        }

        const featureIds = [...this.features.keys()].filter(id => !memoryManager || id === "tool-profiles" || id === "edit-review");
        const host: NativeHostPorts = { pi, context, binding, reason, signal,
          invalidate: error => {
            if (this.host !== host || this.controller?.signal !== signal || signal.aborted) return;
            hostInvalidated = true;
            this.error = error;
            this.state = "unavailable";
            this.controller.abort();
            try { pi.setActiveTools([]); } catch { /* The central route guard still refuses dispatch. */ }
            if (context.hasUI) try { context.ui.notify(String(error), "error"); } catch { /* UI teardown cannot reopen routes. */ }
          },
          featureIds: Object.freeze(featureIds),
          attachmentInputRegistered: !memoryManager && this.attachmentInputRegistered,
          history: { sessionManager: context.sessionManager, appendMetadata(type, data) {
            if (signal.aborted || memoryManager) throw new Error("Native history binding is unavailable.");
            pi.appendEntry(type, data);
          } },
        };
        const factory = this.factory ?? (await import("../runtime/native-composition.ts")).nativeServicesFactory;
        if (generation !== this.generation) return;
        signal.throwIfAborted();
        this.host = host;
        this.lifetime = await factory(host);
        const scope = this.lifetime.runtime.scope;
        if (scope.agentId !== binding.rootAgentId || scope.rootAgentId !== binding.rootAgentId) throw new Error("Native runtime root does not match session.");
        if (generation !== this.generation) { await this.release(); return; }
        for (const id of featureIds) for (const hook of this.features.get(id) ?? []) {
          const cleanup = await hook.ready?.(this.lifetime.runtime, host);
          if (cleanup) this.cleanups.push(cleanup);
          if (generation !== this.generation) { await this.release(); return; }
        }
        // Hooks may yield while Pi replaces the root session. Revalidate only bound metadata;
        // never traverse the checkout here.
        const root = memoryManager ? undefined : await this.lifetime.runtime.sessions.requireAgent(binding.rootAgentId);
        if (generation !== this.generation || signal.aborted) { await this.release(); return; }
        const current = nativeSessionBinding(context);
        if (current.id !== binding.id || current.file !== binding.file || current.cwd !== binding.cwd || current.rootAgentId !== binding.rootAgentId || context.cwd !== binding.cwd ||
            context.sessionManager.getSessionId() !== binding.id || context.sessionManager.getSessionFile() !== binding.file || context.sessionManager.getCwd() !== binding.cwd ||
            scope.agentId !== binding.rootAgentId || scope.rootAgentId !== binding.rootAgentId || (root !== undefined &&
              (root.id !== binding.rootAgentId || root.parentId !== undefined || root.workingCopyId !== scope.workingCopyId || root.session.id !== binding.id || root.session.file !== binding.file))) {
          const error = new Error("Native runtime root session changed during startup; workspace routes are disabled. Reload the session to continue.");
          host.invalidate(error);
          throw error;
        }
        this.error = undefined;
        this.state = memoryManager ? "memory-only" : "ready";
        for (const hook of memoryManager ? [] : [...this.observers.keys()]) await this.runObserver(hook, generation);
      } catch (error) {
        if (hostSignal?.aborted && !hostInvalidated && generation === this.generation) {
          try { await this.release(); } catch { /* Aborted host teardown is deliberately silent to Pi. */ }
          return;
        }
        if (generation !== this.generation) {
          try { await this.release(); } catch { /* A stale generation cannot report or mutate replacement state. */ }
          return;
        }
        this.error = error;
        this.controller?.abort();
        try { await this.release(); } catch (cleanupError) { this.error = new AggregateError([error, cleanupError], "Native bootstrap and cleanup failed"); }
        if (generation === this.generation) {
          this.state = "unavailable";
          if (memoryManager) {
            // A workspace failure must not remove the independent manual shell or renderer guard.
            this.controller = new AbortController();
            this.#memoryBinding = { binding, manager: memoryManager, tui: context.mode === "tui" && context.hasUI,
              signal: this.controller.signal, pending: new Set() };
            this.state = "memory-only";
            try { pi.setActiveTools([]); } catch { /* The dispatch guard refuses every model tool. */ }
          }
        }
        // Pi catches lifecycle exceptions. Execution guards, not this notification, enforce denial.
        if (!hostInvalidated && generation === this.generation && context.hasUI) {
          try { context.ui.notify(String(this.error), "error"); } catch { /* UI teardown must not bypass execution guards. */ }
        }
      }
    };
    this.sequence = this.sequence.then(action, action);
    return this.sequence;
  }
  /** End a native session without discarding registrations retained by a reused resource loader. */
  endSession(): Promise<void> {
    if (this.state === "disposed") return this.sequence;
    return this.stop("suspended");
  }
  dispose(): Promise<void> {
    return this.stop("disposed");
  }
  private stop(state: "suspended" | "disposed"): Promise<void> {
    ++this.generation;
    this.state = state;
    this.pendingBinding = undefined;
    this.controller?.abort();
    this.sequence = this.sequence.then(() => this.release(), () => this.release());
    return this.sequence;
  }
  private async release(): Promise<void> {
    const cleanups = this.cleanups.splice(0).reverse();
    const lifetime = this.lifetime;
    const memory = this.#memoryBinding;
    this.#memoryBinding = undefined;
    this.lifetime = undefined;
    this.host = undefined;
    // The caller of each operation receives its own error; release waits for cleanup.
    if (memory) await Promise.allSettled(memory.pending);
    const errors: unknown[] = [];
    for (const cleanup of cleanups) try { await cleanup(); } catch (error) { errors.push(error); }
    try { await lifetime?.dispose(); } catch (error) { errors.push(error); }
    if (errors.length) throw new AggregateError(errors, "Native cleanup failed");
  }
}

/**
 * Pi's bus hands the SAME request object to every listener, so it is frozen with `accept` captured in
 * a closure: an earlier listener cannot replace `accept` to swallow later answers. Every answer is
 * recorded; callers treat more than one as ambiguous.
 */
function askCoordinators(pi: Pick<ExtensionAPI, "events">): unknown[] {
  const found: unknown[] = [];
  const accept = (value: unknown) => { found.push(value); };
  pi.events.emit(CHANNEL, Object.freeze({ accept }));
  return found;
}
/** Public Pi bus handshake: each extension gets a different API/events wrapper, but shares the bus. */
export function getNativeCoordinator(pi: ExtensionAPI): NativeCoordinator {
  const answers = askCoordinators(pi);
  const distinct = [...new Set(answers)];
  // More than one answer means a foreign responder is on the bus: refuse rather than pick one.
  if (distinct.length > 1) throw new Error("Ambiguous native coordinator handshake; refusing to join.");
  const found = distinct[0];
  if (found !== undefined) {
    if (!(found instanceof Object) || typeof (found as { register?: unknown }).register !== "function") throw new Error("Invalid native coordinator handshake answer.");
    return found as NativeCoordinator;
  }
  const coordinator = new NativeCoordinator(pi);
  attachNativeCoordinator(pi, coordinator);
  return coordinator;
}

/** Install a fresh local coordinator only when the bus has no pre-existing responder. */
export function installNativeCoordinator(pi: ExtensionAPI): NativeCoordinator {
  if (askCoordinators(pi).length !== 0) throw new Error("Unexpected native coordinator responder before controlled startup; refusing to join.");
  const coordinator = new NativeCoordinator(pi);
  attachNativeCoordinator(pi, coordinator);
  return coordinator;
}

function attachNativeCoordinator(pi: ExtensionAPI, coordinator: NativeCoordinator): void {
  const unsubscribe = pi.events.on(CHANNEL, (request) => {
      if (request && typeof request === "object" && "accept" in request && typeof request.accept === "function") request.accept(coordinator);
    });
  pi.on("session_start", (event, ctx) => coordinator.start(pi, ctx, event.reason));
  pi.on("context_with_system", (event, ctx) => {
    if (ctx.sessionManager.getSessionFile() === undefined || coordinator.hasFeature("subagents")) return;
    try {
      if (coordinator.requireRuntime(ctx).native?.externalTools) return;
    } catch { /* An unready session has no external selection. */ }
    try {
      const active = pi.getActiveTools();
      pi.setActiveTools(active.filter((name) => !isSubagentToolName(name)));
    } catch { /* Keep declarations stripped even if Pi's visibility setter is unavailable. */ }
    const added = new Set<string>();
    for (const message of event.messages) if (message.role === "system") {
      for (const tool of message.toolsAdded ?? []) added.add(tool.name);
      for (const tool of message.toolsRemoved ?? []) added.delete(tool.name);
    }
    const names = new Set([...added].filter(isSubagentToolName));
    if (names.size) return { messages: [...event.messages, { role: "system", content: "", timestamp: Date.now(), toolsRemoved: [...names].map(name => ({ name })) }] };
  });
  pi.on("session_shutdown", async (event) => {
    // A host may reuse these loaded callbacks, or reload factories on the same bus.
    // Detach discovery in both cases so fresh factories cannot join an old registration set.
    unsubscribe();
    if (event.reason === "reload" || event.reason === "quit") await coordinator.dispose();
    else await coordinator.endSession();
  });
}
/**
 * Discover an existing coordinator without creating one (no tool overrides, no bootstrap). Fails
 * closed (undefined) unless exactly one responder answers with an object exposing `observe`, so a
 * second, foreign responder on the bus cannot substitute itself silently.
 */
export function findNativeCoordinator(pi: Pick<ExtensionAPI, "events">): Pick<NativeCoordinator, "observe"> | undefined {
  const found = askCoordinators(pi);
  const [only] = found;
  if (found.length !== 1 || !only || typeof only !== "object" || typeof (only as { observe?: unknown }).observe !== "function") return undefined;
  return only as Pick<NativeCoordinator, "observe">;
}
export function configureNativeServices(pi: ExtensionAPI, factory: NativeServiceFactory): void {
  getNativeCoordinator(pi).configure(factory);
}
