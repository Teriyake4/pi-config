import assert from "node:assert/strict";
import test from "node:test";
import { createRequire } from "node:module";
const requirePi = createRequire(import.meta.resolve("@earendil-works/pi-coding-agent"));
type Bindings = Record<string, string | string[]>;
type KeyDefinitions = Record<string, { defaultKeys: string | string[]; description: string }>;
const { CURSOR_MARKER, KeybindingsManager, TUI_KEYBINDINGS, getKeybindings, setKeybindings, setKittyProtocolActive, TuiAltScreen } = requirePi("@earendil-works/pi-tui") as {
  CURSOR_MARKER: string;
  KeybindingsManager: new (definitions: KeyDefinitions, bindings?: Bindings) => ChildChatOptions["keys"] & { getResolvedBindings(): Bindings };
  TUI_KEYBINDINGS: KeyDefinitions;
  getKeybindings(): ChildChatOptions["keys"];
  setKeybindings(keys: ChildChatOptions["keys"]): void;
  setKittyProtocolActive(active: boolean): void;
  TuiAltScreen: new (terminal: object) => ChildChatOptions["tui"] & { getScreenLines(): string[] };
};
import { createEventChannel } from "../../../core/events.ts";
import type { HarnessEvents, HarnessRuntime } from "../../../core/runtime/index.ts";
import type { AgentRecord, InputMessage, InputReceipt, QueuedInput } from "../../../core/sessions/index.ts";
import { NoVisibleMessagesError } from "../../../core/sessions/transcripts.ts";
import { ChildChat, type ChildChatOptions } from "../../../extensions/subagents/view/chat.ts";

const tick = async () => { await new Promise<void>(resolve => setImmediate(resolve)); };
/** The actual rendered Back row (below the themed top border when it fits). */
function backRow(chat: ChildChat, width = 100, rows?: number) {
  const y = chat.render(width, rows).findIndex(line => line.startsWith("─ "));
  assert.ok(y >= 0, "Back is rendered");
  return y;
}
/** Opens the temporary steer/resume composer (Enter on the read-only viewer). */
function compose(chat: ChildChat, width = 100, rows?: number) {
  if (!chat.composing) { chat.render(width, rows); chat.handleInput("\r"); }
  chat.render(width, rows);
}
let lastBackRow = 1;
function backMouse(chat: ChildChat, type: string, x = 1, y = lastBackRow) { return chat.handleMouse({ type, button: "left", x, y }); }
function clickBack(chat: ChildChat) {
  lastBackRow = backRow(chat);
  for (const type of ["press", "release", "click"]) assert.ok(backMouse(chat, type)?.handled);
}
function fixture(bindings?: Bindings) {
  const channel = createEventChannel<HarnessEvents>();
  const root = { id: "root" } as AgentRecord;
  let agent = { id: "a", parentId: "root", task: "Child task", status: "running", activeRunId: "run-1", session: { id: "saved" }, policyRevision: "p1" } as AgentRecord;
  let allowed = true;
  let live = "Visible partial\u001b[2J";
  let queue: QueuedInput[] = [];
  const sent: { id: string; input: InputMessage; fence: unknown }[] = [];
  let draft = "typed draft";
  let back = 0;
  const acknowledgements: string[][] = [];
  let current = true;
  const runtime = {
    scope: { agentId: "root", rootAgentId: "root" }, events: channel.source,
    sessions: {
      requireAgent: async (id: string) => id === "root" ? root : agent,
      readDraft: async () => queue,
      acknowledgeDraft: async (_id: string, inputIds: readonly string[]) => {
        acknowledgements.push([...inputIds]);
        const acknowledged = new Set(inputIds);
        queue = queue.filter(input => !acknowledged.has(input.id));
      },
      latestOutcome: async () => ({ agentId: "a", runId: "old", status: "completed", summary: "Latest authorized result" }),
    },
    transcripts: {
      requireReadable: async () => { if (!allowed) throw new Error("Denied"); },
      lastCompletedEntry: async () => "entry",
      readVisibleMessagesThrough: async () => ({ messages: [{ entryId: "entry", role: "assistant", text: "Completed answer" }], truncated: false }),
    },
    native: {
      signal: new AbortController().signal,
      readLiveChildText: async () => live,
      sendChildInput: async (id: string, input: InputMessage, fence: unknown) => { sent.push({ id, input, fence }); return { agentId: id, id: input.id, disposition: "queued" }; },
    },
  } as unknown as HarnessRuntime;
  const keys = new KeybindingsManager({ ...TUI_KEYBINDINGS,
    "app.message.followUp": { defaultKeys: "ctrl+f", description: "Follow-up" },
    "app.interrupt": { defaultKeys: "escape", description: "Interrupt" },
  }, bindings);
  keys.getEffectiveConfig = () => keys.getResolvedBindings() as ReturnType<typeof keys.getEffectiveConfig>;
  const options: ChildChatOptions = {
    id: "a", runtime,
    tui: { terminal: { rows: 30, columns: 100 }, requestRender() {} } as unknown as ChildChatOptions["tui"],
    theme: { fg: (_color: string, text: string) => text } as ChildChatOptions["theme"],
    keys,
    back: () => { back++; }, changed() {}, readDraft: () => draft, saveDraft: (_id, text) => { draft = text; }, isCurrent: () => current,
  };
  return { runtime, options, sent, channel, acknowledgements, get queued() { return queue; }, get draft() { return draft; }, get back() { return back; },
    setAgent(value: Partial<Omit<AgentRecord, "activeRunId">> & { activeRunId?: string | undefined }) { const merged = { ...agent, ...value }; const { activeRunId, ...rest } = merged; agent = { ...rest, ...(activeRunId ? { activeRunId } : {}) }; }, deny() { allowed = false; }, setLive(value: string) { live = value; },
    allow() { allowed = true; }, recover(value: QueuedInput[]) { queue = value; }, stale() { current = false; } };
}

test("chat renders authorized history, safe exact-run live text and read-only latest result", async () => {
  const f = fixture(); const chat = new ChildChat(f.options);
  await tick();
  const text = chat.render(100).join("\n");
  assert.match(text, /Completed answer/); assert.match(text, /Visible partial/); assert.doesNotMatch(text, /\u001b\[2J/);
  f.deny(); f.channel.publish("policy.changed", { agentId: "a", revision: "p2" } as HarnessEvents["policy.changed"]);
  assert.doesNotMatch(chat.render(100).join("\n"), /Completed answer|Visible partial|Latest authorized result/);
  await tick(); assert.match(chat.render(100).join("\n"), /unavailable/); chat.dispose();
  const readable = fixture(); const readOnly = new ChildChat({ ...readable.options, readOnly: true });
  await tick(); const snapshot = readOnly.render(100).join("\n");
  assert.match(snapshot, /Latest authorized result/); assert.doesNotMatch(snapshot, /Visible partial|typed draft/);
  await readOnly.send("steer"); assert.equal(readable.sent.length, 0); readOnly.dispose();
});

test("a short child viewport scrolls the rendered composer around the native caret without rewriting the draft", async () => {
  const f = fixture();
  Object.assign(f.options.tui.terminal, { rows: 12, columns: 34 });
  const chat = new ChildChat(f.options);
  await tick();
  const draft = "wrapped draft " + "abcdefghijklmnopqrstuvwxyz".repeat(10);
  chat.input.setText(draft);
  compose(chat, 34, 10);
  for (let i = 0; i < 50; i++) chat.handleInput("\x1b[D");
  const caret = chat.input.getCursor();
  assert.ok(caret.col > 0 && caret.col < draft.length);
  assert.ok(chat.input.render(34).length > 4);
  for (const budget of [10, 6, 3, 2]) {
    const lines = chat.render(34, budget);
    assert.ok(lines.length <= budget);
    if (budget >= 6) assert.match(lines[0]!, /^─ agent ─/, "the title rule stays first");
    assert.equal(lines.filter(line => line.includes(CURSOR_MARKER)).length, 1, `budget ${budget}: ${JSON.stringify(lines)}`);
    assert.deepEqual(chat.input.getCursor(), caret);
    assert.equal(chat.input.getExpandedText(), draft);
  }
  chat.handleInput("Z");
  assert.equal(f.draft, draft.slice(0, caret.col) + "Z" + draft.slice(caret.col));
  assert.equal(chat.render(34, 1).length, 1);
  assert.equal(chat.render(34, 0).length, 0);
  chat.handleInput("\r");
  chat.handleInput("\x06");
  await tick();
  assert.equal(f.sent.length, 0, "an invisible composer must not accept Submit or Follow-up");
  chat.handleInput("\x1b[1;2D"); // Shift+Left Back
  assert.equal(f.back, 1);
  chat.dispose();
});

test("Pi-reported width and viewport-budget changes block child submit and follow-up until a visible repaint", async t => {
  const f = fixture();
  const prior = getKeybindings(); setKeybindings(f.options.keys); t.after(() => setKeybindings(prior));
  Object.assign(f.options.tui.terminal, { rows: 12, columns: 34 });
  const chat = new ChildChat(f.options);
  await tick();
  chat.render(34, 10);
  chat.handleInput("\x1b[D");
  const caret = chat.input.getCursor();

  // Report the new width after key delivery but before the next-turn check and repaint.
  setImmediate(() => Object.assign(f.options.tui.terminal, { columns: 32 }));
  chat.handleInput("\r", 10);
  chat.handleInput("\x06", 10);
  await tick();
  assert.equal(f.sent.length, 0);
  assert.equal(f.draft, "typed draft");
  assert.deepEqual(chat.input.getCursor(), caret);

  Object.assign(f.options.tui.terminal, { columns: 34 });
  chat.handleInput("\r", 10);
  await tick();
  assert.equal(f.sent.length, 0, "returning to the previous dimensions does not replace a repaint");

  Object.assign(f.options.tui.terminal, { columns: 32 });
  chat.render(32, 10);
  chat.handleInput("\r", 9);
  chat.handleInput("\x06", 9);
  await tick();
  assert.equal(f.sent.length, 0);
  assert.equal(chat.input.getExpandedText(), "typed draft");

  chat.render(32, 9);
  chat.handleInput("\x06", 9);
  await tick();
  assert.equal(f.sent.length, 1);
  assert.equal(f.sent[0]?.input.intent, "followUp");
  assert.equal(f.sent[0]?.input.text, "typed draft");
  chat.dispose();
});

test("authorized empty history from another module instance allows live text, but denial does not", async () => {
  const f = fixture();
  const otherLoader = await import(new URL("../../../core/sessions/transcripts.ts?child-chat-loader", import.meta.url).href) as typeof import("../../../core/sessions/transcripts.ts");
  const emptyHistory = new otherLoader.NoVisibleMessagesError();
  assert.equal(emptyHistory instanceof NoVisibleMessagesError, false);
  Object.assign(f.runtime.transcripts, {
    lastCompletedEntry: async () => { throw emptyHistory; },
    readVisibleMessagesThrough: async () => assert.fail("No completed endpoint should be read"),
  });
  const chat = new ChildChat(f.options); await tick();
  const visible = chat.render(100).join("\n");
  assert.match(visible, /Visible partial/); assert.doesNotMatch(visible, /unavailable/);
  await chat.send("steer"); assert.equal(f.sent.length, 1);
  const deniedHistory = new Error("History access denied");
  deniedHistory.name = "NoVisibleMessagesError";
  Object.assign(f.runtime.transcripts, { lastCompletedEntry: async () => { throw deniedHistory; } });
  chat.requestRefresh(); await tick();
  const denied = chat.render(100).join("\n");
  assert.match(denied, /unavailable: History access denied/); assert.doesNotMatch(denied, /Visible partial|Latest authorized result/);
  chat.dispose();
});

test("selected live deltas coalesce without rereading history or disabling steer", async () => {
  const f = fixture();
  const chat = new ChildChat(f.options); await tick();
  let liveReads = 0; let histories = 0;
  let release!: () => void;
  const readHistory = f.runtime.transcripts.readVisibleMessagesThrough;
  Object.assign(f.runtime.transcripts, { readVisibleMessagesThrough: (...args: Parameters<typeof readHistory>) => { histories++; return readHistory(...args); } });
  Object.assign(f.runtime.native!, { readLiveChildText: async () => {
    if (++liveReads === 1) return await new Promise<undefined>(done => { release = () => done(undefined); });
    return "Completed answer";
  } });
  f.channel.publish("child.live.changed", { agentId: "another", runId: "run-1" });
  f.channel.publish("child.live.changed", { agentId: "a", runId: "old" });
  f.channel.publish("transcript.changed", { agentId: "another", through: "other" });
  f.channel.publish("agent.changed", { id: "another" } as AgentRecord);
  f.channel.publish("policy.changed", { agentId: "another" } as HarnessEvents["policy.changed"]);
  await tick(); assert.equal(liveReads, 0); assert.equal(histories, 0);
  const change = () => f.channel.publish("child.live.changed", { agentId: "a", runId: "run-1" });
  change(); await tick();
  for (let i = 0; i < 30; i++) change();
  assert.equal(liveReads, 1);
  assert.match(chat.render(100).join("\n"), /Visible partial/);
  release(); await tick();
  assert.equal(liveReads, 2); assert.equal(histories, 0);
  const repeated = chat.render(100).join("\n");
  assert.match(repeated, /assistant \(live\):\nCompleted answer/);
  assert.equal(repeated.match(/Completed answer/g)?.length, 2);

  // A host persistence boundary replaces the live message, not every identical response.
  Object.assign(f.runtime.native!, { readLiveChildText: async () => undefined });
  Object.assign(f.runtime.transcripts, { readVisibleMessagesThrough: async () => ({ messages: [
    { entryId: "entry", role: "assistant", text: "Completed answer" },
    { entryId: "new-entry", role: "assistant", text: "Completed answer" },
  ], truncated: false }) });
  f.channel.publish("transcript.changed", { agentId: "a", through: "new-entry" });
  await tick();
  const completed = chat.render(100).join("\n");
  assert.doesNotMatch(completed, /assistant \(live\)/); assert.equal(completed.match(/Completed answer/g)?.length, 2);

  Object.assign(f.runtime.native!, { readLiveChildText: () => new Promise<undefined>(done => { release = () => done(undefined); }) });
  change(); await tick();
  await chat.send("steer"); assert.equal(f.sent[0]!.fence, "run-1");
  delete f.runtime.native!.readLiveChildText; release(); await tick(); chat.dispose();
});

test("an in-flight live read cannot outlast a policy or session change", async () => {
  const f = fixture(); const chat = new ChildChat(f.options); await tick();
  let release!: () => void;
  Object.assign(f.runtime.native!, { readLiveChildText: () => new Promise<string>(done => { release = () => done("Stale unauthorized partial"); }) });
  f.channel.publish("child.live.changed", { agentId: "a", runId: "run-1" }); await tick();
  f.setAgent({ session: { id: "replacement", file: "replacement.jsonl" } });
  f.channel.publish("agent.changed", await f.runtime.sessions.requireAgent("a"));
  assert.doesNotMatch(chat.render(100).join("\n"), /Completed answer|Visible partial/);
  f.deny(); f.channel.publish("policy.changed", { agentId: "root" } as HarnessEvents["policy.changed"]);
  release(); await tick();
  const view = chat.render(100).join("\n");
  assert.match(view, /unavailable/); assert.doesNotMatch(view, /Completed answer|Visible partial|Stale unauthorized partial/);
  chat.dispose();
});

test("native submit handles backslash-Enter and both sends expand editor paste markers", async t => {
  const f = fixture(); const prior = getKeybindings();
  setKeybindings(f.options.keys); t.after(() => setKeybindings(prior));
  const chat = new ChildChat(f.options); await tick(); compose(chat);
  chat.input.setText("first\\");
  chat.handleInput("\r"); await tick(); assert.equal(f.draft, "first\n"); assert.equal(f.sent.length, 0);
  chat.handleInput("second"); chat.handleInput("\r"); await tick();
  assert.equal(f.sent[0]!.input.text, "first\nsecond");
  const pasted = "0123456789".repeat(125);
  for (const [key, intent] of [["\x06", "followUp"], ["\r", "steer"]] as const) {
    compose(chat);
    chat.handleInput(`\x1b[200~${pasted}\x1b[201~`);
    assert.match(chat.input.getText(), /\[paste #1/); assert.equal(f.draft, pasted);
    chat.handleInput(key); await tick();
    assert.equal(f.sent.at(-1)!.input.text, pasted); assert.equal(f.sent.at(-1)!.input.intent, intent);
    assert.equal(f.draft, "");
  }
  compose(chat);
  chat.handleInput(`\x1b[200~${pasted}\x1b[201~`);
  clickBack(chat); chat.dispose();
  const reopened = new ChildChat(f.options); await tick(); assert.equal(reopened.input.getText(), pasted); reopened.dispose();

  const shifted = fixture({ "tui.input.submit": "shift+enter", "tui.input.newLine": "enter" });
  setKeybindings(shifted.options.keys);
  const legacy = new ChildChat(shifted.options); await tick(); compose(legacy);
  legacy.input.setText("send from legacy terminal\\");
  legacy.handleInput("\r"); await tick();
  assert.equal(shifted.sent[0]!.input.text, "send from legacy terminal"); legacy.dispose();
});

test("Back requires a stable displayed press and has a portable non-interrupt key", async () => {
  const f = fixture({ "tui.input.submit": "f10" }); const chat = new ChildChat(f.options); await tick();
  const rendered = chat.render(100);
  assert.match(rendered[0]!, /^─ agent ─+ running ─$/, "title rule doubles as the Back target");
  assert.match(rendered.at(-1)!, /shift\+← back$/);
  lastBackRow = 0;
  assert.equal(backMouse(chat, "click"), undefined);
  assert.equal(backMouse(chat, "press", 200), undefined, "outside the rule");
  assert.equal(backMouse(chat, "press", 1, 1), undefined, "the Task row is not Back");
  assert.ok(backMouse(chat, "press"));
  chat.render(8);
  assert.equal(backMouse(chat, "release"), undefined); assert.equal(backMouse(chat, "click"), undefined);
  chat.render(100);
  assert.ok(backMouse(chat, "press"));
  assert.equal(backMouse(chat, "release", 2), undefined); assert.equal(backMouse(chat, "click"), undefined);
  clickBack(chat); assert.equal(f.back, 1); assert.equal(f.sent.length, 0); chat.dispose();

  for (const kitty of [false, true]) {
    setKittyProtocolActive(kitty);
    try {
      const stock = fixture(); const view = new ChildChat(stock.options); await tick();
      assert.match(view.render(100).at(-1)!, /shift\+← back/);
      assert.doesNotMatch(view.render(100).join("\n"), /F10|PgUp/);
      compose(view);
      view.input.setText("kept draft");
      for (const arrow of ["\x1b[D", "\x1b[A", "\x1b[B"]) view.handleInput(arrow); // ordinary arrows still edit
      assert.equal(stock.back, 0); assert.equal(view.input.getText(), "kept draft");
      view.handleInput(kitty ? "\x1b[1;2D" : "\x1b[d"); // CSI and rxvt Shift+Left
      assert.equal(stock.back, 1); assert.equal(stock.sent.length, 0); assert.equal(stock.draft, "kept draft"); view.dispose();
      const legacy = fixture(); const fallback = new ChildChat(legacy.options); await tick(); fallback.render(100);
      fallback.handleInput(kitty ? "\x1b[21;1~" : "\x1b[21~"); // undisplayed F10 alias still backs
      assert.equal(legacy.back, 1); fallback.dispose();
    } finally { setKittyProtocolActive(false); }
  }

  // A user binding on Shift+arrows is never hijacked: Back falls back to an F-key and paging to PgUp/PgDn.
  const claimed = fixture({ "tui.input.newLine": "shift+left", "app.message.followUp": ["shift+up", "ctrl+f"] });
  const custom = new ChildChat(claimed.options); await tick();
  const hint = custom.render(100).at(-1)!;
  assert.match(hint, /f10 back/); assert.match(hint, /PgUp\/PgDn page/); assert.doesNotMatch(hint, /shift/);
  custom.handleInput("\x1b[1;2D"); assert.equal(claimed.back, 0);
  custom.dispose();
});

test("a legacy page key bound to a non-paging editor action is delivered to the editor, never scrolled", async t => {
  const f = fixture({ "tui.editor.undo": "pageUp" });
  const prior = getKeybindings(); setKeybindings(f.options.keys); t.after(() => setKeybindings(prior));
  f.setLive(Array.from({ length: 60 }, (_, i) => `live line ${i}`).join("\n"));
  const chat = new ChildChat(f.options); await tick(); await tick();
  compose(chat, 80, 20);
  const before = chat.input.getText();
  chat.handleInput("a"); chat.handleInput("b");
  chat.render(80, 20);
  assert.equal(chat.input.getText(), before + "ab");
  chat.handleInput("\x1b[5~"); // PgUp = user's undo
  const after = chat.render(80, 20).join("\n");
  assert.equal(chat.input.getText(), before, "undo was delivered to the editor");
  assert.match(after, /live line 59/); assert.doesNotMatch(after, /Jump to latest/);
  chat.handleInput("\x1b"); // close the composer; the read-only hint lists paging
  assert.match(chat.render(80, 20).at(-1)!, /shift\+↑↓ page/, "Shift paging remains available and truthful");
  chat.handleInput("\x1b[1;2A");
  assert.match(chat.render(80, 20).join("\n"), /Jump to latest/);
  chat.handleInput("\x1b[6~"); // PgDn is still an unclaimed alias
  assert.match(chat.render(80, 20).join("\n"), /live line 59/);
  assert.equal(f.back, 0); assert.equal(f.sent.length, 0); chat.dispose();

  // With Shift+arrows also claimed and PgUp claimed, no false scroll hint is shown.
  const g = fixture({ "tui.editor.undo": "pageUp", "tui.input.newLine": "shift+down" });
  const bare = new ChildChat(g.options); await tick();
  assert.doesNotMatch(bare.render(100).at(-1)!, /page|PgUp|shift\+↑/);
  bare.dispose();

  // Stock bindings (PgUp/PgDn on editor/select/viewport paging actions) keep the aliases.
  const stock = fixture(); stock.setLive(Array.from({ length: 60 }, (_, i) => `live line ${i}`).join("\n"));
  const view = new ChildChat(stock.options); await tick(); await tick();
  view.render(80, 20); view.handleInput("\x1b[5~");
  assert.match(view.render(80, 20).join("\n"), /Jump to latest/);
  view.dispose();
});

test("Shift+Up/Down page the transcript and Jump to latest while live; Escape still stops, not backs", async () => {
  const f = fixture();
  f.setLive(Array.from({ length: 60 }, (_, i) => `live line ${i}`).join("\n"));
  const chat = new ChildChat(f.options); await tick(); await tick();
  const draft = "draft through paging";
  chat.input.setText(draft);
  const following = chat.render(80, 20);
  assert.match(following[0]!, /^─ agent ─+ running ─$/);
  assert.equal(following.at(-1), " enter steer · x stop · shift+↑↓ page · shift+← back");
  assert.doesNotMatch(following.join("\n"), /PgUp|F10/);
  assert.equal(following.filter(line => line === "─".repeat(80)).length, 1, "one footer rule");
  assert.ok(following.length <= 20);
  assert.match(following.join("\n"), /live line 59/);
  chat.handleInput("\x1b[1;2A"); // Shift+Up
  const paged = chat.render(80, 20);
  assert.doesNotMatch(paged.join("\n"), /live line 59/);
  const jump = paged.findIndex(line => line.includes("Jump to latest"));
  assert.ok(jump > 0); assert.match(paged[jump]!, /↓ Jump to latest$/);
  for (const type of ["press", "release", "click"]) assert.ok(chat.handleMouse({ type, button: "left", x: 1, y: jump })?.handled);
  assert.match(chat.render(80, 20).join("\n"), /live line 59/);
  chat.handleInput("\x1b[a"); chat.handleInput("\x1b[6~"); chat.handleInput("\x1b[5~"); chat.handleInput("\x1b[1;2B");
  assert.match(chat.render(80, 20).join("\n"), /live line 59/, "PgUp/PgDn aliases and rxvt Shift+Up still page");
  assert.equal(chat.input.getText(), draft); assert.equal(f.draft, draft); assert.equal(f.back, 0); assert.equal(f.sent.length, 0);
  chat.dispose();
});

test("fullscreen Back is delivered on release, never on a press or drag", async t => {
  const f = fixture();
  let input!: (data: string) => void;
  const tui = new TuiAltScreen({
    rows: 25, columns: 80, write() {}, stop() {}, hideCursor() {}, showCursor() {}, clearScreen() {},
    start(handler: typeof input) { input = handler; },
  });
  const chat = new ChildChat({ ...f.options, tui, changed: () => tui.requestRender() });
  tui.showOverlay(chat, { anchor: "bottom-center", width: "100%" });
  tui.start();
  t.after(() => { chat.dispose(); tui.stop(); });
  await tick(); tui.renderNow();
  const y = tui.getScreenLines().findIndex(line => line.includes("─ agent ─")) + 1;
  assert.ok(y > 0);
  input(`\x1b[<0;2;${y}M`); assert.equal(f.back, 0);
  input(`\x1b[<32;3;${y}M`); input(`\x1b[<0;2;${y}m`); assert.equal(f.back, 0);
  input(`\x1b[<0;2;${y}M`); input(`\x1b[<0;2;${y}m`); assert.equal(f.back, 1);
  assert.equal(f.sent.length, 0);
});

test("configured submit and follow-up use exact active and idle-generation fences", async t => {
  const f = fixture({ "tui.input.submit": "ctrl+s" });
  const prior = getKeybindings(); setKeybindings(f.options.keys); t.after(() => setKeybindings(prior));
  const chat = new ChildChat(f.options); await tick(); compose(chat);
  chat.handleInput("\u0006"); await tick();
  assert.equal(f.sent.length, 1); assert.equal(f.sent[0]!.input.intent, "followUp"); assert.equal(f.sent[0]!.fence, "run-1");
  assert.equal(f.draft, ""); assert.match(chat.render(100).join("\n"), /queued, not yet delivered/);
  chat.input.setText("keep on race"); f.setAgent({ activeRunId: "replacement" });
  await chat.send("steer"); assert.equal(f.sent.length, 1); assert.equal(f.draft, "keep on race");
  f.setAgent({ activeRunId: undefined, status: "completed", lastRunId: "replacement" }); chat.requestRefresh(); await tick();
  compose(chat); chat.handleInput("\r"); await tick(); assert.equal(f.sent.length, 1);
  compose(chat); chat.handleInput("\x13"); await tick(); assert.deepEqual(f.sent[1]!.fence, { idleAfterRunId: "replacement" });
  assert.equal(f.sent[1]!.input.intent, "steer"); await tick();
  chat.input.setText("keep across idle generation change");
  f.setAgent({ status: "completed", lastRunId: "intervening-run" });
  await chat.send("steer");
  assert.equal(f.sent.length, 2); assert.equal(f.draft, "keep across idle generation change"); chat.dispose();

  const unused = fixture(); unused.setAgent({ activeRunId: undefined, status: "idle" });
  const idle = new ChildChat(unused.options); await tick();
  await idle.send("steer"); assert.deepEqual(unused.sent[0]!.fence, { idleAfterRunId: null }); idle.dispose();
});

test("recovered queue IDs merge once across reopening; Back never interrupts a run", async () => {
  const f = fixture(); f.recover([{ id: "recovered", text: "unsent", intent: "followUp", queuedAt: "now" }]);
  const first = new ChildChat(f.options); await tick(); assert.equal(f.draft, "typed draft\nunsent");
  clickBack(first); assert.equal(f.back, 1); assert.equal(f.sent.length, 0); first.dispose();
  const second = new ChildChat(f.options); await tick(); assert.equal(second.input.getText(), "typed draft\nunsent");
  f.stale(); second.handleInput("\n"); await second.send("steer"); assert.equal(f.sent.length, 0); assert.deepEqual(second.render(80), []); second.dispose();
});

test("a cached recovered draft stays private until a reopened chat proves access", async () => {
  const f = fixture();
  f.recover([{ id: "returned", text: "private returned model text", intent: "followUp", queuedAt: "now" }]);
  const first = new ChildChat(f.options); await tick();
  compose(first);
  assert.match(first.render(100).join("\n"), /private returned model text/);
  clickBack(first); first.dispose();
  f.deny();
  const second = new ChildChat(f.options);
  assert.doesNotMatch(second.render(100).join("\n"), /private returned model text/);
  assert.equal(second.input.getExpandedText(), "");
  await tick();
  second.handleInput("\r"); second.handleInput("\x06"); await second.send("steer");
  assert.doesNotMatch(second.render(100).join("\n"), /private returned model text/);
  assert.deepEqual(f.sent, []); assert.deepEqual(f.acknowledgements, []);
  assert.equal(f.draft, "typed draft\nprivate returned model text");
  f.allow(); f.channel.publish("policy.changed", { agentId: "a" } as HarnessEvents["policy.changed"]);
  await tick(); assert.equal(second.input.getExpandedText(), f.draft);
  await second.send("steer"); assert.deepEqual(f.acknowledgements, [["returned"]]); second.dispose();
});

test("policy invalidation hides an open recovered draft immediately without losing it", async () => {
  const f = fixture();
  f.recover([{ id: "private", text: "not currently readable", intent: "followUp", queuedAt: "now" }]);
  const chat = new ChildChat(f.options); await tick(); compose(chat);
  assert.match(chat.render(100).join("\n"), /not currently readable/);
  f.deny(); f.channel.publish("policy.changed", { agentId: "root" } as HarnessEvents["policy.changed"]);
  assert.doesNotMatch(chat.render(100).join("\n"), /not currently readable/);
  assert.equal(chat.input.getExpandedText(), "");
  chat.handleInput("\r"); chat.handleInput("\x06"); await chat.send("followUp"); await tick();
  assert.deepEqual(f.sent, []); assert.deepEqual(f.acknowledgements, []);
  assert.equal(f.draft, "typed draft\nnot currently readable");
  assert.doesNotMatch(chat.render(100).join("\n"), /not currently readable/);
  f.allow(); f.channel.publish("policy.changed", { agentId: "root" } as HarnessEvents["policy.changed"]);
  await tick(); assert.equal(chat.input.getExpandedText(), f.draft);
  f.deny(); // The dispatch path must also recheck, even before an invalidation event arrives.
  await chat.send("steer");
  assert.deepEqual(f.sent, []); assert.equal(chat.input.getExpandedText(), "");
  assert.equal(f.draft, "typed draft\nnot currently readable"); chat.dispose();
});

test("Back during an in-flight send reconciles and acknowledges only its recovered receipt", async () => {
  const f = fixture();
  f.recover([{ id: "recovered", text: "unsent", intent: "followUp", queuedAt: "now" }]);
  let submitted: InputMessage | undefined;
  let resolve!: (receipt: { agentId: string; id: string; disposition: "queued" }) => void;
  Object.assign(f.runtime.native!, { sendChildInput: async (id: string, input: InputMessage) => {
    submitted = input;
    return await new Promise<{ agentId: string; id: string; disposition: "queued" }>(done => { resolve = done; });
  } });
  const chat = new ChildChat(f.options); await tick();
  const sending = chat.send("steer"); await tick();
  clickBack(chat); chat.dispose();
  const reopened = new ChildChat(f.options); await tick();
  assert.equal(reopened.input.getText(), "typed draft\nunsent");
  await reopened.send("steer");
  assert.match(reopened.render(100).join("\n"), /Waiting for the previous input receipt/);
  resolve({ agentId: "a", id: submitted!.id, disposition: "queued" });
  await sending;
  assert.deepEqual(f.acknowledgements, [["recovered"]]);
  assert.deepEqual(f.queued, []);
  assert.equal(f.draft, "");
  assert.equal(reopened.input.getText(), ""); reopened.dispose();
});

test("a lifecycle-aborted send receipt cannot update a replacement binding's draft", async () => {
  const f = fixture();
  const lifecycle = new AbortController();
  f.options.draftLifetime = lifecycle.signal;
  let submitted: InputMessage | undefined;
  let resolve!: (receipt: { agentId: string; id: string; disposition: "queued" }) => void;
  Object.assign(f.runtime.native!, { sendChildInput: async (id: string, input: InputMessage) => {
    submitted = input;
    return await new Promise<{ agentId: string; id: string; disposition: "queued" }>(done => { resolve = done; });
  } });
  const chat = new ChildChat(f.options); await tick();
  const sending = chat.send("steer"); await tick();
  clickBack(chat); chat.dispose();
  lifecycle.abort();
  resolve({ agentId: "a", id: submitted!.id, disposition: "queued" }); await sending;
  assert.equal(f.draft, "typed draft");
});

test("receipt reconciliation preserves newer edits and drafts recovered while sending", async () => {
  const f = fixture();
  let submitted: InputMessage | undefined;
  let resolve!: (receipt: { agentId: string; id: string; disposition: "queued" }) => void;
  Object.assign(f.runtime.native!, { sendChildInput: async (id: string, input: InputMessage) => {
    submitted = input;
    return await new Promise<{ agentId: string; id: string; disposition: "queued" }>(done => { resolve = done; });
  } });
  const chat = new ChildChat(f.options); await tick();
  const sending = chat.send("steer"); await tick();
  clickBack(chat); chat.dispose();
  const reopened = new ChildChat(f.options); await tick();
  f.recover([{ id: "later", text: "typed draft", intent: "followUp", queuedAt: "now" }]);
  f.channel.publish("draft.restored", { agentId: "a" }); await tick();
  assert.equal(f.draft, "typed draft\ntyped draft");
  resolve({ agentId: "a", id: submitted!.id, disposition: "queued" });
  await sending;
  assert.equal(f.draft, "typed draft");
  assert.deepEqual(f.acknowledgements, []);
  assert.deepEqual(f.queued.map(input => input.id), ["later"]);
  assert.equal(reopened.input.getText(), "typed draft");
  Object.assign(f.runtime.native!, { sendChildInput: async (id: string, input: InputMessage) => ({ agentId: id, id: input.id, disposition: "queued" }) });
  await reopened.send("steer");
  assert.deepEqual(f.acknowledgements, [["later"]]); assert.deepEqual(f.queued, []); reopened.dispose();

  const edited = fixture();
  let editReceipt!: (receipt: { agentId: string; id: string; disposition: "queued" }) => void;
  let editInput: InputMessage | undefined;
  Object.assign(edited.runtime.native!, { sendChildInput: async (id: string, input: InputMessage) => {
    editInput = input;
    return await new Promise<{ agentId: string; id: string; disposition: "queued" }>(done => { editReceipt = done; });
  } });
  const editChat = new ChildChat(edited.options); await tick();
  const editSending = editChat.send("steer"); await tick();
  clickBack(editChat); editChat.dispose();
  const reopenedEdit = new ChildChat(edited.options); await tick(); compose(reopenedEdit);
  reopenedEdit.handleInput(" plus a newer edit");
  editReceipt({ agentId: "a", id: editInput!.id, disposition: "queued" }); await editSending;
  assert.equal(edited.draft, "typed draft plus a newer edit");
  assert.equal(reopenedEdit.input.getText(), edited.draft); reopenedEdit.dispose();
});

test("edited or discarded recovered text is not acknowledged", async () => {
  const f = fixture(); f.recover([{ id: "kept-for-recovery", text: "unsent", intent: "followUp", queuedAt: "now" }]);
  const chat = new ChildChat(f.options); await tick();
  chat.input.setText("typed draft\nEdit unsent before sending");
  await chat.send("steer");
  assert.deepEqual(f.acknowledgements, []);
  assert.deepEqual(f.queued.map(input => input.id), ["kept-for-recovery"]);
  chat.dispose();
});

test("editing one of two identical recovered lines acknowledges only the untouched ID", async t => {
  const f = fixture();
  const prior = getKeybindings(); setKeybindings(f.options.keys); t.after(() => setKeybindings(prior));
  f.recover(["first", "second"].map(id => ({ id, text: "repeat", intent: "followUp", queuedAt: "now" })));
  const chat = new ChildChat(f.options); await tick(); compose(chat);
  chat.handleInput("\x1b[A"); chat.handleInput("\x15"); // Delete the first occurrence, keeping the second.
  assert.equal(f.draft, "typed draft\n\nrepeat");
  chat.handleInput("\r"); await tick();
  assert.equal(f.sent[0]!.input.text, "typed draft\n\nrepeat");
  assert.deepEqual(f.acknowledgements, [["second"]]);
  assert.deepEqual(f.queued.map(input => input.id), ["first"]); chat.dispose();
});

test("an identical user line never inherits the provenance of a discarded recovered line", async t => {
  const f = fixture();
  const prior = getKeybindings(); setKeybindings(f.options.keys); t.after(() => setKeybindings(prior));
  f.options.saveDraft("a", "repeat");
  f.recover([{ id: "returned", text: "repeat", intent: "followUp", queuedAt: "now" }]);
  const chat = new ChildChat(f.options); await tick(); compose(chat);
  chat.handleInput("\x15"); assert.equal(f.draft, "repeat\n");
  chat.handleInput("\r"); await tick();
  assert.equal(f.sent[0]!.input.text, "repeat"); assert.deepEqual(f.acknowledgements, []);
  assert.deepEqual(f.queued.map(input => input.id), ["returned"]); chat.dispose();
});

test("recovery tracks Pi-normalized offsets and acknowledges text sent through native submit trim", async t => {
  const f = fixture();
  const prior = getKeybindings(); setKeybindings(f.options.keys); t.after(() => setKeybindings(prior));
  f.options.saveDraft("a", "");
  f.recover([{ id: "normalized", text: " \tfirst\r\nnext\r  ", intent: "followUp", queuedAt: "now" }]);
  const chat = new ChildChat(f.options); await tick(); compose(chat);
  assert.equal(chat.input.getExpandedText(), "     first\nnext\n  ");
  chat.handleInput("\r"); await tick();
  assert.equal(f.sent[0]!.input.text, "first\nnext");
  assert.deepEqual(f.acknowledgements, [["normalized"]]); assert.deepEqual(f.queued, []); chat.dispose();
});

test("recovered draft acknowledgement failure is visible without restoring accepted text", async () => {
  const f = fixture(); f.recover([{ id: "ack-fails", text: "unsent", intent: "followUp", queuedAt: "now" }]);
  Object.assign(f.runtime.sessions, { acknowledgeDraft: async () => { throw new Error("store unavailable"); } });
  const chat = new ChildChat(f.options); await tick();
  await chat.send("steer");
  assert.equal(f.draft, "");
  assert.deepEqual(f.queued.map(input => input.id), ["ack-fails"]);
  const notice = chat.render(200).join("\n");
  assert.match(notice, /queued, not yet delivered/);
  assert.match(notice, /acknowledgement failed.*may reappear after restart/);
  assert.doesNotMatch(notice, /Input delivered/);
  chat.dispose();
});

test("hosts without draft acknowledgement report that recovered inputs may return", async () => {
  const f = fixture(); f.recover([{ id: "legacy-host", text: "unsent", intent: "followUp", queuedAt: "now" }]);
  delete (f.runtime.sessions as unknown as { acknowledgeDraft?: unknown }).acknowledgeDraft;
  const chat = new ChildChat(f.options); await tick();
  await chat.send("steer");
  assert.equal(f.draft, "");
  assert.deepEqual(f.queued.map(input => input.id), ["legacy-host"]);
  assert.match(chat.render(200).join("\n"), /cannot acknowledge recovered drafts; they may reappear after restart/);
  chat.dispose();
});

test("a stale or nonmatching receipt never clears the child draft", async () => {
  const f = fixture();
  let response = 0;
  Object.assign(f.runtime.native!, { sendChildInput: async (id: string, input: InputMessage) => {
    response++;
    return response === 1
      ? { agentId: "another-child", id: input.id, disposition: "queued" as const }
      : { agentId: id, id: "stale-input", disposition: "queued" as const };
  } });
  const chat = new ChildChat(f.options); await tick();
  await chat.send("steer"); assert.equal(f.draft, "typed draft"); await tick();
  await chat.send("steer"); assert.equal(f.draft, "typed draft");
  assert.deepEqual(f.acknowledgements, []);
  assert.match(chat.render(100).join("\n"), /receipt mismatch/);
  chat.dispose();
  const reopened = new ChildChat(f.options); await tick(); assert.equal(reopened.input.getText(), "typed draft"); reopened.dispose();
});

test("interrupt stops only the displayed run and recovers returned queue items without resend", async () => {
  const f = fixture();
  let aborts = 0;
  let queueClears = 0;
  Object.assign(f.runtime.sessions, {
    withInputLock: async (_id: string, action: () => Promise<unknown>) => action(),
    setStatus: async (_id: string, status: AgentRecord["status"]) => f.setAgent({ status }),
    mergeDraft: async (_id: string, inputs: QueuedInput[]) => f.recover(inputs),
    recordInterruption: async () => f.setAgent({ status: "interrupted", activeRunId: undefined }),
  });
  Object.assign(f.runtime, {
    approvals: { cancelPendingFor: async () => {} }, commands: { cancelFor: async () => {} },
    runners: { for: () => ({ agentId: "a", clearQueuedInput: async () => { queueClears++; return [{ id: "q1", text: "returned follow-up", intent: "followUp", queuedAt: "now" }]; }, abortAndWait: async () => { aborts++; } }) },
  });
  const chat = new ChildChat(f.options); await tick();
  let releaseLive!: () => void;
  Object.assign(f.runtime.native!, { readLiveChildText: () => new Promise<undefined>(done => { releaseLive = () => done(undefined); }) });
  f.channel.publish("child.live.changed", { agentId: "a", runId: "run-1" }); await tick();
  chat.render(100); chat.handleInput("x"); chat.handleInput("x"); await tick();
  assert.equal(aborts, 1);
  delete f.runtime.native!.readLiveChildText; releaseLive(); await tick();
  assert.equal(queueClears, 1); assert.equal(f.draft, "typed draft\nreturned follow-up"); assert.equal(f.sent.length, 0); assert.equal(f.back, 0);
  chat.dispose();
  const reopened = new ChildChat(f.options); await tick(); assert.equal(reopened.input.getText(), "typed draft\nreturned follow-up"); reopened.dispose();

  const race = fixture();
  Object.assign(race.runtime.sessions, { withInputLock: async (_id: string, action: () => Promise<unknown>) => action() });
  const stale = new ChildChat(race.options); await tick();
  race.setAgent({ activeRunId: "replacement" });
  await stale.interrupt(); assert.match(stale.render(100).join("\n"), /changed/); assert.equal(race.draft, "typed draft"); stale.dispose();
});

function mockStop(f: ReturnType<typeof fixture>, lock?: Promise<void>, queued: QueuedInput[] = []): string[] {
  const stopped: string[] = [];
  Object.assign(f.runtime.sessions, {
    withInputLock: async (_id: string, action: () => Promise<unknown>) => { await lock; return action(); },
    setStatus: async (_id: string, status: AgentRecord["status"]) => f.setAgent({ status }),
    mergeDraft: async (_id: string, inputs: QueuedInput[]) => f.recover([...f.queued, ...inputs]),
    recordInterruption: async () => {
      const { activeRunId } = await f.runtime.sessions.requireAgent("a");
      assert.ok(activeRunId);
      stopped.push(activeRunId);
      f.setAgent({ status: "interrupted", activeRunId: undefined, lastRunId: activeRunId });
    },
  });
  Object.assign(f.runtime, {
    approvals: { cancelPendingFor: async () => {} }, commands: { cancelFor: async () => {} },
    runners: { for: () => ({ agentId: "a", clearQueuedInput: async () => queued, abortAndWait: async () => {} }) },
  });
  return stopped;
}

test("x-x cancels the exact active dispatch and stops before its held receipt returns", async () => {
  const f = fixture();
  const returned: QueuedInput = { id: "returned-on-stop", text: "returned on stop", intent: "followUp", queuedAt: "now" };
  f.recover([{ id: "recovered", text: "already recovered", intent: "followUp", queuedAt: "now" }]);
  let releaseLock!: () => void;
  const stopped = mockStop(f, new Promise<void>(resolve => { releaseLock = resolve; }), [returned]);
  let dispatchSignal: AbortSignal | undefined;
  let rejectDispatch!: () => void;
  Object.assign(f.runtime.native!, { sendChildInput: async (_id: string, _input: InputMessage, fence: unknown, options?: { signal: AbortSignal }) => {
    assert.equal(fence, "run-1");
    dispatchSignal = options?.signal;
    assert.ok(dispatchSignal);
    dispatchSignal.addEventListener("abort", releaseLock, { once: true });
    return await new Promise<InputReceipt>((_resolve, reject) => { rejectDispatch = () => reject(dispatchSignal!.reason); });
  } });
  const chat = new ChildChat(f.options); await tick();
  const sending = chat.send("followUp"); await tick();
  assert.equal(dispatchSignal?.aborted, false);
  chat.render(100); chat.handleInput("x");
  assert.equal(dispatchSignal?.aborted, false, "a single x only arms the stop");
  chat.handleInput("x"); await tick();
  assert.equal(dispatchSignal?.aborted, true);
  assert.deepEqual(stopped, ["run-1"]);
  assert.match(chat.render(100).join("\n"), /Stopped this run/);
  assert.equal(f.draft, "typed draft\nalready recovered\nreturned on stop");
  assert.deepEqual(f.acknowledgements, []);
  rejectDispatch(); await sending; await tick();
  assert.match(chat.render(100).join("\n"), /Stopped this run/);
  assert.equal(f.draft, "typed draft\nalready recovered\nreturned on stop");
  assert.deepEqual(f.queued.map(input => input.id), ["recovered", "returned-on-stop"]);
  assert.deepEqual(f.acknowledgements, []); assert.equal(f.back, 0); chat.dispose();
});

test("Escape cannot cancel a stale dispatch or stop a replacement run not displayed", async () => {
  const f = fixture();
  const stopped = mockStop(f);
  let dispatchSignal: AbortSignal | undefined;
  let rejectDispatch!: (error: Error) => void;
  Object.assign(f.runtime.native!, { sendChildInput: async (_id: string, _input: InputMessage, _fence: unknown, options?: { signal: AbortSignal }) => {
    dispatchSignal = options?.signal;
    return await new Promise<InputReceipt>((_resolve, reject) => { rejectDispatch = reject; });
  } });
  const chat = new ChildChat(f.options); await tick();
  const sending = chat.send("steer"); await tick();
  f.setAgent({ activeRunId: "replacement" });
  await chat.interrupt();
  assert.equal(dispatchSignal?.aborted, false); assert.deepEqual(stopped, []);
  assert.equal((await f.runtime.sessions.requireAgent("a")).activeRunId, "replacement");
  assert.match(chat.render(100).join("\n"), /run changed; no interruption/);
  rejectDispatch(new Error("Old input rejected")); await sending;
  assert.equal(f.draft, "typed draft"); chat.dispose();
});

test("Back during Escape's ownership check leaves the pending dispatch alone", async () => {
  const f = fixture();
  const stopped = mockStop(f);
  let dispatchSignal: AbortSignal | undefined;
  let releaseReceipt!: () => void;
  Object.assign(f.runtime.native!, { sendChildInput: async (id: string, input: InputMessage, _fence: unknown, options?: { signal: AbortSignal }) => {
    dispatchSignal = options?.signal;
    return await new Promise<InputReceipt>(resolve => { releaseReceipt = () => resolve({ agentId: id, id: input.id, disposition: "queued" }); });
  } });
  const chat = new ChildChat(f.options); await tick();
  const sending = chat.send("steer"); await tick();
  let releaseOwnership!: () => void;
  const ownership = new Promise<void>(resolve => { releaseOwnership = resolve; });
  const requireAgent = f.runtime.sessions.requireAgent;
  Object.assign(f.runtime.sessions, { requireAgent: async (id: string) => { if (id === "a") await ownership; return requireAgent(id); } });
  const stopping = chat.interrupt();
  clickBack(chat); chat.dispose();
  releaseOwnership(); await stopping;
  assert.equal(dispatchSignal?.aborted, false); assert.deepEqual(stopped, []);
  releaseReceipt(); await sending; assert.equal(f.draft, "");
});

test("stop during an idle preflight neither cancels the send nor backs out; x is not offered", async () => {
  const f = fixture();
  f.setAgent({ status: "idle", activeRunId: undefined });
  const stopped = mockStop(f);
  let releaseStart!: () => void;
  Object.assign(f.runtime.native!, { sendChildInput: async (id: string, input: InputMessage, fence: unknown, options?: { signal: AbortSignal }) => {
    assert.deepEqual(fence, { idleAfterRunId: null }); assert.equal(options?.signal, undefined);
    return await new Promise<InputReceipt>(resolve => { releaseStart = () => resolve({ agentId: id, id: input.id, disposition: "started" }); });
  } });
  const chat = new ChildChat(f.options); await tick();
  const sending = chat.send("steer"); await tick();
  chat.render(100); chat.handleInput("x"); chat.handleInput("x");
  assert.doesNotMatch(chat.render(100).at(-1)!, /x stop|press x again/);
  await chat.interrupt();
  assert.match(chat.render(100).join("\n"), /preflighting; no active run to stop yet/);
  assert.deepEqual(stopped, []); assert.equal(f.back, 0); assert.equal(f.draft, "typed draft");
  releaseStart(); await sending;
  assert.equal(f.draft, ""); assert.match(chat.render(100).join("\n"), /Child run started/); chat.dispose();
});

test("Back during an admitted stop does not prevent acknowledgement or recovered input", async () => {
  const f = fixture();
  let releaseAbort!: () => void;
  let recorded = 0;
  Object.assign(f.runtime.sessions, {
    withInputLock: async (_id: string, action: () => Promise<unknown>) => action(),
    setStatus: async (_id: string, status: AgentRecord["status"]) => f.setAgent({ status }),
    mergeDraft: async (_id: string, inputs: QueuedInput[]) => f.recover(inputs),
    recordInterruption: async () => { recorded++; f.setAgent({ status: "interrupted", activeRunId: undefined, lastRunId: "run-1" }); },
  });
  Object.assign(f.runtime, {
    approvals: { cancelPendingFor: async () => {} }, commands: { cancelFor: async () => {} },
    runners: { for: () => ({ agentId: "a", clearQueuedInput: async () => [{ id: "returned-on-stop", text: "returned draft", intent: "followUp", queuedAt: "now" }],
      abortAndWait: () => new Promise<void>(resolve => { releaseAbort = resolve; }) }) },
  });
  const chat = new ChildChat(f.options); await tick();
  const stopping = chat.interrupt(); await tick();
  assert.equal((await f.runtime.sessions.requireAgent("a")).status, "stopping");
  assert.equal(recorded, 0); assert.equal(typeof releaseAbort, "function");
  clickBack(chat); chat.dispose();
  f.setAgent({ policyRevision: "p2" }); // Policy can change while the already-admitted stop drains.
  releaseAbort(); await stopping;
  assert.equal(recorded, 1); assert.equal((await f.runtime.sessions.requireAgent("a")).status, "interrupted");
  const reopened = new ChildChat(f.options); await tick();
  assert.equal(reopened.input.getExpandedText(), "typed draft\nreturned draft");
  assert.equal(f.back, 1); assert.deepEqual(f.sent, []); reopened.dispose();
});

test("Back before the stop obtains its lock prevents any stop mutation", async () => {
  const f = fixture();
  let releaseLock!: () => void;
  let writes = 0;
  let runnerMutations = 0;
  Object.assign(f.runtime.sessions, {
    async withInputLock(_id: string, action: () => Promise<unknown>) {
      await new Promise<void>(resolve => { releaseLock = resolve; });
      return action();
    },
    setStatus: async () => { writes++; },
  });
  Object.assign(f.runtime, { runners: { for: () => ({ agentId: "a",
    clearQueuedInput: async () => { runnerMutations++; return []; }, abortAndWait: async () => { runnerMutations++; },
  }) } });
  const chat = new ChildChat(f.options); await tick();
  const stopping = chat.interrupt();
  clickBack(chat); chat.dispose();
  releaseLock(); await stopping;
  assert.equal(writes, 0); assert.equal(runnerMutations, 0);
  assert.equal((await f.runtime.sessions.requireAgent("a")).status, "running");
});

test("starting/stopping and unsupported hosts retain the typed draft", async () => {
  const f = fixture(); f.setAgent({ status: "starting" }); const chat = new ChildChat(f.options); await tick();
  await chat.send("followUp"); assert.equal(f.sent.length, 0); assert.equal(f.draft, "typed draft");
  f.setAgent({ status: "running" }); chat.requestRefresh(); await tick();
  delete f.runtime.native!.sendChildInput;
  await chat.send("steer"); assert.match(chat.render(100).join("\n"), /unavailable on this host/); assert.equal(f.draft, "typed draft"); chat.dispose();
});

test("held scroll shows jump-to-latest; wheel and click scroll only the child transcript", async () => {
  const f = fixture();
  const long = Array.from({ length: 60 }, (_, i) => `line ${i}`).join("\n");
  Object.assign(f.runtime.transcripts, { readVisibleMessagesThrough: async () => ({ messages: [{ entryId: "entry", role: "assistant", text: long }], truncated: false }) });
  const chat = new ChildChat(f.options); await tick();
  let lines = chat.render(100);
  assert.doesNotMatch(lines.join("\n"), /Jump to latest/);
  assert.deepEqual(chat.handleMouse({ type: "wheel", button: "none", x: 3, y: 5, wheelDelta: -3 }), { handled: true, render: false });
  lines = chat.render(100);
  const jump = lines.findIndex(line => /↓ Jump to latest$/.test(line));
  assert.ok(jump > 0);
  assert.equal(chat.input.getText(), "typed draft", "wheel must not reach the composer");
  // Live output does not move a held view.
  f.setLive("more live output"); f.channel.publish("child.live.changed", { agentId: "a", runId: "run-1" }); await tick();
  assert.match(chat.render(100).join("\n"), /Jump to latest/);
  for (const type of ["press", "release", "click"]) assert.ok(chat.handleMouse({ type, button: "left", x: 2, y: chat.render(100).findIndex(l => /Jump to latest/.test(l)) })?.handled);
  assert.doesNotMatch(chat.render(100).join("\n"), /Jump to latest/);
  assert.match(chat.render(100).join("\n"), /more live output/);
  assert.equal(f.back, 0); chat.dispose();
});

test("hints make running steer and settled same-session resume discoverable", async () => {
  const f = fixture(); const chat = new ChildChat(f.options); await tick();
  assert.equal(chat.render(100).at(-1), " enter steer · x stop · shift+↑↓ page · shift+← back");
  compose(chat);
  assert.ok(chat.render(100).some(line => line.startsWith(" steer › ")));
  assert.equal(chat.render(100).at(-1), " enter send · esc cancel");
  chat.handleInput("\x1b"); // Esc cancels the composer, never backs out
  assert.equal(f.back, 0); assert.equal(chat.composing, false);
  f.setAgent({ status: "completed", activeRunId: undefined, lastRunId: "run-1" });
  f.channel.publish("agent.changed", await f.runtime.sessions.requireAgent("a")); await tick();
  assert.equal(chat.render(100).at(-1), " enter resume · shift+↑↓ page · shift+← back");
  compose(chat);
  assert.ok(chat.render(100).some(line => line.startsWith(" resume › ")));
  chat.input.setText("resume text");
  chat.render(100);
  chat.handleInput("\r"); await tick(); await tick();
  assert.equal(f.sent.length, 1); assert.deepEqual(f.sent[0]!.fence, { idleAfterRunId: "run-1" });
  chat.dispose();
});

test("assistant text renders as Pi Markdown when the host theme is available; user text stays literal", async () => {
  const { initTheme } = await import("@earendil-works/pi-coding-agent");
  initTheme(undefined, false);
  const f = fixture();
  Object.assign(f.runtime.transcripts, { readVisibleMessagesThrough: async () => ({ messages: [
    { entryId: "u", role: "user", text: "**literal**" }, { entryId: "entry", role: "assistant", text: "# Title\n\nsome **bold**\u001b[2J" }], truncated: false }) });
  const chat = new ChildChat(f.options); await tick();
  const text = chat.render(60).join("\n");
  assert.match(text, /\*\*literal\*\*/); assert.doesNotMatch(text, /# Title|\*\*bold\*\*|\u001b\[2J/);
  assert.match(text, /Title/); assert.match(text, /bold/);
  chat.dispose();
});
