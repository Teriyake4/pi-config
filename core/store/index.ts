import type { JsonValue } from "../types.ts";

export { openAtomicJsonStore } from "./atomic-json.ts";
export type { AtomicJsonStore, AtomicJsonStoreOptions } from "./atomic-json.ts";
export { openBlobStore } from "./blobs.ts";
export type { BlobStore, BlobStoreOptions } from "./blobs.ts";

export interface StoreSnapshot<T extends JsonValue> {
  readonly schemaVersion: 1;
  readonly revision: number;
  readonly value: T;
}

/** Metadata only. Large content is referenced through BlobReference, not embedded transcripts. */
export interface TransactionalStore<T extends JsonValue> {
  read(): Promise<StoreSnapshot<T>>;
  transaction<R>(update: (draft: T) => R | Promise<R>): Promise<{ result: R; snapshot: StoreSnapshot<T> }>;
  close(): Promise<void>;
}

export interface PrivateStoreConfiguration {
  readonly projectDirectory: string;
  /** Absolute, private directory; default resolution is projectDirectory/.harness. */
  readonly directory: string;
  readonly schemaVersion: 1;
}
