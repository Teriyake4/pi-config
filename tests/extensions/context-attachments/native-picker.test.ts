import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate } from "node:timers/promises";
import { CustomEditor } from "@earendil-works/pi-coding-agent";
import type { AttachmentAutocompleteProvider } from "../../../extensions/context-attachments/composer.ts";
import { sendIds } from "../../../extensions/context-attachments/composer.ts";
import { NATIVE_REJECTED_ENTRY_TYPE, NATIVE_RESTORED_ENTRY_TYPE, NATIVE_SEND_ENTRY_TYPE } from "../../../extensions/context-attachments/native.ts";
import { parseTrigger } from "../../../extensions/context-attachments/picker.ts";
import { until } from "../../core/runner-fixtures.ts";
import { nativeFixture } from "./native-fixtures.ts";
import { UnreadableThreadError } from "../../../core/sessions/transcripts.ts";

type Constructor = ConstructorParameters<typeof CustomEditor>;
function stockEditor(provider: AttachmentAutocompleteProvider) {
  const color = (text: string) => text;
  const editor = new CustomEditor({ requestRender() {}, terminal: { rows: 40, columns: 80 } } as unknown as Constructor[0],
    { borderColor: color, selectList: { selectedPrefix: color, selectedText: color, description: color, scrollInfo: color, noMatch: color } },
    { matches: () => false } as unknown as Constructor[2]);
  editor.setAutocompleteProvider(provider);
  return editor;
}
const settle = async () => { for (let index = 0; index < 6; index++) await setImmediate(); };
const widget = (f: Awaited<ReturnType<typeof nativeFixture>>) => f.widgets.get("context-attachments");
const userTexts = (f: Awaited<ReturnType<typeof nativeFixture>>) => f.manager.getEntries().flatMap((entry) => entry.type === "message" && entry.message.role === "user"
  ? [typeof entry.message.content === "string" ? entry.message.content : entry.message.content.map((part) => part.type === "text" ? part.text : "").join("")] : []);

test("trigger parsing: files/dirs only under @, typed category prefixes, quoted ranges; prose is not a trigger", () => {
  assert.deepEqual(parseTrigger("see @"), { prefix: "@", category: "file", query: "" });
  assert.deepEqual(parseTrigger('x @"a b.ts":2-7'), { prefix: '@"a b.ts":2-7', category: "file", query: "a b.ts", range: { startLine: 2, endLine: 7 } });
  assert.deepEqual(parseTrigger("@src/a.ts:3-"), { prefix: "@src/a.ts:3-", category: "file", query: "src/a.ts", range: { startLine: 3 } });
  assert.equal(parseTrigger("@thread:Fix it")!.category, "thread");
  assert.equal(parseTrigger("@skill:rel")!.category, "skill");
  assert.equal(parseTrigger("@fetch:")!.category, "fetch");
  assert.equal(parseTrigger("mail me at a@b.c"), undefined);
  assert.equal(parseTrigger("plain prose"), undefined);
});

test("stock editor Tab inserts a readable @[path:range] token at the cursor, never submits; body is model-only; plain mentions stay prose", { timeout: 15000 }, async (t) => {
  const f = await nativeFixture(t, true);
  const editor = stockEditor(f.provider()!);
  editor.setText('please review @"src/file with spaces.ts":2-3 carefully');
  // Cursor right after the mention.
  const line = editor.getText();
  const col = line.indexOf(" carefully");
  for (let index = line.length; index > col; index--) editor.handleInput("\x1b[D");
  editor.handleInput("\t");
  await settle();
  assert.equal(editor.getText(), "please review @[src/file with spaces.ts:2-3] carefully", "the trigger becomes a visible inline reference");
  assert.equal(f.offline.requests, 0, "selection does not submit");
  assert.equal(widget(f), undefined, "no side-list duplicate for an inline file pick");
  await f.session.prompt(editor.getText());
  assert.equal(f.contexts[0]!.split("second\nthird").length - 1, 1);
  assert.ok(f.contexts[0]!.indexOf("second\nthird") < f.contexts[0]!.indexOf("carefully"), "body is expanded in situ");
  assert.match(userTexts(f)[0]!, /^please review @\[src\/file with spaces\.ts:2-3\] carefully/, "canonical chat keeps the readable reference");
  assert.ok(userTexts(f).every((text) => !text.includes("second\nthird")), "bodies never enter Pi history");
  // An identical typed or pasted mention after acceptance never becomes an attachment.
  await f.session.prompt('again @"src/file with spaces.ts":2-3');
  assert.doesNotMatch(f.contexts.at(-1)!.split("again")[1]!, /second\nthird/);
  assert.equal(f.nativeFallbacks(), 0);
  assert.deepEqual(f.errors, []);
});

const CATEGORY_LABELS = ["Files & Directories", "Threads", "Skills", "Fetch"];
const isCategory = (label: string) => CATEGORY_LABELS.includes(label);

test("native picker asks the workspace to hide dotfiles for bare @ (incl. dirty recents) and typed @query, including explicit @.foo", { timeout: 15000 }, async (t) => {
  const f = await nativeFixture(t, true);
  const provider = f.provider()!;
  const signal = new AbortController().signal;
  const hiddenFlags: unknown[] = [];
  const preferredSeen: string[][] = [];
  f.runtime.workspace.previewReadableFiles = async (_agent, options) => {
    hiddenFlags.push(options.hidden); preferredSeen.push(options.preferred.map((item) => item.path));
    return [{ file: { workspaceId: "workspace", rootId: "root", path: "visible.md" }, display: "visible.md", directory: false }];
  };
  f.runtime.workspace.completeReadablePaths = async (_agent, _query, _limit, options) => { hiddenFlags.push(options?.hidden); return []; };
  await f.session.extensionRunner.emitToolResult({ type: "tool_result", toolCallId: "c", toolName: "read", input: { path: "cfg/.secret/key.txt" }, content: [], details: undefined, isError: false } as never);
  assert.deepEqual((await provider.getSuggestions(["@"], 0, 1, { signal }))!.items.map((item) => item.label), ["visible.md", ...CATEGORY_LABELS]);
  assert.deepEqual(preferredSeen, [["cfg/.secret/key.txt"]], "dirty recent is forwarded for the backend to filter, never scanned locally");
  await provider.getSuggestions(["@.env"], 0, 5, { signal });
  await provider.getSuggestions(["@src/a.ts:1-2"], 0, 13, { signal });
  assert.deepEqual(hiddenFlags, ["exclude", "exclude", "exclude"]);
  assert.deepEqual(f.errors, []);
});

test("bare @ on fresh and denied sessions: categories always present; recents only from explicit picks and successful root read/edit/write", { timeout: 15000 }, async (t) => {
  const f = await nativeFixture(t, true);
  const provider = f.provider()!;
  const signal = new AbortController().signal;
  const labels = async () => ((await provider.getSuggestions(["@"], 0, 1, { signal }))?.items ?? []).map((item) => item.label);
  assert.deepEqual(await labels(), CATEGORY_LABELS, "fresh session with no cwd files: exactly the category block, no directories");
  const result = (toolName: string, path: string, extra: Record<string, unknown> = {}) => f.session.extensionRunner.emitToolResult({ type: "tool_result", toolCallId: "c", toolName, input: { path }, content: [], details: undefined, isError: false, ...extra } as never);
  await result("read", "src/file with spaces.ts", { isError: true });
  await result("write", "src/file with spaces.ts", { parentToolCallId: "parent" });
  await result("bash", "src/file with spaces.ts");
  assert.deepEqual(await labels(), CATEGORY_LABELS);
  await result("edit", "src/file with spaces.ts");
  const items = (await provider.getSuggestions(["@"], 0, 1, { signal }))!.items;
  assert.deepEqual(items.map((item) => item.label), ["file with spaces.ts", ...CATEGORY_LABELS]);
  assert.match(items[0]!.description!, /^src\//);
  f.feature.flags.fileAllowed = false;
  assert.deepEqual(await labels(), CATEGORY_LABELS, "read denial re-scopes the preview away but keeps every category");
  f.runtime.workspace.previewReadableFiles = async () => { throw new Error("denied"); };
  assert.deepEqual(await labels(), CATEGORY_LABELS, "workspace errors never hide the categories");
  assert.deepEqual(f.errors, []);
});

test("bare @ compact layout: <=2 cwd files/folders (activity first), then Threads/Skills/Fetch visible in Pi's default viewport; category picks open dialogs without attaching", { timeout: 15000 }, async (t) => {
  const f = await nativeFixture(t, true);
  (f.host.pi as { getCommands: unknown }).getCommands = () => [{ name: "skill:release-notes", source: "skill", sourceInfo: {} }] as never;
  const provider = f.provider()!;
  const signal = new AbortController().signal;
  const base = { workspaceId: "workspace", rootId: "root" };
  let cwd: { path: string; directory: boolean }[] = [{ path: "README.md", directory: false }, { path: "docs", directory: true }];
  const previews: { cwd: string; limit: number }[] = [];
  let completes = 0;
  const complete = f.runtime.workspace.completeReadablePaths;
  f.runtime.workspace.completeReadablePaths = async (...args) => { completes++; return complete(...args); };
  // Backend contract (core-tested): preferred top-level, other top-level files/folders, nested preferred.
  f.runtime.workspace.previewReadableFiles = async (_agent, options) => {
    previews.push({ cwd: options.cwd, limit: options.limit });
    const preferred = options.preferred.map((item) => ({ path: item.path, directory: false }));
    const ordered = [...preferred.filter((p) => cwd.some((c) => c.path === p.path)), ...cwd, ...preferred.filter((p) => p.path.includes("/"))];
    const seen = new Set<string>();
    return ordered.filter((p) => !seen.has(p.path) && !!seen.add(p.path)).slice(0, options.limit)
      .map((p) => ({ file: { ...base, path: p.path }, display: p.directory ? `${p.path}/` : p.path, directory: p.directory }));
  };
  const bare = async () => (await provider.getSuggestions(["@"], 0, 1, { signal }))!.items;
  const read = (path: string) => f.session.extensionRunner.emitToolResult({ type: "tool_result", toolCallId: "c", toolName: "read", input: { path }, content: [], details: undefined, isError: false } as never);
  const first = await bare();
  assert.deepEqual(first.map((item) => item.label), ["README.md", "docs/", ...CATEGORY_LABELS], "top-level file and folder, then exactly three categories");
  assert.match(first[1]!.description!, /^folder/);
  cwd = [{ path: "README.md", directory: false }, { path: "a.md", directory: false }, { path: "notes.md", directory: false }];
  await read("notes.md");
  previews.length = 0; completes = 0;
  assert.deepEqual((await bare()).map((item) => item.label), ["notes.md", "README.md", ...CATEGORY_LABELS], "activity leads; shared max of two");
  assert.deepEqual(previews, [{ cwd: f.host.binding.cwd, limit: 2 }], "exactly one bounded preview call bound to Pi's cwd");
  assert.equal(completes, 0, "bare @ never runs a whole-tree completion scan");
  const typed = await provider.getSuggestions(["@READ"], 0, 5, { signal });
  assert.ok(!typed?.items.some((item) => isCategory(item.label)), "typed queries show no categories");

  // Real stock editor: full preview + all categories render in the default (5-row) viewport.
  const editor = stockEditor(provider);
  editor.setText("before  after");
  for (let index = 0; index < 6; index++) editor.handleInput("\x1b[D");
  editor.handleInput("@");
  await new Promise((resolve) => setTimeout(resolve, 400));
  await settle();
  const screen = editor.render(80).join("\n");
  // Stock five-row viewport: the last category is reached by the stock list's own scrolling.
  for (const label of ["notes.md", "README.md", ...CATEGORY_LABELS.slice(0, 3)]) assert.match(screen, new RegExp(label.replace(".", "\\.")), `${label} visible without scrolling`);
  // Rows: notes.md, README.md, Files & Directories, Threads, Skills.
  for (let index = 0; index < 4; index++) editor.handleInput("\x1b[B");
  let offered: string[] = [];
  f.dialogs.selects.push((_title, options) => { offered = options; return options[0]; });
  editor.handleInput("\r");
  await settle();
  await until(() => f.pastes.length === 1);
  assert.deepEqual(offered, ["release-notes"]);
  assert.equal(editor.getText(), "before  after", "the chooser pastes via the public caret API, never rewriting the draft");
  assert.deepEqual(f.pastes, [" @[skill:release-notes] "]);
  assert.equal(f.offline.requests, 0);

  const row = async (label: string) => (await provider.getSuggestions(["x @"], 0, 3, { signal }))!.items.find((item) => item.label === label)!;
  const attached = () => widget(f)?.join("\n") ?? "";
  // Threads: Esc/cancel attaches nothing and captures nothing.
  const captures = f.feature.calls.sourceReads;
  let titles = f.dialogs.titles.length;
  f.dialogs.selects.push(() => undefined);
  assert.deepEqual(provider.applyCompletion(["x @"], 0, 3, await row("Threads"), "@"), { lines: ["x "], cursorLine: 0, cursorCol: 2 });
  await until(() => f.dialogs.titles.length > titles);
  await settle();
  assert.equal(f.feature.calls.sourceReads, captures, "no capture on cancel");
  assert.doesNotMatch(attached(), /thread/);
  // Fetch row opens the existing URL field; cancelling it neither requests nor submits.
  titles = f.dialogs.titles.length;
  const models = f.offline.requests;
  provider.applyCompletion(["@"], 0, 1, await row("Fetch"), "@");
  await until(() => f.dialogs.titles.at(-1) === "Fetch URL");
  await settle();
  assert.equal(f.offline.requests, models, "no model submission");
  assert.equal(f.nativeFallbacks(), 0);
  assert.deepEqual(f.errors, []);
});

test("one in-flight follow-on flow: overlapping category/@fetch: picks keep their trigger; stale bindings never open or attach", { timeout: 15000 }, async (t) => {
  const { setNativeFetchTransportForTests } = await import("../../../extensions/context-attachments/native.ts");
  const f = await nativeFixture(t, true);
  (f.host.pi as { getCommands: unknown }).getCommands = () => [{ name: "skill:release-notes", source: "skill", sourceInfo: {} }] as never;
  let fetches = 0;
  setNativeFetchTransportForTests(f.runtime, { lookup: async () => { fetches++; throw new Error("no lookup"); }, transport: async () => { fetches++; throw new Error("no transport"); } });
  const provider = f.provider()!;
  const signal = new AbortController().signal;
  let release!: (value: string | undefined) => void;
  const held = new Promise<string | undefined>((resolve) => { release = resolve; });
  const originalSelect = f.ui.select.bind(f.ui);
  let selects = 0;
  (f.ui as { select: unknown }).select = async (...args: Parameters<typeof originalSelect>) => { selects++; return held; };
  const skills = (await provider.getSuggestions(["@"], 0, 1, { signal }))!.items.find((item) => item.label === "Skills")!;
  assert.deepEqual(provider.applyCompletion(["@"], 0, 1, skills, "@"), { lines: [""], cursorLine: 0, cursorCol: 0 });
  await until(() => selects === 1);
  // A second pick (category or typed @fetch:) while the dialog is open is refused and keeps its text.
  const threads = (await provider.getSuggestions(["@"], 0, 1, { signal }))!.items.find((item) => item.label === "Threads")!;
  assert.deepEqual(provider.applyCompletion(["@"], 0, 1, threads, "@"), { lines: ["@"], cursorLine: 0, cursorCol: 1 });
  const typed = (await provider.getSuggestions(["@fetch:"], 0, 7, { signal }))!.items[0]!;
  assert.deepEqual(provider.applyCompletion(["@fetch:"], 0, 7, typed, "@fetch:"), { lines: ["@fetch:"], cursorLine: 0, cursorCol: 7 });
  await settle();
  assert.equal(selects, 1);
  assert.equal(f.dialogs.titles.filter((title) => title === "Fetch URL").length, 0);
  // Binding goes stale while the dialog is open: the answer is ignored, nothing is attached.
  const pending = provider;
  await f.session.reload();
  release("release-notes");
  await settle();
  assert.doesNotMatch(widget(f)?.join("\n") ?? "", /skill release-notes/);
  // The stale provider can no longer launch anything.
  const after = selects;
  assert.deepEqual(pending.applyCompletion(["@"], 0, 1, skills, "@"), { lines: ["@"], cursorLine: 0, cursorCol: 1 });
  await settle();
  assert.equal(selects, after);
  assert.equal(fetches, 0, "no fetch transport use");
  assert.equal(f.offline.requests, 0, "no model submission");
  assert.equal(f.nativeFallbacks(), 0);
  assert.deepEqual(f.errors, []);
});

test("binding ID/file change without host abort: pending listing publishes nothing, stale items and dialogs attach nothing", { timeout: 15000 }, async (t) => {
  const f = await nativeFixture(t, true);
  (f.host.pi as { getCommands: unknown }).getCommands = () => [{ name: "skill:release-notes", source: "skill", sourceInfo: {} }] as never;
  const provider = f.provider()!;
  const signal = new AbortController().signal;
  const items = (await provider.getSuggestions(["@skill:"], 0, 7, { signal }))!;
  const fileItems = (await provider.getSuggestions(["@spaces"], 0, 7, { signal }))!;
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const complete = f.runtime.workspace.completeReadablePaths;
  f.runtime.workspace.completeReadablePaths = async (...args) => { await gate; return complete(...args); };
  const pending = provider.getSuggestions(["@src"], 0, 4, { signal });
  await settle();
  // Switch session identity only (no host signal abort).
  const manager = f.host.history.sessionManager as { getSessionId: () => string };
  const original = manager.getSessionId.bind(manager);
  manager.getSessionId = () => "another-session";
  release();
  assert.equal(await pending, null, "late listing is not published");
  assert.equal(await provider.getSuggestions(["@skill:"], 0, 7, { signal }), null);
  assert.deepEqual(provider.applyCompletion(["@skill:"], 0, 7, items.items[0]!, items.prefix), { lines: ["@skill:"], cursorLine: 0, cursorCol: 7 });
  assert.deepEqual(provider.applyCompletion(["@spaces"], 0, 7, fileItems.items[0]!, fileItems.prefix), { lines: ["@spaces"], cursorLine: 0, cursorCol: 7 });
  await settle();
  assert.equal(widget(f), undefined, "stale direct skill/file items attach nothing");
  manager.getSessionId = original;
  assert.equal(f.offline.requests, 0);
  assert.deepEqual(f.errors, []);
});

test("category chooser labels stay unique even when names collide with generated suffixes; the chosen row maps to the right item", { timeout: 15000 }, async (t) => {
  const f = await nativeFixture(t, true);
  (f.host.pi as { getCommands: unknown }).getCommands = () => ["foo", "foo", "foo (2)"].map((name) => ({ name: `skill:${name}`, source: "skill", sourceInfo: {} })) as never;
  const provider = f.provider()!;
  const signal = new AbortController().signal;
  let offered: string[] = [];
  f.dialogs.selects.push((_title, options) => { offered = options; return options[2]; });
  const row = (await provider.getSuggestions(["@"], 0, 1, { signal }))!.items.find((item) => item.label === "Skills")!;
  provider.applyCompletion(["@"], 0, 1, row, "@");
  await until(() => f.pastes.length === 1);
  assert.equal(new Set(offered).size, 3, `labels are distinct: ${JSON.stringify(offered)}`);
  assert.deepEqual(offered.slice(0, 2), ["foo", "foo (2)"]);
  assert.deepEqual(f.pastes, [" @[skill:foo (2)] "], "the third row inserts `foo (2)`, not the second `foo`");
  assert.deepEqual(f.errors, []);
});

test("stock editor Enter accepts a skill selection without submitting; unavailable selection is skipped with a notice", { timeout: 15000 }, async (t) => {
  const f = await nativeFixture(t, true);
  (f.host.pi as { getCommands: unknown }).getCommands = () => [{ name: "skill:release-notes", source: "skill", sourceInfo: {} }, { name: "skill:review", source: "skill", sourceInfo: {} }, { name: "deploy", source: "extension", sourceInfo: {} }] as never;
  const provider = f.provider()!;
  const suggestions = await provider.getSuggestions(["@skill:"], 0, 7, { signal: new AbortController().signal });
  assert.deepEqual(suggestions!.items.map((item) => item.label), ["release-notes", "review"]);
  const editor = stockEditor(provider);
  editor.setText("use ");
  for (const key of "@skill:rel") editor.handleInput(key);
  await new Promise((resolve) => setTimeout(resolve, 400));
  await settle();
  editor.handleInput("\r");
  await settle();
  assert.equal(editor.getText(), "use @[skill:release-notes] ");
  assert.equal(f.offline.requests, 0);
  assert.equal(widget(f), undefined, "no hidden side-list selection");
  // The fixture's service has no skill inventory port, so the skill is unavailable at send.
  await f.session.prompt(`${editor.getText()}please`);
  assert.equal(f.offline.requests, 1, "remaining prose is still sent");
  assert.ok(f.notifications.some((text) => /Skipped unavailable attachment: @\[skill:release-notes\]/.test(text)));
  assert.deepEqual(f.errors, []);
});

test("sparse root thread restriction is informational and cannot replace managed child choices", { timeout: 15000 }, async (t) => {
  const f = await nativeFixture(t, true);
  const provider = f.provider()!;
  f.runtime.transcripts.findVisibleThreads = async () => [{ agentId: "child", title: "Managed child", workspaceId: "workspace", status: "idle" }] as never;
  f.runtime.transcripts.threadRestriction = async () => "Native root history is unavailable for sparse live copies; managed child threads remain available.";
  const input = "@thread:";
  const suggestions = await provider.getSuggestions([input], 0, input.length, { signal: new AbortController().signal });
  const notice = suggestions!.items.find(item => item.label.includes("Native root history is unavailable"))!;
  assert.equal(notice.description, "unavailable");
  assert.deepEqual(provider.applyCompletion([input], 0, input.length, notice, suggestions!.prefix).lines, [input], "restriction row is nonselectable");
  const child = suggestions!.items.find(item => item.label === "Managed child")!;
  const picked = provider.applyCompletion([input], 0, input.length, child, suggestions!.prefix);
  assert.match(picked.lines[0]!, /@\[thread:Managed child\]/);
  assert.deepEqual(f.errors, []);
});

test("thread selection freezes a snapshot at selection; fetch denied when the Fetch gate is unavailable makes no request and attaches nothing", { timeout: 15000 }, async (t) => {
  const f = await nativeFixture(t, true);
  const provider = f.provider()!;
  const input = "@thread:Live";
  const suggestions = await provider.getSuggestions([input], 0, input.length, { signal: new AbortController().signal });
  assert.equal(suggestions!.items[0]!.label, "Live permitted thread");
  const applied = provider.applyCompletion([input], 0, input.length, suggestions!.items[0]!, suggestions!.prefix);
  assert.deepEqual(applied.lines, ["@[thread:Live permitted thread] "]);
  await new Promise((resolve) => setTimeout(resolve, 50));
  f.entries.push({ entryId: "a2", role: "assistant", completed: true, visible: true, blocks: [{ kind: "text", text: "source advanced later" }] });
  await new Promise((resolve) => setTimeout(resolve, 50));
  await f.session.prompt(`${applied.lines[0]}summarize`);
  assert.match(f.contexts[0]!, /visible source answer/);
  assert.doesNotMatch(f.contexts[0]!, /source advanced later/, "snapshot frozen at selection");
  f.dialogs.inputs.push("https://example.com/page");
  const fetch = await provider.getSuggestions(["@fetch:"], 0, 7, { signal: new AbortController().signal });
  provider.applyCompletion(["@fetch:"], 0, 7, fetch!.items[0]!, fetch!.prefix);
  await until(() => f.notifications.some((text) => /Fetch failed: .*Network access is not approved/.test(text)));
  assert.equal(widget(f), undefined, "nothing attached after a denied fetch");
  assert.deepEqual(f.pastes, [], "nothing inserted after a denied fetch");
  assert.deepEqual(f.errors, []);
});

test("queued follow-up carries its inline thread token; a cleared queue drops nothing hidden and a retry re-attaches by token only", { timeout: 15000 }, async (t) => {
  const f = await nativeFixture(t, true);
  f.offline.hold = true;
  const running = f.session.prompt("keep model busy");
  await until(() => f.offline.pending.length === 1);
  const token = await pickThread(f);
  await f.session.prompt(`${token} queued`, { streamingBehavior: "followUp" });
  const queued = f.session.getFollowUpMessages();
  assert.equal(queued.length, 1);
  assert.equal(sendIds(queued[0]!).length, 1);
  await f.session.prompt("second follow-up without picks", { streamingBehavior: "followUp" });
  assert.equal(sendIds(f.session.getFollowUpMessages()[1]!).length, 0, "no hidden selection joins a later send");
  assert.equal(f.session.clearQueue().followUp.length, 2);
  assert.equal(widget(f), undefined, "no hidden selection list");
  f.offline.releaseAll();
  await running;
  await until(() => f.session.isIdle);
  await f.session.prompt("retry without the token");
  assert.doesNotMatch(f.contexts.at(-1)!, /visible source answer/);
  await f.session.prompt(`${token} retry`);
  assert.equal(f.contexts.at(-1)!.split("visible source answer").length - 1, 1, "the still-bound token attaches its snapshot once");
  assert.ok(userTexts(f).every((text) => !text.includes("visible source answer")), "bodies never enter Pi history");
  assert.deepEqual(f.errors, []);
});

test("/attachment-remove no longer exists; deleting each token type removes it; tokens never cross a reload", { timeout: 15000 }, async (t) => {
  const f = await nativeFixture(t, true);
  assert.ok(!f.api.getCommands().some((command) => command.name === "attachment-remove"), "command is absent");
  const thread = await pickThread(f);
  const skill = await pickSkill(f);
  const file = await pickFile(f);
  assert.match(thread, /^@\[thread:/); assert.match(skill, /^@\[skill:/); assert.match(file, /^@\[src/);
  await f.session.prompt("deleted every token");
  assert.equal(f.manager.getEntries().filter((entry) => entry.type === "custom" && entry.customType === NATIVE_SEND_ENTRY_TYPE).length, 0, "no context, no manifest");
  assert.doesNotMatch(f.contexts.at(-1)!, /visible source answer|second\nthird/);
  await f.session.reload();
  await settle();
  await f.session.prompt(`after reload ${thread}`);
  assert.doesNotMatch(f.contexts.at(-1)!, /visible source answer/, "an unbound typed token is prose after reload");
  assert.match(userTexts(f).at(-1)!, /after reload @\[thread:/);
  assert.deepEqual(f.errors, []);
});

test("RPC/headless keeps the legacy text composer contract", { timeout: 15000 }, async (t) => {
  const f = await nativeFixture(t, true, false, "rpc");
  await f.session.prompt('@"src/file with spaces.ts":2-3');
  assert.equal(f.contexts[0]!.split("second\nthird").length - 1, 1);
});

async function pickFile(f: Awaited<ReturnType<typeof nativeFixture>>): Promise<string> {
  const provider = f.provider()!;
  const input = '@"src/file with spaces.ts"';
  const suggestions = await provider.getSuggestions([input], 0, input.length, { signal: new AbortController().signal });
  const result = provider.applyCompletion([input], 0, input.length, suggestions!.items[0]!, suggestions!.prefix);
  // Direct file picks are inline draft tokens; the caller includes them in its prompt text.
  return result.lines[0]!.trimEnd();
}
async function pickSkill(f: Awaited<ReturnType<typeof nativeFixture>>): Promise<string> {
  (f.host.pi as { getCommands: unknown }).getCommands = () => [{ name: "skill:release-notes", source: "skill", sourceInfo: {} }];
  const provider = f.provider()!;
  const suggestions = await provider.getSuggestions(["@skill:"], 0, 7, { signal: new AbortController().signal });
  return provider.applyCompletion(["@skill:"], 0, 7, suggestions!.items[0]!, suggestions!.prefix).lines[0]!.trimEnd();
}
async function pickThread(f: Awaited<ReturnType<typeof nativeFixture>>): Promise<string> {
  const provider = f.provider()!;
  const suggestions = await provider.getSuggestions(["@thread:Live"], 0, 12, { signal: new AbortController().signal });
  const token = provider.applyCompletion(["@thread:Live"], 0, 12, suggestions!.items[0]!, suggestions!.prefix).lines[0]!.trimEnd();
  await new Promise((resolve) => setTimeout(resolve, 30));
  return token;
}

test("skip notices map deduplicated manifest indices to the right selection labels", { timeout: 15000 }, async (t) => {
  const f = await nativeFixture(t, true);
  const token = await pickFile(f);
  await pickFile(f);
  const skill = await pickSkill(f);
  await f.session.prompt(`${token} and ${token}: duplicates and one unavailable ${skill}`);
  const notice = f.notifications.find((text) => /Skipped unavailable/.test(text));
  assert.match(notice!, /Skipped unavailable attachment: @\[skill:release-notes\]$/);
  assert.equal(f.contexts[0]!.split("first\nsecond").length - 1, 1, "duplicate reference attaches once");
  assert.match(f.contexts[0]!, /and @\[src\/file with spaces\.ts\] \(attached above\)/);
  assert.deepEqual(f.errors, []);
});

test("mixed valid and deleted sources: the actual context hook keeps the valid one on reconstruction", { timeout: 15000 }, async (t) => {
  const f = await nativeFixture(t, true);
  const token = await pickFile(f);
  const thread = await pickThread(f);
  await f.session.prompt(`${token} mixed sources ${thread}`);
  assert.match(f.contexts[0]!, /first\nsecond/);
  const manifest = f.manager.getEntries().find((entry) => entry.type === "custom" && entry.customType === NATIVE_SEND_ENTRY_TYPE);
  assert.equal((manifest as { data: { manifest: { skipUnavailable?: true } } }).data.manifest.skipUnavailable, true);
  f.feature.workspace.readAllowedFile = async () => { throw Object.assign(new Error("gone"), { code: "ENOENT" }); };
  const user = f.manager.getEntries().find((entry) => entry.type === "message" && entry.message.role === "user");
  assert.ok(user?.type === "message");
  const rebuilt = JSON.stringify(await f.session.extensionRunner.emitContext([user.message]));
  assert.match(rebuilt, /visible source answer/, "the valid thread survives");
  assert.match(rebuilt, /skipped: unavailable/);
  assert.doesNotMatch(rebuilt, /withheld|first\\nsecond/);
  assert.deepEqual(f.errors, []);
});

test("RPC sends stay strict: one deleted source withholds context instead of partially skipping", { timeout: 15000 }, async (t) => {
  const f = await nativeFixture(t, true, false, "rpc");
  await f.session.prompt('@"src/file with spaces.ts"');
  f.feature.workspace.readAllowedFile = async () => { throw Object.assign(new Error("gone"), { code: "ENOENT" }); };
  await f.session.prompt("again");
  assert.match(f.contexts.at(-1)!, /withheld/);
});

test("async chooser insertion is fenced: a send or newer draft invalidates it, even with identical/empty text", { timeout: 15000 }, async (t) => {
  const f = await nativeFixture(t, true);
  (f.host.pi as { getCommands: unknown }).getCommands = () => [{ name: "skill:release-notes", source: "skill", sourceInfo: {} }] as never;
  const provider = f.provider()!;
  const signal = new AbortController().signal;
  const open = async () => {
    let release!: (value: string | undefined) => void;
    const held = new Promise<string | undefined>((resolve) => { release = resolve; });
    let opened = false;
    (f.ui as { select: unknown }).select = async () => { opened = true; return held; };
    const row = (await provider.getSuggestions(["@"], 0, 1, { signal }))!.items.find((item) => item.label === "Skills")!;
    provider.applyCompletion(["@"], 0, 1, row, "@");
    await until(() => opened);
    return release;
  };
  // Sent meanwhile with identical (empty) editor text: no insertion.
  let release = await open();
  await f.session.prompt("sent while the chooser was open");
  release("release-notes");
  await settle();
  assert.deepEqual(f.pastes, []);
  // Newer draft text: no insertion, nothing overwritten.
  release = await open();
  f.setEditor("newer text");
  release("release-notes");
  await settle();
  assert.deepEqual(f.pastes, []);
  assert.equal(f.editor(), "newer text");
  // Unchanged draft: pasted at the caret with separating whitespace.
  release = await open();
  release("release-notes");
  await until(() => f.pastes.length === 1);
  assert.deepEqual(f.pastes, [" @[skill:release-notes] "]);
  assert.equal(f.editor(), "newer text @[skill:release-notes] ");
  assert.deepEqual(f.errors, []);
});

test("idle auth failure: the mirrored preflight restores the draft at once; restored token stays inert unless re-picked; deleting it attaches nothing", { timeout: 15000 }, async (t) => {
  const f = await nativeFixture(t, true);
  const thread = await pickThread(f);
  f.offline.models.hasConfiguredAuth = () => false;
  f.offline.models.checkAuth = async () => undefined;
  await f.session.prompt(`${thread} needs auth`);
  assert.equal(f.offline.requests, 0);
  assert.equal(f.editor(), `${thread} needs auth`, "raw draft restored once, no send marker");
  assert.equal(sendIds(f.editor()).length, 0);
  assert.ok(f.notifications.some((text) => /not sent.*restored to the editor/.test(text)));
  f.offline.models.hasConfiguredAuth = () => true;
  const recovered = f.editor();
  f.ui.setEditorText("");
  await f.session.prompt(recovered.replace(thread, ""));
  assert.doesNotMatch(f.contexts.at(-1)!, /visible source answer/, "a deleted token in a recovered draft attaches nothing");
  await f.session.reload();
  assert.equal(f.editor(), "", "nothing is restored twice after reload");
  assert.deepEqual(f.errors, []);
});

test("native resume replay warns once for an old prior-root snapshot and preserves the saved token", { timeout: 15000 }, async t => {
  const f = await nativeFixture(t, true, true);
  const token = await pickThread(f);
  await f.session.prompt(`Keep ${token} in the record`);
  assert.match(f.contexts[0]!, /visible source answer/u);
  const saved = userTexts(f)[0]!;
  assert.ok(saved.includes(token));
  await f.restart();
  assert.equal(userTexts(f)[0], saved);

  const transcripts = f.feature.options.transcripts;
  const requireReadable = transcripts.requireSnapshotReadable!;
  let outdated = false;
  transcripts.requireSnapshotReadable = async (receiver, snapshot) => {
    if (snapshot.sourceId === "source") throw new UnreadableThreadError(undefined, outdated ? "legacy-prior-root" : undefined);
    await requireReadable(receiver, snapshot);
  };
  const notices = () => f.notifications.filter(text => text.includes("@ → Threads"));
  await f.session.prompt("Replay an unavailable source");
  assert.match(f.contexts.at(-1)!, /skipped: unavailable/u);
  assert.doesNotMatch(f.contexts.at(-1)!, /visible source answer/u);
  assert.deepEqual(notices(), []);

  outdated = true;
  for (const prompt of ["Replay after resume", "Replay again"]) {
    await f.session.prompt(prompt);
    assert.ok(f.contexts.at(-1)!.includes(`${token} (skipped: unavailable)`));
    assert.doesNotMatch(f.contexts.at(-1)!, /visible source answer/u);
  }
  assert.equal(notices().length, 1);
  assert.match(notices()[0]!, /omitted.*recapture/u);
  assert.equal(userTexts(f)[0], saved, "model-only omission must not edit Pi's stored token");
  assert.deepEqual(f.errors, []);
});

test("missing model: draft restored once (appended after newer text), never duplicated; restart restores nothing again", { timeout: 15000 }, async (t) => {
  const f = await nativeFixture(t, true, true);
  const token = await pickFile(f);
  const model = f.session.model;
  (f.session.agent.state as { model?: unknown }).model = undefined;
  f.ui.setEditorText("typed meanwhile");
  await f.session.prompt(`${token} needs a model`);
  assert.equal(f.offline.requests, 0);
  assert.deepEqual(userTexts(f), [], "the rejected draft was not sent");
  assert.equal(f.editor(), `typed meanwhile\n${token} needs a model`, "appended after newer text, never replacing it");
  assert.equal(f.notifications.filter((text) => /not sent.*restored to the editor/.test(text)).length, 1);
  await new Promise((resolve) => setTimeout(resolve, 1300));
  assert.equal(f.editor(), `typed meanwhile\n${token} needs a model`, "no duplicate restore later");
  (f.session.agent.state as { model?: unknown }).model = model;
  f.ui.setEditorText("");
  // Pi buffers metadata until its first accepted user message creates the session file.
  const seed = "Start a normal conversation after restoring the model";
  const sessionId = f.manager.getSessionId();
  await f.session.prompt(seed);
  assert.equal(f.offline.requests, 1);
  await f.restart();
  assert.equal(f.manager.getSessionId(), sessionId);
  assert.deepEqual(userTexts(f), [seed]);
  const entries = f.manager.getEntries();
  const rejected = entries.find(entry => entry.type === "custom" && entry.customType === NATIVE_REJECTED_ENTRY_TYPE);
  assert.ok(rejected?.type === "custom");
  assert.ok(entries.some(entry => entry.type === "custom" && entry.customType === NATIVE_RESTORED_ENTRY_TYPE &&
    (entry.data as { ids?: string[] } | undefined)?.ids?.includes((rejected.data as { id: string }).id)));
  assert.equal(f.editor(), "", "restart does not restore an already-restored draft again");
  assert.deepEqual(f.errors, []);
});

test("slow successful auth preflight (> 1 s) is never restored", { timeout: 15000 }, async (t) => {
  const f = await nativeFixture(t, true);
  const token = await pickFile(f);
  f.offline.models.hasConfiguredAuth = () => false;
  f.offline.models.checkAuth = async () => { await new Promise((resolve) => setTimeout(resolve, 1300)); return { source: "test" } as never; };
  await f.session.prompt(`${token} slow but fine`);
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.equal(f.editor(), "");
  assert.equal(f.offline.requests, 1);
  assert.ok(!f.notifications.some((text) => /restored to the editor/.test(text)));
  assert.deepEqual(f.errors, []);
});

test("Fetch: field submit performs exactly one request, inserts a redacted editable token with no preview; body in situ only; no re-fetch; deletion removes it", { timeout: 15000 }, async (t) => {
  const { setNativeFetchTransportForTests } = await import("../../../extensions/context-attachments/native.ts");
  const f = await nativeFixture(t, true);
  (f.runtime as { native?: unknown }).native = { contextFetchAllowed: () => true };
  let requests = 0;
  setNativeFetchTransportForTests(f.runtime, {
    lookup: async () => [{ address: "93.184.216.34", family: 4 }],
    transport: async () => {
      requests++;
      return { status: 200, headers: { "content-type": "text/plain; charset=utf-8" }, remoteAddress: "93.184.216.34", close() {},
        body: (async function* () { yield new TextEncoder().encode(`PUBLIC PAGE BODY ${requests}`); })() };
    },
  });
  const selects = f.dialogs.titles.length;
  let release!: (value: string) => void;
  (f.ui as { input: unknown }).input = async (title: string) => { f.dialogs.titles.push(title); return new Promise((resolve) => { release = resolve; }); };
  const provider = f.provider()!;
  const fetchOnce = async (url: string) => {
    const fetch = await provider.getSuggestions(["@fetch:"], 0, 7, { signal: new AbortController().signal });
    provider.applyCompletion(["@fetch:"], 0, 7, fetch!.items[0]!, fetch!.prefix);
    await until(() => f.dialogs.titles.at(-1) === "Fetch URL" && !!release);
    await settle();
    assert.equal(requests, before, "no request before the field is submitted");
    const pasted = f.pastes.length;
    release(url);
    await until(() => f.pastes.length === pasted + 1);
    return f.pastes.at(-1)!.trim();
  };
  let before = 0;
  const first = await fetchOnce("https://docs.publicsite.org/page?token=secret#frag");
  assert.equal(requests, 1, "exactly one request");
  assert.equal(first, "@[fetch:https://docs.publicsite.org/page?[redacted\\]]");
  assert.deepEqual(f.dialogs.titles.slice(selects), ["Fetch URL"], "no preview/confirmation dialog");
  assert.equal(widget(f), undefined, "no hidden side-list attachment");
  f.ui.setEditorText("");
  release = undefined as never; before = 1;
  const second = await fetchOnce("https://docs.publicsite.org/page?token=other");
  assert.equal(second, "@[fetch:https://docs.publicsite.org/page?[redacted\\] (2)]", "re-fetch of an equivalent URL never retargets the earlier token");
  await f.session.prompt(`summarize ${first} then ${second}`);
  const context = f.contexts[0]!;
  assert.ok(context.indexOf("PUBLIC PAGE BODY 1") < context.indexOf(" then "), "body expanded in situ");
  assert.match(context, /PUBLIC PAGE BODY 2/);
  assert.doesNotMatch(context + JSON.stringify(f.manager.getEntries()), /secret|token=other|frag/, "query/fragment never exposed");
  await f.session.prompt(`again ${first}`);
  assert.equal(requests, 2, "no re-fetch on send or replay");
  await f.session.prompt("token deleted");
  assert.doesNotMatch(f.contexts.at(-1)!.split("token deleted")[1] ?? "", /PUBLIC PAGE BODY/);
  assert.ok(f.manager.getEntries().every((entry) => !JSON.stringify(entry).includes("PUBLIC PAGE BODY")));
  // A typed (unbound) fetch token is prose: no network.
  await f.session.prompt("@[fetch:https://docs.publicsite.org/other]");
  assert.equal(requests, 2);
  assert.deepEqual(f.errors, []);
});

test("Fetch: explicit off cannot be bypassed by approved shell networking; no request, nothing attached", { timeout: 15000 }, async (t) => {
  const { setNativeFetchTransportForTests } = await import("../../../extensions/context-attachments/native.ts");
  const f = await nativeFixture(t, true);
  (f.runtime as { native?: unknown }).native = { contextFetchAllowed: () => false };
  const policy = f.runtime.policy as unknown as { effective(id: string): Promise<Record<string, unknown>> };
  const effective = policy.effective.bind(policy);
  policy.effective = async (id: string) => ({ ...(await effective(id)), commandNetwork: "approved" });
  let requests = 0;
  setNativeFetchTransportForTests(f.runtime, {
    lookup: async () => { requests++; return [{ address: "93.184.216.34", family: 4 }]; },
    transport: async () => { requests++; throw new Error("unexpected request"); },
  });
  f.dialogs.inputs.push("https://docs.publicsite.org/page");
  const provider = f.provider()!;
  const fetch = await provider.getSuggestions(["@fetch:"], 0, 7, { signal: new AbortController().signal });
  provider.applyCompletion(["@fetch:"], 0, 7, fetch!.items[0]!, fetch!.prefix);
  await until(() => f.notifications.some((text) => /Fetch failed: .*PI_CONTEXT_FETCH=0/.test(text)));
  assert.equal(requests, 0);
  assert.equal(widget(f), undefined);
  assert.deepEqual(f.errors, []);
});

test("duplicate long thread titles bind distinct tokens without looping; failed captures keep a tombstone (token text never retargeted)", { timeout: 15000 }, async (t) => {
  const f = await nativeFixture(t, true);
  const provider = f.provider()!;
  const title = "T".repeat(400);
  f.runtime.transcripts.findVisibleThreads = async () => [{ agentId: "source", title, workspaceId: "workspace", status: "running" }] as never;
  const capture = f.runtime.attachments.captureThread.bind(f.runtime.attachments);
  let fail = true;
  (f.runtime.attachments as { captureThread: unknown }).captureThread = async (...args: Parameters<typeof capture>) => { if (fail) throw new Error("capture denied"); return capture(...args); };
  const pick = async () => {
    const s = await provider.getSuggestions(["@thread:T"], 0, 9, { signal: new AbortController().signal });
    return provider.applyCompletion(["@thread:T"], 0, 9, s!.items[0]!, s!.prefix).lines[0]!.trimEnd();
  };
  const first = await pick();
  await until(() => f.notifications.some((text) => /^Thread snapshot failed: capture denied/.test(text)));
  fail = false;
  const second = await pick();
  const third = await pick();
  assert.equal(new Set([first, second, third]).size, 3, "the failed token is tombstoned, not reused");
  assert.ok(first.length < 200);
  await f.session.prompt(`${first} only`);
  assert.doesNotMatch(f.contexts.at(-1)!, /visible source answer/, "a tombstoned token never resolves to a later capture");
  await f.session.prompt(`${second} ok`);
  assert.match(f.contexts.at(-1)!, /visible source answer/);
  assert.deepEqual(f.errors, []);
});

test("installed stock CustomEditor: chooser paste mid-draft keeps surrounding text, separates words, and token deletion removes the attachment", { timeout: 15000 }, async (t) => {
  const f = await nativeFixture(t, true);
  (f.host.pi as { getCommands: unknown }).getCommands = () => [{ name: "skill:release-notes", source: "skill", sourceInfo: {} }] as never;
  const editor = stockEditor(f.provider()!);
  f.attachEditor(editor);
  editor.setText("prefix@suffix ");
  for (let index = 0; index < "suffix ".length; index++) editor.handleInput("\x1b[D");
  await new Promise((resolve) => setTimeout(resolve, 400));
  await settle();
  const row = (await f.provider()!.getSuggestions(["prefix@"], 0, 7, { signal: new AbortController().signal }));
  assert.equal(row, null, "glued @ is prose");
  editor.setText("prefix  suffix ");
  for (let index = 0; index < "suffix ".length + 1; index++) editor.handleInput("\x1b[D");
  editor.handleInput("@");
  await new Promise((resolve) => setTimeout(resolve, 400));
  await settle();
  const listed = await f.provider()!.getSuggestions(["@"], 0, 1, { signal: new AbortController().signal });
  const skills = listed!.items.findIndex((item) => item.label === "Skills");
  for (let index = 0; index < skills; index++) editor.handleInput("\x1b[B");
  f.dialogs.selects.push((_title, options) => options[0]);
  editor.handleInput("\r");
  await settle(); await new Promise((resolve) => setTimeout(resolve, 50));
  assert.ok(editor.getText().includes("@[skill:"), JSON.stringify([editor.getText(), f.pastes, f.editor()]));
  const text = editor.getText();
  assert.match(text, /^prefix +@\[skill:release-notes\] +suffix $/);
  assert.equal(text.replace(/\s+/g, " "), "prefix @[skill:release-notes] suffix ");
  await f.session.prompt(text.replace("@[skill:release-notes]", ""));
  assert.equal(f.manager.getEntries().filter((entry) => entry.type === "custom" && entry.customType === NATIVE_SEND_ENTRY_TYPE).length, 0);
  assert.deepEqual(f.errors, []);
});

test("producer draft-editor port: live binding pastes an editable generated token; a sent draft or reload makes it inert", { timeout: 15000 }, async (t) => {
  const { findGeneratedDraftEditor } = await import("../../../core/pi/attachment-draft.ts");
  const f = await nativeFixture(t, true);
  const { map } = await f.queueMap().then(async (result) => { await f.runtime.attachments.removeDraftReference!(f.runtime.scope.agentId, result.queued.id); return result; });
  const ctx = f.host.context;
  const edit = findGeneratedDraftEditor(f.api, f.runtime, ctx)!;
  assert.ok(edit);
  assert.equal(edit({ kind: "generated", attachmentId: map.id }, "repository map"), true);
  assert.deepEqual(f.pastes, [" @[generated:repository map] "]);
  await f.session.prompt(f.editor() + "use it");
  assert.match(f.contexts.at(-1)!, /NATIVE-MAP-BODY/);
  assert.equal(edit({ kind: "generated", attachmentId: map.id }, "repository map"), false, "sent draft: inert");
  const later = findGeneratedDraftEditor(f.api, f.runtime, ctx)!;
  await f.session.reload();
  assert.equal(later({ kind: "generated", attachmentId: map.id }, "repository map"), false, "reload: inert");
  assert.equal(f.pastes.length, 1);
  assert.deepEqual(f.errors, []);
});

test("Fetch: pending inline token is pasted and repainted before any network/storage; typing keeps it; send waits; deletion bypasses; failure tombstones", { timeout: 15000 }, async (t) => {
  const { setNativeFetchTransportForTests } = await import("../../../extensions/context-attachments/native.ts");
  const f = await nativeFixture(t, true);
  (f.runtime as { native?: unknown }).native = { contextFetchAllowed: () => true };
  let requests = 0;
  let respond!: () => void;
  setNativeFetchTransportForTests(f.runtime, {
    lookup: async () => [{ address: "93.184.216.34", family: 4 }],
    transport: async () => {
      requests++;
      await new Promise<void>((resolve) => { respond = resolve; });
      return { status: 200, headers: { "content-type": "text/plain" }, remoteAddress: "93.184.216.34", close() {},
        body: (async function* () { yield new TextEncoder().encode(`PENDING BODY ${requests}`); })() };
    },
  });
  const attachments = f.runtime.attachments;
  const store = attachments.storeGenerated.bind(attachments);
  let releaseStore: (() => void) | undefined;
  (attachments as { storeGenerated: unknown }).storeGenerated = async (...args: Parameters<typeof store>) => {
    await new Promise<void>((resolve) => { releaseStore = resolve; });
    return store(...args);
  };
  const statuses: string[] = [];
  f.onStatus((key) => statuses.push(key));
  const provider = f.provider()!;
  const open = async (url: string) => {
    f.dialogs.inputs.push(url);
    const fetch = await provider.getSuggestions(["@fetch:"], 0, 7, { signal: new AbortController().signal });
    provider.applyCompletion(["@fetch:"], 0, 7, fetch!.items[0]!, fetch!.prefix);
  };
  f.ui.setEditorText("read ");
  await open("https://docs.publicsite.org/page?key=secret#frag");
  await until(() => f.pastes.length === 1);
  const token = f.pastes[0]!.trim();
  assert.equal(token, "@[fetch:https://docs.publicsite.org/page?[redacted\\]]");
  assert.ok(f.editor().includes(token), "visible before any response");
  assert.deepEqual(statuses, ["context-attachments:editor-redraw"], "repainted immediately");
  await until(() => requests === 1);
  // Ordinary typing while pending: no warning, token untouched.
  f.ui.setEditorText(`${f.editor()} and more words`);
  respond();
  await until(() => !!releaseStore);
  // Send with the token waits for the bounded pending reference before the model sees anything.
  const sent = f.session.prompt(f.editor());
  await settle();
  assert.equal(f.offline.requests, 0, "model waits for the pending fetch");
  releaseStore!();
  await sent;
  assert.match(f.contexts.at(-1)!, /PENDING BODY 1/);
  assert.doesNotMatch(f.contexts.at(-1)! + JSON.stringify(f.manager.getEntries()), /secret|frag/);
  assert.ok(!f.notifications.some((text) => /Fetch not attached|Fetch failed/.test(text)), JSON.stringify(f.notifications));
  assert.equal(f.pastes.length, 1, "editor never written on completion");
  assert.equal(requests, 1, "no re-fetch");

  // Deleting the pending token and sending needs no wait and attaches nothing.
  releaseStore = undefined;
  f.ui.setEditorText("");
  await open("https://docs.publicsite.org/second");
  await until(() => f.pastes.length === 2 && requests === 2);
  const second = f.pastes[1]!.trim();
  assert.equal(f.editor(), ` ${second} `, JSON.stringify(f.pastes));
  await f.session.prompt(f.editor().replace(second, "") + "no attachment");
  assert.doesNotMatch(f.contexts.at(-1)!.split("and more words").at(-1)!, /PENDING BODY/);
  respond();
  await until(() => !!releaseStore);
  releaseStore!();
  await settle();

  // Failure: token stays as inert prose, warning explains, no editor write, no repeat.
  (attachments as { storeGenerated: unknown }).storeGenerated = store;
  setNativeFetchTransportForTests(f.runtime, {
    lookup: async () => [{ address: "93.184.216.34", family: 4 }],
    transport: async () => { requests++; return { status: 500, headers: { "content-type": "text/plain" }, remoteAddress: "93.184.216.34", close() {}, body: (async function* () {})() }; },
  });
  f.ui.setEditorText("");
  await open("https://docs.publicsite.org/broken?q=hidden");
  await until(() => f.notifications.some((text) => /Fetch failed: HTTP 500.*plain text/.test(text)));
  const failed = f.pastes[2]!.trim();
  assert.equal(f.pastes.length, 3);
  assert.ok(f.editor().includes(failed), "draft left alone");
  await f.session.prompt(f.editor());
  assert.equal(requests, 3, "no repeat");
  assert.doesNotMatch(JSON.stringify(f.notifications) + f.contexts.at(-1)!, /hidden/);
  assert.deepEqual(f.errors, []);
});

test("Fetch: blocked URL, disabled gate, refused paste and stale session start no request and insert nothing", { timeout: 15000 }, async (t) => {
  const { setNativeFetchTransportForTests } = await import("../../../extensions/context-attachments/native.ts");
  const f = await nativeFixture(t, true);
  let allowed = true;
  (f.runtime as { native?: unknown }).native = { contextFetchAllowed: () => allowed };
  let requests = 0;
  setNativeFetchTransportForTests(f.runtime, {
    lookup: async () => { requests++; return [{ address: "93.184.216.34", family: 4 }]; },
    transport: async () => { requests++; throw new Error("unexpected"); },
  });
  const provider = f.provider()!;
  const open = async () => {
    const fetch = await provider.getSuggestions(["@fetch:"], 0, 7, { signal: new AbortController().signal });
    provider.applyCompletion(["@fetch:"], 0, 7, fetch!.items[0]!, fetch!.prefix);
  };
  f.dialogs.inputs.push("https://localhost/x?k=secret");
  await open();
  await until(() => f.notifications.some((text) => /Fetch failed: Only public host names/.test(text)));
  allowed = false;
  f.dialogs.inputs.push("https://docs.publicsite.org/page");
  await open();
  await until(() => f.notifications.some((text) => /Fetch failed: .*PI_CONTEXT_FETCH=0/.test(text)));
  allowed = true;
  f.attachEditor({ getText: () => "keep", insertTextAtCursor() {} });
  f.dialogs.inputs.push("https://docs.publicsite.org/refused");
  await open();
  await until(() => f.notifications.some((text) => /editor did not accept/.test(text)));
  f.attachEditor(undefined);
  // Draft really changed while the field was open: fail closed.
  let release!: (value: string) => void;
  (f.ui as { input: unknown }).input = async () => new Promise((resolve) => { release = resolve; });
  await open();
  await until(() => !!release);
  await settle();
  f.ui.setEditorText("other draft");
  release("https://docs.publicsite.org/stale");
  await until(() => f.notifications.some((text) => /Fetch not attached: the draft changed/.test(text)));
  assert.equal(requests, 0);
  assert.deepEqual(f.pastes, [" @[fetch:https://docs.publicsite.org/refused] "], "only the refused paste attempt");
  assert.doesNotMatch(JSON.stringify(f.notifications), /secret/);
  assert.deepEqual(f.errors, []);
});

test("Fetch: a medium Unicode page (over the default 64k-token store maximum) is truncated to fit, token visible in the stock editor, body model-only", { timeout: 15000 }, async (t) => {
  const { setNativeFetchTransportForTests } = await import("../../../extensions/context-attachments/native.ts");
  const f = await nativeFixture(t, true);
  (f.runtime as { native?: unknown }).native = { contextFetchAllowed: () => true };
  // ~150 KB of multi-byte text: well within Fetch's 1 MiB/200k-char limit, above the real store maximum.
  const lines = Array.from({ length: 6000 }, (_, index) => `line ${index} é漢😀 ünïcødé`);
  const body = `HEAD_MARK\n${lines.join("\n")}\nTAIL_MARK_9f2`;
  assert.ok(Buffer.byteLength(body) > 100_000 && body.length < 200_000);
  setNativeFetchTransportForTests(f.runtime, {
    lookup: async () => [{ address: "93.184.216.34", family: 4 }],
    transport: async () => ({ status: 200, headers: { "content-type": "text/plain; charset=utf-8" }, remoteAddress: "93.184.216.34", close() {},
      body: (async function* () { yield new TextEncoder().encode(body); })() }),
  });
  const editor = stockEditor(f.provider()!);
  f.attachEditor(editor);
  editor.setText("read ");
  f.dialogs.inputs.push("https://docs.publicsite.org/big?key=secret");
  const provider = f.provider()!;
  const fetch = await provider.getSuggestions(["@fetch:"], 0, 7, { signal: new AbortController().signal });
  provider.applyCompletion(["@fetch:"], 0, 7, fetch!.items[0]!, fetch!.prefix);
  await until(() => f.pastes.length === 1 || f.notifications.some((text) => /Fetch failed/.test(text)));
  assert.deepEqual(f.notifications.filter((text) => /failed/.test(text)), []);
  const token = f.pastes[0]!.trim();
  assert.equal(token, "@[fetch:https://docs.publicsite.org/big?[redacted\\]]", "exact URL token; truncation is stated in the attached body");
  assert.ok(editor.getText().includes(token), "token visible in the live draft");
  assert.doesNotMatch(editor.getText(), /HEAD_MARK/);
  await f.session.prompt(editor.getText());
  const context = f.contexts.at(-1)!;
  assert.ok(context.includes("HEAD_MARK"), "body delivered to the model");
  assert.ok(/truncated/i.test(context), "explicit truncation");
  assert.ok(!/TAIL_MARK_9f2|secret/.test(context), "bounded; no query leak");
  assert.ok(Buffer.byteLength(context) < 200_000, "bounded context");
  assert.ok(!context.includes("\uFFFD"), "no split code points");
  assert.ok(f.manager.getEntries().every((entry) => !JSON.stringify(entry).includes("HEAD_MARK")), "body never in canonical history");
  assert.deepEqual(f.errors, []);
});

test("Fetch: async token paste via Pi's bracketed pasteToEditor repaints the stock draft before any keystroke; stale/refused pastes do not repaint", { timeout: 15000 }, async (t) => {
  const { setNativeFetchTransportForTests } = await import("../../../extensions/context-attachments/native.ts");
  const f = await nativeFixture(t, true);
  (f.runtime as { native?: unknown }).native = { contextFetchAllowed: () => true };
  setNativeFetchTransportForTests(f.runtime, {
    lookup: async () => [{ address: "93.184.216.34", family: 4 }],
    transport: async () => ({ status: 200, headers: { "content-type": "text/plain" }, remoteAddress: "93.184.216.34", close() {},
      body: (async function* () { yield new TextEncoder().encode("PAGE BODY"); })() }),
  });
  // Viewport model: the terminal only shows what the last requested render produced.
  let viewport: string[] = [];
  let editor!: CustomEditor;
  const tui = { requestRender() { viewport = editor.render(80); }, terminal: { rows: 40, columns: 80 } };
  const color = (text: string) => text;
  editor = new CustomEditor(tui as unknown as Constructor[0],
    { borderColor: color, selectList: { selectedPrefix: color, selectedText: color, description: color, scrollInfo: color, noMatch: color } },
    { matches: () => false } as unknown as Constructor[2]);
  editor.setAutocompleteProvider(f.provider()!);
  // Exactly Pi 1.6 InteractiveMode: pasteToEditor -> editor.handleInput(bracketed paste), no render request;
  // setStatus -> setExtensionStatus -> ui.requestRender().
  const statuses: [string, string | undefined][] = [];
  let throwOnStatus = false;
  const piPaste = { getText: () => editor.getText(), insertTextAtCursor: (text: string) => editor.handleInput(`\x1b[200~${text}\x1b[201~`) };
  f.attachEditor(piPaste);
  f.onStatus((key, text) => { statuses.push([key, text]); if (throwOnStatus) throw new Error("render boom"); tui.requestRender(); });
  editor.setText("read ");
  tui.requestRender();
  const widgetsBefore = new Map(f.widgets);
  const provider = f.provider()!;
  const open = async () => {
    const fetch = await provider.getSuggestions(["@fetch:"], 0, 7, { signal: new AbortController().signal });
    provider.applyCompletion(["@fetch:"], 0, 7, fetch!.items[0]!, fetch!.prefix);
  };
  f.dialogs.inputs.push("https://docs.publicsite.org/page");
  await open();
  await until(() => f.pastes.length === 1);
  const token = f.pastes[0]!.trim();
  assert.ok(editor.getText().includes(token), "token in the stock editor buffer");

  assert.ok(viewport.join("\n").includes(token), "token in the last rendered draft without further keyboard input");
  assert.deepEqual(statuses, [["context-attachments:editor-redraw", undefined]], "one invisible status clear, nothing shown");
  assert.deepEqual(new Map(f.widgets), widgetsBefore, "no widget changed");
  assert.equal(f.offline.requests, 0, "no prompt sent");

  // A storage send after insertion (user typed meanwhile) keeps the token and still attaches.
  statuses.length = 0;
  const store = f.runtime.attachments.storeGenerated.bind(f.runtime.attachments);
  (f.runtime.attachments as { storeGenerated: unknown }).storeGenerated = async (...args: Parameters<typeof store>) => { editor.setText(`${editor.getText()}typed `); return store(...args); };
  f.dialogs.inputs.push("https://docs.publicsite.org/other");
  await open();
  await until(() => f.pastes.length === 2 && editor.getText().endsWith("typed "));
  await settle();
  assert.ok(editor.getText().includes(f.pastes[1]!.trim()), "typing during storage keeps the token");
  assert.ok(!f.notifications.some((text) => /Fetch not attached/.test(text)));
  assert.deepEqual(statuses, [["context-attachments:editor-redraw", undefined]], "single repaint at insert");
  (f.runtime.attachments as { storeGenerated: unknown }).storeGenerated = store;

  // Refused paste -> no repaint.
  statuses.length = 0;
  await settle();
  f.attachEditor({ getText: () => "keep", insertTextAtCursor() {} });
  f.dialogs.inputs.push("https://docs.publicsite.org/refused");
  await open();
  await until(() => f.notifications.some((text) => /editor did not accept/.test(text)));
  assert.deepEqual(statuses, [], "no repaint for a refused paste");

  // Repaint hook throws: insertion still succeeds and the token stays bound.
  f.attachEditor(piPaste);
  editor.setText("again ");
  throwOnStatus = true;
  const before = f.pastes.length;
  f.dialogs.inputs.push("https://docs.publicsite.org/third");
  await open();
  await until(() => f.pastes.length === before + 1);
  await settle();
  const third = f.pastes.at(-1)!.trim();
  assert.ok(editor.getText().includes(third));
  assert.equal(statuses.length, 1);
  assert.ok(!f.notifications.some((text) => /render boom|Fetch failed/.test(text)));
  await f.session.prompt(editor.getText());
  assert.match(f.contexts.at(-1)!, /PAGE BODY/, "token remains a valid attachment");
  assert.deepEqual(f.errors, []);
});

test("Fetch: an editor that silently ignores the paste reports an error; empty URL reports; no whole-draft rewrite", { timeout: 15000 }, async (t) => {
  const { setNativeFetchTransportForTests } = await import("../../../extensions/context-attachments/native.ts");
  const f = await nativeFixture(t, true);
  (f.runtime as { native?: unknown }).native = { contextFetchAllowed: () => true };
  let requests = 0;
  setNativeFetchTransportForTests(f.runtime, {
    lookup: async () => [{ address: "93.184.216.34", family: 4 }],
    transport: async () => { requests++; return { status: 200, headers: { "content-type": "text/plain" }, remoteAddress: "93.184.216.34", close() {},
      body: (async function* () { yield new TextEncoder().encode("REFUSED BODY"); })() }; },
  });
  const provider = f.provider()!;
  const open = async () => {
    const fetch = await provider.getSuggestions(["@fetch:"], 0, 7, { signal: new AbortController().signal });
    provider.applyCompletion(["@fetch:"], 0, 7, fetch!.items[0]!, fetch!.prefix);
  };
  f.dialogs.inputs.push("   ");
  await open();
  await until(() => f.notifications.some((text) => /no URL entered/.test(text)));
  assert.equal(requests, 0);
  let rewrites = 0;
  await settle();
  // Editor refuses the paste (no-op), as an unfocused/replaced stock editor may.
  let draft = "keep me";
  f.attachEditor({ getText: () => draft, insertTextAtCursor() {} });
  const setText = f.ui.setEditorText;
  (f.ui as { setEditorText: unknown }).setEditorText = (text: string) => { rewrites++; setText(text); };
  f.dialogs.inputs.push("https://docs.publicsite.org/page");
  await open();
  await until(() => f.notifications.some((text) => /editor did not accept/.test(text)));
  assert.equal(draft, "keep me");
  assert.equal(rewrites, 0);
  // Refused paste: no request was started; manually retyping the exact token later attaches nothing.
  assert.equal(requests, 0);
  f.attachEditor(undefined);
  await f.session.prompt("later @[fetch:https://docs.publicsite.org/page]");
  assert.match(f.contexts.at(-1)!, /later @\[fetch:https:\/\/docs.publicsite.org\/page\]/);
  assert.doesNotMatch(f.contexts.at(-1)!, /REFUSED BODY/);
  assert.equal(requests, 0);
  assert.deepEqual(f.errors, []);
});

test("Threads chooser: a refused paste reports, starts no capture and leaves a tombstone; skills report too", { timeout: 15000 }, async (t) => {
  const f = await nativeFixture(t, true);
  (f.host.pi as { getCommands: unknown }).getCommands = () => [{ name: "skill:release-notes", source: "skill", sourceInfo: {} }] as never;
  const provider = f.provider()!;
  let captures = 0;
  const capture = f.runtime.attachments.captureThread.bind(f.runtime.attachments);
  f.runtime.attachments.captureThread = async (...args) => { captures++; return capture(...args); };
  const draft = "keep me";
  f.attachEditor({ getText: () => draft, insertTextAtCursor() {} });
  for (const [label, flow] of [["Threads", "Thread"], ["Skills", "Skill"]] as const) {
    f.dialogs.selects.push((_title, options) => options[0]);
    const row = (await provider.getSuggestions(["@"], 0, 1, { signal: new AbortController().signal }))!.items.find((item) => item.label === label)!;
    provider.applyCompletion(["@"], 0, 1, row, "@");
    await until(() => f.notifications.some((text) => text.startsWith(`${flow} failed:`) && /did not accept/.test(text)));
  }
  assert.equal(captures, 0, "no snapshot is captured for a token that never reached the draft");
  assert.equal(draft, "keep me");
  f.attachEditor(undefined);
  assert.deepEqual(f.errors, []);
});

test("visible candidates survive a newer request starting or aborting; selection still applies", { timeout: 15000 }, async (t) => {
  const f = await nativeFixture(t, true);
  (f.host.pi as { getCommands: unknown }).getCommands = () => [{ name: "skill:release-notes", source: "skill", sourceInfo: {} }] as never;
  const provider = f.provider()!;
  const shown = (await provider.getSuggestions(["@skill:"], 0, 7, { signal: new AbortController().signal }))!;
  const aborted = new AbortController();
  const newer = provider.getSuggestions(["@skill:r"], 0, 8, { signal: aborted.signal });
  aborted.abort();
  await newer; // may or may not publish; either way the shown list stays valid
  // Many abandoned requests do not evict the visible list either.
  for (let index = 0; index < 20; index++) {
    const controller = new AbortController(); controller.abort();
    await provider.getSuggestions(["@skill:"], 0, 7, { signal: controller.signal });
  }
  const applied = provider.applyCompletion(["@skill:"], 0, 7, shown.items[0]!, shown.prefix);
  assert.deepEqual(applied.lines, ["@[skill:release-notes] "]);
  assert.deepEqual(f.errors, []);
});

test("refused producer generated insertion tombstones the token and starts no capture", { timeout: 15000 }, async (t) => {
  const { findGeneratedDraftEditor } = await import("../../../extensions/../core/pi/attachment-draft.ts");
  const f = await nativeFixture(t, true);
  const { map } = await f.queueMap().then(async (result) => { await f.runtime.attachments.removeDraftReference!(f.runtime.scope.agentId, result.queued.id); return result; });
  let draft = "keep";
  f.attachEditor({ getText: () => draft, insertTextAtCursor() {} });
  const edit = findGeneratedDraftEditor(f.api, f.runtime, f.host.context)!;
  assert.equal(edit({ kind: "generated", attachmentId: map.id }, "repository map"), false);
  for (const removed of ["attach-generated", "attachment-refresh", "attachment-rejected"]) assert.equal(f.session.extensionRunner.getCommand(removed), undefined, removed);
  assert.equal(draft, "keep");
  // The exact token later typed by hand is a tombstone (never retargeted), so nothing is attached.
  f.attachEditor(undefined);
  await f.session.prompt("later @[generated:repository map]");
  assert.doesNotMatch(f.contexts.at(-1)!, /NATIVE-MAP-BODY/);
  draft = "";
  assert.deepEqual(f.errors, []);
});

test("visible list survives a newer request that fails after many earlier lists (old global clear invalidated it)", { timeout: 15000 }, async (t) => {
  const f = await nativeFixture(t, true);
  const names = Array.from({ length: 40 }, (_, index) => `skill-${index}`);
  (f.host.pi as { getCommands: unknown }).getCommands = () => names.map((name) => ({ name: `skill:${name}`, source: "skill", sourceInfo: {} })) as never;
  const provider = f.provider()!;
  let shown!: NonNullable<Awaited<ReturnType<typeof provider.getSuggestions>>>;
  for (let index = 0; index < 14; index++) shown = (await provider.getSuggestions(["@skill:"], 0, 7, { signal: new AbortController().signal }))!;
  f.runtime.workspace.completeReadablePaths = async () => { throw new Error("search unavailable"); };
  assert.equal(await provider.getSuggestions(["@zz/q"], 0, 5, { signal: new AbortController().signal }), null);
  assert.deepEqual(provider.applyCompletion(["@skill:"], 0, 7, shown.items[3]!, shown.prefix).lines, ["@[skill:skill-3] "]);
  assert.deepEqual(f.errors, []);
});

test("scoped and attachment suggestions start in parallel; a binding switch during the request publishes nothing", { timeout: 15000 }, async (t) => {
  const { withScopedAutocomplete } = await import("../../../core/pi/scoped-autocomplete.ts");
  let releasePort!: () => void;
  const portGate = new Promise<void>((resolve) => { releasePort = resolve; });
  let portStarted = false;
  const base = { async getSuggestions() { throw new Error("no fallback"); }, applyCompletion() { throw new Error("no fallback"); } } as unknown as AttachmentAutocompleteProvider;
  const stock = withScopedAutocomplete(base, {
    async getSuggestions() { portStarted = true; await portGate; return { prefix: "@sr", items: [{ value: "h", label: "@sr-handle" }] }; },
    applyCompletion: (lines, cursorLine, cursorCol) => ({ lines, cursorLine, cursorCol }),
  });
  const f = await nativeFixture(t, true, false, "tui", stock);
  const provider = f.provider()!;
  let workspaceStarted = false;
  let releaseWorkspace!: () => void;
  const workspaceGate = new Promise<void>((resolve) => { releaseWorkspace = resolve; });
  f.runtime.workspace.completeReadablePaths = async () => { workspaceStarted = true; await workspaceGate; return []; };
  const pending = provider.getSuggestions(["@sr"], 0, 3, { signal: new AbortController().signal });
  await until(() => portStarted && workspaceStarted);
  // Switch the session binding while both are in flight.
  const manager = f.host.history.sessionManager as { getSessionId: () => string };
  const original = manager.getSessionId.bind(manager);
  manager.getSessionId = () => "another-session";
  releasePort(); releaseWorkspace();
  assert.equal(await pending, null);
  manager.getSessionId = original;
  assert.deepEqual(f.errors, []);
});

test("widget refresh is coalesced per keystroke burst and stops after teardown", { timeout: 15000 }, async (t) => {
  const f = await nativeFixture(t, true);
  const composer = (f.runtime.attachments);
  let calls = 0, inFlight = 0, maxInFlight = 0;
  let release!: () => void;
  let gate = new Promise<void>((resolve) => { release = resolve; });
  const drafts = composer.draftReferences!.bind(composer);
  composer.draftReferences = async (...args) => { calls++; inFlight++; maxInFlight = Math.max(maxInFlight, inFlight); try { await gate; return await drafts(...args); } finally { inFlight--; } };
  f.fireInput();
  await until(() => calls === 1);
  for (let index = 0; index < 10; index++) { f.fireInput(); await new Promise((resolve) => setTimeout(resolve, 2)); }
  gate = Promise.resolve();
  release();
  await until(() => calls === 2);
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(calls, 2, "one in flight plus one trailing refresh");
  assert.equal(maxInFlight, 1);
  await f.session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
  f.fireInput();
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(calls, 2, "no refresh after teardown");
});
