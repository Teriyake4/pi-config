import type { HarnessRuntime } from "../../core/runtime/index.ts";
import { ContractError } from "../../core/errors.ts";
import type { NativeSandboxPorts } from "../../core/runtime/native-services.ts";

/** Per-action trusted lifetime port, safe across independent file-loader module graphs. */
export function requireNativeSandbox(runtime: HarnessRuntime): NativeSandboxPorts {
  const native = runtime.native;
  const sandbox = native?.sandbox;
  if (!native || native.apiVersion !== 1 || native.rootAgentId !== runtime.scope.rootAgentId || !native.signal || native.signal.aborted ||
      !sandbox || typeof sandbox.bindRoot !== "function" || typeof sandbox.assertRouteAllowed !== "function") {
    throw new ContractError("Native sandbox lifetime ports unavailable or expired; no legacy authority fallback is permitted.");
  }
  return sandbox;
}
