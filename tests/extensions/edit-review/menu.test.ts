import assert from "node:assert/strict";
import test from "node:test";
import { ACTION_IDS, MAX_VISIBLE, PendingMenu, pendingMenuEntries, pendingMenuOptions } from "../../../extensions/edit-review/menu.ts";
import type { ExtensionContext } from "../../../core/pi/index.ts";
import { changes, image, textChange, stub } from "./fixture.ts";
import { createRequire } from "node:module";
const { visibleWidth } = createRequire(import.meta.resolve("@earendil-works/pi-coding-agent"))("@earendil-works/pi-tui") as {
  visibleWidth(text: string): number;
};
type CustomFactory = Parameters<ExtensionContext["ui"]["custom"]>[0];
type TUI = Parameters<CustomFactory>[0];

function menuHarness(rows = 8, columns = 32, entries = pendingMenuOptions(pendingMenuEntries(changes(), {}, "root", new Map())),
  title: ConstructorParameters<typeof PendingMenu>[0]["title"] = "Review pending changes") {
  const colors: string[] = [];
  const tui = stub<TUI>({ terminal: stub<TUI["terminal"]>({ rows, columns }), requestRender() {} });
  const theme = stub<ExtensionContext["ui"]["theme"]>({ fg(token, text) { colors.push(token); return `<${token}>${text}</${token}>`; } });
  const keys = { matches(data: string, key: string) { return data === `<${key.slice("tui.select.".length)}>`; } } as never;
  let result: string | undefined;
  const controller = new AbortController();
  const menu = new PendingMenu({ title, entries, tui, theme, keys, finish(value) { result = value; }, signal: controller.signal });
  return { menu, colors, result: () => result, controller, tui };
}

test("pending menu labels preserve paths and renames, and counts diff body lines", () => {
  const change = { ...textChange("plus", "folder/file.txt"), hunks: [{ id: "h", oldStart: 1, oldLines: 1, newStart: 1, newLines: 2,
    patch: "@@ -1 +1,2 @@\n---not-a-header-in-body\n+++real-added-line" }] };
  const entries = pendingMenuEntries([change], {}, "root", new Map());
  assert.equal(entries[0]!.label, "folder/file.txt");
  assert.equal(pendingMenuEntries([textChange("src-file", "src/file.txt")], {}, "root", new Map())[0]!.label, "src/file.txt");
  assert.equal(entries[0]!.added, 1);
  assert.equal(entries[0]!.removed, 1);
  assert.deepEqual(pendingMenuEntries(changes(), {}, "root", new Map()).map(({ label }) => label),
    ["a.txt", "data.bin", "old.txt → new.txt", "new-file", "gone"]);
});

test("file submenu titles reuse both count colors, clip safely, and omit all-zero counts", () => {
  const [text, binary] = pendingMenuEntries(changes(), {}, "root", new Map());
  for (const [entry, expected] of [
    [{ ...text!, removed: 0 }, "a.txt \x1b[32m+2\x1b[39m \x1b[31m-0\x1b[39m"],
    [{ ...text!, added: 0 }, "a.txt \x1b[32m+0\x1b[39m \x1b[31m-2\x1b[39m"],
    [binary!, "data.bin"],
  ] as const) {
    const { menu, result } = menuHarness(8, 32, [{ id: "Review", label: "Review" }], entry);
    assert.equal(menu.render(32)[1], expected);
    assert.equal(menu.render(4)[1], entry.label.length > 4 ? `${entry.label.slice(0, 3)}…` : entry.label.slice(0, 4));
    menu.handleInput("\n");
    assert.equal(result(), "Review");
    menu.dispose();
  }
});

test("narrow path labels retain the filename when clipped", () => {
  const entries = pendingMenuOptions(pendingMenuEntries([textChange("nested", "src/components/deep/file.txt")], {}, "root", new Map()));
  const controller = new AbortController();
  const tui = stub<TUI>({ terminal: stub<TUI["terminal"]>({ rows: 8, columns: 18 }), requestRender() {} });
  const theme = stub<ExtensionContext["ui"]["theme"]>({ fg(_token, text) { return text; } });
  const keys = { matches() { return false; } } as never;
  const menu = new PendingMenu({ title: "Review", entries, tui, theme, keys, finish() {}, signal: controller.signal });
  menu.handleInput("j"); menu.handleInput("j"); menu.handleInput("j");
  assert.ok(menu.render(18).some((row) => row.includes("…/file.txt")));
  menu.dispose();
});

test("reserved action-like filenames are visibly marked as files", () => {
  const names = ["Reject All", "Keep All", "Review Changes"];
  const entries = pendingMenuEntries(names.map((name, index) => textChange(`reserved-${index}`, name)), {}, "root", new Map());
  assert.deepEqual(entries.map(({ label }) => label), names.map((name) => `./${name}`));
  assert.deepEqual(pendingMenuOptions(entries).slice(0, 3).map(({ label }) => label), ["Review Changes", "Keep All", "Reject All"]);
});

test("hostile labels are escaped, collisions disambiguated, and IDs stay out of rendered labels", () => {
  const hostile = textChange("hostile", "Keep All\u001b[31m\nReview Changes");
  const same = textChange("same", "Keep All\\u001b[31m\\u000aReview Changes");
  const options = pendingMenuOptions(pendingMenuEntries([hostile, same], { hostile: "root", same: "root" }, "root", new Map()));
  assert.equal(new Set(options.map(({ id }) => id)).size, options.length);
  assert.equal(options[0]!.id, ACTION_IDS.review);
  assert.equal(options[1]!.id, ACTION_IDS.keepAll);
  assert.equal(options[2]!.id, ACTION_IDS.rejectAll);
  assert.match(options[3]!.label, /\\u001b/);
  assert.match(options[3]!.label, /\\u000a/);
  assert.match(options[3]!.label, /\[1\]$/);
  assert.doesNotMatch(options[3]!.label, /\u001b|\n|^action:|^change-/);
});

test("mixed bulk actions state their live or staged scope explicitly", () => {
  const entries = pendingMenuEntries([textChange("root-live"), textChange("child-staged")], { "child-staged": "child" }, "root", new Map());
  const options = pendingMenuOptions(entries, true);
  assert.deepEqual(options.slice(0, 5).map(({ label }) => label), [
    "Review Changes", "Keep All · live changes from this chat", "Reject All · live changes from this chat",
    "Keep All · staged descendant proposals", "Reject All · staged descendant proposals",
  ]);
  assert.equal(new Set(options.map(({ id }) => id)).size, options.length);
});

test("selector starts on Review Changes, keeps opaque IDs hidden, clips counts safely, and handles navigation/cancel", () => {
  const { menu, colors, result } = menuHarness(6, 22);
  const first = menu.render(22);
  assert.equal(first[2], "<accent>→ Review Changes</accent>");
  assert.doesNotMatch(first.join("\n"), /action:|change-/);
  assert.match(first.at(-2)!, /<dim>1-1\/8 · Enter select/);
  const selectedRow = () => menu.render(22).find((line) => line.replace(/<[^>]+>/g, "").startsWith("→ "))!;
  menu.handleInput("<down>");
  assert.match(selectedRow().replace(/<[^>]+>/g, ""), /^→ Keep All/);
  menu.handleInput("j");
  assert.match(selectedRow().replace(/<[^>]+>/g, ""), /^→ Reject All/);
  menu.handleInput("k");
  assert.match(selectedRow().replace(/<[^>]+>/g, ""), /^→ Keep All/);
  menu.handleInput("j");
  menu.handleInput("<down>");
  const clippedCountRow = selectedRow();
  assert.ok(clippedCountRow.includes("+2") && clippedCountRow.includes("-2"));
  assert.ok(colors.includes("accent"));
  assert.match(clippedCountRow, /\x1b\[32m\+2\x1b\[39m \x1b\[31m-2\x1b\[39m$/);
  menu.handleInput("<confirm>");
  assert.equal(result(), "change-text");
  menu.dispose();

  const canceled = menuHarness();
  canceled.menu.handleInput("<cancel>");
  assert.equal(canceled.result(), undefined);
  canceled.menu.dispose();
  canceled.controller.abort();
});

test("count suffixes use terminal green and red even when one side is zero", () => {
  const { menu, colors } = menuHarness(8, 48, [
    { id: "added", label: "added.txt", added: 7, removed: 0 },
    { id: "removed", label: "removed.txt", added: 0, removed: 4 },
    { id: "binary", label: "binary", added: 0, removed: 0 },
  ]);
  const border = `<border>${"─".repeat(48)}</border>`;
  assert.deepEqual(menu.render(48), [
    border, "Review pending changes",
    "<accent>→ added.txt</accent> \x1b[32m+7\x1b[39m \x1b[31m-0\x1b[39m",
    "  removed.txt \x1b[32m+0\x1b[39m \x1b[31m-4\x1b[39m", "  binary",
    "", "<dim>Enter select · Esc cancel · ↑↓ navigate</dim>", border,
  ]);
  assert.deepEqual([...new Set(colors)], ["border", "accent", "dim"]);
  menu.dispose();
});

test("main and file submenu variants share the framed blank dim footer and preserve diff colors", () => {
  const border = `<border>${"─".repeat(48)}</border>`;
  for (const title of ["Review pending changes", { label: "a.txt", added: 3, removed: 1 }] as const) {
    const { menu, colors } = menuHarness(8, 48, [{ id: "change", label: "file.txt", added: 3, removed: 1 }], title);
    const rows = menu.render(48);
    assert.equal(rows[0], border);
    assert.equal(rows.at(-1), border);
    assert.equal(rows.at(-3), "");
    assert.match(rows.at(-2)!, /<dim>Enter select · Esc cancel · ↑↓ navigate<\/dim>/);
    assert.ok(rows.some((row) => row.includes("\x1b[32m+3\x1b[39m \x1b[31m-1\x1b[39m")));
    assert.ok(colors.includes("border") && colors.includes("dim"));
    if (typeof title !== "string") assert.ok(rows[1]!.includes("\x1b[32m+3\x1b[39m \x1b[31m-1\x1b[39m"));
    menu.dispose();
  }
});

test("counts stay visible when they fit and every rendered line clips to even the smallest width", () => {
  const selector = menuHarness(8, 32);
  for (let index = 0; index < 3; index++) selector.menu.handleInput("j");
  const useful = selector.menu.render(14).find((line) => line.includes("+2"))!;
  assert.ok(useful.includes("-2"));
  for (const width of [1, 2, 7, 8, 9, 10, 14]) {
    const lines = selector.menu.render(width).map((line) => line.replace(/<[^>]+>|\x1b\[[0-9;]*m/g, ""));
    assert.ok(lines.every((line) => line.length <= width), `line wider than ${width}: ${JSON.stringify(lines)}`);
  }
  selector.menu.dispose();
});

test("Unicode and emoji rows stay within Pi terminal width without splitting graphemes", () => {
  const unicode = textChange("unicode", "😀e\u0301🇺🇳👩‍💻.txt");
  const entries = pendingMenuOptions(pendingMenuEntries([unicode], {}, "root", new Map()));
  const controller = new AbortController();
  const tui = stub<TUI>({ terminal: stub<TUI["terminal"]>({ rows: 8, columns: 32 }), requestRender() {} });
  const theme = stub<ExtensionContext["ui"]["theme"]>({ fg(_token, text) { return `<styled>${text}</styled>`; } });
  const keys = { matches(data: string, key: string) { return data === `<${key.slice("tui.select.".length)}>`; } } as never;
  const menu = new PendingMenu({ title: "Review pending changes", entries, tui, theme, keys, finish() {}, signal: controller.signal });
  menu.handleInput("j"); menu.handleInput("j"); menu.handleInput("j");
  const row = menu.render(16).find((line) => line.includes("😀"))!.replace(/<[^>]+>|\x1b\[[0-9;]*m/g, "");
  assert.ok(visibleWidth(row) <= 16, `${visibleWidth(row)} cells: ${row}`);
  assert.ok(row.includes("e\u0301"), "combining sequence remains intact");
  assert.ok(!row.includes("👩") || row.includes("👩‍💻"), "ZWJ emoji must not be split");
  for (const width of [1, 2, 7, 8, 9, 10, 11, 12]) {
    for (const line of menu.render(width)) {
      const plain = line.replace(/<[^>]+>|\x1b\[[0-9;]*m/g, "");
      assert.ok(visibleWidth(plain) <= width,
        `line wider than ${width}: ${JSON.stringify(plain)}`);
    }
  }
  menu.dispose();
});

test("selector scrolls within terminal rows and responds to resize", () => {
  const { menu, tui } = menuHarness(8, 40);
  for (let i = 0; i < 6; i++) menu.handleInput("j");
  assert.equal(menu.render(40).at(-2), "<dim>6-8/8 · Enter select · Esc cancel</dim>");
  const terminal = tui.terminal as { rows: number; columns: number };
  terminal.columns = 16;
  for (const rows of [6, 5, 4, 3, 2, 1, 8]) {
    terminal.rows = rows;
    const lines = menu.render(40);
    assert.ok(lines.length <= rows);
    assert.ok(lines.some((line) => line.startsWith("<accent>→ new-file")), `focus lost at ${rows} rows`);
    if (rows >= 4) assert.equal(lines[0], `<border>${"─".repeat(16)}</border>`);
  }
  menu.dispose();
});

function manyOptions(count: number) {
  return Array.from({ length: count }, (_, i) => ({ id: `id-${i}`, label: `file-${String(i).padStart(2, "0")}.txt` }));
}
const plain = (line: string) => line.replace(/<[^>]+>|\x1b\[[0-9;]*m/g, "");

test("many items render a bounded window of MAX_VISIBLE rows with a range indicator", () => {
  const { menu } = menuHarness(60, 40, manyOptions(40));
  const lines = menu.render(40).map(plain);
  const items = lines.filter((line) => /^(→ | {2})file-/.test(line));
  assert.equal(items.length, MAX_VISIBLE);
  assert.equal(items[0], "→ file-00.txt");
  assert.match(lines.at(-2)!, /^1-10\/40 · /);
  menu.dispose();
});

test("moving selection past the window scrolls it, keeping focus visible", () => {
  const { menu, result } = menuHarness(60, 40, manyOptions(40));
  for (let i = 0; i < 15; i++) menu.handleInput("j");
  const lines = menu.render(40).map(plain);
  const items = lines.filter((line) => /^(→ | {2})file-/.test(line));
  assert.equal(items.length, MAX_VISIBLE);
  assert.ok(items.includes("→ file-15.txt"));
  assert.ok(!items.includes("  file-00.txt"));
  assert.match(lines.at(-2)!, /^11-20\/40 · /);
  for (let i = 0; i < 50; i++) menu.handleInput("j");
  assert.match(menu.render(40).map(plain).at(-2)!, /^31-40\/40 · /);
  menu.handleInput("<confirm>");
  assert.equal(result(), "id-39");
  menu.dispose();
});

test("long non-path labels and titles truncate to width with an ellipsis", () => {
  const { menu } = menuHarness(10, 20, [{ id: "x", label: "a-very-long-label-without-slashes" }], "A long review title here");
  const lines = menu.render(20).map(plain);
  assert.equal(lines[1], "A long review title…");
  assert.equal(lines[2], "→ a-very-long-label…");
  menu.dispose();
});

function plainMenu(entries: ConstructorParameters<typeof PendingMenu>[0]["entries"], rows = 8, columns = 40) {
  const tui = stub<TUI>({ terminal: stub<TUI["terminal"]>({ rows, columns }), requestRender() {} });
  const theme = stub<ExtensionContext["ui"]["theme"]>({ fg(_token, text) { return text; } });
  return new PendingMenu({ title: "Review", entries, tui, theme, keys: { matches() { return false; } } as never,
    finish() {}, signal: new AbortController().signal });
}

test("Indic conjuncts, emoji, and combining marks never exceed width and keep the focus marker", () => {
  const menu = plainMenu([{ id: "a", label: "क्ष्ण्य" }, { id: "b", label: "😀👩‍💻🇺🇳" }, { id: "c", label: "e\u0301e\u0301e\u0301e\u0301" }]);
  for (const width of [1, 2, 3, 4, 5, 6, 8]) {
    const rows = menu.render(width).map(plain);
    for (const row of rows) assert.ok(visibleWidth(row) <= width, `width ${width}: ${JSON.stringify(row)}`);
    assert.ok(rows.some((row) => row.startsWith("→")), `marker lost at ${width}`);
  }
  assert.ok(menu.render(5).map(plain).some((row) => row.startsWith("→ ")));
  menu.dispose();
});

test("footer keeps the range and drops the navigation hint first at 48 columns", () => {
  const { menu } = menuHarness(60, 48, manyOptions(40));
  assert.equal(plain(menu.render(48).at(-2)!), "1-10/40 · Enter select · Esc cancel");
  menu.dispose();
});

test("nested paths with long source labels keep the filename and shrink metadata first", () => {
  const entries = pendingMenuEntries([textChange("nested", "src/components/deep/file.txt")], { nested: "child" }, "root",
    new Map([["child", "An extremely long subagent source label that goes on"]]));
  const menu = plainMenu(entries.map(({ id, label, path }) => ({ id, label, path })));
  for (const width of [14, 20, 30, 40]) {
    const row = plain(menu.render(width).find((line) => line.startsWith("→"))!);
    assert.ok(visibleWidth(row) <= width, row);
    assert.ok(row.includes("file.txt"), `filename lost at ${width}: ${row}`);
  }
  // Source label outranks directory text: the directory collapses to `…/file.txt` before the source is clipped.
  assert.match(plain(menu.render(40).find((line) => line.startsWith("→"))!), /^→ …\/file\.txt · An extremely/);
  menu.dispose();
});

test("same path in different roots stays distinguishable in narrow rows and submenu titles", () => {
  const path = "src/components/deep/file.txt";
  const inRoot = (id: string, root: string) => ({ ...textChange(id, path),
    before: [image(path, "one\n", root)], after: [image(path, "ONE\n", root)] });
  const theme = stub<ExtensionContext["ui"]["theme"]>({ fg(_token, text) { return text; } });
  for (const [rootA, rootB, widths] of [["rootA", "rootB", [20, 30, 40]], ["root-alpha-local", "root-bravo-local", [30, 40]]] as const) {
  const entries = pendingMenuEntries([inRoot("a", rootA), inRoot("b", rootB)], {}, "root", new Map());
  for (const width of widths) {
    const tui = stub<TUI>({ terminal: stub<TUI["terminal"]>({ rows: 14, columns: width }), requestRender() {} });
    const make = (title: ConstructorParameters<typeof PendingMenu>[0]["title"]) => new PendingMenu({ title, entries: pendingMenuOptions(entries),
      tui, theme, keys: { matches() { return false; } } as never, finish() {}, signal: new AbortController().signal });
    const menu = make("Review");
    const rows = menu.render(width).map(plain).filter((row) => row.includes("file.txt"));
    const titles = entries.map((entry) => { const sub = make(entry); const row = plain(sub.render(width)[1]!); sub.dispose(); return row; });
    for (const row of [...rows, ...titles]) {
      assert.ok(visibleWidth(row) <= width, `${width}: ${row}`);
      assert.ok(row.includes("file.txt"), `filename lost at ${width}: ${row}`);
    }
    assert.equal(rows.length, 2);
    if (width >= 30) {
      assert.notEqual(rows[0], rows[1], `rows identical at ${width}: ${rows[0]}`);
      assert.notEqual(titles[0], titles[1], `titles identical at ${width}: ${titles[0]}`);
      assert.match(rows[0]!, /….*file\.txt · .*A/i); assert.match(titles[1]!, /file\.txt · .*B/i);
    }
    if (width === 30 && rootA !== "rootA") {
      assert.ok(rows[0]!.includes("alpha") && rows[1]!.includes("bravo"), `differing root segment expected: ${rows.join(" | ")}`);
      assert.ok(titles[0]!.includes("alpha") && titles[1]!.includes("bravo"), `differing root segment expected in titles: ${titles.join(" | ")}`);
    }
    if (width >= 40 && rootA !== "rootA") {
      assert.ok(rows[0]!.includes(rootA) && rows[1]!.includes(rootB), `full roots expected at ${width}: ${rows.join(" | ")}`);
      assert.ok(titles[0]!.includes(rootA) && titles[1]!.includes(rootB), `full roots expected in titles: ${titles.join(" | ")}`);
    }
    menu.dispose();
  }
  }
});

test("small terminal heights clamp the window below MAX_VISIBLE", () => {
  for (const rows of [1, 3, 7, 9]) {
    const { menu } = menuHarness(rows, 40, manyOptions(40));
    for (let i = 0; i < 20; i++) menu.handleInput("j");
    const lines = menu.render(40);
    assert.ok(lines.length <= rows, `rows ${rows}: ${lines.length}`);
    assert.ok(lines.some((line) => plain(line) === "→ file-20.txt"), `focus lost at ${rows}`);
    menu.dispose();
  }
});
