import test from "node:test";
import { CustomEditor } from "@earendil-works/pi-coding-agent";
import { realpath } from "node:fs/promises";
import { temporaryProject } from "./fixtures.ts";
import assert from "node:assert/strict";
import type { ExtensionContext } from "../../../core/pi/index.ts";
import { createRootRetryUI } from "../../../extensions/sandbox/escalation-ui.ts";
import { EscalationAuthority, type RetryApprovalRequest } from "../../../extensions/sandbox/escalation.ts";
import { fingerprintJson } from "../../../core/policy/bindings.ts";
import type { OperationRequest } from "../../../core/policy/index.ts";

const request: RetryApprovalRequest = {
  requestId: "blocked-id", agentId: "child", policyRevision: "revision-7", operationFingerprint: "fingerprint",
  restriction: { backend: "seatbelt", evidence: "verified restriction" },
  requested: { paths: [{ path: "/requested/path", access: "write" }], hosts: ["example.test"] },
  command: "exact command", cwd: "/staged/child", reason: "explicit reason",
};

test("Pi cannot launch when the public widget renderer is unavailable", async t => {
  const directory = await realpath(await temporaryProject(t));
  let mounted = 0, launches = 0;
  const controller = new AbortController();
  const context = { hasUI: true, mode: "tui", ui: { setWidget(_key: string, factory: unknown) { if (factory) mounted++; }, onTerminalInput() { return () => {}; } } } as unknown as ExtensionContext;
  const authority = new EscalationAuthority(async id => id === request.agentId);
  authority.bindRoot(createRootRetryUI(context), controller.signal);
  const operation: OperationRequest = { id: "attempt", agentId: request.agentId, toolId: "bash", operation: "command",
    target: { kind: "command", copyId: "copy", cwd: { workspaceId: "ws", rootId: "root", path: "" } },
    parameters: { command: request.command, scope: { cwd: request.cwd } } };
  const id = await authority.report({ request: { ...request, requested: { ...request.requested, paths: [{ path: directory, access: "write" }] }, operationFingerprint: fingerprintJson(operation) }, operation,
    command: request.command, cwd: request.cwd, signal: controller.signal, async revalidate() {},
    async execute() { launches++; return { text: "unexpected launch" }; } });
  const attempt = () => authority.retry(request.agentId, id, request.reason, undefined, undefined, async () => {});
  await assert.rejects(attempt(), error => {
    assert.ok(error instanceof Error);
    assert.match(error.message, /cannot verify unobscured review/);
    assert.match(error.message, /additional access \(not granted\).*read \+ write.*example\.test/);
    return true;
  });
  await assert.rejects(attempt(), /spent/);
  assert.equal(mounted, 1, "a missing widget renderer cannot arm or accept input");
  assert.equal(launches, 0);
});

test("RPC never authorizes; cancellation is distinct from unavailability", async () => {
  const context = { hasUI: true, mode: "rpc", ui: { select() { assert.fail("generic UI is not consent"); } } } as unknown as ExtensionContext;
  const ui = createRootRetryUI(context);
  await assert.rejects(ui.requestRetry(request, new AbortController().signal), /no trusted ACP/);
  await assert.rejects(ui.requestRetry(request, AbortSignal.abort()), /cancelled/);
});


function fullscreenFixture() {
  const editor: object = Object.create(CustomEditor.prototype);
  let focus = editor, overlay = false, listener: ((key: string) => unknown) | undefined;
  let widget: { render(width: number): readonly string[]; dispose(): void } | undefined;
  let screen: string[] = [], removals = 0;
  const terminal = { columns: 92, rows: 24 };
  const tui = { mode: "fullscreen", terminal, get hasOverlayEntries() { return overlay; }, hasOverlay: () => overlay,
    getFocusedComponent: () => focus, getScreenLines: () => screen, requestRender() {} };
  const context = { mode: "tui", hasUI: true, ui: {
    setWidget(_id: string, factory?: (tui: unknown) => typeof widget, opts?: { placement: string }) {
      if (factory) { assert.equal(opts?.placement, "aboveEditor"); widget = factory(tui); }
      else { removals++; widget?.dispose(); widget = undefined; }
    },
    onTerminalInput(handler: typeof listener) { listener = handler; return () => { listener = undefined; }; },
    setEditorText() { assert.fail("approval must not modify the draft"); },
    custom() { assert.fail("approval must not steal focus"); },
  } } as unknown as ExtensionContext;
  return { context, terminal, key: (key: string) => listener?.(key), obscure: () => { overlay = true; },
    unfocus: () => { focus = {}; }, dispose: () => widget?.dispose(), get removals() { return removals; },
    frame(clip = false) {
      const lines = [...widget?.render(terminal.columns) ?? []];
      screen = [...(clip ? lines.slice(1) : lines), ...Array<string>(terminal.rows).fill("")].slice(0, terminal.rows);
      return lines.join("\n");
    },
  };
}
const alt = (letter: string) => `\u001b${letter}`;
function arm(f: ReturnType<typeof fullscreenFixture>): string {
  let text = "";
  for (let i = 0; i < 100; i++) {
    const screen = f.frame(); text += screen + "\n";
    if (screen.includes("End of review")) { assert.deepEqual(f.key(alt("a")), { consume: true }); return text; }
    assert.deepEqual(f.key(alt("n")), { consume: true });
  }
  throw new Error("No final review frame");
}

test("passive fullscreen widget requires every page and a visible armed frame", async () => {
  const f = fullscreenFixture();
  const result = createRootRetryUI(f.context).requestRetry({ ...request, command: "printf x ".repeat(120) }, new AbortController().signal);
  assert.equal(f.key("draft text"), undefined);
  f.frame(); f.key(alt("y")); // No default or early affirmative.
  const text = arm(f);
  for (const detail of ["additional access", "read + write", "may already have changed state", "End of review"]) assert.ok(text.includes(detail), detail);
  assert.equal(f.key(alt("y")), undefined, "queued affirmative cannot see the armed frame");
  f.frame(); assert.deepEqual(f.key(alt("y")), { consume: true });
  assert.equal((await result).kind, "allow-once");
  assert.equal(f.removals, 1);
  assert.equal(f.key(alt("y")), undefined);
});

test("late non-capturing overlay prevents launch even though editor focus and last screen are unchanged", async () => {
  const f = fullscreenFixture(), controller = new AbortController();
  const authority = new EscalationAuthority(async () => true);
  authority.bindRoot(createRootRetryUI(f.context), controller.signal);
  const operation: OperationRequest = { id: "attempt", agentId: request.agentId, toolId: "bash", operation: "command",
    target: { kind: "command", copyId: "copy", cwd: { workspaceId: "ws", rootId: "root", path: "" } },
    parameters: { command: request.command, scope: { cwd: request.cwd } } };
  let launches = 0;
  const id = await authority.report({ request: { ...request, requested: { paths: [], hosts: ["example.test"] }, operationFingerprint: fingerprintJson(operation) },
    operation, command: request.command, cwd: request.cwd, signal: controller.signal, async revalidate() {},
    async execute() { launches++; return { text: "unexpected launch" }; } });
  const pending = authority.retry(request.agentId, id, request.reason, undefined, undefined, async () => {});
  await new Promise(resolve => setImmediate(resolve));
  arm(f); assert.match(f.frame(), /Armed/);
  f.obscure(); assert.equal(f.key(alt("y")), undefined);
  await assert.rejects(pending, /unobscured review/);
  assert.equal(launches, 0);
});

test("clipping, resize, foreign focus and disposal invalidate or close review without consuming unrelated input", async () => {
  for (const mode of ["clip", "resize", "focus", "dispose", "abort"] as const) {
    const f = fullscreenFixture(), controller = new AbortController();
    const pending = createRootRetryUI(f.context).requestRetry(request, controller.signal);
    arm(f); f.frame();
    if (mode === "clip") f.frame(true);
    if (mode === "resize") f.terminal.columns--;
    if (mode === "focus") f.unfocus();
    if (mode === "dispose") f.dispose();
    if (mode === "abort") controller.abort();
    assert.equal(f.key(alt("y")), undefined);
    if (mode === "clip" || mode === "resize") controller.abort();
    await assert.rejects(pending, /unavailable|cancelled/);
  }
});
