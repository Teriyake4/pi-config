import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import test from "node:test";
import { sdkDirectory, assertSdkVersion } from "../../core/pi/sdk.ts";

test("stock installed Pi CLI loads all default package file entries offline with project-local config/session locks", { timeout: 45000 }, async () => {
  const parent = join(process.cwd(), ".test-tmp"); await mkdir(parent, { recursive: true });
  const cwd = await mkdtemp(join(parent, "native-stock-cli-"));
  const local = join(cwd, ".harness", "stock-cli"), config = join(local, "config"), sessions = join(local, "sessions");
  for (const directory of [config, sessions, join(local, "cache"), join(local, "tmp")]) await mkdir(directory, { recursive: true, mode: 0o700 });
  await writeFile(join(config, "settings.json"), JSON.stringify({ packages: [], extensions: [], compaction: { enabled: false }, retry: { enabled: false }, cacheWarming: "off" }), { mode: 0o600 });
  const manifest = JSON.parse(await readFile(new URL("../../package.json", import.meta.url), "utf8")) as { pi: { extensions: string[] } };
  const installed = JSON.parse(await readFile(join(sdkDirectory, "package.json"), "utf8")) as { version: string; bin: { pi: string } };
  await assertSdkVersion(); assert.equal(manifest.pi.extensions.length, 6);
  const paths = manifest.pi.extensions.map(path => resolve(process.cwd(), path));
  const args = [join(sdkDirectory, installed.bin.pi), "--offline", "--mode", "rpc", "--session-dir", sessions,
    "--provider", "anthropic", "--model", "claude-opus-4-6", "--no-extensions", "--no-mcp", "--no-skills", "--no-prompt-templates", "--no-themes", "--no-context-files",
    ...paths.flatMap(path => ["-e", path])];
  // The installed distribution's real CLI entrypoint, NOT bin/pi-harness.ts or an alias.
  // No provider credentials are inherited and every writable configuration/cache path is local.
  const child = spawn(process.execPath, args, { cwd, shell: false, stdio: ["pipe", "pipe", "pipe"],
    env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: cwd, LANG: "C", TERM: "dumb", NO_COLOR: "1",
      PI_OFFLINE: "1", PI_SKIP_VERSION_CHECK: "1", PI_CODING_AGENT_DIR: config, PI_CODING_AGENT_SESSION_DIR: sessions,
      XDG_CACHE_HOME: join(local, "cache"), TMPDIR: join(local, "tmp") } });
  let stderr = "";
  child.stderr.on("data", (bytes: Buffer) => { stderr += bytes.toString(); });
  const messages: Record<string, any>[] = [];
  const pending = new Map<string, { resolve(value: Record<string, any>): void; reject(error: Error): void }>();
  const lines = createInterface({ input: child.stdout });
  lines.on("line", line => {
    try {
      const message = JSON.parse(line) as Record<string, any>; messages.push(message);
      const request = typeof message.id === "string" ? pending.get(message.id) : undefined;
      if (request && message.type === "response") { pending.delete(message.id); request.resolve(message); }
    } catch { stderr += `\nUnexpected RPC stdout: ${line}`; }
  });
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve, reject) => {
    child.once("error", reject); child.once("exit", (code, signal) => {
      for (const request of pending.values()) request.reject(new Error(`Stock Pi exited ${code}/${signal}: ${stderr}`));
      pending.clear(); resolve({ code, signal });
    });
  });
  void exited.catch(() => {});
  const rpc = (id: string, type: string, fields: Record<string, unknown> = {}) => {
    const reply = new Promise<Record<string, any>>((resolve, reject) => { pending.set(id, { resolve, reject }); });
    child.stdin.write(JSON.stringify({ id, type, ...fields }) + "\n"); return reply;
  };
  const timer = setTimeout(() => { child.kill("SIGKILL"); }, 35000);
  try {
    const commands = await rpc("commands", "get_commands");
    assert.equal(commands.success, true, JSON.stringify(commands));
    const names = commands.data.commands.map((command: { name: string }) => command.name);
    for (const name of ["profile", "agents", "review", "follow-up"]) assert.ok(names.includes(name), `${name}: ${JSON.stringify(names)}`);
    for (const [id, message] of [["profile", "/profile show"], ["agents", "/agents status"]]) {
      const result = await rpc(id!, "prompt", { message }); assert.equal(result.success, true, JSON.stringify(result));
    }
    const state = await rpc("state", "get_state"); assert.equal(state.success, true, JSON.stringify(state));
    assert.equal(state.data.isStreaming, false);
    const notices = messages.filter(message => message.type === "extension_ui_request" && message.method === "notify").map(message => String(message.message));
    assert.ok(notices.some(text => /Write|write/.test(text)), JSON.stringify({ notices, stderr }));
    assert.ok(notices.some(text => /^Agents\b/i.test(text)), JSON.stringify({ notices, stderr }));
    assert.ok(!notices.some(text => /unavailable|not registered|bootstrap.*failed/i.test(text)), JSON.stringify({ notices, stderr }));
    assert.ok(!messages.some(message => message.type === "agent_start" || message.type === "turn_start"), "read-only slash commands never start a provider request");
    child.stdin.end();
    const end = await exited; assert.equal(end.code, 0, stderr); assert.equal(end.signal, null, stderr);
    const metadata = await readFile(join(cwd, ".harness", "session-policy.json"), "utf8");
    assert.match(metadata, /native-/); assert.ok(!metadata.includes("apiKey"));
    assert.ok(!/outside|EACCES|EPERM|extension.*failed|profile refresh lifetime/i.test(stderr), stderr);
  } finally {
    clearTimeout(timer); if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await exited.catch(() => {}); lines.close(); await rm(cwd, { recursive: true, force: true });
  }
});
