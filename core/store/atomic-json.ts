import { join } from "node:path";
import { nativeSafety } from "../../native/index.ts";
import type { JsonValue } from "../types.ts";
import type { StoreSnapshot, TransactionalStore } from "./index.ts";
import { atomicWriteFile, ensurePrivateDirectory, isCode, pinDirectory, readRegularFile, StoreError, withFileLock } from "./files.ts";
import { reconcileAtomicIntents, type MutationAdmission } from "./mutations.ts";

export interface AtomicJsonStoreOptions<T extends JsonValue> {
  readonly projectDirectory: string;
  readonly directory: string;
  readonly name?: string;
  readonly initialValue: T;
  readonly validate?: (value: unknown) => void;
  readonly lockTimeoutMs?: number;
  readonly fault?: (point: "before-rename" | "after-rename") => Promise<void>;
  /** Controlled crash-test checkpoint after exchange, before verification/receipt. */
  readonly afterMutation?: () => Promise<void>;
}

export interface AtomicJsonStore<T extends JsonValue> extends TransactionalStore<T> {
  readonly directory: string;
  readonly path: string;
  transaction<R>(update: (draft: T) => R | Promise<R>, signal?: AbortSignal, admitExchange?: MutationAdmission): Promise<{ result: R; snapshot: StoreSnapshot<T> }>;
}

export function serializeJson(value: unknown): string {
  const ancestors = new Set<object>();
  const validate = (item: unknown): void => {
    if (item === null || typeof item === "string" || typeof item === "boolean" || (typeof item === "number" && Number.isFinite(item))) return;
    if (typeof item !== "object" || item === null) throw new StoreError("Store values must be finite JSON data.");
    if (ancestors.has(item)) throw new StoreError("Store values cannot contain cycles.");
    if ((!Array.isArray(item) && Object.getPrototypeOf(item) !== Object.prototype && Object.getPrototypeOf(item) !== null) || Object.getOwnPropertySymbols(item).length) throw new StoreError("Store values must be plain JSON data.");
    ancestors.add(item);
    for (const nested of Array.isArray(item) ? Array.from(item) : Object.values(item)) validate(nested);
    ancestors.delete(item);
  };
  validate(value);
  return JSON.stringify(value);
}

export async function openAtomicJsonStore<T extends JsonValue>(options: AtomicJsonStoreOptions<T>): Promise<AtomicJsonStore<T>> {
  const directory = await ensurePrivateDirectory(options.projectDirectory, options.directory);
  const name = options.name ?? "metadata.json";
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]*\.json$/.test(name)) throw new StoreError("Unsafe store filename.");
  const path = join(directory, name);
  const identity = pinDirectory(directory, undefined, true);
  nativeSafety().close(identity.fd);
  let closing = false;
  const inFlight = new Set<Promise<unknown>>();
  const read = async (): Promise<StoreSnapshot<T>> => {
    let snapshot: StoreSnapshot<T>;
    const bytes = await readRegularFile(path, Number.MAX_SAFE_INTEGER, { parentIdentity: identity, privateMode: true });
    try { snapshot = JSON.parse(bytes.toString("utf8")) as StoreSnapshot<T>; }
    catch (error) { throw new StoreError(`Cannot read JSON store: ${path}`, { cause: error }); }
    if (snapshot === null || snapshot.schemaVersion !== 1 || !Number.isSafeInteger(snapshot.revision) || snapshot.revision < 0 || !("value" in snapshot)) {
      throw new StoreError(`Invalid store envelope: ${path}`);
    }
    options.validate?.(snapshot.value);
    serializeJson(snapshot.value);
    return snapshot;
  };
  const lock = <R>(action: () => Promise<R>, signal?: AbortSignal): Promise<R> => withFileLock(directory, `${name}.lock`, action, {
    directoryIdentity: identity, ...(signal ? { signal } : {}),
    ...(options.lockTimeoutMs === undefined ? {} : { timeoutMs: options.lockTimeoutMs }),
  });
  await lock(async () => {
    await reconcileAtomicIntents(directory, name);
    try { await read(); } catch (error) {
      if (!isCode(error, "ENOENT")) throw error;
      options.validate?.(options.initialValue);
      await atomicWriteFile(path, Buffer.from(serializeJson({ schemaVersion: 1, revision: 0, value: options.initialValue })), { rootIdentity: identity });
    }
  });
  const track = <R>(action: () => Promise<R>): Promise<R> => {
    if (closing) return Promise.reject(new StoreError("Store is closed."));
    const promise = action();
    inFlight.add(promise);
    void promise.finally(() => inFlight.delete(promise)).catch(() => {});
    return promise;
  };
  let closePromise: Promise<void> | undefined;
  return {
    directory, path,
    read: () => track(read),
    transaction: (update, signal, admitExchange) => track(() => lock(async () => {
      const previous = await read();
      const draft = structuredClone(previous.value);
      const result = await update(draft);
      options.validate?.(draft);
      if (previous.revision >= Number.MAX_SAFE_INTEGER) throw new StoreError("Store revision exhausted.");
      const snapshot: StoreSnapshot<T> = { schemaVersion: 1, revision: previous.revision + 1, value: draft };
      const encoded = Buffer.from(serializeJson(snapshot));
      await atomicWriteFile(path, encoded, { rootIdentity: identity, expected: { kind: "file", bytes: Buffer.from(serializeJson(previous)), mode: 0o600 },
        ...(options.fault ? { fault: options.fault } : {}), ...(options.afterMutation ? { afterMutation: options.afterMutation } : {}),
        ...(signal ? { signal } : {}), ...(admitExchange ? { admitExchange } : {}) });
      return { result, snapshot: JSON.parse(encoded.toString("utf8")) as StoreSnapshot<T> };
    }, signal)),
    close() {
      closing = true;
      closePromise ??= Promise.allSettled([...inFlight]).then(() => {});
      return closePromise;
    },
  };
}
