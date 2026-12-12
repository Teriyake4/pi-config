import type { ExtensionAPI } from "../../core/pi/index.ts";
import type { NativeFeatureAccess } from "../../core/pi/native-coordinator.ts";
import { registerNativeSandboxAliases } from "../../core/pi/native-tools.ts";
import { requireNativeSandbox } from "./native-access.ts";
import { createRootRetryUI } from "./escalation-ui.ts";

export function registerNativeSandbox(pi: ExtensionAPI, native: NativeFeatureAccess): void {
  native.onLifecycle({ ready(runtime, host) {
    if (runtime.scope.agentId !== runtime.scope.rootAgentId) throw new Error("Only the native root may bind sandbox user approval UI.");
    return requireNativeSandbox(runtime).bindRoot(createRootRetryUI(host.context), host.signal);
  } });
  registerNativeSandboxAliases(pi, native);
}

