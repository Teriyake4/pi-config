import { createHash, randomUUID } from "node:crypto";
import { basename, dirname, join, relative, resolve } from "node:path";
import { nativeSafety } from "../../native/index.ts";
import type { DirectoryPin, NativeEntry, NativeSafety } from "../../native/index.ts";

export interface MutationFileIdentity { readonly dev: string; readonly ino: string }
export interface ExpectedContent {
  readonly kind: "absent" | "file";
  readonly bytes?: Uint8Array;
  readonly mode?: number;
  /** Optional identity from the authorized file preimage; omit for content-only legacy intents. */
  readonly identity?: MutationFileIdentity;
}
/** Runs the synchronous exchange under the caller's admission fence. */
export type MutationAdmission = (exchange: () => undefined) => Promise<void>;
export interface MutationOptions {
  readonly root: string;
  readonly path: string;
  readonly privateDirectory?: string;
  readonly operationId?: string;
  readonly signal?: AbortSignal;
  readonly rootIdentity?: { readonly dev: string; readonly ino: string };
  readonly expected?: ExpectedContent;
  readonly bytes?: Uint8Array;
  readonly mode?: number;
  readonly beforeReplace?: () => Promise<void>;
  readonly afterPreflight?: () => Promise<void>;
  readonly admitExchange?: MutationAdmission;
  readonly afterMutation?: () => Promise<void>;
  readonly verifyAfterMutation?: () => Promise<void>;
}
export interface RetainedContent { readonly name: string; readonly entry: NativeEntry }
export class AtomicMutationConflictError extends Error {
  readonly operationDirectory: string;
  readonly retained: readonly RetainedContent[];
  readonly restored: boolean;
  constructor(message: string, directory: string, retained: readonly RetainedContent[], restored = false, cause?: unknown) {
    super(message, { cause }); this.name = "AtomicMutationConflictError";
    this.operationDirectory = directory; this.retained = retained; this.restored = restored;
  }
}
interface Manifest {
  version: 1;
  signature: string;
  operation: "write" | "delete";
  root: { dev: string; ino: string };
  parent: { dev: string; ino: string };
  candidate?: MutationFileIdentity & { readonly mtime?: string };
}
interface MutationSignature {
  root: string;
  path: string;
  expected: { kind: ExpectedContent["kind"]; mode: number | null; hash: string | null; identity?: MutationFileIdentity };
  incoming: string | null;
  mode: number;
}
const maximum = 128 * 1024 * 1024;
const digest = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex");
const identity = (a: { dev?: string; ino?: string }, b: { dev?: string; ino?: string }): boolean => a.dev === b.dev && a.ino === b.ino;
const safeEntryName = (name: string): string => JSON.stringify(name);
const matchesIdentity = (entry: NativeEntry, expected: ExpectedContent): boolean =>
  expected.identity === undefined || (entry.kind === "file" && identity(entry, expected.identity));
const matches = (entry: NativeEntry, expected: ExpectedContent): boolean => entry.kind === expected.kind && (entry.kind === "absent" ||
  (matchesIdentity(entry, expected) && entry.bytes !== undefined && expected.bytes !== undefined && entry.mode === expected.mode && entry.bytes.equals(Buffer.from(expected.bytes))));
function mutationSignature(options: Pick<MutationOptions, "root" | "path" | "bytes" | "mode">, expected: ExpectedContent): string {
  const exact = expected.identity;
  if (exact !== undefined && (expected.kind !== "file" || typeof exact?.dev !== "string" || typeof exact.ino !== "string" ||
      !/^\d+$/u.test(exact.dev) || !/^\d+$/u.test(exact.ino))) throw new Error("Invalid expected file identity.");
  const signature: MutationSignature = { root: resolve(options.root), path: options.path, expected: { kind: expected.kind, mode: expected.mode ?? null,
    hash: expected.bytes === undefined ? null : digest(expected.bytes), ...(exact === undefined ? {} : { identity: { dev: exact.dev, ino: exact.ino } }) },
    incoming: options.bytes === undefined ? null : digest(options.bytes), mode: options.mode ?? 0o600 };
  return JSON.stringify(signature);
}
const expectedFrom = (entry: NativeEntry): ExpectedContent => entry.kind === "absent" ? { kind: "absent" } : entry.kind === "file" && entry.bytes !== undefined
  ? { kind: "file", bytes: entry.bytes, mode: entry.mode! } : (() => { throw new Error("Mutation target is not a safe regular file."); })();

function retained(native: NativeSafety, fd: number, slotMetadataOnly = false): RetainedContent[] {
  return native.list(fd).filter((name) => name === "slot" || name === "incoming" || name === "expected" || name.startsWith("restore-")).sort()
    .map((name) => {
      try { return { name, entry: native.inspect(fd, name, name !== "slot" || !slotMetadataOnly, maximum) }; }
      catch (error) {
        // A raced save can be retained even when its bytes cannot be verified.
        if (name !== "slot" && !name.startsWith("restore-")) throw error;
        return { name, entry: native.inspect(fd, name, false, maximum) };
      }
    });
}
function preparedFile(native: NativeSafety, fd: number, name: string, bytes: Buffer, mode: number): void {
  const existing = native.inspect(fd, name, true, maximum);
  if (existing.kind === "file" && existing.mode === mode && existing.bytes?.equals(bytes)) return;
  if (existing.kind !== "absent") native.mutate(fd, name, fd, `orphan-${randomUUID()}`, false);
  native.create(fd, name, bytes, mode);
}
function record(native: NativeSafety, fd: number, name: string, value: unknown): void {
  if (native.inspect(fd, name, false, maximum).kind !== "absent") return;
  const pending = `${name}.pending`;
  preparedFile(native, fd, pending, Buffer.from(JSON.stringify(value)), 0o600);
  // A visible receipt is always complete and fsynced, even if SIGKILL interrupts preparation.
  native.mutate(fd, pending, fd, name, false);
}
function inspectDisplaced(native: NativeSafety, fd: number, directory: string, readOnly = false): NativeEntry {
  try { return native.inspect(fd, "slot", true, maximum); }
  catch (error) {
    if (typeof error !== "object" || error === null || !("code" in error) || (error.code !== "EFBIG" && error.code !== "ESTALE")) throw error;
    const reason = error.code === "EFBIG" ? "Displaced file exceeds the native verification limit" : "Displaced file changed during verification";
    if (!readOnly) record(native, fd, "conflict.json", { reason, restored: false });
    throw new AtomicMutationConflictError(`${reason}; explicit conflict resolution is required.`, directory, retained(native, fd, true), false, error);
  }
}
function mappingMatches(native: NativeSafety, options: MutationOptions, root: DirectoryPin, parent: DirectoryPin): boolean {
  let currentRoot: DirectoryPin | undefined; let currentParent: DirectoryPin | undefined;
  try {
    currentRoot = native.pin(options.root);
    currentParent = native.pinAt(root.fd, dirname(options.path) === "." ? "" : dirname(options.path), false);
    return identity(root, currentRoot) && identity(parent, currentParent);
  } catch { return false; }
  finally { if (currentParent) native.close(currentParent.fd); if (currentRoot) native.close(currentRoot.fd); }
}

type RestoreVersion = Pick<NativeEntry, "dev" | "ino" | "mode" | "mtime"> & { readonly bytes?: Uint8Array };
function sameRestoreVersion(entry: NativeEntry, expected: RestoreVersion): boolean {
  // Native inspection checks ctime within a read, but the rename itself can change it.
  return entry.kind === "file" && expected.dev !== undefined && expected.ino !== undefined && identity(entry, expected) &&
    expected.mode !== undefined && entry.mode === expected.mode && expected.mtime !== undefined && entry.mtime === expected.mtime &&
    expected.bytes !== undefined && entry.bytes?.equals(expected.bytes) === true;
}

function snapshotVersion(native: NativeSafety, fd: number, name: string, entry: NativeEntry): boolean {
  if (entry.kind !== "file" || entry.bytes === undefined || entry.mode === undefined || native.inspect(fd, name, false, maximum).kind !== "absent") return false;
  // Snapshots are evidence only. Never synthesize special permission bits.
  native.create(fd, name, entry.bytes, (entry.mode & ~0o777) === 0 ? entry.mode : 0o600);
  return true;
}

/** Restores the actual editor inode so an open descriptor still points to the visible file. */
function restore(native: NativeSafety, parent: DirectoryPin, leaf: string, fd: number, original: NativeEntry,
  candidate: Manifest["candidate"], incoming: ExpectedContent): boolean {
  // A restoration can return the candidate to slot. A crash must not make that look like preparation.
  record(native, fd, "restoring.json", { started: true });
  const deletion = incoming.kind === "absent";
  let latest = original;
  let visible: RestoreVersion = { ...incoming, ...candidate };
  try {
    for (let attempt = 0; attempt < 4; attempt++) {
      if (!snapshotVersion(native, fd, `restore-${attempt}`, latest) ||
          !sameRestoreVersion(native.inspect(fd, "slot", true, maximum), latest) ||
          (!deletion && !sameRestoreVersion(native.inspect(parent.fd, leaf, true, maximum), visible))) break;
      native.mutate(fd, "slot", parent.fd, leaf, !deletion);
      if (!sameRestoreVersion(native.inspect(parent.fd, leaf, true, maximum), latest)) break;
      if (deletion) return true;
      const displaced = native.inspect(fd, "slot", true, maximum);
      if (sameRestoreVersion(displaced, visible)) return attempt === 0;
      // Return a racing save only while what we installed is still visible. That leaves
      // the original rollback unresolved even when the newer inode is back in place.
      visible = latest;
      latest = displaced;
    }
  } catch { /* No-replace may lose to a save, or the exchange/read may be uncertain. Keep the evidence. */ }
  // Preserve a readable checkout version for recovery without moving or modifying it.
  try { snapshotVersion(native, fd, "restore-visible", native.inspect(parent.fd, leaf, true, maximum)); }
  catch { /* Keep the existing evidence if the checkout cannot be read safely. */ }
  return false;
}

/** Park the installed addition through the retained parent, even if its approved name no longer resolves. */
function conflictAfterAddition(native: NativeSafety, parent: DirectoryPin, leaf: string, fd: number, directory: string, manifest: Manifest,
  incoming: ExpectedContent, reason: string, cause?: unknown): never {
  // A crash in cleanup must not make an empty slot look like a successful addition on reopen.
  record(native, fd, "conflict.json", { reason });
  const candidate = manifest.candidate;
  const installed = (entry: NativeEntry) => candidate !== undefined && identity(entry, candidate) && matches(entry, incoming) &&
    (candidate.mtime === undefined || entry.mtime === candidate.mtime);
  let restored = false;
  try {
    const quarantine = "restore-addition";
    if (native.inspect(fd, "slot", false, maximum).kind === "absent" && installed(native.inspect(parent.fd, leaf, true, maximum)) &&
        native.inspect(fd, quarantine, false, maximum).kind === "absent") {
      let moved = false;
      try {
        native.mutate(parent.fd, leaf, fd, quarantine, false);
        moved = true;
      } finally {
        let verified = false;
        try {
          verified = installed(native.inspect(fd, quarantine, true, maximum));
          restored = moved && verified && native.inspect(parent.fd, leaf, false, maximum).kind === "absent";
        } finally {
          // If a save won the race against parking, restore it without replacing anything newer.
          if (!verified && native.inspect(fd, quarantine, false, maximum).kind !== "absent") native.mutate(fd, quarantine, parent.fd, leaf, false);
        }
      }
    }
  } catch { /* Keep uncertain or displaced entries as recovery evidence. */ }
  throw new AtomicMutationConflictError(`${reason}; review retained versions.`, directory, retained(native, fd), restored, cause);
}

/** All namespace mutations use already-pinned directory descriptors, never re-resolved paths. */
export async function mutateFile(options: MutationOptions): Promise<{ operationDirectory: string; recovered: boolean }> {
  const native = nativeSafety();
  if (!options.path || options.path.startsWith("/") || options.path.includes("\\") || options.path.includes("\0") || options.path.split("/").some((part) => !part || part === "." || part === "..")) throw new Error("Unsafe mutation path.");
  const id = options.operationId ?? randomUUID();
  if (!/^[A-Za-z0-9_-]+$/.test(id)) throw new Error("Unsafe mutation operation ID.");
  const root = native.pin(resolve(options.root));
  let parent: DirectoryPin | undefined; let base: DirectoryPin | undefined; let operation: DirectoryPin | undefined;
  const parentRelative = dirname(options.path) === "." ? "" : dirname(options.path);
  const leaf = basename(options.path);
  let operationDirectory = "";
  try {
    if (options.rootIdentity && !identity(root, options.rootIdentity)) throw new Error("Approved root inode changed.");
    parent = native.pinAt(root.fd, parentRelative, options.bytes !== undefined);
    base = options.privateDirectory ? native.pin(options.privateDirectory) : native.pinAt(parent.fd, ".harness-native", true);
    if ((base.mode & 0o077) !== 0 || base.uid !== process.getuid?.()) throw new Error("Native retention directory is not private to the broker.");
    operation = native.pinAt(base.fd, id, true);
    if ((operation.mode & 0o077) !== 0 || operation.uid !== process.getuid?.()) throw new Error("Native operation directory is not private to the broker.");
    operationDirectory = options.privateDirectory ? join(options.privateDirectory, id) : join(options.root, parentRelative, ".harness-native", id);
    const existing = native.inspect(operation.fd, "manifest.json", true, maximum);
    if (existing.kind === "absent") assertEmptyUnmanifestedOperation(native, operation.fd);
    const current = options.expected === undefined || existing.kind === "absent" ? native.inspect(parent.fd, leaf, true, maximum) : undefined;
    const wanted = options.expected ?? expectedFrom(current!);
    const expected = { ...wanted, ...(wanted.identity === undefined ? {} : { identity: { ...wanted.identity } }) };
    const incoming = options.bytes === undefined ? { kind: "absent" as const }
      : { kind: "file" as const, bytes: Buffer.from(options.bytes), mode: options.mode ?? 0o600 };
    const signature = mutationSignature({ ...options, ...incoming }, expected);
    const addition = expected.kind === "absent" && incoming.kind === "file";
    let manifest: Manifest;
    if (existing.kind === "file" && existing.bytes) {
      manifest = JSON.parse(existing.bytes.toString("utf8")) as Manifest;
      if (manifest.version !== 1 || manifest.signature !== signature || !identity(root, manifest.root) || !identity(parent, manifest.parent)) throw new Error("Native operation intent differs from its durable manifest.");
      if (hasMutationConflict(native, operation.fd)) throw new AtomicMutationConflictError("Native operation requires explicit conflict resolution.", operationDirectory, retained(native, operation.fd));
      if (native.inspect(operation.fd, "matched.json", false, maximum).kind !== "absent") {
        if (expected.identity !== undefined && !matches(inspectDisplaced(native, operation.fd, operationDirectory), expected)) {
          throw new AtomicMutationConflictError("Native outgoing evidence differs; explicit conflict resolution is required.", operationDirectory, retained(native, operation.fd));
        }
        return { operationDirectory, recovered: true };
      }
      const slot = native.inspect(operation.fd, "slot", false, maximum);
      const mutated = options.bytes === undefined ? slot.kind !== "absent" : expected.kind === "absent" ? slot.kind === "absent" : !identity(slot, manifest.candidate ?? {});
      if (mutated) {
        const displaced = inspectDisplaced(native, operation.fd, operationDirectory);
        if (matches(displaced, expected)) {
          record(native, operation.fd, "matched.json", { recovered: true });
          return { operationDirectory, recovered: true };
        }
        const restored = restore(native, parent, leaf, operation.fd, displaced, manifest.candidate, incoming);
        record(native, operation.fd, "conflict.json", { reason: "Displaced content differs after interrupted mutation", restored });
        throw new AtomicMutationConflictError("Interrupted mutation displaced unexpected editor content.", operationDirectory, retained(native, operation.fd), restored);
      }
      native.inspect(operation.fd, "slot", true, maximum);
    } else {
      if (existing.kind !== "absent" || !current) throw new Error("Invalid native mutation intent.");
      if (!matches(current, expected)) throw new AtomicMutationConflictError("Destination changed before native preparation.", operationDirectory, []);
      if (expected.bytes !== undefined) preparedFile(native, operation.fd, "expected", Buffer.from(expected.bytes), 0o600);
      if (incoming.kind === "file") {
        preparedFile(native, operation.fd, "incoming", incoming.bytes, 0o600);
        preparedFile(native, operation.fd, "slot", incoming.bytes, incoming.mode);
      }
      const candidate = native.inspect(operation.fd, "slot", false, maximum);
      manifest = { version: 1, signature, operation: options.bytes === undefined ? "delete" : "write", root: { dev: root.dev, ino: root.ino }, parent: { dev: parent.dev, ino: parent.ino },
        ...(candidate.kind === "absent" ? {} : { candidate: { dev: candidate.dev!, ino: candidate.ino!, mtime: candidate.mtime! } }) };
      record(native, operation.fd, "manifest.json", manifest);
    }
    await options.beforeReplace?.();
    await options.afterPreflight?.();
    options.signal?.throwIfAborted();
    if (expected.identity !== undefined && !matchesIdentity(native.inspect(parent.fd, leaf, false, maximum), expected)) {
      throw new AtomicMutationConflictError("Destination identity changed before native mutation.", operationDirectory, []);
    }
    if (addition && !mappingMatches(native, options, root, parent)) {
      throw new AtomicMutationConflictError("Approved parent namespace changed before addition.", operationDirectory, retained(native, operation.fd));
    }
    // This is the actual linearization point. A renamed ancestor cannot redirect either fd.
    let displaced: NativeEntry;
    let displacedIdentityMatches: boolean | undefined;
    try {
      const { fd: parentFd } = parent, { fd: operationFd } = operation;
      const exchange = (): undefined => {
        if (displacedIdentityMatches !== undefined) throw new Error("Native exchange was already admitted.");
        options.signal?.throwIfAborted();
        if (options.bytes === undefined) {
          if (expected.kind !== "absent") native.mutate(parentFd, leaf, operationFd, "slot", false);
        } else native.mutate(operationFd, "slot", parentFd, leaf, expected.kind !== "absent");
        displacedIdentityMatches = expected.identity === undefined || matchesIdentity(native.inspect(operationFd, "slot", false, maximum), expected);
        return undefined;
      };
      if (options.admitExchange) await options.admitExchange(exchange);
      else exchange();
      if (displacedIdentityMatches === undefined) throw new Error("Native exchange was not admitted.");
      await options.afterMutation?.();
      displaced = inspectDisplaced(native, operation.fd, operationDirectory);
    } catch (error) {
      if (addition && !mappingMatches(native, options, root, parent)) {
        conflictAfterAddition(native, parent, leaf, operation.fd, operationDirectory, manifest, incoming, "Approved parent namespace changed", error);
      }
      throw error;
    }
    const namespaceStable = mappingMatches(native, options, root, parent);
    if (!displacedIdentityMatches || !matches(displaced, expected) || !namespaceStable) {
      const reason = namespaceStable ? "Outgoing content or identity changed" : "Approved parent namespace changed";
      if (addition) conflictAfterAddition(native, parent, leaf, operation.fd, operationDirectory, manifest, incoming, reason);
      let restored = false;
      try { restored = restore(native, parent, leaf, operation.fd, displaced, manifest.candidate, incoming); }
      finally { record(native, operation.fd, "conflict.json", { reason, restored }); }
      throw new AtomicMutationConflictError("Atomic mutation conflict: actual displaced version retained; review is required.", operationDirectory, retained(native, operation.fd), restored);
    }
    try { if (options.verifyAfterMutation) await options.verifyAfterMutation(); }
    catch (error) {
      const reason = "Post-replacement verification failed";
      if (addition) conflictAfterAddition(native, parent, leaf, operation.fd, operationDirectory, manifest, incoming, reason, error);
      let restored = false;
      try {
        if (expected.kind === "file" && mappingMatches(native, options, root, parent)) {
          restored = restore(native, parent, leaf, operation.fd, displaced, manifest.candidate, incoming);
        }
      } catch { /* Keep both versions in the operation directory for explicit recovery. */ }
      finally { record(native, operation.fd, "conflict.json", { reason, restored }); }
      throw new AtomicMutationConflictError("Post-replacement verification failed; review retained versions.", operationDirectory, retained(native, operation.fd), restored, error);
    }
    if (options.verifyAfterMutation && !mappingMatches(native, options, root, parent)) {
      const reason = "Approved parent namespace changed";
      if (addition) conflictAfterAddition(native, parent, leaf, operation.fd, operationDirectory, manifest, incoming, reason);
      // The original parent is no longer approved. Retain the displaced file without restoring to either parent.
      record(native, operation.fd, "conflict.json", { reason, restored: false });
      throw new AtomicMutationConflictError(`${reason}; review retained versions.`, operationDirectory, retained(native, operation.fd));
    }
    record(native, operation.fd, "matched.json", { recovered: false });
    return { operationDirectory, recovered: false };
  } finally {
    if (operation) native.close(operation.fd);
    if (base) native.close(base.fd);
    if (parent) native.close(parent.fd);
    native.close(root.fd);
  }
}

/** Reconcile interrupted metadata exchanges while the caller holds that file's OS lock. */
export async function reconcileAtomicIntents(root: string, path: string): Promise<void> {
  const native = nativeSafety();
  const parent = native.pin(root);
  let base: DirectoryPin | undefined;
  try {
    try { base = native.pinAt(parent.fd, ".harness-native", false); }
    catch (error) { if (typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT") return; throw error; }
    if ((base.mode & 0o077) !== 0 || base.uid !== process.getuid?.()) throw new Error("Native retention directory is not private to the broker.");
    for (const id of native.list(base.fd).sort()) {
      if (id === ".DS_Store") {
        const housekeeping = native.inspect(base.fd, id, false, maximum);
        if (housekeeping.kind === "file" && housekeeping.nlink === 1 && housekeeping.uid === process.getuid?.()) continue;
        throw new Error(`Invalid native operation directory entry ${safeEntryName(id)}.`);
      }
      if (!/^[A-Za-z0-9_-]+$/.test(id)) throw new Error(`Invalid native operation directory entry ${safeEntryName(id)}.`);
      const operation = native.pinAt(base.fd, id, false);
      try {
        const manifestFile = native.inspect(operation.fd, "manifest.json", true, maximum);
        if (manifestFile.kind === "absent") {
          assertEmptyUnmanifestedOperation(native, operation.fd);
          continue;
        }
        if (manifestFile.kind !== "file" || !manifestFile.bytes) throw new Error("Invalid native manifest.");
        const manifest = JSON.parse(manifestFile.bytes.toString()) as Manifest;
        const signature = JSON.parse(manifest.signature) as MutationSignature;
        if (signature.root !== resolve(root) || signature.path !== path) continue;
        if (hasMutationConflict(native, operation.fd)) {
          throw new AtomicMutationConflictError("Native operation requires explicit conflict resolution.", join(root, ".harness-native", id), retained(native, operation.fd));
        }
        if (native.inspect(operation.fd, "matched.json", false, maximum).kind !== "absent") continue;
        const slot = native.inspect(operation.fd, "slot", false, maximum);
        const mutated = manifest.operation === "delete" ? slot.kind !== "absent" : signature.expected.kind === "absent" ? slot.kind === "absent" : !identity(slot, manifest.candidate ?? {});
        if (!mutated) {
          native.inspect(operation.fd, "slot", true, maximum);
          continue;
        }
        const expectedFile = native.inspect(operation.fd, "expected", true, maximum);
        const incoming = native.inspect(operation.fd, "incoming", true, maximum);
        if (signature.expected.kind === "file" && (!expectedFile.bytes || digest(expectedFile.bytes) !== signature.expected.hash)) throw new Error("Native expected snapshot failed verification.");
        if (signature.incoming !== null && (!incoming.bytes || digest(incoming.bytes) !== signature.incoming)) throw new Error("Native incoming snapshot failed verification.");
        await mutateFile({ root, path, privateDirectory: join(root, ".harness-native"), operationId: id,
          expected: signature.expected.kind === "absent" ? { kind: "absent" } : { kind: "file", bytes: expectedFile.bytes!, mode: signature.expected.mode!,
            ...(signature.expected.identity === undefined ? {} : { identity: signature.expected.identity }) },
          ...(signature.incoming === null ? {} : { bytes: incoming.bytes!, mode: signature.mode }),
        });
      } finally { native.close(operation.fd); }
    }
  } finally { if (base) native.close(base.fd); native.close(parent.fd); }
}

/** Read-only preflight: distinguish preparation from an exchange with verified outgoing bytes. */
export function inspectMutationEvidence(directory: string, options: Pick<MutationOptions, "root" | "path" | "rootIdentity" | "bytes" | "mode"> & { readonly expected: ExpectedContent }): "absent" | "prepared" | "exchanged" {
  const native = nativeSafety();
  let operation: DirectoryPin;
  try { operation = native.pin(directory); }
  catch (error) { if (typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT") return "absent"; throw error; }
  let root: DirectoryPin | undefined; let parent: DirectoryPin | undefined;
  try {
    const entry = native.inspect(operation.fd, "manifest.json", true, maximum);
    if (entry.kind === "absent") {
      assertEmptyUnmanifestedOperation(native, operation.fd);
      return "absent";
    }
    if (entry.kind !== "file" || !entry.bytes) throw new Error("Invalid native mutation intent.");
    const manifest = JSON.parse(entry.bytes.toString("utf8")) as Manifest;
    const expected = options.expected;
    const signature = mutationSignature(options, expected);
    root = native.pin(resolve(options.root));
    parent = native.pinAt(root.fd, dirname(options.path) === "." ? "" : dirname(options.path), false);
    if (manifest.version !== 1 || manifest.signature !== signature || manifest.operation !== (options.bytes === undefined ? "delete" : "write") ||
        !identity(root, manifest.root) || !identity(parent, manifest.parent) || (options.rootIdentity && !identity(root, options.rootIdentity))) throw new Error("Native mutation intent or approved parent identity changed.");
    if (hasMutationConflict(native, operation.fd)) throw new AtomicMutationConflictError("Native operation requires explicit conflict resolution.", directory, retained(native, operation.fd));
    const slot = native.inspect(operation.fd, "slot", false, maximum);
    const exchanged = options.bytes === undefined ? slot.kind !== "absent" : expected.kind === "absent" ? slot.kind === "absent" : !identity(slot, manifest.candidate ?? {});
    const matched = native.inspect(operation.fd, "matched.json", false, maximum).kind !== "absent";
    if (exchanged || matched) {
      if (!matches(inspectDisplaced(native, operation.fd, directory, true), expected)) throw new AtomicMutationConflictError("Native outgoing evidence differs; explicit conflict resolution is required.", directory, retained(native, operation.fd));
      return "exchanged";
    }
    if (options.bytes === undefined ? slot.kind !== "absent" : !matches(native.inspect(operation.fd, "slot", true, maximum), { kind: "file", bytes: options.bytes, mode: options.mode ?? 0o600 })) throw new Error("Prepared native candidate differs from its durable incoming intent.");
    return "prepared";
  } finally { if (parent) native.close(parent.fd); if (root) native.close(root.fd); native.close(operation.fd); }
}

/** Inspect only broker-private receipts; no recovery path follows a destination symlink. */
export function retainedMutation(directory: string): readonly RetainedContent[] {
  const native = nativeSafety(); const pin = native.pin(directory);
  try { return retained(native, pin.fd); } finally { native.close(pin.fd); }
}

function hasMutationConflict(native: NativeSafety, fd: number): boolean {
  return native.inspect(fd, "conflict.json", false, maximum).kind !== "absent" ||
    native.inspect(fd, "restoring.json", false, maximum).kind !== "absent";
}

function assertEmptyUnmanifestedOperation(native: NativeSafety, fd: number): void {
  if (native.list(fd).length) throw new Error("Native mutation manifest is missing but operation evidence remains; retain it for manual recovery.");
}

export function mutationWasStarted(directory: string): boolean {
  const native = nativeSafety();
  let pin: DirectoryPin;
  try { pin = native.pin(directory); }
  catch (error) { if (typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT") return false; throw error; }
  try {
    if (native.inspect(pin.fd, "manifest.json", false, maximum).kind !== "absent") return true;
    assertEmptyUnmanifestedOperation(native, pin.fd);
    return false;
  } finally { native.close(pin.fd); }
}
