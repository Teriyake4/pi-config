import { createHash } from "node:crypto";
import { join } from "node:path";
import { nativeSafety } from "../../native/index.ts";
import { serializeJson } from "../store/atomic-json.ts";
import { atomicWriteFile, ensurePrivateDirectory, isCode, pinDirectory, readRegularFile, withFileLock } from "../store/files.ts";
import { reconcileAtomicIntents } from "../store/mutations.ts";
import type { BlobReference } from "../types.ts";

/** Keep the feature's raw JSON/hex-blob format, but use native reads, mutations and OS locks. */
export async function openManagedAttachmentStorage(projectDirectory: string, privateStoreDirectory: string) {
  const directory = await ensurePrivateDirectory(projectDirectory, join(privateStoreDirectory, "context-attachments"));
  const blobs = await ensurePrivateDirectory(projectDirectory, join(directory, "blobs"));
  const identity = pinDirectory(directory, undefined, true); nativeSafety().close(identity.fd);
  const blobIdentity = pinDirectory(blobs, undefined, true); nativeSafety().close(blobIdentity.fd);
  const lock = <T>(action: () => Promise<T>) => withFileLock(directory, "managed-storage.lock", action, { directoryIdentity: identity });
  await lock(() => reconcileAtomicIntents(directory, "metadata.json"));
  const metadata = join(directory, "metadata.json");
  let closed = false;
  let closing: Promise<void> | undefined;
  const pending = new Set<Promise<unknown>>();
  const track = <T>(action: () => Promise<T>): Promise<T> => {
    if (closed) return Promise.reject(new Error("Managed attachment storage is closed."));
    const result = action(); pending.add(result);
    void result.finally(() => pending.delete(result)).catch(() => {});
    return result;
  };
  const read = () => readRegularFile(metadata, Number.MAX_SAFE_INTEGER, { parentIdentity: identity, privateMode: true });
  const validate = (reference: BlobReference): void => {
    if (!/^[a-f0-9]{64}$/.test(reference.id) || reference.id !== reference.sha256 || !Number.isSafeInteger(reference.sizeBytes) || reference.sizeBytes < 0 || reference.sizeBytes > 128 * 1024 * 1024) throw new Error("Invalid attachment blob reference.");
  };
  const get = async (reference: BlobReference): Promise<string> => {
    validate(reference);
    const bytes = await readRegularFile(join(blobs, reference.id), reference.sizeBytes, { parentIdentity: blobIdentity, privateMode: true });
    if (bytes.length !== reference.sizeBytes || createHash("sha256").update(bytes).digest("hex") !== reference.sha256) throw new Error("Attachment blob integrity failure.");
    const text = bytes.toString("utf8");
    if (!Buffer.from(text).equals(bytes)) throw new Error("Attachment blob is not valid UTF-8.");
    return text;
  };
  return {
    persistence: {
      load: () => track(async (): Promise<unknown> => {
        try { return JSON.parse((await read()).toString("utf8")) as unknown; }
        catch (error) { if (isCode(error, "ENOENT")) return undefined; throw error; }
      }),
      save: (value: unknown) => track(async () => {
        const bytes = Buffer.from(serializeJson(value));
        await lock(async () => {
          let before: Buffer | undefined;
          try { before = await read(); } catch (error) { if (!isCode(error, "ENOENT")) throw error; }
          await atomicWriteFile(metadata, bytes, { rootIdentity: identity, expected: before ? { kind: "file", bytes: before, mode: 0o600 } : { kind: "absent" } });
        });
      }),
      close(): Promise<void> { closed = true; closing ??= Promise.allSettled([...pending]).then(() => {}); return closing; },
    },
    blobs: {
      get: (reference: BlobReference) => track(() => get(reference)),
      put: (text: string) => track(async (): Promise<BlobReference> => {
        const bytes = Buffer.from(text);
        const sha256 = createHash("sha256").update(bytes).digest("hex");
        const reference = { id: sha256, sha256, sizeBytes: bytes.length }; validate(reference);
        await lock(async () => {
          try { await get(reference); }
          catch (error) {
            if (!isCode(error, "ENOENT")) throw error;
            await atomicWriteFile(join(blobs, reference.id), bytes, { rootIdentity: blobIdentity, expected: { kind: "absent" } });
            await get(reference);
          }
        });
        return reference;
      }),
    },
  };
}
