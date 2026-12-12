// Shared execution backend; does not load sandbox feature registration.
import { createNativeSandboxTools } from "../execution/native-tools.ts";
import { attachEscalationAuthority, commandEscalationAuthority } from "../execution/escalation.ts";
import type { EscalationAuthority } from "../execution/escalation.ts";
import { PolicyToolRegistry } from "../execution/registry.ts";
import type { PolicyToolRegistryOptions } from "../execution/registry.ts";
import type { SandboxToolsOptions } from "../execution/tools.ts";

export function createNativeSandboxToolRegistry(options: SandboxToolsOptions & Pick<PolicyToolRegistryOptions, "requestId"> & { readonly escalation?: EscalationAuthority }): PolicyToolRegistry {
  const registry = new PolicyToolRegistry(options);
  for (const tool of createNativeSandboxTools(options)) registry.register(tool);
  const authority = options.escalation ?? commandEscalationAuthority(options.commands);
  if (authority) attachEscalationAuthority(registry, authority);
  return registry;
}
