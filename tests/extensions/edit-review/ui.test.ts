import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { access, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createEditReviewController } from "../../../extensions/edit-review/index.ts";
import { textChanges } from "../../../core/workspace/diff.ts";
import { presentHunk, unifiedDiff, wordSegments } from "../../../extensions/edit-review/diff-presentation.ts";
import { externalDiffEditorArgs, externalSnippetEditorArgs, openExternalDiff, openExternalSnippet } from "../../../extensions/edit-review/editor.ts";
import { changeLabel, displayChangeLine, recoveryMessage, reviewConfirmation, ReviewPanel, safeText, ScopeConfirmation, showPanel, sourceLabels, uniqueOptionLabels } from "../../../extensions/edit-review/ui.ts";
import type { PanelAction } from "../../../extensions/edit-review/ui.ts";
import { changes, fixture, image, textChange } from "./fixture.ts";
import { piFixture } from "./pi-fixture.ts";

function withDiff(change: ReturnType<typeof textChange>, before: string, after: string) {
  const diff = textChanges(before, after, true);
  return { ...change, hunks: diff.map(({ hunk }) => hunk), displayContext: diff.map(({ displayContext }) => displayContext!) };
}

test("unified preview groups adjacent edits with snapshot context and preserves no-newline markers", () => {
  const change = withDiff(textChange("edit", "a file.txt"), "one\nkeep\nthree\nlast", "ONE\nkeep\nTHREE\nlast");
  assert.equal(unifiedDiff([change]), [
    "diff --git a/a file.txt b/a file.txt", "--- a/a file.txt\t", "+++ b/a file.txt\t", "@@ -1,4 +1,4 @@",
    "-one", "+ONE", " keep", "-three", "+THREE", " last", "\\ No newline at end of file", "",
  ].join("\n"));
  const gap = "a\nb\nc\nd\ne\nf\ng\n";
  assert.deepEqual(unifiedDiff([withDiff(change, `old\n${gap}old`, `new\n${gap}new`)]).match(/^@@.*@@$/gm),
    ["@@ -1,4 +1,4 @@", "@@ -6,4 +6,4 @@"]);
});

test("unified preview keeps Git spacing for ordinary paths and quotes ambiguous diff headers", () => {
  const edit = (path: string) => withDiff(textChange("edit", path), "old\n", "new\n");
  const headings = (path: string) => unifiedDiff([edit(path)]).split("\n").slice(0, 3);
  assert.deepEqual(headings("it's a file.txt"), [
    "diff --git a/it's a file.txt b/it's a file.txt", "--- a/it's a file.txt\t", "+++ b/it's a file.txt\t",
  ]);
  assert.deepEqual(headings("it's.txt"), ["diff --git a/it's.txt b/it's.txt", "--- a/it's.txt", "+++ b/it's.txt"]);
  assert.deepEqual(headings("x b/leaf.txt"), [
    'diff --git "a/x b/leaf.txt" "b/x b/leaf.txt"', "--- a/x b/leaf.txt\t", "+++ b/x b/leaf.txt\t",
  ]);
});

test("unified preview handles creation, deletion, binary, rename and quoted paths without object IDs", () => {
  const path = "ctrl\n\u001b名.txt";
  const add = withDiff({ ...textChange(), kind: "add", before: [image(path, null)], after: [image(path, "new")] }, "", "new");
  const del = withDiff({ ...add, kind: "delete", before: add.after, after: add.before }, "new", "");
  const text = unifiedDiff([add, del, ...changes().slice(1, 3)]);
  assert.ok(text.includes('--- /dev/null\n+++ "b/ctrl\\n\\033\\345\\220\\215.txt"\n@@ -0,0 +1 @@\n+new\n\\ No newline'));
  assert.match(text, /\+\+\+ \/dev\/null\n@@ -1 \+0,0 @@\n-new\n\\ No newline/);
  assert.match(text, /Binary files a\/data.bin and b\/data.bin differ/);
  assert.match(text, /similarity index 100%\nrename from old.txt\nrename to new.txt/);
  assert.doesNotMatch(text, /\x1b|\[x\]|^index |whole change/m);
});

test("unified preview shows empty files as mode-only and uses /dev/null for binary endpoints", () => {
  const path = "empty file";
  const add = { ...textChange(), kind: "add" as const, before: [image(path, null)], after: [image(path, "")], hunks: [] };
  const del = { ...add, kind: "delete" as const, before: add.after, after: add.before };
  const heading = `diff --git a/${path} b/${path}\n`;
  assert.equal(unifiedDiff([add, del]), `${heading}new file mode 100644\n${heading}deleted file mode 100644\n`);
  const binary = image(path, "\0data");
  assert.equal(unifiedDiff([{ ...add, binary: true, after: [binary] }, { ...del, binary: true, before: [binary] }]),
    `${heading}new file mode 100644\nBinary files /dev/null and b/${path} differ\n` +
    `${heading}deleted file mode 100644\nBinary files a/${path} and /dev/null differ\n`);
});

test("word highlights pair only reliable equal-sized replacement runs", () => {
  const mismatched = ["-old alpha", "-old beta", "+unrelated gamma", "+different delta"];
  assert.ok(mismatched.every((_, index) => wordSegments(mismatched, index).every(({ changed }) => !changed)));
  const unequal = ["-old alpha", "-old beta", "+new alpha"];
  assert.ok(unequal.every((_, index) => wordSegments(unequal, index).every(({ changed }) => !changed)));
  const reliable = ["-const alpha = 1;", "-const beta = 2;", "+const alpha = 3;", "+const beta = 4;"];
  assert.ok(wordSegments(reliable, 0).some(({ text, changed }) => text === "1;" && changed));
  assert.ok(wordSegments(reliable, 3).some(({ text, changed }) => text === "4;" && changed));
});

test("live panel emits raw red and green with a monochrome theme and keeps checkbox controls plain", async () => {
  const f = await panelFixture(); f.panel.dispose();
  const change = withDiff(textChange(), "the old value\n\x1b[2J\n", "the new value\n\x1b[2J\n");
  f.proposals.set("root", { ...f.proposals.get("root")!, changes: [change] });
  await f.controller.refresh();
  const done: PanelAction[] = [];
  const panel = new ReviewPanel({ controller: f.controller, agentId: "root", done: (action) => done.push(action), redraw() {}, height: () => 24,
    live: { liveChangeIds: new Set([change.id]), async editHunk() {} },
    theme: { fg: (_token, text) => text },
  });
  const rendered = panel.render(120).join("\n");
  assert.equal(panel.render(120)[0], "Edit review");
  assert.match(rendered, /↑↓ navigate/);
  assert.doesNotMatch(rendered, /j\/k/);
  panel.handleInput("k");
  assert.match(panel.render(120).join("\n"), /^> \[ \] a\.txt/m);
  panel.handleInput("j");
  assert.equal(panel.render(120)[1], "Keep[y] Reject[d] Edit[e] · Apply[enter] · ↑↓ navigate");
  assert.match(rendered, /^> \[ \] \x1b\[32m\+1\x1b\[39m \x1b\[31m-1\x1b\[39m$/m);
  assert.doesNotMatch(rendered, /@@/);
  assert.ok(rendered.includes("\x1b[31m-the \x1b[1mold\x1b[22m value\x1b[39m"));
  assert.ok(rendered.includes("\x1b[32m+the \x1b[1mnew\x1b[22m value\x1b[39m"));
  assert.doesNotMatch(rendered, /ARMED|selected|Space|\x1b\[2J/);
  assert.ok(rendered.includes("\\x1b[2J"));
  for (const key of ["\r", " ", "x", "a", "n", "Y", "D", "k", "j"]) panel.handleInput(key);
  assert.deepEqual(done, []);
  assert.deepEqual(f.controller.snapshot().selection, []);
  panel.handleInput("y");
  assert.match(panel.render(120).join("\n"), /^> \[K\] \x1b\[32m/m);
  panel.handleInput("d");
  assert.match(panel.render(120).join("\n"), /^> \[R\] \x1b\[32m/m);
  panel.handleInput("d");
  assert.match(panel.render(120).join("\n"), /^> \[ \] \x1b\[32m/m);
  panel.handleInput("\r");
  assert.deepEqual(done, []);
  panel.handleInput("d");
  panel.handleInput("\r");
  assert.deepEqual(done, [{ kind: "live-batch", keep: [], reject: [{ changeId: change.id, scope: { kind: "hunks", hunkIds: [change.hunks[0]!.id] } }] }]);
  panel.dispose();
});

test("the live panel keeps a dim top legend and only adds dividers between same-file hunks", async () => {
  const f = await panelFixture(); f.panel.dispose();
  const first = withDiff(textChange(), "one\nkeep\nthree\n", "ONE\nkeep\nTHREE\n");
  const second = withDiff(textChange("other", "b.txt"), "keep\nremove\n", "add\nkeep\n");
  f.proposals.set("root", { ...f.proposals.get("root")!, changes: [first, second] });
  await f.controller.refresh();
  const style = { fg: (_token: string, text: string) => `\x1b[90m${text}\x1b[39m` };
  const theme = new Proxy({} as typeof style, { get: (_target, key) => Reflect.get(style, key) });
  const panel = new ReviewPanel({ controller: f.controller, agentId: "root", done() {}, redraw() {}, height: () => 80,
    live: { liveChangeIds: new Set([first.id, second.id]), async editHunk() {} }, theme,
  });
  const rows = panel.render(80);
  assert.deepEqual(rows.slice(0, 4), ["Edit review", "\x1b[90mKeep[y] Reject[d] Edit[e] · Apply[enter] · ↑↓ navigate\x1b[39m",
    "\x1b[90mv diff · r refresh · q/Esc close\x1b[39m", ""]);
  assert.match(rows[4]!, /a\.txt$/);
  assert.equal(rows.filter((row) => /Keep\[y\]|Reject\[d\]|Edit\[e\]/.test(row)).length, 1);
  const dividers = rows.flatMap((row, index) => /^─+$/.test(row) ? [index] : []);
  assert.equal(dividers.length, 2);
  assert.ok(rows.includes("  [ ] \x1b[32m+1\x1b[39m \x1b[31m-0\x1b[39m"));
  assert.ok(rows.includes("  [ ] \x1b[32m+0\x1b[39m \x1b[31m-1\x1b[39m"));
  const divider = dividers[0]!;
  assert.equal(rows[divider - 1], "2 2 |  keep");
  assert.ok(rows.slice(0, divider).some((row) => /\x1b\[32m.*ONE/.test(row)));
  assert.match(rows[divider + 1]!, /\[ \] \x1b\[32m/);
  assert.ok(rows.findIndex((row) => row.includes("b.txt")) > divider);
  panel.handleInput("j");
  assert.match(panel.render(80)[divider + 1]!, /^> \[ \] \x1b\[32m/);
  const narrow = panel.render(12).map((row) => row.replace(/\x1b\[[0-9;]*m/g, ""));
  assert.ok(narrow.every((row) => row.length <= 12));
  assert.ok(narrow.some((row) => /^─+$/.test(row)));
  panel.dispose();
});

test("tiny live panel remains bounded and explicit focused decisions still work", async () => {
  const f = await panelFixture(); f.panel.dispose();
  const change = withDiff(textChange(), "the old value\n", "the new value\n");
  f.proposals.set("root", { ...f.proposals.get("root")!, changes: [change] });
  await f.controller.refresh();
  const done: PanelAction[] = [];
  const panel = new ReviewPanel({ controller: f.controller, agentId: "root", done: (action) => done.push(action), redraw() {}, height: () => 4,
    live: { liveChangeIds: new Set([change.id]), async editHunk() {} },
  });
  const rendered = panel.render(12);
  assert.equal(rendered.length, 4);
  assert.ok(rendered.every((line) => line.replace(/\x1b\[[0-9;]*m/g, "").length <= 12));
  assert.ok(rendered.some((line) => line.startsWith("> [ ]")));
  panel.handleInput("y");
  assert.deepEqual(done, []);
  panel.handleInput("\r");
  assert.deepEqual(done, [{ kind: "live-batch", keep: [{ changeId: change.id, scope: { kind: "hunks", hunkIds: [change.hunks[0]!.id] } }], reject: [] }]);
  panel.dispose();
});

test("a stale live panel clears pending decisions and can close safely", async (t) => {
  const f = await panelFixture(); f.panel.dispose();
  const done: PanelAction[] = [];
  const snapshot = f.controller.snapshot();
  let stale = false;
  t.mock.method(f.controller, "snapshot", () => ({ ...snapshot, stale }));
  const panel = new ReviewPanel({ controller: f.controller, agentId: "root", done: (action) => done.push(action), redraw() {}, height: () => 24,
    live: { liveChangeIds: new Set(["text"]), async editHunk() {} },
  });
  panel.handleInput("y");
  stale = true;
  panel.handleInput("\r");
  assert.equal(panel.render(120)[0], "Edit review | STALE - refresh required");
  assert.match(panel.render(120).join("\n"), /Snapshot changed; decisions cleared/);
  panel.handleInput("d");
  assert.match(panel.render(120).join("\n"), /Stale proposal: refresh before deciding/);
  stale = false;
  panel.handleInput("\r");
  assert.deepEqual(done, []);
  panel.handleInput("q");
  assert.deepEqual(done, ["close"]);
  panel.dispose();
});

test("the last marked scope wins when whole-file and hunk decisions overlap", async () => {
  const f = await panelFixture(); f.panel.dispose();
  const done: PanelAction[] = [];
  const panel = new ReviewPanel({ controller: f.controller, agentId: "root", done: (action) => done.push(action), redraw() {}, height: () => 24,
    live: { liveChangeIds: new Set(["text"]), async editHunk() {} },
  });
  for (const key of ["y", "k", "d", "j", "y"]) panel.handleInput(key);
  const narrowed = panel.render(120).join("\n");
  assert.match(narrowed, /^> \[K\] \x1b\[32m/m);
  assert.doesNotMatch(narrowed, /\[R\]/);
  for (const key of ["k", "d", "\r"]) panel.handleInput(key);
  assert.deepEqual(done, [{ kind: "live-batch", keep: [], reject: [{ changeId: "text", scope: { kind: "whole" } }] }]);
  panel.dispose();
});

test("Pi colors patch rows after wrapping and grouped edits still select independently", async () => {
  const f = await panelFixture();
  f.panel.dispose();
  const change = withDiff(textChange(), "one\nkeep\nthree\n", "ONE\nkeep\nTHREE\n");
  f.proposals.set("root", { ...f.proposals.get("root")!, changes: [change] });
  await f.controller.refresh();
  const palette = { toolDiffAdded: 32, toolDiffRemoved: 31, toolDiffContext: 37 };
  const panel = new ReviewPanel({ controller: f.controller, agentId: "root", done() {}, redraw() {}, height: () => 24,
    theme: { fg: (color, row) => `\u001b[${color in palette ? palette[color as keyof typeof palette] : 90}m${row}\u001b[39m` },
  });
  const rows = panel.render(100);
  assert.deepEqual(rows.slice(0, 5), ["Edit review | staged proposals", "selected 0/1",
    "\x1b[90mSpace toggle a/n all/none r refresh v diff\x1b[39m", "\x1b[90mEnter accept d discard q close · ↑↓ navigate\x1b[39m", ""]);
  assert.match(rows[5]!, /a\.txt$/);
  assert.ok(rows.includes("  1 | \u001b[32m+ONE\u001b[39m"));
  assert.ok(rows.includes("1   | \u001b[31m-one\u001b[39m"));
  assert.ok(rows.includes("2 2 | \u001b[37m keep\u001b[39m"));
  assert.ok(rows.includes("3   | \u001b[31m-three\u001b[39m"));
  assert.ok(rows.includes("  3 | \u001b[32m+THREE\u001b[39m"));
  const plain = rows.join("\n").replace(/\x1b\[\d+m/g, "");
  assert.doesNotMatch(plain, /diff --git|@@/);
  assert.doesNotMatch(plain, /^--- |^\+\+\+ /m);
  assert.match(unifiedDiff([change]), /^diff --git /);
  const sgr = /\x1b\[\d+m/g;
  for (const row of panel.render(1)) {
    assert.ok(row.replace(sgr, "").length <= 1);
    if (row.includes("\x1b")) assert.ok(row.endsWith("\x1b[39m"));
  }
  panel.handleInput("j"); panel.handleInput(" ");
  assert.deepEqual(f.controller.snapshot().selection, [{ changeId: change.id, scope: { kind: "hunks", hunkIds: [change.hunks[0]!.id] } }]);
  panel.dispose();
});

test("insert and delete gutters use broker positions and skip no-newline markers", () => {
  const change = withDiff(textChange(), "keep\nremove", "add\nkeep\n");
  const [insert, remove] = change.hunks;
  assert.ok(insert && remove);
  const rows = (hunk: typeof insert) => {
    const { lines, numbers } = presentHunk(change, hunk);
    return lines.map((line, index) => [line, numbers[index]]);
  };
  assert.deepEqual(rows(insert), [["+add", { new: 1 }], [" keep", { old: 1, new: 2 }]]);
  assert.deepEqual(rows(remove), [[" keep", { old: 1, new: 2 }], ["-remove", { old: 2 }], ["\\ No newline at end of file", {}]]);
});

test("wrapped patch rows reserve gutter space without repeating line numbers", async () => {
  const f = await panelFixture(); f.panel.dispose();
  const change = withDiff(textChange(), "old text that wraps\n", "new text that wraps\n");
  f.proposals.set("root", { ...f.proposals.get("root")!, changes: [change] });
  await f.controller.refresh();
  const panel = new ReviewPanel({ controller: f.controller, agentId: "root", done() {}, redraw() {}, height: () => 80 });
  const rows = panel.render(14);
  const first = rows.indexOf("1   | -old tex");
  assert.ok(first >= 0);
  assert.equal(rows[first + 1], "      t that w");
  assert.ok(rows.every((row) => row.replace(/\x1b\[\d+m/g, "").length <= 14));
  assert.ok(panel.render(10).includes("-old text "));
  panel.dispose();
});

test("Vim receives only the plain unified diff, not origins or selection UI", async () => {
  const f = await panelFixture();
  f.panel.dispose();
  const pi = piFixture();
  pi.panelScripts.push([" ", "v", "q"]);
  const previews: string[] = [];
  const result = await showPanel(pi.ctx, f.controller, "root", undefined, { text: "child-agent" }, async (_tui, text, _signal, restored) => {
    previews.push(text);
    restored?.();
    return true;
  });
  assert.equal(result, "close");
  assert.deepEqual(previews, [unifiedDiff(f.controller.snapshot().proposal.changes)]);
  assert.match(previews[0]!, /^diff --git a\/a\.txt b\/a\.txt\n--- a\/a\.txt\n\+\+\+ b\/a\.txt/m);
  assert.doesNotMatch(previews[0]!, /\x1b|\[x\]|whole change|Subagent/);
});

async function panelFixture() {
  const f = fixture();
  const controller = createEditReviewController(f.runtime);
  await controller.refresh();
  const done: PanelAction[] = [];
  const panel = new ReviewPanel({ controller, agentId: "root", done: (action) => done.push(action), redraw() {}, height: () => 24 });
  return { ...f, controller, panel, done };
}

test("review panel: whole/hunk toggles, partial scope, binary/rename whole selection, all/none", async () => {
  const f = await panelFixture();
  f.panel.handleInput(" "); // whole text
  f.panel.handleInput("j"); f.panel.handleInput(" "); // omit first hunk
  assert.deepEqual(f.controller.snapshot().selection, [{ changeId: "text", scope: { kind: "hunks", hunkIds: ["text-h2"] } }]);
  assert.ok(f.panel.render(120).join("\n").includes("[~]"));
  f.panel.handleInput("j"); f.panel.handleInput("j"); f.panel.handleInput(" "); // binary
  f.panel.handleInput("j"); f.panel.handleInput(" "); // rename
  assert.deepEqual(f.controller.snapshot().selection.slice(1), [
    { changeId: "binary", scope: { kind: "whole" } }, { changeId: "rename", scope: { kind: "whole" } },
  ]);
  assert.match(changeLabel(f.controller.snapshot().proposal.changes[2]!), /old.txt.*new.txt/);
  f.panel.handleInput("n"); assert.equal(f.controller.snapshot().selection.length, 0);
  f.panel.handleInput("a"); assert.equal(f.controller.snapshot().selection.length, 5);
  f.panel.dispose();
});

test("review panel uses concise paths while keeping meaningful file details and exact exports", async () => {
  const f = await panelFixture();
  const added = withDiff({ ...textChange("added", "two_sum.py"), kind: "add",
    before: [image("two_sum.py", null, "project")], after: [image("two_sum.py", "new", "project")] }, "", "new");
  const deleted = withDiff({ ...textChange("deleted", "gone.py"), kind: "delete",
    before: [image("gone.py", "old")], after: [image("gone.py", null)] }, "old", "");
  const executableImage = { ...image("run.sh", "run", "project"), version: {
    kind: "file" as const, mode: 0o755, sha256: "hash:run", sizeBytes: 3,
  } };
  const executable = { ...textChange("executable", "run.sh"), kind: "add" as const,
    before: [image("run.sh", null, "project")], after: [executableImage], hunks: [] };
  const [binary, rename] = changes().slice(1, 3);
  const modified = textChange("modified", "ordinary.py");
  f.proposals.set("root", { ...f.proposals.get("root")!, changes: [added, modified, deleted, binary!, rename!, executable] });
  await f.controller.refresh();
  f.panel.dispose();
  const panel = new ReviewPanel({ controller: f.controller, agentId: "root", done() {}, redraw() {}, height: () => 80 });

  const display = panel.render(140).join("\n");
  assert.match(display, /> \[ \] two_sum\.py · New file/m);
  assert.match(display, /ordinary\.py/m);
  assert.match(display, /gone\.py · Deleted file/m);
  assert.match(display, /data\.bin · Binary change/m);
  assert.match(display, /old\.txt → new\.txt · Renamed file/m);
  assert.match(display, /run\.sh · New executable file/m);
  assert.doesNotMatch(display, /whole change|A project:|M main:|"two_sum\.py"/);
  assert.doesNotMatch(display, /^--- |^\+\+\+ |^(?:new|deleted) file mode 100644$/m);
  assert.match(display, /^new file mode 100755$/m);
  assert.match(display, /^Binary files a\/data\.bin and b\/data\.bin differ$/m);
  assert.match(display, /^rename from old\.txt$/m);
  const exported = unifiedDiff([added, deleted]);
  assert.match(exported, /^--- \/dev\/null\n\+\+\+ b\/two_sum\.py/m);
  assert.match(exported, /^deleted file mode 100644$/m);
  panel.dispose();
});

test("review panel adds root and source disambiguation only for colliding paths", async () => {
  const f = await panelFixture(); f.panel.dispose();
  const rooted = (id: string, rootId: string) => ({ ...textChange(id, "same.py"),
    before: [image("same.py", "old", rootId)], after: [image("same.py", "new", rootId)],
  });
  const main = rooted("main", "main");
  const subagent = rooted("subagent", "main");
  const otherRoot = rooted("other-root", "project");
  f.proposals.set("root", { ...f.proposals.get("root")!, changes: [main, subagent, otherRoot] });
  await f.controller.refresh();
  const panel = new ReviewPanel({ controller: f.controller, agentId: "root", origins: {
    main: "root", subagent: "child-agent", "other-root": "root",
  }, done() {}, redraw() {}, height: () => 24 });
  const display = panel.render(140).join("\n");
  assert.match(display, /main:same\.py · This chat/);
  assert.match(display, /main:same\.py · Subagent 1/);
  assert.match(display, /project:same\.py/);
  assert.doesNotMatch(display, /project:same\.py · This chat/);
  panel.dispose();
});

test("large scope confirmation frames and scrolls all file literals, defaulting to No", () => {
  const files = Array.from({ length: 23 }, (_, index) => `M main:"file-${String(index + 1).padStart(2, "0")}.ts"`);
  const results: boolean[] = [];
  const colors: string[] = [];
  const theme = { fg(token: string, text: string) { colors.push(token); return `<${token}>${text}</${token}>`; } } as never;
  const dialog = new ScopeConfirmation({ title: "Keep selected changes", content: files.join("\n"), done: (yes) => results.push(yes), theme });
  const initialRows = dialog.render(80, 10);
  const initial = initialRows.join("\n");
  assert.equal(initialRows[0], `<border>${"─".repeat(80)}</border>`);
  assert.equal(initialRows.at(-1), `<border>${"─".repeat(80)}</border>`);
  assert.match(initial, /\[No\].*Yes/);
  assert.match(initial, /↑↓ scroll.*\[No\].*Yes.*Tab/);
  assert.match(initial, /f\/b page.*Enter confirm.*Esc cancel/);
  assert.ok(initialRows.indexOf("") < initialRows.findIndex((line) => line.startsWith("<dim>")), "footer has a blank spacer");
  assert.ok(colors.includes("border") && colors.includes("dim"));
  let allPages = "";
  for (let page = 0; page < 12; page++) {
    allPages += dialog.render(80, 10).join("\n");
    dialog.handleInput("f", 10);
  }
  allPages += dialog.render(80, 10).join("\n");
  for (const file of files) assert.ok(allPages.includes(file), `missing scrolled scope entry ${file}`);
  dialog.handleInput("\r", 10);
  assert.deepEqual(results, [false]);

  for (const rows of [1, 2, 3, 4, 5, 6, 7, 8]) {
    const compact = new ScopeConfirmation({ title: "Keep selected changes", content: files.join("\n"), done() {}, theme });
    const lines = compact.render(12, rows);
    assert.ok(lines.length <= rows, `rendered ${lines.length} rows in a ${rows}-row terminal`);
    if (rows >= 4) {
      assert.equal(lines[0], `<border>${"─".repeat(12)}</border>`);
      assert.equal(lines.at(-1), `<border>${"─".repeat(12)}</border>`);
    }
    assert.ok(lines.some((line) => line.includes("M main")), `scope is not visible at ${rows} rows`);
    if (rows >= 6) {
      assert.ok(lines.some((line) => line.includes("Tab")), `tab control is hidden at ${rows} rows`);
      assert.ok(lines.some((line) => /f\/?b|f-b/.test(line)), `paging control is hidden at ${rows} rows`);
    }
    if (rows >= 8) assert.ok(lines.some((line) => line.includes("Enter")), `confirm control is hidden at ${rows} rows`);
  }

  const narrow = new ScopeConfirmation({ title: "Keep selected changes", content: files.join("\n"), done() {}, theme });
  let narrowPages = "";
  for (let page = 0; page < 200 && !narrowPages.includes(files.at(-1)!); page++) {
    const visible = narrow.render(12, 8).filter((line) => !line.startsWith("<border>") && !line.startsWith("<dim>") && line !== "");
    narrowPages += visible.join("");
    narrow.handleInput("f", 8);
  }
  for (const file of files) assert.ok(narrowPages.includes(file), `missing narrow-terminal scope entry ${file}`);

  const confirmed: boolean[] = [];
  const yes = new ScopeConfirmation({ title: "Keep selected changes", content: files.join("\n"), done: (value) => confirmed.push(value) });
  yes.handleInput("\t", 10);
  yes.handleInput("\r", 10);
  assert.deepEqual(confirmed, [true]);
});

test("review menu options only suffix collisions and keep option values unique", () => {
  const entries = [{ label: "M main:\"same.txt\"" }, { label: "M main:\"same.txt\"" }, { label: "A main:\"other.txt\"" }];
  const options = uniqueOptionLabels(entries, ({ label }) => label);
  assert.deepEqual(options.map(({ option }) => option), [
    'M main:"same.txt" [1]', 'M main:"same.txt" [2]', 'A main:"other.txt"',
  ]);
  assert.equal(new Set(options.map(({ option }) => option)).size, options.length);
});

test("live-root confirmation separates already-applied root changes from staged descendant edits", async () => {
  const f = fixture();
  const controller = createEditReviewController(f.runtime);
  const raw = await controller.scope();
  const changes = raw.proposal.changes.slice(0, 2);
  const scope = { ...raw, proposal: { ...raw.proposal, changes }, origins: {
    [changes[0]!.id]: raw.proposal.agentId,
    [changes[1]!.id]: "child-agent",
  }, liveRoot: true };
  const labels = sourceLabels(changes, scope.origins, raw.proposal.agentId);
  const text = reviewConfirmation(scope, changes.map(({ id }) => ({ changeId: id, scope: { kind: "whole" as const } })),
    "reject", labels, new Set());
  assert.match(text, /Roll back these selected live files and preserve later saves/);
  assert.match(text, /Reject these staged edits/);
  assert.match(text, /\[live\]/);
  assert.match(text, /\[staged\]/);
});

test("source labels are stable and human-readable across panel and unified diff lines", () => {
  const first = textChange("first", "same.txt");
  const second = textChange("second", "same.txt");
  const origins = { first: "opaque-a", second: "opaque-b" };
  const labels = sourceLabels([first, second], origins, "root-id");
  assert.equal(displayChangeLine(first, first.id, origins, labels, new Set(["M main:\"same.txt\""])),
    "M main:\"same.txt\" · Subagent 1");
  assert.equal(displayChangeLine(second, second.id, origins, labels, new Set(["M main:\"same.txt\""])),
    "M main:\"same.txt\" · Subagent 2");
  assert.doesNotMatch(displayChangeLine(first, first.id, origins, labels), /opaque-[ab]|root-id/);
});

const editorAvailable = (editor: "vim" | "nvim") =>
  spawnSync("/usr/bin/env", ["which", editor], { stdio: "ignore" }).status === 0;
test("Vim external preview colors actual added and removed patch lines", { skip: !editorAvailable("vim") }, async () => {
  const cwd = await mkdtemp(join(tmpdir(), "pi-review-highlight-"));
  try {
    const file = join(cwd, "proposal.diff");
    await writeFile(file, unifiedDiff([withDiff(textChange(), "old\n", "new\n")]));
    const result = spawnSync("vim", [...externalDiffEditorArgs("vim"), "-es", "-V1",
      "-c", 'let removed = synIDtrans(synID(5, 2, 1)) | let added = synIDtrans(synID(6, 2, 1))',
      "-c", 'if getline(5) !=# "-old" || getline(6) !=# "+new" | cquit | endif',
      "-c", 'if synIDattr(removed, "fg", "cterm") !=# "1" || synIDattr(added, "fg", "cterm") !=# "2" | cquit | endif',
      "-c", 'if synIDattr(removed, "fg#", "gui") !=? "#ef5350" || synIDattr(added, "fg#", "gui") !=? "#4caf50" | cquit | endif',
      "-c", "qa!", "--", file,
    ], { cwd, env: { PATH: process.env.PATH, TERM: "xterm-256color" }, encoding: "utf8", timeout: 5000 });
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stderr);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});
const externalEditorAvailable = editorAvailable("vim") || editorAvailable("nvim");
test("Vim snippet buffer saves only replacement text; quitting without saving leaves it unchanged", { skip: !editorAvailable("vim") }, async () => {
  const cwd = await mkdtemp(join(tmpdir(), "pi-review-snippet-test-"));
  try {
    const file = join(cwd, "replacement.txt"), marker = join(cwd, "saved");
    await writeFile(file, "replacement only\n");
    const save = spawnSync("vim", [...externalSnippetEditorArgs("vim", marker), "-es", "-c", "call setline(1, 'edited replacement')", "-c", "wq", "--", file],
      { cwd, env: { PATH: process.env.PATH, TERM: "xterm-256color" }, encoding: "utf8", timeout: 5000 });
    assert.ifError(save.error); assert.equal(save.status, 0, save.stderr);
    assert.equal(await readFile(file, "utf8"), "edited replacement\n");
    await access(marker);

    await writeFile(file, "replacement only\n");
    const quit = spawnSync("vim", [...externalSnippetEditorArgs("vim", marker), "-es", "-c", "call setline(1, 'discarded edit')", "-c", "qa!", "--", file],
      { cwd, env: { PATH: process.env.PATH, TERM: "xterm-256color" }, encoding: "utf8", timeout: 5000 });
    assert.ifError(quit.error); assert.equal(quit.status, 0, quit.stderr);
    assert.equal(await readFile(file, "utf8"), "replacement only\n");
  } finally { await rm(cwd, { recursive: true, force: true }); }
});

test("snippet editor is writable but isolated, and cancellation before launch leaves the TUI untouched", async () => {
  const args = externalSnippetEditorArgs("vim", "/tmp/pi-review-saved");
  assert.ok(!args.includes("-R") && !args.includes("-M"));
  assert.ok(args.includes("--noplugin") && args.includes("-u") && args.includes("set nomodeline noswapfile noexrc fileformats=unix"));
  assert.ok(!args.some((argument) => /\\b(source|runtimepath|shell|!)/.test(argument)));
  let stops = 0, starts = 0, renders = 0;
  const host = { stop() { stops++; }, start() { starts++; }, requestRender() { renders++; } };
  const signal = AbortSignal.abort();
  assert.equal(await openExternalSnippet(host, "replacement\\n", signal), undefined);
  assert.deepEqual([stops, starts, renders], [0, 0, 0]);
});

test("external diff does not restart or redraw the TUI when stopping it fails", { skip: !externalEditorAvailable }, async () => {
  let starts = 0; let renders = 0; let restored = 0;
  const host = { stop() { throw new Error("stop failed"); }, start() { starts++; }, requestRender() { renders++; } };
  await assert.rejects(openExternalDiff(host, "diff -- file\\n", undefined, () => { restored++; }), /stop failed/);
  assert.equal(starts, 0);
  assert.equal(renders, 0);
  assert.equal(restored, 0);
});

test("review panel: editor restoration clears its busy state and preserves selection", async () => {
  const f = await panelFixture();
  let restore!: () => void;
  let finish!: (result: boolean) => void;
  const panel = new ReviewPanel({ controller: f.controller, agentId: "root", done: (action) => f.done.push(action), redraw() {}, height: () => 24,
    openDiff: (onRestored) => new Promise<boolean>((resolve) => { restore = onRestored; finish = resolve; }) });
  panel.handleInput(" ");
  const selection = f.controller.snapshot().selection;
  panel.handleInput("v");
  assert.match(panel.render(100).join("\n"), /Opening read-only diff editor/);
  panel.handleInput("d");
  assert.deepEqual(f.done, []);
  restore(); finish(true);
  await new Promise((resolve) => setImmediate(resolve));
  assert.doesNotMatch(panel.render(100).join("\n"), /Opening read-only diff editor/);
  assert.deepEqual(f.controller.snapshot().selection, selection);
  panel.handleInput("d");
  assert.deepEqual(f.done, ["reject"]);
  panel.dispose(); f.panel.dispose();
});

test("review panel: selected staged proposals can be discarded without affecting remaining proposals", async () => {
  const f = await panelFixture();
  f.panel.handleInput(" ");
  f.panel.handleInput("d");
  assert.deepEqual(f.done, ["reject"]);
  assert.equal(f.transactions.size, 0);
  f.panel.dispose();
});

test("review panel cancellation before opening returns no action or publication", async () => {
  const f = await panelFixture();
  const p = piFixture();
  const signal = AbortSignal.abort();
  assert.equal(await showPanel(p.ctx, f.controller, "root", signal), "close");
  assert.equal(f.transactions.size, 0);
  f.panel.dispose();
});

test("review panel: empty/stale acceptance is blocked, refresh/close never publish", async () => {
  const f = await panelFixture();
  f.panel.handleInput("\r");
  assert.equal(f.done.length, 0);
  assert.match(f.panel.render(100).join("\n"), /Select changes/);
  f.panel.handleInput("a");
  f.channel.publish("workspace.changed", { agentId: "root", copyId: "root-copy", revision: "new" });
  f.panel.handleInput("\r");
  assert.equal(f.done.length, 0);
  assert.match(f.panel.render(100).join("\n"), /STALE|Stale/);
  f.panel.handleInput("r"); f.panel.handleInput("q");
  assert.deepEqual(f.done, ["refresh"]);
  assert.equal(f.transactions.size, 0);
  f.panel.dispose();
});

test("review panel: long patches scroll, narrow rendering stays bounded, terminal controls are escaped", async () => {
  const f = await panelFixture();
  const change = textChange();
  f.proposals.set("root", { ...f.proposals.get("root")!, changes: [{ ...change, hunks: [{ ...change.hunks[0]!,
    patch: Array.from({ length: 80 }, (_, index) => `+line ${index} \u001b[31m`).join("\n") }] }] });
  await f.controller.refresh();
  const first = f.panel.render(40).join("\n");
  f.panel.handleInput("f");
  const second = f.panel.render(40).join("\n");
  assert.notEqual(first, second);
  assert.equal(second.includes("\u001b"), false);
  assert.ok(f.panel.render(8).every((line) => line.length <= 8));
  assert.equal(safeText("x\u001b]52;clipboard\u0007"), "x\\x1b]52;clipboard\\x07");
  assert.equal(f.panel.render(40).length, 24);
  const concise = f.panel.render(120).join("\\n");
  assert.doesNotMatch(concise, /text-h1|journal-|sha256=|revision|baseline/);
  f.panel.handleInput("q");
  assert.deepEqual(f.done, ["close"]);
  f.panel.dispose();
});

test("review recovery display includes partial paths/status and makes reconciliation explicit", async () => {
  const f = fixture();
  const controller = createEditReviewController(f.runtime);
  await controller.refresh(); controller.selectAll();
  f.hooks.apply = async () => {
    await f.runtime.journal.recordProgress("journal-1", [{ workspaceId: "workspace", rootId: "main", path: "a.txt" }]);
    throw new Error("partial");
  };
  await assert.rejects(controller.accept());
  const message = recoveryMessage(await controller.recovery());
  assert.match(message, /journal-1: recovery-required/);
  assert.match(message, /verified paths: main:a.txt/);
  assert.match(message, /Reason: partial/);
  assert.match(message, /not repeated automatically/);
  assert.match(message, /roll back an untouched intent/);
  assert.match(message, /do not retry or delete the journal/);
  assert.match(message, /Manual reconciliation requires preserving/);
  assert.match(message, /recheck only reports status/);
});

for (const textEdits of [true, false]) {
  test(`review panel: 0600 -> 0666 metadata is explicit with ${textEdits ? "text hunks" : "mode-only changes"}`, async () => {
    const f = await panelFixture();
    const change = textChange();
    const atMode = (images: typeof change.before, mode: number) => images.map((image) => ({ ...image,
      version: image.version.kind === "absent" ? image.version : { ...image.version, mode },
    }));
    f.proposals.set("root", { ...f.proposals.get("root")!, changes: [{ ...change,
      before: atMode(change.before, 0o600), after: atMode(textEdits ? change.after : change.before, 0o666),
      hunks: textEdits ? change.hunks : [],
    }] });
    await f.controller.refresh();
    const display = f.panel.render(140).join("\n");
    assert.match(display, /mode 0600 → 0666/);
    assert.doesNotMatch(display, /Metadata .*absent|Metadata .*unchanged/);
    assert.match(display, /a\.txt/);
    assert.doesNotMatch(display, /whole change/);
    if (textEdits) {
      f.panel.handleInput("j"); f.panel.handleInput(" ");
      f.panel.handleInput("j"); f.panel.handleInput(" ");
      assert.deepEqual(f.controller.snapshot().selection, [{ changeId: change.id,
        scope: { kind: "hunks", hunkIds: change.hunks.map((hunk) => hunk.id) },
      }]);
      const focused = f.panel.render(140).join("\n");
      assert.match(focused, /mode 0600 → 0666/);
      assert.doesNotMatch(focused, /Hunk-only selection preserves metadata/);
    } else {
      f.panel.handleInput(" ");
      assert.deepEqual(f.controller.snapshot().selection, [{ changeId: change.id, scope: { kind: "whole" } }]);
    }
    f.panel.dispose();
  });
}

test("still-running warning names agents, never raw IDs", async () => {
  const { stillRunning } = await import("../../../extensions/edit-review/index.ts");
  const text = stillRunning({ unavailable: ["agent-7f3", "agent-9aa"], unavailableNames: ["auth-audit", "lint-fixes"] });
  assert.equal(text, "Still running, edits not included yet: auth-audit, lint-fixes");
  assert.equal(stillRunning({ unavailable: ["agent-7f3"] }), "Still running, edits not included yet: unnamed agent");
});
