import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { fchmodSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readdir, realpath, rm, rmdir, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import type { Writable } from "node:stream";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { OsCommandBackend, type NativeSupervisor } from "../../core/execution/os-backend.ts";
import { nativeSafety } from "../../native/index.ts";
import type { AuthorizedOperation } from "../../core/policy/index.ts";
import type { CommandRequest } from "../../core/workspace/index.ts";

for (const scenario of ["nonzero", "cancel", "timeout", "prepare-timeout", "prep-worker-timeout", "probe-timeout", "teardown-timeout", "publication-after-deadline", "caller-timeout-reason", "startup", "signal", "teardown", "late-cancel", "admitted-cancel", "read-only-fallback"] as const) {
  test(`live command private view: ${scenario}`, { timeout: 5000 }, async t => {
    const base = await mkdtemp(join(await realpath(tmpdir()), "pi-live-test-"));
    t.after(() => rm(base, { recursive: true, force: true }));
    const project = join(base, "project"), staging = join(project, "copies"), mirror = join(staging, "original"), view = join(base, "view");
    await mkdir(mirror, { recursive: true });
    await mkdir(view, { mode: 0o700 });
    const events: string[] = [];
    let cancelForAfterTimeout: Promise<void> | undefined;
    let releaseTeardown!: () => void, enterTeardown!: () => void;
    const teardownGate = new Promise<void>(resolve => { releaseTeardown = resolve; });
    const teardownEntered = new Promise<void>(resolve => { enterTeardown = resolve; });
    if (["timeout", "prepare-timeout", "prep-worker-timeout", "probe-timeout", "teardown-timeout", "publication-after-deadline"].includes(scenario)) {
      t.mock.timers.enable({ apis: ["setTimeout"] });
    }
    const controller = new AbortController();
    const request: CommandRequest = { id: "command", agentId: "agent", copyId: "copy", command: "exit 7", cwd: mirror,
      mounts: [{ hostPath: mirror, guestPath: mirror, writable: false }], env: {}, network: "off", timeoutMs: ["timeout", "prepare-timeout", "prep-worker-timeout", "probe-timeout", "teardown-timeout", "publication-after-deadline"].includes(scenario) ? 60_000 : 2000, maxOutputBytes: 100 };
    const { command, cwd, mounts, env, network, timeoutMs, maxOutputBytes } = request;
    const authorization = { request: { id: request.id, agentId: request.agentId, operation: "command", toolId: "bash", target: { kind: "command", copyId: request.copyId },
      parameters: { command, network, timeoutMs, maxOutputBytes, scope: { cwd, mounts, env } } }, policyRevision: "revision" } as unknown as AuthorizedOperation;
    let payload: { scope: { denyWrite: string[]; write: string[]; hosts: string[]; runtimeTempDir?: string }; verifyStart: false | "writable" } | undefined;
    let closed: Promise<unknown>;
    const supervisor: NativeSupervisor = {
      probe: async () => { if (scenario === "probe-timeout") { t.mock.timers.tick(request.timeoutMs + 1); return false; } return true; }, supportsLiveViews: () => scenario !== "read-only-fallback",
      launch(_file, _args, options) {
        assert.equal(options.cwd, scenario === "read-only-fallback" ? mirror : view);
        // This child reads the protocol and never runs the command. The fixture owns its receipt.
        const fixtureScript = scenario === "teardown-timeout"
          ? "process.stdout.write(require('node:fs').readFileSync(3)); setTimeout(() => process.exit(0), 100)"
          : "process.stdout.write(require('node:fs').readFileSync(3))";
        const child = spawn(process.execPath, ["-e", fixtureScript], { stdio: ["ignore", "pipe", "pipe", "pipe"] });
        const chunks: Buffer[] = [];
        child.stdout!.on("data", bytes => chunks.push(bytes));
        closed = once(child, "close").then(() => { payload = JSON.parse(Buffer.concat(chunks).toString()); });
        return child;
      },
      async completion() {
        if (scenario === "cancel") controller.abort();
        if (scenario === "caller-timeout-reason") controller.abort(new DOMException("caller cancellation", "TimeoutError"));
        if (scenario === "timeout") t.mock.timers.tick(request.timeoutMs + 1);
        if (scenario === "prep-worker-timeout") t.mock.timers.tick(20_001);
        return scenario === "signal" ? null : 7;
      },
      verifiedExit: () => scenario === "startup" || scenario === "signal" ? undefined : 7,
      async dispose(_child: ChildProcess) {
        if (scenario === "teardown-timeout") { enterTeardown(); await teardownGate; }
        await closed;
        events.push("teardown");
        if (scenario === "teardown") {
          await chmod(payload!.scope.write[1]!, 0o000);
          throw new Error("unconfirmed teardown");
        }
        if (scenario === "late-cancel") controller.abort();
      },
    };
    const backend = new OsCommandBackend({ stagingDirectory: staging, denyProtected: [join(project, ".git")], systemReadPaths: [], supervisor,
      runtimeModule: "data:text/javascript,export const SandboxManager={checkDependencies(){},initialize(){},wrapWithSandbox(){},cleanupAfterCommand(){},reset(){}}",
      readOnlyProject: () => project, permittedMounts: async () => mounts,
      async revalidateAuthorization(original) { assert.equal(original, authorization); },
      async prepareLiveCommand(id, copy, revision, signal) {
        assert.notEqual(scenario, "read-only-fallback", "an unsupported supervisor must not prepare a writable view");
        if (scenario === "prepare-timeout") return await new Promise<never>((_resolve, reject) => {
          signal!.addEventListener("abort", () => {
            cancelForAfterTimeout = backend.cancelFor(request.agentId);
            reject(signal!.reason);
          }, { once: true });
          if (signal!.aborted) reject(signal!.reason);
          t.mock.timers.tick(request.timeoutMs + 1);
        });
        if (scenario === "prep-worker-timeout") t.mock.timers.tick(40_000);
        assert.deepEqual([id, copy, revision], [request.agentId, request.copyId, authorization.policyRevision]);
        return { cwd: view, mounts: [{ hostPath: view, guestPath: view, writable: true }],
          async complete(signal) {
            assert.equal(signal?.aborted, false);
            if (scenario === "publication-after-deadline") {
              t.mock.timers.tick(request.timeoutMs + 1);
              assert.equal(signal?.aborted, false, "confirmed disposal disarms the attempt deadline before publication");
            }
            if (scenario === "admitted-cancel") controller.abort();
            events.push("promote");
          }, async dispose() { events.push("dispose-view"); } };
      },
    });
    const run = backend.run(request, { authorization, signal: controller.signal });
    if (scenario === "teardown-timeout") {
      await teardownEntered;
      t.mock.timers.tick(request.timeoutMs + 1);
      releaseTeardown();
    }
    if (scenario === "prepare-timeout" || scenario === "probe-timeout") {
      await assert.rejects(run, error => error instanceof Error && error.name === "TimeoutError");
      await cancelForAfterTimeout;
      assert.equal(payload, undefined, "preparation timeout must not launch the worker");
      assert.deepEqual(events, [], "no unreturned view may be promoted or disposed as if it were captured");
      return;
    } else if (scenario === "startup" || scenario === "signal") await assert.rejects(run, /verified normal exit/);
    else if (scenario === "teardown") await assert.rejects(run, /unconfirmed teardown/);
    else {
      const result = await run;
      assert.equal(result.exitCode, 7);
      assert.equal(result.termination, scenario === "nonzero" || scenario === "admitted-cancel" || scenario === "read-only-fallback" || scenario === "publication-after-deadline" ? "exited" : scenario === "timeout" || scenario === "prep-worker-timeout" || scenario === "teardown-timeout" ? "timed-out" : "cancelled");
            if (scenario === "read-only-fallback") assert.match(result.stderr, /cannot verify a writable command view/);
    }
    assert.ok(payload);
    assert.equal(payload.verifyStart, scenario === "read-only-fallback" ? false : "writable");
    assert.deepEqual(payload.scope.hosts, []);
    assert.deepEqual(payload.scope.denyWrite, [project]);
    const scratch = payload.scope.write.at(-1)!;
    assert.equal(payload.scope.runtimeTempDir, scratch, "only the broker-pinned scratch is passed to the runtime");
    const parent = dirname(scratch);
    if (scenario !== "teardown") await assert.rejects(stat(parent), { code: "ENOENT" });
    if (scenario === "read-only-fallback") {
      assert.equal(payload.scope.write.length, 1); // Only the isolated TMPDIR is writable.
      assert.deepEqual(events, ["teardown"]);
      return;
    }
    assert.equal(payload.scope.write.length, 2);
    assert.equal(payload.scope.write[0], view);
    if (scenario === "teardown") {
      assert.deepEqual(events, ["teardown"]);
      // Production quarantines both directories; the fixture knows its child is gone.
      try {
        assert.equal((await stat(parent)).mode & 0o777, 0o700);
        assert.deepEqual(await readdir(parent), [basename(scratch)]);
        assert.equal((await stat(scratch)).mode & 0o777, 0);
      } finally { await chmod(scratch, 0o700); await rm(parent, { recursive: true, force: true }); }
    } else assert.deepEqual(events, scenario === "nonzero" || scenario === "admitted-cancel" || scenario === "publication-after-deadline" ? ["teardown", "promote", "dispose-view"] : ["teardown", "dispose-view"]);
  });
}

for (const scenario of ["wrapper exits zero before startup", "Bash script exits 130"] as const) test(`read-only verified route: ${scenario}`, { timeout: 5000 }, async t => {
  const startsShell = scenario === "Bash script exits 130";
  const base = await mkdtemp(join(await realpath(tmpdir()), "pi-receipt-test-"));
  t.after(() => rm(base, { recursive: true, force: true }));
  const project = join(base, "project"), staging = join(base, "staging"), cwd = join(staging, "copy");
  await mkdir(cwd, { recursive: true }); await mkdir(project);
  const mounts = [{ hostPath: cwd, guestPath: cwd, writable: false }];
  const command = startsShell ? [
    "# Preserve the initial comment and the runtime's non-POSIX Bash mode.",
    "if shopt -oq posix; then exit 81; fi",
    "values=(one two)",
    'if [[ ${values[1]} == two ]]; then',
    "  /bin/cat <<'TEXT'",
    "literal $values",
    "TEXT",
    '  printf "bash: %s\\n" "${values[1]}"',
    "fi",
    "exit 130",
  ].join("\n") : "printf 'the command ran'";
  const scope = { cwd, mounts, env: {} }, timeoutMs = 2000, maxOutputBytes = 100;
  const request: CommandRequest = { ...scope, id: "request", agentId: "agent", copyId: "copy", command, network: "off", timeoutMs, maxOutputBytes };
  const operation = { id: request.id, agentId: request.agentId, operation: "command" as const, toolId: "native-user-bash",
    target: { kind: "command" as const, copyId: request.copyId, cwd: { workspaceId: "w", rootId: "project", path: "" } },
    parameters: { command, network: "off", timeoutMs, maxOutputBytes, scope } };
  const authorization: AuthorizedOperation = { request: operation, policyRevision: "revision", target: { reference: operation.target, canonicalPaths: [cwd], fingerprint: "copy" } };
  const messages: { type: string; code?: number }[] = [];
  let output = "", closed: Promise<unknown>, completion: Promise<number | null>;
  const supervisor: NativeSupervisor = {
    async probe() { return true; },
    launch(executable, args, options) {
      // Use the real worker and private IPC without the host process-table dependency.
      const child = spawn(executable, [...args], { ...options, stdio: ["ignore", "pipe", "pipe", "pipe", "ipc"] });
      t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL"); });
      child.stdout!.on("data", bytes => { output += bytes; });
      closed = once(child, "close");
      completion = new Promise((resolve, reject) => {
        child.once("error", reject); child.once("exit", resolve);
        child.on("message", message => {
          const receipt = message as (typeof messages)[number];
          messages.push(receipt);
          if (receipt.type.startsWith("command-")) resolve(receipt.code!);
        });
      });
      return child;
    },
    completion: () => completion,
    verifiedExit: child => messages.some(receipt => receipt.type === "command-exited" && receipt.code === child.exitCode) ? child.exitCode! : undefined,
    async dispose(child) { if (child.connected) child.send({ type: "cleanup" }); await closed; assert.ok(messages.some(receipt => receipt.type === "cleanup-complete")); },
  };
  const runtimeModule = "data:text/javascript," + encodeURIComponent(`export const SandboxManager = {
    checkDependencies() { return {errors: [], warnings: []}; }, initialize() {},
    wrapWithSandbox(command) {
      ${startsShell ? String.raw`return "exec /bin/bash -c '" + command.replaceAll("'", "'\\''") + "'";` : "return 'exit 0';"}
    }, cleanupAfterCommand() {}, reset() {},
  };`);
  const backend = new OsCommandBackend({ stagingDirectory: staging, denyProtected: [project], systemReadPaths: [], supervisor, runtimeModule,
    readOnlyProject: () => project, requireVerifiedExit: true, permittedMounts: async () => mounts,
    async revalidateAuthorization(proof) { assert.equal(proof, authorization); },
  });
  const run = backend.run(request, { authorization, retainOutputOrder: true });
  if (startsShell) {
    const result = await run;
    assert.equal(result.termination, "exited");
    assert.equal(result.exitCode, 130);
    assert.equal(result.stdout, "literal $values\nbash: two\n");
    assert.equal(result.orderedOutput, result.stdout);
    assert.deepEqual(messages.find(receipt => receipt.type.startsWith("command-")), { type: "command-exited", code: 130 });
  } else {
    await assert.rejects(run, /did not report a verified normal exit/);
    assert.deepEqual(messages.find(receipt => receipt.type.startsWith("command-")), { type: "command-incomplete", code: 0 });
    assert.equal(output, "");
  }
});

test("command scratch cleanup uses a fixed descriptor budget beyond 512 levels", { timeout: 10000 }, async () => {
  const scratch = await mkdtemp(join(await realpath(tmpdir()), "pi-deep-scratch-"));
  const native = nativeSafety(), root = native.pin(scratch);
  let fd = root.fd;
  try {
    // Descriptor-relative creation, just like cleanup, does not rely on PATH_MAX.
    for (let i = 0; i < 600; i++) {
      if (i % 40 === 0) native.create(fd, "sibling", Buffer.from("kept until cleanup"), 0o600);
      const child = native.pinAt(fd, "d", true);
      if (fd !== root.fd) native.close(fd);
      fd = child.fd;
    }
    native.create(fd, "leaf", Buffer.from("scratch"), 0o600);
    fchmodSync(fd, 0);
  } finally {
    if (fd !== root.fd) native.close(fd);
    try {
      native.clearCommandScratch(root.fd);
      assert.deepEqual(native.list(root.fd, 0), []);
    } finally { native.close(root.fd); }
    await rmdir(scratch);
  }
});

for (const scenario of ["normal", "wrapper-failure", "initialization-failure", "signal", "ambiguous-exit"] as const) {
  test(`worker receipt: ${scenario}`, { timeout: 5000 }, async t => {
    const worker = fileURLToPath(new URL("../../core/execution/os-worker.ts", import.meta.url));
    const child = spawn(process.execPath, ["--experimental-strip-types", worker], { stdio: ["ignore", "pipe", "pipe", "pipe", "ipc"] });
    t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL"); });
    const closed = once(child, "close");
    let output = "";
    child.stdout!.on("data", chunk => { output += chunk; });
    child.stderr!.resume();
    const messages: { type: string; code?: number }[] = [];
    child.on("message", message => {
      const record = message as (typeof messages)[number];
      messages.push(record);
      if (record.type.startsWith("command-")) child.send({ type: "cleanup" });
    });
    const runtimeModule = "data:text/javascript," + encodeURIComponent(`export const SandboxManager = {
      checkDependencies() { return {errors: [], warnings: []}; },
      async initialize() { ${scenario === "initialization-failure" ? "throw new Error('setup');" : ""} },
      async wrapWithSandbox(command) { return ${scenario === "wrapper-failure" ? "'exit 9'" : "':; ' + command"}; },
      cleanupAfterCommand() {}, async reset() {},
    };`);
    const command = scenario === "signal" ? "kill -TERM $$" : scenario === "ambiguous-exit" ? "printf 'before exit'; exit 130" : "printf '%s' \"a'b\"; exit 7";
    (child.stdio[3] as Writable).end(JSON.stringify({ runtimeModule, verifyStart: "writable",
      scope: { command, cwd: process.cwd(), env: {}, read: [], write: [], deny: [], hosts: [] } }));
    await closed;
    assert.equal(messages.filter(message => message.type === "command-exited").length, scenario === "normal" ? 1 : 0);
    if (scenario === "normal") {
      assert.deepEqual(messages.find(message => message.type === "command-exited"), { type: "command-exited", code: 7 });
      assert.equal(output, "a'b");
    } else if (scenario === "ambiguous-exit") {
      assert.equal(output, "before exit");
      assert.deepEqual(messages.find(message => message.type === "command-incomplete"), { type: "command-incomplete", code: 130 });
    } else assert.equal(messages.filter(message => message.type === "command-incomplete").length, 1);
    assert.ok(messages.some(message => message.type === "cleanup-complete"));
  });
}
