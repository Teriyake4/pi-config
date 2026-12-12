import { createHash } from "node:crypto";
import { fchmodSync } from "node:fs";
import { realpath } from "node:fs/promises";
import { posix } from "node:path";
import { scheduler } from "node:timers/promises";
import { nativeSafety, type DirectoryPin, type NativeEntry } from "../../native/index.ts";
import { inside, isCode, pinDirectory, readPinnedFile, type DirectoryIdentity } from "../store/files.ts";
import { protectedRelative, safeRelative, WorkspaceConflictError, WorkspaceError } from "./paths.ts";

export interface LiveCommandFile { readonly bytes: Buffer; readonly mode: number; readonly sha256: string }
export interface LiveCommandDirectory extends DirectoryIdentity { readonly mode: number }
export interface LiveCommandLimits { readonly maxFileBytes: number; readonly maxTotalBytes?: number; readonly maxEntries?: number }
interface Snapshot {
  readonly root: LiveCommandDirectory & EntryStamp;
  readonly files: ReadonlyMap<string, LiveCommandFile>;
  readonly dirs: ReadonlyMap<string, LiveCommandDirectory>;
}
export interface LiveCommandFileDelta {
  readonly path: string;
  readonly before: LiveCommandFile | null;
  readonly after: LiveCommandFile | null;
}
export interface LiveCommandDelta {
  readonly files: readonly LiveCommandFileDelta[];
  /** Top-down. These are intents, not live ownership attestations. */
  readonly createdDirectories: readonly { readonly path: string; readonly mode: number }[];
}
export interface LiveCommandSeed {
  /** Recheck the seeded root's identity and metadata before launching a read-only view. */
  verifyReadOnlyRoot(): void;
  /** Real parent identities at launch, including path "" for the root; never mirror identities. */
  readonly launchDirectories: ReadonlyMap<string, LiveCommandDirectory>;
  /** Call once, only after the trusted executor has confirmed normal completion and teardown. */
  collect(signal?: AbortSignal): Promise<LiveCommandDelta>;
}

const identity = (pin: DirectoryPin): LiveCommandDirectory => ({ dev: pin.dev, ino: pin.ino, mode: pin.mode });
const sameIdentity = (a: DirectoryIdentity, b: DirectoryIdentity): boolean => a.dev === b.dev && a.ino === b.ino;
type EntryStamp = Pick<NativeEntry, "dev" | "ino" | "mode" | "mtime" | "ctime">;
const sameEntry = (a: EntryStamp, b: EntryStamp): boolean => a.dev === b.dev && a.ino === b.ino && a.mode === b.mode && a.mtime === b.mtime && a.ctime === b.ctime;
const parent = (path: string): string => posix.dirname(path) === "." ? "" : posix.dirname(path);
const depth = (path: string): number => path.split("/").length;
const topDown = (a: string, b: string): number => depth(a) - depth(b) || a.localeCompare(b, "en");
const changed = (path: string): WorkspaceConflictError => new WorkspaceConflictError(`Live command snapshot changed during capture: ${path || "."}`);
export const LIVE_COMMAND_BYTE_LIMIT = 128 * 1024 * 1024;
export const LIVE_COMMAND_DIRECTORY_DEPTH = 64;

interface CaptureBudget { entries: number; bytes: number }
interface TreeCapture {
  readonly budget: CaptureBudget;
  readonly stamps: Map<string, NativeEntry>;
  readonly storeFile: (path: string, bytes: Buffer, mode: number) => Promise<void>;
}

const snapshotChanged = (path: string): WorkspaceConflictError => new WorkspaceConflictError(`Checkout changed during child snapshot capture: ${path || "."}`);
const snapshotLimit = (limit: string): WorkspaceError =>
  new WorkspaceError(`Child snapshot exceeds its ${limit} limit. Narrow the parent profile’s read scope or reduce the checkout before retrying.`);

// Descriptor operations are synchronous; give Pi a chance to deliver Escape or a session switch.
function cooperativeCheckpoint(signal?: AbortSignal): () => Promise<void> {
  let entries = 0;
  return async () => {
    if (++entries % 128 === 0) await scheduler.yield();
    signal?.throwIfAborted();
  };
}

async function scan(directory: string, expected: DirectoryIdentity, limits: LiveCommandLimits, options: {
  readonly signal?: AbortSignal | undefined;
  readonly privateRoot?: boolean;
  /** The read-only source may contain entries that policy doesn't let the caller see. */
  readonly filterBeforeDiagnostics?: true;
  readonly checkpoint?: (() => Promise<void>) | undefined;
  readonly capture?: TreeCapture;
  readonly include: (path: string, kind: "file" | "directory") => boolean | Promise<boolean>;
  readonly protected: (path: string) => boolean;
}): Promise<Snapshot> {
  const native = nativeSafety();
  const maxFile = limits.maxFileBytes, maxTotal = limits.maxTotalBytes ?? LIVE_COMMAND_BYTE_LIMIT, maxEntries = limits.maxEntries ?? 100000;
  if (![maxFile, maxTotal, maxEntries].every(value => Number.isSafeInteger(value) && value > 0) || maxEntries > 0xffffffff) throw new WorkspaceError("Invalid live command scan limits.");
  const root = pinDirectory(directory, expected, options.privateRoot);
  const files = new Map<string, LiveCommandFile>(), dirs = new Map<string, LiveCommandDirectory>();
  const capture = options.capture;
  const budget = capture?.budget ?? { entries: 0, bytes: 0 };
  const conflict = capture ? snapshotChanged : changed;
  const visit = async (pin: DirectoryPin, prefix: string, level: number): Promise<void> => {
    options.signal?.throwIfAborted();
    if (level > LIVE_COMMAND_DIRECTORY_DEPTH) throw capture ? snapshotLimit("directory depth") : new WorkspaceError("Live command tree exceeds the supported depth.");
    if (options.checkpoint) await options.checkpoint();
    let names: string[];
    try { names = native.list(pin.fd, maxEntries - budget.entries); }
    catch (error) { if (isCode(error, "E2BIG")) throw capture ? snapshotLimit("entry count") : new WorkspaceError("Live command tree exceeds its entry budget."); throw error; }
    // Charge the whole listing before recursion, including names still held by parent scans.
    budget.entries += names.length;
    for (const leaf of names.sort()) {
      if (options.checkpoint) await options.checkpoint();
      options.signal?.throwIfAborted();
      try { safeRelative(leaf); }
      catch (error) {
        // An invalid logical name cannot be authorized for the filtered view.
        if (options.filterBeforeDiagnostics && error instanceof WorkspaceError) continue;
        throw error;
      }
      const path = prefix ? `${prefix}/${leaf}` : leaf;
      if (options.protected(path)) {
        if (options.privateRoot) throw new WorkspaceError(`Protected live command output: ${path}`);
        continue;
      }
      const entry = native.inspect(pin.fd, leaf, false, 0);
      if (options.filterBeforeDiagnostics) {
        // A no-follow inspection identifies actual directories; links and special entries are never traversable.
        if (!await options.include(path, entry.kind === "directory" ? "directory" : "file")) continue;
        options.signal?.throwIfAborted();
      }
      if (entry.kind === "absent") throw conflict(path);
      if (capture && Buffer.byteLength(path) > 4096) throw snapshotLimit("path length");
      if (entry.kind !== "file" && entry.kind !== "directory") throw new WorkspaceError(`Unsupported ${capture ? "child snapshot" : "live command"} entry (${entry.kind}): ${path}`);
      if (!options.filterBeforeDiagnostics && !await options.include(path, entry.kind)) continue;
      options.signal?.throwIfAborted();
      if (entry.mode === undefined || (entry.mode & ~0o777) !== 0) throw new WorkspaceError(`Unsupported ${capture ? "child snapshot" : "live command"} mode: ${path}`);
      capture?.stamps.set(path, entry);
      if (entry.kind === "directory") {
        const child = native.pinAt(pin.fd, leaf, false);
        try {
          if (!sameEntry(entry, child)) throw conflict(path);
          if (!capture) dirs.set(path, identity(child));
          await visit(child, path, level + 1);
        } finally { native.close(child.fd); }
      } else {
        const remaining = Math.min(maxFile, maxTotal - budget.bytes);
        if (entry.size === undefined || entry.size > remaining) throw capture ? snapshotLimit("byte budget") : new WorkspaceError(`Live command file exceeds its byte budget: ${path}`);
        let image: ReturnType<typeof readPinnedFile>;
        try { image = readPinnedFile(pin.fd, leaf, remaining); }
        catch (error) { if (capture && isCode(error, "EFBIG")) throw conflict(path); throw error; }
        if (!sameEntry(entry, image)) throw conflict(path);
        budget.bytes += image.bytes.length;
        if (capture) await capture.storeFile(path, image.bytes, entry.mode);
        else files.set(path, { bytes: image.bytes, mode: entry.mode, sha256: createHash("sha256").update(image.bytes).digest("hex") });
      }
    }
    const current = native.pinAt(pin.fd, "", false);
    try { if (!sameEntry(pin, current)) throw conflict(prefix); }
    finally { native.close(current.fd); }
  };
  try {
    await visit(root, "", 0);
    const current = pinDirectory(directory, root, options.privateRoot);
    try { if (!sameEntry(root, current)) throw conflict(""); }
    finally { native.close(current.fd); }
    return { root: { ...identity(root), mtime: root.mtime, ctime: root.ctime }, files, dirs };
  } finally { native.close(root.fd); }
}

/** Stream permitted checkout files to the caller; the same budgets cover all approved roots. */
export async function captureLiveFiles(roots: readonly {
  readonly directory: string;
  readonly identity: DirectoryIdentity;
  readonly include: (path: string, kind: "file" | "directory") => Promise<boolean>;
  readonly protected: (path: string) => boolean;
  readonly storeFile: TreeCapture["storeFile"];
}[], maxFileBytes: number, signal?: AbortSignal): Promise<((strictFinal?: boolean) => Promise<void>) & { verifyFinal(): void }> {
  const native = nativeSafety(), budget = { entries: 0, bytes: 0 }, checkpoint = cooperativeCheckpoint(signal);
  const captured: { directory: string; root: Snapshot["root"]; stamps: Map<string, NativeEntry> }[] = [];
  for (const source of roots) {
    signal?.throwIfAborted();
    if (!await source.include("", "directory")) continue;
    const stamps = new Map<string, NativeEntry>();
    const { root } = await scan(source.directory, source.identity, { maxFileBytes, maxEntries: 10000 }, {
      signal, checkpoint, filterBeforeDiagnostics: true, include: source.include, protected: source.protected,
      capture: { budget, stamps, storeFile: source.storeFile },
    });
    captured.push({ directory: source.directory, root, stamps });
  }
  const verifyFinal = (): void => {
    // No yields: fence all captured stamps together immediately before strict activation.
    for (const { directory, root, stamps } of captured) {
      const pin = pinDirectory(directory, root);
      try {
        if (!sameEntry(root, pin)) throw snapshotChanged("");
        for (const [path, before] of stamps) {
          const dir = native.pinAt(pin.fd, parent(path), false);
          try {
            const now = native.inspect(dir.fd, posix.basename(path), false, 0);
            if (!sameEntry(before, now) || before.kind !== now.kind || before.size !== now.size) throw snapshotChanged(path);
          } finally { native.close(dir.fd); }
        }
        const current = pinDirectory(directory, root);
        try { if (!sameEntry(root, current)) throw snapshotChanged(""); }
        finally { native.close(current.fd); }
      } finally { native.close(pin.fd); }
    }
  };
  let strictVerifyCheckpoint: (() => Promise<void>) | undefined;
  const verify = async (strictFinal = false): Promise<void> => {
    const verifyCheckpoint = strictFinal ? (strictVerifyCheckpoint ??= cooperativeCheckpoint(signal)) : checkpoint;
    // Directory stamps alone miss in-place changes to earlier files while another path is read.
    for (const { directory, root, stamps } of captured) {
      const pin = pinDirectory(directory, root);
      try {
        if (!sameEntry(root, pin)) throw snapshotChanged("");
        for (const [path, before] of stamps) {
          await verifyCheckpoint();
          const dir = native.pinAt(pin.fd, parent(path), false);
          try {
            const now = native.inspect(dir.fd, posix.basename(path), false, 0);
            if (!sameEntry(before, now) || before.kind !== now.kind || before.size !== now.size) throw snapshotChanged(path);
          } finally { native.close(dir.fd); }
        }
        const current = pinDirectory(directory, root);
        try { if (!sameEntry(root, current)) throw snapshotChanged(""); }
        finally { native.close(current.fd); }
      } finally { native.close(pin.fd); }
    }
    signal?.throwIfAborted();
  };
  return Object.assign(verify, { verifyFinal });
}

function verifySeededRoot(view: string, root: EntryStamp & DirectoryIdentity): () => void {
  return () => {
    const current = pinDirectory(view, root, true);
    try { if (!sameEntry(root, current)) throw changed(""); }
    finally { nativeSafety().close(current.fd); }
  };
}

/** Uses the approved real root only as a seed. Does not scan, write, or otherwise rely on a staged mirror. */
export async function seedLiveCommandView(input: {
  readonly checkout: string;
  readonly source: string;
  readonly sourceIdentity: DirectoryIdentity;
  /** Fresh broker-created empty, owner-private mount root outside the real checkout. */
  readonly view: string;
  readonly viewIdentity: DirectoryIdentity;
  readonly limits: LiveCommandLimits;
  readonly signal?: AbortSignal;
  /** No changes will be collected; keep staged directories private and removable. */
  readonly readOnly?: true;
  /** Filter denied source entries before reporting unsupported types. */
  readonly filterBeforeDiagnostics?: true;
  readonly permitRead: (path: string, directory: boolean) => boolean | Promise<boolean>;
  readonly isProtected?: (path: string) => boolean;
  /** Must use sealed pre-run rules, never the checkout after launch or the mutable command view. */
  readonly classifyNewPaths?: (paths: readonly { readonly path: string; readonly directory: boolean }[], signal?: AbortSignal) => Promise<ReadonlySet<string>>;
}): Promise<LiveCommandSeed> {
  const isProtected = (path: string): boolean => protectedRelative(path) || input.isProtected?.(path) === true;
  const [checkout, source, target] = await Promise.all([realpath(input.checkout), realpath(input.source), realpath(input.view)]);
  if (checkout !== input.checkout || source !== input.source || target !== input.view || !inside(checkout, source, true) ||
      inside(checkout.toLowerCase(), target.toLowerCase(), true) || inside(target.toLowerCase(), checkout.toLowerCase(), true) ||
      sameIdentity(input.sourceIdentity, input.viewIdentity)) {
    throw new WorkspaceError("Live command seed requires disjoint canonical source and view roots.");
  }
  const checkpoint = input.readOnly ? cooperativeCheckpoint(input.signal) : undefined;
  const launch = await scan(input.source, input.sourceIdentity, input.limits, {
    signal: input.signal, checkpoint, ...(input.readOnly && input.filterBeforeDiagnostics ? { filterBeforeDiagnostics: true } : {}),
    protected: isProtected, include: (path, kind) => input.permitRead(path, kind === "directory"),
  });
  const native = nativeSafety();
  const view = pinDirectory(input.view, input.viewIdentity, true);
  try {
    try { native.list(view.fd, 0); }
    catch (error) { if (isCode(error, "E2BIG")) throw new WorkspaceError("Live command view must be empty before seeding."); throw error; }
    for (const path of [...launch.dirs.keys()].sort(topDown)) {
      if (checkpoint) await checkpoint();
      input.signal?.throwIfAborted();
      native.close(native.pinAt(view.fd, path, true).fd);
    }
    for (const [path, file] of launch.files) {
      if (checkpoint) await checkpoint();
      input.signal?.throwIfAborted();
      const directory = native.pinAt(view.fd, parent(path), false);
      try { native.create(directory.fd, posix.basename(path), file.bytes, file.mode); }
      finally { native.close(directory.fd); }
    }
    if (!input.readOnly) for (const path of [...launch.dirs.keys()].sort(topDown).reverse()) {
      const directory = native.pinAt(view.fd, path, false);
      try { fchmodSync(directory.fd, launch.dirs.get(path)!.mode); }
      finally { native.close(directory.fd); }
    }
  } finally { native.close(view.fd); }
  const scanView = (signal?: AbortSignal) => scan(input.view, input.viewIdentity, input.limits, {
    signal, checkpoint, privateRoot: true, protected: isProtected, include: () => true,
  });
  const seeded = await scanView(input.signal);
  const sameFile = (a: LiveCommandFile | undefined, b: LiveCommandFile | undefined): boolean => a?.mode === b?.mode && a?.sha256 === b?.sha256;
  if (seeded.files.size !== launch.files.size || [...launch.files].some(([path, image]) => !sameFile(image, seeded.files.get(path))) ||
      seeded.dirs.size !== launch.dirs.size || [...launch.dirs].some(([path, dir]) => input.readOnly ? !seeded.dirs.has(path) : seeded.dirs.get(path)?.mode !== dir.mode)) {
    throw new WorkspaceConflictError("Private live command seed does not match captured inputs.");
  }
  const verifyReadOnlyRoot = input.readOnly ? verifySeededRoot(input.view, seeded.root) : () => {
    throw new WorkspaceError("Expected a read-only command view.");
  };
  let collected = false;
  return {
    verifyReadOnlyRoot,
    launchDirectories: new Map([["", { dev: launch.root.dev, ino: launch.root.ino, mode: launch.root.mode }], ...launch.dirs]),
    async collect(signal) {
      if (input.readOnly) throw new WorkspaceError("Read-only command views cannot be collected.");
      if (collected) throw new WorkspaceConflictError("Live command delta was already collected.");
      collected = true;
      const after = await scanView(signal);
      if (after.root.mode !== seeded.root.mode) throw new WorkspaceError("Changing the live command root mode is unsupported.");
      for (const [path, before] of seeded.dirs) {
        const current = after.dirs.get(path);
        if (!current || !sameIdentity(before, current) || current.mode !== before.mode) throw new WorkspaceError(`Removing, replacing or changing the mode of a seeded directory is unsupported: ${path}`);
      }
      const newDirs = [...after.dirs.keys()].filter(path => !seeded.dirs.has(path));
      if (newDirs.some(path => seeded.files.has(path))) throw new WorkspaceError("Replacing a seeded file with a directory is unsupported.");
      const candidates = [...after.files.keys()].filter(path => !seeded.files.has(path)).concat(newDirs).sort();
      const ignored = candidates.length ? await input.classifyNewPaths?.(candidates.map(path => ({ path, directory: after.dirs.has(path) })), signal) : undefined;
      const candidateSet = new Set(candidates);
      if (ignored && [...ignored].some(path => !candidateSet.has(path))) throw new WorkspaceError("Git ignore classification returned a path outside the invocation delta.");
      signal?.throwIfAborted();
      const files: LiveCommandFileDelta[] = [];
      for (const path of [...new Set([...launch.files.keys(), ...after.files.keys()])].sort()) {
        const before = launch.files.get(path), current = after.files.get(path);
        if (sameFile(before, current) || (!before && ignored?.has(path))) continue;
        files.push({ path, before: before ?? null, after: current ?? null });
      }
      const needed = new Set(newDirs.filter(path => !ignored?.has(path)));
      for (const path of [...needed, ...files.filter(file => file.after).map(file => file.path)]) {
        for (let dir = parent(path); dir && !seeded.dirs.has(dir); dir = parent(dir)) needed.add(dir);
      }
      return { files, createdDirectories: [...needed].sort(topDown).map(path => ({ path, mode: after.dirs.get(path)!.mode })) };
    },
  };
}
