import assert from "node:assert/strict";
import test from "node:test";
import type { TestContext } from "node:test";

import type { ExtensionAPI, ExtensionCommandContext, ExtensionContext } from "../../../core/pi/index.ts";
import extension, { parseArguments } from "../../../extensions/steering/index.ts";
import { steeringFixture } from "./fixture.ts";

type Handler = (event: never, ctx: ExtensionContext) => unknown;

async function setup(t: TestContext, actorId = "root") {
  const f = steeringFixture(actorId);
  const commands = new Map<string, Parameters<ExtensionAPI["registerCommand"]>[1]>();
  const handlers = new Map<string, Set<Handler>>();
  const notifications: { text: string; kind: string }[] = [];
  const statuses: (string | undefined)[] = [];
  const editorWrites: string[] = [];
  let editorText = "existing draft";
  let sessionId = f.agents.get(actorId)!.session.id;
  const ctx = {
    mode: "tui", hasUI: true,
    ui: {
      getEditorText: () => editorText,
      setEditorText(text: string) { editorText = text; editorWrites.push(text); },
      notify(text: string, kind: string) { notifications.push({ text, kind }); },
      setStatus(_key: string, text: string | undefined) { statuses.push(text); },
    },
    sessionManager: { getSessionId: () => sessionId },
    isIdle: () => !f.runner(actorId).busy,
  } as unknown as ExtensionCommandContext;
  const pi = {
    registerCommand(name: string, options: Parameters<ExtensionAPI["registerCommand"]>[1]) { commands.set(name, options); },
    on(name: string, handler: Handler) {
      let bucket = handlers.get(name);
      if (!bucket) { bucket = new Set(); handlers.set(name, bucket); }
      bucket.add(handler);
      return () => { bucket.delete(handler); };
    },
  } as unknown as ExtensionAPI;
  await extension.forManagedStartup(f.runtime)(pi);
  async function emit(name: string) {
    for (const handler of [...(handlers.get(name) ?? [])]) await handler({ type: name } as never, ctx);
  }
  t.after(() => emit("session_shutdown"));
  return {
    ...f, ctx, commands, notifications, statuses, editorWrites, emit,
    get editorText() { return editorText; },
    edit(text: string) { editorText = text; },
    changeSession(id: string) { sessionId = id; },
    async run(name: string, args = "") {
      const command = commands.get(name);
      assert.ok(command, `Missing command ${name}`);
      await command.handler(args, ctx);
    },
  };
}

test("steering retains ready managed registration and all three managed commands", async (t) => {
  assert.equal(extension.id, "steering");
  assert.equal(extension.implementation, "ready");

  const f = await setup(t);
  assert.deepEqual([...f.commands.keys()], ["steer", "follow-up", "interrupt"]);
});

test("commands forward both intents to the current agent and reject selectors", async (t) => {
  const f = await setup(t);
  await f.run("steer", "root request");
  await f.run("follow-up", "root follow-up\nsecond line");
  await f.run("follow-up", "--agent a not accepted");
  assert.deepEqual(f.runner("root").submitted.map(({ intent, text }) => [intent, text]), [
    ["steer", "root request"], ["followUp", "root follow-up\nsecond line"],
  ]);
  assert.equal(f.runner("a").submitted.length, 0);
  const id = f.runner("root").submitted[0]!.id;
  f.runner("root").emit(id, "delivered");
  assert.match(f.statuses.at(-1)!, new RegExp(`root ${id}: delivered`));
});

test("interrupt restores only newly cleared root input, preserves editor content and duplicate text", async (t) => {
  const f = await setup(t);
  f.runner("root").busy = true;
  await f.run("steer", "same text");
  await f.run("follow-up", "same text");
  await f.run("interrupt");
  assert.equal(f.editorText, "existing draft\n\nsame text\n\nsame text");
  assert.equal(f.drafts.get("root")?.length, 2);
  assert.ok(f.notifications.some(({ text }) => text.includes("saved to agent draft")));
  await f.run("interrupt");
  assert.equal(f.editorWrites.length, 1);
});

test("interrupting a child persists its draft without replacing the root editor", async (t) => {
  const f = await setup(t, "a");
  f.runner("a").busy = true;
  await f.run("follow-up", "child's unsent request");
  await f.run("interrupt");
  assert.deepEqual(f.editorWrites, []);
  assert.equal(f.editorText, "existing draft");
  assert.equal(f.drafts.get("a")?.[0]?.text, "child's unsent request");
  assert.equal(f.runner("root").busy, false);
});

for (const changed of ["editor", "session", "shutdown", "busy"] as const) {
  test(`root editor restoration is skipped if ${changed} changes during the interrupt`, async (t) => {
    const f = await setup(t);
    f.runner("root").busy = true;
    await f.run("steer", "unsent");
    f.hooks.set("abort:root", async () => {
      if (changed === "editor") f.edit("new typing");
      if (changed === "session") f.changeSession("different-session");
      if (changed === "shutdown") await f.emit("session_shutdown");
    });
    if (changed === "busy") f.hooks.set("record-interruption:root", async () => { f.runner("root").busy = true; });
    await f.run("interrupt");
    assert.deepEqual(f.editorWrites, []);
    assert.equal(f.drafts.get("root")?.[0]?.text, "unsent");
  });
}

test("a child command context defaults to itself and cannot select a sibling", async (t) => {
  const f = await setup(t, "a");
  f.runner("a").busy = true;
  await f.run("steer", "self input");
  await f.run("interrupt");
  assert.equal(f.drafts.get("a")?.[0]?.text, "self input");
  assert.deepEqual(f.editorWrites, []);
  await f.run("steer", "--agent b forbidden");
  assert.equal(f.runner("b").submitted.length, 0);
  assert.ok(f.notifications.some(({ text, kind }) => kind === "error" && text.includes("selectors are not supported")));
});

test("partial interruption cleanup is reported, while a failed acknowledgement never edits the root editor", async (t) => {
  const f = await setup(t);
  f.runner("root").busy = true;
  await f.run("steer", "unsent");
  f.failures.add("cancel-commands:root");
  f.failures.add("abort:root");
  await f.run("interrupt");
  assert.deepEqual(f.editorWrites, []);
  assert.ok(f.notifications.some(({ text, kind }) => kind === "warning" && /partial cleanup.*cancel-commands.*abort/.test(text)));
  assert.equal(f.drafts.get("root")?.[0]?.text, "unsent");
  assert.equal(f.agents.get("root")?.status, "idle");
});

test("headless errors propagate and RPC contexts never write the root editor", async (t) => {
  const f = await setup(t);
  f.ctx.mode = "rpc";
  f.ctx.hasUI = false;
  f.runner("root").busy = true;
  await f.run("steer", "unsent");
  f.failures.add("cancel-commands:root");
  await assert.rejects(f.run("interrupt"), /partial cleanup/);
  assert.deepEqual(f.editorWrites, []);
  await assert.rejects(f.run("steer", ""), /Expected input/);
});

test("shutdown unsubscribes from runner/shared events and rejects further commands", async (t) => {
  const f = await setup(t);
  await f.run("steer", "request");
  const id = f.runner("root").submitted[0]!.id;
  await f.emit("session_shutdown");
  const count = f.statuses.length;
  f.runner("root").emit(id, "delivered");
  f.channel.publish("input.changed", { agentId: "root", inputId: id, state: "cancelled" });
  assert.equal(f.statuses.length, count);
  await assert.rejects(f.run("steer", "after shutdown"), /shut down/);
});

test("command parsing preserves input payload and rejects ambiguous interruption syntax", () => {
  assert.deepEqual(parseArguments("  unchanged text  ", true), { text: "  unchanged text  " });
  assert.deepEqual(parseArguments("", false), { text: "" });
  for (const args of ["--agent", "--agent=a", "--agent a", ""]) assert.throws(() => parseArguments(args, true));
  assert.throws(() => parseArguments("a", false), /Usage/);
  assert.throws(() => parseArguments("--agent a extra", false), /selectors/);
});
