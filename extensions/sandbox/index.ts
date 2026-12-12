import { registerNativeSandbox } from "./native-registration.ts";
import { attachEscalationAuthority, commandEscalationAuthority } from "./escalation.ts";
import { defineManagedExtension } from "../../core/pi/index.ts";
import { registerSandboxExtension } from "./pi-adapter.ts";
import { PolicyToolRegistry } from "./registry.ts";
import type { PolicyToolRegistryOptions } from "./registry.ts";
import { registerSandboxTools } from "./tools.ts";
import type { SandboxToolsOptions } from "./tools.ts";

export { ContainerCommandBackend, SandboxUnavailableError } from "./container-backend.ts";
export type { ContainerCommandBackendOptions, CommandExecutionOptions } from "./container-backend.ts";
export { PolicyToolRegistry } from "./registry.ts";
export type { PolicyToolRegistryOptions } from "./registry.ts";
export { createSandboxTools, registerSandboxTools, SANDBOX_TOOL_IDS } from "./tools.ts";
export type { SandboxToolsOptions } from "./tools.ts";
export { bindPolicyToolToPi, registerSandboxExtension, SANDBOX_TOOL_SCHEMAS } from "./pi-adapter.ts";

/** Composition helper: the services exist before any managed extension is loaded. */
export function createSandboxToolRegistry(options: SandboxToolsOptions & Pick<PolicyToolRegistryOptions, "requestId">): PolicyToolRegistry {
  const registry = new PolicyToolRegistry(options);
  registerSandboxTools(registry, options);
  const authority = commandEscalationAuthority(options.commands);
  if (authority) attachEscalationAuthority(registry, authority);
  return registry;
}

export { createNativeSandboxToolRegistry } from "../../core/runtime/native-sandbox.ts";
export { createNativeRetryBackend, NativeSandboxRestriction, NativeSandboxUnavailable, NativeSandboxSetupFailure, nativeScopedRetry } from "./native-command-backend.ts";
export type { NativeRetryBackendOptions } from "./native-command-backend.ts";
export { UnsandboxedOnceExecutor } from "./escalation-executor.ts";
export { EscalationAuthority, attachEscalationAuthority } from "./escalation.ts";
export type { BlockedInvocationHolder, NativeAttemptRetry, RetryCause, RootRetryUI, RetryApprovalRequest } from "./escalation.ts";

export type { RetryProposal, RetryScope } from "./escalation-scope.ts";

export default defineManagedExtension("sandbox", registerSandboxExtension, registerNativeSandbox);
