import assert from "node:assert/strict";
import test from "node:test";
import { EventEmitter } from "node:events";
import type { ExtensionAPI, ExtensionCommandContext } from "../../../core/pi/index.ts";
import extension from "../../../extensions/tool-profiles/index.ts";
import { fixture, partialService } from "./fixture.ts";

function sdkFixture() {
  const bus = new EventEmitter();
  const handlers = new Map<string, unknown>();
  const commands = new Map<string, Parameters<ExtensionAPI["registerCommand"]>[1]>();
  const statuses: (string | undefined)[] = [];
  const notices: { message: string; severity?: string }[] = [];
  let shutdown = false;
  const context = partialService<ExtensionCommandContext>("context", {
    hasUI: true,
    sessionManager: partialService<ExtensionCommandContext["sessionManager"]>("session manager", { getSessionFile: () => "/fixture/native.jsonl" }),
    ui: partialService<ExtensionCommandContext["ui"]>("ui", {
      setStatus(_key, value) { statuses.push(value); },
      notify(message, severity) { notices.push({ message, ...(severity ? { severity } : {}) }); },
    }),
    shutdown() { shutdown = true; },
  });
  const pi = partialService<ExtensionAPI>("pi", {
    events: {
      emit(name, data) { bus.emit(name, data); },
      on(name, listener) { bus.on(name, listener); return () => { bus.off(name, listener); }; },
    },
    registerTool() {},
    on(event: string, handler: unknown) { handlers.set(event, handler); return () => { handlers.delete(event); }; },
    registerCommand(name, command) { commands.set(name, command); },
  });
  return { pi, context, commands, statuses, notices, get shutdown() { return shutdown; },
    async emit(event: string) {
      const handler = handlers.get(event);
      assert.equal(typeof handler, "function");
      if (typeof handler !== "function") throw new Error(`Missing hook ${event}`);
      await handler({ type: event, reason: event === "session_start" ? "startup" : "quit" }, context);
    },
  };
}

test("tool-profiles: ordinary Pi discovery registers the native command synchronously and blocks it before readiness", async () => {
  assert.equal(extension.id, "tool-profiles");
  assert.equal(extension.implementation, "ready");
  const sdk = sdkFixture();
  assert.equal(extension(sdk.pi), undefined);
  assert.ok(sdk.commands.has("profile"));
  await assert.rejects(sdk.commands.get("profile")!.handler("list", sdk.context), /Native harness unavailable/u);
  await sdk.emit("session_shutdown");
});

test("tool-profiles: default managed wiring uses real shared methods, runner visibility, commands and TUI status", async (t) => {
  const f = await fixture(t);
  const sdk = sdkFixture();
  await extension.forManagedStartup(f.runtime)(sdk.pi);
  assert.ok(sdk.commands.has("profile"));
  await sdk.emit("session_start");
  assert.match(sdk.statuses.at(-1)!, /Profile: Write \[write\]/u);
  const command = sdk.commands.get("profile")!;
  await command.handler("switch ask", sdk.context);
  assert.deepEqual(f.visible.get("root"), ["list", "read", "search"]);
  assert.match(sdk.statuses.at(-1)!, /Profile: Ask \[ask\]/u);
  assert.match(sdk.notices.at(-1)!.message, /Commands: deny/u);
  assert.equal((await f.sessions.requireAgent("root")).profileId, "ask");
  await command.handler("create {", sdk.context);
  assert.equal(sdk.notices.at(-1)!.severity, "error");
  const snapshot = await f.policy.effective("root");
  f.events.publish("policy.changed", { ...snapshot, agentId: "unrelated" });
  assert.equal(sdk.shutdown, false);
  await sdk.emit("session_shutdown");
  const count = sdk.statuses.length;
  f.events.publish("policy.changed", snapshot);
  assert.equal(sdk.statuses.length, count, "shutdown must unsubscribe policy observers");
});

test("tool-profiles: session_start resumes the durable custom profile, including policy metadata hooks", async (t) => {
  const f = await fixture(t);
  const selected = await f.controller().duplicate("ask", "Persisted custom");
  await f.controller().activate(selected.id);
  await f.restart();
  const sdk = sdkFixture();
  await extension.forManagedStartup(f.runtime)(sdk.pi);
  await sdk.emit("session_start");
  assert.equal((await f.sessions.requireAgent("root")).profileId, selected.id);
  assert.match(sdk.statuses.at(-1)!, /Persisted custom/u);
  assert.deepEqual(f.visible.get("root"), ["list", "read", "search"]);
  await sdk.emit("session_shutdown");
});
