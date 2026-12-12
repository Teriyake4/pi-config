import type { AuthorizedOperation, OperationKind, OperationRequest, PolicySnapshot } from "../policy/index.ts";
import type { AgentId, Cancellation, JsonObject } from "../types.ts";

/** The single policy capability backing every subagent Pi tool. */
export const SUBAGENTS_CAPABILITY_ID = "subagents";
/** Pi tool names that are members of the `subagents` policy capability. */
export const SUBAGENT_TOOL_NAMES = ["agent", "steer_subagent", "get_subagent_result", "list_models"] as const;
export type SubagentToolName = typeof SUBAGENT_TOOL_NAMES[number];
export function isSubagentToolName(name: string): name is SubagentToolName {
  return (SUBAGENT_TOOL_NAMES as readonly string[]).includes(name);
}
/** These IDs belong to broker services, not to Pi executables. Subagents expose only the member names above. */
export function isBrokerOnlyToolId(id: string): boolean {
  return id === "thread-read" || id === "publish" || id === "native-user-bash" || id === SUBAGENTS_CAPABILITY_ID;
}
/** Map an executable Pi name to its policy ID. Raw broker IDs are never executable names. */
export function policyToolIdFor(name: string): string {
  if (isBrokerOnlyToolId(name)) throw new Error(`Tool route denied: reserved broker name: ${name}`);
  return isSubagentToolName(name) ? SUBAGENTS_CAPABILITY_ID : name;
}
/** Pi tool definition shape the harness registrar binds (only `name`/`parameters` are touched). */
interface HarnessDefinition { readonly name: string; parameters: object }
export type HarnessSubagentRegistrar = <T extends HarnessDefinition>(definition: T) => T;
type ToolRegistryView = { getAllTools(): readonly { name: string; parameters: unknown }[] };
/** Guard half of a session's reserved-name binding: safe to hand to any route guard. */
export interface SubagentToolGuard {
  assert(pi: ToolRegistryView, name: string): void;
  /** Fail closed before Pi selects a tool: deactivate every reserved name unless all are ours. */
  enforce(pi: ToolRegistryView & { getActiveTools(): string[]; setActiveTools(names: string[]): void }): boolean;
  /** Reserved names Pi exposes that are not backed by this binding's exact definitions (empty when clean). */
  collisions?(pi: ToolRegistryView): string[];
}
/**
 * Per-session reserved-name binding. Owned by trusted wiring (the native coordinator or the managed
 * launcher/host), never by ambient/global state: a fresh instance has no registered definitions, so
 * constructing one grants no authority over another session's guard. The registrar is one-shot and is
 * handed only to the subagents feature by that wiring.
 *
 * The registrar records the exact definition object passed to `pi.registerTool` and makes its
 * `parameters` a non-configurable getter. Pi builds both its executable tool and `getAllTools()` from
 * that same stored object, so during a registry probe the getter reports the receiver Pi actually read
 * (`this`). Schema copies, foreign getters, and edited `sourceInfo` never produce one of our objects.
 */
export class SubagentToolBinding implements SubagentToolGuard {
  readonly #definitions = new WeakMap<object, string>();
  #probe: object[] | undefined;
  #claimed = false;
  claimRegistrar(): HarnessSubagentRegistrar {
    if (this.#claimed) throw new Error("Harness subagent registrar already claimed for this session binding.");
    this.#claimed = true;
    return (definition) => {
      const schema = definition.parameters;
      const probe = () => this.#probe;
      this.#definitions.set(definition, definition.name);
      Object.defineProperty(definition, "parameters", {
        configurable: false, enumerable: true,
        get(this: unknown) { const seen = probe(); if (seen && typeof this === "object" && this !== null) seen.push(this); return schema; },
      });
      return definition;
    };
  }
  /** True when every reserved entry Pi exposes is backed by exactly one read of our object for that name. */
  #clean(pi: ToolRegistryView): { clean: boolean; reserved: string[]; hits: string[] } {
    const seen: object[] = [], previous = this.#probe;
    let tools: readonly { name: string }[];
    this.#probe = seen; // Pi reads every stored definition's `parameters` synchronously in getAllTools().
    try { tools = pi.getAllTools(); } finally { this.#probe = previous; }
    const hits = seen.filter((definition) => this.#definitions.has(definition)).map((definition) => this.#definitions.get(definition)!).sort();
    const reserved = tools.filter((tool) => isSubagentToolName(tool.name)).map((tool) => tool.name).sort();
    const clean = hits.length === reserved.length && hits.every((hit, index) => hit === reserved[index]) && new Set(reserved).size === reserved.length;
    return { clean, reserved, hits };
  }
  collisions(pi: ToolRegistryView): string[] {
    const { clean, reserved, hits } = this.#clean(pi);
    if (clean) return [];
    const left = [...hits], foreign = reserved.filter((name) => { const at = left.indexOf(name); if (at < 0) return true; left.splice(at, 1); return false; });
    return foreign.length ? [...new Set(foreign)] : [...new Set(reserved)];
  }
  /**
   * Reserved subagent names authorize the `subagents` capability only when, in this live Pi session's
   * registry, the definition Pi will execute for EVERY registered reserved name is the exact object the
   * harness registered for that name. Any collision fails closed for all four tools.
   */
  assert(pi: ToolRegistryView, name: string): void {
    if (!isSubagentToolName(name)) return;
    const { clean, reserved } = this.#clean(pi);
    if (!clean || !reserved.includes(name)) throw new Error("Reserved subagent tool name is not bound to the harness registration.");
  }
  enforce(pi: ToolRegistryView & { getActiveTools(): string[]; setActiveTools(names: string[]): void }): boolean {
    if (this.#clean(pi).clean) return true;
    const active = pi.getActiveTools();
    if (active.some(isSubagentToolName)) pi.setActiveTools(active.filter((name) => !isSubagentToolName(name)));
    return false;
  }
}
interface ReservationContext { abort(): void; readonly signal?: AbortSignal | undefined; readonly ui: { notify(message: string, type?: "info" | "warning" | "error"): void } }
interface ReservationEvents {
  on(event: "before_agent_start", handler: () => void): unknown;
  on(event: "context", handler: (event: unknown, ctx: ReservationContext) => void): unknown;
}
export function subagentCollisionMessage(names: readonly string[]): string {
  return `Run refused: tool name(s) ${names.map((name) => `"${name}"`).join(", ")} are reserved for harness subagents but are registered by another extension. Remove or rename the conflicting tool.`;
}
/**
 * Reserved-name enforcement hooks.
 * - `before_agent_start`: deactivate colliding reserved names (best effort; later handlers can undo it).
 * - `context`: Pi's transformContext runs after the run's tool snapshot and before EVERY provider request,
 *   hence before any tool call can be issued or prepared. If the session registry holds a reserved name
 *   not backed by our exact definitions, the run is aborted there (Pi then skips preparation of any call
 *   because the run signal is aborted) and the user is told which tool collides. Fails closed if the
 *   registry cannot be probed.
 */
export function enforceSubagentReservation(pi: ReservationEvents & Parameters<SubagentToolGuard["enforce"]>[0], guard: SubagentToolGuard, abortRun?: () => void): void {
  pi.on("before_agent_start", () => { try { guard.enforce(pi); } catch { /* the context gate fails closed */ } });
  const reported = new WeakSet<object>();
  pi.on("context", (_event, ctx) => {
    let names: string[];
    try { names = guard.collisions ? guard.collisions(pi) : (guard.enforce(pi) ? [] : [...SUBAGENT_TOOL_NAMES]); }
    catch { names = [...SUBAGENT_TOOL_NAMES]; }
    if (!names.length) return;
    let signal: object | undefined;
    try { signal = ctx.signal; } catch { /* stale context: still abort */ }
    // The abort must land synchronously on the run signal: Pi passes it to the provider stream, so an
    // aborted request yields no tool calls and any later preparation is skipped.
    try { if (abortRun) abortRun(); else ctx.abort(); } finally {
      if (!signal || !reported.has(signal)) {
        if (signal) reported.add(signal);
        try { ctx.ui.notify(subagentCollisionMessage(names), "error"); } catch { /* reporting must not change admission */ }
      }
    }
  });
}
/** Guard for routes with no harness binding: reserved names are never authorized. */
export const UNBOUND_SUBAGENT_TOOLS: SubagentToolGuard = new SubagentToolBinding();

export interface ToolCapability {
  readonly id: string;
  readonly kind: "read" | "list" | "search" | "write" | "command" | "delegate" | "other";
  readonly operations: readonly OperationKind[];
  readonly execution: "policy-backed";
  readonly exposure: "direct" | "indirect" | "both";
}

export interface HarnessToolResult {
  readonly text: string;
  readonly details?: JsonObject;
  readonly isError?: boolean;
}

export interface PolicyBackedTool {
  readonly capability: ToolCapability;
  describeOperation(agentId: AgentId, args: JsonObject): Promise<OperationRequest>;
  execute(authorization: AuthorizedOperation, args: JsonObject, cancellation?: Cancellation): Promise<HarnessToolResult>;
}

export interface ToolRegistry {
  capabilities(): readonly ToolCapability[];
  register(tool: PolicyBackedTool): void;
  requirePolicyBackedTool(toolId: string): PolicyBackedTool;
  directToolsAllowedBy(policy: PolicySnapshot): readonly string[];
  /** Deny indirect execution by default until every nested call has a policy-backed route. */
  setIndirectPolicy(agentId: AgentId, policy: PolicySnapshot): Promise<void>;
  dispatch(agentId: AgentId, toolId: string, args: JsonObject, cancellation?: Cancellation): Promise<HarnessToolResult>;
  /** Optional exact route check (direct vs nested) against the agent's current policy. */
  assertRouteAllowed?(agentId: AgentId, toolId: string, nested: boolean): Promise<void>;
}

/** Map policy tool IDs to Pi tool names (the `subagents` capability expands to its member tools). */
export function piToolNamesFor(ids: readonly string[]): string[] {
  return ids.flatMap((id) => id === SUBAGENTS_CAPABILITY_ID ? [...SUBAGENT_TOOL_NAMES] : [id]);
}
