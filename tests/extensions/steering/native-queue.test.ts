import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createAgentSession, DefaultResourceLoader, SessionManager, SettingsManager } from "@earendil-works/pi-coding-agent";
import type { ExtensionAPI, ExtensionContext, ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import { createNativeRootRunner } from "../../../core/pi/native-root.ts";
import { QUEUE_KEY, createNativeQueue } from "../../../extensions/steering/native-queue.ts";
import { gate, offlineModels, until } from "../../core/runner-fixtures.ts";

// Model and dialogs are scripted. Prompt preflight, source tags, extension hooks,
// native abort/settlement, boundary queues, and the conversation are the real SDK.
for (const scenario of ["happy", "start-race", "stop-race"]) test({
  happy: "installed Pi: selected interrupt replaces the run before remaining follow-ups drain",
  "start-race": "installed Pi: a competing preflight cannot take the selected replacement as follow-up",
  "stop-race": "installed Pi: a native image queued during cancellation prevents guarded abort",
}[scenario]!, { timeout: 10000 }, async () => {
  const race = scenario === "start-race";
  const guard = scenario === "stop-race";
  const cwd = await mkdtemp(join(tmpdir(), "steering-sdk-"));
  const choices: Array<(options: string[]) => string | undefined> = [];
  let widgets: string[] = [];
  const notifications: string[] = [];
  const errors: unknown[] = [];
  const hookInputs: { text: string; source: string }[] = [];
  const ui = {
    async select(_title: string, options: string[]) { return choices.shift()?.(options); },
    async confirm(_title: string, message: string) { assert.match(message, /does not retract or retry/); return true; },
    async custom<T>(factory: (tui: never, theme: never, keys: never, done: (value: T) => void) => {
      render(width: number): string[]; handleInput?(data: string): void; dispose?(): void;
    }) {
      return await new Promise<T>((resolve, reject) => {
        try {
          const component = factory(
            { terminal: { rows: 24, columns: 120 }, requestRender() {} } as never,
            { fg(_token: string, text: string) { return text; } } as never,
            { getKeys() { return []; }, matches(data: string, key: string) { return data === `<${key.slice("tui.select.".length)}>`; } } as never,
            resolve,
          );
          const options = (component as unknown as { options?: string[] }).options ?? [];
          const title = (component as unknown as { title?: string }).title ?? "";
          const choose = choices.shift();
          const selected = choose ? choose(options) : options[0] === "Yes" && options[1] === "No" ? "Yes" : options[0];
          if (options[0] === "Yes" && options[1] === "No") assert.match(title, /does not retract or retry/);
          if (selected === undefined) component.handleInput?.("<cancel>");
          else {
            const index = options.indexOf(selected);
            assert.notEqual(index, -1, `Choice must match an offered option: ${selected}`);
            for (let cursor = 0; cursor < index; cursor++) component.handleInput?.("<down>");
            component.handleInput?.("<confirm>");
          }
          component.dispose?.();
        } catch (error) { reject(error); }
      });
    },
    async editor(_title: string, text: string) { assert.equal(text, "replace me"); return "replacement edited"; },
    setWidget(_key: string, factory: Parameters<ExtensionUIContext["setWidget"]>[1]) {
      widgets = factory ? [...factory(null as never, null as never).render(120)] : [];
    },
    notify(text: string) { notifications.push(text); },
  } as unknown as ExtensionUIContext;
  const offline = await offlineModels();
  const settings = SettingsManager.inMemory({ compaction: { enabled: false }, retry: { enabled: false }, cacheWarming: "off" });
  let session: Awaited<ReturnType<typeof createAgentSession>>["session"] | undefined;
  let aborting = false;
  let closing = false;
  const competingPreflight = gate(), replacementPreflight = gate(), cancel = gate();
  let abortCalls = 0;
  let root: ReturnType<typeof createNativeRootRunner> | undefined;
  const loader = new DefaultResourceLoader({ cwd, agentDir: cwd, settingsManager: settings,
    noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
    extensionFactories: [(pi) => {
      if (guard) pi.on("session_start", (_event, ctx) => {
        const manager = ctx.sessionManager;
        root = createNativeRootRunner({ pi, context: ctx, reason: "startup", signal: new AbortController().signal,
          binding: { id: manager.getSessionId(), file: manager.getSessionFile(), cwd, rootAgentId: "root" },
          history: { sessionManager: manager, appendMetadata() {} }, invalidate() {},
        }, { cancelFor: () => cancel.promise, async validateTools() {} });
      });
      const queue = createNativeQueue(pi, (ctx) => !closing && ctx.mode === "tui" && ctx.hasUI, async () => {
        assert.ok(session);
        aborting = true;
        if (guard) { assert.ok(root); await root.prepareGuardedStop()(); }
        else await session.abort();
      });
      pi.on("input", (event, ctx) => queue.capture(event, ctx));
      pi.on("input", async (event) => {
        hookInputs.push({ text: event.text, source: event.source });
        if ((race || guard) && event.text === "competitor") await competingPreflight.promise;
        if (race && event.text === "replacement edited") await replacementPreflight.promise;
      });
      pi.on("agent_start", (_event, ctx) => queue.started(ctx));
      pi.on("agent_settled", (event, ctx) => queue.settled(event.aborted, ctx));
      pi.registerShortcut(QUEUE_KEY, { handler: (ctx) => queue.open(ctx) });
    }],
  });
  try {
    await loader.reload();
    assert.deepEqual(loader.getExtensions().errors, []);
    ({ session } = await createAgentSession({ cwd, agentDir: cwd, resourceLoader: loader, sessionManager: SessionManager.inMemory(cwd),
      settingsManager: settings, modelRuntime: offline.models, model: offline.models.getModel("anthropic", "claude-opus-4-6")! }));
    await session.bindExtensions({ mode: "tui", uiContext: ui, abortHandler: () => { abortCalls++; void session!.abort(); }, onError(error) { errors.push(error); } });
    const shortcut = session.extensionRunner.getShortcuts({}).get(QUEUE_KEY);
    assert.ok(shortcut);
    const open = async (needle: string, action: string) => {
      choices.push(options => options.find(option => option.includes(needle)), options => {
        assert.ok(options.includes(action));
        return action;
      });
      await shortcut.handler(session!.extensionRunner.createContext());
    };
    const users = () => session!.messages.filter(message => message.role === "user").map(message =>
      typeof message.content === "string" ? message.content : message.content.map(part => part.type === "text" ? part.text : "[image]").join(""));
    const enter = (text: string) => session!.prompt(text, { source: "interactive", streamingBehavior: "steer" });
    const finishOne = () => { const finish = offline.pending.shift(); assert.ok(finish); finish(); };
    offline.hold = true;
    const initial = session.prompt("original", { source: "interactive" });
    await until(() => offline.pending.length === 1);
    for (const text of ["retained", "replace me", "cancel me"]) await enter(text);
    assert.match(widgets[0]!, /3 unsent.*alt\+j/);
    assert.deepEqual(users(), ["original"]);
    assert.equal(session.pendingMessageCount, 0);
    assert.deepEqual(hookInputs, [{ text: "original", source: "interactive" }]);
    await open("replace me", "Edit text");
    await open("cancel me", "Cancel item");
    const competitor = race ? session.prompt("competitor", { source: "interactive" }) : undefined;
    if (race) await until(() => hookInputs.some(input => input.text === "competitor"));
    const replacing = open("replacement edited", "Interrupt and send");
    await until(() => aborting);
    assert.deepEqual(users(), ["original"]);
    assert.match(widgets[0]!, /waiting for stop/);
    if (guard) {
      const late = session.prompt("competitor", { source: "interactive", streamingBehavior: "followUp", images: [
        { type: "image", mimeType: "image/png", data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jqZkAAAAASUVORK5CYII=" },
      ] });
      await until(() => hookInputs.some(input => input.text === "competitor"));
      assert.equal(session.pendingMessageCount, 0);
      competingPreflight.open();
      await late;
      assert.equal(session.pendingMessageCount, 1);
      cancel.open();
      await replacing;
      assert.equal(abortCalls, 0);
      assert.equal(session.pendingMessageCount, 1);
      assert.match(notifications.at(-1)!, /pending messages at the stop boundary/);
      assert.match(widgets[0]!, /2 unsent/);
      assert.deepEqual(users(), ["original"]);
      return;
    }
    finishOne();
    await initial;
    await replacing;
    if (race) {
      await until(() => hookInputs.some(input => input.text === "replacement edited"));
      competingPreflight.open();
      await until(() => offline.pending.length === 1);
      replacementPreflight.open();
      await until(() => errors.length === 1);
      assert.match(JSON.stringify(errors[0]), /already processing/);
      assert.equal(session.pendingMessageCount, 0, "selected input must not attach to the competing run");
      finishOne();
      await competitor;
      await new Promise<void>(resolve => setImmediate(resolve));
      assert.deepEqual(users(), ["original", "competitor"]);
      assert.match(widgets[0]!, /start unconfirmed/);
      assert.ok(widgets.some(row => row.includes("retained")));
      choices.push(options => options.find(option => option.startsWith("Resume untouched follow-ups")));
      await shortcut.handler(session.extensionRunner.createContext());
      await until(() => offline.pending.length === 1);
      assert.deepEqual(users(), ["original", "competitor", "retained"]);
      assert.ok(widgets.some(row => row.includes("replacement edited [unconfirmed copy; not sent again]")));
      finishOne();
      await until(() => session!.isIdle);
      await open("replacement edited", "Cancel item");
      assert.ok(!widgets.some(row => row.includes("replacement edited")));
      return;
    }
    await until(() => offline.pending.length === 1);
    assert.deepEqual(users(), ["original", "replacement edited"]);
    assert.match(widgets[0]!, /1 unsent/);
    assert.match(notifications.at(-1)!, /delivery unconfirmed/);
    finishOne();
    await until(() => offline.pending.length === 1);
    assert.deepEqual(users(), ["original", "replacement edited", "retained"]);
    finishOne();
    await until(() => widgets.length === 0);
    assert.deepEqual(hookInputs.map(event => event.source), ["interactive", "extension", "extension"]);
    assert.deepEqual(errors, []);
  } finally {
    closing = true;
    competingPreflight.open();
    replacementPreflight.open();
    cancel.open();
    offline.releaseAll();
    await session?.waitForIdle();
    await root?.close();
    session?.dispose();
    await rm(cwd, { recursive: true, force: true });
  }
});

test("capture filters sources and prepared attachments, preserves images, and requests explicit steer", async () => {
  let idle = false;
  let pending = false;
  const choices: string[] = [];
  const notifications: string[] = [];
  const sent: Parameters<ExtensionAPI["sendUserMessage"]>[] = [];
  const pi = { sendUserMessage: (...args: Parameters<ExtensionAPI["sendUserMessage"]>) => sent.push(args) } as unknown as ExtensionAPI;
  const ctx = {
    isIdle: () => idle,
    hasPendingMessages: () => pending,
    ui: {
      setWidget() {},
      notify: (text: string) => notifications.push(text),
      select: async (_title: string, options: string[]) => choices.shift() || options[0],
    },
  } as unknown as ExtensionContext;
  let stops = 0;
  const queue = createNativeQueue(pi, () => true, async () => { stops++; throw new Error("stop not confirmed"); });
  const input = { type: "input", source: "interactive", streamingBehavior: "steer", text: "  exact\ntext  " } as const;
  for (const bypass of [
    { ...input, source: "extension" }, { ...input, source: "rpc" }, { ...input, streamingBehavior: "followUp" },
    { ...input, text: "[context-attachments send:known-id]" }, { ...input, text: "/template words" },
  ] as const) assert.equal(queue.capture(bypass, ctx), undefined);
  const image = { type: "image" as const, data: "YWJj", mimeType: "image/png" };
  assert.deepEqual(queue.capture({ ...input, images: [image] }, ctx), { action: "handled" });
  image.data = "changed";
  const action = async (label: string) => { choices.push("", label); await queue.open(ctx); };
  pending = true;
  await action("Interrupt and send");
  assert.equal(stops, 0);
  assert.match(notifications.at(-1)!, /pending messages/);
  pending = false;
  await action("Interrupt and send");
  assert.equal(stops, 1);
  assert.match(notifications.at(-1)!, /stop not confirmed/);
  assert.deepEqual(sent, []);
  idle = true;
  queue.settled(true, ctx);
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.deepEqual(sent, []);
  idle = false;
  await action("Steer at next boundary");
  assert.deepEqual(sent, [[[{ type: "text", text: input.text }, { ...image, data: "YWJj" }], { deliverAs: "steer", expandPromptTemplates: false }]]);
  assert.match(notifications.at(-1)!, /delivery unconfirmed/);
});

test("unconfirmed dispatch does not drain on an unrelated settlement", async () => {
  const sent: unknown[] = [];
  const pi = { sendUserMessage: (content: unknown) => sent.push(content) } as unknown as ExtensionAPI;
  const ctx = {
    isIdle: () => true,
    hasPendingMessages: () => false,
    ui: { notify() {}, setWidget() {} },
  } as unknown as ExtensionContext;
  const queue = createNativeQueue(pi, () => true, async () => {});
  for (const text of ["first", "second"]) queue.capture({ type: "input", source: "interactive", streamingBehavior: "steer", text }, ctx);
  queue.settled(false, ctx);
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.deepEqual(sent, ["first"]);
  queue.settled(false, ctx);
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.deepEqual(sent, ["first"]);
  queue.dispose(ctx);
});
