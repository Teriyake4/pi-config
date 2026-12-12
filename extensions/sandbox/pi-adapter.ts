import { piToolNamesFor, policyToolIdFor, UNBOUND_SUBAGENT_TOOLS } from "../../core/tools/index.ts";
import type { ManagedWiring } from "../../core/pi/index.ts";
import { ContractError } from "../../core/errors.ts";
import type { ExtensionAPI, ToolDefinition } from "../../core/pi/index.ts";
import type { HarnessRuntime } from "../../core/runtime/index.ts";
import type { Cancellation, JsonObject } from "../../core/types.ts";
import { frozenJson, PolicyToolRegistry } from "./registry.ts";
import { requireNativeSandbox } from "./native-access.ts";
import { SANDBOX_TOOL_SCHEMAS } from "../../core/execution/sandbox-tool-schemas.ts";
export { SANDBOX_TOOL_SCHEMAS } from "../../core/execution/sandbox-tool-schemas.ts";
import { SANDBOX_TOOL_IDS } from "./tools.ts";

/** Trusted features may reuse this wrapper after registering their capability (e.g. delegate). */
export function bindPolicyToolToPi(
  pi: ExtensionAPI, runtime: HarnessRuntime,
  definition: Pick<ToolDefinition, "name" | "label" | "description" | "parameters">,
  lifetimeSignal?: AbortSignal,
): void {
  const tool = runtime.tools.requirePolicyBackedTool(definition.name);
  pi.registerTool({
    ...definition, exposure: tool.capability.exposure === "indirect" ? "codemode" : tool.capability.exposure === "direct" ? "model-only" : "direct",
    defaultActive: false,
    async execute(_id, args: unknown, signal) {
      const cancellation: Cancellation = signal || lifetimeSignal ? { signal: AbortSignal.any([...(signal ? [signal] : []), ...(lifetimeSignal ? [lifetimeSignal] : [])]) } : {};
      const parameters = frozenJson(args) as JsonObject;
      const result = await runtime.tools.dispatch(runtime.scope.agentId, definition.name, parameters, cancellation);
      if (result.details?.sandboxBlocked || result.details?.sandboxApproval) {
        return { content: [{ type: "text" as const, text: result.text }], details: result.details, isError: result.isError === true };
      }
      if (result.isError) throw new Error(result.text || "Sandbox tool failed.");
      return { content: [{ type: "text", text: result.text }], details: result.details ?? {} };
    },
  });
}

export async function registerSandboxExtension(pi: ExtensionAPI, runtime: HarnessRuntime, wiring?: ManagedWiring): Promise<void> {
  const subagentTools = wiring?.subagentTools ?? UNBOUND_SUBAGENT_TOOLS;
  const agentId = runtime.scope.agentId;
  const lifetime = new AbortController();
  for (const id of SANDBOX_TOOL_IDS) {
    runtime.tools.requirePolicyBackedTool(id);
    bindPolicyToolToPi(pi, runtime, {
      name: id, label: `Sandbox ${id}`, parameters: SANDBOX_TOOL_SCHEMAS[id],
      description: id === "bash" ? "Execute a bounded command in the staged, isolated container. Networking is off by default." :
        `${id} permitted staged workspace files. Paths are POSIX root-relative; specify rootId when multiple roots exist.${id === "search" ? " Search is literal, not a regular expression." : ""}`,
    }, lifetime.signal);
  }
  const initial = await runtime.policy.effective(agentId);
  await runtime.tools.setIndirectPolicy(agentId, initial);

  pi.on("tool_call", async (event) => {
    try {
      lifetime.signal.throwIfAborted();
      subagentTools.assert(pi, event.toolName);
      const toolId = policyToolIdFor(event.toolName);
      const tool = runtime.tools.requirePolicyBackedTool(toolId);
      const snapshot = await runtime.policy.effective(agentId);
      const nested = event.parentToolCallId !== undefined;
      if (!snapshot.toolIds.includes(toolId) || snapshot.agentId !== agentId ||
          (nested ? tool.capability.exposure === "direct" : tool.capability.exposure === "indirect")) throw new ContractError("Tool is not allowed on this execution route.");
      if (runtime.native) await requireNativeSandbox(runtime).assertRouteAllowed(agentId, toolId, nested);
      else if (runtime.tools instanceof PolicyToolRegistry) await runtime.tools.assertRouteAllowed(agentId, toolId, nested);
      // Authorization belongs in execute: later SDK hooks may mutate event.input without validation.
      return undefined;
    } catch (error) {
      return { block: true, reason: error instanceof Error ? error.message : String(error) };
    }
  });

  pi.on("user_bash", () => ({
    // Always return operations. Undefined would explicitly opt into Pi's LOCAL shell fallback.
    operations: {
      async exec(command, _hostCwd, options) {
        const signals = [lifetime.signal, ...(options.signal ? [options.signal] : [])];
        const args: JsonObject = { command, network: "off" };
        if (options.timeout !== undefined) args.timeout = options.timeout;
        // Ignore native env/cwd: only the trusted broker may construct these.
        const result = await runtime.tools.dispatch(agentId, "bash", args, { signal: AbortSignal.any(signals) });
        options.onData(Buffer.from(result.text));
        const code = result.details?.exitCode;
        return { exitCode: typeof code === "number" ? code : null };
      },
    },
  }));

  pi.on("session_start", async () => {
    const snapshot = await runtime.policy.effective(agentId);
    await runtime.tools.setIndirectPolicy(agentId, snapshot);
    pi.setActiveTools(piToolNamesFor(runtime.tools.directToolsAllowedBy(snapshot)));
  });
  const unsubscribe = runtime.events.subscribe("policy.changed", (snapshot) => {
    if (snapshot.agentId !== agentId || lifetime.signal.aborted) return;
    // EventSource is synchronous; never leave an unobserved rejecting async listener.
    void (async () => {
      await runtime.approvals.recheckPendingFor(agentId, snapshot.revision);
      await runtime.tools.setIndirectPolicy(agentId, snapshot);
      pi.setActiveTools(piToolNamesFor(runtime.tools.directToolsAllowedBy(snapshot)));
    })().catch((error: unknown) => {
      lifetime.abort(error);
      void Promise.allSettled([runtime.approvals.cancelPendingFor(agentId), runtime.commands.cancelFor(agentId)]);
    });
  });
  pi.on("session_shutdown", async () => {
    lifetime.abort(); unsubscribe();
    const results = await Promise.allSettled([runtime.approvals.cancelPendingFor(agentId), runtime.commands.cancelFor(agentId)]);
    const errors = results.filter((result) => result.status === "rejected").map((result) => result.reason as unknown);
    if (errors.length) throw new AggregateError(errors, "Sandbox shutdown cleanup failed.");
  });
}
