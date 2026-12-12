import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { nativeSafety } from "../../native/index.ts";
import type { DirectoryPin, NativeEntry } from "../../native/index.ts";
import { AsyncLocalStorage } from "node:async_hooks";
import { setTimeout as sleep } from "node:timers/promises";
import { requireNativeFilesystem } from "../../native/probe.ts";
import { mutateFile, type MutationAdmission } from "./mutations.ts";
export { AtomicMutationConflictError } from "./mutations.ts";

export class StoreError extends Error {}
export class StoreLockedError extends StoreError {}
export class CommitUncertainError extends StoreError {}

export function inside(parent: string, child: string, allowEqual = false): boolean {
  const path = relative(resolve(parent), resolve(child));
  return (allowEqual || path !== "") && path !== ".." && !path.startsWith(`..${sep}`) && !isAbsolute(path);
}

export interface DirectoryIdentity { readonly dev: string; readonly ino: string }
export function pinDirectory(path: string, expected?: DirectoryIdentity, privateMode = false): DirectoryPin {
  const native = nativeSafety();
  const pin = native.pin(resolve(path));
  try {
    if (expected && (pin.dev !== expected.dev || pin.ino !== expected.ino)) throw new StoreError("Pinned directory identity changed.");
    if (privateMode) assertPrivatePin(pin);
    return pin;
  } catch (error) { native.close(pin.fd); throw error; }
}
export function assertPrivatePin(pin: DirectoryPin): void {
  if ((pin.mode & 0o077) !== 0 || pin.uid !== process.getuid?.()) throw new StoreError("Directory permissions/owner are not private.");
}
export async function assertDirectory(path: string): Promise<void> {
  const pin = pinDirectory(path);
  nativeSafety().close(pin.fd);
}

export async function ensurePrivateDirectory(projectDirectory: string, directory: string): Promise<string> {
  const project = resolve(projectDirectory);
  const destination = resolve(directory);
  if (!isAbsolute(projectDirectory) || !isAbsolute(directory) || !inside(project, destination) || relative(project, destination).split(sep).includes(".git")) {
    throw new StoreError("Private storage must be an absolute non-Git directory inside the project.");
  }
  const native = nativeSafety();
  let current = pinDirectory(project);
  try {
    for (const part of relative(project, destination).split(sep)) {
      const next = native.pinAt(current.fd, part, true);
      native.close(current.fd);
      current = next;
      native.secure(current.fd);
    }
    return destination;
  } finally { native.close(current.fd); }
}

export function isCode(error: unknown, code: string): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === code;
}

interface FileReadOptions {
  readonly privateMode?: boolean;
  /** Only after authorization to disclose the target's metadata, never during fingerprinting for policy. */
  readonly sizeDiagnostics?: boolean;
  /** Bound retry count when retries would multiply an operation's source-byte budget. */
  readonly maxStaleRetries?: number;
}
export async function readRegularFile(path: string, maxBytes = Number.MAX_SAFE_INTEGER, options: FileReadOptions & { parentIdentity?: DirectoryIdentity } = {}): Promise<Buffer> {
  const pin = pinDirectory(dirname(path), options.parentIdentity, options.privateMode);
  try { return readPinnedFile(pin.fd, basename(path), maxBytes, options).bytes!; }
  finally { nativeSafety().close(pin.fd); }
}

/** One pinned parent is retained across bounded retries; no retry follows a pathname. */
export function readPinnedFile(fd: number, leaf: string, maxBytes: number, options: boolean | FileReadOptions = {}): NativeEntry & { bytes: Buffer } {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 0) throw new StoreError("Invalid regular-file read limit.");
  const { privateMode, sizeDiagnostics, maxStaleRetries = 3 } = typeof options === "boolean" ? { privateMode: options } : options;
  if (!Number.isSafeInteger(maxStaleRetries) || maxStaleRetries < 0 || maxStaleRetries > 3) throw new StoreError("Invalid stale-read retry limit.");
  const native = nativeSafety();
  for (let attempt = 0; ; attempt++) {
    let entry: NativeEntry;
    try { entry = native[sizeDiagnostics ? "inspectWithSizeDiagnostics" : "inspect"](fd, leaf, true, maxBytes); }
    catch (error) { if (attempt < maxStaleRetries && isCode(error, "ESTALE")) continue; throw error; }
    if (entry.kind === "absent") throw Object.assign(new StoreError(`File does not exist: ${leaf}`), { code: "ENOENT" });
    if (entry.kind !== "file" || entry.bytes === undefined || entry.size !== entry.bytes.length) throw new StoreError(`Unsafe regular file: ${leaf}`);
    if (privateMode && ((entry.mode! & 0o077) !== 0 || entry.uid !== process.getuid?.())) throw new StoreError(`File permissions/owner are not private: ${leaf}`);
    return entry as NativeEntry & { bytes: Buffer };
  }
}

export async function fsyncDirectory(path: string): Promise<void> {
  const pin = pinDirectory(path);
  try { nativeSafety().sync(pin.fd); } finally { nativeSafety().close(pin.fd); }
}

export interface AtomicWriteOptions {
  readonly mode?: number;
  readonly signal?: AbortSignal;
  readonly rootIdentity?: DirectoryIdentity;
  readonly beforeReplace?: () => Promise<void>;
  readonly afterPreflight?: () => Promise<void>;
  readonly admitExchange?: MutationAdmission;
  readonly afterMutation?: () => Promise<void>;
  readonly expected?: import("./mutations.ts").ExpectedContent;
  readonly privateDirectory?: string;
  readonly operationId?: string;
  readonly fault?: (point: "before-rename" | "after-rename") => Promise<void>;
}

/** Atomic exchange verifies and retains the actual outgoing version at the linearization point. */
export async function atomicWriteFile(path: string, bytes: Uint8Array, options: AtomicWriteOptions = {}): Promise<void> {
  await mutateFile({ root: resolve(path, ".."), path: path.slice(path.lastIndexOf("/") + 1), bytes,
    mode: options.mode ?? 0o600,
    ...(options.signal ? { signal: options.signal } : {}),
    ...(options.rootIdentity ? { rootIdentity: options.rootIdentity } : {}),
    ...(options.expected ? { expected: options.expected } : {}),
    ...(options.privateDirectory ? { privateDirectory: options.privateDirectory } : {}),
    ...(options.operationId ? { operationId: options.operationId } : {}),
    beforeReplace: async () => { await options.fault?.("before-rename"); await options.beforeReplace?.(); },
    ...(options.afterPreflight ? { afterPreflight: options.afterPreflight } : {}),
    ...(options.admitExchange ? { admitExchange: options.admitExchange } : {}),
    ...(options.afterMutation ? { afterMutation: options.afterMutation } : {}),
  });
  try { await options.fault?.("after-rename"); }
  catch (error) { throw new CommitUncertainError(`Replacement committed: ${path}`, { cause: error }); }
}

interface LockFrame { live: boolean; child?: Promise<void> }
const heldLocks = new AsyncLocalStorage<ReadonlyMap<string, LockFrame>>();

async function lockFrame<T>(path: string, action: () => Promise<T>, held?: ReadonlyMap<string, LockFrame>): Promise<T> {
  const frame: LockFrame = { live: true };
  const entries = new Map(held);
  entries.set(path, frame);
  try { return await heldLocks.run(entries, action); }
  finally {
    // Inherited async contexts outlive the callback. They must not borrow the FD
    // after this frame ends. Drain any already-started nested action before close.
    frame.live = false;
    await frame.child;
  }
}

/** Kernel flock is released by the OS on close or SIGKILL; persistent lock names are never unlinked. */
export async function withFileLock<T>(directory: string, name: string, action: () => Promise<T>, options: { timeoutMs?: number; reentrant?: boolean; directoryIdentity?: DirectoryIdentity; signal?: AbortSignal } = {}): Promise<T> {
  if (!/^[a-zA-Z0-9._-]+$/.test(name)) throw new StoreError("Unsafe lock name.");
  options.signal?.throwIfAborted();
  await assertDirectory(directory);
  options.signal?.throwIfAborted();
  const path = resolve(directory, name);
  const held = heldLocks.getStore();
  const parentFrame = held?.get(path);
  if (parentFrame?.live) {
    if (!options.reentrant || parentFrame.child) throw new StoreLockedError(`Nested transaction or overlapping reentry on ${path}`);
    let release!: () => void;
    parentFrame.child = new Promise<void>((resolve) => { release = resolve; });
    try { return await lockFrame(path, action, held); }
    finally { delete parentFrame.child; release(); }
  }
  const timeout = options.timeoutMs ?? 5000;
  if (!Number.isFinite(timeout) || timeout < 0) throw new StoreLockedError("Invalid lock timeout.");
  const deadline = Date.now() + timeout;
  const native = requireNativeFilesystem(directory, options.directoryIdentity);
  const parent = pinDirectory(directory, options.directoryIdentity, true);
  let fd: number | undefined;
  try {
    fd = native.lockOpen(parent.fd, name);
    while (!native.lockTry(fd, false)) {
      if (Date.now() >= deadline) throw new StoreLockedError(`OS lock is held: ${path}`);
      await sleep(Math.min(10, Math.max(1, deadline - Date.now())), undefined, options.signal ? { signal: options.signal } : undefined);
    }
    options.signal?.throwIfAborted();
    return await lockFrame(path, action, held);
  } finally {
    if (fd !== undefined) native.close(fd);
    native.close(parent.fd);
  }
}
