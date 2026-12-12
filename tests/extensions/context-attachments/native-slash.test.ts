import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate } from "node:timers/promises";
import { CustomEditor } from "@earendil-works/pi-coding-agent";
// Pi's own stock provider and built-in command table (the ones interactive mode composes).
import { CombinedAutocompleteProvider } from "../../../node_modules/@earendil-works/pi-coding-agent/node_modules/@earendil-works/pi-tui/dist/index.js";
import { BUILTIN_SLASH_COMMANDS } from "../../../node_modules/@earendil-works/pi-coding-agent/dist/core/slash-commands.js";
import type { AttachmentAutocompleteProvider } from "../../../extensions/context-attachments/composer.ts";
import { slashCommandContext } from "../../../extensions/context-attachments/native.ts";
import { nativeFixture } from "./native-fixtures.ts";

type Constructor = ConstructorParameters<typeof CustomEditor>;
const settle = async () => { for (let index = 0; index < 8; index++) await setImmediate(); };
const signal = () => new AbortController().signal;
function stock(extra: unknown[] = []): AttachmentAutocompleteProvider {
  return new CombinedAutocompleteProvider([
    ...BUILTIN_SLASH_COMMANDS,
    ...(extra as never[]),
    { name: "deploy", description: "Registered extension command", getArgumentCompletions: (prefix: string) => ["staging", "production"].filter((v) => v.startsWith(prefix)).map((value) => ({ value, label: value })) },
    { name: "skill:review", description: "Skill" },
    { name: "prompt:fix-bug_v1.2", description: "Template" },
  ], "/") as unknown as AttachmentAutocompleteProvider;
}
function editorFor(provider: AttachmentAutocompleteProvider, submitted: string[]) {
  const color = (text: string) => text;
  const editor = new CustomEditor({ requestRender() {} } as Constructor[0],
    { borderColor: color, selectList: { selectedPrefix: color, selectedText: color, description: color, scrollInfo: color, noMatch: color } },
    { matches: () => false } as unknown as Constructor[2]);
  editor.setAutocompleteProvider(provider);
  editor.onSubmit = (text) => { submitted.push(text); };
  return editor;
}

test("slash context guard: first line, valid command token, no @, no path tokens", () => {
  const ctx = (text: string, line = 0) => slashCommandContext(line === 0 ? [text] : ["x", text], line, text.length);
  assert.equal(ctx("/"), "name");
  assert.equal(ctx("/mo"), "name");
  assert.equal(ctx("/skill:rev"), "name");
  assert.equal(ctx("/prompt:fix-bug_v1.2"), "name");
  assert.equal(ctx("/model cl"), "argument");
  for (const text of ["/usr/lo", "/Users/x", "/ ", "/model @src", "/@", "/skill:@x", "/a\\b", "/../x", "/.x", "plain", "@/", " @/"]) assert.equal(ctx(text), undefined, text);
  assert.equal(ctx("  /model"), "name", "stock trimStart accepts leading whitespace");
  assert.equal(ctx("/model", 1), undefined, "never past the first line");
});

test("bare / lists and filters built-ins and registered commands through the stock provider; Enter submits", { timeout: 15000 }, async (t) => {
  const f = await nativeFixture(t, true, false, "tui", stock());
  const provider = f.provider()!;
  const all = await provider.getSuggestions(["/"], 0, 1, { signal: signal() });
  const names = all!.items.map((item) => item.value);
  for (const name of ["model", "thinking", "login", "deploy", "skill:review", "prompt:fix-bug_v1.2"]) assert.ok(names.includes(name), name);
  assert.deepEqual((await provider.getSuggestions(["/depl"], 0, 5, { signal: signal() }))!.items.map((item) => item.value), ["deploy"]);
  assert.ok((await provider.getSuggestions(["/rev"], 0, 4, { signal: signal() }))!.items.some((item) => item.value === "skill:review"));
  const args = await provider.getSuggestions(["/deploy st"], 0, 10, { signal: signal() });
  assert.deepEqual(args!.items.map((item) => item.value), ["staging"]);
  assert.deepEqual(provider.applyCompletion(["/deploy st"], 0, 10, args!.items[0]!, args!.prefix), { lines: ["/deploy staging"], cursorLine: 0, cursorCol: 15 });
  // Explicit Tab in verified command context is forwarded without force.
  await provider.getSuggestions(["/mo"], 0, 3, { signal: signal(), force: true });
  assert.ok(f.baseCalls.every((call) => call.force === false || call.apply), "base never sees force");

  const submitted: string[] = [];
  const editor = editorFor(provider, submitted);
  editor.handleInput("/");
  await settle();
  assert.ok(editor.isShowingAutocomplete(), "native / menu visible");
  for (const key of "depl") editor.handleInput(key);
  await new Promise((resolve) => setTimeout(resolve, 300));
  await settle();
  editor.handleInput("\t");
  await settle();
  assert.equal(editor.getText(), "/deploy ");
  // Native argument Tab: explicit (forced) Tab is forwarded as force:false and applied by stock.
  for (const key of "st") editor.handleInput(key);
  await new Promise((resolve) => setTimeout(resolve, 300));
  await settle();
  editor.handleInput("\t");
  await settle();
  assert.equal(editor.getText(), "/deploy staging");
  // Enter on the menu selection accepts it and submits the completed command.
  editor.setText("");
  for (const key of "/hotk") editor.handleInput(key);
  await new Promise((resolve) => setTimeout(resolve, 300));
  await settle();
  assert.ok(editor.isShowingAutocomplete());
  editor.handleInput("\r");
  await settle();
  assert.deepEqual(submitted, ["/hotkeys"], "Enter accepts the selected command, then submits it");
  // Leading whitespace is accepted by stock trimStart and keeps its prefix.
  const indented = await provider.getSuggestions(["  /hotk"], 0, 7, { signal: signal() });
  assert.deepEqual(provider.applyCompletion(["  /hotk"], 0, 7, indented!.items[0]!, indented!.prefix), { lines: ["  /hotkeys "], cursorLine: 0, cursorCol: 11 });
  assert.ok(f.baseCalls.every((call) => call.force === false || call.apply), "base never sees force");
  assert.equal(f.nativeFallbacks(), 0);
  assert.deepEqual(f.errors, []);
});

test("Pi re-running the wrapper over a rebuilt stock provider uses the fresh inventory; stale items are inert", { timeout: 15000 }, async (t) => {
  const f = await nativeFixture(t, true, false, "tui", stock());
  const old = f.provider()!;
  const stale = await old.getSuggestions(["/depl"], 0, 5, { signal: signal() });
  const fresh = f.reapply(stock([{ name: "release", description: "Added later", getArgumentCompletions: (p: string) => p === "" ? [{ value: "v2", label: "v2" }] : null }]));
  assert.notEqual(fresh, old);
  const listed = await fresh.getSuggestions(["/rele"], 0, 5, { signal: signal() });
  assert.deepEqual(listed!.items.map((item) => item.value), ["release"], "fresh inventory");
  assert.deepEqual(fresh.applyCompletion(["/rele"], 0, 5, listed!.items[0]!, listed!.prefix), { lines: ["/release "], cursorLine: 0, cursorCol: 9 });
  assert.deepEqual((await fresh.getSuggestions(["/release "], 0, 9, { signal: signal() }))!.items.map((item) => item.value), ["v2"], "fresh argument callback");
  const before = f.baseCalls.length;
  assert.deepEqual(fresh.applyCompletion(["/depl"], 0, 5, stale!.items[0]!, stale!.prefix), { lines: ["/depl"], cursorLine: 0, cursorCol: 5 }, "stale item from the previous wrapper is a no-op");
  assert.deepEqual(old.applyCompletion(["/rele"], 0, 5, listed!.items[0]!, listed!.prefix), { lines: ["/rele"], cursorLine: 0, cursorCol: 5 }, "and vice versa");
  assert.deepEqual(fresh.applyCompletion(["/rel"], 0, 4, listed!.items[0]!, "/re"), { lines: ["/rel"], cursorLine: 0, cursorCol: 4 }, "mismatched prefix is a no-op");
  assert.equal(f.baseCalls.length, before);
  assert.equal(f.nativeFallbacks(), 0);
});

test("inline picks are tokens; the queued-generated list renders below the editor", { timeout: 15000 }, async (t) => {
  const f = await nativeFixture(t, true);
  const editor = editorFor(f.provider()!, []);
  editor.setText('see @"src/file with spaces.ts"');
  editor.handleInput("\t");
  await settle();
  // Direct file picks are inline draft references, not list rows.
  assert.equal(editor.getText(), "see @[src/file with spaces.ts] ");
  assert.equal(f.widgets.get("context-attachments"), undefined);
  editor.setText("see @thread:Live");
  editor.handleInput("\t");
  await settle();
  assert.equal(editor.getText(), "see @[thread:Live permitted thread] ", "threads are editable inline tokens too");
  // Only the external generated queue still renders as a list, below the editor.
  await f.queueMap();
  await f.session.extensionRunner.emit({ type: "agent_settled" } as never).catch(() => {});
  const deadline = Date.now() + 5000;
  while (!f.widgets.get("context-attachments") && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 20));
  assert.match(f.widgets.get("context-attachments")!.join("\n"), /generated attachment \(queued\)/);
    for (const removed of ["attach-generated", "attachment-refresh", "attachment-rejected"]) assert.ok(!f.api.getCommands().some((command) => command.name === removed), removed);
    assert.ok(!f.api.getCommands().some((command) => command.name === "attachment-remove"));
  assert.equal(f.placements.get("context-attachments"), "belowEditor");
});

test("old durable queued generated drafts are cleared once at session start with a single notice; the editor is untouched", { timeout: 15000 }, async (t) => {
  const f = await nativeFixture(t, true, true);
  await f.session.prompt("seed an already-flushed native session");
  await f.queueMap();
  await f.queueMap();
  f.ui.setEditorText("keep me");
  await f.restart();
  assert.deepEqual(await f.runtime.attachments.draftReferences!(f.runtime.scope.agentId), []);
  assert.equal(f.notifications.filter((text) => text === "Removed 2 old queued generated attachments.").length, 1, JSON.stringify(f.notifications));
  assert.equal(f.editor(), "keep me");
  await f.session.reload();
  await f.restart();
  assert.equal(f.notifications.filter((text) => /old queued generated/.test(text)).length, 1, "nothing left to remove: no repeated notice");
  assert.equal(f.widgets.get("context-attachments"), undefined);
  assert.deepEqual(f.errors, []);
});

test("stock base is never invoked for @, forced Tab outside commands, absolute paths, or slash with @", { timeout: 15000 }, async (t) => {
  const f = await nativeFixture(t, true, false, "tui", stock());
  const provider = f.provider()!;
  f.feature.flags.fileAllowed = false;
  const cases: [string, boolean][] = [["@", false], ["@missing", true], ["see @src/", false], ["", true], ["plain", true], ["/usr/lo", false], ["/usr/lo", true],
    ["/Users/me/", true], ["/model @src", false], ["/@", false], ["/skill:@x", true], ["x\n/model", false], ["./", false], ["~/", true]];
  for (const [text, force] of cases) {
    const lines = text.split("\n");
    const line = lines.length - 1;
    const result = await provider.getSuggestions(lines, line, lines[line]!.length, { signal: signal(), force });
    assert.ok(!result || result.items.every((item) => !String(item.value).startsWith("/") || text.startsWith("@")), text);
    provider.shouldTriggerFileCompletion?.(lines, line, lines[line]!.length);
  }
  assert.deepEqual(f.baseCalls, [], "no stock-provider call outside verified slash context");
  // Non-slash items are not routed to the base applyCompletion.
  provider.applyCompletion(["/model"], 0, 6, { value: "x", label: "x" }, "/model");
  assert.deepEqual(f.baseCalls, []);
  assert.deepEqual(f.errors, []);
});
