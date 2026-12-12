import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate } from "node:timers/promises";
import { CustomEditor } from "@earendil-works/pi-coding-agent";
import type { AttachmentAutocompleteProvider } from "../../../extensions/context-attachments/composer.ts";
import { sendIds } from "../../../extensions/context-attachments/composer.ts";
import { formatInlineReference, parseInlineReferences } from "../../../extensions/context-attachments/inline.ts";
import { NATIVE_SEND_ENTRY_TYPE } from "../../../extensions/context-attachments/native.ts";
import { parseTrigger } from "../../../extensions/context-attachments/picker.ts";
import { until } from "../../core/runner-fixtures.ts";
import { nativeFixture } from "./native-fixtures.ts";

type Constructor = ConstructorParameters<typeof CustomEditor>;
type Fixture = Awaited<ReturnType<typeof nativeFixture>>;
function stockEditor(provider: AttachmentAutocompleteProvider) {
  const color = (text: string) => text;
  const editor = new CustomEditor({ requestRender() {}, terminal: { rows: 40, columns: 80 } } as unknown as Constructor[0],
    { borderColor: color, selectList: { selectedPrefix: color, selectedText: color, description: color, scrollInfo: color, noMatch: color } },
    { matches: () => false } as unknown as Constructor[2]);
  editor.setAutocompleteProvider(provider);
  return editor;
}
const settle = async () => { for (let index = 0; index < 6; index++) await setImmediate(); };
const debounce = async () => { await new Promise((resolve) => setTimeout(resolve, 400)); await settle(); };
const type = (editor: CustomEditor, text: string) => { for (const key of text) editor.handleInput(key); };
const userTexts = (f: Fixture) => f.manager.getEntries().flatMap((entry) => entry.type === "message" && entry.message.role === "user"
  ? [typeof entry.message.content === "string" ? entry.message.content : entry.message.content.map((part) => part.type === "text" ? part.text : "").join("")] : []);
const BODY = "first\nsecond\nthird";
const HELLO = { file: { workspaceId: "workspace", rootId: "root", path: "hello.py" }, display: "hello.py", directory: false };

/** Fixture whose cwd preview offers `hello.py` and whose search also finds it. */
async function helloFixture(t: Parameters<typeof nativeFixture>[0]) {
  const f = await nativeFixture(t, true);
  f.runtime.workspace.previewReadableFiles = async () => [HELLO];
  const complete = f.runtime.workspace.completeReadablePaths;
  f.runtime.workspace.completeReadablePaths = async (agent, query, limit, options) =>
    "hello.py".includes(query) ? [HELLO] : complete(agent, query, limit, options);
  return f;
}

test("inline token format/parse: spaces, ], backslash, colon-digit names, folders, ranges; control chars and malformed stay prose", () => {
  assert.equal(formatInlineReference("hello.py", false), "@[hello.py]");
  assert.equal(formatInlineReference("src/a b].ts", false, { startLine: 2, endLine: 7 }), "@[src/a b\\].ts:2-7]");
  assert.equal(formatInlineReference("docs/", true), "@[docs/]");
  assert.equal(formatInlineReference("x:12", false), "@[x\\:12]");
  assert.equal(formatInlineReference("bad\nname", false), undefined);
  for (const [path, directory, range] of [["src/a b].ts", false, { startLine: 3 }], ["x:12", false, undefined], ["c\\d", false, undefined], ["docs", true, undefined]] as const) {
    const token = formatInlineReference(path, directory, range)!;
    const [parsed] = parseInlineReferences(`see ${token} now`);
    assert.deepEqual({ path: parsed!.path, directory: parsed!.directory, range: parsed!.range }, { path, directory, range }, token);
  }
  assert.deepEqual(parseInlineReferences("a@[b] \\@[c] @[] @[x:0] @[open"), [], "not at a boundary, escaped, empty, invalid range, unclosed");
  assert.equal(parseTrigger("see @[hel"), undefined, "typing inside a bracket token never triggers");
  assert.equal(parseTrigger("@[hello.py]x"), undefined);
  assert.deepEqual(parseTrigger("@file:hel"), { prefix: "@file:hel", category: "file", query: "hel", scoped: true });
});

test("bare @ Enter on a preview file and typed @hello Tab both insert a visible @[hello.py] in the middle of the stock draft", { timeout: 15000 }, async (t) => {
  const f = await helloFixture(t);
  const editor = stockEditor(f.provider()!);
  editor.setText("look at  please");
  for (let index = 0; index < " please".length; index++) editor.handleInput("\x1b[D");
  editor.handleInput("@");
  await debounce();
  editor.handleInput("\r");
  await settle();
  assert.equal(editor.getText(), "look at @[hello.py] please", "Enter on the first bare-@ row");
  assert.equal(f.offline.requests, 0, "Enter in the menu never submits");
  editor.setText("and ");
  type(editor, "@hello");
  await debounce();
  editor.handleInput("\t");
  await settle();
  assert.equal(editor.getText(), "and @[hello.py] ");
  assert.equal(f.widgets.get("context-attachments"), undefined, "no side list for inline picks");
  assert.equal(f.nativeFallbacks(), 0);
  assert.deepEqual(f.errors, []);
});

test("send expands confirmed inline references model-only in situ; deleting the token attaches nothing; plain @hello.py stays prose; explicit typed bracket resolves only to one scoped match", { timeout: 15000 }, async (t) => {
  const f = await nativeFixture(t, true);
  const provider = f.provider()!;
  const signal = new AbortController().signal;
  const input = '@"src/file with spaces.ts"';
  const suggestions = await provider.getSuggestions([input], 0, input.length, { signal });
  const token = provider.applyCompletion([input], 0, input.length, suggestions!.items[0]!, suggestions!.prefix).lines[0]!.trimEnd();
  assert.equal(token, "@[src/file with spaces.ts]");
  await f.session.prompt(`before ${token} after`);
  const context = f.contexts.at(-1)!;
  assert.ok(context.indexOf("before") < context.indexOf(BODY) && context.indexOf(BODY) < context.indexOf("after"), "in situ");
  assert.match(userTexts(f).at(-1)!, /^before @\[src\/file with spaces\.ts\] after\n\n\[context-attachments send:/);
  const manifest = f.manager.getEntries().filter((entry) => entry.type === "custom" && entry.customType === NATIVE_SEND_ENTRY_TYPE).at(-1) as { data: { manifest: { visibleParts: unknown[] } } };
  assert.deepEqual(manifest.data.manifest.visibleParts, ["before ", { referenceIndex: 0, inline: token }, " after"]);
  // Exact model text: prose and blank lines around the expansion are preserved verbatim.
  await f.session.prompt(`a\n\n\n${token}\n\n  z  `);
  const exact = f.contexts.at(-1)!;
  assert.ok(exact.includes("a\n\n\n\n") && exact.includes("\n\n\n  z  "), "no global newline collapse or trim of prose");

  // Pick again, then delete the token before sending: no body, no manifest.
  provider.applyCompletion([input], 0, input.length, (await provider.getSuggestions([input], 0, input.length, { signal }))!.items[0]!, input);
  const manifests = () => f.manager.getEntries().filter((entry) => entry.type === "custom" && entry.customType === NATIVE_SEND_ENTRY_TYPE).length;
  const before = manifests();
  await f.session.prompt("token deleted");
  // Historical replay of the earlier message may re-read its file; the new message adds nothing.
  assert.doesNotMatch(f.contexts.at(-1)!.split("token deleted")[1] ?? "", /second|\[context attachment /);
  assert.equal(sendIds(userTexts(f).at(-1)!).length, 0);
  assert.equal(manifests(), before, "no manifest for the token-free message");

  // Plain typed/pasted mention is prose.
  await f.session.prompt('plain @"src/file with spaces.ts" text');
  assert.equal(sendIds(userTexts(f).at(-1)!).length, 0);

  // Explicit bracket syntax typed deliberately: exactly one scoped readable match attaches.
  await f.session.prompt("typed @[src/file with spaces.ts:2-3] here");
  assert.equal(f.contexts.at(-1)!.split("typed ").at(-1)!.split("second\nthird").length - 1, 1);
  await f.session.prompt("missing @[nope/none.ts] here");
  assert.ok(f.notifications.some((text) => /Not attached .*@\[nope\/none\.ts\]/.test(text)));
  assert.equal(sendIds(userTexts(f).at(-1)!).length, 0, "unresolvable bracket stays prose");
  // Invalid explicit paths stay prose and never reach the workspace; the prompt is not rejected.
  const lookups: unknown[] = [];
  const original = f.runtime.workspace.completeReadablePaths;
  f.runtime.workspace.completeReadablePaths = async (...args) => { lookups.push(args); return original(...args); };
  await f.session.prompt("bad @[../x.ts] @[/etc/passwd] @[a\\\\b] ok");
  assert.equal(lookups.length, 0);
  assert.match(userTexts(f).at(-1)!, /^bad @\[\.\.\/x\.ts\]/);
  await f.session.prompt("dup @[nope/none.ts] @[nope/none.ts]");
  assert.equal(lookups.length, 1, "repeated exact lookups deduplicated per send");
  assert.equal((lookups[0] as [unknown, unknown, number, { match: string }])[3].match, "exact");
  f.runtime.workspace.completeReadablePaths = original;
  assert.equal(f.nativeFallbacks(), 0);
  assert.deepEqual(f.errors, []);
});

test("duplicate inline references dedupe to one body; large file is truncated with a marker model-only; unavailable source is skipped visibly", { timeout: 15000 }, async (t) => {
  const f = await nativeFixture(t, true);
  f.feature.flags.text = `${"x".repeat(200 * 1024)}\nTAIL-MARKER\n`;
  await f.session.prompt("@[src/file with spaces.ts] vs @[src/file with spaces.ts]");
  const context = f.contexts.at(-1)!;
  assert.match(context, /; truncated\]/);
  assert.doesNotMatch(context, /TAIL-MARKER/);
  assert.match(context, /\(attached above\)/);
  assert.equal(context.split("[context attachment ").length - 1, 1, "one body");
  assert.equal(userTexts(f).at(-1)!.split("\n\n[context-attachments send:")[0], "@[src/file with spaces.ts] vs @[src/file with spaces.ts]", "canonical text is exactly the tokens; status stays model-only");
  assert.doesNotMatch(context, /@\[src\/file with spaces\.ts\] \(truncated/, "token replaced by the envelope, not repeated with status");
  assert.ok(userTexts(f).every((text) => !text.includes("xxxx")));
  f.feature.flags.fileAllowed = false;
  f.feature.workspace.readAllowedFile = async () => { throw Object.assign(new Error("gone"), { code: "ENOENT" }); };
  const user = f.manager.getEntries().filter((entry) => entry.type === "message" && entry.message.role === "user").at(-1);
  assert.ok(user?.type === "message");
  const rebuilt = JSON.stringify(await f.session.extensionRunner.emitContext([user.message]));
  assert.match(rebuilt, /skipped: unavailable/);
  assert.doesNotMatch(rebuilt, /xxxx/);
  assert.deepEqual(f.errors, []);
});

test("confirmed inline identity is bound: a new copy makes it unavailable (never retargeted); a same-path pick from another root fails visibly (no hidden pick)", { timeout: 15000 }, async (t) => {
  const f = await helloFixture(t);
  let legacy = 0;
  const scan = f.runtime.workspace.currentWorkingCopy.bind(f.runtime.workspace);
  f.runtime.workspace.currentWorkingCopy = async (id) => { legacy++; return scan(id); };
  const provider = f.provider()!;
  const signal = new AbortController().signal;
  const bare = await provider.getSuggestions(["@"], 0, 1, { signal });
  provider.applyCompletion(["@"], 0, 1, bare!.items[0]!, "@");
  await settle();
  assert.equal(legacy, 0, "confirmation uses the metadata-only copy ID, never a revision scan");
  assert.ok(f.feature.calls.copyIds > 0);
  f.runtime.workspace.currentWorkingCopy = scan;
  // Same readable path in another root: no inline retarget, list fallback instead.
  f.runtime.workspace.previewReadableFiles = async () => [{ ...HELLO, file: { ...HELLO.file, rootId: "other" } }];
  const other = await provider.getSuggestions(["@"], 0, 1, { signal });
  assert.deepEqual(provider.applyCompletion(["@"], 0, 1, other!.items[0]!, "@").lines, ["@"], "conflicting identity keeps the trigger: no hidden pick");
  assert.ok(f.notifications.some((text) => /cannot be attached as an editable reference/.test(text)), "fails visibly");
  assert.equal(f.widgets.get("context-attachments"), undefined);
  // Working copy switch after confirmation: the bound copy is stale, so it is skipped.
  f.feature.flags.copyId = "replacement-copy";
  await f.session.prompt("check @[hello.py]");
  assert.doesNotMatch(f.contexts.at(-1)!, new RegExp(BODY.replace(/\n/g, "\\n")));
  assert.match(f.contexts.at(-1)!, /skipped: unavailable|withheld/);
  assert.deepEqual(f.errors, []);
});

test("restored draft: deleting an inline reference drops it (no resurrection); kept reference still attaches", { timeout: 15000 }, async (t) => {
  const f = await nativeFixture(t, true);
  f.offline.models.hasConfiguredAuth = () => false;
  f.offline.models.checkAuth = async () => undefined;
  await f.session.prompt("a @[src/file with spaces.ts] b");
  assert.equal(f.editor(), "a @[src/file with spaces.ts] b", "raw draft restored by the mirrored preflight");
  f.offline.models.hasConfiguredAuth = () => true;
  const restored = f.editor();
  assert.match(restored, /^a @\[src\/file with spaces\.ts\] b/);
  await f.session.prompt(restored.replace("@[src/file with spaces.ts] ", ""));
  assert.doesNotMatch(f.contexts.at(-1)!, /second/);
  assert.equal(sendIds(userTexts(f).at(-1)!).length, 0, "no reference left: plain prose");
  f.ui.setEditorText("");
  f.offline.models.hasConfiguredAuth = () => false;
  await f.session.prompt("c @[src/file with spaces.ts] d");
  assert.equal(f.editor(), "c @[src/file with spaces.ts] d", "raw draft restored by the mirrored preflight");
  f.offline.models.hasConfiguredAuth = () => true;
  await f.session.prompt(f.editor().replace(" d", " edited"));
  assert.equal(f.contexts.at(-1)!.split(BODY).length - 1, 1);
  assert.match(userTexts(f).at(-1)!, /^c @\[src\/file with spaces\.ts\] edited/);
  // Authored status-looking prose and trailing whitespace survive restore byte-for-byte; an
  // escaped token is prose and drops its reference.
  f.ui.setEditorText("");
  f.offline.models.hasConfiguredAuth = () => false;
  await f.session.prompt("e @[src/file with spaces.ts] (truncated: source limit) f");
  assert.equal(f.editor(), "e @[src/file with spaces.ts] (truncated: source limit) f", "raw draft restored by the mirrored preflight");
  f.offline.models.hasConfiguredAuth = () => true;
  const authored = `${f.editor()}  \n\n`;
  await f.session.prompt(authored);
  assert.equal(userTexts(f).at(-1)!.split("\n\n[context-attachments send:")[0], "e @[src/file with spaces.ts] (truncated: source limit) f  \n\n");
  assert.match(f.contexts.at(-1)!, /\]\n \(truncated: source limit\) f/, "authored suffix kept after the expansion");
  f.ui.setEditorText("");
  f.offline.models.hasConfiguredAuth = () => false;
  await f.session.prompt("g @[src/file with spaces.ts] h");
  assert.equal(f.editor(), "g @[src/file with spaces.ts] h", "raw draft restored by the mirrored preflight");
  f.offline.models.hasConfiguredAuth = () => true;
  await f.session.prompt(f.editor().replace("@[", "\\@["));
  assert.equal(sendIds(userTexts(f).at(-1)!).length, 0, "escaped token: plain prose");
  assert.doesNotMatch(f.contexts.at(-1)!.split("g \\@[").at(-1)!, /second/);
  assert.deepEqual(f.errors, []);
});

test("@fet keeps the Fetch row when workspace path search throws; a plain typed search still fails as before", { timeout: 15000 }, async (t) => {
  const f = await helloFixture(t);
  f.runtime.workspace.completeReadablePaths = async () => { throw new Error("workspace down"); };
  const provider = f.provider()!;
  const signal = new AbortController().signal;
  assert.deepEqual((await provider.getSuggestions(["@fet"], 0, 4, { signal }))!.items.map((item) => item.label), ["Fetch"]);
  assert.equal(await provider.getSuggestions(["@zzz"], 0, 4, { signal }), null, "plain search: existing no-suggestions handling");
  assert.equal(f.offline.requests, 0);
});

test("@fet proposes Fetch first; only confirming opens the URL field (no request); Files & Directories completes @file: scope", { timeout: 15000 }, async (t) => {
  const { setNativeFetchTransportForTests } = await import("../../../extensions/context-attachments/native.ts");
  const f = await helloFixture(t);
  let fetches = 0;
  setNativeFetchTransportForTests(f.runtime, { lookup: async () => { fetches++; throw new Error("no"); }, transport: async () => { fetches++; throw new Error("no"); } });
  const provider = f.provider()!;
  const signal = new AbortController().signal;
  assert.equal((await provider.getSuggestions(["@fet"], 0, 4, { signal }))!.items[0]!.label, "Fetch");
  assert.equal((await provider.getSuggestions(["@thr"], 0, 4, { signal }))!.items[0]!.label, "Threads");
  assert.equal((await provider.getSuggestions(["@sk"], 0, 3, { signal }))!.items[0]!.label, "Skills");
  assert.equal((await provider.getSuggestions(["@dir"], 0, 4, { signal }))!.items[0]!.label, "Files & Directories");
  const hel = (await provider.getSuggestions(["@hel"], 0, 4, { signal }))!.items.map((item) => item.label);
  assert.deepEqual(hel, ["hello.py"], "non-category prefixes keep scoped path matches only");
  const editor = stockEditor(provider);
  editor.setText("x ");
  type(editor, "@fet");
  await debounce();
  assert.equal(f.dialogs.titles.length, 0, "listing opens nothing");
  assert.equal(fetches, 0);
  editor.handleInput("\r");
  await until(() => f.dialogs.titles.at(-1) === "Fetch URL");
  await settle();
  assert.equal(editor.getText(), "x ");
  assert.equal(fetches, 0, "no request until a URL is submitted");
  assert.equal(f.offline.requests, 0);
  // Files & Directories: scoped namespace, then an ordinary inline pick.
  editor.setText("y ");
  type(editor, "@fil");
  await debounce();
  editor.handleInput("\t");
  await settle();
  assert.equal(editor.getText(), "y @file:");
  type(editor, "hel");
  await debounce();
  editor.handleInput("\t");
  await settle();
  assert.equal(editor.getText(), "y @[hello.py] ");
  assert.equal((await provider.getSuggestions(["@file:"], 0, 6, { signal }))?.items.some((item) => item.label === "Fetch") ?? false, false, "scoped search has no categories");
  assert.equal(f.nativeFallbacks(), 0);
  assert.deepEqual(f.errors, []);
});
