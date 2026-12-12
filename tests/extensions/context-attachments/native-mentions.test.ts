import assert from "node:assert/strict";
import test from "node:test";
import type { AgentRecord } from "../../../core/sessions/index.ts";
import { MentionIndex, mentionAutocomplete } from "../../../extensions/subagents/view/mentions.ts";
import type { AttachmentAutocompleteProvider } from "../../../extensions/context-attachments/composer.ts";
import { scopedAutocomplete, withScopedAutocomplete } from "../../../core/pi/scoped-autocomplete.ts";
import { nativeFixture } from "./native-fixtures.ts";

const signal = () => new AbortController().signal;
async function mentionIndex() {
  const agents = [{ id: "root" }, { id: "c1", parentId: "root", name: "rev", status: "idle" }] as unknown as AgentRecord[];
  const runtime = { scope: { agentId: "root", rootAgentId: "root" }, events: { subscribe: () => () => {} }, sessions: { listAgents: async () => agents } };
  const ac = new AbortController();
  const index = new MentionIndex({ runtime: runtime as never, context: {} as never, signal: ac.signal });
  await index.refresh();
  return { index, ac };
}
/** Pi's native FS path provider stand-in: any call is a forbidden fallback. */
function nativeSentinel(calls: string[]): AttachmentAutocompleteProvider {
  return {
    async getSuggestions(lines) { calls.push(`get:${lines[0]}`); throw new Error("native path fallback"); },
    applyCompletion(lines) { calls.push(`apply:${lines[0]}`); throw new Error("native apply"); },
  };
}

test("shipped order (subagents first): attachment wrapper merges @handles via the local-only port, never native FS", { timeout: 15000 }, async (t) => {
  const native: string[] = [];
  const m = await mentionIndex();
  let bound: MentionIndex | undefined = m.index;
  const f = await nativeFixture(t, true, false, "tui", mentionAutocomplete(() => bound)(nativeSentinel(native)));
  const provider = f.provider()!;
  // Handle plus scoped file results share the exact prefix.
  const merged = await provider.getSuggestions(["@r"], 0, 2, { signal: signal() });
  assert.equal(merged!.prefix, "@r");
  assert.equal(merged!.items[0]!.label, "@rev");
  const bare = await provider.getSuggestions(["@"], 0, 1, { signal: signal() });
  assert.deepEqual(bare!.items.map((item) => item.label), ["Files & Directories", "Threads", "Skills", "Fetch", "@rev", "@main"], "no recents/cwd files yet: categories, then handles");
  const file = await provider.getSuggestions(['@"src/file with'], 0, 15, { signal: signal() });
  assert.ok(file!.items.some((item) => /file with spaces/.test(item.label)), "genuine scoped file results");
  assert.ok(!file!.items.some((item) => item.label.startsWith("@rev")));
  // Category screens are not mixed with handles.
  for (const text of ["@thread:", "@skill:", "@fetch:"]) {
    const result = await provider.getSuggestions([text], 0, text.length, { signal: signal() });
    assert.ok(!result?.items.some((item) => item.label.startsWith("@")), text);
  }
  // Not leading / second line: no handles.
  assert.ok(!(await provider.getSuggestions(["hi @r"], 0, 5, { signal: signal() }))?.items.some((item) => item.label === "@rev"));
  // Applying a handle only inserts text; nothing attached, nothing sent.
  const handle = merged!.items[0]!;
  assert.deepEqual(provider.applyCompletion(["@r"], 0, 2, handle, "@r"), { lines: ["@rev "], cursorLine: 0, cursorCol: 5 });
  assert.equal(f.widgets.get("context-attachments"), undefined);
  assert.equal(f.offline.requests, 0);
  assert.deepEqual(provider.applyCompletion(["@re"], 0, 3, handle, "@re"), { lines: ["@re"], cursorLine: 0, cursorCol: 3 }, "prefix provenance");
  // Unbound: no handle suggestions and stale handle items are inert.
  bound = undefined;
  assert.ok(!(await provider.getSuggestions(["@r"], 0, 2, { signal: signal() }))?.items.some((item) => item.label === "@rev"));
  assert.deepEqual(provider.applyCompletion(["@r"], 0, 2, handle, "@r"), { lines: ["@r"], cursorLine: 0, cursorCol: 2 });
  // Forced Tab with no attachment match still never reaches native.
  await provider.getSuggestions(["/usr/l"], 0, 6, { signal: signal(), force: true });
  assert.deepEqual(native, [], "native FS provider never invoked");
  assert.deepEqual(f.baseCalls, [], "the subagent wrapper's ordinary getSuggestions/applyCompletion never invoked");
  m.ac.abort();
  assert.deepEqual(f.errors, []);
});

test("malformed ranges yield no suggestions without calling the port or native; valid requests still work; recents stay first", { timeout: 15000 }, async (t) => {
  const native: string[] = [];
  const m = await mentionIndex();
  const mention = mentionAutocomplete(() => m.index)(nativeSentinel(native));
  let portCalls = 0;
  const port = scopedAutocomplete(mention)!;
  const counted = withScopedAutocomplete({ ...mention, getSuggestions: mention.getSuggestions, applyCompletion: mention.applyCompletion },
    { getSuggestions: (...args) => { portCalls++; return port.getSuggestions(...args); }, applyCompletion: port.applyCompletion });
  const f = await nativeFixture(t, true, false, "tui", counted);
  const provider = f.provider()!;
  const rejections: unknown[] = [];
  const onRejection = (error: unknown) => { rejections.push(error); };
  process.on("unhandledRejection", onRejection);
  t.after(() => { process.off("unhandledRejection", onRejection); });
  for (const text of ["@src/file.ts:0", "@src/file.ts:4-2", '@"src/file with spaces.ts":0']) {
    for (const force of [false, true]) assert.equal(await provider.getSuggestions([text], 0, text.length, { signal: signal(), force }), null, text);
  }
  assert.equal(portCalls, 0, "optional port not consulted for malformed ranges");
  const valid = await provider.getSuggestions(['@"src/file with spaces.ts":2-3'], 0, 29, { signal: signal() });
  assert.ok(valid!.items.length > 0, "later valid range request works");
  // Bare @: scoped file recents first, then handle rows.
  const result = (path: string) => f.session.extensionRunner.emitToolResult({ type: "tool_result", toolCallId: "c", toolName: "read", input: { path }, content: [], details: undefined, isError: false } as never);
  await result("src/file with spaces.ts");
  const bare = await provider.getSuggestions(["@"], 0, 1, { signal: signal() });
  assert.deepEqual(bare!.items.map((item) => item.label), ["file with spaces.ts", "Files & Directories", "Threads", "Skills", "Fetch", "@rev", "@main"]);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(rejections, []);
  assert.deepEqual(native, []);
  assert.deepEqual(f.baseCalls, []);
  m.ac.abort();
  assert.deepEqual(f.errors, []);
});

test("reverse order (attachments first): subagent wrapper adds handles over scoped attachment results", { timeout: 15000 }, async (t) => {
  const m = await mentionIndex();
  const f = await nativeFixture(t, true);
  const outer = mentionAutocomplete(() => m.index)(f.provider()!);
  const merged = await outer.getSuggestions(["@r"], 0, 2, { signal: signal() });
  assert.equal(merged!.items[0]!.label, "@rev");
  const bare = await outer.getSuggestions(["@"], 0, 1, { signal: signal() });
  assert.deepEqual(bare!.items.map((item) => item.label), ["Files & Directories", "Threads", "Skills", "Fetch", "@rev", "@main"], "bare @: categories before handles in this order too");
  assert.deepEqual(outer.applyCompletion(["@r"], 0, 2, merged!.items[0]!, merged!.prefix), { lines: ["@rev "], cursorLine: 0, cursorCol: 5 });
  await outer.getSuggestions(["/usr/l"], 0, 6, { signal: signal(), force: true });
  assert.equal(f.nativeFallbacks(), 0);
  m.ac.abort();
});

test("@fet lists Fetch first over a matching @fetcher handle in both wrapper orders; @r still leads with the handle", { timeout: 15000 }, async (t) => {
  const agents = [{ id: "root" }, { id: "c1", parentId: "root", name: "fetcher", status: "idle" }] as unknown as AgentRecord[];
  const runtime = { scope: { agentId: "root", rootAgentId: "root" }, events: { subscribe: () => () => {} }, sessions: { listAgents: async () => agents } };
  const ac = new AbortController();
  t.after(() => ac.abort());
  const index = new MentionIndex({ runtime: runtime as never, context: {} as never, signal: ac.signal });
  await index.refresh();
  const shipped = (await nativeFixture(t, true, false, "tui", mentionAutocomplete(() => index)(nativeSentinel([])))).provider()!;
  const reverse = mentionAutocomplete(() => index)((await nativeFixture(t, true)).provider()!);
  for (const provider of [shipped, reverse]) {
    const labels = (await provider.getSuggestions(["@fet"], 0, 4, { signal: signal() }))!.items.map((item) => item.label);
    assert.equal(labels[0], "Fetch", labels.join());
    assert.ok(labels.includes("@fetcher"), labels.join());
  }
});

test("merged @handles: binding ID change (no host abort) during a pending lookup publishes nothing; old handle rows never apply under it", { timeout: 15000 }, async (t) => {
  const m = await mentionIndex();
  const f = await nativeFixture(t, true, false, "tui", mentionAutocomplete(() => m.index)(nativeSentinel([])));
  const provider = f.provider()!;
  const listed = await provider.getSuggestions(["@r"], 0, 2, { signal: signal() });
  const handle = listed!.items.find((item) => item.label === "@rev")!;
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const complete = f.runtime.workspace.completeReadablePaths;
  f.runtime.workspace.completeReadablePaths = async (...args) => { await gate; return complete(...args); };
  const pending = provider.getSuggestions(["@r"], 0, 2, { signal: signal() });
  await new Promise((resolve) => setImmediate(resolve));
  const manager = f.host.history.sessionManager as { getSessionId: () => string };
  const original = manager.getSessionId.bind(manager);
  manager.getSessionId = () => "another-session";
  release();
  const late = await pending;
  assert.ok(!late?.items.some((item) => item.label.startsWith("@")), "no handle rows after the binding changed");
  assert.deepEqual(provider.applyCompletion(["@r"], 0, 2, handle, "@r"), { lines: ["@r"], cursorLine: 0, cursorCol: 2 }, "old scoped row is inert");
  manager.getSessionId = original;
  // Same binding again: the original row applies normally.
  assert.deepEqual(provider.applyCompletion(["@r"], 0, 2, handle, "@r"), { lines: ["@rev "], cursorLine: 0, cursorCol: 5 });
  assert.equal(f.nativeFallbacks(), 0);
  m.ac.abort();
  assert.deepEqual(f.errors, []);
});

test("standalone subagent wrapper (no attachment provider): handles stay first on bare @", async () => {
  const m = await mentionIndex();
  const base: AttachmentAutocompleteProvider = {
    async getSuggestions(_lines, _line, _col) { return { prefix: "@", items: [{ value: "file", label: "README.md" }] }; },
    applyCompletion(lines, cursorLine, cursorCol) { return { lines, cursorLine, cursorCol }; },
  };
  const outer = mentionAutocomplete(() => m.index)(base);
  const bare = await outer.getSuggestions(["@"], 0, 1, { signal: signal() });
  assert.deepEqual(bare!.items.map((item) => item.label), ["@rev", "@main", "README.md"]);
  m.ac.abort();
});
