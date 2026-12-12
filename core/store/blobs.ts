import { createHash } from "node:crypto";
import { join } from "node:path";
import { nativeSafety, type NativeEntry } from "../../native/index.ts";
import type { BlobReference } from "../types.ts";
import { assertPrivatePin, AtomicMutationConflictError, atomicWriteFile, ensurePrivateDirectory, isCode, pinDirectory, readPinnedFile, StoreError } from "./files.ts";

export interface BlobStore {
  put(bytes: Uint8Array | string): Promise<BlobReference>;
  get(reference: BlobReference): Promise<Uint8Array>;
}

export interface BlobStoreOptions {
  readonly projectDirectory: string;
  readonly directory: string;
  readonly maxBytes?: number;
}

function existingBlob(fd: number, leaf: string, size: number): boolean {
  for (let attempt = 0; ; attempt++) {
    let entry: NativeEntry;
    try { entry = nativeSafety().inspect(fd, leaf, false, 0); }
    catch (error) { if (attempt < 3 && isCode(error, "ESTALE")) continue; throw error; }
    if (entry.kind === "absent") return false;
    if (entry.kind !== "file") throw new StoreError(`Unsafe regular file: ${leaf}`);
    if ((entry.mode! & 0o077) !== 0 || entry.uid !== process.getuid?.()) throw new StoreError(`File permissions/owner are not private: ${leaf}`);
    if (entry.size !== size) throw new StoreError("Blob failed content-address verification.");
    return true;
  }
}

export async function openBlobStore(options: BlobStoreOptions): Promise<BlobStore> {
  const directory = await ensurePrivateDirectory(options.projectDirectory, options.directory);
  const native = nativeSafety();
  const identity = pinDirectory(directory, undefined, true);
  native.close(identity.fd);
  const maximum = options.maxBytes ?? 128 * 1024 * 1024;
  const digest = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex");
  const validate = (reference: BlobReference): void => {
    if (!/^[a-f0-9]{64}$/.test(reference.sha256) || reference.id !== `sha256:${reference.sha256}` ||
        !Number.isSafeInteger(reference.sizeBytes) || reference.sizeBytes < 0 || reference.sizeBytes > maximum) {
      throw new StoreError("Invalid blob reference.");
    }
  };
  const get = async (reference: BlobReference): Promise<Uint8Array> => {
    validate(reference);
    const root = pinDirectory(directory, identity, true);
    try {
      const parent = native.pinAt(root.fd, reference.sha256.slice(0, 2), false);
      try {
        assertPrivatePin(parent);
        const { bytes } = readPinnedFile(parent.fd, reference.sha256.slice(2), maximum, true);
        if (bytes.length !== reference.sizeBytes || digest(bytes) !== reference.sha256) throw new StoreError("Blob failed content-address verification.");
        return bytes;
      } finally { native.close(parent.fd); }
    } finally { native.close(root.fd); }
  };
  return {
    get,
    async put(input) {
      const bytes = typeof input === "string" ? Buffer.from(input, "utf8") : Buffer.from(input);
      if (bytes.length > maximum) throw new StoreError("Blob exceeds configured limit.");
      const sha256 = digest(bytes);
      const reference: BlobReference = { id: `sha256:${sha256}`, sha256, sizeBytes: bytes.length };
      const root = pinDirectory(directory, identity, true);
      let parent;
      let exists = false;
      try {
        parent = native.pinAt(root.fd, sha256.slice(0, 2), true);
        assertPrivatePin(parent);
        // Metadata-only check through the pinned parent (no body read/hash). Content was
        // verified when written, and every get() still re-hashes. Wrong kind, non-private
        // mode/owner, or size mismatch fails closed exactly like the old get()-based check.
        exists = existingBlob(parent.fd, sha256.slice(2), bytes.length);
      } finally { native.close(root.fd); if (parent) native.close(parent.fd); }
      const path = join(directory, sha256.slice(0, 2), sha256.slice(2));
      if (!exists) {
        try { await atomicWriteFile(path, bytes, { rootIdentity: parent, expected: { kind: "absent" } }); }
        catch (error) { if (!isCode(error, "EEXIST") && !(error instanceof AtomicMutationConflictError)) throw error; }
        await get(reference);
      }
      return reference;
    },
  };
}
