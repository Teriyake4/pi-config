import type { CommandExecutionOptions } from "../../core/execution/command-options.ts";
export type { CommandExecutionOptions } from "../../core/execution/command-options.ts";
import { spawn as nodeSpawn } from "node:child_process";
import type { ChildProcess, SpawnOptions } from "node:child_process";
import { randomUUID } from "node:crypto";
import { lstat, readdir, realpath } from "node:fs/promises";
import path from "node:path";
import { ContractError } from "../../core/errors.ts";
import { fingerprintJson } from "../../core/policy/bindings.ts";
import { isProtectedPath } from "../../core/policy/protected.ts";
import type { SandboxSettings } from "../../core/policy/deny-list.ts";
import type { AuthorizedOperation } from "../../core/policy/index.ts";
import { boundedUtf8 } from "./limits.ts";
import type { AgentId } from "../../core/types.ts";
import type { CommandBackend, CommandMount, CommandRequest, CommandResult } from "../../core/workspace/index.ts";

export class SandboxUnavailableError extends Error {
  constructor(message: string) { super(message); this.name = "SandboxUnavailableError"; }
}

export interface ContainerCommandBackendOptions {
  /** Absolute Docker/compatible CLI, never a shell or a model-controlled executable. */
  readonly runtimePath: string;
  /** A trusted, already built local image. Inspect pins its immutable image ID before create. */
  readonly image: string;
  readonly projectDirectory: string;
  /** Runtime-scoped hard deny list; omitted means built-in defaults (never fewer). */
  readonly sandboxSettings?: SandboxSettings;
  /** Dedicated staging directory INSIDE the project, not the project or publish root. */
  readonly stagingDirectory: string;
  /** Recomputed by trusted composition from current workspace + current policy, not model args. */
  readonly permittedMounts: (request: CommandRequest) => Promise<readonly CommandMount[]>;
  /** Concrete central policy.revalidate: verifies ORIGINAL issuance and current revision/target. */
  readonly revalidateAuthorization?: (authorization: AuthorizedOperation) => Promise<void>;
  readonly allowedEnvironment?: readonly string[];
  /** Opt-in only; per-operation command-network authorization is still mandatory upstream. */
  readonly approvedNetwork?: "bridge";
  readonly uid?: number;
  readonly gid?: number;
  readonly memoryBytes?: number;
  readonly cpus?: number;
  readonly pidsLimit?: number;
  readonly runtimeTimeoutMs?: number;
  readonly spawn?: (executable: string, args: readonly string[], options: SpawnOptions) => ChildProcess;
}

const SAFE_ENV = new Set(["PATH", "LANG", "LC_ALL", "LC_CTYPE", "TZ", "TERM", "CI", "NO_COLOR", "FORCE_COLOR"]);
const CONTROL_SOCKET_NAME = /^(?:docker|podman)\.sock$/i;
const executedAuthorizations = new WeakSet<AuthorizedOperation>();

/** Trusted broker metadata, out of band just like AbortSignal. Never model/JSON request fields. */
const CLI_ENV = Object.freeze({ PATH: "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin" });
function inside(parent: string, child: string, strict = false): boolean {
  const relative = path.relative(parent, child);
  return (!strict || relative !== "") && relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}
function positive(value: number, max: number, label: string): number {
  if (!Number.isSafeInteger(value) || value < 1 || value > max) throw new ContractError(`Invalid ${label}.`);
  return value;
}
function cleanPath(value: string): boolean { return !/[\0\r\n,]/.test(value); }

interface Invocation {
  readonly code: number | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly truncated: boolean;
  readonly aborted: boolean;
}
interface Active { readonly agentId: AgentId; readonly controller: AbortController; readonly done: Promise<void> }

/** Docker CLI protocol only. No pull/build, host command execution, or local-shell fallback. */
export class ContainerCommandBackend implements CommandBackend {
  private readonly options: ContainerCommandBackendOptions;
  private readonly active = new Set<Active>();
  private readonly allowedEnvironment: ReadonlySet<string>;

  constructor(options: ContainerCommandBackendOptions) {
    if (!path.isAbsolute(options.runtimePath) || !cleanPath(options.runtimePath) ||
        !path.isAbsolute(options.projectDirectory) || !path.isAbsolute(options.stagingDirectory) ||
        !inside(options.projectDirectory, options.stagingDirectory, true) ||
        !options.image || options.image.startsWith("-") || /[\s\0]/.test(options.image)) throw new ContractError("Invalid container backend configuration.");
    this.allowedEnvironment = new Set(options.allowedEnvironment ?? ["PATH", "LANG", "LC_ALL", "TZ", "TERM", "CI", "NO_COLOR"]);
    for (const key of this.allowedEnvironment) if (!SAFE_ENV.has(key)) throw new ContractError(`Unsafe environment allowlist key: ${key}`);
    positive(options.memoryBytes ?? 536870912, 8589934592, "memory limit");
    positive(options.pidsLimit ?? 128, 1024, "PID limit");
    positive(options.runtimeTimeoutMs ?? 5000, 30000, "runtime timeout");
    positive(options.uid ?? 65534, 2147483647, "uid");
    positive(options.gid ?? 65534, 2147483647, "gid");
    if (!Number.isFinite(options.cpus ?? 1) || (options.cpus ?? 1) <= 0 || (options.cpus ?? 1) > 8) throw new ContractError("Invalid CPU limit.");
    this.options = { ...options };
  }

  private async invoke(args: readonly string[], maxBytes = 16384, signal?: AbortSignal): Promise<Invocation> {
    if (signal?.aborted) return { code: null, stdout: "", stderr: "", truncated: false, aborted: true };
    return new Promise((resolve, reject) => {
      let child: ChildProcess;
      try {
        child = (this.options.spawn ?? nodeSpawn)(this.options.runtimePath, [...args], {
          cwd: this.options.projectDirectory, env: { ...CLI_ENV }, shell: false, detached: true, stdio: ["ignore", "pipe", "pipe"],
        });
      } catch (error) { reject(new SandboxUnavailableError(`Cannot start container runtime: ${String(error)}`)); return; }
      const stdout: Buffer[] = [], stderr: Buffer[] = [];
      let retained = 0, truncated = false, settled = false, aborted = false;
      const append = (chunks: Buffer[], data: Buffer | string): void => {
        const bytes = Buffer.isBuffer(data) ? data : Buffer.from(data);
        const count = Math.min(bytes.length, maxBytes - retained);
        if (count > 0) chunks.push(Buffer.from(bytes.subarray(0, count)));
        retained += count;
        truncated ||= count < bytes.length;
      };
      child.stdout?.on("data", (data: Buffer) => append(stdout, data));
      child.stderr?.on("data", (data: Buffer) => append(stderr, data));
      const kill = (): void => {
        aborted = true;
        try { if (child.pid) process.kill(-child.pid, "SIGKILL"); else child.kill("SIGKILL"); }
        catch { child.kill("SIGKILL"); }
      };
      const finish = (code: number | null, error?: Error): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer); clearTimeout(forceFinish);
        signal?.removeEventListener("abort", onAbort);
        if (error) reject(new SandboxUnavailableError(`Container runtime failed: ${error.message}`));
        else {
          const out = boundedUtf8(Buffer.concat(stdout), maxBytes);
          const err = boundedUtf8(Buffer.concat(stderr), maxBytes - Buffer.byteLength(out.text));
          resolve({ code, stdout: out.text, stderr: err.text, truncated: truncated || out.truncated || err.truncated, aborted });
        }
      };
      let forceFinish: ReturnType<typeof setTimeout> | undefined;
      const onAbort = (): void => { kill(); forceFinish ??= setTimeout(() => finish(null), 250); };
      const timer = setTimeout(onAbort, args[0] === "start" ? 330000 : (this.options.runtimeTimeoutMs ?? 5000));
      child.once("error", (error) => finish(null, error));
      child.once("close", (code: number | null) => finish(code));
      signal?.addEventListener("abort", onAbort, { once: true });
      if (signal?.aborted) onAbort();
    });
  }

  private async imageId(): Promise<string> {
    const info = await this.invoke(["info", "--format", "{{json .ServerVersion}}"]);
    if (info.code !== 0 || info.aborted) throw new SandboxUnavailableError("Container runtime is unavailable; no host-shell fallback.");
    const inspect = await this.invoke(["image", "inspect", "--format", "{{json .}}", this.options.image]);
    if (inspect.code !== 0 || inspect.aborted || inspect.truncated) throw new SandboxUnavailableError("Prebuilt image is not available locally; pulling is forbidden.");
    let image: { Id?: unknown; Config?: { Volumes?: unknown } };
    try { image = JSON.parse(inspect.stdout) as typeof image; }
    catch { throw new SandboxUnavailableError("Container runtime returned invalid image metadata."); }
    if (!image || typeof image.Id !== "string" || !/^sha256:[a-f0-9]{64}$/.test(image.Id) ||
        (image.Config?.Volumes && Object.keys(image.Config.Volumes).length)) throw new SandboxUnavailableError("Image must have an immutable ID and no implicit VOLUME mounts.");
    return image.Id;
  }

  async probe(): Promise<{ available: boolean; reason?: string }> {
    if (!this.options.revalidateAuthorization) return { available: false, reason: "Central command authorization verifier is unavailable." };
    try { await this.imageId(); return { available: true }; }
    catch (error) { return { available: false, reason: error instanceof Error ? error.message : String(error) }; }
  }

  private async validate(request: CommandRequest): Promise<void> {
    positive(request.timeoutMs, 300000, "command timeout"); positive(request.maxOutputBytes, 1048576, "output budget");
    if (!request.command || request.command.includes("\0") || Buffer.byteLength(request.command) > 65536) throw new ContractError("Invalid command.");
    if (request.network !== "off" && request.network !== "approved") throw new ContractError("Invalid network mode.");
    if (request.network === "approved" && this.options.approvedNetwork !== "bridge") throw new ContractError("Approved networking is not configured for this backend.");
    if (!request.mounts.length || fingerprintJson(request.mounts) !== fingerprintJson(await this.options.permittedMounts(request))) throw new ContractError("Mounts do not match the current trusted workspace scope.");
    const project = await realpath(this.options.projectDirectory);
    const staging = await realpath(this.options.stagingDirectory);
    if (!inside(project, staging, true)) throw new ContractError("Staging directory escapes the project.");
    if (!path.posix.isAbsolute(request.cwd) || path.posix.normalize(request.cwd) !== request.cwd || !cleanPath(request.cwd)) throw new ContractError("Invalid container cwd.");
    const destinations: string[] = [];
    const sources: string[] = [];
    let entries = 0;
    const checkTree = async (source: string, mountRoot?: string, prefix = ""): Promise<void> => {
      if (++entries > 100000) throw new ContractError("Mount validation exceeds entry budget.");
      // This dedicated canonical staging parent was verified above; its raw .harness
      // ancestors are storage locations, not resource identities.
      const logical = prefix && mountRoot !== undefined ? [prefix, path.relative(mountRoot, source)].filter(Boolean).join("/") : "";
      if (isProtectedPath(path.relative(staging, source), this.options.sandboxSettings) || (logical !== "" && isProtectedPath(logical, this.options.sandboxSettings)) || CONTROL_SOCKET_NAME.test(path.basename(source))) throw new ContractError("Protected file in command mount.");
      const stat = await lstat(source);
      if (stat.isSymbolicLink() || (!stat.isDirectory() && !stat.isFile()) || (stat.isFile() && stat.nlink !== 1)) throw new ContractError("Symlinks, hard links, devices and control sockets cannot be mounted.");
      if (stat.isDirectory()) for (const entry of await readdir(source)) await checkTree(path.join(source, entry), mountRoot, prefix);
    };
    let cwdMounted = false;
    for (const mount of request.mounts) {
      if (!path.isAbsolute(mount.hostPath) || !cleanPath(mount.hostPath) || path.normalize(mount.hostPath) !== mount.hostPath ||
          typeof mount.writable !== "boolean" || !cleanPath(mount.guestPath) ||
          path.posix.normalize(mount.guestPath) !== mount.guestPath ||
          !(mount.guestPath === "/workspace" || mount.guestPath.startsWith("/workspace/")) ||
          isProtectedPath(mount.guestPath, this.options.sandboxSettings) || CONTROL_SOCKET_NAME.test(path.posix.basename(mount.guestPath))) throw new ContractError("Unsafe command mount.");
      const source = await realpath(mount.hostPath);
      if (source !== mount.hostPath || !inside(staging, source, true)) throw new ContractError("Mount source is not canonical dedicated staged content.");
      if (sources.some((other) => inside(other, source) || inside(source, other)) ||
          destinations.some((other) => inside(other, mount.guestPath) || inside(mount.guestPath, other))) throw new ContractError("Overlapping command mounts are forbidden.");
      sources.push(source); destinations.push(mount.guestPath);
      await checkTree(source, source, typeof mount.logicalPrefix === "string" ? mount.logicalPrefix : "");
      if ((await lstat(source)).isDirectory() && inside(mount.guestPath, request.cwd)) cwdMounted = true;
    }
    if (!cwdMounted) throw new ContractError("Command cwd is not within a permitted directory mount.");
    for (const [key, value] of Object.entries(request.env)) {
      if (!this.allowedEnvironment.has(key) || typeof value !== "string" || /[\0\r\n]/.test(value) || value.length > 4096) throw new ContractError(`Command environment key/value is not allowlisted: ${key}`);
      if (key === "PATH" && value !== "/usr/local/bin:/usr/bin:/bin") throw new ContractError("Command PATH must contain only trusted image directories.");
    }
  }

  private async verify(request: CommandRequest, execution: CommandExecutionOptions): Promise<void> {
    const { authorization, networkAuthorization } = execution;
    const verify = this.options.revalidateAuthorization;
    if (!authorization || !verify) throw new ContractError("Command requires an original issued authorization and central verifier.");
    const operation = authorization.request;
    const parameters = operation.parameters;
    if (operation.operation !== "command" || operation.target.kind !== "command") throw new ContractError("Command authorization has the wrong operation or target.");
    const scope = parameters.scope;
    if (!scope || typeof scope !== "object" || Array.isArray(scope)) throw new ContractError("Command proof has no bound execution scope.");
    const expected = {
      id: operation.id, agentId: operation.agentId, copyId: operation.target.copyId,
      command: parameters.command, network: parameters.network, timeoutMs: parameters.timeoutMs,
      maxOutputBytes: parameters.maxOutputBytes, cwd: scope.cwd, mounts: scope.mounts, env: scope.env,
    };
    if (fingerprintJson(expected) !== fingerprintJson(request)) throw new ContractError("Command request differs from its issued authorization.");
    if (request.network === "approved") {
      if (!networkAuthorization || networkAuthorization.request.operation !== "command-network" ||
          networkAuthorization.request.agentId !== operation.agentId || networkAuthorization.request.toolId !== operation.toolId ||
          networkAuthorization.policyRevision !== authorization.policyRevision ||
          fingerprintJson(networkAuthorization.request.target) !== fingerprintJson(operation.target) ||
          fingerprintJson(networkAuthorization.request.parameters) !== fingerprintJson(parameters)) {
        throw new ContractError("Approved networking requires its own exact issued authorization.");
      }
    } else if (networkAuthorization) throw new ContractError("Unexpected networking authorization.");
    await verify(authorization);
    if (networkAuthorization) await verify(networkAuthorization);
    execution.signal?.throwIfAborted();
  }

  async run(input: CommandRequest, cancellation: CommandExecutionOptions = {}): Promise<CommandResult> {
    const request = structuredClone(input);
    // Retain proof identity while snapshotting the trusted out-of-band options.
    const execution: CommandExecutionOptions = { ...cancellation };
    execution.signal?.throwIfAborted();
    if (!execution.authorization || !this.options.revalidateAuthorization) throw new ContractError("Command requires an original issued authorization and central verifier.");
    const proofs = [execution.authorization, ...(execution.networkAuthorization ? [execution.networkAuthorization] : [])];
    if (proofs.some((proof) => executedAuthorizations.has(proof))) throw new ContractError("Command authorization has already been executed.");
    for (const proof of proofs) executedAuthorizations.add(proof);
    const controller = new AbortController();
    let complete!: () => void;
    const active: Active = { agentId: request.agentId, controller, done: new Promise<void>((resolve) => { complete = resolve; }) };
    this.active.add(active);
    const onAbort = (): void => controller.abort();
    cancellation.signal?.addEventListener("abort", onAbort, { once: true });
    if (cancellation.signal?.aborted) onAbort();
    const name = `pi-sandbox-${randomUUID()}`;
    let created = false, attemptedCreate = false, timedOut = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      controller.signal.throwIfAborted();
      await this.verify(request, execution);
      await this.validate(request);
      const image = await this.imageId();
      // Probing may have taken seconds: never use a cached mount authorization after it.
      await this.validate(request);
      controller.signal.throwIfAborted();
      timer = setTimeout(() => { timedOut = true; controller.abort(); }, request.timeoutMs);
      const args = [
        "create", "--pull=never", "--name", name, "--read-only", "--cap-drop=ALL", "--security-opt=no-new-privileges:true",
        "--network", request.network === "off" ? "none" : "bridge", "--ipc=none", "--init",
        "--user", `${this.options.uid ?? 65534}:${this.options.gid ?? 65534}`,
        "--pids-limit", String(this.options.pidsLimit ?? 128), "--memory", String(this.options.memoryBytes ?? 536870912),
        "--memory-swap", String(this.options.memoryBytes ?? 536870912), "--cpus", String(this.options.cpus ?? 1),
        "--ulimit", "nofile=1024:1024", "--ulimit", "core=0:0", "--restart=no", "--log-driver=none",
        "--tmpfs", "/tmp:rw,noexec,nosuid,nodev,size=67108864,mode=1777", "--workdir", request.cwd,
      ];
      for (const mount of request.mounts) args.push("--mount", `type=bind,src=${mount.hostPath},dst=${mount.guestPath}${mount.writable ? "" : ",readonly"}`);
      // Override image entrypoint and clear ALL image/host environment before entering the shell.
      args.push("--entrypoint", "/usr/bin/env", image, "-i", "HOME=/tmp", "TMPDIR=/tmp", "PATH=/usr/local/bin:/usr/bin:/bin");
      for (const [key, value] of Object.entries(request.env)) args.push(`${key}=${value}`);
      args.push("/bin/sh", "-c", request.command);
      // Last awaited gate before create: unchanged mounts do not preserve a stale grant.
      await this.verify(request, execution);
      controller.signal.throwIfAborted();
      attemptedCreate = true;
      const creation = await this.invoke(args, 16384, controller.signal);
      created = creation.code === 0 && !creation.aborted;
      if (!created && !controller.signal.aborted) throw new SandboxUnavailableError(`Container creation failed: ${creation.stderr}`);
      let result: Invocation = { code: null, stdout: "", stderr: "", truncated: false, aborted: true };
      if (!controller.signal.aborted) {
        await this.verify(request, execution);
        controller.signal.throwIfAborted();
        result = await this.invoke(["start", "--attach", name], request.maxOutputBytes, controller.signal);
      }
      if (!controller.signal.aborted && (result.aborted || result.code === 125)) throw new SandboxUnavailableError(`Container execution unavailable: ${result.stderr}`);
      return {
        exitCode: controller.signal.aborted ? null : result.code,
        stdout: result.stdout, stderr: result.stderr, truncated: result.truncated,
        termination: timedOut ? "timed-out" : controller.signal.aborted ? "cancelled" : "exited",
      };
    } finally {
      clearTimeout(timer);
      cancellation.signal?.removeEventListener("abort", onAbort);
      try {
        if (attemptedCreate) {
          // Killing the CLI is insufficient: kill/remove the container and its whole PID namespace.
          if (controller.signal.aborted) await this.invoke(["kill", name]);
          const removed = await this.invoke(["rm", "--force", name]);
          if (removed.aborted || (removed.code !== 0 && (created || !/no such container/i.test(removed.stderr)))) {
            throw new SandboxUnavailableError("Container cleanup could not be confirmed; runtime operator intervention required.");
          }
        }
      } finally { this.active.delete(active); complete(); }
    }
  }

  async cancelFor(agentId: AgentId): Promise<void> {
    const active = [...this.active].filter((entry) => entry.agentId === agentId);
    for (const entry of active) entry.controller.abort();
    await Promise.all(active.map((entry) => entry.done));
  }
}
