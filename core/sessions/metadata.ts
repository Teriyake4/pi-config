import { isAbsolute, resolve } from "node:path";
import { ContractError } from "../errors.ts";
import type { EventChannel } from "../events.ts";
import { fingerprintJson } from "../policy/bindings.ts";
import type { HarnessEvents } from "../runtime/index.ts";
import { openAtomicJsonStore } from "../store/atomic-json.ts";
import type { TransactionalStore } from "../store/index.ts";
import type { JsonObject, JsonValue } from "../types.ts";

export interface MetadataOptions {
  /** Shared broker-owned JSON document; this factory never closes an injected store. */
  readonly store?: TransactionalStore<JsonObject>;
  readonly projectDirectory?: string;
  readonly privateStoreDirectory?: string;
}
export interface BackendEvents {
  readonly events?: EventChannel<HarnessEvents>;
  readonly onObserverError?: (error: unknown) => void;
}

export function emit<K extends keyof HarnessEvents>(options: BackendEvents, type: K, event: HarnessEvents[K]): void {
  for (const error of options.events?.publish(type, structuredClone(event)) ?? []) {
    try { options.onObserverError?.(error); } catch { /* Observers cannot roll back committed metadata. */ }
  }
}
export function json<T>(value: T): JsonValue {
  fingerprintJson(value);
  return structuredClone(value) as JsonValue;
}
export function namespace<T>(document: JsonObject, key: string, initial: () => T, validate: (value: unknown) => void): T {
  if (document[key] === undefined) document[key] = json(initial());
  validate(document[key]);
  return document[key] as T;
}
export function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
export function nonempty(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

/** The host opens one backend per broker; workers use authenticated broker calls, not this store. */
export async function openMetadataStore(options: MetadataOptions): Promise<TransactionalStore<JsonObject>> {
  if (options.store) return options.store;
  if (!options.projectDirectory || !isAbsolute(options.projectDirectory)) throw new ContractError("An injected store or absolute projectDirectory is required.");
  return openAtomicJsonStore<JsonObject>({
    projectDirectory: options.projectDirectory,
    directory: resolve(options.projectDirectory, options.privateStoreDirectory ?? ".harness"),
    name: "session-policy.json",
    initialValue: {},
    validate(value) {
      if (!object(value)) throw new ContractError("Metadata must be a JSON object.");
      fingerprintJson(value);
    },
  });
}

/** Root policy, preferences and run state for a native session without a transcript. */
export function memoryMetadataStore(): TransactionalStore<JsonObject> {
  let revision = 0;
  let value: JsonObject = {};
  let closed = false;
  let tail: Promise<unknown> = Promise.resolve();
  const snapshot = () => ({ schemaVersion: 1 as const, revision, value: structuredClone(value) });
  return {
    async read() { if (closed) throw new Error("Metadata store closed."); return snapshot(); },
    transaction(update) {
      const job = tail.then(async () => {
        if (closed) throw new Error("Metadata store closed.");
        const draft = structuredClone(value);
        const result = await update(draft);
        fingerprintJson(draft);
        value = structuredClone(draft);
        revision++;
        return { result, snapshot: snapshot() };
      });
      tail = job.catch(() => {});
      return job;
    },
    async close() { closed = true; await tail; value = {}; },
  };
}
