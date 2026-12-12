
import type { Writable } from "node:stream";
import { StringDecoder } from "node:string_decoder";
import { lstat, mkdtemp, readdir, realpath, rmdir } from "node:fs/promises";

import type { ChildProcess } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { nativeSafety, type DirectoryPin } from "../../native/index.ts";
import { ContractError } from "../errors.ts";
import { assertPrivatePin, isCode, pinDirectory } from "../store/files.ts";
import { fingerprintJson } from "../policy/bindings.ts";
import { isProtectedPath } from "../policy/protected.ts";
import { DEFAULT_SANDBOX_SETTINGS, denyCoversWholeMount, resolveSSHAgentSocket, sandboxDenyGlobs, type SandboxSettings } from "../policy/deny-list.ts";
import { domainPatternProblem, isDeniedHost, type NetworkInvocation, type NetworkPermissions } from "../policy/network.ts";

/** Parent side of the worker network-ask protocol. Answers only while the invocation is live. */
export function attachNetworkAsks(child: Pick<ChildProcess, "on" | "send" | "connected">, invocation: NetworkInvocation): NetworkInvocation {
  const listener = (message: unknown): void => {
    const m = message as { type?: unknown; id?: unknown; host?: unknown; port?: unknown } | null;
    if (!m || m.type !== "network-ask" || typeof m.id !== "string" || typeof m.host !== "string") return;
    const port = typeof m.port === "number" ? m.port : undefined;
    void invocation.decide(m.host, port).catch(() => false).then(allow => {
      if (child.connected) child.send({ type: "network-answer", id: m.id, allow: allow && !invocation.signal.aborted });
    }).catch(() => {});
  };
  // The listener stays for the child's lifetime: after end() every ask is answered false (never left hanging).
  child.on("message", listener);
  return { signal: invocation.signal, decide: invocation.decide, end: () => invocation.end() };
}
import type { AuthorizedOperation } from "../policy/index.ts";
import type { AgentId } from "../types.ts";
import { LiveCommandViewCleanupError, type CommandBackend, type CommandMount, type CommandRequest, type CommandResult, type PrepareSparseLiveCommand, type SparseLiveCommandView } from "../workspace/index.ts";
import { settledLiveCommandResults, type CommandExecutionOptions } from "./command-options.ts";
import { loadRuntime, type NativeScope } from "./os-runtime.ts";
import { canonicalCommandTempBase, safeLiteralTempPath } from "./command-temp.ts";
import { assertCommandText, boundedUtf8, MAX_COMMAND_TIMEOUT_MS } from "./limits.ts";
import { explainSetupFailure, missingPrerequisites, type SetupProbe } from "./setup-diagnostics.ts";

import { DefaultNativeSupervisor, type NativeSupervisor } from "./os-supervisor.ts";
export { DefaultNativeSupervisor, type NativeSupervisor } from "./os-supervisor.ts";

/** Out-of-band capability composition; never populate this from model tool arguments.
 * The callback must validate/consume its own once-scoped parent-issued approval.
 */
export interface NativeScopeGrant {
  readonly readPaths?: readonly string[];
  readonly writePaths?: readonly string[];
  readonly hosts?: readonly string[];
  /** Parent authority's original once-capability verifier/consumer, called just before launch. */
  validateOnce(): Promise<void>;
}
export interface LiveCommandView {
  readonly cwd: string;
  readonly mounts: readonly CommandMount[];
  complete(signal?: AbortSignal): Promise<void>;
  dispose(): Promise<void>;
}
export type PrepareLiveCommand = (agentId: AgentId, copyId: CommandRequest["copyId"], policyRevision: AuthorizedOperation["policyRevision"], signal?: AbortSignal) => Promise<LiveCommandView>;

interface LiveIsolation { project: string; temp: string; tempBase: string; view?: LiveCommandView; sparseView?: SparseLiveCommandView }
interface OsCommandResult extends CommandResult { readonly orderedOutput?: string }

export interface OsCommandBackendOptions {
  stagingDirectory: string;
  permittedMounts(request: CommandRequest): Promise<readonly CommandMount[]>;
  revalidateAuthorization(proof: AuthorizedOperation): Promise<void>;
  /** Exact trusted system library/executable paths, never home/project roots. */
  systemReadPaths?: readonly string[];
  /** Deliberately approved host developer toolchain roots, also used to validate PATH. */
  toolchainRoots?: readonly string[];
  additionalScope?(request: CommandRequest, authorization: AuthorizedOperation): Promise<NativeScopeGrant | undefined>;
  readOnlyProject?(request: CommandRequest): string | undefined;
  /** Opt-in for the manual memory-only route; require the worker's startup marker and a verified exit. */
  requireVerifiedExit?: true;
  /** Trusted observer for callers whose UI may suppress errors after cancellation. */
  onCleanupFailure?(phase: "supervisor" | "scratch" | "staging", retained?: Readonly<{ scratch: boolean; view: boolean }>): void;
  /** Trusted broker port; mount roots must be fresh, private, canonical directories in OS temp. */
  prepareLiveCommand?: PrepareLiveCommand;
  /** Required for an authorization-only scope with no runnable mounts; never fall back. */
  prepareSparseLiveCommand?: PrepareSparseLiveCommand;
  checkAdditionalPaths?(request: CommandRequest, paths: readonly string[]): void;
  /** Protected resources supplied by central denyProtected policy. */
  denyProtected: readonly string[];
  approvedHosts?(request: CommandRequest): Promise<readonly string[]>;
  supervisor?: NativeSupervisor;
  /** Audited dependency injection only; absent means exact pinned package loader. */
  runtimeModule?: string;
  /** Test seam for prerequisite discovery (platform + PATH). */
  setupProbe?: SetupProbe;
  /** Runtime-scoped hard deny list; omitted means built-in defaults (never fewer). */
  sandboxSettings?: SandboxSettings;
  /** Runtime-scoped network authority (config lists, session/saved grants, prompts). Never tool-reachable. */
  networkPermissions?: NetworkPermissions;
  /** Human label for prompts (e.g. "main agent"); defaults to the agent id. */
  agentLabel?(agentId: AgentId): string;
}
const SCRATCH_LEAF = "scratch";
const spent = new WeakSet<AuthorizedOperation>();
const spentGrants = new WeakSet<NativeScopeGrant>();
const spentViews = new WeakSet<LiveCommandView | SparseLiveCommandView>();
const inside = (root: string, candidate: string): boolean => candidate === root || candidate.startsWith(root + path.sep);
const safePath = safeLiteralTempPath;
const environment = { PATH: "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin", LANG: "C", LC_ALL: "C" };
const SAFE_ENV = new Set(["PATH", "LANG", "LC_ALL", "LC_CTYPE", "TZ", "TERM", "CI", "NO_COLOR", "FORCE_COLOR"]);
export const DEFAULT_SYSTEM_READ_PATHS: readonly string[] = Object.freeze([
  "/usr", "/bin", "/sbin", "/lib", "/lib64", "/opt/homebrew", "/System/Library", "/Library/Apple",
  "/etc/ssl", "/etc/pki", "/etc/resolv.conf", "/etc/hosts", "/etc/nsswitch.conf", "/etc/ld.so.cache",
  "/etc/passwd", "/etc/group", "/dev/null", "/dev/urandom", "/dev/random",
]);

export class OsCommandBackend implements CommandBackend {
  private readonly options: OsCommandBackendOptions & { systemReadPaths: readonly string[]; supervisor: NativeSupervisor };
  private readonly pending = new Set<{ agent: AgentId; controller: AbortController; done: Promise<void>; error?: unknown; timeoutError?: Error; abortReason?: unknown }>();

  constructor(options: OsCommandBackendOptions) {
    const systemReadPaths = [...options.systemReadPaths ?? DEFAULT_SYSTEM_READ_PATHS, ...options.toolchainRoots ?? []];
    this.options = { ...options, systemReadPaths, denyProtected: [...options.denyProtected], supervisor: options.supervisor ?? new DefaultNativeSupervisor() };
    if (![options.stagingDirectory, ...systemReadPaths, ...options.denyProtected].every(safePath) ||
        systemReadPaths.includes("/")) throw new ContractError("Unsafe native backend paths");
  }
  supportsLiveCommandViews(): boolean {
    const supervisor = this.options.supervisor;
    return !!(this.options.prepareLiveCommand && supervisor.supportsLiveViews?.() && supervisor.verifiedExit && supervisor.completion);
  }
  supportsSparseLiveCommandViews(): boolean {
    const supervisor = this.options.supervisor;
    return !!(this.options.prepareSparseLiveCommand && this.options.readOnlyProject && supervisor.verifiedExit && supervisor.completion);
  }
  async probe(): Promise<{ available: boolean; reason?: string }> {
    const setup: SetupProbe = this.options.setupProbe ?? { platform: process.platform, path: environment.PATH };
    try {
      if (setup.platform !== "darwin" && setup.platform !== "linux") throw new Error("Unsupported native sandbox platform");
      const missing = this.options.setupProbe || !this.options.runtimeModule ? missingPrerequisites(setup) : [];
      if (missing.length) throw new Error(missing.join(" "));
      if (!await this.options.supervisor.probe()) throw new Error("Native process supervision unavailable");
      await loadRuntime(this.options.runtimeModule);
      return { available: true };
    } catch (error) { return { available: false, reason: explainSetupFailure(error, setup) }; }
  }
  private async scope(request: CommandRequest, authorization: AuthorizedOperation, retryGrant?: NativeScopeGrant, isolated?: LiveIsolation, signal?: AbortSignal): Promise<{ scope: NativeScope; validateGrant?: () => Promise<void> }> {
    assertCommandText(request.command);
    if (!Number.isSafeInteger(request.timeoutMs) || request.timeoutMs < 1 || request.timeoutMs > MAX_COMMAND_TIMEOUT_MS ||
        !Number.isSafeInteger(request.maxOutputBytes) || request.maxOutputBytes < 1 || request.maxOutputBytes > 1048576) throw new ContractError("Invalid command limits");
    const env = { ...environment } as Record<string, string>;
    for (const [key, value] of Object.entries(request.env)) {
      if (!SAFE_ENV.has(key) || typeof value !== "string" || /[\0\r\n]/.test(value) || value.length > 4096) throw new ContractError("Unsafe native command environment");
      if (key === "PATH" && value.split(":").some(p => !safePath(p) || !this.options.systemReadPaths.some(root => inside(root, p)))) throw new ContractError("PATH must use approved host toolchain roots");
      env[key] = value;
    }
    const sparse = isolated?.sparseView;
    if ((!sparse && !request.mounts.length) || fingerprintJson(request.mounts) !== fingerprintJson(await this.options.permittedMounts(request))) throw new ContractError("Native scope differs from trusted workspace");
    const staging = sparse ? isolated.tempBase : await realpath(this.options.stagingDirectory);
    const read: string[] = [], write: string[] = [];
    const mounts = sparse ? [{ hostPath: sparse.directory, guestPath: sparse.directory, writable: false }] : isolated?.view?.mounts ?? request.mounts;
    const cwd = sparse?.directory ?? isolated?.view?.cwd ?? request.cwd;
    const privateView = !!(sparse || isolated?.view);
    if (isolated?.view && (mounts.length !== request.mounts.length || !mounts.length)) throw new ContractError("Invalid live invocation mount count");
    const overlaps = (a: string, b: string): boolean => inside(a.toLowerCase(), b.toLowerCase()) || inside(b.toLowerCase(), a.toLowerCase());
    let entries = 0;
    const scan = async (p: string, root = staging, prefix = ""): Promise<void> => {
      signal?.throwIfAborted();
      const rel = path.relative(root, p);
      if (++entries > 100000 || isProtectedPath(rel, this.options.sandboxSettings) || (prefix !== "" && isProtectedPath(rel ? `${prefix}/${rel}` : prefix, this.options.sandboxSettings)) || this.options.denyProtected.some(d => inside(d, p)) || /^(docker|podman)\.sock$/i.test(path.basename(p))) throw new ContractError("Protected native command path");
      const stat = await lstat(p);
      if (stat.isSymbolicLink() || (!stat.isDirectory() && !stat.isFile()) || (stat.isFile() && stat.nlink !== 1)) throw new ContractError("Unsafe native filesystem entry");
      if (stat.isDirectory()) for (const name of await readdir(p)) await scan(path.join(p, name), root, prefix);
    };
    const prefixes = new Map<string, string>();
    for (const [index, mount] of mounts.entries()) {
      const prefix = sparse?.logicalPrefix ?? request.mounts[index]?.logicalPrefix ?? "";
      if (typeof prefix !== "string" || (prefix !== "" && (prefix.startsWith("/") || prefix.split("/").some(part => part === "" || part === "." || part === "..")))) throw new ContractError("Invalid mount logical prefix");
      if (prefix !== "" && denyCoversWholeMount(prefix, this.options.sandboxSettings)) throw new ContractError("Protected native command path");
      prefixes.set(mount.hostPath, prefix);
    }
    for (const mount of mounts) {
      const base = privateView ? isolated!.tempBase : staging;
      if (!safePath(mount.hostPath) || mount.guestPath !== mount.hostPath || typeof mount.writable !== "boolean" ||
          !inside(base, mount.hostPath) || base === mount.hostPath || await realpath(mount.hostPath) !== mount.hostPath ||
          read.some(p => privateView ? overlaps(p, mount.hostPath) : inside(p, mount.hostPath) || inside(mount.hostPath, p))) throw new ContractError("Native mounts require canonical exact staged host identities");
      if (isolated && privateView) {
        const root = await lstat(mount.hostPath);
        if (!root.isDirectory() || root.uid !== process.getuid?.() || (root.mode & 0o077) !== 0 ||
            overlaps(isolated.project, mount.hostPath) || overlaps(isolated.temp, mount.hostPath) || (sparse && overlaps(request.cwd, mount.hostPath)) ||
            this.options.systemReadPaths.some(p => overlaps(p, mount.hostPath)) ||
            this.options.denyProtected.some(p => overlaps(p, mount.hostPath))) throw new ContractError("Unsafe private live command mount");
      } else if (isolated && mount.writable) throw new ContractError("Live command mounts must be read-only.");
      if (sparse) await scan(mount.hostPath, mount.hostPath, sparse.logicalPrefix);
      else {
        await scan(mount.hostPath, privateView ? mount.hostPath : staging);
        if (prefixes.get(mount.hostPath)) await scan(mount.hostPath, mount.hostPath, prefixes.get(mount.hostPath));
      }
      read.push(mount.hostPath);
      if (mount.writable) write.push(mount.hostPath);
    }
    if (!safePath(cwd) || await realpath(cwd) !== cwd || !read.some(p => inside(p, cwd)) || !(await lstat(cwd)).isDirectory()) throw new ContractError("Native cwd outside scope");
    const issuedGrant = retryGrant ?? await this.options.additionalScope?.(request, authorization);
    if (issuedGrant && typeof issuedGrant.validateOnce !== "function") throw new ContractError("Original parent scope capability required");
    const validateGrant = issuedGrant?.validateOnce.bind(issuedGrant);
    const grant = issuedGrant ? structuredClone({ readPaths: issuedGrant.readPaths ?? [], writePaths: issuedGrant.writePaths ?? [], hosts: issuedGrant.hosts ?? [] }) : undefined;
    const additionalPaths = [...grant?.readPaths ?? [], ...grant?.writePaths ?? []];
    if (isolated && (additionalPaths.length || grant?.hosts?.length || request.network !== "off")) throw new ContractError("Live root commands cannot add filesystem or network grants.");
    this.options.checkAdditionalPaths?.(request, additionalPaths);
    for (const p of additionalPaths) {
      if (!safePath(p) || p === "/" || await realpath(p) !== p || isProtectedPath(p, this.options.sandboxSettings) || this.options.denyProtected.some(d => inside(d, p))) throw new ContractError("Unsafe additional native scope");
    }
    for (const p of new Set([...grant?.readPaths ?? [], ...grant?.writePaths ?? []])) await scan(p);
    read.push(...grant?.readPaths ?? [], ...grant?.writePaths ?? []);
    write.push(...grant?.writePaths ?? []);
    let hosts: string[] = [], askNetwork = false;
    const permissions = this.options.networkPermissions;
    const net = permissions?.current() ?? this.options.sandboxSettings?.network;
    const validHost = (h: string): boolean => h !== "*" && domainPatternProblem(h, "allowedDomains") === undefined && h === h.toLowerCase();
    if (request.network === "approved") {
      hosts = [...await this.options.approvedHosts?.(request) ?? [], ...grant?.hosts ?? [], ...net?.allowedDomains ?? []];
      askNetwork = !!permissions?.canPrompt;
      if ((!hosts.length && !askNetwork) || hosts.some(h => !validHost(h))) throw new ContractError("Explicit approved DNS hosts required");
    } else if (request.network !== "off") throw new ContractError("Invalid native networking mode");
    else hosts = [...grant?.hosts ?? []];
    if (hosts.some(h => !validHost(h))) throw new ContractError("Explicit approved DNS hosts required");
    const deniedHosts = [...net?.deniedDomains ?? []];
    // Denies win: drop allow entries a deny pattern covers (the proxy also checks denies first).
    hosts = [...new Set(hosts)].filter(h => !(h.startsWith("*.") ? deniedHosts.some(d => d === h || (d.startsWith("*.") && h.endsWith(d.slice(1)))) : isDeniedHost(h, { allowedDomains: [], deniedDomains: deniedHosts, allowAll: false })));
    const systemRead: string[] = [];
    for (const p of this.options.systemReadPaths) {
      try {
        const canonical = await realpath(p);
        if (!safePath(canonical) || canonical === "/") throw new ContractError("Unsafe canonical system read path.");
        systemRead.push(p, canonical);
      } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
    }
    if (isolated) {
      if (!safePath(isolated.temp)) throw new ContractError("Command scratch path must be a safe literal path.");
      if (systemRead.some(p => sparse ? overlaps(p, isolated.project) || overlaps(p, path.dirname(sparse.directory)) || overlaps(p, request.cwd)
        : inside(p, isolated.project) || inside(isolated.project, p))) throw new ContractError("System read scope overlaps the live project.");
      // The child may chmod TMPDIR, but cannot open or change its owner-only parent.
      const scratchParent = path.dirname(isolated.temp);
      if ([...read, ...systemRead].some(p => overlaps(p, scratchParent))) throw new ContractError("Command scope overlaps the private scratch parent.");
      read.push(isolated.temp);
      write.push(isolated.temp);
      Object.assign(env, { TMPDIR: isolated.temp, TMP: isolated.temp, TEMP: isolated.temp, HOME: isolated.temp, XDG_CACHE_HOME: isolated.temp });
    }
    const settings = this.options.sandboxSettings ?? DEFAULT_SANDBOX_SETTINGS;
    // Deny over the COMPLETE final read scope, including (canonical) system-read roots.
    const finalRead = [...new Set([...read, ...systemRead])];
    const denyGlobs = [...new Set(finalRead.flatMap(root => sandboxDenyGlobs(root, settings.denyPatterns, prefixes.get(root) ?? "")))];
    const sshSocket = sparse ? undefined : resolveSSHAgentSocket(settings.allowSSHAgentSocket);
    const deny = sparse ? [...this.options.denyProtected, isolated!.project] : [...this.options.denyProtected];
    return { scope: { command: request.command, cwd, env, ...(isolated ? { runtimeTempDir: isolated.temp } : {}), read: finalRead, write, deny, ...(isolated ? { denyWrite: [isolated.project] } : {}),
      denyGlobs, ...(sshSocket ? { unixSockets: [sshSocket] } : {}), hosts, ...(deniedHosts.length ? { deniedHosts } : {}), ...(askNetwork ? { askNetwork } : {}), ...(net?.allowPrivateNetworks ? { allowPrivateNetworks: true } : {}) }, ...(validateGrant ? { validateGrant } : {}) };
  }
  private async verify(request: CommandRequest, execution: CommandExecutionOptions): Promise<void> {
    const proof = execution.authorization;
    if (!proof) throw new ContractError("Original command authorization required");
    const operation = proof.request, parameters = operation.parameters;
    const scope = parameters.scope as Record<string, unknown> | undefined;
    if (operation.operation !== "command" || operation.target.kind !== "command" || !scope || fingerprintJson(request) !== fingerprintJson({
      id: operation.id, agentId: operation.agentId, copyId: operation.target.copyId,
      command: parameters.command, network: parameters.network, timeoutMs: parameters.timeoutMs,
      maxOutputBytes: parameters.maxOutputBytes, cwd: scope.cwd, mounts: scope.mounts, env: scope.env,
    })) throw new ContractError("Command differs from original authorization");
    const network = execution.networkAuthorization;
    if (request.network === "approved") {
      if (!network || network.request.operation !== "command-network" || network.request.agentId !== operation.agentId ||
          network.request.toolId !== operation.toolId || network.policyRevision !== proof.policyRevision ||
          fingerprintJson(network.request.target) !== fingerprintJson(operation.target) ||
          fingerprintJson(network.request.parameters) !== fingerprintJson(parameters)) throw new ContractError("Exact network proof required");
    } else if (network) throw new ContractError("Unexpected network proof");
    await this.options.revalidateAuthorization(proof);
    if (network) await this.options.revalidateAuthorization(network);
    execution.signal?.throwIfAborted();
  }
  async run(input: CommandRequest, execution: CommandExecutionOptions = {}): Promise<OsCommandResult> {
    return this.runInvocation(input, execution);
  }
  /** Trusted parent-only retry port. No unsandboxed mode; grant cannot be supplied as tool JSON. */
  async runScopedOnce(input: CommandRequest, execution: CommandExecutionOptions, grant: NativeScopeGrant): Promise<CommandResult> {
    if (!grant || typeof grant.validateOnce !== "function" || spentGrants.has(grant)) throw new ContractError("Missing or spent parent scope capability");
    spentGrants.add(grant);
    return this.runInvocation(input, execution, grant);
  }
  private async runInvocation(input: CommandRequest, execution: CommandExecutionOptions, grant?: NativeScopeGrant): Promise<OsCommandResult> {
    const controller = new AbortController();
    let finish!: () => void;
    const entry: { agent: AgentId; controller: AbortController; done: Promise<void>; error?: unknown; timeoutError?: Error; abortReason?: unknown } = {
      agent: input.agentId, controller, done: new Promise<void>(resolve => { finish = resolve; }),
    };
    if (!Number.isSafeInteger(input.timeoutMs) || input.timeoutMs < 1 || input.timeoutMs > MAX_COMMAND_TIMEOUT_MS) throw new ContractError("Invalid command limits");
    const deadlineAt = performance.now() + input.timeoutMs;
    let deadlineFinished = false;
    const deadlineError = new DOMException("Command timed out", "TimeoutError");
    const expire = (): void => {
      if (deadlineFinished || execution.signal?.aborted || controller.signal.aborted) return;
      entry.timeoutError = deadlineError;
      controller.abort(deadlineError);
    };
    const expireIfElapsed = (): boolean => {
      if (!deadlineFinished && performance.now() >= deadlineAt) expire();
      return entry.timeoutError === deadlineError;
    };
    const checkDeadline = (): void => {
      expireIfElapsed();
      controller.signal.throwIfAborted();
    };
    const abort = (): void => { entry.abortReason = execution.signal?.reason; controller.abort(execution.signal?.reason); };
    const finishDeadline = (): void => { deadlineFinished = true; clearTimeout(timer); };
    const timer = setTimeout(expire, input.timeoutMs);
    this.pending.add(entry);
    execution.signal?.addEventListener("abort", abort, { once: true });
    if (execution.signal?.aborted) abort();
    try { return await this.execute(input, { ...execution, signal: controller.signal }, grant, finishDeadline, checkDeadline, expireIfElapsed); }
    catch (error) { entry.error = error; throw error; }
    finally { clearTimeout(timer); execution.signal?.removeEventListener("abort", abort); this.pending.delete(entry); finish(); }
  }
  private async execute(input: CommandRequest, execution: CommandExecutionOptions, retryGrant: NativeScopeGrant | undefined, finishDeadline: () => void,
    checkDeadline: () => void, didTimeout: () => boolean): Promise<OsCommandResult> {
    checkDeadline();
    const request = structuredClone(input);
    execution = { ...execution };
    const proofs = [execution.authorization, execution.networkAuthorization].filter((p): p is AuthorizedOperation => !!p);
    if (!execution.authorization || (!retryGrant && proofs.some(p => spent.has(p)))) throw new ContractError("Missing or spent native authorization");
    proofs.forEach(p => spent.add(p));
    await this.verify(request, execution);
    checkDeadline();
    const availability = await this.probe();
    checkDeadline();
    if (!availability.available) throw new ContractError(availability.reason ?? "Native sandbox unavailable");
    const project = this.options.readOnlyProject?.(request);
    const sparse = !request.mounts.length;
    if (sparse && (!project || !this.supportsSparseLiveCommandViews())) throw new ContractError("Verified sparse command view unavailable; no command ran.");
    checkDeadline();
    let scratchParent: string | undefined, parentPin: DirectoryPin | undefined, scratchPin: DirectoryPin | undefined;
    let view: LiveCommandView | SparseLiveCommandView | undefined;
    let safeToRemove = true;
    try {
      let isolated: LiveIsolation | undefined;
      if (project) {
        if (request.network !== "off" || retryGrant) throw new ContractError("Live commands cannot use network or retry grants.");
        const base = await canonicalCommandTempBase();
        checkDeadline();
        const template = path.join(base, "pi-live-command-");
        const scratchPath = path.join(template, SCRATCH_LEAF);
        if (!safePath(base) || !safePath(template) || !safePath(scratchPath)) throw new ContractError("Command temp path must be a safe literal path.");
        if (inside(project.toLowerCase(), base.toLowerCase())) throw new ContractError("Command temp must be outside the live checkout.");
        scratchParent = await mkdtemp(template);
        checkDeadline();
        if (!safePath(scratchParent)) {
          await rmdir(scratchParent);
          scratchParent = undefined;
          throw new ContractError("Command temp path must be a safe literal path.");
        }
        parentPin = pinDirectory(scratchParent, undefined, true);
        const native = nativeSafety();
        if (parentPin.mode !== 0o700) native.secure(parentPin.fd);
        if (!safePath(path.join(scratchParent, SCRATCH_LEAF))) throw new ContractError("Command scratch path must be a safe literal path.");
        scratchPin = native.pinAt(parentPin.fd, SCRATCH_LEAF, true);
        assertPrivatePin(scratchPin);
        if (scratchPin.mode !== 0o700) native.secure(scratchPin.fd);
        isolated = { project, temp: path.join(scratchParent, SCRATCH_LEAF), tempBase: base };
        if (sparse) {
          if (fingerprintJson(request.mounts) !== fingerprintJson(await this.options.permittedMounts(request))) throw new ContractError("Original sparse command scope changed.");
          checkDeadline();
          const prepared = await this.options.prepareSparseLiveCommand!(execution.authorization, execution.signal);
          if (spentViews.has(prepared)) throw new ContractError("Live command view already spent.");
          spentViews.add(prepared);
          view = prepared;
          isolated.sparseView = { directory: prepared.directory, logicalPrefix: prepared.logicalPrefix,
            revalidate: prepared.revalidate.bind(prepared), dispose: prepared.dispose.bind(prepared) };
          checkDeadline();
        } else if (this.options.prepareLiveCommand && this.supportsLiveCommandViews()) {
          if (fingerprintJson(request.mounts) !== fingerprintJson(await this.options.permittedMounts(request))) throw new ContractError("Original live command scope changed.");
          checkDeadline();
          const prepared = await this.options.prepareLiveCommand(request.agentId, request.copyId, execution.authorization.policyRevision, execution.signal);
          if (spentViews.has(prepared)) throw new ContractError("Live command view already spent.");
          spentViews.add(prepared);
          view = prepared;
          isolated.view = { cwd: prepared.cwd, mounts: structuredClone(prepared.mounts), complete: prepared.complete.bind(prepared), dispose: prepared.dispose.bind(prepared) };
          checkDeadline();
        }
      }
      return await this.launch(request, execution, retryGrant, isolated, (safe) => { safeToRemove = safe; }, finishDeadline, checkDeadline, didTimeout);
    } catch (error) {
      if (!view && error instanceof LiveCommandViewCleanupError) this.options.onCleanupFailure?.("staging");
      throw error;
    } finally {
      try { if (safeToRemove) await view?.dispose(); }
      catch (error) {
        this.options.onCleanupFailure?.("staging");
        throw error instanceof LiveCommandViewCleanupError ? error : new LiveCommandViewCleanupError(error);
      } finally {
        try {
          try {
            if (safeToRemove && scratchParent) {
              if (parentPin) {
                const native = nativeSafety();
                native.close(pinDirectory(scratchParent, parentPin, true).fd);
                const temp = path.join(scratchParent, SCRATCH_LEAF);
                if (scratchPin) {
                  native.clearCommandScratch(scratchPin.fd);
                  native.close(pinDirectory(temp, scratchPin).fd);
                }
                // Allocation itself may have failed; remove only an empty, broker-named leaf then.
                try { await rmdir(temp); }
                catch (error) { if (scratchPin || !isCode(error, "ENOENT")) throw error; }
                native.close(pinDirectory(scratchParent, parentPin, true).fd);
              }
              await rmdir(scratchParent);
            }
          } finally {
            try { if (scratchPin) nativeSafety().close(scratchPin.fd); }
            finally { if (parentPin) nativeSafety().close(parentPin.fd); }
          }
        } catch (error) {
          this.options.onCleanupFailure?.("scratch");
          throw error;
        }
      }
    }
  }

  private async launch(request: CommandRequest, execution: CommandExecutionOptions, retryGrant: NativeScopeGrant | undefined,
    isolated: LiveIsolation | undefined, markSafe: (safe: boolean) => void, finishDeadline: () => void,
    checkDeadline: () => void, didTimeout: () => boolean): Promise<OsCommandResult> {
    checkDeadline();
    const { scope, validateGrant } = await this.scope(request, execution.authorization!, retryGrant, isolated, execution.signal);
    checkDeadline();
    const supervisor = this.options.supervisor;
    const requireVerifiedExit = !!(this.options.requireVerifiedExit || isolated?.sparseView);
    if (requireVerifiedExit && (!supervisor.completion || !supervisor.verifiedExit)) {
      throw new ContractError("Native supervisor cannot verify sandbox startup and exit.");
    }
    const verifyStart = isolated?.view ? "writable" : requireVerifiedExit ? "read-only" : false;
    const payload = JSON.stringify({ scope, runtimeModule: this.options.runtimeModule, verifyStart });
    if (Buffer.byteLength(payload) > 262144) throw new ContractError("Oversized native invocation");
    // Revalidate original objects after all asynchronous scope/dependency checks; never serialize proofs.
    await this.verify(request, execution);
    checkDeadline();
    if (validateGrant) await validateGrant();
    checkDeadline();
    if (isolated && fingerprintJson(request.mounts) !== fingerprintJson(await this.options.permittedMounts(request))) {
      throw new ContractError("Verified live command scope changed before launch.");
    }
    checkDeadline();
    if (isolated?.sparseView) await isolated.sparseView.revalidate();
    checkDeadline();
    const child = supervisor.launch(process.execPath, ["--experimental-strip-types", fileURLToPath(new URL("./os-worker.ts", import.meta.url))], { cwd: scope.cwd, env: { ...environment } });
    markSafe(false);
    // Private IPC: the worker's proxy asks about unmatched hosts; only the trusted runtime authority answers.
    const network = scope.askNetwork && this.options.networkPermissions
      ? attachNetworkAsks(child, this.options.networkPermissions.begin(request.agentId, execution.signal,
              { command: request.command, agentLabel: this.options.agentLabel?.(request.agentId) ?? request.agentId })) : undefined;

    let cancelled = false, retained = 0, truncated = false;
    const out: Buffer[] = [], err: Buffer[] = [];
    const ordered: { buffer: Buffer; stream: "out" | "err" }[] | undefined = execution.retainOutputOrder ? [] : undefined;
    let disposal: Promise<void> | undefined;
    // Pending network prompts end BEFORE disposal (timeout, cancel, exit): late answers grant/persist nothing.
    const dispose = (): Promise<void> => { network?.end(); return disposal ??= supervisor.dispose(child); };
    let cleanupFailed!: (error: Error) => void;
    const cleanupFailure = new Promise<never>((_resolve, reject) => { cleanupFailed = reject; });
    void cleanupFailure.catch(() => {});
    const cancel = (): void => { cancelled = true; void dispose().catch(error => cleanupFailed(error as Error)); };

    execution.signal?.addEventListener("abort", cancel, { once: true });
    try {
      const append = (stream: "out" | "err", bytes: Buffer): void => {
        const keep = Math.min(bytes.length, request.maxOutputBytes - retained);
        if (keep > 0) {
          const buffer = Buffer.from(bytes.subarray(0, keep));
          (stream === "out" ? out : err).push(buffer);
          ordered?.push({ buffer, stream });
        }
        retained += keep;
        if (keep < bytes.length) truncated = true;
      };
      child.stdout?.on("data", (b: Buffer) => append("out", b));
      child.stderr?.on("data", (b: Buffer) => append("err", b));
      const exited = supervisor.completion?.(child) ?? new Promise<number | null>((resolve, reject) => {
        child.once("error", reject); child.once("exit", resolve);
      });
      // Observe launch errors even if private-pipe validation fails before awaiting exit.
      void exited.catch(() => {});
      const pipe = child.stdio[3] as Writable | null;
      if (!pipe || !child.stdout || !child.stderr) throw new ContractError("Supervisor did not provide private worker pipes");
      pipe.on("error", () => cancel());
      pipe.end(payload);
      if (execution.signal?.aborted) cancel();
      const code = await Promise.race([exited, cleanupFailure]);
      await dispose();
      markSafe(true);
      didTimeout();
      finishDeadline();
      let settledLive = false;
      const timedOut = didTimeout();
      const normalCompletion = !timedOut && !cancelled && !execution.signal?.aborted;
      if (isolated?.view && normalCompletion) {
        if (code === null || supervisor.verifiedExit?.(child) !== code) throw new ContractError("Live command did not report a verified normal exit; nothing was promoted.");
        await this.verify(request, execution);
        execution.signal?.throwIfAborted();
        await isolated.view.complete(execution.signal);
        settledLive = true;
      }
      if (requireVerifiedExit && normalCompletion && (code === null || supervisor.verifiedExit?.(child) !== code)) {
        const detail = boundedUtf8(Buffer.concat(err), 512).text.replace(/[\x00-\x1f\x7f-\x9f]/g, " ").trim();
        throw new ContractError(`Native sandbox did not report a verified normal exit${detail ? `: ${detail}` : "."}`);
      }
      const fallback = isolated && this.options.prepareLiveCommand && !isolated.view && !isolated.sparseView
        ? Buffer.from("[Live review] This runtime cannot verify a writable command view; Bash ran in the read-only mirror. Use TMPDIR for temporary output.\n") : undefined;
      const noticeBytes = Math.min(fallback?.byteLength ?? 0, request.maxOutputBytes);
      const stdout = boundedUtf8(Buffer.concat(out), request.maxOutputBytes - noticeBytes);
      const stderr = boundedUtf8(Buffer.concat(fallback ? [fallback, ...err] : err), request.maxOutputBytes - Buffer.byteLength(stdout.text));
      let combined: ReturnType<typeof boundedUtf8> | undefined;
      if (ordered) {
        // A UTF-8 character can straddle chunks of either pipe, independently.
        const decoder = { out: new StringDecoder("utf8"), err: new StringDecoder("utf8") };
        const parts = ordered.map(({ stream, buffer }) => decoder[stream].write(buffer));
        parts.push(decoder.out.end(), decoder.err.end());
        combined = boundedUtf8(Buffer.from((fallback?.toString() ?? "") + parts.join("")), request.maxOutputBytes);
      }
      const result: OsCommandResult = { exitCode: code, stdout: stdout.text, stderr: stderr.text,
        ...(combined ? { orderedOutput: combined.text } : {}), truncated: truncated || stdout.truncated || stderr.truncated || combined?.truncated === true,
        termination: settledLive ? "exited" : timedOut ? "timed-out" : cancelled ? "cancelled" : "exited" };
      if (settledLive) settledLiveCommandResults.add(result);
      return result;
    } finally {
      execution.signal?.removeEventListener("abort", cancel); network?.end();
      try { await dispose(); }
      catch (error) {
        this.options.onCleanupFailure?.("supervisor", { scratch: !!isolated, view: !!(isolated?.view || isolated?.sparseView) });
        throw error;
      }
      markSafe(true);
    }
  }
  async cancelFor(agentId: AgentId): Promise<void> {
    const entries = [...this.pending].filter(a => a.agent === agentId);
    entries.forEach(a => a.controller.abort()); await Promise.all(entries.map(a => a.done));
    const failures = entries.filter(a => a.error !== undefined && a.error !== a.timeoutError && a.error !== a.abortReason && !(a.error instanceof Error && a.error.name === "AbortError")).map(a => a.error);
    if (failures.length) throw new AggregateError(failures, "Native agent cancellation could not confirm cleanup");
  }
}
