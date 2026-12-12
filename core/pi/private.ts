import { lstat, mkdir, open, realpath } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { readRegularFile, withFileLock } from "../store/files.ts";

/** Hold the store's kernel lock until all managed services have closed; never unlink its inode. */
export async function acquireManagedOwnerLock(directory: string): Promise<() => Promise<void>> {
  let release!: () => void;
  const lifetime = new Promise<void>((resolve) => { release = resolve; });
  let acquired!: () => void;
  let failed!: (error: unknown) => void;
  const ready = new Promise<void>((resolve, reject) => { acquired = resolve; failed = reject; });
  const held = withFileLock(directory, "managed-owner.lock", async () => {
    // An older exclusive-create broker does not participate in flock. Never guess its liveness.
    if ((await readRegularFile(join(directory, "managed-owner.lock"), 4096, { privateMode: true })).length) throw new Error("Legacy managed-owner.lock requires explicit migration after stopping all older brokers; mixed launch versions are unsupported.");
    acquired(); await lifetime;
  }, { timeoutMs: 0 });
  void held.catch(failed);
  await ready;
  return async () => { release(); await held; };
}

/** Private runtime paths never traverse symlinks or accept a group/world-readable parent. */
export async function privateDirectory(base: string, directory: string): Promise<void> {
  const root = resolve(base);
  const target = resolve(directory);
  const suffix = relative(root, target);
  if (suffix === ".." || suffix.startsWith(`..${sep}`) || isAbsolute(suffix)) throw new Error("Private path escapes its store.");
  if (await realpath(dirname(root)) !== dirname(root)) throw new Error("Private store parent must be canonical.");
  const paths = [root];
  for (const part of suffix.split(sep).filter(Boolean)) paths.push(resolve(paths.at(-1)!, part));
  for (const path of paths) {
    try { await mkdir(path, { mode: 0o700 }); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
    const info = await lstat(path);
    if (!info.isDirectory() || info.isSymbolicLink() || (info.mode & 0o077) || (process.getuid && info.uid !== process.getuid())) throw new Error("Runtime store must be a private, owned, non-symlink directory.");
  }
}

export async function privateFile(base: string, file: string): Promise<void> {
  await privateDirectory(base, dirname(file));
  const suffix = relative(resolve(base), resolve(file));
  if (!suffix || suffix === ".." || suffix.startsWith(`..${sep}`) || isAbsolute(suffix)) throw new Error("Session file must be inside the private store.");
  const info = await lstat(file);
  if (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1 || (info.mode & 0o077) || (process.getuid && info.uid !== process.getuid())) throw new Error("Runtime file must be private, owned, regular, and unlinked.");
}

export async function createSessionFile(base: string, file: string, id: string, cwd: string): Promise<void> {
  await privateDirectory(base, dirname(file));
  try {
    const handle = await open(file, "wx", 0o600);
    try { await handle.writeFile(`${JSON.stringify({ type: "session", version: 3, id, timestamp: new Date().toISOString(), cwd })}\n`); await handle.sync(); }
    finally { await handle.close(); }
  } catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
  await privateFile(base, file);
}
