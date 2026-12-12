import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { createExtensionRuntime } from "@earendil-works/pi-coding-agent";
import type { Extension, ExtensionAPI, ExtensionFactory, ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import extension from "../../../extensions/sandbox/index.ts";
import { registerNativeToolOverrides } from "../../../core/pi/native-tools.ts";
import { memoryServices } from "./fixtures.ts";

test("ordinary installed-SDK loading registers native routes synchronously without managed host", async () => {
  const loader = await import(new URL("./core/extensions/loader.js", import.meta.resolve("@earendil-works/pi-coding-agent")).href) as {
    loadExtensionFromFactory(factory: ExtensionFactory, cwd: string, bus: ExtensionAPI["events"], runtime: ReturnType<typeof createExtensionRuntime>, path: string): Promise<Extension>;
  };
  const bus = new EventEmitter();
  const events: ExtensionAPI["events"] = { emit(name, data) { bus.emit(name, data); }, on(name, handler) { bus.on(name, handler); return () => { bus.off(name, handler); }; } };
  const loaded = await loader.loadExtensionFromFactory(extension, process.cwd(), events, createExtensionRuntime(), "native-sandbox-test");
  // Pi built-ins own codemode and /mcp; nothing here may replace them.
  assert.deepEqual([...loaded.tools.keys()].sort(), ["bash", "edit", "find", "grep", "list", "ls", "powershell", "read", "search", "write"]);
  assert.deepEqual([...loaded.commands.keys()], [], "no /mcp replacement");
  const bashParameters = loaded.tools.get("bash")!.definition.parameters as unknown as { required: string[]; properties: { sandboxApproval: { required: string[] } } };
  assert.deepEqual(bashParameters.required, ["command"]);
  assert.deepEqual(bashParameters.properties.sandboxApproval.required, ["blockedInvocationId", "reason"]);
  assert.equal(loaded.handlers.get("user_bash")?.length, 1, "only central shell override is installed");
  const context = { cwd: process.cwd() } as ExtensionToolContext;
  // The unbound SDK runtime cannot yet prove ownership of a live tool.
  await assert.rejects(loaded.tools.get("read")!.definition.execute("id", { path: "file.txt" }, undefined, undefined, context), /not the registered executable/);
});

test("interactive ! and !! always replace host operations and dispatch through current readiness", async () => {
  const services = memoryServices();
  const handlers = new Map<string, (...args: any[]) => any>();
  const pi = { registerTool() {}, registerCommand() {}, on(name: string, handler: (...args: any[]) => any) { handlers.set(name, handler); } } as unknown as ExtensionAPI;
  let ready = false;
  registerNativeToolOverrides(pi, { requireRuntime() { if (!ready) throw new Error("not ready"); return services.runtime; } });
  const shell = handlers.get("user_bash")!;
  for (const prefix of ["!", "!!"]) {
    const result = shell({ command: `${prefix}echo staged` }, {});
    assert.ok(result.operations);
    await assert.rejects(result.operations.exec("echo staged", "/host/ignored", { onData() {} }), /not ready/);
    ready = true;
    const output: Buffer[] = [];
    const executed = await result.operations.exec("echo staged", "/host/ignored", { env: { SECRET: "never inherited" }, onData(data: Buffer) { output.push(data); } });
    assert.equal(executed.exitCode, 0);
    assert.equal(Buffer.concat(output).toString(), "sandbox output");
    assert.equal(services.commandsRun.at(-1)?.cwd, services.scope.cwd);
    assert.equal(services.commandsRun.at(-1)?.env.SECRET, undefined);
    ready = false;
  }
});
