import { NativeSandboxRestriction } from "../../extensions/sandbox/native-command-backend.ts";
import assert from "node:assert/strict";
import { appendFile, readFile } from "node:fs/promises";
import { join } from "node:path";
import type { ChildProcess } from "node:child_process";
import type { CommandBackend, CommandRequest, CommandResult } from "../../core/workspace/index.ts";
import type { CommandExecutionOptions } from "../../extensions/sandbox/container-backend.ts";
import type { NativeScopeGrant, OsCommandBackendOptions } from "../../extensions/sandbox/os-backend.ts";

/** Test-only OS boundary. No command, network, or unsandboxed executor is launched. */
export class DefaultNativeSupervisor {
  async probe(): Promise<boolean> { throw new Error("Full unsandboxed execution must not be selected"); }
  launch(): ChildProcess { throw new Error("No host launch is permitted in this fixture"); }
  async dispose(): Promise<void> {}
}

export class OsCommandBackend implements CommandBackend {
  private readonly options: OsCommandBackendOptions;
  private readonly attempts = new Map<string, { request: CommandRequest; execution: CommandExecutionOptions }>();
  constructor(options: OsCommandBackendOptions) { this.options = options; }
  supportsLiveCommandViews() { return false; }
  supportsSparseLiveCommandViews() { return false; }
  async probe() { return { available: true }; }
  async cancelFor(): Promise<void> {}
  private async verify(request: CommandRequest, execution: CommandExecutionOptions): Promise<void> {
    execution.signal?.throwIfAborted();
    assert.ok(execution.authorization, "the normal policy gateway must issue an original proof");
    assert.equal(execution.authorization.request.agentId, request.agentId);
    assert.equal(execution.authorization.request.id, request.id);
    await this.options.revalidateAuthorization(execution.authorization);
    if (execution.networkAuthorization) await this.options.revalidateAuthorization(execution.networkAuthorization);
    assert.deepEqual(request.mounts, await this.options.permittedMounts(request));
    assert.equal(request.network, "off", "proposing a host cannot rewrite the original command payload");
  }
  private async audit(value: object): Promise<void> {
    await appendFile(join(this.options.stagingDirectory, "native-retry-audit.jsonl"), JSON.stringify(value) + "\n", { mode: 0o600 });
  }
  async run(request: CommandRequest, execution: CommandExecutionOptions = {}): Promise<CommandResult> {
    await this.verify(request, execution);
    if (request.command === "fixture-live-test") {
      assert.ok(this.options.readOnlyProject?.(request));
      assert.ok(request.mounts.length && request.mounts.every(mount => !mount.writable));
      const stdout = await readFile(join(request.cwd, "source.txt"), "utf8");
      return { stdout, stderr: "", exitCode: 0, termination: "exited", truncated: false };
    }
    this.attempts.set(request.id, { request, execution });
    await this.audit({ kind: "attempt", agentId: request.agentId, id: request.id, command: request.command });
    throw new NativeSandboxRestriction({ backend: "seatbelt", evidence: "verified restriction fixture" }, { paths: [], hosts: ["api.example.test"] });
  }
  async runScopedOnce(request: CommandRequest, execution: CommandExecutionOptions, grant: NativeScopeGrant): Promise<CommandResult> {
    const attempt = this.attempts.get(request.id); assert.ok(attempt);
    assert.equal(request, attempt.request, "retry retains the exact captured immutable command");
    assert.equal(execution.authorization, attempt.execution.authorization, "retry retains the original issued proof object");
    assert.equal(execution.networkAuthorization, attempt.execution.networkAuthorization);
    await this.verify(request, execution);
    await grant.validateOnce();
    await assert.rejects(grant.validateOnce(), /consumed/);
    this.attempts.delete(request.id);
    await this.audit({ kind: "scoped", agentId: request.agentId, id: request.id, command: request.command,
      network: request.network, readPaths: grant.readPaths, writePaths: grant.writePaths, hosts: grant.hosts });
    return { exitCode: 0, stdout: "exact scoped fixture retry", stderr: "", termination: "exited", truncated: false };
  }
}
