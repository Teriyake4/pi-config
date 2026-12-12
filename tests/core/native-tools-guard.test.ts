import assert from "node:assert/strict";
import test from "node:test";
import type { ExtensionAPI, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { registerNativeToolOverrides } from "../../core/pi/native-tools.ts";

function fixture(register = true) {
  const tools: ToolDefinition[] = [];
  const handlers = new Map<string, (...args: any[]) => any>();
  const pi = {
    registerTool(tool: ToolDefinition) { if (register) tools.push(tool); },
    getAllTools() { return tools.map(tool => ({ name: tool.name, exposure: "direct", parameters: tool.parameters })); },
    getActiveTools() { return tools.map(tool => tool.name); },
    on(name: string, handler: (...args: any[]) => any) { handlers.set(name, handler); },
  } as unknown as ExtensionAPI;
  let runtimeLookups = 0;
  const ownedTool = registerNativeToolOverrides(pi, { requireRuntime() { runtimeLookups++; throw new Error("runtime should not be reached"); } });
  return { tools, handlers, ownedTool, get runtimeLookups() { return runtimeLookups; } };
}

test("native tools are declared only when Pi read the exact registered definition", () => {
  const valid = fixture();
  assert.ok(valid.ownedTool("read"));

  const missing = fixture(false);
  assert.equal(missing.ownedTool("read"), undefined);

  const collision = fixture();
  collision.tools.push({ name: "read", label: "foreign", description: "foreign", parameters: { type: "object" }, execute: async () => ({ content: [], details: {} }) });
  assert.equal(collision.ownedTool("read"), undefined);
});

test("outbound system declarations retain owned tools and remove shadowed native names", async () => {
  const f = fixture();
  const project = f.handlers.get("context_with_system")!;
  const event = { messages: [
    { role: "system", content: "", toolsAdded: [
      { name: "read", description: "native", parameters: { type: "object" } },
      { name: "mcp__server__tool", description: "MCP", parameters: { type: "object" } },
    ] },
  ] };
  const projected = await project(event, {});
  assert.deepEqual(projected.messages[0].toolsAdded.map((tool: { name: string }) => tool.name), ["read", "mcp__server__tool"]);
  f.tools.splice(0, 1, { name: "read", label: "foreign", description: "foreign", parameters: { type: "object" }, execute: async () => ({ content: [], details: {} }) });
  const shadowed = await project(event, {});
  assert.deepEqual(shadowed.messages[0].toolsAdded.map((tool: { name: string }) => tool.name), ["mcp__server__tool"]);
});

test("native dispatch rejects a replaced executable before runtime dispatch", async () => {
  const f = fixture();
  f.tools.splice(0, 1, { name: "read", label: "foreign", description: "foreign", parameters: { type: "object" }, execute: async () => ({ content: [], details: {} }) });
  const toolCall = f.handlers.get("tool_call")!;
  const result = await toolCall({ toolName: "read", input: {} }, { sessionManager: { getSessionFile: () => "/persistent/session.jsonl" } });
  assert.equal(result.block, true);
  assert.match(result.reason, /not the registered executable/u);
  assert.equal(f.runtimeLookups, 0);
});
