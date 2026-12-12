import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";


export class NativeSafetyUnavailableError extends Error {
  constructor(cause?: unknown) {
    super("Native filesystem safety is unavailable (missing build or unsupported kernel/filesystem). Run 'node native/build.mjs' with local Node headers/compiler. Filesystem reads, mutation and durable storage are blocked; no fallback is allowed.", { cause });
    this.name = "NativeSafetyUnavailableError";
  }
}
export interface DirectoryPin { readonly fd: number; readonly dev: string; readonly ino: string; readonly mode: number; readonly uid: number; readonly mtime: string; readonly ctime: string }
export interface NativeEntry {
  readonly kind: "absent" | "file" | "hardlink" | "directory" | "symlink" | "special";
  readonly dev?: string;
  readonly ino?: string;
  readonly mode?: number;
  readonly size?: number;
  readonly uid?: number;
  readonly gid?: number;
  readonly nlink?: number;
  readonly mtime?: string;
  readonly ctime?: string;
  readonly bytes?: Buffer;
}
export interface NativeSafety {
  readonly protocol: 7;
  pin(path: string): DirectoryPin;
  pinAt(fd: number, path: string, create: boolean): DirectoryPin;
  /** Restrictive only: tests a root-rule prefix against an exact target, including possible aliases of absent names. */
  aliasesPrefix(fd: number, path: string, prefix: string): boolean;
  close(fd: number): void;
  secure(fd: number): void;
  sync(fd: number): void;
  /** afterRead is a trusted synchronous regression checkpoint, omitted in production. */
  inspect(fd: number, leaf: string, body: boolean, maxBytes: number, afterRead?: () => void): NativeEntry;
  /** Only for targets whose metadata the caller is already authorized to disclose. */
  inspectWithSizeDiagnostics: NativeSafety["inspect"];
  create(fd: number, leaf: string, bytes: Buffer, mode: number): void;
  mutate(first: number, source: string, second: number, destination: string, exchange: boolean): void;
  lockOpen(fd: number, name: string): number;
  lockTry(fd: number, unlock: boolean): boolean;
  /** Reject before materializing more than maxEntries names. */
  list(fd: number, maxEntries?: number): string[];
  /** Clear a broker-pinned command scratch directory after process cleanup. Never follows links. */
  clearCommandScratch(fd: number): void;
  /** Unlink an empty directory in broker-private custody only, checking the name against its pinned fd. */
  removeEmptyDirectoryAt(parentFd: number, leaf: string, directoryFd: number): void;
  /** Hold an exact regular file or symlink inode without following links or reading content. */
  pinCleanupLeaf(parentFd: number, leaf: string): { readonly fd: number; readonly dev: string; readonly ino: string; readonly ctime: string };
  /** Unlink only in the private depot, after the broker has verified the custody transfer. */
  removeCleanupLeafAt(parentFd: number, leaf: string, entryFd: number): void;
}
function escapedLeaf(leaf: string): string {
  return JSON.stringify(leaf).replace(/[\p{Cc}\p{Cf}\u2028\u2029]/gu, (character) =>
    character.split("").map((unit) => `\\u${unit.charCodeAt(0).toString(16).padStart(4, "0")}`).join(""));
}

let loaded: NativeSafety | undefined;
export function nativeSafety(): NativeSafety {
  if (loaded) return loaded;
  if (process.platform !== "darwin" && process.platform !== "linux") throw new NativeSafetyUnavailableError();
  const path = fileURLToPath(new URL(`./.build/${process.platform}-${process.arch}/fs-safety.node`, import.meta.url));
  try {
    const candidate = createRequire(import.meta.url)(path) as Omit<NativeSafety, "inspectWithSizeDiagnostics"> & { inspectWithSizeDiagnostics?: NativeSafety["inspect"] };
    const names = ["pin", "pinAt", "aliasesPrefix", "close", "secure", "sync", "inspect", "create", "mutate", "lockOpen", "lockTry", "list", "clearCommandScratch", "removeEmptyDirectoryAt", "pinCleanupLeaf", "removeCleanupLeafAt"] as const;
    if (candidate.protocol !== 7 || names.some((name) => typeof candidate[name] !== "function")) throw new Error("Native protocol mismatch.");
    loaded = {
      protocol: 7,
      ...Object.fromEntries(names.map((name) => [name, candidate[name]])),
      inspectWithSizeDiagnostics(...args: Parameters<NativeSafety["inspect"]>) {
        const inspect = candidate.inspectWithSizeDiagnostics ?? candidate.inspect;
        try { return inspect(...args); }
        catch (error) {
          if (error instanceof Error && "code" in error && error.code === "EFBIG" && "actualBytes" in error && typeof error.actualBytes === "string") {
            const [, leaf, , maxBytes] = args;
            error.message = `File too large: ${escapedLeaf(leaf)} (${error.actualBytes} bytes; read limit ${maxBytes} bytes).`;
          }
          throw error;
        }
      },
    } as NativeSafety;
    return loaded;
  } catch (error) { throw new NativeSafetyUnavailableError(error); }
}
