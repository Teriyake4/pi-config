import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import type { ChildProcess } from "node:child_process";
import { UnsandboxedOnceExecutor } from "../../../extensions/sandbox/escalation-executor.ts";
import type { NativeSupervisor } from "../../../extensions/sandbox/os-supervisor.ts";
import type { CommandRequest } from "../../../core/workspace/index.ts";

const request: CommandRequest = { id: "id", agentId: "child", copyId: "copy", command: "echo exact", cwd: "/staged/child", mounts: [], env: { SECRET: "must not inherit", NODE_OPTIONS: "unsafe" }, timeoutMs: 100, maxOutputBytes: 32, network: "off" };
function fixture(hang = false) {
  let launches = 0, disposed = 0;
  const supervisor: NativeSupervisor = {
    async probe() { return true; },
    launch(executable, args, options) {
      launches++;
      assert.equal(executable, "/bin/bash"); assert.deepEqual(args, ["--noprofile", "--norc", "-c", "echo exact"]);
      assert.equal(options.cwd, request.cwd); assert.deepEqual(options.env, { PATH: "/usr/bin:/bin", LANG: "C", LC_ALL: "C" });
      const child = new EventEmitter() as ChildProcess;
      Object.defineProperties(child, { stdout: { value: new PassThrough() }, stderr: { value: new PassThrough() } });
      if (!hang) queueMicrotask(() => { child.stdout!.emit("data", Buffer.from("result")); child.emit("exit", 0); });
      return child;
    },
    async dispose(child) { disposed++; child.emit("exit", null); },
  };
  return { executor: new UnsandboxedOnceExecutor(supervisor), get launches() { return launches; }, get disposed() { return disposed; } };
}
test("full once executor validates grant immediately before scrubbed parent-owned launch", async () => {
  const f = fixture(); let validations = 0;
  const result = await f.executor.run(request, async () => { validations++; assert.equal(f.launches, 0); }, new AbortController().signal);
  assert.equal(validations, 1); assert.equal(result.stdout, "result"); assert.equal(f.disposed, 1);
});
test("grant rejection and pre-abort do not launch", async () => {
  const f = fixture();
  await assert.rejects(f.executor.run(request, async () => { throw new Error("drift"); }, new AbortController().signal), /drift/);
  await assert.rejects(f.executor.run(request, async () => {}, AbortSignal.abort()));
  assert.equal(f.launches, 0);
});
test("timeout and cancellation dispose the owned invocation", async () => {
  const timed = fixture(true);
  assert.equal((await timed.executor.run({ ...request, timeoutMs: 5 }, async () => {}, new AbortController().signal)).termination, "timed-out");
  assert.equal(timed.disposed, 1);
  const cancelled = fixture(true), controller = new AbortController();
  const result = cancelled.executor.run(request, async () => {}, controller.signal);
  const timer = setTimeout(() => controller.abort(), 5);
  try { assert.equal((await result).termination, "cancelled"); }
  finally { clearTimeout(timer); }
  assert.equal(cancelled.launches, 1);
  assert.equal(cancelled.disposed, 1);
});
