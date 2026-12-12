import assert from "node:assert/strict";
import test from "node:test";
import extension, { ABANDONED_ENTRY_TYPE, REJECTED_ENTRY_TYPE } from "../../../extensions/context-attachments/index.ts";
import { withManagedInput } from "../../../core/pi/input-context.ts";
import type { ManagedInputLifecycle } from "../../../core/pi/input-context.ts";
import { SEND_ENTRY_TYPE } from "../../../extensions/context-attachments/composer.ts";
import type { AttachmentAutocompleteProvider } from "../../../extensions/context-attachments/composer.ts";
import { EventEmitter } from "node:events";
import { getNativeCoordinator } from "../../../core/pi/index.ts";
import type { ExtensionAPI, ExtensionContext } from "../../../core/pi/index.ts";
import { testRuntime } from "../../helpers/runtime.ts";
import { fixture } from "./fixtures.ts";

type Handler = (event: any, ctx: ExtensionContext) => any;
type Entry = ReturnType<ExtensionContext["sessionManager"]["getEntries"]>[number];
async function registration() {
  const f = await fixture();
  const { runtime, channel } = testRuntime();
  const handlers = new Map<string, Handler>();
  const commands = new Map<string, { handler: (args: string, ctx: ExtensionContext) => Promise<void> }>();
  const entries: Entry[] = [];
  const notifications: string[] = [];
  const widgets = new Map<string, string[] | undefined>();
  let editorText = "";
  let provider: AttachmentAutocompleteProvider | undefined;
  let disposed = false;
  let nextEntry = 0;
  let acknowledgements = 0;
  const ack = f.service.acknowledgeSend;
  f.service.acknowledgeSend = async (...args) => { acknowledgements++; return ack(...args); };
  const bus = new EventEmitter();
  const pi = {
    events: { emit: (name: string, data: unknown) => { bus.emit(name, data); }, on: (name: string, handler: (data: unknown) => void) => { bus.on(name, handler); return () => { bus.off(name, handler); }; } },
    on(name: string, handler: Handler) { handlers.set(name, handler); return () => { handlers.delete(name); }; },
    registerCommand(name: string, command: { handler: (args: string, ctx: ExtensionContext) => Promise<void> }) { commands.set(name, command); },
    appendEntry(customType: string, data: unknown) {
      entries.push({ type: "custom", customType, data, id: `custom-${++nextEntry}`, parentId: null, timestamp: new Date().toISOString() });
    },
  } as unknown as ExtensionAPI;
  const ctx = {
    hasUI: true,
    ui: {
      notify(text: string) { notifications.push(text); },
      getEditorText: () => editorText,
      setEditorText: (text: string) => { editorText = text; },
      setWidget(key: string, content: string[] | undefined) { widgets.set(key, content); },
      onTerminalInput: () => () => { disposed = true; },
      addAutocompleteProvider(factory: (base: AttachmentAutocompleteProvider) => AttachmentAutocompleteProvider) {
        provider = factory({
          async getSuggestions() { throw new Error("Unmanaged provider must never be called"); },
          applyCompletion() { throw new Error("Unmanaged provider must never be called"); },
        });
      },
    },
    sessionManager: { getEntries: () => entries, getSessionId: () => "session-1", getSessionFile: () => "/tmp/session-1.jsonl" },
  } as unknown as ExtensionContext;
  const managedRuntime = { ...runtime, workspace: { ...runtime.workspace, ...f.workspace }, transcripts: f.transcripts, attachments: f.service };
  await extension.forManagedStartup(managedRuntime)(pi);
  return {
    ...f, entries, commands, notifications, widgets, ctx, channel, pi, managedRuntime,
    invoke: (name: string, event: unknown = {}) => handlers.get(name)!(event, ctx),
    provider: () => provider,
    editor: () => editorText,
    disposed: () => disposed,
    acknowledgements: () => acknowledgements,
    reload: async () => {
      await handlers.get("session_shutdown")!({}, ctx);
      await extension.forManagedStartup(managedRuntime)(pi);
      await handlers.get("session_start")!({}, ctx);
    },
  };
}

test("ordinary discovery synchronously registers the native attachment adapter instead of invoking managed registration", () => {
  assert.equal(extension.id, "context-attachments");
  assert.equal(extension.implementation, "ready");
  const bus = new EventEmitter();
  const commands: string[] = [];
  const pi = {
    events: { emit: (name: string, data: unknown) => { bus.emit(name, data); }, on: (name: string, handler: (data: unknown) => void) => { bus.on(name, handler); return () => { bus.off(name, handler); }; } },
    on() { return () => {}; }, registerTool() {},
    registerCommand(name: string) { commands.push(name); },
  } as unknown as ExtensionAPI;
  assert.equal(extension(pi), undefined);
  for (const removed of ["attach-generated", "attachment-refresh", "attachment-rejected"]) assert.ok(!commands.includes(removed), removed);
  assert.equal(getNativeCoordinator(pi).state, "collecting");
});

test("registration uses scoped completion, actual persisted entry IDs, and context-only exactly-once bodies", async () => {
  const f = await registration();
  await f.invoke("session_start");
  const input = '@"src/file with spaces.ts":2-3';
  const suggestions = await f.provider()!.getSuggestions([input], 0, input.length, { signal: new AbortController().signal, force: true });
  assert.equal(suggestions?.items.length, 1);
  const result = await f.invoke("input", { type: "input", text: input, source: "interactive" });
  assert.equal(result.action, "transform");
  assert.match(result.text, /file with spaces/);
  assert.doesNotMatch(result.text, /second\nthird|@"/);
  assert.equal(f.entries[0]?.type, "custom");
  assert.equal(f.entries[0]?.type === "custom" && f.entries[0].customType, SEND_ENTRY_TYPE);
  assert.doesNotMatch(JSON.stringify(f.entries), /second\\nthird/);
  await f.invoke("message_start", { type: "message_start", message: { role: "user" }, entryId: "forged-event-id" });
  assert.equal(f.acknowledgements(), 0, "native message events do not provide persisted IDs");
  f.entries.push({ type: "message", id: "actual-persisted-pi-id", parentId: f.entries[0]!.id, timestamp: new Date().toISOString(), message: { role: "user", content: result.text, timestamp: 1 } });
  const canonical = { role: "user", content: result.text, timestamp: 1 };
  const context = await f.invoke("context", { type: "context", messages: [canonical] });
  assert.equal(context.messages[0].content[0].text.split("second\nthird").length - 1, 1);
  assert.equal(canonical.content, result.text, "canonical transcript messages are not mutated");
  const retry = await f.invoke("context", { type: "context", messages: [canonical] });
  assert.deepEqual(retry, context);
  const state = f.storage.metadata() as { sends: { piEntryId?: string }[] };
  assert.equal(state.sends[0]!.piEntryId, "actual-persisted-pi-id");
  f.flags.fileAllowed = false;
  const revoked = await f.invoke("context", { type: "context", messages: [canonical] });
  assert.doesNotMatch(revoked.messages[0].content[0].text, /second\nthird/);
  assert.match(revoked.messages[0].content[0].text, /withheld/);
  await f.invoke("session_shutdown");
  assert.equal(f.disposed(), true);
});

test("legacy managed registration registers none of the removed attachment commands", async () => {
  const f = await registration();
  for (const removed of ["attachment-remove", "attach-generated", "attachment-refresh", "attachment-rejected"]) assert.equal(f.commands.has(removed), false, removed);
});

test("session start clears preexisting durable queued generated drafts once, with one notice, keeping the editor", async () => {
  const f = await registration();
  const generated = await f.generated();
  await f.service.queueDraftReference("root", { kind: "generated", attachmentId: generated.id });
  await f.service.queueDraftReference("root", { kind: "generated", attachmentId: (await f.generated()).id });
  f.ctx.ui.setEditorText("keep me");
  await f.invoke("session_start");
  assert.deepEqual(await f.service.draftReferences!("root"), []);
  assert.equal(f.editor(), "keep me");
  assert.deepEqual(f.notifications.filter((text) => /old queued generated/.test(text)), ["Removed 2 old queued generated attachments."]);
  await f.invoke("session_start");
  assert.equal(f.notifications.filter((text) => /old queued generated/.test(text)).length, 1, "single notice");
});

test("generated draft bridge binds the live session/UI identity across fresh SDK context wrappers and never queues", async () => {
  const { findGeneratedDraftEditor } = await import("../../../core/pi/attachment-draft.ts");
  const f = await registration();
  // Mirrors runner.createCommandContext(): a fresh object sharing the runner's ui/sessionManager.
  const command = () => Object.defineProperties({}, Object.getOwnPropertyDescriptors(f.ctx)) as ExtensionContext;
  assert.equal(findGeneratedDraftEditor(f.pi, f.managedRuntime, command()), undefined);
  await f.invoke("session_start");
  const generated = await f.generated();
  const ref = { kind: "generated" as const, attachmentId: generated.id };
  assert.equal(findGeneratedDraftEditor(f.pi, { ...f.managedRuntime }, command()), undefined);
  // Genuinely different UI or session is rejected.
  assert.equal(findGeneratedDraftEditor(f.pi, f.managedRuntime, { ...command(), ui: { ...f.ctx.ui } } as ExtensionContext), undefined);
  const otherSession = { ...f.ctx.sessionManager, getSessionId: () => "session-2" };
  assert.equal(findGeneratedDraftEditor(f.pi, f.managedRuntime, { ...command(), sessionManager: otherSession } as ExtensionContext), undefined);
  assert.equal(findGeneratedDraftEditor(f.pi, f.managedRuntime, { ...command(), hasUI: false } as ExtensionContext), undefined);
  f.ctx.ui.setEditorText("draft");
  const stale = findGeneratedDraftEditor(f.pi, f.managedRuntime, command())!;
  f.ctx.ui.setEditorText("draft edited");
  assert.equal(stale(ref, "map"), false);
  assert.equal(f.editor(), "draft edited");
  // Same text, but submitted while the producer was pending: the input epoch fences it.
  const sent = findGeneratedDraftEditor(f.pi, f.managedRuntime, command())!;
  await f.invoke("input", { type: "input", text: "draft edited", source: "interactive" });
  f.ctx.ui.setEditorText("draft edited");
  assert.equal(sent(ref, "map"), false);
  assert.equal(f.editor(), "draft edited");
  const editor = findGeneratedDraftEditor(f.pi, f.managedRuntime, command())!;
  assert.equal(editor(ref, "map"), true);
  assert.match(f.editor(), /^draft edited +\[\[attach:[a-zA-Z0-9-]+\]\] $/);
  assert.deepEqual(await f.service.draftReferences!("root"), []);
  const old = findGeneratedDraftEditor(f.pi, f.managedRuntime, command())!;
  await f.invoke("session_shutdown");
  const before = f.editor();
  assert.equal(old(ref, "map"), false);
  assert.equal(findGeneratedDraftEditor(f.pi, f.managedRuntime, command()), undefined);
  assert.equal(f.editor(), before);
  assert.deepEqual(await f.service.draftReferences!("root"), []);
});

test("generated draft inserts via the bound UI paste with spaces on both sides", async () => {
  const { findGeneratedDraftEditor } = await import("../../../core/pi/attachment-draft.ts");
  const f = await registration();
  const pastes: string[] = [];
  (f.ctx.ui as { pasteToEditor?: (text: string) => void }).pasteToEditor = (text) => { pastes.push(text); };
  await f.invoke("session_start");
  const generated = await f.generated();
  f.ctx.ui.setEditorText("abc");
  const editor = findGeneratedDraftEditor(f.pi, f.managedRuntime, Object.defineProperties({}, Object.getOwnPropertyDescriptors(f.ctx)) as ExtensionContext)!;
  assert.equal(editor({ kind: "generated", attachmentId: generated.id }, "map"), true);
  assert.equal(pastes.length, 1);
  assert.match(pastes[0]!, /^ \[\[attach:[a-zA-Z0-9-]+\]\] $/);
  assert.equal(f.editor(), "abc");
});

test("input revocation auto-restores the rejected draft into an empty editor once, without forging a native message", async () => {
  const f = await registration();
  f.flags.fileAllowed = false;
  const input = '@"src/file with spaces.ts":1-2';
  const result = await f.invoke("input", { type: "input", text: input, source: "rpc" });
  assert.equal(result.action, "handled");
  assert.equal(f.entries[0]?.type === "custom" && f.entries[0].customType, REJECTED_ENTRY_TYPE, "still saved durably for crash safety");
  assert.equal(f.editor(), input);
  assert.match(f.notifications.at(-1)!, /not sent: .*restored to the editor/);
  assert.doesNotMatch(f.notifications.join("\n"), /\/attachment|command/);
  assert.ok(!f.entries.some((entry) => entry.type === "message"));
  // Reload/reconcile never restores it a second time.
  f.ctx.ui.setEditorText("");
  await f.reload();
  await f.invoke("agent_settled");
  assert.equal(f.editor(), "");
});

test("a persisted unrestored rejected draft (crash) is appended once at session start", async () => {
  const f = await registration();
  f.entries.push({ type: "custom", customType: REJECTED_ENTRY_TYPE, data: { version: 1, id: "old", receivingId: "root", text: "older lost draft", reason: "x" }, id: "c-old", parentId: null, timestamp: new Date().toISOString() });
  f.entries.push({ type: "custom", customType: REJECTED_ENTRY_TYPE, data: { version: 1, id: "crashed", receivingId: "root", text: "lost draft", reason: "x" }, id: "c-crash", parentId: null, timestamp: new Date().toISOString() });
  f.ctx.ui.setEditorText("typed now");
  await f.invoke("session_start");
  assert.equal(f.editor(), "typed now\nlost draft", "latest only, appended");
  f.ctx.ui.setEditorText("");
  await f.reload();
  assert.equal(f.editor(), "", "marked restored durably; no second restore");
});

test("repository-map shared queue attaches on ordinary input and clears only after native persistence", async () => {
  const f = await registration();
  const generated = await f.generated();
  await f.service.queueDraftReference("root", { kind: "generated", attachmentId: generated.id });
  const result = await f.invoke("input", { type: "input", text: "orient me", source: "extension" });
  assert.equal(result.action, "transform");
  assert.match(result.text, /generated attachment/);
  assert.equal((await f.service.draftReferences("root")).length, 1);
  f.entries.push({ type: "message", id: "native-map-entry", parentId: f.entries[0]!.id, timestamp: new Date().toISOString(), message: { role: "user", content: result.text, timestamp: 1 } });
  await f.invoke("message_start", { type: "message_start", message: { role: "assistant" } });
  assert.equal((await f.service.draftReferences("root")).length, 0);
});

test("a delayed failed resolution is appended after newer text and never replaces it", async () => {
  for (const newer of ["newer draft", ""]) {
    const f = await registration();
    let reject!: (error: Error) => void;
    let started!: () => void;
    const reading = new Promise<void>((resolve) => { started = resolve; });
    f.workspace.readAllowedFile = async () => { started(); return new Promise((_resolve, fail) => { reject = fail; }); };
    const input = '@"src/file with spaces.ts"';
    const pending = withManagedInput({ id: "failing-input", agentId: "root" }, () => f.invoke("input", { text: input, source: "interactive" }));
    await reading;
    f.ctx.ui.setEditorText("edited after submission");
    f.ctx.ui.setEditorText(newer);
    reject(new Error("late read failure"));
    assert.equal((await pending).action, "handled");
    assert.equal(f.editor(), newer ? `${newer}\n${input}` : input, "appended after newer text, never overwriting it");
    const saved = f.entries.find((entry) => entry.type === "custom" && entry.customType === REJECTED_ENTRY_TYPE);
    assert.ok(saved?.type === "custom");
    assert.equal((saved.data as { inputId: string }).inputId, "failing-input");
    assert.equal((saved.data as { text: string }).text, input);
    await f.invoke("agent_settled");
    assert.equal(f.editor(), newer ? `${newer}\n${input}` : input, "no double restore");
  }
});

test("host cancellation releases only the exact unpersisted input's generated draft, not equal text or another agent", async () => {
  const f = await registration();
  const generated = await f.generated();
  await f.service.queueDraftReference("root", { kind: "generated", attachmentId: generated.id });
  const submit = (id: string) => withManagedInput({ id, agentId: "root" }, () => f.invoke("input", { text: "same prompt", source: "interactive" }));
  const first = await submit("host-input-1");
  assert.equal(first.action, "transform");
  const saved = f.entries.find((entry) => entry.type === "custom" && entry.customType === SEND_ENTRY_TYPE);
  assert.ok(saved?.type === "custom");
  assert.equal((saved.data as { inputId: string }).inputId, "host-input-1");
  f.channel.publish("input.changed", { agentId: "other", inputId: "host-input-1", state: "cancelled" });
  f.channel.publish("input.changed", { agentId: "root", inputId: "unrelated-id", state: "cancelled" });
  assert.equal((await submit("host-input-2")).action, "continue");
  f.channel.publish("input.changed", { agentId: "root", inputId: "host-input-1", state: "cancelled" });
  const retry = await submit("host-input-3");
  assert.equal(retry.action, "transform");
  assert.match(retry.text, /generated attachment/);
  // A duplicate/late cancellation of the first input must not release the retry's reservation.
  f.channel.publish("input.changed", { agentId: "root", inputId: "host-input-1", state: "cancelled" });
  assert.equal((await submit("host-input-4")).action, "continue");
  assert.equal((await f.service.draftReferences("root")).length, 1);
});

test("abandoned preflight tombstones survive adapter restart and permit same-ID retry without reviving the old manifest", async () => {
  const f = await registration();
  await f.invoke("session_start"); // one-time legacy queue cleanup happens before this programmatic queue
  const generated = await f.generated();
  await f.service.queueDraftReference("root", { kind: "generated", attachmentId: generated.id });
  let oldAttempt!: ManagedInputLifecycle;
  const original = await withManagedInput({ id: "reusable-host-id", agentId: "root" }, (lifecycle) => {
    oldAttempt = lifecycle;
    return f.invoke("input", { text: "same text", source: "interactive" });
  });
  assert.equal(original.action, "transform");
  f.channel.publish("input.changed", { agentId: "root", inputId: "reusable-host-id", state: "cancelled" });
  await oldAttempt.abandon("rejected");
  assert.ok(f.entries.some((entry) => entry.type === "custom" && entry.customType === ABANDONED_ENTRY_TYPE));
  await f.reload();
  const retry = await withManagedInput({ id: "reusable-host-id", agentId: "root" }, () => f.invoke("input", { text: "same text", source: "interactive" }));
  assert.equal(retry.action, "transform");
  assert.match(retry.text, /generated attachment/);
  await oldAttempt.abandon("rejected");
  await f.invoke("session_start");
  const other = await withManagedInput({ id: "other-host-id", agentId: "root" }, () => f.invoke("input", { text: "same text", source: "interactive" }));
  assert.equal(other.action, "continue", "stale cleanup cannot release the retry's queued-map reservation");
  f.entries.push({ type: "message", id: "actual-retried-entry", parentId: null, timestamp: new Date().toISOString(), message: { role: "user", content: retry.text, timestamp: 1 } });
  const context = await f.invoke("context", { messages: [{ role: "user", content: retry.text, timestamp: 1 }] });
  assert.equal(context.messages[0].content[0].text.split(generated.text).length - 1, 1);
  assert.deepEqual(await f.service.draftReferences("root"), []);
});

test("abandon hook reconciles a native entry instead of discarding an already persisted preparation", async () => {
  const f = await registration();
  const generated = await f.generated();
  await f.service.queueDraftReference("root", { kind: "generated", attachmentId: generated.id });
  let attempt!: ManagedInputLifecycle;
  const prepared = await withManagedInput({ id: "already-persisted", agentId: "root" }, (lifecycle) => {
    attempt = lifecycle;
    return f.invoke("input", { text: "prompt", source: "interactive" });
  });
  f.entries.push({ type: "message", id: "native-entry-before-abandon", parentId: null, timestamp: new Date().toISOString(), message: { role: "user", content: prepared.text, timestamp: 1 } });
  await attempt.abandon("rejected");
  assert.equal(f.entries.some((entry) => entry.type === "custom" && entry.customType === ABANDONED_ENTRY_TYPE), false);
  assert.deepEqual(await f.service.draftReferences("root"), []);
  const context = await f.invoke("context", { messages: [{ role: "user", content: prepared.text, timestamp: 1 }] });
  assert.equal(context.messages[0].content[0].text.split(generated.text).length - 1, 1);
});

test("visible user prompt and widget both report partial/omitted budget results", async () => {
  const f = await registration();
  f.flags.text = "x".repeat(25000);
  const result = await f.invoke("input", { text: '@"src/file with spaces.ts" @"src/file with spaces.ts":1', source: "interactive" });
  assert.equal(result.action, "transform");
  assert.match(result.text, /\(truncated: attachment budget\)/);
  assert.match(result.text, /\(omitted: attachment budget\)/);
  await f.service.draftReferences("root");
  const widget = f.widgets.get("context-attachments")?.join("\n") ?? "";
  assert.match(widget, /Last send:.*truncated: attachment budget/);
  assert.match(widget, /Last send:.*omitted: attachment budget/);
});

test("a cancellation arriving after native persistence reconciles instead of releasing/reattaching the map", async () => {
  const f = await registration();
  const generated = await f.generated();
  await f.service.queueDraftReference("root", { kind: "generated", attachmentId: generated.id });
  const first = await withManagedInput({ id: "persisted-host-input", agentId: "root" }, () => f.invoke("input", { text: "map please", source: "interactive" }));
  f.entries.push({ type: "message", id: "persisted-before-cancel", parentId: null, timestamp: new Date().toISOString(), message: { role: "user", content: first.text, timestamp: 1 } });
  f.channel.publish("input.changed", { agentId: "root", inputId: "persisted-host-input", state: "cancelled" });
  const next = await withManagedInput({ id: "next-host-input", agentId: "root" }, () => f.invoke("input", { text: "next", source: "interactive" }));
  assert.equal(next.action, "continue");
  await f.invoke("agent_settled");
  assert.equal((await f.service.draftReferences("root")).length, 0);
});
