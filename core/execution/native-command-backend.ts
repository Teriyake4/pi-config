import { ContractError } from "../errors.ts";
import { fingerprintJson } from "../policy/bindings.ts";
import type { AuthorizedOperation } from "../policy/index.ts";
import type { NativeRestrictionRetry, NativeRetryDecision } from "../runtime/native-services.ts";
import { AdmittedLiveCommandError, type CommandBackend, type CommandRequest, type CommandResult } from "../workspace/index.ts";
import { WorkspaceError } from "../workspace/paths.ts";
import type { OsCommandBackend } from "./os-backend.ts";
import { settledLiveCommandResults, type CommandExecutionOptions } from "./command-options.ts";
import { EscalationAuthority, attachCommandEscalationAuthority, retryCauseLabel, type RetryCause } from "./escalation.ts";
import { UnsandboxedOnceExecutor } from "./escalation-executor.ts";
import { boundedUtf8 } from "./limits.ts";
import { frozenJson } from "./registry.ts";

/** Trusted structured evidence only. Never construct this from stderr or an exit status. */
export class NativeSandboxRestriction extends Error {
  readonly restriction: NativeRestrictionRetry["restriction"];
  readonly requested: NativeRestrictionRetry["requested"];
  constructor(restriction: NativeRestrictionRetry["restriction"], requested: NativeRestrictionRetry["requested"]) {
    super("Verified native sandbox restriction");
    this.restriction = frozenJson(restriction); this.requested = frozenJson(requested);
  }
}
/** Trusted backend setup ports; neither class is inferred from command output. */
export class NativeSandboxUnavailable extends Error {}
export class NativeSandboxSetupFailure extends Error {}
export interface NativeRetryBackendOptions {
  readonly backend: CommandBackend;
  readonly authority: EscalationAuthority;
  readonly full: UnsandboxedOnceExecutor;
  readonly signal: AbortSignal;
  /** Central original-identity, policy-revision, target and ownership verifier. */
  readonly revalidateAuthorization: (proof: AuthorizedOperation) => Promise<void>;
  readonly prohibitRetry?: (request: CommandRequest) => boolean;
  readonly narrow?: (request: CommandRequest, execution: CommandExecutionOptions, decision: Extract<NativeRetryDecision, { kind: "allow-once" }>, validateOnce: () => Promise<void>, signal: AbortSignal) => Promise<CommandResult>;
}
export function nativeScopedRetry(backend: Pick<OsCommandBackend, "runScopedOnce">): NonNullable<NativeRetryBackendOptions["narrow"]> {
  return (request, execution, decision, validateOnce, signal) => backend.runScopedOnce(request, { ...execution, signal }, {
    readPaths: decision.paths.filter(path => path.access === "read").map(path => path.path),
    writePaths: decision.paths.filter(path => path.access === "write").map(path => path.path),
    hosts: decision.hosts, validateOnce,
  });
}
const INSTALL_GUIDANCE = "Review/install pinned @anthropic-ai/sandbox-runtime 0.0.81 and the OS helpers documented in extensions/sandbox/OS-BACKEND.md. No host fallback is available.";
const guidanceFor = (reason: string): string => /sandbox-runtime|Unreviewed sandbox runtime|Cannot verify sandbox runtime|Invalid trusted sandbox runtime/.test(reason) ? INSTALL_GUIDANCE : "No host fallback is available.";
// A command can forge bytes, not the identity of a result minted by this wrapper.
const blockedResults = new WeakMap<CommandResult, { blockedInvocationId: string; kind: "verified-restriction" }>();
export function blockedBashDetails(result: CommandResult) { return blockedResults.get(result); }

export function createNativeRetryBackend(inputOptions: NativeRetryBackendOptions): CommandBackend {
  const options = Object.freeze({ ...inputOptions });
  const agents = new Map<string, AbortController>();
  const attempted = new WeakSet<AuthorizedOperation>();
  const controllerFor = (id: string) => {
    let controller = agents.get(id);
    if (!controller) { controller = new AbortController(); agents.set(id, controller); }
    return controller;
  };
  const backend: CommandBackend = {
    probe: () => options.backend.probe(),
    async run(input, cancellation = {}) {
      const request = frozenJson(input);
      const execution: CommandExecutionOptions = Object.freeze({ ...cancellation });
      const signal = AbortSignal.any([options.signal, controllerFor(request.agentId).signal, ...(execution.signal ? [execution.signal] : [])]);
      signal.throwIfAborted();
      // Authenticate BEFORE even probing the backend. Policy denials/forgeries are not attempts
      // that a user-retry tool can turn into a grant. Preserve the broker's ORIGINAL objects.
      const proof = execution.authorization;
      if (!proof || proof.request.agentId !== request.agentId || proof.request.id !== request.id) throw new ContractError("Original attempted command proof required.");
      const operation = proof.request, parameters = operation.parameters, scope = parameters.scope;
      if (operation.operation !== "command" || operation.target.kind !== "command" || !scope || typeof scope !== "object" || Array.isArray(scope) || fingerprintJson(request) !== fingerprintJson({
        id: operation.id, agentId: operation.agentId, copyId: operation.target.copyId, command: parameters.command,
        network: parameters.network, timeoutMs: parameters.timeoutMs, maxOutputBytes: parameters.maxOutputBytes,
        cwd: scope.cwd, mounts: scope.mounts, env: scope.env,
      })) throw new ContractError("Attempted command differs from original proof.");
      const network = execution.networkAuthorization;
      if (request.network === "approved" ? !network || network.request.operation !== "command-network" || network.request.agentId !== operation.agentId || network.request.toolId !== operation.toolId || network.policyRevision !== proof.policyRevision || fingerprintJson(network.request.target) !== fingerprintJson(operation.target) || fingerprintJson(network.request.parameters) !== fingerprintJson(parameters) : !!network) throw new ContractError("Exact original network proof required.");
      const originalFingerprint = fingerprintJson(proof), networkFingerprint = network ? fingerprintJson(network) : undefined;
      const revalidate = async () => {
        signal.throwIfAborted();
        if (fingerprintJson(proof) !== originalFingerprint || (network && fingerprintJson(network) !== networkFingerprint)) throw new ContractError("Original attempted proof changed.");
        await options.revalidateAuthorization(proof);
        if (network) await options.revalidateAuthorization(network);
        if (fingerprintJson(proof) !== originalFingerprint || (network && fingerprintJson(network) !== networkFingerprint)) throw new ContractError("Original attempted proof changed.");
        signal.throwIfAborted();
      };
      await revalidate();
      if (attempted.has(proof) || (network && attempted.has(network))) throw new ContractError("Attempted command proof already spent.");
      attempted.add(proof); if (network) attempted.add(network);
      let failed: CommandResult;
      let restriction: NativeSandboxRestriction | undefined;
      let cause: RetryCause;
      try {
        // A trusted probe result can establish unavailability, not a sandbox violation.
        let availability;
        try { availability = await options.backend.probe(); }
        catch (error) {
          if (error instanceof NativeSandboxUnavailable || error instanceof NativeSandboxSetupFailure || (error instanceof Error && (error.name === "AbortError" || error.name === "TimeoutError"))) throw error;
          throw new NativeSandboxSetupFailure("Trusted sandbox backend probe failed.");
        }
        signal.throwIfAborted();
        if (!availability.available) throw new NativeSandboxUnavailable(availability.reason ?? "Trusted sandbox backend reports unavailable.");
        const result = await options.backend.run(request, { ...execution, signal });
        if (!settledLiveCommandResults.has(result)) signal.throwIfAborted();
        return result;
      } catch (error) {
        if (!(error instanceof AdmittedLiveCommandError)) signal.throwIfAborted();
        if (error instanceof Error && (error.name === "AbortError" || error.name === "TimeoutError")) throw error;
        if (error instanceof NativeSandboxRestriction) {
          restriction = error;
          cause = { kind: "verified-restriction", detail: error.restriction.evidence };
        } else if (error instanceof NativeSandboxUnavailable) {
          cause = { kind: "backend-unavailable", detail: `${boundedUtf8(Buffer.from(error.message), 2048).text} ${guidanceFor(error.message)}` };
        } else if (error instanceof NativeSandboxSetupFailure) {
          cause = { kind: "backend-setup-failed", detail: boundedUtf8(Buffer.from(error.message), 2048).text };
        } else if (options.prohibitRetry?.(request) && (error instanceof WorkspaceError || error instanceof ContractError || error instanceof AdmittedLiveCommandError)) {
          cause = { kind: "command-failed-unverified", detail: boundedUtf8(Buffer.from(error.message), 2048).text };
        } else {
          cause = { kind: "command-failed-unverified", detail: "The authenticated backend attempt failed. No structured sandbox cause was provided; an exception is not violation evidence." };
        }
        failed = { exitCode: 126, stdout: "", stderr: cause.detail, termination: "exited", truncated: false };
      }
      if (!restriction || operation.toolId !== "bash" || options.prohibitRetry?.(request)) return failed;
      // Stale/revoked/aborted attempts produce no valid retry id, even after actual partial effects.
      await revalidate();
      const id = await options.authority.report({
        operation, command: request.command, cwd: request.cwd, signal, revalidate, narrowAvailable: !!options.narrow,
        request: { requestId: request.id, agentId: request.agentId, policyRevision: proof.policyRevision,
          operationFingerprint: fingerprintJson(operation), cause,
          restriction: restriction.restriction,
          requested: restriction.requested },
        async execute(decision, validateOnce, retrySignal) {
          if (decision.kind !== "allow-once" || !options.narrow) throw new ContractError("Narrow retry backend unavailable; no host fallback.");
          const result = await options.narrow(request, execution, decision, validateOnce, retrySignal);
          return { text: result.stdout + result.stderr, details: { exitCode: result.exitCode, termination: result.termination, truncated: result.truncated }, isError: result.exitCode !== 0 || result.termination !== "exited" };
        },
      });
      const output = boundedUtf8(Buffer.from(failed.stdout + failed.stderr), request.maxOutputBytes);
      const result = { ...failed, stdout: output.text, stderr: `\n[Sandbox] ${retryCauseLabel(cause)}. Blocked bash invocation ${id}. To ask the root user, repeat the exact bash command and options with sandboxApproval: { blockedInvocationId, reason }. No user prompt or retry has executed.`, truncated: failed.truncated || output.truncated };
      blockedResults.set(result, Object.freeze({ kind: "verified-restriction", blockedInvocationId: id }));
      return result;
    },
    async cancelFor(agentId) {
      agents.get(agentId)?.abort(); agents.delete(agentId);
      await options.backend.cancelFor(agentId);
    },
  };
  attachCommandEscalationAuthority(backend, options.authority);
  return backend;
}
