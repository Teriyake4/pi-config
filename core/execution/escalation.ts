import { randomUUID } from "node:crypto";
import { fingerprintJson } from "../policy/bindings.ts";
import { ContractError } from "../errors.ts";
import type { NativeRetryDecision, NativeRestrictionRetry } from "../runtime/native-services.ts";
import type { CommandBackend } from "../workspace/index.ts";
import type { OperationRequest } from "../policy/index.ts";
import type { HarnessToolResult, ToolRegistry } from "../tools/index.ts";
import { frozenJson } from "./registry.ts";
import { normalizeRetryProposal, snapshotRetryScope, revalidateRetryScope, type RetryProposal } from "./escalation-scope.ts";


/** Only the trusted parent backend can construct a holder. Never accept one from broker JSON.
 * revalidate checks ORIGINAL proof identity, target, ownership and current policy revision.
 * execute owns scrubbed environment, timeout and whole-descendant cancellation. It MUST call
 * validateOnce immediately before launch, and must not route back through spent ordinary proofs.
 */
export type RetryCause =
  | { readonly kind: "command-failed-unverified"; readonly detail: string }
  | { readonly kind: "backend-unavailable"; readonly detail: string }
  | { readonly kind: "backend-setup-failed"; readonly detail: string }
  | { readonly kind: "verified-restriction"; readonly detail: string };
export type NativeAttemptRetry = Omit<NativeRestrictionRetry, "restriction"> & {
  readonly cause?: RetryCause;
  readonly restriction?: NativeRestrictionRetry["restriction"];
};
export function retryCause(request: NativeAttemptRetry): RetryCause {
  if (request.cause) return request.cause;
  if (request.restriction) return { kind: "verified-restriction", detail: request.restriction.evidence };
  throw new ContractError("Retry cause confidence is required.");
}
export function retryCauseLabel(cause: RetryCause): string {
  switch (cause.kind) {
    case "command-failed-unverified": return "Command failed; sandbox cause unverified";
    case "backend-unavailable": return "Sandbox backend unavailable (trusted backend probe)";
    case "backend-setup-failed": return "Sandbox backend setup failed (trusted backend error)";
    case "verified-restriction": return "Verified sandbox restriction";
  }
}
export interface BlockedInvocationHolder {
  readonly request: NativeAttemptRetry;
  readonly operation: OperationRequest;
  readonly narrowAvailable?: boolean;
  readonly command: string;
  readonly cwd: string;
  readonly signal: AbortSignal;
  revalidate(): Promise<void>;
  execute(decision: Exclude<NativeRetryDecision, { kind: "deny" }>, validateOnce: () => Promise<void>, signal: AbortSignal): Promise<HarnessToolResult>;
}
const BLOCKED_TTL_MS = 5 * 60_000;
interface Entry { readonly expiresAt: number; readonly holder: BlockedInvocationHolder; readonly request: NativeAttemptRetry; readonly command: string; readonly cwd: string; readonly detach: () => void }
export type RetryApprovalRequest = NativeAttemptRetry & {
  readonly command: string;
  readonly cwd: string;
  readonly reason: string;
  readonly proposalFingerprint?: string;
  readonly narrowAvailable?: boolean;
};
export interface RootRetryUI {
  requestRetry(request: RetryApprovalRequest, signal: AbortSignal): Promise<NativeRetryDecision>;
}

async function abortablePrompt(ui: RootRetryUI, approval: RetryApprovalRequest, signal: AbortSignal): Promise<NativeRetryDecision> {
  signal.throwIfAborted();
  let abort!: () => void;
  const cancelled = new Promise<never>((_resolve, reject) => {
    abort = () => reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
  });
  try { return await Promise.race([cancelled, Promise.resolve().then(() => { signal.throwIfAborted(); return ui.requestRetry(approval, signal); })]); }
  finally { signal.removeEventListener("abort", abort); }
}

/** Private per-runtime authority, separate from ordinary command/file approvals. No model resolver. */
export class EscalationAuthority {
  private readonly blocked = new Map<string, Entry>();
  private root: { ui: RootRetryUI; signal: AbortSignal; busy: boolean } | undefined;
  private readonly owns: (agentId: string) => Promise<boolean>;
  constructor(owns: (agentId: string) => Promise<boolean>) { this.owns = owns; }
  bindRoot(ui: RootRetryUI, signal: AbortSignal): () => void {
    if (this.root) throw new ContractError("Root retry UI already bound.");
    signal.throwIfAborted();
    for (const entry of this.blocked.values()) entry.detach();
    this.blocked.clear();
    const lifetime = new AbortController();
    const binding = { ui, signal: AbortSignal.any([signal, lifetime.signal]), busy: false }; this.root = binding;
    const dispose = () => { if (this.root === binding) { this.root = undefined; lifetime.abort(); for (const entry of this.blocked.values()) entry.detach(); this.blocked.clear(); } };
    signal.addEventListener("abort", dispose, { once: true });
    return () => { signal.removeEventListener("abort", dispose); dispose(); };
  }
  /** Backend report, NOT a model-visible tool or bus message. Returns an opaque invocation id. */
  async report(holder: BlockedInvocationHolder): Promise<string> {
    holder.signal.throwIfAborted();
    const root = this.root;
    if (!await this.owns(holder.request.agentId)) throw new ContractError("Foreign retry requester.");
    await holder.revalidate();
    if (holder.operation.agentId !== holder.request.agentId || holder.operation.operation !== "command" || holder.operation.toolId !== "bash") throw new ContractError("Invalid blocked command owner.");
    const scope = holder.operation.parameters.scope;
    if (!scope || typeof scope !== "object" || Array.isArray(scope) || holder.operation.parameters.command !== holder.command || scope.cwd !== holder.cwd || holder.request.operationFingerprint !== fingerprintJson(holder.operation)) throw new ContractError("Blocked invocation fingerprint mismatch.");
    const id = randomUUID();
    const request = frozenJson({ ...holder.request, requestId: id });
    const cause = retryCause(request);
    if (cause.kind !== "verified-restriction" || !cause.detail) throw new ContractError("Only verified sandbox restrictions are eligible for approval.");
    if (cause.kind === "verified-restriction" && (!request.restriction?.evidence || !["seatbelt", "bubblewrap"].includes(request.restriction.backend))) throw new ContractError("Verified sandbox restriction evidence required.");
    holder.signal.throwIfAborted();
    if (root !== this.root || root?.signal.aborted) throw new ContractError("Root sandbox lifetime changed.");
    // Capture trusted functions and immutable values now; later mutation cannot replace execution.
    const captured = Object.freeze({ request, operation: frozenJson(holder.operation), command: holder.command, cwd: holder.cwd, signal: holder.signal, narrowAvailable: holder.narrowAvailable !== false,
      revalidate: holder.revalidate.bind(holder), execute: holder.execute.bind(holder) });
    const abort = () => this.blocked.delete(id);
    const detach = () => holder.signal.removeEventListener("abort", abort);
    if (this.blocked.size >= 256) {
      const oldest = this.blocked.entries().next().value;
      if (oldest) { oldest[1].detach(); this.blocked.delete(oldest[0]); }
    }
    this.blocked.set(id, { holder: captured, request, expiresAt: performance.now() + BLOCKED_TTL_MS, command: captured.command, cwd: captured.cwd, detach });
    holder.signal.addEventListener("abort", abort, { once: true });
    return id;
  }
  describe(agentId: string, id: string): Entry {
    const entry = this.blocked.get(id);
    if (!entry || entry.request.agentId !== agentId) throw new ContractError("Unknown, spent or foreign blocked invocation.");
    if (performance.now() >= entry.expiresAt) { this.blocked.delete(id); entry.detach(); throw new ContractError("Blocked bash invocation expired."); }
    return entry;
  }
  async retry(agentId: string, id: string, reason: string, signal?: AbortSignal, proposal?: RetryProposal, verifyBash?: (operation: OperationRequest, revision: string) => Promise<void>): Promise<HarnessToolResult> {
    if (!verifyBash) throw new ContractError("Retry requires the trusted bash context route.");
    if (!reason.trim() || reason.length > 4096) throw new ContractError("An explicit retry reason is required.");
    const entry = this.describe(agentId, id);
    // Clone/validate before any await: a mutable caller proposal is never a grant.
    const requested = normalizeRetryProposal(proposal ?? entry.request.requested);
    // One request attempt, including denial/cancellation; no grant harvesting or concurrent prompts.
    this.blocked.delete(id); entry.detach();
    const root = this.root;
    if (!root || root.signal.aborted) throw new ContractError("Root user approval UI unavailable; retry denied.");
    if (root.busy) throw new ContractError("Another sandbox approval is pending; queued requests are denied.");
    root.busy = true;
    try {
      const combined = AbortSignal.any([root.signal, entry.holder.signal, ...(signal ? [signal] : [])]);
      combined.throwIfAborted();
      if (!await this.owns(agentId)) throw new ContractError("Retry ownership changed.");
      await verifyBash(entry.holder.operation, entry.request.policyRevision);
      await entry.holder.revalidate();
      const scopeSnapshot = await snapshotRetryScope(requested, combined);
      const proposalFingerprint = fingerprintJson({ invocationId: id, agentId, operationFingerprint: entry.request.operationFingerprint,
        policyRevision: entry.request.policyRevision, command: entry.command, cwd: entry.cwd, reason, scopeFingerprint: scopeSnapshot.fingerprint });
      const approval = frozenJson({ ...entry.request, requested, command: entry.command, cwd: entry.cwd, reason, proposalFingerprint, narrowAvailable: entry.holder.narrowAvailable !== false });
      const remaining = Math.ceil(entry.expiresAt - performance.now());
      if (remaining <= 0) throw new ContractError("Blocked bash invocation expired.");
      const promptSignal = AbortSignal.any([combined, AbortSignal.timeout(Math.min(60_000, remaining))]);
      let decision: NativeRetryDecision;
      try {
        decision = frozenJson(await abortablePrompt(root.ui, approval, promptSignal));
        promptSignal.throwIfAborted();
      } catch (error) {
        if (promptSignal.aborted) throw new ContractError(combined.aborted ? "Sandbox approval cancelled (aborted)." : "Sandbox approval timed out.");
        throw error;
      }
      if (decision.kind === "deny") throw new ContractError("User denied sandbox retry.");
      if (decision.kind !== "allow-once") throw new ContractError("Only narrow sandbox approval is available.");
      if (!decision.reason.trim()) throw new ContractError("User retry decision requires a reason.");
      if (entry.holder.narrowAvailable === false) throw new ContractError("Narrow retry backend unavailable; no automatic widening.");
      if (!requested.paths.length && !requested.hosts.length) throw new ContractError("No proposed narrow scope.");
      if (fingerprintJson({ paths: decision.paths, hosts: decision.hosts }) !== fingerprintJson(requested)) throw new ContractError("Retry grant exceeds or differs from the exact confirmed proposal.");
      await entry.holder.revalidate();
      await revalidateRetryScope(scopeSnapshot, combined);
      let consumed = false, validated = false;
      const validateOnce = async () => {
        if (consumed) throw new ContractError("Retry grant already consumed.");
        consumed = true;
        combined.throwIfAborted();
        if (!await this.owns(agentId)) throw new ContractError("Retry ownership changed.");
        await verifyBash(entry.holder.operation, entry.request.policyRevision);
        await entry.holder.revalidate();
        await revalidateRetryScope(scopeSnapshot, combined);
        if (approval.proposalFingerprint !== proposalFingerprint) throw new ContractError("Retry proposal binding changed.");
        combined.throwIfAborted();
        if (performance.now() >= entry.expiresAt) throw new ContractError("Blocked bash invocation expired.");
        validated = true;
      };
      const result = await entry.holder.execute(decision, validateOnce, combined);
      if (!validated) throw new ContractError("Backend did not validate its once grant.");
      return { ...result, details: { ...result.details, sandboxApproval: { blockedInvocationId: id, agentId, policyRevision: entry.request.policyRevision,
        kind: decision.kind, proposalFingerprint, command: entry.command, cwd: entry.cwd, reason, paths: requested.paths.map(path => ({ ...path })), hosts: [...requested.hosts] } } };
    } finally { root.busy = false; }
  }
}
const commandAuthorities = new WeakMap<CommandBackend, EscalationAuthority>();
export function attachCommandEscalationAuthority(commands: CommandBackend, authority: EscalationAuthority): void {
  if (commandAuthorities.has(commands)) throw new ContractError("Command retry authority already installed.");
  commandAuthorities.set(commands, authority);
}
export function commandEscalationAuthority(commands: CommandBackend): EscalationAuthority | undefined { return commandAuthorities.get(commands); }
const authorities = new WeakMap<ToolRegistry, EscalationAuthority>();
export function attachEscalationAuthority(tools: ToolRegistry, authority: EscalationAuthority): void {
  if (authorities.has(tools)) throw new ContractError("Retry authority already installed.");
  authorities.set(tools, authority);
}
export function requireEscalationAuthority(tools: ToolRegistry): EscalationAuthority {
  const authority = authorities.get(tools);
  if (!authority) throw new ContractError("Sandbox retry backend unavailable. Install the reviewed sandbox runtime and trusted executor; no host fallback is permitted.");
  return authority;
}
