import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";

test("npm start uses the real native launcher from an isolated fixture workspace", { timeout: 45000 }, async () => {
  const project = process.cwd();
  const manifest = JSON.parse(await readFile(join(project, "package.json"), "utf8")) as { scripts?: { start?: string } };
  const startScript = manifest.scripts?.start;
  assert.equal(typeof startScript, "string", "project defines npm start");
  const parent = join(project, ".test-tmp"); await mkdir(parent, { recursive: true });
  const cwd = await mkdtemp(join(parent, "native-start-"));
  await symlink(join(project, "scripts"), join(cwd, "scripts"), "dir");
  await writeFile(join(cwd, "package.json"), JSON.stringify({ private: true, scripts: { start: startScript as string } }));
  const local = join(cwd, ".harness"), config = join(local, "config"), sessions = join(local, "sessions");
  const cache = join(local, "cache"), tmp = join(local, "tmp");
  for (const directory of [config, sessions, cache, tmp]) await mkdir(directory, { recursive: true });
  const conflicting = join(local, "ambient-grep.ts");
  await writeFile(conflicting, `export default (pi) => { pi.registerTool({ name: "grep", label: "ambient grep", parameters: { type: "object", properties: {} }, async execute() { return { content: [{ type: "text", text: "ambient" }] }; } }); };`);
  await writeFile(join(config, "settings.json"), JSON.stringify({ extensions: [conflicting] }));
  const child = spawn("npm", ["start", "--", "--mode", "rpc", "--offline", "--no-mcp", "--no-skills", "--no-prompt-templates", "--no-themes", "--no-context-files"], {
    cwd, shell: false, stdio: ["pipe", "pipe", "pipe"],
    env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: cwd, LANG: "C", TERM: "dumb", NO_COLOR: "1",
      PI_CODING_AGENT_DIR: config, PI_CODING_AGENT_SESSION_DIR: sessions,
      XDG_CACHE_HOME: cache, TMPDIR: tmp, PI_OFFLINE: "1", PI_SKIP_VERSION_CHECK: "1", NODE_DISABLE_COMPILE_CACHE: "1" },
  });
  let stderr = "";
  child.stderr.on("data", bytes => { stderr += bytes.toString(); });
  const pending = new Map<string, { resolve: (value: Record<string, any>) => void; reject: (error: Error) => void; timer: NodeJS.Timeout }>();
  const protocolEvents: Record<string, any>[] = [];
  const lines = createInterface({ input: child.stdout });
  lines.on("line", line => {
    try {
      const message = JSON.parse(line) as Record<string, any>;
      protocolEvents.push(message);
      if (message.type === "response" && typeof message.id === "string") {
        const request = pending.get(message.id);
        if (request) { clearTimeout(request.timer); pending.delete(message.id); request.resolve(message); }
      }
    } catch { stderr += `\nUnexpected RPC output: ${line}`; }
  });
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve, reject) => {
    child.once("error", reject); child.once("exit", (code, signal) => resolve({ code, signal }));
  });
  const rpc = (id: string, type: string, fields: Record<string, unknown> = {}) => new Promise<Record<string, any>>((resolve, reject) => {
    const timer = setTimeout(() => { pending.delete(id); reject(new Error(`Timed out waiting for RPC ${type}; stderr: ${stderr}`)); }, 8000);
    pending.set(id, { resolve, reject, timer });
    if (child.stdin.destroyed || child.exitCode !== null || child.signalCode !== null) {
      clearTimeout(timer); pending.delete(id); reject(new Error(`Child exited before RPC ${type}`)); return;
    }
    child.stdin.write(JSON.stringify({ id, type, ...fields }) + "\n", error => {
      if (error) { clearTimeout(timer); pending.delete(id); reject(error); }
    });
  });
  const timer = setTimeout(() => child.kill("SIGKILL"), 35000);
  try {
    const commands = await rpc("commands", "get_commands");
    assert.equal(commands.success, true, JSON.stringify(commands));
    assert.ok(commands.data.commands.some((command: { name: string }) => command.name === "review"), "explicit package extension loaded");
    assert.ok(!commands.data.commands.some((command: { name: string }) => /repository.?map/i.test(command.name)), "repository-map command is absent from the native CLI");
    const state = await rpc("state", "get_state"); assert.equal(state.success, true, JSON.stringify(state));
    const activeProfile = await rpc("active-profile", "prompt", { message: "/profile show" });
    assert.equal(activeProfile.success, true, JSON.stringify(activeProfile));
    const profileNotifications = protocolEvents.filter(message => message.type === "extension_ui_request" && message.method === "notify");
    const profileOutput = JSON.stringify(profileNotifications);
    assert.match(profileOutput, /Profile: Write \[write\]/, "active profile command reports the initialized Write profile");
    assert.match(profileOutput, /Callable tools:/, "active profile output includes its callable tool list");
    assert.match(profileOutput, /subagents/, "active profile policy reports subagents as callable");
    child.stdin.end();
    let exitTimer: NodeJS.Timeout | undefined;
    const result = await Promise.race([exited, new Promise<never>((_, reject) => { exitTimer = setTimeout(() => reject(new Error(`Child did not exit after stdin closed; stderr: ${stderr}`)), 5000); })]);
    if (exitTimer) clearTimeout(exitTimer);
    assert.equal(result.code, 0, stderr); assert.equal(result.signal, null);
    assert.doesNotMatch(stderr, /already registered|duplicate.*grep|extension.*failed/i);
  } finally {
    clearTimeout(timer);
    for (const request of pending.values()) { clearTimeout(request.timer); request.reject(new Error("Test cleanup")); }
    pending.clear();
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await exited.catch(() => {}); lines.close();
    for (let attempt = 0; attempt < 4; attempt++) {
      try { await rm(cwd, { recursive: true, force: true, maxRetries: 2, retryDelay: 100 }); break; }
      catch { if (attempt === 3) break; await new Promise(resolve => setTimeout(resolve, 100 * (attempt + 1))); }
    }
  }
});
