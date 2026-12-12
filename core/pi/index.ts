import type { CreateAgentSessionOptions, ExtensionAPI, ExtensionFactory, InlineExtension } from "@earendil-works/pi-coding-agent";
import { FeaturePendingError } from "../errors.ts";
import { getNativeCoordinator } from "./native-coordinator.ts";
import type { NativeRegistration } from "./native-coordinator.ts";
export { configureNativeServices, getNativeCoordinator } from "./native-coordinator.ts";
export type { NativeFeatureAccess, NativeLifecycle, NativeRegistration } from "./native-coordinator.ts";
import type { HarnessRuntime } from "../runtime/index.ts";
import type { ManagedScope } from "../sessions/index.ts";
import type { HarnessSubagentRegistrar, SubagentToolGuard } from "../tools/index.ts";

/** Dependency pin; runtime compatibility is an exact reviewed allowlist. */
export const PI_VERSION = "1.4.0" as const;
export const SUPPORTED_PI_VERSIONS: readonly string[] = Object.freeze([PI_VERSION, "1.6.0"]);
export function isSupportedPiVersion(version: unknown): version is string {
  return typeof version === "string" && SUPPORTED_PI_VERSIONS.includes(version);
}
export const EXTENSION_IDS = [
  "edit-review", "sandbox", "tool-profiles", "subagents", "steering",
  "context-attachments",
] as const;
/** Repository-map remains available for explicit developer opt-in, not default discovery. */
export type ExtensionId = typeof EXTENSION_IDS[number] | "repository-map";
export type ManagedRegistration = (pi: ExtensionAPI, runtime: HarnessRuntime, wiring?: ManagedWiring) => void | Promise<void>;
/** Per-launch trusted wiring handed by the launcher only; never discoverable through Pi. */
export interface ManagedWiring {
  readonly subagentTools: SubagentToolGuard;
  /** Present only for the subagents feature; one-shot. */
  readonly claimSubagentRegistrar?: () => HarnessSubagentRegistrar;
}

export interface ManagedExtension extends ExtensionFactory {
  readonly id: ExtensionId;
  readonly implementation: "ready" | "pending";
  /** Trusted launcher API, not a runtime lookup available through ordinary Pi discovery. */
  forManagedStartup(runtime: HarnessRuntime, wiring?: ManagedWiring): ExtensionFactory;
}

export function defineManagedExtension(id: ExtensionId, register: ManagedRegistration, native?: NativeRegistration): ManagedExtension {
  return makeExtension(id, "ready", register, native);
}

export function definePendingExtension(id: ExtensionId): ManagedExtension {
  return makeExtension(id, "pending", () => { throw new FeaturePendingError(id); });
}

function makeExtension(id: ExtensionId, implementation: ManagedExtension["implementation"], register: ManagedRegistration, native?: NativeRegistration): ManagedExtension {
  const discovered: ExtensionFactory = (pi) => { getNativeCoordinator(pi).register(id, pi, native); };
  return Object.freeze(Object.assign(discovered, {
    id,
    implementation,
    forManagedStartup: (runtime: HarnessRuntime, wiring?: ManagedWiring): ExtensionFactory => (pi) => register(pi, runtime, wiring),
  }));
}

/** These are harness invariants, NOT field names in Pi's SDK. The host must enforce all of them. */
export interface PiStartupPolicy {
  readonly resourceDiscovery: "disabled";
  readonly resources: "explicit-policy-readable-only";
  readonly hostShell: "forbidden";
  readonly indirectTools: "disabled-until-policy-backed";
  readonly restoredContext: "policy-filtered-before-model";
  readonly nativeFileAttachments: "disabled-or-intercepted-before-read";
}

export interface ManagedPiStart {
  readonly mode: "interactive" | "rpc";
  readonly scope: ManagedScope;
  readonly runtime: HarnessRuntime;
  readonly extensions: readonly InlineExtension[];
  /** Reserved subagent-name guard for this launch (absent: reserved names are never authorized). */
  readonly subagentTools?: SubagentToolGuard;
  /** Actual reviewed Pi SDK options. Visibility is not execution authorization. */
  readonly nativeOptions: Pick<CreateAgentSessionOptions, "noTools" | "tools"> & {
    readonly noTools: "all";
    readonly tools: [];
  };
  readonly startupPolicy: PiStartupPolicy;
}

export interface PiHostSession {
  wait(): Promise<void>;
  close(): Promise<void>;
}

/** Port only. A real implementation must fail startup if any invariant/extension load fails. */
export interface PiHostAdapter {
  readonly version: string;
  start(request: ManagedPiStart): Promise<PiHostSession>;
}

// Re-export actual SDK types for feature agents. There are no ambient Pi declarations here.
export type {
  AgentSessionEvent, CreateAgentSessionOptions, ExtensionAPI, ExtensionCommandContext,
  ExtensionContext, ExtensionFactory, InlineExtension, InputEvent, InputEventResult,
  ResourceLoader, RpcCommand, RpcResponse, ToolDefinition,
} from "@earendil-works/pi-coding-agent";
