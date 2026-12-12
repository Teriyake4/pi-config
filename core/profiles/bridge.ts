/** Feature-neutral event-bus contract between the tool-profiles native feature and hosts (ACP). */
export const NATIVE_PROFILES_REQUEST = "pi-config:tool-profiles:v1:request";
export const NATIVE_PROFILES_CHANGED = "pi-config:tool-profiles:v1:changed";

export interface NativeProfileChoice {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  readonly selected: boolean;
}

export type NativeProfilesFailure = { readonly error: string };
export interface NativeProfileSelection {
  readonly selectedId: string;
  readonly name: string;
  readonly queuedId?: string;
  readonly queuedName?: string;
  readonly blocked?: string;
}
export type NativeProfilesRequest =
  | { readonly type: "list"; readonly reply: (result: Omit<NativeProfileSelection, "name" | "queuedName"> & { readonly choices: readonly NativeProfileChoice[] } | NativeProfilesFailure) => void }
  | { readonly type: "set"; readonly id: string; readonly reply: (result: Omit<NativeProfileSelection, "blocked"> | NativeProfilesFailure) => void }
  | { readonly type: "subscribe"; readonly changed: (notice: { readonly reason: "changed" }) => void; readonly reply: (unsubscribe: () => void) => void };
