import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { realpath } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { promisify } from "node:util";
import { nativeSafety } from "../../native/index.ts";
import type { DirectoryPin } from "../../native/index.ts";
import { openAtomicJsonStore } from "../store/atomic-json.ts";
import { assertDirectory, ensurePrivateDirectory, inside, isCode, pinDirectory, readPinnedFile, readRegularFile, withFileLock } from "../store/files.ts";
import type { JsonObject } from "../types.ts";
import type { DirectoryIdentity } from "../store/files.ts";
import { protectedRelative, safeRelative, WorkspaceError } from "./paths.ts";

export class GitWorkspaceError extends WorkspaceError {}
export interface GitInvocation {
  readonly executable: string;
  readonly args: readonly string[];
  readonly cwd: string;
  readonly env: Readonly<Record<string, string>>;
  readonly timeoutMs: number;
  readonly maxOutputBytes: number;
  readonly stdin?: string;
  /** Child preparation cancellation; implementations must settle after process exit. */
  readonly signal?: AbortSignal;
}
export interface GitProcess { run(invocation: GitInvocation): Promise<{ readonly exitCode: number; readonly stdout: string; readonly stderr: string }> }
/** Trusted broker process port only; never route model commands/arguments into it. */
export const execFileGitProcess: GitProcess = {
  async run(input) {
    try {
      input.signal?.throwIfAborted();
      const running = promisify(execFile)(input.executable, [...input.args], { cwd: input.cwd, env: { ...input.env },
        encoding: "utf8", timeout: input.timeoutMs, maxBuffer: input.maxOutputBytes, windowsHide: true, shell: false });
      const child = running.child;
      if (input.stdin !== undefined) {
        child.stdin?.on("error", () => { /* Git's bounded completion determines success. */ });
        child.stdin?.end(input.stdin);
      }
      if (!input.signal) {
        const output = await running;
        return { exitCode: 0, stdout: output.stdout, stderr: output.stderr };
      }
      const closed = new Promise<void>(resolve => child.once("close", () => resolve()));
      const abort = () => { try { child.kill("SIGKILL"); } catch { /* Confirm through close below. */ } };
      input.signal.addEventListener("abort", abort, { once: true });
      try {
        const output = await running;
        await closed;
        input.signal.throwIfAborted();
        return { exitCode: 0, stdout: output.stdout, stderr: output.stderr };
      } catch (error) {
        if (input.signal.aborted) {
          abort();
          await closed;
          throw input.signal.reason ?? error;
        }
        await closed;
        throw error;
      } finally { input.signal.removeEventListener("abort", abort); }
    } catch (error) {
      if (input.signal?.aborted) throw input.signal.reason ?? error;
      if (error && typeof error === "object" && "code" in error && typeof error.code === "number" && "stdout" in error && "stderr" in error) {
        return { exitCode: error.code, stdout: String(error.stdout), stderr: String(error.stderr) };
      }
      throw new GitWorkspaceError("Trusted Git process could not run or exceeded its resource limit.", { cause: error });
    }
  },
};
export interface GitIgnoreSnapshot {
  /** Sealed, broker-owned copies made before launch, never the live checkout or command view.
   * Git admin contains a scrubbed config, captured index and info/exclude. The worktree
   * contains the captured .gitignore hierarchy; excludesFile is an optional captured global file.
   */
  readonly workTree: string;
  readonly gitDirectory: string;
  readonly excludesFile?: string;
  verify(): Promise<void>;
}

const ignoreEnv = Object.freeze({ PATH: "/usr/bin:/bin", HOME: "/nonexistent", XDG_CONFIG_HOME: "/nonexistent", LC_ALL: "C",
  GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_SYSTEM: "/dev/null", GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_COUNT: "0",
  GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0", GIT_ALLOW_PROTOCOL: "", GIT_NO_LAZY_FETCH: "1", GIT_NO_REPLACE_OBJECTS: "1" });
const ignoreArgs = (workTree: string, gitDirectory: string, excludesFile = "/dev/null") =>
  ["--no-optional-locks", "--git-dir", gitDirectory, "--work-tree", workTree, "-c", "core.fsmonitor=false", "-c", `core.excludesFile=${excludesFile}`];

/** Classify only new candidate paths. Append `/` for directory candidates absent from the sealed worktree.
 * Results retain the spelling supplied by the caller. The index-aware default preserves tracked paths.
 */
export async function classifyGitIgnoredPaths(snapshot: GitIgnoreSnapshot | undefined, paths: readonly string[], process: GitProcess = execFileGitProcess, signal?: AbortSignal): Promise<ReadonlySet<string>> {
  if (!snapshot || !paths.length) return new Set();
  const { workTree, gitDirectory, excludesFile = "/dev/null" } = snapshot;
  if (![workTree, gitDirectory, excludesFile].every(path => isAbsolute(path) && !path.includes("\0")) || paths.length > 100000) throw new GitWorkspaceError("Invalid Git ignore snapshot or path count.");
  const candidates = new Set(paths);
  const ignored = new Set<string>();
  const args = [...ignoreArgs(workTree, gitDirectory, excludesFile), "check-ignore", "-z", "--stdin"];
  const all = [...candidates];
  let bytes = 0;
  const deadline = performance.now() + 10_000;
  await snapshot.verify();
  for (let index = 0; index < all.length; index += 1024) {
    signal?.throwIfAborted();
    const batch = new Map<string, string>();
    for (const path of all.slice(index, index + 1024)) {
      const components = (path.endsWith("/") ? path.slice(0, -1) : path).split("/");
      const length = Buffer.byteLength(path);
      if (length > 4096 || path.includes("\0") || components.some(part => !part || part === "." || part === ".." || part.toLowerCase() === ".git")) throw new GitWorkspaceError("Unsafe Git ignore candidate.");
      if ((bytes += length + 3) > 16 * 1024 * 1024) throw new GitWorkspaceError("Git ignore candidates exceed their byte limit.");
      batch.set(`./${path}`, path);
    }
    const remaining = Math.floor(deadline - performance.now());
    if (remaining < 1) throw new GitWorkspaceError("Git ignore classification exceeded its time limit.");
    const result = await process.run({ executable: "/usr/bin/git", args, cwd: workTree, env: ignoreEnv, timeoutMs: Math.min(remaining, 2000), maxOutputBytes: 5 * 1024 * 1024,
      stdin: [...batch.keys()].join("\0") + "\0" });
    if (result.stderr || (result.exitCode === 1 ? !!result.stdout : result.exitCode !== 0 || !result.stdout.endsWith("\0"))) throw new GitWorkspaceError("Git ignore classification failed.");
    for (const name of result.stdout.split("\0").slice(0, -1)) {
      const path = batch.get(name);
      if (!path || ignored.has(path)) throw new GitWorkspaceError("Unexpected Git ignore classification output.");
      ignored.add(path);
    }
  }
  await snapshot.verify();
  signal?.throwIfAborted();
  return ignored;
}

export interface GitPrepareInput {
  readonly sourceDirectory: string;
  readonly stagedDirectory: string;
  readonly copyId: string;
  /** A child's metadata lineage, not a .git pointer inside its parent's mounted stage. */
  readonly baseRegistrationId?: string;
  /** Strict sparse binding captured before staging; prepare re-discovers and checks it. */
  readonly expectedCheckout?: GitCheckoutBinding;
  readonly signal?: AbortSignal;
}
export type GitPreparation = { readonly kind: "directory" } | { readonly kind: "git"; readonly registration: GitRegistration };
/** Legacy prepare hooks returning void remain supported; concrete adapters return their real result. */
export interface GitWorkspaceAdapter {
  detect?(sourceDirectory: string): Promise<boolean>;
  prepare(input: GitPrepareInput): Promise<GitPreparation | void>;
}
export interface GitRegistration {
  readonly id: string;
  readonly copyId: string;
  readonly sourceDirectory: string;
  readonly stagedDirectory: string;
  readonly stagedIdentity: { readonly dev: string; readonly ino: string };
  readonly repositoryDirectory: string;
  readonly commit: string;
  readonly objectFormat: "sha1" | "sha256";
  readonly status: "preparing" | "ready" | "cleaning" | "removed" | "recovery-required";
  readonly parentRegistrationId?: string;
  readonly worktreeGitDirectory?: string;
  readonly reason?: string;
}
export interface ManagedGitAdapter extends GitWorkspaceAdapter {
  prepare(input: GitPrepareInput): Promise<GitPreparation>;
  validate(registrationId: string): Promise<GitRegistration>;
  /** Read-only strict-isolation preflight: ready registration plus a quiescent private repository. prepare() rechecks under its lock. */
  validateLineage(registrationId: string): Promise<GitRegistration>;
  listRegistrations(copyId?: string): Promise<readonly GitRegistration[]>;
  /** Explicit destructive broker GC only; callback must stop clients and prove the stage is unmounted. */
  cleanup(registrationId: string, options: { discardDraft: true; assertQuiescent: (registration: GitRegistration) => Promise<void> }): Promise<void>;
  close(): Promise<void>;
}
export interface GitAdapterOptions {
  readonly projectDirectory: string;
  readonly privateDirectory: string;
  readonly copiesDirectory: string;
  readonly process?: GitProcess;
  readonly executable?: string;
  readonly timeoutMs?: number;
  readonly lockTimeoutMs?: number;
  readonly maxObjectBytes?: number;
  readonly maxObjectFiles?: number;
}
interface State { schemaVersion: 1; registrations: Record<string, GitRegistration> }
const idFor = (input: GitPrepareInput): string => createHash("sha256").update(JSON.stringify([input.copyId, input.stagedDirectory])).digest("hex");
const oid = (value: string): boolean => /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u.test(value) && !/^0+$/u.test(value);
const reference = (value: string): boolean => value.startsWith("refs/") && !value.endsWith("/") && !value.includes("//") &&
  !value.endsWith(".") && !value.includes("..") && !value.includes("@{") && !/[\x00-\x20\x7f~^:?*\[\]\\]/u.test(value) &&
  value.split("/").every((part) => part.length > 0 && !part.startsWith(".") && !part.endsWith(".lock"));
const decodeGitMetadata = (bytes: Buffer): string => {
  try { return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes); }
  catch (error) { throw new GitWorkspaceError("Git metadata is not valid UTF-8.", { cause: error }); }
};
const optionalRead = async (path: string, maximum = 1024 * 1024): Promise<string | undefined> => {
  try { return decodeGitMetadata(await readRegularFile(path, maximum)); }
  catch (error) { if (isCode(error, "ENOENT")) return undefined; throw error; }
};
const packedRefsLimit = 1024 * 1024;
const optionalReadPackedRefs = async (path: string): Promise<string | undefined> => {
  try { return decodeGitMetadata(await readRegularFile(path, packedRefsLimit, { sizeDiagnostics: true })); }
  catch (error) {
    if (isCode(error, "ENOENT")) return undefined;
    if (isCode(error, "EFBIG")) throw new GitWorkspaceError(`Git packed-refs exceeds the ${packedRefsLimit}-byte read limit.`, { cause: error });
    throw error;
  }
};
function parsePackedRefs(text: string): Map<string, string> {
  const malformed = () => new GitWorkspaceError("Malformed Git packed-refs file.");
  const refs = new Map<string, string>();
  if (text.length > 0 && !text.endsWith("\n")) throw malformed();
  const lines = text.split("\n");
  if (lines.at(-1) === "") lines.pop();
  const features = new Set<string>();
  let previousRef: string | undefined;
  let previousSortedRef: string | undefined;
  let objectIdLength: number | undefined;
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index]!;
    if (index === 0 && line.startsWith("# pack-refs with:")) {
      const suffix = line.slice("# pack-refs with:".length);
      if (suffix && !/^ +/u.test(suffix)) throw malformed();
      const trimmed = suffix.trim();
      const values = trimmed ? trimmed.split(/ +/u) : [];
      if (values.some(value => !["peeled", "fully-peeled", "sorted"].includes(value)) || new Set(values).size !== values.length) throw malformed();
      for (const value of values) features.add(value);
      continue;
    }
    if (!line || line.includes("\r") || line.startsWith("#")) throw malformed();
    if (line.startsWith("^")) {
      const peeled = line.slice(1);
      if (!previousRef || !oid(peeled) ||
          (objectIdLength !== undefined && peeled.length !== objectIdLength)) throw malformed();
      previousRef = undefined;
      continue;
    }
    const separator = line.indexOf(" ");
    const hash = line.slice(0, separator);
    const ref = line.slice(separator + 1);
    if (separator <= 0 || separator !== line.lastIndexOf(" ") || !oid(hash) || !reference(ref) ||
        (objectIdLength !== undefined && hash.length !== objectIdLength)) throw malformed();
    if (refs.has(ref)) throw new GitWorkspaceError("Duplicate packed Git reference.");
    if (features.has("sorted") && previousSortedRef !== undefined && Buffer.compare(Buffer.from(ref), Buffer.from(previousSortedRef)) <= 0) throw malformed();
    objectIdLength ??= hash.length;
    refs.set(ref, hash);
    previousRef = ref;
    previousSortedRef = ref;
  }
  return refs;
}
function pointer(text: string | undefined, prefix: string): string {
  if (!text || !text.startsWith(prefix) || !text.endsWith("\n") || /[\0\r\n]/u.test(text.slice(0, -1))) throw new GitWorkspaceError("Malformed Git metadata pointer.");
  const value = text.slice(prefix.length, -1);
  if (!value) throw new GitWorkspaceError("Empty Git metadata pointer.");
  return value;
}

/** The original repository's config, index, hooks and refs are never opened by a Git process. */
interface GitCheckout { marker: string; root: string; gitDirectory: string; common: string; rootIdentity: DirectoryIdentity; adminIdentity: DirectoryIdentity; commonIdentity: DirectoryIdentity; objectsIdentity: DirectoryIdentity; indexStamp?: string; commit?: string }
export interface GitCheckoutBinding {
  readonly sourceDirectory: string;
  readonly sourceIdentity: DirectoryIdentity;
  readonly marker: string;
  readonly commit: string;
  readonly root: string;
  readonly gitDirectory: string;
  readonly common: string;
  readonly rootIdentity: DirectoryIdentity;
  readonly adminIdentity: DirectoryIdentity;
  readonly commonIdentity: DirectoryIdentity;
  readonly objectsIdentity: DirectoryIdentity;
  readonly indexStamp: string;
}
async function discover(project: string, source: string, bindCheckout?: false): Promise<{ common: string; commit: string } | undefined>;
async function discover(project: string, source: string, bindCheckout: true, limitToProject?: boolean, strictBinding?: boolean): Promise<GitCheckout | undefined>;
async function discover(project: string, source: string, bindCheckout = false, limitToProject = false, strictBinding = false): Promise<{ common: string; commit: string } | GitCheckout | undefined> {
  if (!isAbsolute(source) || !inside(project, source, true)) throw new GitWorkspaceError("Git source is outside the project.");
  const native = nativeSafety();
  let location = source;
  let gitDirectory: string;
  let rootIdentity: DirectoryIdentity;
  for (;;) {
    const root = native.pin(location);
    try {
      const marker = native.inspect(root.fd, ".git", false, 0);
      if (marker.kind !== "absent") {
        rootIdentity = { dev: root.dev, ino: root.ino };
        if (marker.kind === "directory") gitDirectory = join(location, ".git");
        else if (marker.kind === "file") gitDirectory = resolve(location, pointer(decodeGitMetadata(readPinnedFile(root.fd, ".git", 4096).bytes), "gitdir: "));
        else throw new GitWorkspaceError("Git registration pointer must not be a symlink, hard link or special file.");
        break;
      }
    } finally { native.close(root.fd); }
    if (((!bindCheckout || limitToProject) && location === project) || dirname(location) === location) return undefined;
    location = dirname(location);
  }
  // Binding mode encloses both administrative and shared metadata within the discovered checkout root.
  // Ordinary checkout-marker discovery intentionally searches enclosing directories: a project nested
  // inside a repository is still part of that checkout. Strict sparse binding separately caps search at project.
  const boundary = bindCheckout ? location : project;
  const safeMetadata = (path: string) => inside(boundary, path) && (!bindCheckout ||
    !protectedRelative(relative(boundary, path).split("/").filter(part => part !== ".git").join("/")));
  if (!safeMetadata(gitDirectory)) throw new GitWorkspaceError("Git metadata outside the project or inside protected paths is not supported.");
  await assertDirectory(gitDirectory);
  const commonPointer = await optionalRead(join(gitDirectory, "commondir"), 4096);
  const common = commonPointer === undefined ? gitDirectory : resolve(gitDirectory, pointer(commonPointer, ""));
  if (!safeMetadata(common)) throw new GitWorkspaceError("Shared Git metadata outside the project or inside protected paths is not supported.");
  const commonPin = native.pin(common);
  const commonIdentity = { dev: commonPin.dev, ino: commonPin.ino };
  let objectsIdentity!: DirectoryIdentity;
  try {
    if (native.inspect(commonPin.fd, "reftable", false, 0).kind !== "absent") throw new GitWorkspaceError("Reftable repositories are not supported by this adapter.");
    for (const name of ["objects", "refs"]) { const pin = native.pinAt(commonPin.fd, name, false); if (name === "objects") objectsIdentity = { dev: pin.dev, ino: pin.ino }; native.close(pin.fd); }
  } finally { native.close(commonPin.fd); }
  const markerData: unknown[] = [];
  const stamp = (directory: string, relative: string): void => {
    const root = native.pin(directory);
    let parent: DirectoryPin | undefined;
    try {
      const prefix = dirname(relative);
      if (prefix !== ".") parent = native.pinAt(root.fd, prefix, false);
      const entry = native.inspect((parent ?? root).fd, relative.split("/").at(-1)!, false, 0);
      if (entry.kind !== "file" && entry.kind !== "absent") throw new GitWorkspaceError("Unsafe Git checkout metadata entry.");
      markerData.push([directory, relative, root.dev, root.ino, entry]);
    } catch (error) { if (isCode(error, "ENOENT")) markerData.push([directory, relative, "missing"]); else throw error; }
    finally { if (parent) native.close(parent.fd); native.close(root.fd); }
  };
  let adminIdentity!: DirectoryIdentity;
  let indexStamp: string | undefined;
  if (bindCheckout) {
    const pin = native.pin(gitDirectory);
    try {
      adminIdentity = { dev: pin.dev, ino: pin.ino };
      for (const name of ["HEAD.lock", "index.lock"]) {
        if (native.inspect(pin.fd, name, false, 0).kind !== "absent") throw new GitWorkspaceError("Git checkout/index mutation is in progress.");
      }
    } finally { native.close(pin.fd); }
    for (const name of ["HEAD", "logs/HEAD", "commondir", "gitdir"]) stamp(gitDirectory, name);
    const index = native.pin(gitDirectory);
    try {
      const entry = native.inspect(index.fd, "index", false, 0);
      if (entry.kind !== "file" && entry.kind !== "absent") {
        throw new GitWorkspaceError("Git checkout index must not be a directory, link, or special file.");
      }
      if (strictBinding) indexStamp = createHash("sha256").update(JSON.stringify(entry)).digest("hex");
    } finally { native.close(index.fd); }
  }
  const result = (commit: string | undefined) => bindCheckout
    ? { root: location, gitDirectory, common, rootIdentity, adminIdentity, commonIdentity, objectsIdentity, ...(indexStamp ? { indexStamp } : {}), ...(commit ? { commit } : {}),
            marker: createHash("sha256").update(JSON.stringify([location, gitDirectory, common, commit, markerData])).digest("hex") }
    : commit ? { common, commit } : undefined;
  let head = await optionalRead(join(gitDirectory, "HEAD"), 4096);
  if (head === undefined) throw new GitWorkspaceError("Git repository has no HEAD metadata.");
  for (let depth = 0; depth < 8; depth++) {
    const value = head.replace(/[ \t\n\r\f\v]+$/u, "");
    if (bindCheckout) markerData.push(value);
    if (oid(value)) return result(value);
    if (!value.startsWith("ref: ") || !reference(value.slice(5))) throw new GitWorkspaceError("Malformed Git HEAD/reference.");
    const ref = value.slice(5);
    if (["refs/bisect/", "refs/rewritten/", "refs/worktree/"].some(prefix => ref.startsWith(prefix))) {
      throw new GitWorkspaceError("Per-worktree Git references are not supported by this adapter.");
    }
    const parts = ref.split("/");
    const refRoot = native.pin(common);
    let parent = refRoot;
    let owned: DirectoryPin | undefined;
    try {
      for (const part of parts.slice(0, -1)) {
        const next = native.pinAt(parent.fd, part, false);
        if (owned) native.close(owned.fd);
        owned = next;
        parent = next;
      }
      let entry: ReturnType<typeof native.inspect>;
      for (let attempt = 0; ; attempt++) {
        try { entry = native.inspect(parent.fd, parts.at(-1)!, true, 4096); break; }
        catch (error) {
          if (isCode(error, "ESTALE") && attempt < 3) continue;
          throw error;
        }
      }
      if (entry.kind === "file") head = decodeGitMetadata(entry.bytes!);
      else if (entry.kind === "directory" || entry.kind === "absent") head = undefined;
      else throw new GitWorkspaceError("Unsafe Git loose reference entry.");
    } catch (error) {
      if (isCode(error, "ENOENT")) head = undefined;
      else throw error;
    } finally { if (owned) native.close(owned.fd); native.close(refRoot.fd); }
    if (head === undefined) {
      const packed = await optionalReadPackedRefs(join(common, "packed-refs"));
      const hash = packed === undefined ? undefined : parsePackedRefs(packed).get(ref);
      if (hash !== undefined) return result(hash);
      if (ref.startsWith("refs/heads/")) return result(undefined); // Unborn HEAD: no Git writes or pretend worktree.
      throw new GitWorkspaceError("Git HEAD points to a missing non-branch reference.");
    }
  }
  throw new GitWorkspaceError("Git symbolic-reference cycle or excessive depth.");
}

/** Read real checkout metadata without running Git or taking a Git lock. */
export async function checkoutMarker(project: string, source: string): Promise<string> {
  return (await discover(project, source, true))?.marker ?? "no-git";
}

/** One coherent sparse strict binding: approved source inode, checkout marker/commit, metadata roots, objects and index. */
export async function bindGitCheckout(project: string, sourceDirectory: string, expectedMarker: string, expectedSourceIdentity: DirectoryIdentity): Promise<GitCheckoutBinding> {
  const checkout = await discover(project, sourceDirectory, true, true, true);
  if (!checkout?.commit || checkout.marker !== expectedMarker) throw new GitWorkspaceError("Approved sparse root is not the expected committed Git checkout.");
  const source = nativeSafety().pin(sourceDirectory);
  try {
    if (source.dev !== expectedSourceIdentity.dev || source.ino !== expectedSourceIdentity.ino) throw new GitWorkspaceError("Approved sparse root identity changed.");
    if (!checkout.indexStamp) throw new GitWorkspaceError("Strict Git binding could not stamp the checkout index.");
    return Object.freeze({ sourceDirectory, sourceIdentity: { dev: source.dev, ino: source.ino }, marker: checkout.marker,
      commit: checkout.commit, root: checkout.root, gitDirectory: checkout.gitDirectory, common: checkout.common,
      rootIdentity: checkout.rootIdentity, adminIdentity: checkout.adminIdentity, commonIdentity: checkout.commonIdentity,
      objectsIdentity: checkout.objectsIdentity, indexStamp: checkout.indexStamp });
  } finally { nativeSafety().close(source.fd); }
}

export function validateGitObjectLayout(binding: GitCheckoutBinding, signal?: AbortSignal): void {
  signal?.throwIfAborted();
  const native = nativeSafety();
  const common = pinDirectory(binding.common, binding.commonIdentity);
  try {
    const objects = native.pinAt(common.fd, "objects", false);
    try {
      if (objects.dev !== binding.objectsIdentity.dev || objects.ino !== binding.objectsIdentity.ino) throw new GitWorkspaceError("Bound Git objects directory identity changed.");
      for (const prefix of native.list(objects.fd)) {
        signal?.throwIfAborted();
        if (prefix === "info") {
          const info = native.pinAt(objects.fd, prefix, false);
          try {
            for (const name of ["alternates", "http-alternates"]) {
              signal?.throwIfAborted();
              if (native.inspect(info.fd, name, false, 0).kind !== "absent") throw new GitWorkspaceError("Git object alternates are not supported.");
            }
          } finally { native.close(info.fd); }
          continue;
        }
        if (prefix !== "pack" && !/^[a-f0-9]{2}$/u.test(prefix)) continue;
        const directory = native.pinAt(objects.fd, prefix, false);
        try {
          for (const leaf of native.list(directory.fd)) {
            signal?.throwIfAborted();
            const entry = native.inspect(directory.fd, leaf, false, 0);
            if (entry.kind !== "file" || (prefix === "pack" && leaf.endsWith(".promisor"))) {
              throw new GitWorkspaceError("Unsafe or partial Git object layout is not supported.");
            }
          }
        } finally { native.close(directory.fd); }
      }
    } finally { native.close(objects.fd); }
  } finally { native.close(common.fd); }
  signal?.throwIfAborted();
}

export function assertSameGitCheckoutBinding(expected: GitCheckoutBinding, actual: GitCheckoutBinding): void {
  const identity = (left: DirectoryIdentity, right: DirectoryIdentity) => left.dev === right.dev && left.ino === right.ino;
  if (expected.sourceDirectory !== actual.sourceDirectory || expected.marker !== actual.marker || expected.commit !== actual.commit ||
      expected.root !== actual.root || expected.gitDirectory !== actual.gitDirectory || expected.common !== actual.common ||
      expected.indexStamp !== actual.indexStamp || !identity(expected.sourceIdentity, actual.sourceIdentity) ||
      !identity(expected.rootIdentity, actual.rootIdentity) || !identity(expected.adminIdentity, actual.adminIdentity) ||
      !identity(expected.commonIdentity, actual.commonIdentity) || !identity(expected.objectsIdentity, actual.objectsIdentity)) {
    throw new GitWorkspaceError("Bound Git checkout identity changed during strict preparation.");
  }
}

export interface GitIgnoreCaptureInput {
  readonly checkout: string;
  readonly source: string;
  readonly sourceIdentity: DirectoryIdentity;
  /** Fresh, empty, broker-owned staging directory outside the checkout and every runnable mount. Caller owns cleanup. */
  readonly directory: string;
  readonly directoryIdentity: DirectoryIdentity;
  readonly expectedCheckoutMarker: string;
  readonly permitRead: (path: string, directory: boolean) => boolean | Promise<boolean>;
  readonly isProtected?: ((path: string) => boolean) | undefined;
  /** Optional authorization for inherited rules outside source, using checkout-relative paths. */
  readonly permitAncestorRule?: (path: string) => boolean | Promise<boolean>;
  readonly signal?: AbortSignal | undefined;
}
export interface GitIgnoreCapture {
  classify(paths: readonly { readonly path: string; readonly directory: boolean }[], signal?: AbortSignal): Promise<ReadonlySet<string>>;
}

/** Capture before launch; classification never reads the real checkout or the command view. */
export async function captureGitIgnoreSnapshot(input: GitIgnoreCaptureInput, process: GitProcess = execFileGitProcess): Promise<GitIgnoreCapture | undefined> {
  const { checkout, source, directory, signal } = input;
  signal?.throwIfAborted();
  const disjoint = !inside(checkout.toLowerCase(), directory.toLowerCase(), true) && !inside(directory.toLowerCase(), checkout.toLowerCase(), true);
  if (!disjoint || !inside(checkout, source, true) || (await Promise.all([checkout, source, directory].map(path => realpath(path))))
    .some((path, i) => path !== [checkout, source, directory][i])) throw new GitWorkspaceError("Git ignore capture requires disjoint canonical roots.");
  const native = nativeSafety();
  const sourcePin = pinDirectory(source, input.sourceIdentity);
  try {
    const git = await discover(checkout, source, true, true);
    if ((git?.marker ?? "no-git") !== input.expectedCheckoutMarker) throw new GitWorkspaceError("Git checkout changed before ignore capture.");
    if (!git) {
      native.close(pinDirectory(source, input.sourceIdentity).fd);
      return undefined;
    }
    const prefix = relative(git.root, source);
    safeRelative(prefix, true);
    const stage = pinDirectory(directory, input.directoryIdentity, true);
    const same = (a: DirectoryIdentity, b: DirectoryIdentity) => a.dev === b.dev && a.ino === b.ino;
    const stamp = (path: string, id: DirectoryIdentity) => { native.close(pinDirectory(path, id, true).fd); };
    let entries = 0, ruleBytes = 0, ruleCount = 0;
    const read = (pin: DirectoryPin, leaf: string, max: number): Buffer | undefined => {
      try { return readPinnedFile(pin.fd, leaf, max).bytes; }
      catch (error) { if (isCode(error, "ENOENT")) return undefined; throw error; }
    };
    const dir = (pin: DirectoryPin, path: string, action: (child: DirectoryPin) => void) => {
      const child = native.pinAt(pin.fd, path, true);
      try { action(child); } finally { native.close(child.fd); }
    };
    try {
      if (same(stage, sourcePin) || native.list(stage.fd).length) throw new GitWorkspaceError("Git ignore staging must be empty and disjoint.");
      const gitDirectory = join(directory, "admin"), workTree = join(directory, "tree");
      let adminId!: DirectoryIdentity, treeId!: DirectoryIdentity;
      const origin = pinDirectory(git.gitDirectory, git.adminIdentity);
      let index: Buffer | undefined;
      let indexStamp: string;
      try {
        indexStamp = JSON.stringify(native.inspect(origin.fd, "index", false, 0));
        index = read(origin, "index", 32 * 1024 * 1024);
      } finally { native.close(origin.fd); }
      let format = "sha1";
      if (index) {
        if (index.length < 32 || index.subarray(0, 4).toString("ascii") !== "DIRC" || index.readUInt32BE(8) > 100000) {
          throw new GitWorkspaceError("Invalid or oversized Git index capture.");
        }
        const matches = (hash: string, length: number) => createHash(hash).update(index!.subarray(0, -length)).digest().equals(index!.subarray(-length));
        if (index.length >= 44 && matches("sha256", 32)) format = "sha256";
        else if (!matches("sha1", 20)) throw new GitWorkspaceError("Unsupported or corrupt Git index checksum.");
      }
      dir(stage, "admin", admin => {
        adminId = { dev: admin.dev, ino: admin.ino };
        dir(admin, "objects", () => {});
        dir(admin, "refs", () => {});
        native.create(admin.fd, "HEAD", Buffer.from("ref: refs/heads/sealed\n"), 0o600);
        native.create(admin.fd, "config", Buffer.from(format === "sha256" ? "[core]\nrepositoryFormatVersion = 1\n[extensions]\nobjectFormat = sha256\n" : "[core]\nrepositoryFormatVersion = 0\n"), 0o600);
        if (index) native.create(admin.fd, "index", index, 0o600);
        const common = pinDirectory(git.common, git.commonIdentity);
        try {
          let info: DirectoryPin;
          try { info = native.pinAt(common.fd, "info", false); }
          catch (error) { if (isCode(error, "ENOENT")) return; throw error; }
          try {
            const exclude = read(info, "exclude", 1024 * 1024);
            if (exclude) dir(admin, "info", target => native.create(target.fd, "exclude", exclude, 0o600));
          } finally { native.close(info.fd); }
        } finally { native.close(common.fd); }
      });
      const tree = native.pinAt(stage.fd, "tree", true);
      treeId = { dev: tree.dev, ino: tree.ino };
      const copyRule = async (pin: DirectoryPin, repoPath: string, allow: () => boolean | Promise<boolean>): Promise<void> => {
        const kind = native.inspect(pin.fd, ".gitignore", false, 0).kind;
        // Git does not follow working tree .gitignore symlinks.
        if (kind === "absent" || kind === "symlink" || kind === "directory" || !await allow()) return;
        signal?.throwIfAborted();
        if (++ruleCount > 4096) throw new GitWorkspaceError("Too many Git ignore rules files.");
        const bytes = readPinnedFile(pin.fd, ".gitignore", Math.min(1024 * 1024, 8 * 1024 * 1024 - ruleBytes)).bytes;
        ruleBytes += bytes.length;
        dir(tree, repoPath, target => native.create(target.fd, ".gitignore", bytes, 0o600));
      };
      const protectedPath = (path: string) => protectedRelative(path) || input.isProtected?.(path) === true;
      const visit = async (pin: DirectoryPin, path: string, depth: number): Promise<void> => {
        signal?.throwIfAborted();
        if (depth > 64 || Buffer.byteLength(path) > 4096) throw new GitWorkspaceError("Git ignore capture path exceeds its limit.");
        const rule = path ? `${path}/.gitignore` : ".gitignore";
        if (!protectedPath(rule)) await copyRule(pin, [prefix, path].filter(Boolean).join("/"), () => input.permitRead(rule, false));
        for (const leaf of native.list(pin.fd)) {
          signal?.throwIfAborted();
          if (++entries > 100000) throw new GitWorkspaceError("Git ignore capture exceeds its tree entry limit.");
          safeRelative(leaf);
          const name = path ? `${path}/${leaf}` : leaf;
          const absolute = join(source, name);
          if (protectedPath(name) || absolute === git.gitDirectory || absolute === git.common) continue;
          const entry = native.inspect(pin.fd, leaf, false, 0);
          if (entry.kind !== "directory" || !await input.permitRead(name, true)) continue;
          const child = native.pinAt(pin.fd, leaf, false);
          try {
            if (child.dev !== entry.dev || child.ino !== entry.ino) throw new GitWorkspaceError("Git ignore source directory changed during capture.");
            await visit(child, name, depth + 1);
          } finally { native.close(child.fd); }
        }
      };
      try {
        if (prefix) {
          const root = pinDirectory(git.root, git.rootIdentity);
          try {
            const parts = prefix.split("/");
            if (parts.length > 64 || Buffer.byteLength(prefix) > 4096) throw new GitWorkspaceError("Git ignore source prefix exceeds its limit.");
            for (let n = 0; n < parts.length; n++) {
              const path = parts.slice(0, n).join("/");
              const pin = native.pinAt(root.fd, path, false);
              try {
                const rule = relative(checkout, join(git.root, path, ".gitignore"));
                await copyRule(pin, path, async () => {
                  if (protectedRelative(rule) || input.isProtected?.(rule) === true || !await input.permitAncestorRule?.(rule)) throw new GitWorkspaceError("Inherited Git ignore rule is outside the authorized source.");
                  return true;
                });
              } finally { native.close(pin.fd); }
            }
          } finally { native.close(root.fd); }
        }
        await visit(sourcePin, "", 0);
      } finally { native.close(tree.fd); }
      const verify = async () => {
        stamp(directory, stage);
        stamp(workTree, treeId);
        stamp(gitDirectory, adminId);
      };
      await verify();
      if (index) {
        // Split indexes lack their shared backing file in this admin; sparse directory entries require objects.
        const result = await process.run({ executable: "/usr/bin/git", cwd: workTree, env: ignoreEnv, timeoutMs: 2000, maxOutputBytes: 16 * 1024 * 1024,
          args: [...ignoreArgs(workTree, gitDirectory), "ls-files", "--cached", "--stage", "--sparse", "-z"] });
        if (result.exitCode !== 0 || result.stderr || (result.stdout && !result.stdout.endsWith("\0")) ||
            result.stdout.split("\0").some(line => line.startsWith("040000 "))) throw new GitWorkspaceError("Unsupported Git index in sealed ignore capture.");
      }
      const current = await discover(checkout, source, true, true);
      if (!current || current.marker !== git.marker || !same(current.rootIdentity, git.rootIdentity) ||
          !same(current.adminIdentity, git.adminIdentity) || !same(current.commonIdentity, git.commonIdentity)) {
        throw new GitWorkspaceError("Git checkout changed during ignore capture.");
      }
      const admin = pinDirectory(git.gitDirectory, git.adminIdentity);
      try {
        if (JSON.stringify(native.inspect(admin.fd, "index", false, 0)) !== indexStamp) throw new GitWorkspaceError("Git index changed during ignore capture.");
      } finally { native.close(admin.fd); }
      native.close(pinDirectory(source, input.sourceIdentity).fd);
      await verify();
      signal?.throwIfAborted();
      const snapshot: GitIgnoreSnapshot = { workTree, gitDirectory, verify };
      return { async classify(paths, cancellation) {
        cancellation?.throwIfAborted();
        if (paths.length > 100000) throw new GitWorkspaceError("Too many Git ignore candidates.");
        const candidates = new Map<string, string>();
        let bytes = 0;
        for (const { path, directory } of paths) {
          safeRelative(path);
          const repoPath = `${prefix ? `${prefix}/` : ""}${path}${directory ? "/" : ""}`;
          if ((bytes += Buffer.byteLength(repoPath) + 3) > 16 * 1024 * 1024) throw new GitWorkspaceError("Git ignore candidates exceed their byte limit.");
          candidates.set(repoPath, path);
        }
        const ignored = await classifyGitIgnoredPaths(snapshot, [...candidates.keys()], process, cancellation);
        return new Set([...ignored].map(path => candidates.get(path)!));
      } };
    } finally { native.close(stage.fd); }
  } finally { native.close(sourcePin.fd); }
}

/** Copy only inert object data; never import config, alternates, promisor settings or source refs. */
function snapshotObjects(common: string, repository: string, expectedIdentity: DirectoryIdentity, maximum: number, maxFiles: number, signal?: AbortSignal): void {
  const native = nativeSafety(); const source = pinDirectory(join(common, "objects"), expectedIdentity); const destination = native.pin(join(repository, "objects"));
  let total = 0; let files = 0;
  const copy = (from: DirectoryPin, to: DirectoryPin, name: string): void => {
    signal?.throwIfAborted();
    if (++files > maxFiles) throw new GitWorkspaceError("Git object snapshot exceeds the file-count limit.");
    let entry: ReturnType<typeof readPinnedFile>;
    try { entry = readPinnedFile(from.fd, name, maximum - total); }
    catch (error) {
      if (isCode(error, "EFBIG") || (error instanceof Error && /limit|maximum|too large/iu.test(error.message))) {
        throw new GitWorkspaceError("Git object snapshot exceeds the configured byte limit.", { cause: error });
      }
      throw error;
    }
    total += entry.bytes.length;
    native.create(to.fd, name, entry.bytes, 0o600);
  };
  try {
    let info: DirectoryPin | undefined;
    try {
      try { info = native.pinAt(source.fd, "info", false); } catch (error) { if (!isCode(error, "ENOENT")) throw error; }
      if (info && ["alternates", "http-alternates"].some((name) => native.inspect(info!.fd, name, false, 0).kind !== "absent")) throw new GitWorkspaceError("Git object alternates are not supported.");
    } finally { if (info) native.close(info.fd); }
    for (const prefix of native.list(source.fd).sort()) {
      signal?.throwIfAborted();
      if (prefix !== "pack" && !/^[a-f0-9]{2}$/u.test(prefix)) continue;
      const from = native.pinAt(source.fd, prefix, false); let to: DirectoryPin | undefined;
      try {
        to = native.pinAt(destination.fd, prefix, true);
        for (const name of native.list(from.fd).sort()) {
          signal?.throwIfAborted();
          if (prefix === "pack" && name.endsWith(".promisor")) throw new GitWorkspaceError("Partial/promisor Git object stores are not supported.");
          if (prefix === "pack" ? /^pack-(?:[a-f0-9]{40}|[a-f0-9]{64})\.(pack|idx|rev)$/u.test(name) : /^(?:[a-f0-9]{38}|[a-f0-9]{62})$/u.test(name)) copy(from, to, name);
        }
      } finally { if (to) native.close(to.fd); native.close(from.fd); }
    }
  } finally { native.close(destination.fd); native.close(source.fd); }
}

export async function createGitWorkspaceAdapter(options: GitAdapterOptions): Promise<ManagedGitAdapter> {
  if (!isAbsolute(options.projectDirectory) || !isAbsolute(options.copiesDirectory)) throw new GitWorkspaceError("Git project/copy directories must be absolute.");
  const project = resolve(options.projectDirectory);
  const directory = await ensurePrivateDirectory(project, options.privateDirectory);
  const copies = resolve(options.copiesDirectory);
  if (!inside(project, copies) || inside(copies, directory, true) || inside(directory, copies, true)) throw new GitWorkspaceError("Git metadata and staged copies require distinct private subtrees.");
  await assertDirectory(copies);
  const home = await ensurePrivateDirectory(project, join(directory, "home"));
  const temporary = await ensurePrivateDirectory(project, join(directory, "tmp"));
  const empty = await ensurePrivateDirectory(project, join(directory, "empty"));
  const repositories = await ensurePrivateDirectory(project, join(directory, "repositories"));
  const registrations = await ensurePrivateDirectory(project, join(directory, "registrations"));
  const native = nativeSafety(); const emptyPin = native.pin(empty);
  try { if (native.list(emptyPin.fd).length) throw new GitWorkspaceError("Git hook/template directory must be empty."); } finally { native.close(emptyPin.fd); }
  const executable = options.executable ?? "/usr/bin/git";
  if (!isAbsolute(executable)) throw new GitWorkspaceError("Trusted Git executable must be an absolute path.");
  const maximum = options.maxObjectBytes ?? 512 * 1024 * 1024; const maxFiles = options.maxObjectFiles ?? 100000;
  if (!Number.isSafeInteger(maximum) || maximum < 1 || !Number.isSafeInteger(maxFiles) || maxFiles < 1) throw new GitWorkspaceError("Invalid Git object snapshot limits.");
  const processAdapter = options.process ?? execFileGitProcess;
  const environment: Readonly<Record<string, string>> = Object.freeze({ PATH: "/usr/bin:/bin", HOME: home, XDG_CONFIG_HOME: home, TMPDIR: temporary, LC_ALL: "C",
    GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_SYSTEM: "/dev/null", GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_COUNT: "0", GIT_ATTR_NOSYSTEM: "1",
    GIT_TERMINAL_PROMPT: "0", GIT_PROTOCOL_FROM_USER: "0", GIT_ALLOW_PROTOCOL: "", GIT_OPTIONAL_LOCKS: "0", GIT_NO_REPLACE_OBJECTS: "1", GIT_NO_LAZY_FETCH: "1" });
  const prefix = ["--no-pager", "--no-replace-objects", ...[
    `core.hooksPath=${empty}`, "core.fsmonitor=false", "core.untrackedCache=false", "credential.helper=", "core.askPass=",
    "protocol.allow=never", "protocol.file.allow=never", "submodule.recurse=false", "fetch.recurseSubmodules=false", "gc.auto=0", "maintenance.auto=false",
  ].flatMap((value) => ["-c", value])];
  const run = async (args: readonly string[], signal?: AbortSignal, onDispatch?: () => void): Promise<void> => {
    signal?.throwIfAborted();
    onDispatch?.();
    const result = await processAdapter.run({ executable, args: [...prefix, ...args], cwd: directory, env: environment, timeoutMs: options.timeoutMs ?? 30000, maxOutputBytes: 1024 * 1024,
      ...(signal ? { signal } : {}) });
    signal?.throwIfAborted();
    if (result.exitCode !== 0) throw new GitWorkspaceError(`Trusted private Git ${args.includes("init") ? "initialization" : "worktree/object operation"} failed (exit ${result.exitCode}); registration requires inspection.`);
  };
  const store = await openAtomicJsonStore<JsonObject>({ projectDirectory: project, directory, name: "git.json", initialValue: { schemaVersion: 1, registrations: {} },
    validate(value) {
      const state = value as unknown as State;
      if (!state || state.schemaVersion !== 1 || !state.registrations || typeof state.registrations !== "object" || Array.isArray(state.registrations)) throw new GitWorkspaceError("Invalid Git registration store.");
    },
  });
  const state = async (): Promise<State> => (await store.read()).value as unknown as State;
  const save = async (record: GitRegistration): Promise<void> => { await store.transaction((draft) => { (draft as unknown as State).registrations[record.id] = structuredClone(record); }); };
  const lock = <T>(action: () => Promise<T>, signal?: AbortSignal): Promise<T> => withFileLock(directory, "registration.lock", action, { timeoutMs: options.lockTimeoutMs ?? 5000, ...(signal ? { signal } : {}) });
  const validatePaths = (record: GitRegistration): void => {
    if (!/^[a-f0-9]{64}$/u.test(record.id) || !inside(copies, record.stagedDirectory) || !inside(repositories, record.repositoryDirectory) || !oid(record.commit) ||
        !["sha1", "sha256"].includes(record.objectFormat) || idFor(record) !== record.id) throw new GitWorkspaceError("Invalid stored Git registration boundary.");
    if (record.worktreeGitDirectory && (dirname(record.worktreeGitDirectory) !== join(record.repositoryDirectory, "worktrees"))) throw new GitWorkspaceError("Git worktree admin directory escaped private storage.");
  };
  const stagePin = (record: GitRegistration): DirectoryPin => { validatePaths(record); return pinDirectory(record.stagedDirectory, record.stagedIdentity); };
  const requireQuiescentRepository = async (repositoryDirectory: string): Promise<void> => {
    if (Object.values((await state()).registrations).some((record) => record.repositoryDirectory === repositoryDirectory && record.status !== "ready" && record.status !== "removed")) {
      throw new GitWorkspaceError("Private Git repository has an incomplete registration; quiescent broker recovery is required before further Git mutations.");
    }
  };
  const adminFor = async (record: GitRegistration, text: string): Promise<string> => {
    const admin = resolve(record.stagedDirectory, pointer(text, "gitdir: "));
    if (dirname(admin) !== join(record.repositoryDirectory, "worktrees")) throw new GitWorkspaceError("Git worktree pointer escaped the private repository.");
    await assertDirectory(admin);
    if ((await optionalRead(join(admin, "HEAD"), 4096))?.trim() !== record.commit ||
        resolve(admin, pointer(await optionalRead(join(admin, "commondir"), 4096), "")) !== record.repositoryDirectory ||
        pointer(await optionalRead(join(admin, "gitdir"), 4096), "") !== join(record.stagedDirectory, ".git") ||
        await optionalRead(join(admin, "locked"), 4096) === undefined) throw new GitWorkspaceError("Private detached worktree registration is inconsistent or unlocked.");
    return admin;
  };
  const validate = async (id: string): Promise<GitRegistration> => {
    const record = (await state()).registrations[id];
    if (!record || record.status !== "ready" || !record.worktreeGitDirectory) throw new GitWorkspaceError("Git registration is not ready; explicit broker recovery/GC is required.");
    const stage = stagePin(record);
    try { if (native.inspect(stage.fd, ".git", false, 0).kind !== "absent") throw new GitWorkspaceError("Mounted stage contains forbidden Git registration metadata."); }
    finally { native.close(stage.fd); }
    const parked = await optionalRead(join(registrations, id, "git-pointer"), 4096);
    if (await adminFor(record, parked ?? "") !== record.worktreeGitDirectory) throw new GitWorkspaceError("Parked Git pointer differs from the durable registration.");
    return structuredClone(record);
  };
  return {
    detect: async (source) => !!await discover(project, source),
    prepare: (input) => lock(async () => {
      input.signal?.throwIfAborted();
      if (!input.copyId || !isAbsolute(input.stagedDirectory) || resolve(input.stagedDirectory) !== input.stagedDirectory || !inside(copies, input.stagedDirectory) || !isAbsolute(input.sourceDirectory) || resolve(input.sourceDirectory) !== input.sourceDirectory) throw new GitWorkspaceError("Invalid Git preparation scope.");
      if (input.expectedCheckout && input.baseRegistrationId !== undefined) throw new GitWorkspaceError("Strict sparse binding cannot be combined with inherited Git lineage.");
      const expectedCheckout = input.expectedCheckout;
      const boundSource = expectedCheckout
        ? await bindGitCheckout(project, input.sourceDirectory, expectedCheckout.marker, expectedCheckout.sourceIdentity)
        : undefined;
      if (expectedCheckout && boundSource) assertSameGitCheckoutBinding(expectedCheckout, boundSource);
      const id = idFor(input); const previous = (await state()).registrations[id];
      if (previous) {
        if (previous.sourceDirectory !== input.sourceDirectory || previous.parentRegistrationId !== input.baseRegistrationId ||
            (expectedCheckout && previous.commit !== expectedCheckout.commit)) throw new GitWorkspaceError("Git preparation intent differs from the durable registration.");
        const registration = await validate(id);
        input.signal?.throwIfAborted();
        return { kind: "git" as const, registration };
      }
      const inherited = input.baseRegistrationId === undefined ? undefined : await validate(input.baseRegistrationId);
      if (inherited && inherited.stagedDirectory !== input.sourceDirectory) throw new GitWorkspaceError("Child Git lineage does not match its parent staging target.");
      if (inherited) await requireQuiescentRepository(inherited.repositoryDirectory);
      const source = inherited ? undefined : boundSource ?? await discover(project, input.sourceDirectory);
      input.signal?.throwIfAborted();
      if (!inherited && !source && expectedCheckout) throw new GitWorkspaceError("Bound sparse checkout disappeared; strict preparation cannot fall back to a directory copy.");
      if (!inherited && !source) return { kind: "directory" as const };
      const stage = native.pin(input.stagedDirectory);
      try { if (native.list(stage.fd).length) throw new GitWorkspaceError("New Git stage must be empty and never mounted during setup."); }
      finally { native.close(stage.fd); }
      const commit = inherited?.commit ?? ("commit" in source! ? source!.commit : undefined);
      if (!commit) throw new GitWorkspaceError("Worktree isolation requires a committed Git checkout.");
      const repositoryDirectory = inherited?.repositoryDirectory ?? join(repositories, `${id}.git`);
      const operationDirectory = await ensurePrivateDirectory(project, join(registrations, id));
      let record: GitRegistration = { id, copyId: input.copyId, sourceDirectory: input.sourceDirectory, stagedDirectory: input.stagedDirectory,
        stagedIdentity: { dev: stage.dev, ino: stage.ino }, repositoryDirectory, commit, objectFormat: commit.length === 40 ? "sha1" : "sha256", status: "preparing",
        ...(inherited ? { parentRegistrationId: inherited.id } : {}) };
      let attemptedIntent = false, dispatched = false;
      const runSetup = (args: readonly string[]) => run(args, input.signal, () => { dispatched = true; });
      try {
        input.signal?.throwIfAborted();
        attemptedIntent = true;
        await save(record); // Durable intent precedes every Git mutation.
        if (!inherited) {
          input.signal?.throwIfAborted();
          await ensurePrivateDirectory(project, repositoryDirectory);
          const repository = native.pin(repositoryDirectory);
          try { if (native.list(repository.fd).length) throw new GitWorkspaceError("New private Git repository is not empty."); } finally { native.close(repository.fd); }
          await runSetup(["init", "--bare", "--initial-branch=harness", `--object-format=${record.objectFormat}`, `--template=${empty}`, repositoryDirectory]);
          snapshotObjects(source!.common, repositoryDirectory, expectedCheckout?.objectsIdentity ?? (source as GitCheckout).objectsIdentity, maximum, maxFiles, input.signal);
          if (expectedCheckout) assertSameGitCheckoutBinding(expectedCheckout, await bindGitCheckout(project, input.sourceDirectory, expectedCheckout.marker, expectedCheckout.sourceIdentity));
          await runSetup([`--git-dir=${repositoryDirectory}`, "cat-file", "-e", `${commit}^{commit}`]);
          await runSetup([`--git-dir=${repositoryDirectory}`, "fsck", "--no-reflogs", "--no-dangling", commit]);
        }
        const before = stagePin(record); native.close(before.fd);
        await runSetup([`--git-dir=${repositoryDirectory}`, "worktree", "add", "--detach", "--no-checkout", "--lock", "--reason", "pi-config broker-managed", "--", input.stagedDirectory, commit]);
        const stage = stagePin(record); const parked = native.pin(operationDirectory);
        try {
          if (native.list(stage.fd).some((name) => name !== ".git")) throw new GitWorkspaceError("Git no-checkout unexpectedly populated staged content.");
          const text = decodeGitMetadata(readPinnedFile(stage.fd, ".git", 4096).bytes);
          const admin = await adminFor(record, text);
          record = { ...record, worktreeGitDirectory: admin };
          await save(record);
          native.mutate(stage.fd, ".git", parked.fd, "git-pointer", false);
          if (native.inspect(stage.fd, ".git", false, 0).kind !== "absent") throw new GitWorkspaceError("Git pointer removal failed.");
        } finally { native.close(parked.fd); native.close(stage.fd); }
        if (expectedCheckout) assertSameGitCheckoutBinding(expectedCheckout, await bindGitCheckout(project, input.sourceDirectory, expectedCheckout.marker, expectedCheckout.sourceIdentity));
        record = { ...record, status: "ready" }; await save(record);
        return { kind: "git" as const, registration: await validate(id) };
      } catch (error) {
        if (!dispatched) {
          // No process crossed the dispatch boundary. Undo only our intent, never touch repository data.
          if (attemptedIntent) await store.transaction(draft => {
            const entries = (draft as unknown as State).registrations;
            if (!entries[id]) return;
            if (JSON.stringify(entries[id]) !== JSON.stringify(record)) throw new GitWorkspaceError("Untouched Git preparation intent changed before rollback.");
            delete entries[id];
          });
          throw error;
        }
        await save({ ...record, status: "recovery-required", reason: "Private Git setup failed or was interrupted; do not expose this stage." });
        const bounded = error instanceof GitWorkspaceError && /limit/u.test(error.message) ? ` ${error.message}` : "";
        throw new GitWorkspaceError(`Detached Git setup failed; private registration retained for explicit broker recovery/GC (no directory fallback).${bounded}`, { cause: error });
      }
    }, input.signal),
    validate,
    validateLineage: (id) => lock(async () => { const registration = await validate(id); await requireQuiescentRepository(registration.repositoryDirectory); return registration; }),
    listRegistrations: async (copyId) => Object.values((await state()).registrations).filter((record) => copyId === undefined || record.copyId === copyId).map((record) => structuredClone(record)),
    cleanup: (id, input) => lock(async () => {
      if (input.discardDraft !== true) throw new GitWorkspaceError("Git GC requires explicit draft-discard permission.");
      let record = await validate(id);
      await requireQuiescentRepository(record.repositoryDirectory);
      await input.assertQuiescent(structuredClone(record));
      record = await validate(id);
      record = { ...record, status: "cleaning" }; await save(record);
      try {
        const stage = stagePin(record); const parked = native.pin(join(registrations, id));
        try { native.mutate(parked.fd, "git-pointer", stage.fd, ".git", false); }
        finally { native.close(parked.fd); native.close(stage.fd); }
        await run([`--git-dir=${record.repositoryDirectory}`, "worktree", "unlock", "--", record.stagedDirectory]);
        await run([`--git-dir=${record.repositoryDirectory}`, "worktree", "remove", "--force", "--", record.stagedDirectory]);
        for (const path of [record.stagedDirectory, record.worktreeGitDirectory!]) {
          try { const remaining = native.pin(path); native.close(remaining.fd); }
          catch (error) { if (isCode(error, "ENOENT")) continue; throw error; }
          throw new GitWorkspaceError("Git reported removal but its stage/admin directory still exists.");
        }
        await save({ ...record, status: "removed" });
      } catch (error) {
        await save({ ...record, status: "recovery-required", reason: "Explicit quiescent Git GC was interrupted; stage must remain unmounted." });
        throw new GitWorkspaceError("Git cleanup requires explicit broker reconciliation; stage must remain unmounted.", { cause: error });
      }
    }),
    close: () => store.close(),
  };
}
