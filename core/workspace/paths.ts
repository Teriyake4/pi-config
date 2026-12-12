import { basename, dirname, join } from "node:path";
import type { RootRule } from "../policy/index.ts";
import { nativeSafety } from "../../native/index.ts";
import type { DirectoryPin, NativeEntry } from "../../native/index.ts";
import { isProtectedPath } from "../policy/protected.ts";
import type { FileIdentity } from "../types.ts";
import { isCode, pinDirectory, readPinnedFile, StoreError } from "../store/files.ts";
import type { DirectoryIdentity } from "../store/files.ts";

export class WorkspaceError extends Error {}
export class WorkspaceBudgetError extends WorkspaceError {}
export class WorkspaceConflictError extends WorkspaceError {}
export class WorkspacePermissionError extends WorkspaceError {}
export class WorkingCopyNotFoundError extends WorkspacePermissionError {}

export function safeRelative(path: string, allowEmpty = false): string {
  if ((allowEmpty && path === "") || (path !== "" && !path.startsWith("/") && !path.includes("\\") && !path.includes("\0") &&
      path.split("/").every((part) => part !== "" && part !== "." && part !== ".."))) return path;
  throw new WorkspaceError(`Unsafe relative path: ${JSON.stringify(path)}`);
}

export const protectedRelative = isProtectedPath;
export function fileKey(file: FileIdentity): string { return JSON.stringify([file.workspaceId, file.rootId, file.path]); }

export interface SourceOptions {
  readonly rootIdentity?: DirectoryIdentity;
  readonly sizeDiagnostics?: boolean;
}

export interface EnumerationBudget {
  readonly maxEntries: number;
  readonly maxDepth: number;
  readonly maxInspections: number;
  entries: number;
  inspections: number;
}

export function createEnumerationBudget(maxEntries: number, maxDepth: number, maxInspections: number): EnumerationBudget {
  if (![maxEntries, maxDepth, maxInspections].every((value) => Number.isSafeInteger(value) && value > 0)) {
    throw new WorkspaceError("Invalid workspace enumeration budget.");
  }
  return { maxEntries, maxDepth, maxInspections, entries: 0, inspections: 0 };
}

/** Noncanonical rules can only restrict access, never grant it or widen a prompt's scope. */
export function hasRestrictiveAlias(root: string, rootIdentity: DirectoryIdentity, file: FileIdentity, ...ruleSets: readonly (readonly RootRule[])[]): boolean {
  if (process.platform !== "darwin" || file.path === "") return false;
  const depth = file.path.split("/").length;
  const prefixes = new Set(ruleSets.flatMap((rules) => rules.filter(({ rootId, effect, relativePrefix }) =>
    rootId === file.rootId && effect !== "allow" && relativePrefix !== "" && relativePrefix !== file.path &&
    !file.path.startsWith(`${relativePrefix}/`) && relativePrefix.split("/").length <= depth).map(({ relativePrefix }) => relativePrefix)));
  if (!prefixes.size) return false;
  const native = nativeSafety();
  const pin = pinDirectory(root, rootIdentity);
  try {
    return [...prefixes].some((prefix) => native.aliasesPrefix(pin.fd, file.path, safeRelative(prefix)));
  } finally { native.close(pin.fd); }
}

/** Inspect through a no-follow descriptor walk that verifies exact entry names. */
export function sourceEntry(root: string, path: string, options: SourceOptions = {}): NativeEntry {
  return sourceTarget(root, path, options).entry;
}

export function sourceTarget(root: string, path: string, options: SourceOptions = {}): {
  entry: NativeEntry; parent?: DirectoryIdentity;
} {
  safeRelative(path, true);
  const native = nativeSafety();
  const pin = pinDirectory(root, options.rootIdentity);
  let parent: DirectoryPin | undefined;
  try {
    if (path === "") return { entry: { ...pin, kind: "directory" } };
    try { parent = native.pinAt(pin.fd, dirname(path) === "." ? "" : dirname(path), false); }
    catch (error) { if (isCode(error, "ENOENT")) return { entry: { kind: "absent" } }; throw error; }
    const identity = { dev: parent.dev, ino: parent.ino };
    const entry = native.inspect(parent.fd, basename(path), false, 0);
    if (!["absent", "file", "directory"].includes(entry.kind)) throw new WorkspaceError(`Symlink, hard-linked or special path is forbidden: ${path}`);
    if (entry.kind === "directory") {
      const child = native.pinAt(parent.fd, basename(path), false);
      try {
        if (child.dev !== entry.dev || child.ino !== entry.ino) throw new WorkspaceConflictError("Directory changed while resolving identity.");
        return { entry: { ...child, kind: "directory" }, parent: identity };
      } finally { native.close(child.fd); }
    }
    return { entry, parent: identity };
  } finally { if (parent) native.close(parent.fd); native.close(pin.fd); }
}

/** Validation only. Callers must use descriptor-based operations, not open the returned string. */
export async function safePath(root: string, path: string, options: { createParents?: boolean; allowEmpty?: boolean; rootIdentity?: DirectoryIdentity } = {}): Promise<string> {
  safeRelative(path, options.allowEmpty);
  if (options.createParents) {
    const native = nativeSafety(); const pin = pinDirectory(root, options.rootIdentity);
    try { const parent = native.pinAt(pin.fd, dirname(path) === "." ? "" : dirname(path), true); native.close(parent.fd); }
    finally { native.close(pin.fd); }
  }
  sourceEntry(root, path, options);
  return join(root, path);
}

export async function enumerate(root: string, include: (path: string, directory: boolean) => boolean | Promise<boolean>, options: SourceOptions & {
  signal?: AbortSignal; rejectUnsafe?: boolean; skipHardlinks?: boolean;
  prefix?: string; skip?: (path: string) => boolean;
  verifyPrefix?: (entry: NativeEntry, parent: DirectoryIdentity) => void;
  onFile?: (path: string, entry: NativeEntry, parent: DirectoryPin) => void | Promise<void>;
  budget?: EnumerationBudget;
} = {}): Promise<string[]> {
  const native = nativeSafety();
  const pin = pinDirectory(root, options.rootIdentity);
  const result: string[] = [];
  const visit = async (directory: DirectoryPin, prefix: string): Promise<void> => {
    options.signal?.throwIfAborted();
    const budget = options.budget;
    if (budget && prefix && prefix.split("/").length > budget.maxDepth) throw new WorkspaceBudgetError("Workspace enumeration exceeds its directory-depth budget.");
    let names: string[];
    try { names = budget ? native.list(directory.fd, budget.maxEntries - budget.entries) : native.list(directory.fd); }
    catch (error) {
      if (isCode(error, "E2BIG")) throw new WorkspaceBudgetError("Workspace enumeration exceeds its directory-entry budget.");
      throw error;
    }
    if (budget) budget.entries += names.length;
    for (const name of names.sort((a, b) => a.localeCompare(b, "en"))) {
      safeRelative(name);
      options.signal?.throwIfAborted();
      await visitEntry(directory, name, prefix ? `${prefix}/${name}` : name);
    }
  };
  const visitEntry = async (directory: DirectoryPin, name: string, path: string): Promise<void> => {
    if (options.skip?.(path)) return;
    const budget = options.budget;
    if (budget && path.split("/").length > budget.maxDepth) throw new WorkspaceBudgetError("Workspace enumeration exceeds its directory-depth budget.");
    if (budget && budget.inspections >= budget.maxInspections) throw new WorkspaceBudgetError("Workspace enumeration exceeds its inspection budget.");
    if (budget) budget.inspections++;
    const entry = native.inspect(directory.fd, name, false, 0);
    if (path === options.prefix) options.verifyPrefix?.(entry, { dev: directory.dev, ino: directory.ino });
    if (entry.kind === "absent") return;
    if (entry.kind !== "directory" && entry.kind !== "file") {
      if (options.rejectUnsafe || (entry.kind === "hardlink" && !options.skipHardlinks)) throw new WorkspaceError(`Unsafe staged entry (symlink/hardlink/special): ${path}`);
      return;
    }
    if (!await include(path, entry.kind === "directory")) return;
    if (entry.kind === "directory") {
      if (budget && path.split("/").length >= budget.maxDepth) {
        const child = native.pinAt(directory.fd, name, false);
        try {
          if (child.dev !== entry.dev || child.ino !== entry.ino) throw new WorkspaceConflictError(`Directory changed during enumeration: ${path}`);
          let names: string[];
          try { names = native.list(child.fd, budget.maxEntries - budget.entries); }
          catch (error) {
            if (isCode(error, "E2BIG")) throw new WorkspaceBudgetError("Workspace enumeration exceeds its directory-entry budget.");
            throw error;
          }
          budget.entries += names.length;
          if (names.length) throw new WorkspaceBudgetError("Workspace enumeration exceeds its directory-depth budget.");
        } finally { native.close(child.fd); }
      } else {
        const child = native.pinAt(directory.fd, name, false);
        try {
          if (child.dev !== entry.dev || child.ino !== entry.ino) throw new WorkspaceConflictError(`Directory changed during enumeration: ${path}`);
          await visit(child, path);
        } finally { native.close(child.fd); }
      }
    } else { await options.onFile?.(path, entry, directory); result.push(path); }
  };
  try {
    const prefix = options.prefix ?? "";
    safeRelative(prefix, true);
    if (options.budget && prefix && prefix.split("/").length > options.budget.maxDepth) throw new WorkspaceBudgetError("Workspace enumeration exceeds its directory-depth budget.");
    options.signal?.throwIfAborted();
    if (!prefix) await visit(pin, "");
    else {
      let parent: DirectoryPin;
      try { parent = native.pinAt(pin.fd, dirname(prefix) === "." ? "" : dirname(prefix), false); }
      catch (error) { if (isCode(error, "ENOENT")) return []; throw error; }
      try { await visitEntry(parent, basename(prefix), prefix); }
      finally { native.close(parent.fd); }
    }
    return result.sort();
  } finally { native.close(pin.fd); }
}

function pinParentChain(root: DirectoryPin, components: readonly string[], visit: (pin: DirectoryPin, index: number) => void): DirectoryPin {
  const native = nativeSafety();
  let parent = native.pinAt(root.fd, "", false);
  try {
    for (const [index, component] of components.entries()) {
      const child = native.pinAt(parent.fd, component, false);
      native.close(parent.fd);
      parent = child;
      visit(parent, index);
    }
    return parent;
  } catch (error) { native.close(parent.fd); throw error; }
}

export async function readSource(root: string, path: string, maximum: number, options: SourceOptions & {
  verifyFile?: (entry: NativeEntry, parent: DirectoryIdentity) => void;
  maxStaleRetries?: number;
  /** Register a check of the exact captured ancestry to run before disclosing bytes or size. */
  bindParent?: (verify: () => void) => void;
} = {}): Promise<{ bytes: Buffer; mode: number; entry: NativeEntry; parent: DirectoryIdentity }> {
  safeRelative(path);
  const native = nativeSafety();
  const pin = pinDirectory(root, options.rootIdentity);
  let parent: DirectoryPin | undefined;
  try {
    const parentPath = dirname(path) === "." ? "" : dirname(path);
    if (options.bindParent) {
      const components = parentPath ? parentPath.split("/") : [];
      const ancestors: DirectoryIdentity[] = [];
      parent = pinParentChain(pin, components, ({ dev, ino }) => ancestors.push({ dev, ino }));
      const rootIdentity = { dev: pin.dev, ino: pin.ino };
      options.bindParent(() => {
        try {
          const reopened = pinDirectory(root, rootIdentity);
          try {
            const current = pinParentChain(reopened, components, ({ dev, ino }, index) => {
              if (dev !== ancestors[index]!.dev || ino !== ancestors[index]!.ino) throw new WorkspaceConflictError("Read ancestor identity changed.");
            });
            native.close(current.fd);
          } finally { native.close(reopened.fd); }
        } catch (error) { throw new WorkspaceConflictError("Read parent changed during capture.", { cause: error }); }
      });
    } else parent = native.pinAt(pin.fd, parentPath, false);
    const identity = { dev: parent.dev, ino: parent.ino };
    const leaf = basename(path);
    if (options.verifyFile) options.verifyFile(native.inspect(parent.fd, leaf, false, 0), identity);
    // An oversized error does not carry verifiable metadata from the opened file.
    const entry = readPinnedFile(parent.fd, leaf, maximum, { ...(options.sizeDiagnostics && !options.verifyFile ? { sizeDiagnostics: true } : {}),
      ...(options.maxStaleRetries !== undefined ? { maxStaleRetries: options.maxStaleRetries } : {}) });
    options.verifyFile?.(entry, identity);
    if (entry.mode === undefined) throw new StoreError("Source mode is missing.");
    return { bytes: entry.bytes, mode: entry.mode, entry, parent: identity };
  } finally { if (parent) native.close(parent.fd); native.close(pin.fd); }
}
