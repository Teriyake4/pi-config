import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open, rename, unlink } from "node:fs/promises";
import { isAbsolute, join, parse, resolve, sep } from "node:path";
import type { BlobReference } from "../types.ts";

export interface AttachmentPersistence {
  load(): Promise<unknown>;
  save(value: unknown): Promise<void>;
  close?(): Promise<void>;
}
export interface AttachmentBlobs {
  put(text: string): Promise<BlobReference>;
  get(reference: BlobReference): Promise<string>;
}
export function blobReference(text: string): BlobReference {
  const sha256 = createHash("sha256").update(text).digest("hex");
  return { id: sha256, sha256, sizeBytes: Buffer.byteLength(text) };
}
export function verifyBlob(reference: BlobReference, text: string): void {
  const actual = blobReference(text);
  if (reference.id !== actual.id || reference.sha256 !== actual.sha256 || reference.sizeBytes !== actual.sizeBytes) {
    throw new Error("Attachment blob integrity failure");
  }
}

/** One broker owns this directory. A leftover lock requires explicit operator recovery. */
export async function openPrivateAttachmentStorage(directory: string): Promise<{
  persistence: AttachmentPersistence; blobs: AttachmentBlobs;
}> {
  if (!isAbsolute(directory)) throw new Error("privateStoreDirectory must be absolute");
  const root = resolve(directory);
  async function secureDirectories(path: string, createFrom: string): Promise<void> {
    const parsed = parse(path);
    let current = parsed.root;
    for (const part of path.slice(parsed.root.length).split(sep).filter(Boolean)) {
      current = join(current, part);
      const owned = current === createFrom || current.startsWith(createFrom + sep);
      if (owned) await mkdir(current, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "EEXIST") throw error;
      });
      const stat = await lstat(current);
      if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error("Unsafe attachment directory");
      if (owned && (stat.mode & 0o077) !== 0) throw new Error("Attachment directory must be private (0700)");
    }
  }
  await secureDirectories(root, root);
  const home = join(root, "context-attachments");
  const blobDirectory = join(home, "blobs");
  await secureDirectories(blobDirectory, root);
  let closed = false;
  const lockPath = join(home, "owner.lock");
  const lock = await open(lockPath, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  await lock.writeFile(JSON.stringify({ pid: process.pid }));
  await lock.sync();
  await lock.close();
  async function check(): Promise<void> {
    if (closed) throw new Error("Attachment storage is closed");
    await secureDirectories(blobDirectory, root);
  }
  async function read(path: string): Promise<string> {
    await check();
    const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      const stat = await handle.stat();
      if (!stat.isFile() || stat.nlink !== 1 || (stat.mode & 0o077) !== 0) throw new Error("Unsafe attachment file");
      return await handle.readFile("utf8");
    } finally { await handle.close(); }
  }
  async function atomic(path: string, text: string): Promise<void> {
    await check();
    const temporary = join(home, `.write-${randomUUID()}`);
    const handle = await open(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    try {
      await handle.writeFile(text);
      await handle.sync();
    } finally { await handle.close(); }
    try {
      await rename(temporary, path);
      const parent = await open(parse(path).dir, constants.O_RDONLY | constants.O_NOFOLLOW);
      try { await parent.sync(); } finally { await parent.close(); }
    } finally {
      await unlink(temporary).catch((error: NodeJS.ErrnoException) => { if (error.code !== "ENOENT") throw error; });
    }
  }
  const statePath = join(home, "metadata.json");
  return {
    persistence: {
      async load() {
        try { return JSON.parse(await read(statePath)) as unknown; }
        catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined; throw error; }
      },
      async save(value) { await atomic(statePath, JSON.stringify(value)); },
      async close() {
        if (closed) return;
        await check();
        await unlink(lockPath);
        closed = true;
      },
    },
    blobs: {
      async put(text) {
        const reference = blobReference(text);
        await atomic(join(blobDirectory, reference.id), text);
        return reference;
      },
      async get(reference) {
        if (!/^[a-f0-9]{64}$/.test(reference.id) || reference.id !== reference.sha256) throw new Error("Invalid attachment blob ID");
        const text = await read(join(blobDirectory, reference.id));
        verifyBlob(reference, text);
        return text;
      },
    },
  };
}
