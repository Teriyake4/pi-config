import { defineManagedExtension } from "../../core/pi/index.ts";
import type { ManagedExtension } from "../../core/pi/index.ts";
import { registerManagedProfiles } from "../../core/pi/profile-registration.ts";
import type { HarnessRuntime } from "../../core/runtime/index.ts";
import { ToolProfilesController } from "./controller.ts";
import type { ToolProfilesPorts } from "./controller.ts";
import { registerNativeProfiles } from "./native.ts";

export { ToolProfilesController, requireBackendPorts } from "./controller.ts";
export { registerNativeProfiles } from "./native.ts";
export type { NativeProfilesOptions, NativeProfileChoice, NativeProfilesRequest } from "./native.ts";
export { NATIVE_PROFILES_REQUEST, NATIVE_PROFILES_CHANGED } from "./native.ts";
export type { ActiveProfile, ToolProfilesControllerOptions, ToolProfilesPorts } from "./controller.ts";
export { ProfileStore } from "./store.ts";
export type { ProfileStoreOptions } from "./store.ts";
export { BUILTIN_IDS, builtinProfiles, ProfileValidationError, validateProfile, validateCustomProfiles } from "./schema.ts";
export type { ProfileDraft, ProfileValidationContext } from "./schema.ts";

export interface ToolProfilesExtensionOptions {
  readonly portsFor?: (runtime: HarnessRuntime) => ToolProfilesPorts;
}

export function createToolProfilesExtension(options: ToolProfilesExtensionOptions = {}): ManagedExtension {
  return defineManagedExtension("tool-profiles", (pi, runtime) => {
    registerManagedProfiles(pi, runtime, new ToolProfilesController({ runtime,
      ...(options.portsFor ? { ports: options.portsFor(runtime) } : {}),
    }));
  }, (pi, native) => { registerNativeProfiles(pi, native, options); });
}

export default createToolProfilesExtension();
