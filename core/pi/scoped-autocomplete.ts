import type { ExtensionContext } from "./index.ts";

type Provider = ReturnType<Parameters<ExtensionContext["ui"]["addAutocompleteProvider"]>[0]>;

/**
 * Optional composition contract between independently loaded autocomplete wrappers.
 *
 * A wrapper may advertise a **local-only** port under this registry symbol (`Symbol.for`, so it
 * matches across separate Jiti module graphs). The port contributes only that feature's own
 * suggestions and applies only its own items: it must never call the provider it wrapped, the
 * stock provider, or any filesystem/path completion. A consumer that refuses to fall through to
 * its base (e.g. context attachments) may consult this port, and never `getSuggestions` itself.
 */
export const SCOPED_AUTOCOMPLETE = Symbol.for("pi-config.scoped-autocomplete.v1");

export type ScopedAutocompletePort = Pick<Provider, "getSuggestions" | "applyCompletion">;

/**
 * Opt-in marker: a provider whose bare-`@` rows (e.g. attachment files/categories) should stay
 * ahead of an outer wrapper's own items. Absent: outer wrappers keep their default order.
 */
export const BARE_AT_FIRST = Symbol.for("pi-config.bare-at-first.v1");
export function markBareAtFirst<T extends object>(provider: T): T {
  Object.defineProperty(provider, BARE_AT_FIRST, { value: true, enumerable: false });
  return provider;
}
export function prefersBareAtFirst(provider: unknown): boolean {
  return !!provider && typeof provider === "object" && (provider as Record<symbol, unknown>)[BARE_AT_FIRST] === true;
}

/**
 * Row-level marker for typed category rows (`@fet` → Fetch). Merging wrappers move only marked
 * rows ahead of their own items (stable); every other row keeps its default order.
 */
export const LEADING_ROW = Symbol.for("pi-config.leading-row.v1");
export function markLeadingRow<T extends object>(item: T): T {
  Object.defineProperty(item, LEADING_ROW, { value: true, enumerable: false });
  return item;
}
export function isLeadingRow(item: unknown): boolean {
  return !!item && typeof item === "object" && (item as Record<symbol, unknown>)[LEADING_ROW] === true;
}
/** Stable merge: marked leading rows from either list first, then `first`, then `second`. */
export function mergeWithLeadingRows<T>(first: readonly T[], second: readonly T[]): T[] {
  const all = [...first, ...second];
  return [...all.filter(isLeadingRow), ...all.filter((item) => !isLeadingRow(item))];
}

/** Attach a local-only port to a wrapper provider. */
export function withScopedAutocomplete<T extends object>(provider: T, port: ScopedAutocompletePort): T {
  Object.defineProperty(provider, SCOPED_AUTOCOMPLETE, { value: Object.freeze({ ...port }), enumerable: false });
  return provider;
}

/** The explicit local-only port advertised by `provider`, if any. Never returns the provider itself. */
export function scopedAutocomplete(provider: unknown): ScopedAutocompletePort | undefined {
  if (!provider || typeof provider !== "object") return undefined;
  const port = (provider as Record<symbol, unknown>)[SCOPED_AUTOCOMPLETE] as Partial<ScopedAutocompletePort> | undefined;
  return port && typeof port.getSuggestions === "function" && typeof port.applyCompletion === "function" ? port as ScopedAutocompletePort : undefined;
}
