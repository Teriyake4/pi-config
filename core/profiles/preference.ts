import type { TransactionalStore } from "../store/index.ts";
import type { JsonObject } from "../types.ts";

export interface NativeProfilePending {
  queuedId?: string;
  refresh?: true;
  blocked?: string;
  /** The active Ask is the original read-only default, not the configured catalog entry. */
  fallbackAsk?: true;
}

function object(value: unknown): value is JsonObject {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

/** Shares the protected project metadata transaction with other native session state. */
export function nativeProfilePreferences(store: TransactionalStore<JsonObject>, chatId: string) {
  const key = `chat:${chatId}`;
  function section(document: JsonObject): JsonObject {
    const value = document.nativeProfiles ?? {};
    if (!object(value) || (value.last !== undefined && (typeof value.last !== "string" || !value.last.trim()))) {
      throw new Error("Invalid native profile preferences.");
    }
    return value;
  }
  return {
    async last(): Promise<string | undefined> {
      return section((await store.read()).value).last as string | undefined;
    },
    async pending(): Promise<NativeProfilePending> {
      const value = section((await store.read()).value)[key] ?? {};
      if (!object(value) || (value.queuedId !== undefined && (typeof value.queuedId !== "string" || !value.queuedId.trim())) ||
          (value.refresh !== undefined && value.refresh !== true) || (value.blocked !== undefined && typeof value.blocked !== "string") ||
          (value.fallbackAsk !== undefined && value.fallbackAsk !== true)) {
        throw new Error("Invalid native chat profile state.");
      }
      return value as NativeProfilePending;
    },
    async save(pending: NativeProfilePending, explicitId?: string): Promise<void> {
      await store.transaction(document => {
        const value = section(document);
        if (explicitId !== undefined) value.last = explicitId;
        if (Object.keys(pending).length) value[key] = { ...pending };
        else delete value[key];
        document.nativeProfiles = value;
      });
    },
  };
}
