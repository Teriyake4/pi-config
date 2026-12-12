import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, stat, symlink } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { SessionManager, SettingsManager } from "@earendil-works/pi-coding-agent";
import { createEphemeralModelRuntime } from "../../core/pi/host.ts";
import { createControlledLoader, createControlledSession, assertSdkVersion } from "../../core/pi/sdk.ts";
import { createSessionFile, privateFile } from "../../core/pi/private.ts";
import { createPiTranscriptSource, VISIBLE_USER_ENTRY } from "../../core/pi/transcripts.ts";
import type { SessionSupervisor } from "../../core/sessions/index.ts";
import { unavailableService, testAgent } from "../helpers/runtime.ts";

const project = fileURLToPath(new URL("../../", import.meta.url));
async function temporary(action: (directory: string) => Promise<void>): Promise<void> {
  const parent = join(project, ".test-tmp"); await mkdir(parent, { recursive: true });
  const directory = await mkdtemp(join(parent, "host-"));
  try { await action(directory); } finally { await rm(directory, { recursive: true, force: true }); }
}

test("host SDK: exact Pi version, inline-only resources, fatal extension errors, no dynamic discovery", async () => {
  await assertSdkVersion();
  let registered = 0;
  const loader = await createControlledLoader(project, [{ name: "trusted", factory() { registered++; } }]);
  assert.equal(registered, 1);
  assert.equal(loader.getExtensions().extensions.length, 1);
  assert.deepEqual(loader.getExtensions().errors, []);
  assert.deepEqual(loader.getSkills().skills, []);
  assert.deepEqual(loader.getPrompts().prompts, []);
  assert.deepEqual(loader.getThemes().themes, []);
  assert.deepEqual(loader.getAgentsFiles().agentsFiles, []);
  assert.throws(() => loader.extendResources({ skillPaths: [] }), /forbidden/);
  await assert.rejects(loader.reload(), /new managed launch/);
  await assert.rejects(createControlledLoader(project, [{ name: "failure", factory() { throw new Error("load failed"); } }]), /load failed/);
});

test("host SDK: real offline AgentSession has no native tools, supports managed tools/commands and native queues", async () => {
  const models = await createEphemeralModelRuntime();
  const model = models.getModels("anthropic")[0]!;
  assert.ok(model);
  let handled = false;
  const loader = await createControlledLoader(project, [{ name: "scripted", factory(pi) {
    pi.registerCommand("offline-test", { description: "No model request", async handler() { handled = true; } });
    pi.registerTool({ name: "controlled", label: "Controlled", description: "Offline tool", parameters: { type: "object", properties: {} }, defaultActive: false, async execute() { return { content: [{ type: "text", text: "controlled" }], details: {} }; } });
  } }]);
  const session = await createControlledSession({ cwd: project, loader, manager: SessionManager.inMemory(project), settings: SettingsManager.inMemory({ compaction: { enabled: false } }), models, provider: model.provider, modelId: model.id });
  try {
    await session.bindExtensions({ mode: "rpc", onError(error) { throw new Error(`Unexpected extension error ${error.event}`); } });
    assert.deepEqual(session.getAllTools().map((tool) => tool.name), ["controlled"]);
    assert.deepEqual(session.getActiveToolNames(), []);
    session.setActiveToolsByName(["read", "bash", "controlled"]);
    assert.deepEqual(session.getActiveToolNames(), ["controlled"]);
    let disposition: string | undefined;
    await session.prompt("/offline-test", { preflightResult(value) { disposition = value; } });
    assert.equal(disposition, "handled"); assert.equal(handled, true);
    await session.steer("duplicate"); await session.steer("duplicate"); await session.followUp("later");
    assert.deepEqual(session.clearQueue(), { steering: ["duplicate", "duplicate"], followUp: ["later"] });
  } finally { session.dispose(); }
});

test("host private sessions: persistent identity, private modes, symlink rejection and fail-closed historical context", async () => temporary(async (directory) => {
  const store = join(directory, ".harness");
  const file = join(store, "pi", "session.jsonl"); const id = randomUUID();
  await createSessionFile(store, file, id, project);
  assert.equal((await stat(file)).mode & 0o077, 0);
  assert.equal((await stat(dirname(file))).mode & 0o077, 0);
  const manager = SessionManager.open(file);
  assert.equal(manager.getSessionId(), id);
  manager.appendMessage({ role: "user", content: "old unprovenanced attachment content", timestamp: Date.now() });
  const models = await createEphemeralModelRuntime(); const model = models.getModels("anthropic")[0]!;
  await assert.rejects(createControlledSession({ cwd: project, loader: await createControlledLoader(project, []), manager, models, settings: SettingsManager.inMemory(), provider: model.provider, modelId: model.id }), /Restored model context is unsupported/);
  const link = join(store, "pi", "link.jsonl"); await symlink(file, link);
  await assert.rejects(privateFile(store, link), /private/);
}));

test("host transcripts: Pi-owned branch projection excludes attachment bodies, tools, thinking and failed responses", async () => temporary(async (directory) => {
  const file = join(directory, ".harness", "pi", "session.jsonl"); const id = randomUUID();
  await createSessionFile(join(directory, ".harness"), file, id, project);
  const manager = SessionManager.open(file);
  const userId = manager.appendMessage({ role: "user", content: "question\n[context attachment]PRIVATE_FILE_BODY", timestamp: Date.now() });
  manager.appendCustomEntry(VISIBLE_USER_ENTRY, { entryId: userId, text: "question @file.ts" });
  manager.appendMessage({ role: "user", content: "UNMARKED_ATTACHMENT_BODY", timestamp: Date.now() });
  manager.appendMessage({ role: "toolResult", toolCallId: "tool", toolName: "read", content: [{ type: "text", text: "TOOL_SECRET" }], isError: false, timestamp: Date.now() });
  const sessions = new Proxy(unavailableService<SessionSupervisor>("sessions"), { get(target, key) { if (key === "requireAgent") return async () => ({ ...testAgent(), session: { id, file } }); return Reflect.get(target, key); } });
  const source = createPiTranscriptSource({ sessions, rootAgentId: "root", privateStoreDirectory: join(directory, ".harness") });
  const entries = await source.readEntries("root");
  assert.deepEqual(entries.map((entry) => entry.blocks), [[{ kind: "text", text: "question @file.ts" }]]);
  const persisted = await readFile(file, "utf8"); assert.ok(persisted.includes("PRIVATE_FILE_BODY"));
  assert.ok(!JSON.stringify(entries).includes("BODY")); assert.ok(!JSON.stringify(entries).includes("TOOL_SECRET"));
}));
