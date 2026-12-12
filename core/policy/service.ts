import { randomUUID } from "node:crypto";
import { ContractError } from "../errors.ts";
import { createKeyedLock } from "../locks.ts";
import type { ApprovalAuthority } from "../sessions/approvals.ts";
import { emit, namespace, nonempty, object } from "../sessions/metadata.ts";
import type { BackendEvents } from "../sessions/metadata.ts";
import type { TransactionalStore } from "../store/index.ts";
import type { AgentId, Cancellation, JsonObject } from "../types.ts";
import { assertApprovalMatches, fingerprintJson, makeApprovalBinding } from "./bindings.ts";
import { describeApprovalRequest } from "./description.ts";
import { denyListMessage, type SandboxSettings } from "./deny-list.ts";
import type { ApprovalGrant, AuthorizedOperation, OperationRequest, PolicyDecision, PolicyService, PolicySnapshot, ResolvedTarget } from "./index.ts";
import { intersectRules, protectedPath, restrict, ruleEffect, samePolicy, validRelativePath, validatePolicy, validateProfile } from "./rules.ts";

interface Candidate { snapshot: PolicySnapshot; ceiling?: PolicySnapshot; baseRevision?: string }
interface PolicyState { schemaVersion: 1; installed: PolicySnapshot[]; candidates: Candidate[]; ceilings: PolicySnapshot[] }

export interface PolicyServiceOptions extends BackendEvents {
  readonly store: TransactionalStore<JsonObject>;
  readonly approvals: ApprovalAuthority;
  /** Must resolve canonical identity, symlinks, ownership and destination version in the trusted workspace broker. */
  readonly resolveTarget: (request: OperationRequest, snapshot: PolicySnapshot) => Promise<ResolvedTarget>;
  /** Missing thread authorization fails closed. Do not recursively call policy.authorize here. */
  readonly canReadThread?: (request: OperationRequest, snapshot: PolicySnapshot) => Promise<PolicyDecision>;
  /** True workspace ceiling, independent of the selected profile; when supplied this replaces caller workspace hints. */
  readonly workspacePolicyFor?: (agentId: AgentId) => Promise<PolicySnapshot>;
  readonly protectedNames?: readonly string[];
  /** Runtime-scoped hard deny list; omitted means built-in defaults. */
  readonly sandboxSettings?: SandboxSettings;
  readonly onInstalled?: (snapshot: PolicySnapshot) => Promise<void>;
}

export interface ConcretePolicyService extends PolicyService {
  /** Re-resolves an issued authorization immediately before dispatch; this is not an atomic filesystem write. */
  revalidate(authorization: AuthorizedOperation): Promise<void>;
  withCurrentRevisions: NonNullable<PolicyService["withCurrentRevisions"]>;
  consumeDelegationProof: NonNullable<PolicyService["consumeDelegationProof"]>;
}

function state(document: JsonObject): PolicyState {
  return namespace(document, "policies", () => ({ schemaVersion: 1 as const, installed: [], candidates: [], ceilings: [] }), (value) => {
    if (!object(value) || value.schemaVersion !== 1 || !Array.isArray(value.installed) || !Array.isArray(value.candidates) || !Array.isArray(value.ceilings)) {
      throw new ContractError("Invalid policy metadata schema.");
    }
    for (const policy of [...value.installed, ...value.ceilings]) validatePolicy(policy);
    for (const candidate of value.candidates as unknown[]) {
      if (!object(candidate)) throw new ContractError("Corrupt policy candidate.");
      validatePolicy(candidate.snapshot);
      if (candidate.ceiling !== undefined) validatePolicy(candidate.ceiling);
    }
    if (new Set((value.installed as PolicySnapshot[]).map((policy) => policy.agentId)).size !== value.installed.length) throw new ContractError("Duplicate installed policy.");
  });
}

export function installedPolicyRevision(document: JsonObject, agentId: AgentId): string | undefined {
  return document.policies === undefined ? undefined : state(document).installed.find((item) => item.agentId === agentId)?.revision;
}

/** Only the broker's copy backing prefix may contain a private-store component, never resource content. */
function privateStagingCandidate(path: string, target: OperationRequest["target"], protectedNames: readonly string[], settings?: SandboxSettings): boolean {
  if (target.kind === "thread" || !path.startsWith("/") || path.includes("\\")) return false;
  const parts = path.split("/");
  if (parts.slice(1).some((part) => !part || part === "." || part === "..")) return false;
  const privateNames = [".harness", ".harness-native", ".harness-native-probe", ...protectedNames].map((name) => name.toLowerCase());
  const storage = parts.findIndex((part) => privateNames.includes(part.toLowerCase()));
  if (storage < 0 || parts[storage + 1] !== "workspace" || parts[storage + 2] !== "copies" || !parts[storage + 3] || !parts[storage + 4]) return false;
  const identity = target.kind === "file" ? target.file : target.cwd;
  if (parts.slice(storage + 5).join("/") !== identity.path) return false;
  if ((target.kind === "command" || target.area === "staged") && parts[storage + 3] !== target.copyId) return false;
  // A child publishes to its parent's staged copy; the trusted re-resolution below verifies that mapping.
  return !protectedPath([...parts.slice(0, storage), ...parts.slice(storage + 1)].join("/"), protectedNames, settings);
}

export function createPolicyService(options: PolicyServiceOptions): ConcretePolicyService {
  const broker = createKeyedLock();
  const issued = new WeakSet<AuthorizedOperation>();
  const effective = async (agentId: AgentId): Promise<PolicySnapshot> => {
    const policy = state((await options.store.read()).value).installed.find((item) => item.agentId === agentId);
    if (!policy) throw new ContractError(`No policy installed for ${agentId}.`);
    return structuredClone(policy);
  };
  const lexicalFileDenial = (request: OperationRequest, snapshot: PolicySnapshot): string | undefined => {
    if (request.target.kind !== "file" || !nonempty(request.id) || !nonempty(request.toolId)) return undefined;
    if (!snapshot.toolIds.includes(request.toolId)) return "Tool is not enabled by the effective profile.";
    const { rootId, path } = request.target.file;
    if (typeof path !== "string" || typeof rootId !== "string") return undefined;
    const hardDeny = validRelativePath(path) ? denyListMessage(path, options.sandboxSettings) : undefined;
    if (hardDeny) return `Target path is ${hardDeny}.`;
    if (!validRelativePath(path) || protectedPath(path, options.protectedNames, options.sandboxSettings)) return "Invalid or protected target path.";
    if (!["read", "list", "search", "write", "publish"].includes(request.operation)) return undefined;
    if ((request.operation === "write" && request.target.area !== "staged") || (request.operation === "publish" && request.target.area !== "publish")) return "Writes must use staging; publishing requires a publish target.";
    const effect = ruleEffect(request.operation === "write" || request.operation === "publish" ? snapshot.write : snapshot.read, rootId, path);
    return effect === "deny" ? "Target is outside the permitted scope." : undefined;
  };
  const evaluate = async (request: OperationRequest, target: ResolvedTarget, snapshot: PolicySnapshot): Promise<PolicyDecision> => {
    validatePolicy(snapshot);
    // Also rejects non-JSON parameters and a resolver returning a different target/agent.
    makeApprovalBinding(request, target, snapshot);
    const deny = (reason: string): PolicyDecision => ({ outcome: "deny", reason });
    if (!nonempty(request.id) || !nonempty(request.toolId)) return deny("Operation requires stable request and tool IDs.");
    if (!nonempty(target.fingerprint) || !Array.isArray(target.canonicalPaths) || target.canonicalPaths.some((path) => typeof path !== "string")) return deny("Target is not canonically resolved.");
    if (!snapshot.toolIds.includes(request.toolId)) return deny("Tool is not enabled by the effective profile.");
    const protectedCanonical = target.canonicalPaths.filter((path) => protectedPath(path, options.protectedNames, options.sandboxSettings));
    if (request.target.kind === "thread") {
      if (protectedCanonical.length) return deny("Protected canonical target.");
      if (request.operation !== "thread-read") return deny("Operation and thread target do not match.");
      return options.canReadThread ? options.canReadThread(request, snapshot) : deny("Thread access has no trusted authorization route.");
    }
    const file = request.target.kind === "file" ? request.target.file : request.target.cwd;
    if (validRelativePath(file.path) && denyListMessage(file.path, options.sandboxSettings)) return deny(`Target path is ${denyListMessage(file.path, options.sandboxSettings)}.`);
    if (!validRelativePath(file.path) || protectedPath(file.path, options.protectedNames, options.sandboxSettings)) return deny("Invalid or protected target path.");
    if (!target.canonicalPaths.length) return deny("Filesystem target has no canonical path.");
    if (protectedCanonical.length) {
      if (protectedCanonical.some((path) => !privateStagingCandidate(path, request.target, options.protectedNames ?? [], options.sandboxSettings))) return deny("Protected canonical target.");
      // A staged-looking path is not authority: confirm the current broker-owned copy/root/publish mapping.
      const trusted = await options.resolveTarget(structuredClone(request), structuredClone(snapshot));
      if (fingerprintJson(trusted) !== fingerprintJson(target)) return deny("Canonical staging target is not the trusted resolved target.");
    }
    if (request.operation === "delegate") {
      // Delegation is explicit tool membership plus an already readable staged root, never shell authority.
      if (request.toolId !== "subagents" || request.target.kind !== "command" || file.path !== "" ||
          ruleEffect(snapshot.read, file.rootId, file.path) !== "allow") return deny("Delegation requires the subagents tool and an allowed workspace root.");
      // Read-only subagent tools (list_models, get_subagent_result) launch and message nothing: only
      // capability membership applies (owned-child and session checks live in the tool), never approval.
      const member = request.parameters.tool;
      if (member === "list_models" || member === "get_subagent_result") return { outcome: "allow" };
      // Keep the prior central command gate: command-denying (incl. read-only) profiles cannot
      // model-delegate, and `command: "prompt"` profiles must obtain an approval for each delegation.
      if (snapshot.command === "deny") return deny("Delegation requires command authority in the effective policy.");
      return snapshot.command === "allow" ? { outcome: "allow" } : { outcome: "prompt", reason: "Effective policy requires approval to delegate." };
    }
    let effect: "allow" | "prompt" | "deny";
    if (request.target.kind === "command") {
      if (request.operation !== "command" && request.operation !== "command-network") return deny("Operation requires a command target.");
      effect = restrict(snapshot.command, ruleEffect(snapshot.read, file.rootId, file.path));
      if (request.operation === "command-network" && snapshot.commandNetwork !== "approved") return deny("Command networking is disabled.");
    } else {
      if (!["read", "list", "search", "write", "publish"].includes(request.operation)) return deny("Operation requires another target kind.");
      if ((request.operation === "write" && request.target.area !== "staged") || (request.operation === "publish" && request.target.area !== "publish")) {
        return deny("Writes must use staging; publishing requires a publish target.");
      }
      effect = ruleEffect(request.operation === "write" || request.operation === "publish" ? snapshot.write : snapshot.read, file.rootId, file.path);
    }
    return effect === "allow" ? { outcome: "allow" } : { outcome: effect, reason: effect === "prompt" ? "Effective policy requires approval." : "Target is outside the permitted scope." };
  };
  const issue = (request: OperationRequest, target: ResolvedTarget, snapshot: PolicySnapshot, approvalId?: string): AuthorizedOperation => {
    const result: AuthorizedOperation = { request: structuredClone(request), target: structuredClone(target), policyRevision: snapshot.revision, ...(approvalId === undefined ? {} : { approvalId }) };
    // Freeze nested JSON too: callers must not mutate broker-issued proofs after validation.
    const freeze = (value: unknown): void => { if (value && typeof value === "object") { Object.values(value).forEach(freeze); Object.freeze(value); } };
    freeze(result);
    issued.add(result);
    return result;
  };
  const admitted = (outcome: "allow" | "prompt" | "deny", approvalId: string | undefined): boolean =>
    outcome === "allow" || (outcome === "prompt" && approvalId !== undefined);
  const consume = async (grant: ApprovalGrant, request: OperationRequest, suppliedTarget: ResolvedTarget, suppliedSnapshot: PolicySnapshot, cancellation?: Cancellation): Promise<AuthorizedOperation> => {
    const input = structuredClone({ grant, request, suppliedTarget, suppliedSnapshot });
    return broker.withLock("policy", async () => {
      cancellation?.signal?.throwIfAborted();
      const snapshot = await effective(input.request.agentId);
      if (!samePolicy(snapshot, input.suppliedSnapshot)) throw new ContractError("Policy changed before grant consumption.");
      const lexicalDenial = lexicalFileDenial(input.request, snapshot);
      if (lexicalDenial) throw new ContractError(lexicalDenial);
      const target = await options.resolveTarget(input.request, snapshot);
      if (fingerprintJson(target) !== fingerprintJson(input.suppliedTarget)) throw new ContractError("Canonical target changed before grant consumption.");
      assertApprovalMatches(input.grant, input.request, target, snapshot);
      const decision = await evaluate(input.request, target, snapshot);
      if (decision.outcome === "deny") throw new ContractError(decision.reason);
      cancellation?.signal?.throwIfAborted();
      await options.approvals.consumeGrant(input.grant, makeApprovalBinding(input.request, target, snapshot), (document) => {
        const installed = state(document).installed.find((item) => item.agentId === input.request.agentId);
        if (!installed || !samePolicy(installed, snapshot)) throw new ContractError("Policy changed during atomic grant consumption.");
      });
      cancellation?.signal?.throwIfAborted();
      return issue(input.request, target, snapshot, input.grant.id);
    });
  };
  const service: ConcretePolicyService = {
    effective,
    async withCurrentRevisions(expected, commit) {
      const revisions = expected.map(({ agentId, revision }) => ({ agentId, revision }));
      if (!revisions.length || revisions.some(({ agentId, revision }) => !nonempty(agentId) || !nonempty(revision))) {
        throw new ContractError("Policy admission requires exact revision bindings.");
      }
      await broker.withLock("policy", async () => {
        const { installed } = state((await options.store.read()).value);
        if (revisions.some(({ agentId, revision }) => installed.find(item => item.agentId === agentId)?.revision !== revision)) {
          throw new ContractError("Installed policy revision changed before admission.");
        }
        commit();
      });
    },
    async resolve(input) {
      const { agentId } = input;
      const selected = structuredClone(input.selected);
      const parent = input.parentCeiling === undefined ? undefined : structuredClone(input.parentCeiling);
      const workspaceHint = structuredClone(input.workspace);
      const workspace = structuredClone(options.workspacePolicyFor ? await options.workspacePolicyFor(agentId) : workspaceHint);
      validateProfile(selected);
      validatePolicy(workspace);
      if (!agentId.trim() || workspace.agentId !== agentId) throw new ContractError("Workspace policy belongs to a different agent.");
      if (parent) validatePolicy(parent);
      return broker.withLock("policy", async () => {
        const { result } = await options.store.transaction((draft) => {
          const metadata = state(draft);
          const current = metadata.installed.find((item) => item.agentId === agentId);
          const inherited = metadata.ceilings.find((item) => item.agentId === agentId);
          const ceilings = [workspace, ...(parent ? [parent] : []), ...(inherited ? [inherited] : [])];
          const snapshot: PolicySnapshot = {
            schemaVersion: 1, agentId, revision: randomUUID(), profileId: selected.id,
            toolIds: selected.tools.filter((id) => ceilings.every((ceiling) => ceiling.toolIds.includes(id))),
            read: intersectRules(selected.read, ...ceilings.map((ceiling) => ceiling.read)),
            write: intersectRules(selected.write, ...ceilings.map((ceiling) => ceiling.write)),
            command: restrict(selected.command, ...ceilings.map((ceiling) => ceiling.command)),
            commandNetwork: selected.commandNetwork === "approved" && ceilings.every((ceiling) => ceiling.commandNetwork === "approved") ? "approved" : "off",
            ...((parent ?? inherited) ? { parentCeilingRevision: (parent ?? inherited)!.revision } : {}),
          };
          let ceiling: PolicySnapshot | undefined;
          if (parent || inherited) {
            const bounds = [parent, inherited].filter((item): item is PolicySnapshot => item !== undefined);
            const first = bounds[0]!;
            ceiling = { ...first, agentId, read: intersectRules(...bounds.map((item) => item.read)), write: intersectRules(...bounds.map((item) => item.write)),
              toolIds: first.toolIds.filter((id) => bounds.every((item) => item.toolIds.includes(id))), command: restrict(...bounds.map((item) => item.command)),
              commandNetwork: bounds.every((item) => item.commandNetwork === "approved") ? "approved" : "off" };
          }
          metadata.candidates.push({ snapshot, ...(ceiling ? { ceiling } : {}), ...(current ? { baseRevision: current.revision } : {}) });
          return structuredClone(snapshot);
        });
        return result;
      });
    },
    async install(agentId, input) {
      const snapshot = structuredClone(input);
      validatePolicy(snapshot);
      await broker.withLock("policy", async () => {
        await options.store.transaction((draft) => {
          const metadata = state(draft);
          const candidate = metadata.candidates.find((item) => item.snapshot.revision === snapshot.revision && samePolicy(item.snapshot, snapshot));
          const current = metadata.installed.find((item) => item.agentId === agentId);
          if (snapshot.agentId !== agentId || !candidate || candidate.baseRevision !== current?.revision) throw new ContractError("Install requires a fresh policy produced by this broker's resolve().");
          metadata.installed = metadata.installed.filter((item) => item.agentId !== agentId);
          metadata.installed.push(snapshot);
          metadata.candidates = metadata.candidates.filter((item) => item.snapshot.agentId !== agentId);
          if (candidate.ceiling) {
            metadata.ceilings = metadata.ceilings.filter((item) => item.agentId !== agentId);
            metadata.ceilings.push(candidate.ceiling);
          }
        });
        await options.approvals.recheckPendingFor(agentId, snapshot.revision);
        await options.onInstalled?.(structuredClone(snapshot));
        emit(options, "policy.changed", snapshot);
      });
    },
    evaluate,
    bindApproval: makeApprovalBinding,
    consumeApprovalOrReject: consume,
    async authorize(input, cancellation) {
      const request = structuredClone(input);
      cancellation?.signal?.throwIfAborted();
      const initial = await broker.withLock("policy", async () => {
        const snapshot = await effective(request.agentId);
        const lexicalDenial = lexicalFileDenial(request, snapshot);
        if (lexicalDenial) throw new ContractError(lexicalDenial);
        const target = await options.resolveTarget(request, snapshot);
        const decision = await evaluate(request, target, snapshot);
        cancellation?.signal?.throwIfAborted();
        if (decision.outcome === "deny") throw new ContractError(decision.reason);
        return { snapshot, target, decision };
      });
      if (initial.decision.outcome === "allow") {
        return broker.withLock("policy", async () => {
          const snapshot = await effective(request.agentId);
          const lexicalDenial = lexicalFileDenial(request, snapshot);
          if (lexicalDenial) throw new ContractError(lexicalDenial);
          const target = await options.resolveTarget(request, snapshot);
          const decision = await evaluate(request, target, snapshot);
          cancellation?.signal?.throwIfAborted();
          if (decision.outcome !== "allow") throw new ContractError("Policy/target changed during authorization; retry the request.");
          return issue(request, target, snapshot);
        });
      }
      const description = describeApprovalRequest(request, initial.target, initial.snapshot, initial.decision.reason);
      const grant = await options.approvals.request(makeApprovalBinding(request, initial.target, initial.snapshot), description, cancellation);
      try {
        return await consume(grant, request, initial.target, initial.snapshot, cancellation);
      } catch (error) {
        try { await options.approvals.cancelApproval(grant.id); }
        catch (cancellationError) { throw new AggregateError([error, cancellationError], "Authorization failed and its unused grant could not be cancelled."); }
        throw error;
      }
    },
    async consumeDelegationProof(authorization, cancellation, ancestorFence) {
      await broker.withLock("policy", async () => {
        cancellation?.signal?.throwIfAborted();
        // An approval-backed proof already consumed its single-use grant when it was issued.
        if (authorization.request.operation !== "delegate") throw new ContractError("Expected a delegation proof.");
        if (!issued.has(authorization)) throw new ContractError("Delegation proof was already used or was not issued by this broker.");
        const snapshot = await effective(authorization.request.agentId);
        if (snapshot.revision !== authorization.policyRevision) throw new ContractError("Delegation authorization is stale.");
        // The tool checked attenuation against this ancestor revision; fence it against concurrent installs.
        if (ancestorFence && (await effective(ancestorFence.agentId)).revision !== ancestorFence.revision) {
          throw new ContractError("Delegation ancestor authorization is stale.");
        }
        const target = await options.resolveTarget(authorization.request, snapshot);
        if (fingerprintJson(target) !== fingerprintJson(authorization.target) ||
            !admitted((await evaluate(authorization.request, target, snapshot)).outcome, authorization.approvalId)) throw new ContractError("Delegation authorization is stale.");
        cancellation?.signal?.throwIfAborted();
        issued.delete(authorization);
      });
    },
    async revalidate(authorization) {
      if (!issued.has(authorization)) throw new ContractError("Authorization was not issued by this broker.");
      await broker.withLock("policy", async () => {
        const snapshot = await effective(authorization.request.agentId);
        if (snapshot.revision !== authorization.policyRevision) throw new ContractError("Authorization is stale.");
        const lexicalDenial = lexicalFileDenial(authorization.request, snapshot);
        if (lexicalDenial) throw new ContractError(lexicalDenial);
        const target = await options.resolveTarget(authorization.request, snapshot);
        if (fingerprintJson(target) !== fingerprintJson(authorization.target)) throw new ContractError("Authorization is stale.");
        const decision = await evaluate(authorization.request, target, snapshot);
        const ceiling = state((await options.store.read()).value).ceilings.find((item) => item.agentId === authorization.request.agentId);
        const ceilingDecision = ceiling ? await evaluate(authorization.request, target, ceiling) : undefined;
        if (decision.outcome === "deny" || ceilingDecision?.outcome === "deny" ||
            ((decision.outcome === "prompt" || ceilingDecision?.outcome === "prompt") && !authorization.approvalId)) {
          throw new ContractError("Authorization is no longer permitted.");
        }
      });
    },
  };
  return service;
}
