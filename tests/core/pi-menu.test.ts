import assert from "node:assert/strict";
import test from "node:test";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { confirmMenu, selectMenu } from "../../core/pi/menu.ts";

type MenuComponent = {
  render(width: number): string[];
  handleInput(data: string): void;
  dispose(): void;
};
type Action = "tui.select.up" | "tui.select.down" | "tui.select.confirm" | "tui.select.cancel";
type MenuFactory = (
  tui: unknown,
  theme: { fg(color: string, text: string): string },
  keybindings: { matches(data: string, action: Action): boolean; getKeys(action: Action): string[] },
  done: (result: unknown) => void,
) => MenuComponent;

function makeHarness({
  mode = "tui",
  rows = 24,
  contextSignal,
  nativeSelection,
  nativeConfirmation = false,
  keyMatches = () => false,
}: {
  mode?: string;
  rows?: number;
  contextSignal?: AbortSignal;
  nativeSelection?: string;
  nativeConfirmation?: boolean;
  keyMatches?: (data: string, action: Action) => boolean;
} = {}) {
  const selectCalls: Array<{ title: string; options: string[]; opts?: unknown }> = [];
  const confirmCalls: Array<{ title: string; message: string; opts?: unknown }> = [];
  let component: MenuComponent | undefined;
  const context = {
    mode,
    signal: contextSignal,
    ui: {
      select: async (title: string, options: string[], opts?: unknown) => {
        selectCalls.push({ title, options, opts });
        return nativeSelection;
      },
      confirm: async (title: string, message: string, opts?: unknown) => {
        confirmCalls.push({ title, message, opts });
        return nativeConfirmation;
      },
      custom: (factory: MenuFactory) => new Promise<unknown>((resolve) => {
        component = factory(
          { terminal: { rows } },
          { fg: (color, text) => `<${color}>${text}</${color}>` },
          {
            matches: (data, action) => keyMatches(data, action),
            getKeys: (action) => action === "tui.select.confirm" ? ["x"] : action === "tui.select.cancel" ? ["q"] : [],
          },
          resolve,
        );
      }),
    },
  } as unknown as ExtensionContext;
  return {
    context,
    selectCalls,
    confirmCalls,
    get component() {
      assert.ok(component, "custom menu should have been created");
      return component;
    },
  };
}

test("native mode delegates select and confirm with original values and options", async () => {
  const harness = makeHarness({ mode: "rpc", nativeSelection: "literal value", nativeConfirmation: true });
  const options = ["first", "literal value", "first"];
  const selectOptions = { timeout: 50 };
  assert.equal(await selectMenu(harness.context, "Select", options, selectOptions), "literal value");
  assert.equal(await confirmMenu(harness.context, "Confirm", "Proceed?"), true);
  assert.deepEqual(harness.selectCalls, [{ title: "Select", options, opts: { timeout: 50 } }]);
  assert.deepEqual(harness.confirmCalls, [{ title: "Confirm", message: "Proceed?", opts: undefined }]);
});

test("TUI renders themed, multiline, control-safe literals and returns the exact option", async () => {
  const harness = makeHarness();
  const exactValue = "raw\u001b[31m\u0007";
  const result = selectMenu(harness.context, "Title\nSecond line", [exactValue, "Other"]);
  const view = harness.component.render(48);
  const rendered = view.join("\n");

  assert.ok(view[0]?.startsWith("<border>─"));
  assert.ok(view.at(-1)?.startsWith("<border>─"));
  assert.ok(rendered.includes("<accent>Title</accent>"));
  assert.ok(rendered.includes("<accent>Second line</accent>"));
  assert.ok(rendered.includes("<accent>→ raw␛[31m�</accent>"));
  assert.ok(rendered.includes("\n\n<text>  Other</text>"));
  assert.ok(rendered.includes("<muted>Enter/x select · Esc/q cancel · ↑↓ navigate</muted>"));
  assert.equal(view.at(-3), "", "blank spacer precedes the muted footer");
  assert.doesNotMatch(view.join(""), /[\u0000-\u001f\u007f-\u009f]/u);
  assert.match(rendered, /↑↓ navigate/u);
  assert.doesNotMatch(rendered, /\bj\b|\bk\b/u);

  harness.component.handleInput("\x1b[B");
  harness.component.handleInput("\r");
  assert.equal(await result, "Other");
});

test("hidden j/k and configured keybindings move focus; Escape cancels", async () => {
  const harness = makeHarness({ keyMatches: (data, action) => data === "x" && action === "tui.select.down" });
  const result = selectMenu(harness.context, "Choose", ["one", "two"]);
  harness.component.handleInput("j");
  harness.component.handleInput("k");
  harness.component.handleInput("x");
  harness.component.handleInput("\r");
  assert.equal(await result, "two");

  const cancelled = makeHarness();
  const cancellation = selectMenu(cancelled.context, "Choose", ["one"]);
  cancelled.component.handleInput("\x1b");
  assert.equal(await cancellation, undefined);
});

test("large option lists use a ten-item window and show the current position", async () => {
  const harness = makeHarness({ rows: 40 });
  const options = Array.from({ length: 12 }, (_, index) => `choice ${index + 1}`);
  const result = selectMenu(harness.context, "Choose", options);
  assert.ok(harness.component.render(40).join("\n").includes("1/12"));
  for (let index = 0; index < 10; index++) harness.component.handleInput("j");
  assert.ok(harness.component.render(40).join("\n").includes("11/12"));
  harness.component.handleInput("\r");
  assert.equal(await result, options[10]);
});

test("confirm uses explicit Yes/No choices and cancellation is not confirmation", async () => {
  const no = makeHarness();
  const declined = confirmMenu(no.context, "Remove?", "This cannot be undone.");
  assert.ok(no.component.render(40).join("\n").includes("Remove?"));
  assert.ok(no.component.render(40).join("\n").includes("This cannot be undone."));
  no.component.handleInput("j");
  no.component.handleInput("\r");
  assert.equal(await declined, false);

  const cancelled = makeHarness();
  const cancellation = confirmMenu(cancelled.context, "Remove?", "Proceed?");
  cancelled.component.handleInput("\x1b");
  assert.equal(await cancellation, false);
});

test("abort signals and component disposal both resolve the TUI menu as cancelled", async () => {
  const controller = new AbortController();
  const aborted = makeHarness({ contextSignal: controller.signal });
  const abortResult = selectMenu(aborted.context, "Choose", ["one"]);
  controller.abort();
  assert.equal(await abortResult, undefined);

  const disposed = makeHarness();
  const disposeResult = selectMenu(disposed.context, "Choose", ["one"]);
  disposed.component.dispose();
  assert.equal(await disposeResult, undefined);
});

test("timeouts use native dialogs, and undersized TUI layouts fall back to native select", async () => {
  const timed = makeHarness({ nativeSelection: "native" });
  const timeoutOptions = { timeout: 0 };
  assert.equal(await selectMenu(timed.context, "Choose", ["custom"], timeoutOptions), "native");
  assert.equal(timed.selectCalls.length, 1);
  assert.deepEqual(timed.selectCalls[0]?.opts, timeoutOptions);

  const tiny = makeHarness({ rows: 3, nativeSelection: "fallback" });
  const fallback = selectMenu(tiny.context, "Choose", ["one", "two"]);
  assert.deepEqual(tiny.component.render(30), []);
  assert.equal(await fallback, "fallback");
  assert.equal(tiny.selectCalls.length, 1);
});
