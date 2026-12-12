import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { DefaultNativeSupervisor } from "../../../extensions/sandbox/os-supervisor.ts";

const env = { PATH: "/usr/bin:/bin", LANG: "C", LC_ALL: "C" };
const delay = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms));
function options() { return { cwd: path.resolve("."), env }; }
async function live(pid: number): Promise<boolean> {
  return new Promise((resolve, reject) => {
    execFile("/bin/ps", ["-p", String(pid), "-o", "stat="], { env, timeout: 500 }, (error, stdout) => {
      if (error && (error as { code?: string | number }).code !== 1) { reject(error); return; }
      resolve(!!stdout.trim() && !stdout.trim().startsWith("Z"));
    });
  });
}
async function requireSupervision(t: TestContext): Promise<boolean> {
  try { return await new DefaultNativeSupervisor().probe(); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EPERM" && !((error as Error).cause as NodeJS.ErrnoException | undefined)?.code?.includes("EPERM")) throw error;
    t.skip("Runner sandbox blocks /bin/ps (EPERM); real process discovery/cleanup requires an unrestricted host, no approval requested");
    return false;
  }
}
test("native supervisor: real sanitized subprocess, private IPC, orderly cleanup and idempotent disposal", { timeout: 8000 }, async t => {
  if (!await requireSupervision(t)) return;
  const supervisor = new DefaultNativeSupervisor();
  assert.equal(await supervisor.probe(), true);
  const child = supervisor.launch(process.execPath, ["-e", `
    process.send({ type: 'worker-ready' });
    process.stdout.write(JSON.stringify(process.env));
    process.send({ type: 'command-exited', code: 7 });
    process.on('message', m => { if (m.type === 'cleanup') {
      process.send({ type: 'cleanup-complete' }, () => process.disconnect());
    }});
  `], options());
  t.after(() => supervisor.dispose(child));
  const buffers: Buffer[] = [];
  child.stdout!.on("data", (b: Buffer) => buffers.push(b));
  child.stderr!.resume();
  assert.equal(await supervisor.completion(child), 7);
  await supervisor.dispose(child);
  await supervisor.dispose(child);
  const received = JSON.parse(Buffer.concat(buffers).toString("utf8"));
  assert.deepEqual(received, env);
  assert.equal(await live(child.pid!), false);
});
test("native supervisor: observes and terminates a detached descendant that ignores TERM", { timeout: 8000 }, async t => {
  if (!await requireSupervision(t)) return;
  const supervisor = new DefaultNativeSupervisor();
  const child = supervisor.launch(process.execPath, ["-e", `
    const { spawn } = require('node:child_process');
    const child = spawn(process.execPath, ['-e', "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000); setTimeout(() => process.exit(), 7000)"], {
      detached: true, env: { PATH: '/usr/bin:/bin' }, stdio: 'ignore'
    });
    process.stdout.write(String(child.pid) + '\\n');
    setTimeout(() => process.send({ type: 'command-exited', code: 0 }), 250);
    process.on('message', m => { if (m.type === 'cleanup') {
      child.once('exit', () => process.disconnect());
    }});
  `], options());
  t.after(() => supervisor.dispose(child));
  let output = "";
  child.stdout!.on("data", (b: Buffer) => { output += b.toString("utf8"); });
  child.stderr!.resume();
  await supervisor.completion(child);
  const descendant = Number(output.trim());
  assert.ok(descendant > 1);
  assert.equal(await live(descendant), true);
  await supervisor.dispose(child);
  assert.equal(await live(descendant), false);
});
test("native supervisor: sibling invocation survives cancellation of another", { timeout: 8000 }, async t => {
  if (!await requireSupervision(t)) return;
  const supervisor = new DefaultNativeSupervisor();
  const program = `process.on('message', m => { if (m.type === 'cleanup') process.disconnect(); });`;
  const a = supervisor.launch(process.execPath, ["-e", program], options());
  const b = supervisor.launch(process.execPath, ["-e", program], options());
  for (const child of [a, b]) { child.stdout!.resume(); child.stderr!.resume(); }
  t.after(async () => { await Promise.all([supervisor.dispose(a), supervisor.dispose(b)]); });
  await delay(80);
  await supervisor.dispose(a);
  assert.equal(await live(a.pid!), false);
  assert.equal(await live(b.pid!), true);
  await supervisor.dispose(b);
});
test("native supervisor: failed runtime cleanup is explicit, not a successful command result", { timeout: 8000 }, async t => {
  if (!await requireSupervision(t)) return;
  const supervisor = new DefaultNativeSupervisor();
  const child = supervisor.launch(process.execPath, ["-e", `
    process.send({ type: 'worker-ready' });
    process.send({ type: 'command-exited', code: 0 });
    process.on('message', m => { if (m.type === 'cleanup') {
      process.send({ type: 'cleanup-failed' }, () => process.disconnect());
    }});
  `], options());
  child.stdout!.resume(); child.stderr!.resume();
  await supervisor.completion(child);
  await assert.rejects(supervisor.dispose(child), /proxy\/resource cleanup failed/);
  assert.equal(await live(child.pid!), false);
});
