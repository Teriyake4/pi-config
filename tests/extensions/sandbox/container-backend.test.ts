import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { link, mkdir, readFile, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { ContainerCommandBackend, SandboxUnavailableError } from "../../../extensions/sandbox/index.ts";
import type { CommandRequest } from "../../../core/workspace/index.ts";
import { containerFixture } from "./fixtures.ts";

test("container: immutable prebuilt image, argv-only spawn, readonly mounts/rootfs, no network or inherited environment", async (t) => {
  const f = await containerFixture(t); const backend = f.backend();
  const command = "echo 'x'; $(touch NEVER_ON_HOST)";
  assert.equal((await backend.probe()).available, true);
  const result = await backend.run({ ...f.request, command });
  assert.equal(result.stdout, "ok\n"); assert.equal(result.termination, "exited");
  const create = f.runtime.calls.find((call) => call.args[0] === "create")!;
  assert.equal(create.executable, "/trusted/docker"); assert.equal(create.options.shell, false);
  assert.equal(create.options.detached, true); assert.deepEqual(create.options.stdio, ["ignore", "pipe", "pipe"]);
  assert.deepEqual(Object.keys(create.options.env!), ["PATH"]);
  assert.equal(create.args.at(-1), command); assert.equal(create.args.at(-2), "-c");
  assert.ok(create.args.includes("sha256:" + "a".repeat(64)));
  assert.ok(!create.args.includes("prebuilt:local"));
  for (const arg of ["--pull=never", "--read-only", "--cap-drop=ALL", "--security-opt=no-new-privileges:true", "--pids-limit", "--memory", "--memory-swap", "--cpus", "--init", "--ipc=none", "--log-driver=none"]) assert.ok(create.args.includes(arg), arg);
  assert.equal(create.args[create.args.indexOf("--network") + 1], "none");
  assert.match(create.args[create.args.indexOf("--mount") + 1]!, /,readonly$/);
  assert.equal(create.args[create.args.indexOf("--entrypoint") + 1], "/usr/bin/env");
  assert.ok(create.args.includes("-i")); assert.ok(create.args.includes("HOME=/tmp"));
  assert.equal(f.runtime.calls.at(-1)!.args[0], "rm");
  assert.ok(!f.runtime.calls.some((call) => ["pull", "build", "exec"].includes(call.args[0]!)));
});

test("container: missing runtime or image fails unavailable, with absolutely no host-shell fallback", async (t) => {
  const f = await containerFixture(t);
  f.runtime.setHandler((call) => { call.process.emit("error", Object.assign(new Error("ENOENT"), { code: "ENOENT" })); });
  const backend = f.backend();
  assert.equal((await backend.probe()).available, false);
  await assert.rejects(backend.run(f.request), SandboxUnavailableError);
  assert.ok(f.runtime.calls.every((call) => call.executable === "/trusted/docker" && call.args[0] === "info"));
  f.runtime.setHandler((call) => call.args[0] === "image" ? call.process.emit("close", 1) : f.runtime.normal(call));
  const missingImage = await backend.probe(); assert.equal(missingImage.available, false); assert.match(missingImage.reason!, /pulling is forbidden/);
  await assert.rejects(backend.run(f.request), /Prebuilt image/);
  assert.ok(!f.runtime.calls.some((call) => call.args[0] === "create" || call.args[0] === "pull"));
});

test("container: image implicit volumes are rejected, not silently mounted", async (t) => {
  const f = await containerFixture(t);
  f.runtime.setHandler((call) => {
    if (call.args[0] === "image") { call.process.stdout!.emit("data", JSON.stringify({ Id: `sha256:${"a".repeat(64)}`, Config: { Volumes: { "/secrets": {} } } })); call.process.emit("close", 0); }
    else f.runtime.normal(call);
  });
  await assert.rejects(f.backend().run(f.request), /implicit VOLUME/);
  assert.ok(!f.runtime.calls.some((call) => call.args[0] === "create"));
});

for (const key of ["HOME", "ANTHROPIC_API_KEY", "OPENAI_API_KEY", "SSH_AUTH_SOCK", "DOCKER_HOST", "LD_PRELOAD", "NODE_OPTIONS", "BASH_ENV", "HTTPS_PROXY"]) test(`container: rejects forbidden environment ${key}`, async (t) => {
  const f = await containerFixture(t);
  await assert.rejects(f.backend().run({ ...f.request, env: { [key]: "secret" } }), /environment.*allowlisted/);
  assert.equal(f.runtime.calls.length, 0);
  assert.throws(() => f.backend({ allowedEnvironment: [key] }), /Unsafe environment/);
});

test("container: validates PATH/values, roots, mount modes, overlaps and guest targets", async (t) => {
  const f = await containerFixture(t); const backend = f.backend();
  for (const env of [{ PATH: "/workspace/bin:/usr/bin" }, { LANG: "en\nBAD=value" }]) await assert.rejects(backend.run({ ...f.request, env }), /PATH|environment/);
  const requests: CommandRequest[] = [
    { ...f.request, cwd: "/home/user" },
    { ...f.request, mounts: [{ ...f.request.mounts[0]!, writable: true }] },
    { ...f.request, mounts: [{ ...f.request.mounts[0]!, hostPath: f.project }] },
    { ...f.request, mounts: [{ ...f.request.mounts[0]!, guestPath: "/var/run/docker.sock" }] },
  ];
  for (const request of requests) await assert.rejects(backend.run(request), /cwd|Mounts/);
  const nested = join(f.staged, "nested"); await mkdir(nested);
  const overlap = { ...f.request, mounts: [...f.request.mounts, { hostPath: nested, guestPath: "/workspace/main/nested", writable: true }] };
  await assert.rejects(f.backend({ permittedMounts: async () => overlap.mounts }).run(overlap), /Overlapping/);
  const badGuest = { ...f.request, mounts: [{ ...f.request.mounts[0]!, guestPath: "/workspace/../etc" }] };
  await assert.rejects(f.backend({ permittedMounts: async () => badGuest.mounts }).run(badGuest), /Unsafe command mount/);
  const wholeProject = { ...f.request, mounts: [{ ...f.request.mounts[0]!, hostPath: f.project }] };
  await assert.rejects(f.backend({ permittedMounts: async () => wholeProject.mounts }).run(wholeProject), /canonical dedicated staged/);
});

for (const name of [".git", ".env", "auth.json", ".npmrc", "private.key", "id_ed25519"]) test(`container: protected ${name} never enters a command mount`, async (t) => {
  const f = await containerFixture(t); await writeFile(join(f.staged, name), "protected");
  await assert.rejects(f.backend().run(f.request), /Protected file/);
  assert.equal(f.runtime.calls.length, 0);
});

test("container: symlink and hard-link escapes are rejected even when permittedMounts returns them", async (t) => {
  const f = await containerFixture(t); const outside = join(f.project, "not-staged.txt"); await writeFile(outside, "private");
  await symlink(outside, join(f.staged, "escape"));
  await assert.rejects(f.backend().run(f.request), /Symlinks/);
  const separate = join(f.staging, "hard-linked-copy"); await mkdir(separate); await link(outside, join(separate, "hard"));
  const request = { ...f.request, mounts: [{ ...f.request.mounts[0]!, hostPath: separate }] };
  await assert.rejects(f.backend({ permittedMounts: async () => request.mounts }).run(request), /hard links/);
});

test("container: networking is disabled unless backend AND separate upstream policy opt in", async (t) => {
  const f = await containerFixture(t);
  await assert.rejects(f.backend().run({ ...f.request, network: "approved" }), /not configured/);
  await f.backend({ approvedNetwork: "bridge" }).run({ ...f.request, network: "approved" });
  const create = f.runtime.calls.find((call) => call.args[0] === "create")!;
  assert.equal(create.args[create.args.indexOf("--network") + 1], "bridge");
  assert.ok(!create.args.includes("host"));
});

test("container: mount scope is recomputed after probe; changed mounts fail closed before create", async (t) => {
  const f = await containerFixture(t); let checks = 0;
  const backend = f.backend({ permittedMounts: async () => ++checks === 1 ? f.request.mounts : [] });
  await assert.rejects(backend.run(f.request), /current trusted/);
  assert.equal(checks, 2); assert.ok(!f.runtime.calls.some((call) => call.args[0] === "create"));
});

for (const mode of ["timeout", "signal", "cancelFor"] as const) test(`container: ${mode} kills/removes named container and waits for cleanup`, async (t) => {
  const f = await containerFixture(t); let started!: () => void;
  const starting = new Promise<void>((resolve) => { started = resolve; });
  f.runtime.setHandler((call) => { if (call.args[0] === "start") started(); else f.runtime.normal(call); });
  const backend = f.backend(); const controller = new AbortController();
  const running = backend.run({ ...f.request, timeoutMs: mode === "timeout" ? 20 : 1000 }, { signal: controller.signal });
  await starting;
  if (mode === "signal") controller.abort();
  if (mode === "cancelFor") await backend.cancelFor("root");
  const result = await running;
  assert.equal(result.termination, mode === "timeout" ? "timed-out" : "cancelled"); assert.equal(result.exitCode, null);
  const create = f.runtime.calls.find((call) => call.args[0] === "create")!; const name = create.args[create.args.indexOf("--name") + 1];
  assert.deepEqual(f.runtime.calls.find((call) => call.args[0] === "kill")!.args, ["kill", name]);
  assert.deepEqual(f.runtime.calls.at(-1)!.args, ["rm", "--force", name]);
  await backend.cancelFor("root");
});

test("container: output is bounded across both streams; no unbounded log/temp output", async (t) => {
  const f = await containerFixture(t);
  f.runtime.setHandler((call) => { if (call.args[0] === "start") { call.process.stdout!.emit("data", Buffer.alloc(10000, "a")); call.process.stderr!.emit("data", Buffer.alloc(10000, "b")); call.process.emit("close", 0); } else f.runtime.normal(call); });
  const result = await f.backend().run({ ...f.request, maxOutputBytes: 37 });
  assert.ok(Buffer.byteLength(result.stdout) + Buffer.byteLength(result.stderr) <= 37); assert.equal(result.truncated, true);
  f.runtime.setHandler((call) => { if (call.args[0] === "start") { call.process.stdout!.emit("data", Buffer.alloc(100, 0xff)); call.process.stderr!.emit("data", Buffer.from("💡")); call.process.emit("close", 0); } else f.runtime.normal(call); });
  const invalidUtf8 = await f.backend().run({ ...f.request, maxOutputBytes: 7 });
  assert.ok(Buffer.byteLength(invalidUtf8.stdout) + Buffer.byteLength(invalidUtf8.stderr) <= 7);
  assert.equal(invalidUtf8.truncated, true);
});

test("container: cleanup failure is surfaced, never reported as an isolated success", async (t) => {
  const f = await containerFixture(t);
  f.runtime.setHandler((call) => call.args[0] === "rm" ? call.process.emit("close", 1) : f.runtime.normal(call));
  await assert.rejects(f.backend().run(f.request), /cleanup could not be confirmed/);
});

test("container: cancellation kills actual CLI subprocess group (container protocol remains simulated)", { timeout: 10000 }, async (t) => {
  const f = await containerFixture(t); const script = join(f.project, "fake-runtime.mjs"); const pidFile = join(f.project, "child.pid");
  await writeFile(script, `import { spawn } from 'node:child_process'; import { writeFileSync } from 'node:fs';\nconst action = process.argv[2];\nif (action === 'image') console.log(JSON.stringify({ Id: 'sha256:${"a".repeat(64)}', Config: { Volumes: null } }));\nif (action === 'start') { const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' }); writeFileSync(${JSON.stringify(pidFile)}, String(child.pid)); setInterval(() => {}, 1000); }\n`);
  const backend = f.backend({ runtimePath: process.execPath, spawn: (executable, args, options) => spawn(executable, [script, ...args], options) });
  const controller = new AbortController(); const running = backend.run(f.request, { signal: controller.signal });
  let childPid: number | undefined;
  for (let count = 0; count < 100 && !childPid; count++) { try { childPid = Number(await readFile(pidFile, "utf8")); } catch { await new Promise((resolve) => setTimeout(resolve, 10)); } }
  assert.ok(childPid, "actual CLI helper should have started its child");
  t.after(() => { try { process.kill(childPid!, "SIGKILL"); } catch {} });
  controller.abort(); assert.equal((await running).termination, "cancelled");
  let alive = true;
  for (let count = 0; count < 100 && alive; count++) { try { process.kill(childPid, 0); await new Promise((resolve) => setTimeout(resolve, 10)); } catch { alive = false; } }
  assert.equal(alive, false, "detached runtime CLI descendants must be killed, not only their parent");
});
