import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import type { ExtensionToolContext, SessionEntry } from "@earendil-works/pi-coding-agent";
import extension from "../../../extensions/subagents/index.ts";
import { RESULT_MESSAGE_TYPE } from "../../../extensions/subagents/delivery.ts";
import type { ExtensionAPI, ExtensionContext } from "../../../core/pi/index.ts";

import { unavailableService } from "../../helpers/runtime.ts";
import { deferred, fixture, until } from "./fixtures.ts";

test("subagents is the sole discovered entry for child tools and the Agents view", async () => {
  assert.equal(extension.id, "subagents"); assert.equal(extension.implementation, "ready");
  assert.equal(typeof extension, "function"); assert.equal(typeof extension.forManagedStartup, "function");
  const manifest = JSON.parse(await readFile(new URL("../../../package.json", import.meta.url), "utf8")) as { pi: { extensions: string[] } };
  const launcher = await readFile(new URL("../../../scripts/pi-native.mjs", import.meta.url), "utf8");
  assert.equal(manifest.pi.extensions.filter((entry) => entry.endsWith("/extensions/subagents/index.ts")).length, 1);
  assert.ok(!manifest.pi.extensions.some((entry) => entry.includes("agents-view")));
  assert.ok(launcher.includes('"extensions/subagents/index.ts"'));
  assert.ok(!launcher.includes("extensions/agents-view/index.ts"));
});

test("managed registration exposes policy-backed direct tool, no approval prompts and safe-boundary result delivery", { timeout: 30000 }, async (t) => {
  const f = await fixture(t);
  const runtime = await f.runtime();
  const handlers = new Map<string, (event: never, ctx: ExtensionContext) => unknown>();
  const tools = new Map<string, Pick<Parameters<ExtensionAPI["registerTool"]>[0], "execute" | "description" | "parameters">>();
  const commands = new Map<string, Parameters<ExtensionAPI["registerCommand"]>[1]>();
  const entries: SessionEntry[] = [];
  const notices: string[] = [];
  let sends = 0; let dispatches = 0;
  const dispatch = runtime.tools.dispatch.bind(runtime.tools);
  runtime.tools.dispatch = async (...args) => { dispatches++; return dispatch(...args); };
  const pi: ExtensionAPI = {
    ...unavailableService<ExtensionAPI>("pi"),
    on(event, handler) { handlers.set(event, handler); return () => { handlers.delete(event); }; },
    registerTool(tool) { tools.set(tool.name, { execute: tool.execute, description: tool.description, parameters: tool.parameters }); },
    registerCommand(name, command) { commands.set(name, command); },
    sendMessage(message, options) {
      sends++; assert.deepEqual(options, { triggerTurn: false });
      entries.push({ type: "custom_message", id: `entry:${sends}`, parentId: null, timestamp: "now", ...message });
    },
  };
  const root = await f.sessions.requireAgent("root");
  const context: ExtensionContext = {
    ...unavailableService<ExtensionContext>("ctx"),
    hasUI: true, mode: "tui", isIdle: () => true, hasPendingMessages: () => false,
    sessionManager: { ...unavailableService<ExtensionContext["sessionManager"]>("session"), getEntries: () => entries, getSessionId: () => root.session.id, getSessionFile: () => root.session.file },
    ui: { ...unavailableService<ExtensionContext["ui"]>("ui"), notify: (message) => { notices.push(message); } },
  };
  const emit = async (type: string, event: unknown) => { await handlers.get(type)?.(event as never, context); };
  await extension.forManagedStartup(runtime)(pi);
  assert.ok(handlers.has("agent_settled")); assert.equal(handlers.has("agent_end"), false);
  assert.equal(commands.has("subagents"), false);
  assert.equal(commands.has("agents"), true, "the owning root registers /agents through the combined entrypoint");
  assert.equal(runtime.tools.requirePolicyBackedTool("subagents").capability.kind, "delegate");
  assert.deepEqual([...tools.keys()].sort(), ["agent", "get_subagent_result", "list_models", "steer_subagent"], "the four Pi tools replace the single subagents tool");
  const registered = tools.get("agent")! as unknown as { description: string; parameters: { required: string[]; properties: Record<string, { default?: unknown }> } };
  assert.deepEqual(registered.parameters.required, ["prompt"]);
  assert.equal(registered.parameters.properties.run_in_background?.default, false);
  for (const legacy of ["action", "task", "mode", "childId", "text", "profileId"]) assert.equal(legacy in registered.parameters.properties, false, legacy);
  await emit("session_start", { type: "session_start" });
  const gate = deferred(); t.after(() => gate.resolve());
  f.behavior.prompt = async () => { await gate.promise; };
  const toolContext: ExtensionToolContext = { ...context, ...unavailableService<ExtensionToolContext>("toolCtx") };
  const result = await tools.get("agent")!.execute("call", { prompt: "background", description: "background work", run_in_background: true }, undefined, undefined, toolContext);
  assert.equal(dispatches, 1, "native tool must use the same ToolRegistry dispatch as indirect calls");
  assert.equal(result.content[0]?.type, "text");
  await until(() => f.scripts.size === 1);
  const [child] = (await f.sessions.listAgents("root")).filter((agent) => agent.parentId === "root"); assert.ok(child);
  const binding = { requestId: "req", agentId: child.id, operation: "command" as const, operationFingerprint: "args", targetFingerprint: "target", policyRevision: child.policyRevision };
  f.events.publish("approval.requested", { id: "approval-ui", binding, description: "approval while parent waits", createdAt: "now", status: "pending" });
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.deepEqual(notices, [], "delegation never prompts or resolves sandbox approval");
  assert.equal(sends, 0, "approval forwarding is independent UI, not a model notification");
  gate.resolve();
  await until(async () => (await f.sessions.pendingResults("root")).length === 1);
  assert.equal(sends, 0, "worker settlement must not inject during an arbitrary parent operation");
  await emit("agent_end", { type: "agent_end", messages: [] }); assert.equal(sends, 0);
  await emit("turn_end", { type: "turn_end" });
  assert.equal(sends, 1); assert.equal(entries[0]!.type, "custom_message");
  assert.equal(entries[0]!.type === "custom_message" && entries[0]!.customType, RESULT_MESSAGE_TYPE);
  assert.equal(entries[0]!.type === "custom_message" && entries[0]!.display, true, "result is one stored custom message rendered as the notification card");
  const content = entries[0]!.type === "custom_message" ? entries[0]!.content : undefined;
  assert.equal(typeof content, "string");
  if (typeof content === "string") assert.ok(content.includes("Subagent"), "the parent model still receives the result content");
  assert.deepEqual(await f.sessions.pendingResults("root"), [], "the retained result reference is acknowledged at the same safe boundary");
  await emit("before_agent_start", { type: "before_agent_start" }); assert.equal(sends, 1);
  await emit("session_shutdown", { type: "session_shutdown" });
  const count = notices.length;
  f.events.publish("approval.requested", { id: "after-close", binding, description: "ignored", createdAt: "now", status: "pending" });
  await new Promise((resolve) => setImmediate(resolve)); assert.equal(notices.length, count);
});

test("model catalog reads only the context captured at start and rejects a changed session without a lifetime abort", { timeout: 30000 }, async (t) => {
  const f = await fixture(t);
  const runtime = await f.runtime();
  const handlers = new Map<string, (event: never, ctx: ExtensionContext) => unknown>();
  const tools = new Map<string, Pick<Parameters<ExtensionAPI["registerTool"]>[0], "execute">>();
  const pi: ExtensionAPI = {
    ...unavailableService<ExtensionAPI>("pi"),
    on(event, handler) { handlers.set(event, handler); return () => { handlers.delete(event); }; },
    registerTool(tool) { tools.set(tool.name, { execute: tool.execute }); },
    registerCommand() {}, sendMessage() {},
  };
  const root = await f.sessions.requireAgent("root");
  let sessionId = root.session.id;
  const contextWith = (models: { provider: string; id: string; api: string }[], label: string): ExtensionContext => ({
    ...unavailableService<ExtensionContext>(label),
    hasUI: false, mode: "rpc", isIdle: () => true, hasPendingMessages: () => false, model: undefined,
    modelRegistry: { ...unavailableService<ExtensionContext["modelRegistry"]>(`${label}-models`), getAvailable: () => models } as unknown as ExtensionContext["modelRegistry"],
    sessionManager: { ...unavailableService<ExtensionContext["sessionManager"]>(`${label}-session`), getEntries: () => [], getSessionId: () => sessionId, getSessionFile: () => root.session.file },
  });
  const started = contextWith([{ provider: "test", id: "bound", api: "x" }, { provider: "test", id: "router", api: "pi-virtual" }], "started");
  const decoy = contextWith([{ provider: "test", id: "decoy", api: "x" }], "decoy");
  await extension.forManagedStartup(runtime)(pi);
  const list = async (ctx: ExtensionContext) => (await tools.get("list_models")!.execute("call", {}, undefined, undefined, { ...ctx, ...unavailableService<ExtensionToolContext>("toolCtx") } as ExtensionToolContext)).content[0];
  const text = async (ctx: ExtensionContext) => { const part = await list(ctx); return part?.type === "text" ? part.text : ""; };
  await assert.rejects(text(started), /not bound to a started session/, "unavailable before start");
  await handlers.get("session_start")!({ type: "session_start" } as never, started);
  // A later flush with another context updates delivery state but not the catalog.
  await handlers.get("agent_settled")!({ type: "agent_settled" } as never, decoy);
  assert.deepEqual(JSON.parse(await text(decoy)).models, ["test/bound"]);
  const agents = (await f.sessions.listAgents("root")).length;
  sessionId = "replaced-session";
  await assert.rejects(text(started), /different Pi session/);
  const spawn = await tools.get("agent")!.execute("call", { prompt: "t", description: "t", model: "test/bound" }, undefined, undefined, { ...started, ...unavailableService<ExtensionToolContext>("toolCtx") } as ExtensionToolContext)
    .then((result) => result.content[0]?.type === "text" ? result.content[0].text : "", String);
  assert.match(spawn, /different Pi session/);
  assert.equal((await f.sessions.listAgents("root")).length, agents, "no child allocated");
  sessionId = root.session.id;
  await handlers.get("session_shutdown")!({ type: "session_shutdown" } as never, started);
  await assert.rejects(text(started), /abort|not bound/i, "cleared on dispose");
});

test("a start whose initial flush rejects the persisted identity never publishes the model catalog", { timeout: 30000 }, async (t) => {
  const f = await fixture(t);
  const runtime = await f.runtime();
  const handlers = new Map<string, (event: never, ctx: ExtensionContext) => unknown>();
  const tools = new Map<string, Pick<Parameters<ExtensionAPI["registerTool"]>[0], "execute">>();
  const pi: ExtensionAPI = {
    ...unavailableService<ExtensionAPI>("pi"),
    on(event, handler) { handlers.set(event, handler); return () => { handlers.delete(event); }; },
    registerTool(tool) { tools.set(tool.name, { execute: tool.execute }); },
    registerCommand() {}, sendMessage() {},
  };
  const root = await f.sessions.requireAgent("root");
  let sessionId = "mismatched-session";
  const ctx: ExtensionContext = {
    ...unavailableService<ExtensionContext>("ctx"),
    hasUI: false, mode: "rpc", isIdle: () => true, hasPendingMessages: () => false, model: undefined,
    modelRegistry: { ...unavailableService<ExtensionContext["modelRegistry"]>("models"), getAvailable: () => [{ provider: "test", id: "bound", api: "x" }] } as unknown as ExtensionContext["modelRegistry"],
    sessionManager: { ...unavailableService<ExtensionContext["sessionManager"]>("session"), getEntries: () => [], getSessionId: () => sessionId, getSessionFile: () => root.session.file },
  };
  const text = async () => {
    const result = await tools.get("list_models")!.execute("call", {}, undefined, undefined, { ...ctx, ...unavailableService<ExtensionToolContext>("toolCtx") } as ExtensionToolContext);
    return result.content[0]?.type === "text" ? result.content[0].text : "";
  };
  await extension.forManagedStartup(runtime)(pi);
  await assert.rejects(Promise.resolve(handlers.get("session_start")!({ type: "session_start" } as never, ctx)), /does not match/);
  await assert.rejects(text(), /not bound to a started session/);
  // Recovery within the same binding is not supported: a corrected session still cannot list.
  sessionId = root.session.id;
  await handlers.get("session_start")!({ type: "session_start" } as never, ctx);
  await assert.rejects(text(), /not bound to a started session/);
  const spawn = await tools.get("agent")!.execute("call", { prompt: "t", description: "t", model: "test/bound" }, undefined, undefined, { ...ctx, ...unavailableService<ExtensionToolContext>("toolCtx") } as ExtensionToolContext)
    .then((result) => result.content[0]?.type === "text" ? result.content[0].text : "", String);
  assert.match(spawn, /not bound to a started session/);
  assert.equal((await f.sessions.listAgents("root")).length, 1, "no child allocated");
  await handlers.get("session_shutdown")!({ type: "session_shutdown" } as never, ctx);
});
