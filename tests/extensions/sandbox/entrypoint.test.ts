import assert from "node:assert/strict";
import test from "node:test";
import extension from "../../../extensions/sandbox/index.ts";
import { EventEmitter } from "node:events";
import type { ExtensionAPI } from "../../../core/pi/index.ts";
import { testRuntime, unavailableService } from "../../helpers/runtime.ts";

test("sandbox: ready entrypoint registers native discovery without invoking managed services", () => {
  assert.equal(extension.id, "sandbox"); assert.equal(extension.implementation, "ready");
  const bus = new EventEmitter(), tools: string[] = [], commands: string[] = [];
  const pi = {
    events: { emit(name: string, data: unknown) { bus.emit(name, data); }, on(name: string, handler: (...args: unknown[]) => void) { bus.on(name, handler); return () => { bus.off(name, handler); }; } },
    on() {}, registerTool(tool: { name: string }) { tools.push(tool.name); }, registerCommand(name: string) { commands.push(name); },
  } as unknown as ExtensionAPI;
  extension(pi);
  assert.ok(tools.includes("bash")); assert.ok(!tools.includes("sandbox_retry"));
  assert.deepEqual(commands, [], "no /mcp replacement");
});

test("sandbox: missing composed policy-backed tools fails managed registration, not a silent noop", async () => {
  const { runtime } = testRuntime();
  await assert.rejects(async () => extension.forManagedStartup(runtime)(unavailableService<ExtensionAPI>("pi")), /Unconfigured test service: tools/);
});
