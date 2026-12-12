import assert from "node:assert/strict";
import test from "node:test";
import type { ExtensionContext } from "../../../core/pi/index.ts";
import type { ToolProfile } from "../../../core/policy/index.ts";
import type { ToolCapability } from "../../../core/tools/index.ts";
import type { ProfileDraft } from "../../../core/profiles/schema.ts";
import type { ProfilePickerPort, ProfilePickerSnapshot } from "../../../extensions/tool-profiles/picker.ts";
import { showProfilePicker } from "../../../extensions/tool-profiles/picker.ts";
import { draft, rootRules } from "./fixture.ts";

type CustomFactory = Parameters<ExtensionContext["ui"]["custom"]>[0];
type Component = Awaited<ReturnType<CustomFactory>>;
type TUI = Parameters<CustomFactory>[0];
type Keys = Parameters<CustomFactory>[2];
type CustomOptions = Parameters<ExtensionContext["ui"]["custom"]>[1];

const UP = "\x1b[A";
const DOWN = "\x1b[B";
const ENTER = "\r";
const ESCAPE = "\x1b";
const FOOTER = "Enter to select · Esc to cancel · ↑↓ navigate";
const TOOL_FOOTER = "Enter toggle · Ctrl+S save · Esc discard · ↑↓ navigate";

function withoutInputCursor(line: string): string {
  return line.replace(/\x1b_pi:[^\x07]*\x07/gu, "");
}

const tools: readonly ToolCapability[] = [
  { id: "read", kind: "read", operations: ["read"], execution: "policy-backed", exposure: "direct" },
  { id: "write", kind: "write", operations: ["write"], execution: "policy-backed", exposure: "both" },
];

function profile(id: string, name: string, overrides: Partial<ToolProfile> = {}): ToolProfile {
  return { schemaVersion: 1, id, name, tools: [], read: rootRules, write: [], command: "deny", commandNetwork: "off", ...overrides };
}

function defaultSnapshot(overrides: Partial<ProfilePickerSnapshot> = {}): ProfilePickerSnapshot {
  const ask = profile("ask", "Ask", { tools: ["read"] });
  return {
    profiles: [profile("write", "Write"), ask, profile("minimal", "Minimal"), profile("custom-queued", "Queued")],
    activeId: "ask", queuedId: "custom-queued", tools, rootIds: ["files"], ...overrides,
  };
}

function makeHarness(options: {
  snapshot?: ProfilePickerSnapshot;
  input?: (title: string, prefill: string) => Promise<string | undefined> | string | undefined;
  select?: (title: string, choices: readonly string[]) => Promise<string | undefined> | string | undefined;
  confirm?: (title: string, message: string) => Promise<boolean> | boolean;
  terminal?: { readonly columns: number; readonly rows: number };
  queueEditedProfile?: boolean;
  deferSelectTitles?: readonly string[];
} = {}) {
  let state = options.snapshot ?? defaultSnapshot();
  const screens: Component[] = [];
  const selected: string[] = [];
  const created: ProfileDraft[] = [];
  const duplicated: { source: ToolProfile; name: string }[] = [];
  const edited: { expected: ToolProfile; draft: ProfileDraft }[] = [];
  const deleted: ToolProfile[] = [];
  const confirmations: { title: string; message: string }[] = [];
  const menuScreens: string[] = [];
  const themeCalls: { style: string; text: string }[] = [];
  const permissionChoices = ["Edit write rules", "Commands: deny", "Command network: off", "Save"];
  const tui = { terminal: options.terminal ?? { columns: 100, rows: 20 }, requestRender() {} } as unknown as TUI;
  const theme = { fg(style: string, value: string) { themeCalls.push({ style, text: value }); return value; } } as unknown as ExtensionContext["ui"]["theme"];
  const keys = { matches(data: string, action: string) {
    const key = action.split(".").at(-1);
    return (key === "up" && (data === UP || data === "k")) || (key === "down" && (data === DOWN || data === "j")) ||
      (key === "confirm" && (data === ENTER || data === " ")) || (key === "cancel" && data === ESCAPE);
  } } as unknown as Keys;
  const custom = (factory: CustomFactory, customOptions?: CustomOptions): Promise<unknown> => new Promise((resolve, reject) => {
    let screen: Component | undefined;
    let completed = false;
    const done = (value?: unknown): void => {
      completed = true;
      if (screen) {
        const index = screens.indexOf(screen);
        if (index >= 0) screens.splice(index, 1);
        screen.dispose?.();
      }
      resolve(value);
    };
    Promise.resolve().then(() => factory(tui, theme, keys, done)).then((component) => {
      screen = component;
      if (completed) component.dispose?.();
      else {
        screens.push(component);
        const menu = component as unknown as { title?: unknown; options?: unknown; handleInput?: (data: string) => void };
        if (typeof menu.title === "string" && Array.isArray(menu.options) && typeof menu.handleInput === "function") {
          const title = menu.title;
          if (options.deferSelectTitles?.includes(title)) return;
          menuScreens.push(title);
          const choices = menu.options as string[];
          const isConfirm = choices.length === 2 && choices[0] === "Yes" && choices[1] === "No";
          const [confirmTitle, ...messageLines] = title.split("\n");
          if (isConfirm) confirmations.push({ title: confirmTitle!, message: messageLines.join("\n") });
          void (async () => {
            const desired = isConfirm
              ? (await options.confirm?.(confirmTitle!, messageLines.join("\n")) ?? false) ? "Yes" : "No"
              : options.select ? await options.select(title, choices) : defaultSelection(title, choices);
            if (desired === undefined) menu.handleInput!(ESCAPE);
            else {
              const index = choices.indexOf(desired);
              if (index < 0) menu.handleInput!(ESCAPE);
              else {
                for (let press = 0; press < index; press++) menu.handleInput!(DOWN);
                menu.handleInput!(ENTER);
              }
            }
          })();
        }
      }
    }, reject);
  });
  function defaultSelection(title: string, choices: readonly string[]): string | undefined {
    if (title === "Profile permissions") return permissionChoices.shift() ?? "Save";
    if (title === "Write rules\nNo rules") return "Add rule";
    if (title.startsWith("Write rules\n")) return "Done";
    if (title === "Workspace root") return choices[0];
    if (title === "Rule effect") return "prompt";
    if (title === "Command permission") return "prompt";
    if (title === "Command network") return "approved";
    return choices[0];
  }
  const ui = {
    custom: custom as ExtensionContext["ui"]["custom"],
    async input(title: string, prefill: string): Promise<string | undefined> {
      return options.input ? options.input(title, prefill) : prefill;
    },
    async select(title: string, choices: readonly string[]): Promise<string | undefined> {
      return options.select?.(title, choices) ?? defaultSelection(title, choices);
    },
    async confirm(title: string, message: string): Promise<boolean> {
      confirmations.push({ title, message });
      return options.confirm ? options.confirm(title, message) : false;
    },
    notify() {},
  };
  const ctx = { hasUI: true, mode: "tui", ui } as unknown as ExtensionContext;
  const port: ProfilePickerPort = {
    async snapshot() { return state; },
    async select(id) { selected.push(id); },
    async create(value) {
      created.push(value);
      const result = profile(`custom-created-${created.length}`, value.name, value);
      state = { ...state, profiles: [...state.profiles, result] };
      return result;
    },
    async duplicate(source, name) {
      duplicated.push({ source, name });
      const result = { ...source, id: `custom-copy-${state.profiles.length}`, name };
      state = { ...state, profiles: [...state.profiles, result] };
      return result;
    },
    async edit(expected, value) {
      edited.push({ expected, draft: value });
      const result = { ...expected, ...value };
      state = {
        ...state,
        profiles: state.profiles.map((item) => item.id === expected.id ? result : item),
        ...(options.queueEditedProfile ? { queuedId: result.id } : {}),
      };
      return result;
    },
    async delete(expected) {
      deleted.push(expected);
      state = { ...state, profiles: state.profiles.filter((item) => item.id !== expected.id) };
      return expected;
    },
  };
  return { ctx, port, screens, selected, created, duplicated, edited, deleted, confirmations, menuScreens, themeCalls, get state() { return state; } };
}

async function flush(): Promise<void> {
  await new Promise<void>((resolve) => setImmediate(resolve));
}

async function waitFor(predicate: () => boolean): Promise<void> {
  for (let index = 0; index < 30 && !predicate(); index++) await flush();
  assert.equal(predicate(), true, "picker action did not reach the expected step");
}

test("profile picker: queued profile gets initial focus, cancel is inert, and names are disambiguated", async () => {
  const harness = makeHarness({ snapshot: defaultSnapshot({
    profiles: [...defaultSnapshot().profiles, profile("custom-collision", "Ask")],
  }) });
  const pending = showProfilePicker(harness.ctx, harness.port, new AbortController().signal);
  await waitFor(() => harness.screens.length === 1);
  const screen = harness.screens[0]!;
  const lines = screen.render!(100).map(withoutInputCursor);
  const border = "─".repeat(100);
  assert.deepEqual(lines.slice(0, 3).map((line) => line.trimEnd()), [border, "Tool profiles", ">"]);
  assert.deepEqual(lines.slice(-3), ["", FOOTER, border]);
  const output = lines.join("\n");
  assert.doesNotMatch(output, /Active:|\[active\]|Queued:|Ctrl\+S/u);
  assert.match(output, /↑↓ navigate/u);
  assert.match(output, /^→ {3}Queued \[queued\]/mu);
  assert.match(output, /^ {2}✓ Ask \[ask\]/mu);
  const writeRow = lines.findIndex(line => line.includes("Write"));
  const askRow = lines.findIndex(line => line.includes("Ask [ask]"));
  const minimalRow = lines.findIndex(line => line.includes("Minimal"));
  assert.ok(writeRow >= 0 && writeRow < askRow && askRow < minimalRow);
  assert.match(output, /Ask \[custom-collision\]/u);
  screen.handleInput?.(UP);
  const moved = screen.render!(100).join("\n");
  assert.match(moved, /^→ {3}Ask \[custom-collision\]/mu);
  assert.match(moved, /^ {2}✓ Ask \[ask\]/mu);
  screen.handleInput?.(ESCAPE);
  assert.equal(await pending, "leave");
  assert.deepEqual(harness.selected, []);
});

test("profile picker navigation wraps from the first profile to the final action", async () => {
  const harness = makeHarness({ snapshot: defaultSnapshot({ profiles: defaultSnapshot().profiles.slice(0, 3), queuedId: undefined, activeId: "write" }) });
  const pending = showProfilePicker(harness.ctx, harness.port, new AbortController().signal);
  await waitFor(() => harness.screens.length === 1);
  const screen = harness.screens[0]!;
  screen.handleInput?.(UP);
  assert.match(screen.render!(100).join("\n"), /^→ {3}\(disabled\) Delete/mu);
  screen.handleInput?.(DOWN);
  assert.match(screen.render!(100).join("\n"), /^→ ✓ Write/mu);
  screen.handleInput?.(ESCAPE);
  assert.equal(await pending, "leave");
});

test("profile picker descriptions reflect customized built-in tool counts", async () => {
  const harness = makeHarness({ snapshot: defaultSnapshot({
    profiles: [profile("write", "Write", { tools: [] }), profile("ask", "Ask", { tools: ["write"] }),
      profile("minimal", "Minimal", { tools: ["read"] })],
    activeId: "write", queuedId: undefined,
  }) });
  const pending = showProfilePicker(harness.ctx, harness.port, new AbortController().signal);
  await waitFor(() => harness.screens.length === 1);
  const output = harness.screens[0]!.render!(100).join("\n");
  assert.match(output, /Write — 0 tools; workspace permissions/u);
  assert.match(output, /Ask — 1 callable tool; commands deny/u);
  assert.match(output, /Minimal — 1 callable tool/u);
  harness.screens[0]!.handleInput?.(ESCAPE);
  assert.equal(await pending, "leave");
});

test("default Write and Minimal descriptions name their callable-tool defaults", async () => {
  const harness = makeHarness({ snapshot: defaultSnapshot({
    profiles: [profile("write", "Write", { tools: ["read", "write", "hidden-tool"] }), profile("ask", "Ask", { tools: ["read"] }),
      profile("minimal", "Minimal", { tools: [] })],
    hiddenToolIds: ["hidden-tool"], activeId: "write", queuedId: undefined,
  }) });
  const pending = showProfilePicker(harness.ctx, harness.port, new AbortController().signal);
  await waitFor(() => harness.screens.length === 1);
  const output = harness.screens[0]!.render!(100).join("\\n");
  assert.match(output, /Write — All callable tools/u);
  assert.match(output, /Ask — Read and search; no writes or commands/u);
  assert.match(output, /Minimal — No callable tools/u);
  harness.screens[0]!.handleInput?.(ESCAPE);
  assert.equal(await pending, "leave");
});

test("profile picker: unavailable choices are reported without marking a replacement active", async () => {
  const harness = makeHarness({ snapshot: defaultSnapshot({ activeId: "missing-active", queuedId: "missing-queued" }) });
  const pending = showProfilePicker(harness.ctx, harness.port, new AbortController().signal);
  await waitFor(() => harness.screens.length === 1);
  const screen = harness.screens[0]!;
  const output = screen.render!(100).join("\n");
  assert.match(output, /Active profile unavailable \[missing-active\]/u);
  assert.match(output, /Queued profile unavailable \[missing-queued\]/u);
  assert.doesNotMatch(output, /✓/u);
  screen.handleInput?.(ESCAPE);
  assert.equal(await pending, "leave");
});

test("profile picker: resize keeps the focused entry within a short terminal", async () => {
  const terminal = { columns: 18, rows: 20 };
  const harness = makeHarness({ terminal });
  const pending = showProfilePicker(harness.ctx, harness.port, new AbortController().signal);
  await waitFor(() => harness.screens.length === 1);
  const screen = harness.screens[0]!;
  for (const rows of [20, 7, 6, 3, 2, 1]) {
    terminal.rows = rows;
    const lines = screen.render!(100).map(withoutInputCursor);
    assert.ok(lines.length <= rows, `too many lines at height ${rows}`);
    if (rows >= 7) assert.ok(lines.some((line) => line.startsWith("→   Queued")));
    assert.ok(lines.every((line) => [...line].length <= terminal.columns));
    if (rows > 1) assert.ok(lines.some((line) => line.startsWith("> ")));
    if (rows > 1) assert.ok(screen.render!(1).length <= rows);
  }
  terminal.rows = 2;
  screen.handleInput?.("x".repeat(100));
  const [search, empty] = screen.render!(18).map(withoutInputCursor);
  assert.ok(search?.startsWith("> x"));
  assert.equal(search?.length, 18);
  assert.equal(empty, "");
  screen.handleInput?.(ESCAPE);
  assert.equal(await pending, "leave");
});

test("profile picker: search matches names and IDs; j and k type, arrows move, and only Enter selects", async () => {
  const harness = makeHarness({ snapshot: defaultSnapshot({ profiles: [
    ...defaultSnapshot().profiles, profile("custom-ci", "Jack daily"), profile("custom-jack-staging", "Staging"),
  ] }) });
  const pending = showProfilePicker(harness.ctx, harness.port, new AbortController().signal);
  await waitFor(() => harness.screens.length === 1);
  const screen = harness.screens[0]!;
  screen.handleInput?.("j");
  assert.match(screen.render!(100).join("\n"), /^> j/mu);
  for (const key of ["A", "c", "k"]) screen.handleInput?.(key);
  const filtered = screen.render!(100).join("\n");
  assert.match(filtered, /^> jAck/mu);
  assert.match(filtered, /^→ {3}Jack daily — 0 tools/mu);
  assert.match(filtered, /^ {4}Staging — 0 tools/mu);
  assert.doesNotMatch(filtered, /Create|Duplicate|Edit|Delete|Queued|Minimal|Write|Ask/u);
  screen.handleInput?.(DOWN);
  assert.match(screen.render!(100).join("\n"), /^→ {3}Staging/mu);
  for (const key of [" ", "\t", "\n", "\x1b[13;2u"]) screen.handleInput?.(key);
  assert.deepEqual(harness.selected, []);
  screen.handleInput?.(ENTER);
  assert.equal(await pending, "continue");
  assert.deepEqual(harness.selected, ["custom-jack-staging"]);
});

test("profile picker: no-match Enter is inert, clearing restores actions, and Escape cancels a search", async () => {
  const harness = makeHarness();
  const pending = showProfilePicker(harness.ctx, harness.port, new AbortController().signal);
  await waitFor(() => harness.screens.length === 1);
  const screen = harness.screens[0]!;
  screen.handleInput?.("create");
  const noMatch = screen.render!(100).map(withoutInputCursor);
  assert.match(noMatch.join("\n"), /^> create/mu);
  assert.deepEqual(noMatch.slice(-4, -1), ["No matching profiles", "", FOOTER]);
  screen.handleInput?.(DOWN);
  screen.handleInput?.(ENTER);
  assert.deepEqual(harness.selected, []);
  assert.deepEqual(harness.created, []);
  screen.handleInput?.("\x15"); // Clear the query with Pi's delete-to-line-start binding.
  const restored = screen.render!(100).join("\n");
  assert.match(restored, /^→ {3}Queued \[queued\]/mu);
  for (const action of ["Create", "Duplicate", "Edit", "Delete"]) assert.ok(restored.includes(action));
  assert.doesNotMatch(restored, /Reload/u);
  screen.handleInput?.("\x1b[200~ASK\r\x07\x1b[201~");
  const pasted = screen.render!(100).map(withoutInputCursor).join("\n");
  assert.match(pasted, /^> ASK +$/mu);
  assert.match(pasted, /^→ ✓ Ask/mu);
  assert.doesNotMatch(pasted, /[\x07\r]/u);
  screen.handleInput?.(ESCAPE);
  assert.equal(await pending, "leave");
  assert.deepEqual(harness.selected, []);
});

test("profile picker: Enter delegates selection to the port and returns continue", async () => {
  const harness = makeHarness();
  const pending = showProfilePicker(harness.ctx, harness.port, new AbortController().signal);
  await waitFor(() => harness.screens.length === 1);
  harness.screens[0]!.handleInput?.(ENTER);
  assert.equal(await pending, "continue");
  assert.deepEqual(harness.selected, ["custom-queued"]);
});

test("profile picker: create uses conservative defaults, toggles registered tools, edits permissions, and does not select", async () => {
  const harness = makeHarness({
    snapshot: defaultSnapshot({ profiles: defaultSnapshot().profiles.slice(0, 3), queuedId: undefined }),
    input: (title, prefill) => title === "Profile name" ? "Picker draft" : title.startsWith("Relative prefix") ? "src" : prefill,
  });
  const pending = showProfilePicker(harness.ctx, harness.port, new AbortController().signal);
  await waitFor(() => harness.screens.length === 1);
  const screen = harness.screens[0]!;
  for (let index = 0; index < 2; index++) screen.handleInput?.(DOWN);
  screen.handleInput?.(ENTER);
  await waitFor(() => harness.screens.length === 2);
  const toolScreen = harness.screens.at(-1)!;
  toolScreen.handleInput?.(ENTER);
  toolScreen.handleInput?.("\x1b[115;5u");
  await waitFor(() => harness.created.length === 1);
  const saved = harness.created[0]!;
  assert.equal(saved.name, "Picker draft");
  assert.deepEqual(saved.tools, ["read"]);
  assert.deepEqual(saved.read, rootRules);
  assert.deepEqual(saved.write, [{ rootId: "files", relativePrefix: "src", effect: "prompt" }]);
  assert.equal(saved.command, "prompt");
  assert.equal(saved.commandNetwork, "approved");
  assert.deepEqual(harness.selected, []);
  screen.handleInput?.(ESCAPE);
  assert.equal(await pending, "leave");
});

test("profile picker: Escape in an unsaved create draft discards it", async () => {
  const harness = makeHarness({ snapshot: defaultSnapshot({ profiles: defaultSnapshot().profiles.slice(0, 3), queuedId: undefined }) });
  const pending = showProfilePicker(harness.ctx, harness.port, new AbortController().signal);
  await waitFor(() => harness.screens.length === 1);
  const screen = harness.screens[0]!;
  for (let index = 0; index < 2; index++) screen.handleInput?.(DOWN);
  screen.handleInput?.(ENTER);
  await waitFor(() => harness.screens.length === 2);
  harness.screens.at(-1)!.handleInput?.(ESCAPE);
  await flush();
  assert.deepEqual(harness.created, []);
  assert.deepEqual(harness.selected, []);
  screen.handleInput?.(ESCAPE);
  assert.equal(await pending, "leave");
});

test("profile picker: duplicate can copy a built-in without selecting the copy", async () => {
  const harness = makeHarness({
    snapshot: defaultSnapshot({ profiles: defaultSnapshot().profiles.slice(0, 3), queuedId: undefined }),
    input: (title) => title === "Duplicate profile name" ? "Ask copy" : undefined,
    select: (title, choices) => title === "Duplicate which profile?" ? "Ask" : choices[0],
  });
  const pending = showProfilePicker(harness.ctx, harness.port, new AbortController().signal);
  await waitFor(() => harness.screens.length === 1);
  const screen = harness.screens[0]!;
  for (let index = 0; index < 3; index++) screen.handleInput?.(DOWN);
  screen.handleInput?.(ENTER);
  await waitFor(() => harness.duplicated.length === 1);
  assert.equal(harness.duplicated[0]!.source.id, "ask");
  assert.equal(harness.duplicated[0]!.name, "Ask copy");
  assert.notEqual(harness.state.profiles.at(-1)!.id, "ask");
  assert.deepEqual(harness.selected, []);
  screen.handleInput?.(ESCAPE);
  assert.equal(await pending, "leave");
});

test("profile picker: built-in edit toggles only permitted tools and saves every other field unchanged", async () => {
  const minimal = profile("minimal", "Minimal", { tools: [] });
  const harness = makeHarness({
    snapshot: defaultSnapshot({ profiles: [profile("write", "Write"), profile("ask", "Ask", { tools: ["read"] }), minimal],
      activeId: "write", queuedId: undefined }),
    select: (title, choices) => title === "Edit which profile?" ? choices.find(choice => choice === "Minimal") : choices[0],
  });
  const pending = showProfilePicker(harness.ctx, harness.port, new AbortController().signal);
  await waitFor(() => harness.screens.length === 1);
  const screen = harness.screens[0]!;
  for (let index = 0; index < 5; index++) screen.handleInput?.(DOWN);
  screen.handleInput?.(ENTER);
  await waitFor(() => harness.screens.length === 2);
  const toolScreen = harness.screens.at(-1)!;
  const themeCallStart = harness.themeCalls.length;
  const toolLines = toolScreen.render!(100);
  const toolRows = toolLines.join("\n");
  assert.equal(toolLines[0], "─".repeat(100));
  assert.deepEqual(toolLines.slice(-3), ["", TOOL_FOOTER, "─".repeat(100)]);
  assert.doesNotMatch(toolRows, /\(read, direct\)/u);
  assert.match(toolRows, /↑↓ navigate/u);
  const toolThemeCalls = harness.themeCalls.slice(themeCallStart);
  assert.ok(toolThemeCalls.some(({ style, text }) => style === "border" && text === "─".repeat(100)));
  assert.ok(toolThemeCalls.some(({ style, text }) => style === "dim" && text.startsWith("Enter toggle") && text.includes("Ctrl+S save") && text.includes("↑↓ navigate")));
  assert.ok(harness.menuScreens.includes("Edit which profile?"), "built-in edit uses the TUI selector component");
  assert.match(toolRows, /read/u);
  assert.match(toolRows, /write/u, "built-in profiles expose the same tool inventory");
  toolScreen.handleInput?.(" ");
  assert.match(toolScreen.render!(100).map(withoutInputCursor).join("\n"), /^> +$/mu, "Space remains searchable rather than toggling a tool");
  toolScreen.handleInput?.("\x15");
  toolScreen.handleInput?.(UP);
  assert.match(toolScreen.render!(100).join("\n"), /^→ {3}write/mu, "tool navigation wraps upward");
  toolScreen.handleInput?.(DOWN);
  assert.match(toolScreen.render!(100).join("\n"), /^→ {3}read/mu, "tool navigation wraps downward");
  toolScreen.handleInput?.(ENTER);
  toolScreen.handleInput?.("\x13");
  await waitFor(() => harness.edited.length === 1);
  assert.equal(harness.edited[0]!.expected.id, "minimal");
  assert.deepEqual(harness.edited[0]!.draft, {
    name: "Minimal", tools: ["read"], read: minimal.read, write: minimal.write,
    command: minimal.command, commandNetwork: minimal.commandNetwork,
  });
  assert.deepEqual(harness.selected, []);
  screen.handleInput?.(ESCAPE);
  assert.equal(await pending, "leave");
});

test("tool editor sorts MCP tools by server, qualifies ambiguous labels, and saves the exact ID", async () => {
  const groupedTools: readonly ToolCapability[] = [
    { ...tools[0]!, id: "mcp_z_shared" },
    { ...tools[1]!, id: "mcp_a_other" },
    { ...tools[0]!, id: "mcp_a_shared" },
    { ...tools[1]!, id: "mcp_z_other" },
  ];
  const snapshot = defaultSnapshot({
    tools: groupedTools,
    toolGroups: { mcp_z_shared: "Shared Docs", mcp_z_other: "Zeta Docs", mcp_a_shared: "Shared Docs", mcp_a_other: "Alpha Docs" },
    toolNames: { mcp_z_shared: "Shared Tool", mcp_a_shared: "Shared Tool", mcp_z_other: "Zeta Other", mcp_a_other: "Alpha Other" },
    toolSources: { mcp_z_shared: "Shared Docs · Pi", mcp_z_other: "Zeta Docs", mcp_a_shared: "Shared Docs · Zed", mcp_a_other: "Alpha Docs", mcp_host_name: "Host Tools" },
    ineligibleToolNames: ["mcp_host_name"],
    profiles: [profile("write", "Write"), profile("ask", "Ask"), profile("minimal", "Minimal")],
    activeId: "write", queuedId: undefined,
  });
  const terminal = { columns: 80, rows: 20 };
  const harness = makeHarness({
    snapshot,
    terminal,
    select: (title, choices) => title === "Edit which profile?" ? choices.find(choice => choice === "Minimal") : choices[0],
  });
  const pending = showProfilePicker(harness.ctx, harness.port, new AbortController().signal);
  await waitFor(() => harness.screens.length === 1);
  const screen = harness.screens[0]!;
  for (let index = 0; index < 5; index++) screen.handleInput?.(DOWN);
  screen.handleInput?.(ENTER);
  await waitFor(() => harness.screens.length === 2);
  const editor = harness.screens.at(-1)!;
  const allRows = editor.render!(80).join("\n");
  assert.ok(allRows.indexOf("Alpha Other [Alpha Docs]") < allRows.indexOf("Shared Tool [Shared Docs · Pi]"));
  assert.ok(allRows.indexOf("Shared Tool [Shared Docs · Pi]") < allRows.indexOf("Shared Tool [Shared Docs · Zed]"));
  assert.ok(allRows.indexOf("Shared Tool [Shared Docs · Zed]") < allRows.indexOf("Zeta Other [Zeta Docs]"));
  assert.match(allRows, /mcp_host_name \[Host Tools\] \[not managed by profiles\]/u);
  assert.doesNotMatch(allRows, /mcp_[az]_/u);
  assert.doesNotMatch(allRows, /✓ mcp_host_name/u);
  const allLines = allRows.split("\n");
  for (const source of ["Alpha Docs", "Shared Docs · Pi", "Shared Docs · Zed", "Zeta Docs", "Host Tools"]) {
    assert.equal(allLines.filter(line => line === source).length, 1, `one compact group heading for ${source}`);
    assert.ok(harness.themeCalls.some(call => call.style === "muted" && call.text === source), `muted group heading for ${source}`);
  }
  const firstGroup = allLines.indexOf("Alpha Docs");
  const footer = allLines.indexOf(TOOL_FOOTER);
  const counter = allLines.findIndex(line => /^\(\d+\/\d+\)$/u.test(line));
  const listViewport = allLines.slice(firstGroup, counter < 0 ? footer - 1 : counter);
  const lastListContent = listViewport.findLastIndex(line => line.length > 0);
  assert.ok(listViewport.slice(0, lastListContent + 1).every(line => line.length > 0), "source groups and tool rows have no blank separators; padding stays at the bottom");

  terminal.rows = 5;
  const shortRows = editor.render!(80).map(withoutInputCursor);
  assert.ok(shortRows.length <= 5);
  assert.ok(shortRows.some((line) => line.startsWith("→")), "short terminal keeps the focused choice visible");
  assert.ok(shortRows.some((line) => /^\(\d+\/\d+\)$/u.test(line)), "short terminal keeps the overflow index when space permits");
  editor.handleInput?.("s");
  editor.handleInput?.("h");
  editor.handleInput?.("a");
  editor.handleInput?.("r");
  editor.handleInput?.("e");
  editor.handleInput?.("d");
  editor.handleInput?.(" ");
  editor.handleInput?.("t");
  editor.handleInput?.("o");
  editor.handleInput?.("o");
  editor.handleInput?.("l");
  const matches = editor.render!(80).join("\n");
  assert.match(matches, /Shared Tool/u);
  assert.doesNotMatch(matches, /Alpha Other|Zeta Other/u);
  editor.handleInput?.("\x15");
  for (const character of "shared docs") editor.handleInput?.(character);
  const sourceMatches = editor.render!(80).join("\n");
  assert.match(sourceMatches, /Shared Tool \[Shared Docs · Pi\]/u, "search includes source labels");
  editor.handleInput?.(ENTER);
  for (const character of "no-such-tool") editor.handleInput?.(character);
  assert.match(editor.render!(80).join("\n"), /No matching tools/u);
  editor.handleInput?.("\x13");
  await waitFor(() => harness.edited.length === 1);
  assert.deepEqual(harness.edited[0]!.draft.tools, ["mcp_z_shared"]);
  screen.handleInput?.(ESCAPE);
  assert.equal(await pending, "leave");
});

test("tool descriptions stay on MCP and extension rows without hiding source or disabled reasons", async () => {
  const pickerTools: readonly ToolCapability[] = [
    { ...tools[0]!, id: "mcp_documented" },
    { ...tools[0]!, id: "mcp_fallback" },
    { ...tools[0]!, id: "extension_documented" },
  ];
  const snapshot = defaultSnapshot({
    tools: pickerTools,
    toolNames: { mcp_documented: "MCP Search", mcp_fallback: "Fallback MCP" },
    toolSources: { mcp_documented: "Docs Server", mcp_fallback: "Docs Server", extension_documented: "Extension", extension_host_only: "Extension" },
    toolDescriptions: { mcp_documented: "Search remote documents", mcp_fallback: "Fallback MCP",
      extension_documented: "Inspect extension records", extension_host_only: "Host metadata" },
    ineligibleToolNames: ["extension_host_only"],
    profiles: [profile("write", "Write"), profile("ask", "Ask"), profile("minimal", "Minimal")],
    activeId: "write", queuedId: undefined,
  });
  const harness = makeHarness({
    snapshot,
    terminal: { columns: 100, rows: 20 },
    select: (title, choices) => title === "Edit which profile?" ? choices.find(choice => choice === "Minimal") : choices[0],
  });
  const controller = new AbortController();
  const pending = showProfilePicker(harness.ctx, harness.port, controller.signal);
  await waitFor(() => harness.screens.length === 1);
  const screen = harness.screens[0]!;
  for (let index = 0; index < 5; index++) screen.handleInput?.(DOWN);
  screen.handleInput?.(ENTER);
  await waitFor(() => harness.screens.length === 2);

  const editor = harness.screens.at(-1)!;
  const lines = editor.render!(100);
  const rendered = lines.join("\n");
  assert.match(rendered, /MCP Search \[Docs Server\] Search remote documents/u);
  assert.match(rendered, /Fallback MCP \[Docs Server\]/u);
  assert.doesNotMatch(rendered, /Fallback MCP \[Docs Server\] Fallback MCP/u, "an MCP name fallback is not repeated as its description");
  assert.match(rendered, /extension_documented \[Extension\] Inspect extension records/u);
  assert.match(rendered, /extension_host_only \[Extension\] \[not managed by profiles\] Host metadata/u);
  for (const label of ["MCP Search", "Fallback MCP", "extension_documented", "extension_host_only"]) {
    assert.equal(lines.filter(line => line.includes(label)).length, 1, `${label} uses one list row`);
  }
  assert.ok(harness.themeCalls.some(call => call.style === "muted" && call.text.includes("Search remote documents")), "descriptions use muted styling");

  controller.abort();
  assert.equal(await pending, "leave");
});

test("tool editor keeps a fixed visual viewport while scrolling grouped tools across resize and wrap", async () => {
  const builtIns = Array.from({ length: 4 }, (_, index) => `builtin_${String(index).padStart(2, "0")}`);
  const alpha = Array.from({ length: 5 }, (_, index) => `alpha_${String(index).padStart(2, "0")}`);
  const beta = Array.from({ length: 5 }, (_, index) => `beta_${String(index).padStart(2, "0")}`);
  const gamma = Array.from({ length: 4 }, (_, index) => `gamma_${String(index).padStart(2, "0")}`);
  const expected = [...builtIns, ...alpha, ...beta, ...gamma];
  const groupedTools: readonly ToolCapability[] = expected.map(id => ({
    id, kind: "read", operations: ["read"], execution: "policy-backed", exposure: "direct",
  }));
  const toolSources = Object.fromEntries([
    ...builtIns.map(id => [id, "built-in"]), ...alpha.map(id => [id, "alpha tools"]),
    ...beta.map(id => [id, "beta tools"]), ...gamma.map(id => [id, "gamma tools"]),
  ]);
  const terminal = { columns: 56, rows: 16 };
  const harness = makeHarness({
    terminal,
    snapshot: defaultSnapshot({ tools: groupedTools, toolSources, builtInToolIds: builtIns,
      profiles: [profile("write", "Write"), profile("ask", "Ask"), profile("minimal", "Minimal")], activeId: "write", queuedId: undefined }),
    select: (title, choices) => title === "Edit which profile?" ? "Minimal" : choices[0],
  });
  const pending = showProfilePicker(harness.ctx, harness.port, new AbortController().signal);
  await waitFor(() => harness.screens.length === 1);
  const main = harness.screens[0]!;
  for (let index = 0; index < 5; index++) main.handleInput?.(DOWN);
  main.handleInput?.(ENTER);
  await waitFor(() => harness.screens.length === 2);
  const editor = harness.screens.at(-1)!;
  const frame = () => editor.render!(80).map(withoutInputCursor);
  for (let index = 0; index <= expected.length; index++) {
    const lines = frame();
    assert.equal(lines.length, 16, "scrolling must keep a fixed frame height");
    assert.equal(lines[0], "─".repeat(56));
    assert.equal(lines[13], "");
    assert.equal(lines[14], TOOL_FOOTER, "footer row must not move at group boundaries");
    assert.equal(lines[15], "─".repeat(56));
    assert.equal(lines[12], `(${(index % expected.length) + 1}/${expected.length})`, "counter stays below the fixed list viewport");
    const focused = lines.find(line => line.startsWith("→"));
    assert.ok(focused?.includes(expected[index % expected.length]!), `focused tool ${expected[index % expected.length]} remains visible`);
    const list = lines.slice(4, 12);
    const lastContent = list.findLastIndex(line => line.length > 0);
    assert.ok(lastContent >= 0 && list.slice(0, lastContent + 1).every(line => line.length > 0), "padding appears only at the bottom of the viewport");
    if (index < expected.length) editor.handleInput?.(DOWN);
  }

  terminal.columns = 18;
  terminal.rows = 7;
  editor.handleInput?.(UP);
  const shortLines = frame();
  assert.equal(shortLines.length, 7, "narrow short terminals retain the bounded viewport height");
  assert.ok(shortLines[6]?.startsWith("Enter toggle"), "the clipped footer remains in its fixed row");
  assert.equal(shortLines[5], `(${expected.length}/${expected.length})`);
  assert.ok(shortLines.some(line => line.startsWith("→") && line.includes(expected.at(-1)!)), "wrap keeps the last tool focused and visible");
  editor.handleInput?.(ENTER);
  editor.handleInput?.("\x13");
  await waitFor(() => harness.edited.length === 1);
  assert.deepEqual(harness.edited[0]!.draft.tools, [expected.at(-1)], "selection still commits the exact policy ID");
  main.handleInput?.(ESCAPE);
  assert.equal(await pending, "leave");
});

test("profile subchooser searches stable IDs without gaps and commits the exact ID", async () => {
  const first = profile("a-target", "Twin");
  const second = profile("z-target", "Twin");
  const harness = makeHarness({
    snapshot: defaultSnapshot({ profiles: [...defaultSnapshot().profiles.slice(0, 3), first, second], activeId: "write", queuedId: undefined }),
    select: (title, choices) => title === "Profile permissions" ? "Save" : choices[0],
    deferSelectTitles: ["Edit which profile?"],
  });
  const pending = showProfilePicker(harness.ctx, harness.port, new AbortController().signal);
  await waitFor(() => harness.screens.length === 1);
  const main = harness.screens[0]!;
  for (let index = 0; index < 7; index++) main.handleInput?.(DOWN);
  main.handleInput?.(ENTER);
  await waitFor(() => harness.screens.length === 2);
  const chooser = harness.screens.at(-1)!;
  const lines = chooser.render!(100).map(withoutInputCursor);
  const title = lines.indexOf("Edit which profile?");
  assert.equal(lines[title + 2], "", "chooser has one blank row after its search prompt");
  assert.ok(lines.slice(title + 3, title + 8).every((line) => line.length > 0), "profile rows have no blank rows between them");
  chooser.handleInput?.(UP);
  assert.match(chooser.render!(100).join("\n"), /^→ {3}Twin \[z-target\]/mu, "submenu navigation wraps upward");
  for (const character of "z-target") chooser.handleInput?.(character);
  chooser.handleInput?.(ENTER);
  await waitFor(() => harness.screens.length === 2);
  harness.screens.at(-1)!.handleInput?.("\x13");
  await waitFor(() => harness.edited.length === 1);
  assert.equal(harness.edited[0]!.expected.id, "z-target");
  main.handleInput?.(ESCAPE);
  assert.equal(await pending, "leave");
});

test("overflow counters sit below bounded main, profile, and tool lists", async () => {
  const profiles = [
    ...defaultSnapshot().profiles.slice(0, 3),
    ...Array.from({ length: 14 }, (_, index) => profile(`custom-${String(index).padStart(2, "0")}`, `Custom ${index}`)),
  ];
  const manyTools: readonly ToolCapability[] = Array.from({ length: 14 }, (_, index) => ({
    id: `tool_${String(index).padStart(2, "0")}`, kind: "read", operations: ["read"], execution: "policy-backed", exposure: "direct",
  }));
  const terminal = { columns: 100, rows: 20 };
  const harness = makeHarness({
    terminal,
    snapshot: defaultSnapshot({ profiles, tools: manyTools, activeId: "write", queuedId: undefined }),
    deferSelectTitles: ["Edit which profile?"],
  });
  const pending = showProfilePicker(harness.ctx, harness.port, new AbortController().signal);
  await waitFor(() => harness.screens.length === 1);
  const main = harness.screens[0]!;
  const mainRows = main.render!(100).map(withoutInputCursor);
  const mainPosition = mainRows.findIndex((line) => /^\(\d+\/\d+\)$/u.test(line));
  assert.equal(mainRows[mainPosition], "(1/21)");
  assert.ok(mainPosition > 0 && mainPosition < mainRows.indexOf(FOOTER), "main position appears below visible rows");
  assert.ok(mainRows.slice(0, mainPosition).filter((line) => line.startsWith("  ") || line.startsWith("→")).length <= 9);

  for (let index = 0; index < 19; index++) main.handleInput?.(DOWN);
  main.handleInput?.(ENTER);
  await waitFor(() => harness.screens.length === 2);
  const chooser = harness.screens.at(-1)!;
  const profileRows = chooser.render!(100).map(withoutInputCursor);
  const profilePosition = profileRows.findIndex((line) => /^\(\d+\/\d+\)$/u.test(line));
  assert.equal(profileRows[profilePosition], "(1/17)");
  assert.ok(profilePosition > 0 && profileRows[profilePosition - 1]?.includes("Custom"), "profile position follows the visible window");
  for (const character of "write") chooser.handleInput?.(character);
  chooser.handleInput?.(ENTER);
  await waitFor(() => harness.screens.length === 2 && harness.screens.at(-1) !== chooser);
  const editor = harness.screens.at(-1)!;
  const toolRows = editor.render!(100).map(withoutInputCursor);
  const toolPosition = toolRows.findIndex((line) => /^\(\d+\/\d+\)$/u.test(line));
  assert.equal(toolRows[toolPosition], "(1/14)");
  assert.ok(toolPosition > 0 && toolPosition < toolRows.indexOf(TOOL_FOOTER), "tool position appears below visible rows");
  editor.handleInput?.("\x13");
  await waitFor(() => harness.edited.length === 1);
  main.handleInput?.(ESCAPE);
  assert.equal(await pending, "leave");
});

test("host-only names remain display-only and do not replace a saved unavailable policy ID", async () => {
  const snapshot = defaultSnapshot({
    profiles: [profile("write", "Write"), profile("ask", "Ask"), profile("minimal", "Minimal", { tools: ["legacy_id"] })],
    tools: [], ineligibleToolNames: ["legacy_id"], toolSources: { legacy_id: "old-extension" }, activeId: "write", queuedId: undefined,
  });
  const harness = makeHarness({ snapshot, select: (title, choices) => title === "Edit which profile?" ? "Minimal" : choices[0] });
  const pending = showProfilePicker(harness.ctx, harness.port, new AbortController().signal);
  await waitFor(() => harness.screens.length === 1);
  const main = harness.screens[0]!;
  for (let index = 0; index < 5; index++) main.handleInput?.(DOWN);
  main.handleInput?.(ENTER);
  await waitFor(() => harness.screens.length === 2);
  const editor = harness.screens.at(-1)!;
  const initial = editor.render!(100).join("\n");
  assert.match(initial, /legacy_id \[old-extension\] \[not managed by profiles\]/u);
  assert.match(initial, /✓ legacy_id \[old-extension\] \[unavailable; saved policy ID preserved\]/u);
  for (const character of "not managed") editor.handleInput?.(character);
  assert.doesNotMatch(editor.render!(100).join("\n"), /unavailable; saved policy ID/u);
  editor.handleInput?.(ENTER);
  editor.handleInput?.("\x13");
  await waitFor(() => harness.edited.length === 1);
  assert.deepEqual(harness.edited[0]!.draft.tools, ["legacy_id"]);
  main.handleInput?.(ESCAPE);
  assert.equal(await pending, "leave");
});

test("profile picker: cancelling a built-in tool edit saves nothing", async () => {
  const harness = makeHarness({
    snapshot: defaultSnapshot({ profiles: defaultSnapshot().profiles.slice(0, 3), activeId: "write", queuedId: undefined }),
    select: (title, choices) => title === "Edit which profile?" ? "Minimal" : choices[0],
  });
  const pending = showProfilePicker(harness.ctx, harness.port, new AbortController().signal);
  await waitFor(() => harness.screens.length === 1);
  const screen = harness.screens[0]!;
  for (let index = 0; index < 5; index++) screen.handleInput?.(DOWN);
  screen.handleInput?.(ENTER);
  await waitFor(() => harness.screens.length === 2);
  harness.screens.at(-1)!.handleInput?.(ESCAPE);
  await flush();
  assert.deepEqual(harness.edited, []);
  screen.handleInput?.(ESCAPE);
  assert.equal(await pending, "leave");
});

test("profile picker: edit preserves unavailable selected tools and stable ID", async () => {
  const custom = profile("custom-edit", "Editable", { tools: ["read", "subagents"] });
  const harness = makeHarness({
    snapshot: defaultSnapshot({ profiles: [...defaultSnapshot().profiles.slice(0, 3), custom], activeId: custom.id, queuedId: undefined }),
    input: (title, prefill) => title === "Profile name" ? "Edited" : prefill,
    select: (title, choices) => title === "Edit which profile?" ? "Editable" : title === "Profile permissions" ? "Save" : choices[0],
  });
  const pending = showProfilePicker(harness.ctx, harness.port, new AbortController().signal);
  await waitFor(() => harness.screens.length === 1);
  const screen = harness.screens[0]!;
  for (let index = 0; index < 3; index++) screen.handleInput?.(DOWN);
  screen.handleInput?.(ENTER);
  await waitFor(() => harness.screens.length === 2);
  const toolScreen = harness.screens.at(-1)!;
  toolScreen.handleInput?.("\x13");
  await waitFor(() => harness.edited.length === 1);
  assert.equal(harness.edited[0]!.expected.id, "custom-edit");
  assert.equal(harness.edited[0]!.draft.name, "Edited");
  assert.deepEqual(harness.edited[0]!.draft.tools, ["read", "subagents"]);
  assert.match(screen.render!(100).join("\n"), /Saved Edited\./u);
  assert.doesNotMatch(screen.render!(100).join("\n"), /scheduled before the next run/u);
  assert.deepEqual(harness.selected, []);
  screen.handleInput?.(ESCAPE);
  assert.equal(await pending, "leave");
});

test("profile picker: active edit keeps a different queued profile in the success message", async () => {
  const active = profile("custom-a", "A");
  const queued = profile("custom-b", "B");
  const harness = makeHarness({
    snapshot: defaultSnapshot({
      profiles: [...defaultSnapshot().profiles.slice(0, 3), active, queued],
      activeId: active.id,
      queuedId: queued.id,
    }),
    input: (title, prefill) => title === "Profile name" ? "Edited A" : prefill,
    select: (title, choices) => title === "Edit which profile?" ? "A" : title === "Profile permissions" ? "Save" : choices[0],
  });
  const pending = showProfilePicker(harness.ctx, harness.port, new AbortController().signal);
  await waitFor(() => harness.screens.length === 1);
  const screen = harness.screens[0]!;
  for (let index = 0; index < 3; index++) screen.handleInput?.(DOWN);
  screen.handleInput?.(ENTER);
  await waitFor(() => harness.screens.length === 2);
  const toolScreen = harness.screens.at(-1)!;
  toolScreen.handleInput?.("\x13");
  await waitFor(() => harness.edited.length === 1);
  assert.equal(harness.state.activeId, active.id);
  assert.equal(harness.state.queuedId, queued.id);
  assert.deepEqual(screen.render!(100).slice(-4), [
    "Saved Edited A. B is still queued for the next run.", "", FOOTER, "─".repeat(100),
  ]);
  assert.deepEqual(harness.selected, []);
  screen.handleInput?.(ESCAPE);
  assert.equal(await pending, "leave");
});

test("profile picker: queued edit explanation uses the refreshed snapshot", async () => {
  const custom = profile("custom-edit", "Editable");
  const harness = makeHarness({
    snapshot: defaultSnapshot({ profiles: [...defaultSnapshot().profiles.slice(0, 3), custom], activeId: custom.id, queuedId: undefined }),
    input: (title, prefill) => title === "Profile name" ? "Edited" : prefill,
    select: (title, choices) => title === "Edit which profile?" ? "Editable" : title === "Profile permissions" ? "Save" : choices[0],
    queueEditedProfile: true,
  });
  const pending = showProfilePicker(harness.ctx, harness.port, new AbortController().signal);
  await waitFor(() => harness.screens.length === 1);
  const screen = harness.screens[0]!;
  for (let index = 0; index < 3; index++) screen.handleInput?.(DOWN);
  screen.handleInput?.(ENTER);
  await waitFor(() => harness.screens.length === 2);
  const toolScreen = harness.screens.at(-1)!;
  toolScreen.handleInput?.("\x13");
  await waitFor(() => harness.edited.length === 1);
  assert.equal(harness.state.queuedId, "custom-edit");
  assert.match(screen.render!(100).join("\n"), /queued choice will use the updated definition on the next run/u);
  assert.deepEqual(harness.selected, []);
  screen.handleInput?.(ESCAPE);
  assert.equal(await pending, "leave");
});

test("profile picker: delete asks once and explains active, queued, and remembered effects", async () => {
  const custom = profile("custom-delete", "Remove me");
  const harness = makeHarness({
    snapshot: defaultSnapshot({ profiles: [...defaultSnapshot().profiles.slice(0, 3), custom], activeId: custom.id, queuedId: custom.id, rememberedId: custom.id }),
    confirm: () => true,
  });
  const pending = showProfilePicker(harness.ctx, harness.port, new AbortController().signal);
  await waitFor(() => harness.screens.length === 1);
  const screen = harness.screens[0]!;
  for (let index = 0; index < 4; index++) screen.handleInput?.(DOWN);
  screen.handleInput?.(ENTER);
  await waitFor(() => harness.deleted.length === 1);
  assert.equal(harness.confirmations.length, 1);
  assert.match(harness.confirmations[0]!.message, /running response keeps its current policy.*replacement is required before the next run/u);
  assert.match(harness.confirmations[0]!.message, /queued for this chat; a replacement is required before the next run/u);
  assert.match(harness.confirmations[0]!.message, /new chats will use Ask/u);
  assert.deepEqual(harness.selected, []);
  screen.handleInput?.(ESCAPE);
  assert.equal(await pending, "leave");
});
