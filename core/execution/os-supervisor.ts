import { execFile, spawn, type ChildProcess } from "node:child_process";

export interface NativeSupervisor {
  probe(): Promise<boolean>;
  launch(executable: string, args: readonly string[], options: { cwd: string; env: Record<string, string> }): ChildProcess;
  /** Optional command completion before worker exit, allowing orderly proxy cleanup. */
  completion?(child: ChildProcess): Promise<number | null>;
  /** The backend cannot attest writable view quiescence without OS descendant containment. */
  supportsLiveViews?(): boolean;
  /** Numeric worker receipt plus acknowledged cleanup; never infer this from worker exit. */
  verifiedExit?(child: ChildProcess): number | undefined;
  /** Bounded cleanup; rejects rather than claiming success when tracked processes remain. */
  dispose(child: ChildProcess): Promise<void>;
}
interface ProcessIdentity { pid: number; parent: number; group: number; state: string; started: string }
interface Invocation {
  child: ChildProcess;
  known: Map<number, ProcessIdentity>;
  rootIdentity?: ProcessIdentity;
  timer: ReturnType<typeof setInterval>;
  scan?: Promise<void>;
  scanError?: Error;
  workerProtocol?: boolean;
  cleanupComplete?: boolean;
  normalExit?: number;
  verifiedCleanup?: boolean;
  cleanupError?: Error;
  completion: Promise<number | null>;
  closed: boolean;
  disposal?: Promise<void>;
}
const delay = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms));
const controlEnvironment = { PATH: "/usr/bin:/bin", LANG: "C", LC_ALL: "C" };

/** No command lines or environment values are read from the process table. */
async function processTable(): Promise<Map<number, ProcessIdentity>> {
  const text = await new Promise<string>((resolve, reject) => {
    execFile("/bin/ps", ["-axo", "pid=,ppid=,pgid=,stat=,lstart="], {
      env: controlEnvironment, cwd: "/", timeout: 500, maxBuffer: 4 * 1024 * 1024,
    }, (error, stdout) => error ? reject(new Error("Native process enumeration failed", { cause: error })) : resolve(stdout));
  });
  const result = new Map<number, ProcessIdentity>();
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    const match = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(.+?)\s*$/.exec(line);
    if (!match) throw new Error("Invalid native process table");
    const entry = { pid: Number(match[1]), parent: Number(match[2]), group: Number(match[3]), state: match[4]!, started: match[5]! };
    result.set(entry.pid, entry);
  }
  return result;
}
function alive(entry: ProcessIdentity): boolean { return !entry.state.startsWith("Z"); }
function same(a: ProcessIdentity, b: ProcessIdentity): boolean { return a.pid === b.pid && a.started === b.started; }
function signal(pid: number, value: NodeJS.Signals): void {
  try { process.kill(pid, value); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error; }
}

/** Ordinary unprivileged macOS/Linux supervision, not a hostile-daemon containment boundary.
 * OS access restrictions are provided by the maintained runtime, not this process tracker.
 */
export class DefaultNativeSupervisor implements NativeSupervisor {
  private readonly invocations = new WeakMap<ChildProcess, Invocation>();
  async probe(): Promise<boolean> {
    if (process.platform !== "darwin" && process.platform !== "linux") return false;
    await processTable();
    return true;
  }
  launch(executable: string, args: readonly string[], options: { cwd: string; env: Record<string, string> }): ChildProcess {
    const child = spawn(executable, [...args], {
      cwd: options.cwd, env: { ...options.env }, shell: false, detached: true,
      stdio: ["ignore", "pipe", "pipe", "pipe", "ipc"],
    });
    let resolve!: (code: number | null) => void, reject!: (error: Error) => void;
    const completion = new Promise<number | null>((yes, no) => { resolve = yes; reject = no; });
    // A caller may reject a malformed pipe before starting to await completion.
    void completion.catch(() => {});
    const invocation: Invocation = { child, known: new Map(), timer: setInterval(() => {
      void this.scan(invocation).catch(error => { invocation.scanError = error as Error; });
    }, 40), completion, closed: false };
    this.invocations.set(child, invocation);
    child.once("error", reject);
    child.once("exit", resolve);
    child.once("close", () => { invocation.closed = true; });
    child.on("message", message => {
      if (message && typeof message === "object" && "type" in message) {
        if (message.type === "worker-ready") invocation.workerProtocol = true;
        if (message.type === "cleanup-complete") invocation.cleanupComplete = true;
        if (message.type === "cleanup-failed") invocation.cleanupError = new Error("Native runtime proxy/resource cleanup failed");
      }
      if (message && typeof message === "object" && "type" in message &&
          (message.type === "command-exited" || message.type === "command-incomplete") && "code" in message &&
          typeof message.code === "number" && Number.isInteger(message.code) && message.code >= 0 && message.code <= 255) {
        if (invocation.workerProtocol && message.type === "command-exited") invocation.normalExit = message.code;
        resolve(message.code);
      }
    });
    return child;
  }
  completion(child: ChildProcess): Promise<number | null> {
    const invocation = this.invocations.get(child);
    if (!invocation) return Promise.reject(new Error("Unknown native invocation"));
    return invocation.completion;
  }
  supportsLiveViews(): boolean {
    // The pinned Linux wrapper creates a PID namespace. macOS Seatbelt does not
    // contain daemonized descendants; process-table polling alone cannot attest them.
    return process.platform === "linux";
  }
  verifiedExit(child: ChildProcess): number | undefined {
    const invocation = this.invocations.get(child);
    if (invocation?.verifiedCleanup && child.exitCode === invocation.normalExit) return invocation.normalExit;
  }
  private async scan(invocation: Invocation): Promise<void> {
    if (invocation.scan) return invocation.scan;
    invocation.scan = (async () => {
      const table = await processTable();
      const root = invocation.child.pid;
      if (!root) return;
      const owners = new Set<number>();
      const rootEntry = table.get(root);
      const recordedRoot = invocation.rootIdentity;
      if (rootEntry && (!recordedRoot || same(rootEntry, recordedRoot))) {
        owners.add(root);
        invocation.rootIdentity ??= rootEntry;
      }
      for (const [pid, recorded] of invocation.known) {
        const current = table.get(pid);
        if (current && same(current, recorded)) owners.add(pid);
      }
      const children = new Map<number, number[]>();
      for (const entry of table.values()) {
        const siblings = children.get(entry.parent) ?? [];
        siblings.push(entry.pid); children.set(entry.parent, siblings);
        if (entry.group === root) owners.add(entry.pid);
      }
      const queue = [...owners];
      for (let index = 0; index < queue.length; index++) {
        for (const pid of children.get(queue[index]!) ?? []) {
          if (!owners.has(pid)) { owners.add(pid); queue.push(pid); }
        }
      }
      for (const pid of owners) invocation.known.set(pid, table.get(pid)!);
      for (const [pid, recorded] of invocation.known) {
        const current = table.get(pid);
        if (!current || !same(current, recorded) || !alive(current)) invocation.known.delete(pid);
      }
    })();
    try { await invocation.scan; } finally { delete invocation.scan; }
  }
  dispose(child: ChildProcess): Promise<void> {
    const invocation = this.invocations.get(child);
    if (!invocation) return Promise.reject(new Error("Unknown native invocation"));
    return invocation.disposal ??= this.cleanup(invocation);
  }
  private async cleanup(invocation: Invocation): Promise<void> {
    clearInterval(invocation.timer);
    const root = invocation.child.pid;
    const deadline = Date.now() + 3000;
    let failure: Error | undefined = invocation.scanError;
    try {
      await this.scan(invocation);
      for (const entry of invocation.known.values()) if (entry.pid !== root) signal(entry.pid, "SIGTERM");
      // Keep the worker alive long enough to call cleanupAfterCommand/reset on owned proxies.
      if (invocation.child.connected) invocation.child.send({ type: "cleanup" }, error => { if (error) failure ??= error; });
      else if (root) signal(root, "SIGTERM");
      let forced = false;
      while (Date.now() < deadline) {
        await this.scan(invocation);
        if (!invocation.known.size && invocation.closed) {
          if (failure || invocation.cleanupError) throw failure ?? invocation.cleanupError;
          if (invocation.workerProtocol && !invocation.cleanupComplete) throw new Error("Native runtime cleanup was not confirmed before worker termination");
          invocation.verifiedCleanup = invocation.cleanupComplete === true && !forced;
          return;
        }
        if (Date.now() > deadline - 2400) {
          for (const entry of invocation.known.values()) if (entry.pid !== root) signal(entry.pid, "SIGKILL");
        }
        if (Date.now() > deadline - 500 && !forced && root) {
          signal(-root, "SIGKILL"); forced = true;
          signal(root, "SIGKILL");
        }
        await delay(30);
      }
      throw new Error("Native invocation cleanup timed out; tracked processes or output pipes remain");
    } catch (error) {
      // Enumeration/reset failures must not prevent best-effort termination of the owned group.
      if (root) {
        try { signal(-root, "SIGKILL"); } catch { /* Preserve the original actionable failure. */ }
      }
      for (const entry of invocation.known.values()) {
        try { signal(entry.pid, "SIGKILL"); } catch { /* Preserve the original actionable failure. */ }
      }
      invocation.child.stdout?.destroy(); invocation.child.stderr?.destroy();
      throw error;
    } finally {
      if (invocation.child.connected) invocation.child.disconnect();
    }
  }
}
