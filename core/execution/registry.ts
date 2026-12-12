import { parseSandboxApproval } from "./sandbox-approval.ts";
import { requireEscalationAuthority } from "./escalation.ts";
import { randomUUID } from "node:crypto";
import { ContractError } from "../errors.ts";
import { fingerprintJson } from "../policy/bindings.ts";
import type { AuthorizedOperation, OperationRequest, PolicyService, PolicySnapshot } from "../policy/index.ts";
import type { HarnessToolResult, PolicyBackedTool, ToolCapability, ToolRegistry } from "../tools/index.ts";
import type { AgentId, Cancellation, JsonObject } from "../types.ts";
import type { WorkspaceService } from "../workspace/index.ts";

export interface PolicyToolRegistryOptions {
  readonly policy: PolicyService;
  readonly workspace: WorkspaceService;
  readonly requestId?: () => string;
}

export function frozenJson<T>(value: T): T {
  fingerprintJson(value); // Reject non-JSON/lossy inputs before cloning them.
  const copy: T = structuredClone(value);
  const freeze = (item: unknown): void => {
    if (item && typeof item === "object") {
      for (const child of Object.values(item)) freeze(child);
      Object.freeze(item);
    }
  };
  freeze(copy);
  return copy;
}

/** Rechecks, but never mints a replacement grant or silently reuses a stale approval. */
export async function revalidateAuthorization(
  policy: PolicyService, workspace: WorkspaceService, authorization: AuthorizedOperation,
  cancellation: Cancellation = {},
): Promise<PolicySnapshot> {
  cancellation.signal?.throwIfAborted();
  const snapshot = await policy.effective(authorization.request.agentId);
  const target = await workspace.resolveTarget(authorization.request, snapshot);
  const decision = await policy.evaluate(authorization.request, target, snapshot);
  if (snapshot.agentId !== authorization.request.agentId || snapshot.revision !== authorization.policyRevision ||
      fingerprintJson(target) !== fingerprintJson(authorization.target) ||
      fingerprintJson(target.reference) !== fingerprintJson(authorization.request.target) ||
      decision.outcome === "deny" || (decision.outcome === "prompt" && !authorization.approvalId)) {
    throw new ContractError("Authorization changed before execution; retry under the current policy and target.");
  }
  cancellation.signal?.throwIfAborted();
  return snapshot;
}

/** Concrete shared gateway. It deliberately contains no competing policy evaluator. */
export class PolicyToolRegistry implements ToolRegistry {
  private readonly tools = new Map<string, PolicyBackedTool>();
  private readonly indirect = new Map<AgentId, string>();
  private readonly options: PolicyToolRegistryOptions;

  constructor(options: PolicyToolRegistryOptions) { this.options = options; }

  capabilities(): readonly ToolCapability[] { return [...this.tools.values()].map((tool) => tool.capability); }

  register(tool: PolicyBackedTool): void {
    const capability = frozenJson(tool.capability);
    if (!/^[a-z][a-z0-9_-]*$/.test(capability.id) || capability.execution !== "policy-backed" ||
        !capability.operations.length || new Set(capability.operations).size !== capability.operations.length ||
        !["direct", "indirect", "both"].includes(capability.exposure) ||
        typeof tool.describeOperation !== "function" || typeof tool.execute !== "function") {
      throw new ContractError("Invalid policy-backed tool declaration.");
    }
    if (this.tools.has(capability.id)) throw new ContractError(`Duplicate tool: ${capability.id}`);
    // Capture methods now so later mutations cannot replace a registered execution route.
    this.tools.set(capability.id, Object.freeze({
      capability, describeOperation: tool.describeOperation.bind(tool), execute: tool.execute.bind(tool),
    }));
  }

  requirePolicyBackedTool(toolId: string): PolicyBackedTool {
    const tool = this.tools.get(toolId);
    if (!tool) throw new ContractError(`Tool has no policy-backed execution route: ${toolId}`);
    return tool;
  }

  directToolsAllowedBy(policy: PolicySnapshot): readonly string[] {
    return this.capabilities().filter((capability) => capability.exposure !== "indirect" && policy.toolIds.includes(capability.id))
      .map((capability) => capability.id);
  }

  async setIndirectPolicy(agentId: AgentId, policy: PolicySnapshot): Promise<void> {
    const current = await this.options.policy.effective(agentId);
    if (policy.agentId !== agentId || fingerprintJson(current) !== fingerprintJson(policy)) {
      throw new ContractError("Cannot install stale or foreign indirect policy.");
    }
    this.indirect.set(agentId, fingerprintJson(current));
  }

  async assertRouteAllowed(agentId: AgentId, toolId: string, nested: boolean): Promise<void> {
    const tool = this.requirePolicyBackedTool(toolId);
    const policy = await this.options.policy.effective(agentId);
    if (policy.agentId !== agentId || !policy.toolIds.includes(toolId) ||
        (nested ? tool.capability.exposure === "direct" : tool.capability.exposure === "indirect") ||
        (nested && this.indirect.get(agentId) !== fingerprintJson(policy))) {
      throw new ContractError(`Tool route denied by current policy: ${toolId}`);
    }
  }

  async dispatchIndirect(agentId: AgentId, toolId: string, args: JsonObject, cancellation?: Cancellation): Promise<HarnessToolResult> {
    await this.assertRouteAllowed(agentId, toolId, true);
    return this.dispatch(agentId, toolId, args, cancellation);
  }

  async dispatch(agentId: AgentId, toolId: string, args: JsonObject, cancellation: Cancellation = {}): Promise<HarnessToolResult> {
    cancellation.signal?.throwIfAborted();
    const tool = this.requirePolicyBackedTool(toolId);
    if (!args || typeof args !== "object" || Array.isArray(args)) throw new ContractError("Tool arguments must be a JSON object.");
    const parameters = frozenJson(args);
    const snapshot = await this.options.policy.effective(agentId);
    if (snapshot.agentId !== agentId || !snapshot.toolIds.includes(toolId)) throw new ContractError(`Tool denied: ${toolId}`);
    if (toolId === "bash" && Object.hasOwn(parameters, "sandboxApproval")) {
      const { sandboxApproval, ...commandArgs } = parameters;
      const { invocationId, reason, proposal } = parseSandboxApproval(sandboxApproval);
      return requireEscalationAuthority(this).retry(agentId, invocationId, reason, cancellation.signal, proposal, async (original, revision) => {
        const current = await this.options.policy.effective(agentId);
        if (current.agentId !== agentId || current.revision !== revision || !current.toolIds.includes("bash")) {
          throw new ContractError("Blocked bash policy changed.");
        }
        const { id: _newId, ...described } = await tool.describeOperation(agentId, commandArgs);
        const { id: _oldId, parameters: { arguments: _originalArgs, ...originalParameters }, ...originalContext } = original;
        if (fingerprintJson(described) !== fingerprintJson({ ...originalContext, parameters: originalParameters })) {
          throw new ContractError("Bash command or execution context differs from the blocked invocation.");
        }
      });
    }
    const described = await tool.describeOperation(agentId, parameters);
    if (described.agentId !== agentId || described.toolId !== toolId || !tool.capability.operations.includes(described.operation)) {
      throw new ContractError("Tool operation does not match its registered capability.");
    }
    const request: OperationRequest = frozenJson({
      ...described, id: (this.options.requestId ?? randomUUID)(),
      parameters: { ...described.parameters, arguments: parameters },
    });
    const authorization = await this.options.policy.authorize(request, cancellation);
    if (fingerprintJson(authorization.request) !== fingerprintJson(request)) throw new ContractError("Policy authorized a different request.");
    await revalidateAuthorization(this.options.policy, this.options.workspace, authorization, cancellation);
    // Keep broker proof identity intact (concrete PolicyService tracks issued proofs).
    return tool.execute(authorization, parameters, cancellation);
  }
}
