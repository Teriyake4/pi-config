import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { Transform } from "node:stream";
import { createReadStream } from "node:fs";
import path from "node:path";
import { loadRuntime, runtimeConfig, type NativeScope, type SandboxRuntime } from "./os-runtime.ts";

// fd 3 is a private parent pipe; fd 4 is Node IPC. Neither reaches the command.
const quote = (value: string): string => "'" + value.replaceAll("'", "'\\''") + "'";

async function main(): Promise<void> {
  if (!process.connected || !process.send) throw new Error("Private supervisor channel required");
  process.send({ type: "worker-ready" });
  let stopped = false, intentionalDisconnect = false;
  let requestCleanup!: () => void;
  const cleanupRequested = new Promise<void>(resolve => { requestCleanup = resolve; });
  const asks = new Map<string, (allow: boolean) => void>();
  const stop = (): void => { stopped = true; for (const resolve of asks.values()) resolve(false); asks.clear(); requestCleanup(); };
  process.on("message", message => {
    if (message && typeof message === "object" && "type" in message && message.type === "cleanup") stop();
    const m = message as { type?: unknown; id?: unknown; allow?: unknown } | null;
    if (m && m.type === "network-answer" && typeof m.id === "string") { asks.get(m.id)?.(m.allow === true); asks.delete(m.id); }
  });
  let askSeq = 0;
  // Unmatched host: ask the trusted parent (it applies denies/allow-list/prompt). Disconnect or stop = deny.
  const ask = (params: { host: string; port: number | undefined }): Promise<boolean> => new Promise(resolve => {
    if (stopped || !process.connected) return resolve(false);
    const id = String(++askSeq);
    asks.set(id, resolve);
    process.send!({ type: "network-ask", id, host: String(params.host).slice(0, 253), ...(typeof params.port === "number" ? { port: params.port } : {}) });
  });
  process.once("disconnect", () => { for (const resolve of asks.values()) resolve(false); asks.clear(); });
  process.once("disconnect", () => {
    if (intentionalDisconnect) return;
    stop();
    // Parent loss cannot leave an ordinary invocation group and its proxies indefinitely alive.
    // Escaped sessions have the same documented discovery limitation as supervisor cancellation.
    try { process.kill(-process.pid, "SIGTERM"); } catch { /* Group may already be gone. */ }
    setTimeout(() => {
      try { process.kill(-process.pid, "SIGKILL"); } catch { process.exitCode = 125; }
    }, 2500);
  });
  process.once("SIGTERM", stop);
  let runtime: SandboxRuntime | undefined, wrappedSuccessfully = false, code = 125;
    let normalExit: number | undefined;
  try {
    let size = 0;
    const chunks: Buffer[] = [];
    for await (const chunk of createReadStream("", { fd: 3, autoClose: true })) {
      const bytes = Buffer.from(chunk); size += bytes.length;
      if (size > 262144) throw new Error("Oversized native invocation");
      chunks.push(bytes);
    }
    const { scope, runtimeModule, verifyStart = false } = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
      scope: NativeScope; runtimeModule?: string; verifyStart?: false | "writable" | "read-only";
    };
    if (verifyStart !== false && verifyStart !== "writable" && verifyStart !== "read-only") throw new Error("Invalid startup verification mode");
    delete process.env.CLAUDE_CODE_TMPDIR;
    if (scope.runtimeTempDir !== undefined) {
      const scratch = scope.runtimeTempDir;
      if (typeof scratch !== "string" || !path.isAbsolute(scratch) || path.normalize(scratch) !== scratch ||
          /[\0\r\n*?\[\]{}]/.test(scratch) || scope.env.TMPDIR !== scratch || !scope.write.includes(scratch)) {
        throw new Error("Invalid broker scratch for sandbox runtime");
      }
      process.env.CLAUDE_CODE_TMPDIR = scratch;
    }
    runtime = await loadRuntime(runtimeModule);
    if (stopped) throw new Error("Invocation cancelled");
    const dependencies = runtime.checkDependencies();
    if (!Array.isArray(dependencies.errors) || !Array.isArray(dependencies.warnings) || dependencies.errors.length || dependencies.warnings.length) {
      throw new Error(`Sandbox prerequisites not verified: ${[...dependencies.errors ?? [], ...dependencies.warnings ?? []].map(String).join("; ").slice(0, 1024)}`);
    }
    await runtime.initialize(runtimeConfig(scope), scope.askNetwork ? ask : async () => false);
    if (stopped) throw new Error("Invocation cancelled");
    // The trusted wrapper can exit numerically before it starts the sandboxed shell.
    // Consume an exact, invocation-specific prefix emitted inside the sandbox, not user output.
    const marker = verifyStart ? Buffer.from(randomBytes(24).toString("hex")) : undefined;
    let command = scope.command;
    if (marker) {
      const printMarker = `printf '%s' '${marker.toString()}'`;
      // Keep the original script and the runtime's interpreter for read-only commands.
      // Writable promotion keeps its existing inner shell and stricter receipt rules.
      command = verifyStart === "read-only" ? `${printMarker} || exit 125\n${command}` : `${printMarker} && exec /bin/sh -c ${quote(command)}`;
    }
    const wrapped = await runtime.wrapWithSandbox(command);
    if (stopped || !wrapped || wrapped === command || wrapped === scope.command) throw new Error("Runtime did not apply a sandbox");
    wrappedSuccessfully = true;
    const child = spawn("/bin/sh", ["-c", wrapped], {
      cwd: scope.cwd, env: scope.env, stdio: ["ignore", marker ? "pipe" : "inherit", "inherit"], shell: false,
    });
    let started = !marker;
    if (marker) {
      let prefix = Buffer.alloc(0);
      let checked = false;
      child.stdout!.pipe(new Transform({
        transform(chunk: Buffer, _encoding, done) {
          if (checked) return done(null, chunk);
          const take = Math.min(chunk.length, marker.length - prefix.length);
          prefix = Buffer.concat([prefix, chunk.subarray(0, take)]);
          if (prefix.length < marker.length) return done();
          checked = true;
          started = prefix.equals(marker);
          done(null, started ? chunk.subarray(take) : Buffer.concat([prefix, chunk.subarray(take)]));
        },
        flush(done) { done(null, checked ? undefined : prefix); },
      })).pipe(process.stdout, { end: false });
    }
    const exit = await new Promise<number | null>((resolve, reject) => {
      child.once("error", reject);
      child.once(marker ? "close" : "exit", resolve);
    });
    code = exit ?? 1;
    // A wrapper can encode signal death as 128+signal. That is not enough to
    // promote writes. For read-only, report the numeric status once startup is verified.
    if (!stopped && started && exit !== null && (verifyStart !== "writable" || exit <= 128 || exit > 192)) normalExit = exit;
  } catch {
    process.stderr.write("Native sandbox dependency/initialization/execution failed\n");
  }
  if (process.connected) process.send!(normalExit === undefined
    ? { type: "command-incomplete", code }
    : { type: "command-exited", code: normalExit });
  // Do not orphan the worker's proxies before the parent has captured its descendants.
  await cleanupRequested;
  try {
    if (wrappedSuccessfully) await runtime!.cleanupAfterCommand();
  } finally {
    await runtime?.reset();
  }
  process.exitCode = code;
  if (process.connected) process.send!({ type: "cleanup-complete" }, () => { intentionalDisconnect = true; if (process.connected) process.disconnect(); });
}
main().catch(() => {
  process.stderr.write("Native sandbox cleanup failed\n");
  if (process.connected) process.send?.({ type: "cleanup-failed" }, () => { if (process.connected) process.disconnect(); });
  process.exitCode = 125;
});
