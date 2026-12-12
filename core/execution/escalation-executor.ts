import { ContractError } from "../errors.ts";
import type { CommandRequest, CommandResult } from "../workspace/index.ts";
import type { NativeSupervisor } from "./os-supervisor.ts";
import { boundedUtf8 } from "./limits.ts";
import { frozenJson } from "./registry.ts";

/** Parent-owned full-bypass executor. This is NOT a CommandBackend fallback and accepts no
 * model-supplied grant. Only a holder's once-grant validator may authorize its launch. */
export class UnsandboxedOnceExecutor {
  private readonly supervisor: NativeSupervisor;
  constructor(supervisor: NativeSupervisor) { this.supervisor = supervisor; }
  async run(input: CommandRequest, validateOnce: () => Promise<void>, signal: AbortSignal): Promise<CommandResult> {
    const request = frozenJson(input);
    signal.throwIfAborted();
    if (!request.cwd.startsWith("/") || request.cwd.includes("\0") || !request.command || request.command.includes("\0") || Buffer.byteLength(request.command) > 65536 ||
        !Number.isSafeInteger(request.timeoutMs) || request.timeoutMs < 1 || request.timeoutMs > 300000 ||
        !Number.isSafeInteger(request.maxOutputBytes) || request.maxOutputBytes < 1 || request.maxOutputBytes > 1048576) throw new ContractError("Invalid full-bypass invocation limits.");
    if (!await this.supervisor.probe()) throw new ContractError("Trusted unsandboxed executor unavailable.");
    await validateOnce();
    signal.throwIfAborted();
    const child = this.supervisor.launch("/bin/bash", ["--noprofile", "--norc", "-c", request.command], {
      cwd: request.cwd, env: { PATH: "/usr/bin:/bin", LANG: "C", LC_ALL: "C" },
    });
    const stdout: Buffer[] = [], stderr: Buffer[] = [];
    let retained = 0, truncated = false, cancelled = false, timedOut = false;
    let disposal: Promise<void> | undefined;
    const dispose = () => disposal ??= this.supervisor.dispose(child);
    let cleanupFailed!: (error: unknown) => void;
    const cleanupFailure = new Promise<never>((_resolve, reject) => { cleanupFailed = reject; });
    void cleanupFailure.catch(() => {});
    const cancel = () => { cancelled = true; void dispose().catch(cleanupFailed); };
    const timer = setTimeout(() => { timedOut = true; cancel(); }, request.timeoutMs);
    signal.addEventListener("abort", cancel, { once: true });
    const exited = new Promise<number | null>((resolve, reject) => { child.once("error", reject); child.once("exit", resolve); });
    void exited.catch(() => {});
    try {
      if (!child.stdout || !child.stderr) throw new ContractError("Trusted executor must provide bounded output pipes.");
      const append = (buffers: Buffer[], data: Buffer) => {
        const keep = Math.min(data.length, request.maxOutputBytes - retained);
        if (keep > 0) buffers.push(Buffer.from(data.subarray(0, keep)));
        retained += keep; truncated ||= keep < data.length;
      };
      child.stdout.on("data", (data: Buffer) => append(stdout, data));
      child.stderr.on("data", (data: Buffer) => append(stderr, data));
      if (signal.aborted) cancel();
      const exitCode = await Promise.race([exited, cleanupFailure]);
      await dispose();
      const out = boundedUtf8(Buffer.concat(stdout), request.maxOutputBytes);
      const err = boundedUtf8(Buffer.concat(stderr), request.maxOutputBytes - Buffer.byteLength(out.text));
      return { exitCode, stdout: out.text, stderr: err.text, truncated: truncated || out.truncated || err.truncated,
        termination: timedOut ? "timed-out" : cancelled ? "cancelled" : "exited" };
    } finally {
      clearTimeout(timer); signal.removeEventListener("abort", cancel); await dispose();
    }
  }
}
