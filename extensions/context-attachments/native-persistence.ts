import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open } from "node:fs/promises";
import { isAbsolute } from "node:path";

export interface NativePersistenceOptions {
  /** Captured from the original trusted native binding, never from attachment metadata. */
  readonly file: string | undefined;
  readonly sessionId: string;
  readonly authorize: () => void | Promise<void>;
  readonly maxBytes?: number;
  readonly maxEntries?: number;
  /**
   * Entry IDs whose fingerprints the caller will compare. Absent: every entry is hashed. Every
   * line is still parsed and validated (header, shape, duplicate IDs) either way.
   */
  readonly ids?: ReadonlySet<string>;
}

/** Compare complete entries, not just an ID or a marker that could occur in another message. */
export function nativeEntryFingerprint(entry: unknown): string {
  const json = JSON.stringify(entry, (_key, value: unknown) => {
    if (value && typeof value === "object" && !Array.isArray(value)) {
      return Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b)));
    }
    return value;
  });
  if (json === undefined) throw new Error("Invalid native entry");
  return createHash("sha256").update(json).digest("hex");
}

/** A failed/partial/unbound read proves nothing. In-memory Pi entries are never a fallback.
 * Read-only: Pi owns flushing, rewriting and recovery of its native session file.
 */
export async function readNativePersistenceProof(options: NativePersistenceOptions): Promise<ReadonlyMap<string, string> | undefined> {
  const maxBytes = options.maxBytes ?? 32 * 1024 * 1024;
  const maxEntries = options.maxEntries ?? 100000;
  if (!options.file || !isAbsolute(options.file) || !options.sessionId ||
    !Number.isSafeInteger(maxBytes) || maxBytes < 1 || maxBytes > 32 * 1024 * 1024 ||
    !Number.isSafeInteger(maxEntries) || maxEntries < 1 || maxEntries > 100000) return undefined;
  try {
    await options.authorize();
    const handle = await open(options.file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const before = await handle.stat();
      if (!before.isFile() || before.size < 1 || before.size > maxBytes) return undefined;
      // A fixed bound also covers growth after stat; readFile() alone could grow unbounded.
      const buffer = Buffer.alloc(before.size + 1);
      let length = 0;
      while (length < buffer.length) {
        const { bytesRead } = await handle.read(buffer, length, buffer.length - length, null);
        if (!bytesRead) break;
        length += bytesRead;
      }
      const after = await handle.stat();
      if (length !== before.size || after.size !== before.size || after.mtimeMs !== before.mtimeMs || after.ctimeMs !== before.ctimeMs) return undefined;
      // Native append operations emit newline-terminated JSONL. An unfinished tail makes
      // this entire observation inconclusive, including otherwise parseable prefix entries.
      if (buffer[length - 1] !== 0x0a) return undefined;
      const text = new TextDecoder("utf-8", { fatal: true }).decode(buffer.subarray(0, length));
      const lines = text.slice(0, -1).split("\n");
      if (lines.length < 1 || lines.length > maxEntries + 1) return undefined;
      const header: unknown = JSON.parse(lines[0]!);
      if (!header || typeof header !== "object" || Array.isArray(header) ||
        (header as Record<string, unknown>).type !== "session" || (header as Record<string, unknown>).id !== options.sessionId) return undefined;
      const proof = new Map<string, string>();
      const seen = new Set<string>();
      for (const line of lines.slice(1)) {
        const entry: unknown = JSON.parse(line);
        if (!entry || typeof entry !== "object" || Array.isArray(entry)) return undefined;
        const record = entry as Record<string, unknown>;
        if (typeof record.id !== "string" || !record.id || typeof record.type !== "string" || record.type === "session" ||
          seen.has(record.id) || record.id === options.sessionId) return undefined;
        seen.add(record.id);
        if (!options.ids || options.ids.has(record.id)) proof.set(record.id, nativeEntryFingerprint(entry));
      }
      await options.authorize();
      const current = await lstat(options.file);
      if (!current.isFile() || current.ino !== before.ino || current.dev !== before.dev ||
        current.size !== after.size || current.mtimeMs !== after.mtimeMs || current.ctimeMs !== after.ctimeMs) return undefined;
      return proof;
    } finally { await handle.close(); }
  } catch { return undefined; }
}
