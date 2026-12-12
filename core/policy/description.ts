import { makeApprovalBinding } from "./bindings.ts";
import type { OperationRequest, PolicySnapshot, ResolvedTarget } from "./index.ts";
import type { JsonValue } from "../types.ts";

const redacted = "[REDACTED]";

function safeParameters(value: JsonValue, key = ""): JsonValue {
  const name = key.toLowerCase().replaceAll(/[^a-z0-9]/gu, "");
  if (/password|passwd|secret|credential|authorization|privatekey|apikey|accesskey|sessionkey|clientkey|cookie/u.test(name) || name === "token" || name.endsWith("token")) return redacted;
  // Even innocently named environment variables/custom headers can hold credentials.
  if (["env", "environment", "environmentvariables", "headers"].includes(name)) {
    return value && typeof value === "object" && !Array.isArray(value)
      ? Object.fromEntries(Object.keys(value).map((entry) => [entry, redacted])) : redacted;
  }
  if (Array.isArray(value)) return value.map((entry) => safeParameters(entry));
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([entry, content]) => [entry, safeParameters(content, entry)]));
  return value;
}

function displayJson(value: unknown, indent = 0): string {
  return JSON.stringify(value, null, indent).replace(/[\u007f-\u009f\u061c\u200e\u200f\u2028-\u202e\u2066-\u2069]/gu, (character) => `\\u${character.charCodeAt(0).toString(16).padStart(4, "0")}`);
}

function bounded(value: unknown, max: number): string | undefined {
  if (typeof value !== "string") return undefined;
  const text = value.replace(/[\p{Cc}\p{Cf}]/gu, " ");
  return text.length <= max ? text : `${text.slice(0, max)}… [${text.length - max} more chars]`;
}
/** Execution-affecting values are always rendered in full (parse caps keep them small). */
function full(value: unknown): string | undefined {
  return typeof value === "string" ? value.replace(/[\p{Cc}\p{Cf}]/gu, " ") : undefined;
}
/** Readable delegation approval: names, never internal IDs (those stay in the binding). */
function describeDelegation(request: OperationRequest): string | undefined {
  const parameters = request.parameters;
  const input = parameters.input;
  if (request.toolId !== "subagents" || typeof parameters.tool !== "string" || !input || typeof input !== "object" || Array.isArray(input)) return undefined;
  const requester = bounded(parameters.requester, 64) ?? "an agent";
  const child = parameters.child && typeof parameters.child === "object" && !Array.isArray(parameters.child) ? full(parameters.child.name) : undefined;
  const resume = parameters.tool === "agent" && typeof input.resume === "string";
  const action = parameters.tool === "steer_subagent" ? "steer (message) a running subagent" : resume ? "resume a subagent" : parameters.tool === "agent" ? "start a new subagent" : `use ${parameters.tool}`;
  const lines = [`Allow ${requester} to ${action}?`, `Tool: ${parameters.tool === "steer_subagent" ? "steer" : resume ? "resume" : parameters.tool}`];
  const name = child ?? full(input.name);
  if (name) lines.push(`Subagent: ${name}`);
  const description = full(input.description);
  if (description) lines.push(`Description: ${description}`);
  const model = full(input.model);
  lines.push(`Model: ${model ?? "inherit parent model"}`);
  if (parameters.tool === "agent") lines.push(`Run in background: ${input.run_in_background === true ? "yes" : "no"}`);
  for (const key of ["profile", "isolation", "inherit_context", "max_turns", "max_context_tokens", "skills"]) {
    if (input[key] !== undefined) lines.push(`${key}: ${displayJson(input[key])}`);
  }
  // Complete payload, never truncated: what executes is exactly what is approved (parse caps the size).
  const raw = parameters.tool === "steer_subagent" ? input.message : input.prompt;
  const text = typeof raw === "string" ? raw.replace(/[\p{Cc}\p{Cf}]/gu, (c) => c === "\n" || c === "\t" ? c : " ") : undefined;
  if (text !== undefined) lines.push(parameters.tool === "steer_subagent" ? "Message:" : "Prompt:", text);
  return lines.join("\n");
}

/** Display-only projection of the exact bound request; never infer authority from this redacted text. */
export function describeApprovalRequest(request: OperationRequest, target: ResolvedTarget, snapshot: PolicySnapshot, reason: string): string {
  const binding = makeApprovalBinding(request, target, snapshot);
  if (request.operation === "delegate") {
    const readable = describeDelegation(request);
    if (readable) return readable;
  }
  const details = {
    operation: request.operation,
    agentId: request.agentId,
    toolId: request.toolId,
    target: request.target,
    parameters: safeParameters(request.parameters),
    policyRevision: snapshot.revision,
    commandNetwork: snapshot.commandNetwork,
    canonicalPaths: target.canonicalPaths,
    binding,
    reason,
  };
  // Commands remain intact (JSON-escaped), including literal arguments: approval must show what will run.
  return `Approve ${request.operation} for agent ${displayJson(request.agentId)} using tool ${displayJson(request.toolId)}?\n${displayJson(details, 2)}`;
}
