import assert from "node:assert/strict";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createInterface } from "node:readline";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { MAX_FRAME } from "../../core/acp/rpc.ts";

async function client(args: readonly string[] = [], { workspace, production, approveDelegations, acpAgentDir }: { workspace?: string; production?: boolean; approveDelegations?: boolean; acpAgentDir?: string } = {}) {
  await mkdir(".test-tmp", { recursive: true });
  const cwd = workspace ?? await mkdtemp(join(process.cwd(), ".test-tmp", "acp-"));
  const agentDir = join(cwd, ".harness", "config");
  await mkdir(agentDir, { mode: 0o700, recursive: true });
  const proc = spawn(process.execPath, ["--experimental-strip-types", "--import", new URL("./offline-network.ts", import.meta.url).href,
    fileURLToPath(new URL(production ? "../../bin/pi-acp.ts" : "./offline-agent.ts", import.meta.url)), ...args],
    { cwd, env: { PATH: process.env.PATH, HOME: agentDir, USERPROFILE: agentDir, XDG_CONFIG_HOME: agentDir, XDG_CACHE_HOME: agentDir,
      TMPDIR: process.env.TMPDIR, PI_CODING_AGENT_DIR: agentDir, ...(acpAgentDir ? { ACP_FIXTURE_AGENT_DIR: acpAgentDir } : {}) }, stdio: ["pipe", "pipe", "pipe", "ipc"] }) as ChildProcessWithoutNullStreams;
  proc.channel?.unref();
  const exited = once(proc, "exit");
  const messages: Record<string, any>[] = [];
  let stderr = "", seq = 0;
  proc.stderr.setEncoding("utf8").on("data", chunk => { stderr += chunk; });
  const lines = createInterface({ input: proc.stdout });
  lines.on("line", line => {
    const message = JSON.parse(line);
    assert.equal(message?.jsonrpc, "2.0", `Non-protocol stdout: ${line}`);
    assert.ok(typeof message.method === "string" || Object.hasOwn(message, "result") || Object.hasOwn(message, "error"));
    messages.push(message);
    // Default Write profiles are `command: "prompt"`: the ACP user approves each delegation once.
    if (approveDelegations && message.method === "session/request_permission" && message.params?.toolCall?.title === "Allow delegate?") {
      const optionId = message.params.options.find((option: { kind: string }) => option.kind === "allow_once")?.optionId;
      send({ id: message.id, result: { outcome: { outcome: "selected", optionId } } });
    }
  });
  const send = (body: Record<string, unknown>) => proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...body }) + "\n");
  async function wait(predicate: (body: Record<string, any>) => boolean, after = 0) {
    for (let i = 0; i < 800; i++) {
      const found = messages.slice(after).find(predicate);
      if (found) return found;
      if (proc.exitCode !== null) break;
      await new Promise(resolve => setTimeout(resolve, 15));
    }
    throw new Error(`Missing protocol message: ${JSON.stringify(messages)}\n${stderr}`);
  }
  const request = (method: string, params: Record<string, unknown> = {}) => {
    const id = ++seq;
    send({ id, method, params });
    return wait(body => body.id === id);
  };
  const stop = async () => { if (proc.exitCode === null) proc.kill("SIGKILL"); await exited; if (!workspace) await rm(cwd, { recursive: true, force: true }); };
  async function open(clientCapabilities: Record<string, unknown> = { unknownChildCapability: true }, mcpServers: unknown[] = []) {
    const init = await request("initialize", { protocolVersion: 1, clientCapabilities });
    assert.equal(init.result.protocolVersion, 1);
    assert.deepEqual(init.result.agentCapabilities, { loadSession: !production, promptCapabilities: { image: true, embeddedContext: true },
      mcpCapabilities: { http: false, sse: false } });
    const result = await request("session/new", { cwd, mcpServers });
    assert.ok(result.result, `${JSON.stringify(result)}\n${stderr}`);
    return result.result;
  }
  return { cwd, agentDir, proc, messages, exited, send, wait, request, stop, open, get stderr() { return stderr; } };
}

test("real SDK root over stdio: commands, configuration, attachments and staged review permission", { timeout: 35000 }, async () => {
  const c = await client(["--allow-review-writes"]);
  try {
    const { sessionId, configOptions } = await c.open();
    assert.match(c.stderr, /offline ACP diagnostic belongs on stderr/);
    assert.deepEqual(configOptions.map((option: { id: string }) => option.id), ["pi-profile"]);
    assert.equal(configOptions[0].name, "Pi Profile");
    const initial = configOptions[0].currentValue;
    assert.equal((await c.request("session/set_config_option", { sessionId, configId: "unrelated", value: "ask" })).error.code, -32602);
    const set = await c.request("session/set_config_option", { sessionId, configId: "pi-profile", value: "minimal" });
    assert.equal(set.result?.configOptions[0].currentValue, "minimal", JSON.stringify(set));
    assert.match(set.result.configOptions[0].description, /Active: Minimal/u);
    assert.match(set.result.configOptions[0].options.find((option: { value: string }) => option.value === "minimal").description, /Active/u);
    await c.wait(m => m.params?.sessionId === sessionId && m.params.update?.sessionUpdate === "config_option_update" &&
      m.params.update.configOptions[0].currentValue === "minimal");
    assert.equal((await c.request("session/set_config_option", { sessionId: "wrong", configId: "pi-profile", value: initial })).error.code, -32602);
    assert.equal((await c.request("session/set_config_option", { sessionId, configId: "pi-profile", value: initial })).result.configOptions[0].currentValue, initial);
    assert.equal((await c.request("session/resume", { sessionId })).error.code, -32601);
    const commands = await c.wait(m => m.params?.update?.sessionUpdate === "available_commands_update");
    assert.deepEqual(commands.params.update.availableCommands.map((x: { name: string }) => x.name), ["review", "profile", "agents"]);
    const prompt = (text: string) => c.request("session/prompt", { sessionId, prompt: [{ type: "text", text }] });
    assert.equal((await prompt("/sandbox")).error.code, -32602);
    assert.equal((await c.request("session/prompt", { sessionId, prompt: [{ type: "resource", resource: { uri: "file:///should-not-be-read", text: "/review accept" } }] })).result.stopReason, "end_turn");
    assert.equal((await prompt("stage proposal")).result.stopReason, "end_turn");
    await assert.rejects(readFile(join(c.cwd, "status")), { code: "ENOENT" });
    let from = c.messages.length;
    assert.equal((await prompt("/review status -- status")).result.stopReason, "end_turn");
    const status = await c.wait(m => /status/.test(m.params?.update?.content?.text ?? ""), from);
    assert.doesNotMatch(status.params.update.content.text, /staged payload/);
    from = c.messages.length;
    await prompt("/review -- status");
    await c.wait(m => /staged payload/.test(m.params?.update?.content?.text ?? ""), from);
    async function approve(command: string, option: "allow_once" | "reject_once" | "stale") {
      const from = c.messages.length;
      const job = prompt(command);
      const p = await c.wait(m => m.method === "session/request_permission", from);
      assert.equal(p.params.sessionId, sessionId);
      assert.deepEqual(p.params.options.map((option: { kind: string }) => option.kind), ["allow_once", "reject_once"]);
      const card = await c.wait(m => m.params?.update?.toolCallId === p.params.toolCall.toolCallId, from);
      assert.match(card.params.update.content[0].content.text, /status/);
      const optionId = p.params.options.find((entry: { kind: string }) => entry.kind === option)?.optionId ?? "stale";
      c.send({ id: p.id, result: { outcome: { outcome: "selected", optionId } } });
      assert.equal((await job).result.stopReason, "end_turn");
    }
    await approve("/review reject -- status", "reject_once");
    await approve("/review accept -- status", "stale");
    await assert.rejects(readFile(join(c.cwd, "status")), { code: "ENOENT" });
    await approve("/review accept -- status", "reject_once");
    await assert.rejects(readFile(join(c.cwd, "status")), { code: "ENOENT" });
    await approve("/review accept -- status", "allow_once");
    assert.equal(await readFile(join(c.cwd, "status"), "utf8"), "staged payload\n");
    await approve("/review undo", "allow_once");
    await assert.rejects(readFile(join(c.cwd, "status")), { code: "ENOENT" });
    await prompt("stage proposal");
    from = c.messages.length;
    const cancelled = prompt("/review accept -- status");
    const pending = await c.wait(m => m.method === "session/request_permission", from);
    assert.equal((await prompt("/review reject -- status")).error.code, -32000);
    const changed = await c.request("session/set_config_option", { sessionId, configId: "pi-profile", value: "minimal" });
    const activeValue = changed.result.configOptions[0].currentValue;
    assert.ok(activeValue === initial || activeValue === "minimal");
    if (activeValue === initial) assert.match(changed.result.configOptions[0].description, /Queued: Minimal/u);
    else assert.match(changed.result.configOptions[0].description, /Active: Minimal/u);
    c.send({ method: "session/cancel", params: { sessionId } });
    assert.equal((await cancelled).result.stopReason, "cancelled");
    c.send({ id: pending.id, result: { outcome: { outcome: "selected", optionId: pending.params.options[0].optionId } } });
    await assert.rejects(readFile(join(c.cwd, "status")), { code: "ENOENT" });
    const cleared = await c.request("session/set_config_option", { sessionId, configId: "pi-profile", value: initial });
    assert.equal(cleared.result.configOptions[0].currentValue, initial);
    assert.doesNotMatch(cleared.result.configOptions[0].description, /Queued:/u);
    from = c.messages.length;
    void prompt("/review accept -- status").catch(() => {});
    await c.wait(m => m.method === "session/request_permission", from);
    c.proc.stdin.end();
    assert.deepEqual(await c.exited, [0, null]);
    await assert.rejects(readFile(join(c.cwd, "status")), { code: "ENOENT" });
  } finally { await c.stop(); }
});

test("Pi Profile queues during a prompt, preserves active authority, then applies before the next prompt", { timeout: 25000 }, async () => {
  const c = await client(["--gate-profile"]);
  try {
    const { sessionId } = await c.open();
    const setProfile = (value: string) => c.request("session/set_config_option", { sessionId, configId: "pi-profile", value });
    const prompt = (value: string) => c.request("session/prompt", { sessionId, prompt: [{ type: "text", text: value }] });
    const ask = await setProfile("ask");
    assert.equal(ask.result.configOptions[0].currentValue, "ask");

    const from = c.messages.length;
    const gated = once(c.proc, "message", { signal: AbortSignal.timeout(6000) });
    const activePrompt = prompt("profile queue fixture");
    void activePrompt.catch(() => {});
    const [gateMessage] = await gated;
    assert.deepEqual(gateMessage, { gate: "profile-turn" });
    assert.equal((await prompt("/mcp")).error.code, -32000);

    const queued = await setProfile("write");
    const option = queued.result.configOptions[0];
    assert.equal(option.currentValue, "ask", "ACP currentValue reports active, not requested-but-queued");
    assert.match(option.description, /Active: Ask/u);
    assert.match(option.description, /Queued: Write/u);
    assert.match(option.options.find((choice: { value: string }) => choice.value === "ask").name, /\(active\)$/u);
    assert.match(option.options.find((choice: { value: string }) => choice.value === "write").name, /\(queued\)$/u);
    assert.match(option.options.find((choice: { value: string }) => choice.value === "ask").description, /Active/u);
    assert.match(option.options.find((choice: { value: string }) => choice.value === "write").description, /Queued; not active/u);
    await c.wait(m => m.params?.sessionId === sessionId && m.params.update?.sessionUpdate === "config_option_update" &&
      m.params.update.configOptions[0].currentValue === "ask" && /Queued: Write/u.test(m.params.update.configOptions[0].description), from);
    const notice = await c.wait(m => m.params?.sessionId === sessionId && m.params.update?.sessionUpdate === "agent_message_chunk" &&
      /Ask/.test(m.params.update.content?.text ?? "") && /Write/.test(m.params.update.content?.text ?? "") && /queued/i.test(m.params.update.content?.text ?? ""), from);
    assert.match(notice.params.update.content.text, /active/i);

    assert.equal((await setProfile("not-in-catalog")).error.code, -32602);
    assert.equal((await prompt("ordinary prompt must remain busy")).error.code, -32000);
    c.proc.send({ release: "profile-turn" });
    assert.equal((await activePrompt).result.stopReason, "end_turn");
    const activeWrite = await c.wait(m => m.params?.sessionId === sessionId && m.params.update?.sessionUpdate === "tool_call" &&
      m.params.update.title === "write", from);
    const deniedWrite = await c.wait(m => m.params?.sessionId === sessionId && m.params.update?.sessionUpdate === "tool_call_update" &&
      m.params.update.toolCallId === activeWrite.params.update.toolCallId, from);
    assert.equal(deniedWrite.params.update.status, "failed", JSON.stringify(deniedWrite));

    const nextFrom = c.messages.length;
    assert.equal((await prompt("profile next prompt fixture")).result.stopReason, "end_turn");
    const nextWrite = await c.wait(m => m.params?.sessionId === sessionId && m.params.update?.sessionUpdate === "tool_call" &&
      m.params.update.title === "write", nextFrom);
    const nextWriteResult = await c.wait(m => m.params?.sessionId === sessionId && m.params.update?.sessionUpdate === "tool_call_update" &&
      m.params.update.toolCallId === nextWrite.params.update.toolCallId, nextFrom);
    assert.equal(nextWriteResult.params.update.status, "completed", JSON.stringify(nextWriteResult));
    assert.match(JSON.stringify(nextWriteResult), /profile-next-write/u);
    await c.wait(m => m.params?.sessionId === sessionId && m.params.update?.sessionUpdate === "config_option_update" &&
      m.params.update.configOptions[0].currentValue === "write" && !/Queued:/u.test(m.params.update.configOptions[0].description), from);

    assert.equal((await setProfile("ask")).result.configOptions[0].currentValue, "ask");
    const createFrom = c.messages.length;
    assert.equal((await prompt("/profile duplicate write ACP queued custom")).result.stopReason, "end_turn");
    const created = await c.wait(m => m.params?.sessionId === sessionId && m.params.update?.sessionUpdate === "agent_message_chunk" &&
      /Created ACP queued custom \[custom-/.test(m.params.update.content?.text ?? ""), createFrom);
    const customId = /\[(custom-[^\]]+)\]/.exec(created.params.update.content.text)?.[1];
    assert.ok(customId);

    const staleFrom = c.messages.length;
    const staleGate = once(c.proc, "message", { signal: AbortSignal.timeout(6000) });
    const staleRun = prompt("profile queue fixture");
    void staleRun.catch(() => {});
    assert.deepEqual((await staleGate)[0], { gate: "profile-turn" });
    const staleQueue = await setProfile(customId);
    assert.equal(staleQueue.result.configOptions[0].currentValue, "ask");
    assert.match(staleQueue.result.configOptions[0].description, /Queued: ACP queued custom/u);

    const catalogPath = join(c.cwd, ".harness", "tool-profiles.json");
    const catalog = JSON.parse(await readFile(catalogPath, "utf8")) as { schemaVersion: number; profiles: { id: string }[] };
    await writeFile(catalogPath, `${JSON.stringify({ ...catalog, profiles: catalog.profiles.filter(profile => profile.id !== customId) }, null, 2)}\n`);
    c.proc.send({ release: "profile-turn" });
    assert.equal((await staleRun).result.stopReason, "end_turn");
    const blocked = await c.wait(m => m.params?.sessionId === sessionId && m.params.update?.sessionUpdate === "config_option_update" &&
      m.params.update.configOptions[0].currentValue === "ask" && /Blocked:/u.test(m.params.update.configOptions[0].description), staleFrom);
    assert.match(blocked.params.update.configOptions[0].description, /unknown profile/u);
    assert.match(blocked.params.update.configOptions[0].description, /Queued:/u);

    const blockedFrom = c.messages.length;
    const unavailable = await prompt("profile next prompt fixture");
    assert.equal(unavailable.result.stopReason, "end_turn");
    assert.equal(c.messages.slice(blockedFrom).some(m => m.params?.update?.sessionUpdate === "agent_message_chunk" &&
      m.params.update.content?.text === "offline response"), false, "a blocked queued profile must not start the next model run");
    const recovered = await setProfile("ask");
    assert.equal(recovered.result.configOptions[0].currentValue, "ask");
    assert.doesNotMatch(recovered.result.configOptions[0].description, /Blocked:|Queued:/u);
  } finally { await c.stop(); }
});

test("strict JSON and bounded unterminated input", { timeout: 15000 }, async () => {
  const c = await client();
  try {
    const init = await c.request("initialize", { protocolVersion: 1 });
    assert.equal(init.result.protocolVersion, 1);
    const mcp = await c.request("session/new", { cwd: c.cwd, mcpServers: {} });
    assert.equal(mcp.error.code, -32602);
    c.proc.stdin.write("not JSON\n");
    assert.equal((await c.wait(m => m.error?.code === -32700)).id, null);
    c.proc.stdin.end(Buffer.alloc(MAX_FRAME + 1, 32));
    assert.deepEqual(await c.exited, [0, null]);
  } finally { await c.stop(); }
});


const forwardedFixtures = [
  { type: "http", name: "docs", url: "https://zed.example.invalid/mcp", headers: [{ name: "X-Fixture", value: "offline-forwarded" }] },
  { name: "offline-stdio", command: "/fixture/never-executed", args: ["docs"], env: [{ name: "FIXTURE", value: "offline" }] },
  { type: "sse", name: "unsupported", url: "https://sse.example.invalid" },
];
async function exchanges(c: FixtureClient): Promise<unknown[]> {
  return (await readFile(join(c.agentDir, "mcp-exchanges.jsonl"), "utf8").catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
    return "";
  })).trim().split("\n").filter(Boolean).map(line => JSON.parse(line));
}

for (const ignore of [false, true]) test(`ACP accepts and ignores client-forwarded MCP servers (${ignore ? "with" : "without"} --ignore-forwarded-mcp)`, { timeout: 15000 }, async () => {
  const c = await client(ignore ? ["--ignore-forwarded-mcp"] : [], { production: true });
  try {
    const init = await c.request("initialize", { protocolVersion: 1 });
    assert.deepEqual(init.result.agentCapabilities.mcpCapabilities, { http: false, sse: false });
    const result = await c.request("session/new", { cwd: c.cwd, mcpServers: forwardedFixtures });
    assert.ok(result.result?.sessionId, `${JSON.stringify(result)}\n${c.stderr}`);
    if (!ignore) await c.wait(m => /Client-forwarded MCP servers are ignored/.test(m.params?.update?.content?.text ?? ""));
    assert.deepEqual(await exchanges(c), []);
    assert.doesNotMatch(JSON.stringify(c.messages), /offline-forwarded|example\.invalid|never-executed/);
    c.proc.stdin.end();
    assert.deepEqual(await c.exited, [0, null]);
  } finally { await c.stop(); }
});

type FixtureClient = Awaited<ReturnType<typeof client>>;
function select(c: FixtureClient, permission: Record<string, any>, index: number) {
  c.send({ id: permission.id, result: { outcome: { outcome: "selected", optionId: permission.params.options[index]!.optionId } } });
}

test("read-only by default, exclusive root writer, and policy-visible reload", { timeout: 35000 }, async () => {
  const c = await client();
  let other: Awaited<ReturnType<typeof client>> | undefined;
  try {
    const { sessionId } = await c.open();
    const prompt = (text: string) => c.request("session/prompt", { sessionId, prompt: [{ type: "text", text }] });
    for (const action of ["accept", "reject", "undo", "skip", "on", "review", "recovery"]) {
      assert.match((await prompt(`/review ${action}`)).error.message, /read-only/);
    }
    assert.equal((await prompt("/review status")).result.stopReason, "end_turn");
    assert.equal((await prompt("test reload")).result.stopReason, "end_turn");
    other = await client([], { workspace: c.cwd });
    await other.request("initialize", { protocolVersion: 1 });
    const load = (id = sessionId) => other!.request("session/load", { cwd: c.cwd, sessionId: id, mcpServers: [] });
    assert.match((await load("../unsafe")).error.message, /invalid ACP session/);
    assert.match((await load()).error.message, /history is locked/);
    c.proc.stdin.end();
    assert.deepEqual(await c.exited, [0, null]);
    const loaded = await load();
    assert.ok(loaded.result?.configOptions, JSON.stringify(loaded));
    const replay = await other.wait(m => m.params?.update?.content?.text === "offline response");
    assert.equal(replay.params.sessionId, sessionId);
    assert.equal(other.messages.some(m => m.params?.update?.content?.text === "test reload"), false);
    assert.equal((await other.request("session/prompt", { sessionId, prompt: [{ type: "text", text: "after reload" }] })).result.stopReason, "end_turn");
    other.proc.stdin.end();
    assert.deepEqual(await other.exited, [0, null]);
  } finally { await other?.stop(); await c.stop(); }
});


for (const disconnect of [false, true]) test(`allow reaches native pre-commit, then ${disconnect ? "EOF" : "cancel"} fences publication`, { timeout: 25000 }, async () => {
  const c = await client(["--allow-review-writes", "--gate-review"]);
  try {
    const { sessionId } = await c.open();
    const prompt = (text: string) => c.request("session/prompt", { sessionId, prompt: [{ type: "text", text }] });
    await prompt("stage proposal");
    const gated = once(c.proc, "message", { signal: AbortSignal.timeout(6000) });
    const job = prompt("/review accept -- status");
    void gated.catch(() => {});
    void job.catch(() => {});
    const permission = await c.wait(m => m.method === "session/request_permission");
    c.send({ id: permission.id, result: { outcome: { outcome: "selected", optionId: permission.params.options[0].optionId } } });
    const [message] = await gated; // Node also supplies the optional IPC send handle.
    assert.deepEqual(message, { gate: "pre-commit" });
    if (disconnect) {
      void job.catch(() => {});
      c.proc.stdin.end();
      assert.deepEqual(await c.exited, [0, null]);
    } else {
      c.send({ method: "session/cancel", params: { sessionId } });
      assert.equal((await job).result.stopReason, "cancelled");
      await c.wait(m => /Review recovery is required\. Journals:/.test(m.params?.update?.content?.text ?? ""));
    }
    await assert.rejects(readFile(join(c.cwd, "status")), { code: "ENOENT" });
  } finally { await c.stop(); }
});


test("offline native delegation emits fallback cards and resumes the exact child", { timeout: 25000 }, async () => {
  const c = await client([], { approveDelegations: true });
  try {
    const { sessionId } = await c.open();
    const prompt = (text: string) => c.request("session/prompt", { sessionId, prompt: [{ type: "text", text }] });
    assert.equal((await prompt("delegate fixture")).result.stopReason, "end_turn");
    const card = await c.wait(m => m.params?.update?.title === "Subagent offline-child · run");
    const childId = "offline-child";
    const complete = async (toolCallId: string) => c.wait(m => m.params?.update?.toolCallId === toolCallId && m.params.update.status === "completed");
    const first = await complete(card.params.update.toolCallId);
    assert.equal(first.params.update.content[0].content.text, "completed", "run cards never carry raw agent or run IDs");
    const from = c.messages.length;
    assert.equal((await prompt(`resume fixture ${childId}`)).result.stopReason, "end_turn");
    const followup = await c.wait(m => m.params?.update?.title === `Subagent ${childId} · run`, from);
    assert.notEqual(followup.params.update.toolCallId, card.params.update.toolCallId, "a resumed run gets a new card");
    await complete(followup.params.update.toolCallId);
    const permissions = c.messages.filter(m => m.method === "session/request_permission");
    assert.deepEqual(permissions.map(m => m.params.toolCall.title), ["Allow delegate?", "Allow delegate?"], "each delegating call asked the user once");
  } finally { await c.stop(); }
});


for (const deny of [false, true]) test(`negotiated ACP v1 nested children: transcript access ${deny ? "denied" : "allowed"}`, { timeout: 25000 }, async () => {
  const c = await client(["--approve-child-delegations", ...(deny ? ["--deny-child-transcript"] : [])], { approveDelegations: true });
  try {
    const { sessionId } = await c.open({ subagents: {} });
    const prompt = (id: string, text: string) => c.request("session/prompt", { sessionId: id, prompt: [{ type: "text", text }] });
    assert.equal((await prompt(sessionId, "nested fixture")).result.stopReason, "end_turn");
    const isState = (m: Record<string, any>) => m.params?.update?.sessionUpdate === "subagent_update";
    const first = await c.wait(m => isState(m) && m.params.sessionId === sessionId);
    const child = first.params.update.sessionId;
    const nested = await c.wait(m => isState(m) && m.params.sessionId === child);
    const leaf = nested.params.update.sessionId;
    assert.notEqual(child, leaf);
    assert.ok(c.messages.indexOf(first) < c.messages.indexOf(nested));
    await c.wait(m => isState(m) && m.params.sessionId === child && m.params.update.sessionId === leaf && m.params.update.state?.state === "idle");
    assert.equal((await prompt(leaf, "must not run")).error.code, -32602);
    assert.ok(c.messages.some(m => m.params?.update?.title === "Subagent offline-child · run"));
    assert.ok(c.messages.every(m => !String(m.params?.update?.title ?? "").includes(leaf) && !String(m.params?.update?.title ?? "").includes(child)), "titles use names, never raw IDs");
    assert.equal(c.messages.some(m => m.params?.update?.sessionUpdate === "session_message"), false);
    const leafText = (m: Record<string, any>) => m.params?.sessionId === leaf && m.params.update.sessionUpdate === "agent_message_chunk";
    if (deny) {
      assert.equal(c.messages.some(leafText), false);
      for (const command of ["/agents status", "/agents show offline-child"]) {
        const from = c.messages.length;
        assert.equal((await prompt(sessionId, command)).result.stopReason, "end_turn");
        const status = c.messages.slice(from).filter(m => m.params?.sessionId === sessionId && m.params.update.sessionUpdate === "agent_message_chunk");
        assert.equal(status.length, 1);
        assert.ok(status[0]!.params.update.content.text.includes(`"offline-child" · completed · parent "nested-parent"`));
        assert.ok(!status[0]!.params.update.content.text.includes(leaf) && !status[0]!.params.update.content.text.includes(child), "status never shows raw IDs");
        assert.doesNotMatch(status[0]!.params.update.content.text, /offline child context|offline response|delegate fixture/);
      }
      assert.equal((await prompt(sessionId, "/agents show foreign-id")).error.code, -32602);
    }
    else {
      const message = await c.wait(leafText);
      assert.deepEqual(message.params.update, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "offline response" } });
      assert.ok(c.messages.indexOf(nested) < c.messages.indexOf(message));
    }
  } finally { await c.stop(); }
});


test("ACP native services load sandbox.json from the ACP agentDir option (not getAgentDir): invalid fails closed, valid is enforced", { timeout: 40000 }, async () => {
  // PI_CODING_AGENT_DIR (getAgentDir) stays the default empty config; only the ACP `agentDir` option carries sandbox.json.
  for (const valid of [false, true]) {
    await mkdir(".test-tmp", { recursive: true });
    const workspace = await mkdtemp(join(process.cwd(), ".test-tmp", "acp-agentdir-"));
    const acpAgentDir = join(workspace, ".harness", "acp-agent");
    await mkdir(join(acpAgentDir, "pi-config"), { recursive: true, mode: 0o700 });
    await writeFile(join(acpAgentDir, "pi-config", "sandbox.json"), JSON.stringify({ denyList: { patterns: [valid ? "*.custom" : "a//b"] } }));
    await writeFile(join(workspace, "x.custom"), "CUSTOM-SECRET-CANARY\n");
    const c = await client([], { workspace, acpAgentDir });
    try {
      const init = await c.request("initialize", { protocolVersion: 1, clientCapabilities: {} });
      assert.equal(init.result.protocolVersion, 1);
      const opened = await c.request("session/new", { cwd: workspace, mcpServers: [] });
      if (!valid) {
        // Fail closed: no session (hence no file/bash tools) is created.
        assert.ok(opened.error && !opened.result, JSON.stringify(opened));
        assert.match(`${JSON.stringify(opened)}\n${c.stderr}`, /Sandbox deny-list configuration is invalid[\s\S]*Invalid deny pattern \\"a\/\/b\\"/);
        continue;
      }
      assert.ok(opened.result, `${JSON.stringify(opened)}\n${c.stderr}`);
      const result = await c.request("session/prompt", { sessionId: opened.result.sessionId, prompt: [{ type: "text", text: "read custom fixture" }] });
      assert.equal(result.result?.stopReason, "end_turn", JSON.stringify(result));
      assert.match(c.stderr, /fixture tool result:.*blocked by deny list: \*\.custom/);
      assert.ok(!JSON.stringify(c.messages).includes("CUSTOM-SECRET-CANARY"));
    } finally { await c.stop(); await rm(workspace, { recursive: true, force: true }); }
  }
});

test("ACP rejects a parser-valid delegation whose approval exceeds the client presenter limit, explicitly and before queuing", { timeout: 25000 }, async () => {
  const c = await client([], { approveDelegations: true });
  try {
    const { sessionId } = await c.open();
    const result = await c.request("session/prompt", { sessionId, prompt: [{ type: "text", text: "oversized delegate fixture" }] });
    assert.equal(result.result?.stopReason, "end_turn", JSON.stringify(result));
    assert.equal(c.messages.filter(m => m.method === "session/request_permission").length, 0, "nothing was queued for approval");
    const failed = c.messages.filter(m => m.params?.update?.sessionUpdate === "tool_call_update" && m.params.update.status === "failed");
    assert.equal(failed.length, 1);
    // The model receives the explicit reason (ACP hides subagent tool content; the fixture echoes what the model saw).
    assert.match(c.stderr, /Approval request is too large for this client to show in full \(\d+ bytes > 16384\); shorten the prompt/);
  } finally { await c.stop(); }
});

test("production ACP denies a child's prompted delegation immediately instead of hanging", { timeout: 25000 }, async () => {
  const c = await client([], { approveDelegations: true });
  try {
    const { sessionId } = await c.open({ subagents: {} });
    const started = Date.now();
    const result = await c.request("session/prompt", { sessionId, prompt: [{ type: "text", text: "nested fixture" }] });
    assert.equal(result.result.stopReason, "end_turn");
    assert.ok(Date.now() - started < 20000);
    const isState = (m: Record<string, any>) => m.params?.update?.sessionUpdate === "subagent_update";
    const first = await c.wait(m => isState(m) && m.params.sessionId === sessionId);
    const child = first.params.update.sessionId;
    await c.wait(m => isState(m) && m.params.sessionId === sessionId && m.params.update.sessionId === child && m.params.update.state?.state === "idle");
    assert.equal(c.messages.some(m => isState(m) && m.params.sessionId === child), false, "no grandchild was launched");
    const permissions = c.messages.filter(m => m.method === "session/request_permission");
    assert.equal(permissions.length, 1, "only the root's own delegation was presented");
  } finally { await c.stop(); }
});


test("provider failures never expose internal error text on the ACP wire", { timeout: 15000 }, async () => {
  const c = await client();
  try {
    const { sessionId } = await c.open();
    const result = await c.request("session/prompt", { sessionId, prompt: [{ type: "text", text: "provider error fixture" }] });
    assert.ok(result.error);
    assert.doesNotMatch(JSON.stringify(c.messages), /internal-provider-secret-fixture/);
  } finally { await c.stop(); }
});


test("direct production launcher neither advertises nor accepts history restore", { timeout: 10000 }, async () => {
  const c = await client(["--ignore-forwarded-mcp"], { production: true });
  try {
    const init = await c.request("initialize", { protocolVersion: 1, clientCapabilities: { subagents: null } });
    assert.equal(init.result.agentCapabilities.loadSession, false);
    assert.deepEqual(init.result.agentCapabilities.mcpCapabilities, { http: false, sse: false });
    const params = { cwd: c.cwd, sessionId: "00000000-0000-0000-0000-000000000000", mcpServers: [] };
    for (const method of ["session/load", "session/resume"]) assert.equal((await c.request(method, params)).error.code, -32601);
    c.proc.stdin.end();
    assert.deepEqual(await c.exited, [0, null]);
  } finally { await c.stop(); }
});


test("negotiated truncated child prefixes emit a stale marker, not clipped text", { timeout: 15000 }, async () => {
  const c = await client(["--truncate-child-transcript"], { approveDelegations: true });
  try {
    const { sessionId } = await c.open({ subagents: {} });
    const result = await c.request("session/prompt", { sessionId, prompt: [{ type: "text", text: "delegate fixture" }] });
    assert.equal(result.result.stopReason, "end_turn");
    const stale = await c.wait(m => m.params?.update?.title === "Subagent updates may be incomplete; use /agents status");
    assert.equal(stale.params.sessionId, sessionId);
    assert.equal(stale.params.update.status, "failed");
    assert.equal(c.messages.some(m => m.params?.sessionId !== sessionId && m.params?.update?.sessionUpdate === "agent_message_chunk"), false);
  } finally { await c.stop(); }
});

test("root broker approvals surface as ACP session/request_permission; allow, reject and cancel resolve", { timeout: 40000 }, async () => {
  const c = await client();
  try {
    const { sessionId } = await c.open();
    const prompt = () => c.request("session/prompt", { sessionId, prompt: [{ type: "text", text: "root bash fixture" }] });
    const isRoot = (m: any) => m.method === "session/request_permission" && m.params?.toolCall?.toolCallId?.startsWith("approval:");
    const result = async (from: number, toolCallId: string) =>
      (await c.wait(m => m.params?.update?.sessionUpdate === "tool_call_update" && m.params.update.toolCallId === toolCallId, from)).params.update.status;
    for (const [kind, status] of [["allow_once", "completed"], ["reject_once", "failed"]] as const) {
      const from = c.messages.length;
      const job = prompt();
      const permission = await c.wait(isRoot, from);
      assert.equal(permission.params.sessionId, sessionId);
      assert.match(permission.params.toolCall.title, /^Allow command\?/u);
      assert.deepEqual(permission.params.options.map((option: { kind: string }) => option.kind), ["allow_once", "reject_once"]);
      assert.equal(c.messages.slice(from).filter(isRoot).length, 1, "exactly one prompt per approval");
      select(c, permission, permission.params.options.findIndex((option: { kind: string }) => option.kind === kind));
      assert.equal(await result(from, permission.params.toolCall.toolCallId), status);
      assert.equal((await job).result?.stopReason, "end_turn");
      const bash = c.messages.slice(from).find(m => m.params?.update?.sessionUpdate === "tool_call" && m.params.update.title === "bash");
      assert.ok(bash);
      const ended = c.messages.slice(from).filter(m => m.params?.update?.sessionUpdate === "tool_call_update" && m.params.update.toolCallId === bash.params.update.toolCallId).at(-1);
      // Approval only admits the command; its run depends on the host sandbox backend, so only denial has a fixed result.
      if (kind === "reject_once") assert.equal(ended?.params.update.status, "failed");
      else assert.ok(ended, "approved command ran to a result instead of hanging");
      assert.equal(c.messages.slice(from).filter(isRoot).length, 1);
    }
    const from = c.messages.length;
    const job = prompt();
    const permission = await c.wait(isRoot, from);
    c.send({ method: "session/cancel", params: { sessionId } });
    assert.equal((await job).result?.stopReason, "cancelled");
    assert.equal(await result(from, permission.params.toolCall.toolCallId), "failed");
    // A late allow for the cancelled request grants nothing.
    select(c, permission, 0);
    assert.equal(c.messages.slice(from).filter(isRoot).length, 1);
  } finally { await c.stop(); }
});
