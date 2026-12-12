import assert from "node:assert/strict";
import test from "node:test";
import { CustomEditor } from "@earendil-works/pi-coding-agent";
import { createEventChannel } from "../../../core/events.ts";
import type { HarnessEvents, HarnessRuntime } from "../../../core/runtime/index.ts";
import type { AgentRecord } from "../../../core/sessions/index.ts";
import type { ExtensionAPI, ExtensionContext } from "../../../core/pi/index.ts";
import { FLEET_WIDGET, fleetSummary, installFleetView } from "../../../extensions/subagents/view/fleet.ts";
import { COMPLETION_CARD_TYPE, completionLines, completionNotifier, type CompletionCard } from "../../../extensions/subagents/view/completion.ts";

const tick = async () => { for (let i = 0; i < 4; i++) await new Promise<void>(resolve => setImmediate(resolve)); };
const KEY = { down: "\x1b[B", up: "\x1b[A", left: "\x1b[D", enter: "\r", esc: "\x1b", downRelease: "\x1b[1;1:3B" };
type Widget = { render(width: number): string[] };
type Factory = (tui: object, theme: object) => Widget;
type Handler = (data: string) => { consume?: boolean } | undefined;

function fixture(count = 2) {
  const channel = createEventChannel<HarnessEvents>();
  const root = { id: "root", status: "running", updatedAt: "now" } as AgentRecord;
  const agents: AgentRecord[] = Array.from({ length: count }, (_, index) => ({
    id: `internal-id-${index}`, parentId: "root", name: `worker${index}`, task: `Task ${index}`, status: index === 1 ? "waiting-approval" : "running",
    activeRunId: `run-${index}`, updatedAt: new Date(Date.now() - index * 1000).toISOString(),
  }) as AgentRecord);
  const runtime = {
    scope: { agentId: "root", rootAgentId: "root" }, events: channel.source,
    sessions: {
      listAgents: async () => [root, ...agents],
      requireAgent: async (id: string) => { const found = id === "root" ? root : agents.find(agent => agent.id === id); if (!found) throw new Error("missing"); return found; },
    },
    approvals: { pendingFor: async () => [] },
  } as unknown as HarnessRuntime;
  let factory: Factory | undefined;
  let handler: Handler | undefined;
  let editorText = "";
  let overlay = false;
  const editor = Object.create(CustomEditor.prototype) as object;
  let focused: object = editor;
  const tui = { getFocusedComponent: () => focused, hasOverlay: () => overlay, requestRender() {} };
  const theme = { fg: (_color: string, text: string) => text };
  const ctx = {
    hasUI: true,
    sessionManager: { getSessionId: () => "session" },
    ui: {
      setWidget(key: string, value: Factory | undefined) { assert.equal(key, FLEET_WIDGET); factory = value; },
      onTerminalInput(next: Handler) { handler = next; return () => { handler = undefined; }; },
      getEditorText: () => editorText,
    },
  } as unknown as ExtensionContext;
  const opened: string[] = [];
  const lifetime = new AbortController();
  const dispose = installFleetView(runtime, ctx, id => opened.push(id), lifetime.signal);
  let widget: Widget | undefined;
  return {
    agents, opened, channel, dispose, lifetime,
    get factory() { return factory; },
    lines(width = 80) { if (!factory) return []; widget ??= factory(tui, theme); return widget.render(width); },
    key(data: string) { this.lines(); return handler?.(data); }, // Pi paints the widget before input arrives.
    rawKey(data: string) { return handler?.(data); }, // Buffered input that arrives before a repaint.
    setEditor(text: string) { editorText = text; },
    setOverlay(value: boolean) { overlay = value; },
    unfocus() { focused = {}; }, refocus() { focused = editor; },
  };
}

test("fleet widget is hidden when there are no child agents", async () => {
  const f = fixture(0);
  await tick();
  assert.equal(f.factory, undefined);
  assert.equal(f.key(KEY.down), undefined, "no list, no consumed keys");
  f.dispose();
});

test("collapsed summary counts running and approval agents and never shows raw IDs", async () => {
  const f = fixture();
  await tick();
  assert.deepEqual(f.lines(), [" ● main · 2 agents (1 running, 1 needs approval) · ↓ manage"]);
  assert.equal(fleetSummary([{ id: "x", name: "a", kind: "done", model: "m" }]), " ● main · 1 agent · ↓ manage");
  assert.doesNotMatch(f.lines().join("\n"), /internal-id/);
  f.dispose();
});

test("expanded list renders rows with selection and hint; ↑ past the first agent collapses", async () => {
  const f = fixture();
  await tick();
  assert.deepEqual(f.key(KEY.down), { consume: true });
  let lines = f.lines();
  assert.equal(lines[0], "   main");
  assert.match(lines[1]!, /^ ▸ . worker0 +running/);
  assert.match(lines[2]!, /^   ! worker1 +approval/);
  assert.equal(lines.at(-1), " ↑↓ select · enter open · esc back");
  assert.doesNotMatch(lines.join("\n"), /internal-id/);
  assert.deepEqual(f.key(KEY.down), { consume: true });
  assert.match(f.lines()[2]!, /^ ▸ /);
  f.key(KEY.down); // clamps at the last row
  assert.match(f.lines()[2]!, /^ ▸ /);
  f.key(KEY.up);
  assert.match(f.lines()[1]!, /^ ▸ /);
  assert.deepEqual(f.key(KEY.up), { consume: true });
  lines = f.lines();
  assert.equal(lines.length, 1, "↑ past the first agent row collapses to the summary");
  f.key(KEY.left); // ← also expands
  assert.ok(f.lines().length > 1);
  assert.deepEqual(f.key(KEY.esc), { consume: true });
  assert.equal(f.lines().length, 1);
  f.dispose();
});

test("fleet keys are ignored on release, with a non-empty or unfocused editor, and under an overlay", async () => {
  const f = fixture();
  await tick();
  assert.equal(f.key(KEY.downRelease), undefined);
  assert.equal(f.lines().length, 1);
  f.setEditor("draft");
  assert.equal(f.key(KEY.down), undefined);
  assert.equal(f.lines().length, 1);
  f.setEditor("");
  f.unfocus();
  assert.equal(f.key(KEY.down), undefined);
  f.refocus();
  f.setOverlay(true);
  assert.equal(f.key(KEY.down), undefined);
  assert.equal(f.lines().length, 1);
  f.setOverlay(false);
  f.key(KEY.down);
  assert.ok(f.lines().length > 1);
  f.setOverlay(true); // an overlay appearing collapses and passes keys through
  assert.equal(f.key(KEY.enter), undefined);
  assert.equal(f.lines().length, 1);
  assert.deepEqual(f.opened, []);
  f.dispose();
});

test("unhandled keys pass through without collapsing; printable text collapses and reaches the editor", async () => {
  const f = fixture();
  await tick();
  f.key(KEY.down);
  for (const key of ["\x1b[1;5C", "\t", "\x1b[3~"]) {
    assert.equal(f.key(key), undefined, `${JSON.stringify(key)} is not consumed`);
    assert.ok(f.lines().length > 1, `${JSON.stringify(key)} keeps the list open`);
  }
  assert.equal(f.key("h"), undefined, "printable text is not consumed");
  assert.equal(f.lines().length, 1, "typing collapses the list");
  assert.deepEqual(f.opened, []);
  f.dispose();
});

test("bracketed paste and Kitty-encoded printable text collapse; modified non-printables pass through", async () => {
  const f = fixture();
  await tick();
  for (const key of ["\x1b[200~pasted\x1b[201~", "\x1b[97u", "\x1b[97;2u", "\x1b[27;2;65~"]) {
    f.key(KEY.down);
    assert.ok(f.lines().length > 1);
    assert.equal(f.key(key), undefined, `${JSON.stringify(key)} passes through untouched`);
    assert.equal(f.lines().length, 1, `${JSON.stringify(key)} collapses the list`);
  }
  f.key(KEY.down);
  for (const key of ["\x1b[97;5u", "\x1b[1;5A", "\x1b[27;5;97~", "\x1b[3;2~"]) {
    assert.equal(f.key(key), undefined, `${JSON.stringify(key)} is not consumed`);
    assert.ok(f.lines().length > 1, `${JSON.stringify(key)} keeps the list open`);
  }
  assert.deepEqual(f.opened, []);
  f.dispose();
});

test("Enter opens only the painted selection and rechecks editor readiness after the ownership lookup", async () => {
  const f = fixture();
  await tick();
  f.key(KEY.down);
  f.rawKey(KEY.down); // selection moves without a repaint
  assert.deepEqual(f.rawKey(KEY.enter), { consume: true });
  await tick();
  assert.deepEqual(f.opened, [], "an unpainted selection never opens");
  assert.ok(f.lines().length > 1, "Enter only repainted");
  f.key(KEY.enter);
  f.setEditor("typed meanwhile"); // editor no longer ready when the lookup resolves
  await tick();
  assert.deepEqual(f.opened, []);
  f.setEditor("");
  f.key(KEY.down);
  f.key(KEY.enter);
  f.setOverlay(true);
  await tick();
  assert.deepEqual(f.opened, [], "an overlay that appeared during the lookup blocks opening");
  f.dispose();
});

test("Enter opens the selected agent only after an ownership recheck", async () => {
  const f = fixture();
  await tick();
  f.key(KEY.down); f.key(KEY.down);
  assert.deepEqual(f.key(KEY.enter), { consume: true });
  await tick();
  assert.deepEqual(f.opened, ["internal-id-1"]);
  assert.equal(f.lines().length, 1);
  f.key(KEY.down);
  Object.assign(f.agents[1]!, { parentId: "someone-else" }); // ownership of the still-selected row changed after painting
  f.key(KEY.enter);
  await tick();
  assert.deepEqual(f.opened, ["internal-id-1"], "an agent outside the subtree never opens");
  f.dispose();
});

test("rows order by most recent activity and the selection follows identity across refresh", async () => {
  const f = fixture(3);
  await tick();
  f.key(KEY.down); f.key(KEY.down); // select worker1 (second most recent)
  assert.match(f.lines()[2]!, /^ ▸ . worker1/);
  Object.assign(f.agents[2]!, { updatedAt: new Date(Date.now() + 5000).toISOString() }); // worker2 just became active
  f.channel.publish("run.settled", {} as never);
  await tick();
  const lines = f.lines();
  assert.match(lines[1]!, /worker2/, "most recent first");
  assert.match(lines[3]!, /^ ▸ . worker1/, "selection stays on the same agent");
  assert.deepEqual(f.key(KEY.enter), { consume: true });
  await tick();
  assert.deepEqual(f.opened, ["internal-id-1"]);
  f.dispose();
});

test("result notification: collapsed, expanded and grouped output, name-only", async () => {
  const { resultNotificationLines } = await import("../../../extensions/subagents/view/completion.ts");
  const { resultMessage, batchMessage } = await import("../../../extensions/subagents/delivery.ts");
  const long = `${"x".repeat(100)}\nsecond line internal-id`;
  const one = resultMessage({ deliveryId: "d1", parentId: "root", outcome: { runId: "run-9", agentId: "internal-id", status: "completed", summary: long } }, "auth-audit", { toolUses: 3, tokens: 12_300, durationMs: 83_000 });
  const collapsed = resultNotificationLines(one.details, false)!;
  assert.deepEqual(collapsed, ["✓ auth-audit completed", "  3 tool uses · 12k tokens · 1m 23s", `  ⎿  ${"x".repeat(79)}…`, "  /agents open auth-audit"]);
  const expanded = resultNotificationLines(one.details, true)!;
  assert.deepEqual(expanded.slice(2, 4), [`    ${"x".repeat(100)}`, "    second line auth-audit"]);
  const failed = resultMessage({ deliveryId: "d2", parentId: "root", outcome: { runId: "run-8", agentId: "other-id", status: "interrupted", summary: "", error: "Child stopped at turn limit" } }, "lint-fixes", { toolUses: 0, tokens: 700 });
  const group = resultNotificationLines(batchMessage([{ type: "custom_message", ...one }, { type: "custom_message", ...failed }]).details, false)!;
  assert.equal(group[0], "2 agents · 13k tokens");
  assert.equal(group.filter((line) => line.startsWith("✓ ") || line.startsWith("✗ ")).length, 2, "each agent stacked, one card per delivery");
  assert.ok(group.includes("✗ lint-fixes budget limit"));
  assert.ok(group.includes("  700 tokens"), "zero stats omitted");
  for (const text of [collapsed, expanded, group].flat().concat(one.content, failed.content)) assert.doesNotMatch(text, /internal-id|other-id|run-\d/);
  assert.match(one.content, /get_subagent_result with agent "auth-audit"/);
});

test("completion card shows name, tools, elapsed, summary and a name-only open hint", () => {
  const card: CompletionCard = { version: 1, childId: "internal-id", runId: "run", status: "completed", label: "reviewer", toolUses: 3, elapsedMs: 83_000, summary: "Found  two\nissues" };
  assert.deepEqual(completionLines(card), ["◆ reviewer finished (background) · 3 tools · 1m 23s", "  Found two issues", "  /agents open reviewer"]);
  assert.doesNotMatch(completionLines(card).join("\n"), /internal-id|run/);
  assert.deepEqual(completionLines({ version: 1, childId: "c", runId: "r", status: "failed", toolUses: 1 }), ["◆ subagent failed (background) · 1 tool", "  /agents"]);
});

test("async completion details never duplicate or reorder cards", async () => {
  const appended: CompletionCard[] = [];
  const pi = { appendEntry: (type: string, data: CompletionCard) => { assert.equal(type, COMPLETION_CARD_TYPE); appended.push(data); } } as unknown as ExtensionAPI;
  const ctx = { hasUI: false, sessionManager: { getEntries: () => [{ type: "custom", customType: COMPLETION_CARD_TYPE, data: { version: 1, childId: "old", runId: "r0", status: "completed" } }] } } as unknown as ExtensionContext;
  const releases = new Map<string, () => void>();
  const details = (childId: string) => new Promise<{ toolUses: number }>(resolve => { releases.set(childId, () => resolve({ toolUses: childId === "slow" ? 5 : 1 })); });
  const notify = completionNotifier(pi, ctx, new AbortController().signal, id => id === "slow" ? "slowpoke" : "quick", details);
  notify({ childId: "old", runId: "r0", status: "completed" }); // already in the session
  notify({ childId: "slow", runId: "r1", status: "completed" });
  notify({ childId: "slow", runId: "r1", status: "completed" }); // duplicate while details are pending
  notify({ childId: "fast", runId: "r2", status: "failed" });
  await tick();
  assert.deepEqual([...releases.keys()], ["slow"], "a later card's details are read only at the queue head");
  assert.equal(appended.length as number, 0, "a later card waits for the earlier one");
  releases.get("slow")!();
  await tick();
  releases.get("fast")!();
  await tick();
  assert.deepEqual(appended.map(card => [card.childId, card.toolUses] as const), [["slow", 5], ["fast", 1]]);
  notify({ childId: "slow", runId: "r1", status: "completed" });
  await tick();
  assert.equal(appended.length, 2);
});

test("an aborted notifier never appends a pending completion", async () => {
  const appended: unknown[] = [];
  const pi = { appendEntry: (_type: string, data: unknown) => { appended.push(data); } } as unknown as ExtensionAPI;
  const ctx = { hasUI: false, sessionManager: { getEntries: () => [] } } as unknown as ExtensionContext;
  const lifetime = new AbortController();
  let release!: () => void;
  const notify = completionNotifier(pi, ctx, lifetime.signal, () => "x", () => new Promise(resolve => { release = () => resolve({}); }));
  notify({ childId: "c", runId: "r", status: "completed" });
  await tick();
  lifetime.abort();
  release();
  await tick();
  assert.deepEqual(appended, []);
});

test("completion summary requires transcript authorization, stable ownership and the exact run, and redacts internal IDs", async () => {
  const { readOwnedRunSummary } = await import("../../../extensions/subagents/view/chat.ts");
  const root = { id: "root" } as AgentRecord;
  const child = { id: "child-internal-7", parentId: "root", lastRunId: "run-internal-9", session: { id: "sess-internal-3" } } as AgentRecord;
  let readable = true, outcomeRun = "run-internal-9", moveDuringRead = false;
  const runtime = {
    scope: { agentId: "root" },
    sessions: {
      requireAgent: async (id: string) => id === "root" ? root : child,
      latestOutcome: async () => {
        if (moveDuringRead) Object.assign(child, { parentId: "other" });
        return { agentId: "child-internal-7", runId: outcomeRun, status: "completed", summary: "done child-internal-7 run-internal-9 sess-internal-3 ok" };
      },
    },
    transcripts: { requireReadable: async () => { if (!readable) throw new Error("denied"); } },
  } as unknown as HarnessRuntime;
  const summary = await readOwnedRunSummary(runtime, "child-internal-7", "run-internal-9", () => true);
  assert.equal(summary, "done [id] [id] [id] ok");
  readable = false;
  await assert.rejects(readOwnedRunSummary(runtime, "child-internal-7", "run-internal-9", () => true));
  readable = true;
  outcomeRun = "other-run";
  assert.equal(await readOwnedRunSummary(runtime, "child-internal-7", "run-internal-9", () => true), undefined);
  outcomeRun = "run-internal-9";
  assert.equal(await readOwnedRunSummary(runtime, "child-internal-7", "run-internal-9", () => false), undefined, "session changed");
  moveDuringRead = true;
  await assert.rejects(readOwnedRunSummary(runtime, "child-internal-7", "run-internal-9", () => true), "ownership lost after the read");
});

test("only verified background runs get completion cards, in settlement order", async () => {
  const appended: CompletionCard[] = [];
  const pi = { appendEntry: (_type: string, data: CompletionCard) => { appended.push(data); } } as unknown as ExtensionAPI;
  const ctx = { hasUI: false, sessionManager: { getEntries: () => [] } } as unknown as ExtensionContext;
  const gates = new Map<string, (ok: boolean) => void>();
  const qualify = (_child: string, run: string) => run === "throws" ? Promise.reject(new Error("x"))
    : new Promise<boolean>(resolve => gates.set(run, resolve));
  const notify = completionNotifier(pi, ctx, new AbortController().signal, () => undefined, async () => ({}), qualify);
  for (const run of ["bg1", "blocking", "throws", "bg2"]) notify({ childId: "c", runId: run, status: "completed" });
  gates.get("bg2")!(true);
  await tick();
  assert.equal(appended.length, 0, "a later run waits for earlier settlements");
  gates.get("blocking")!(false);
  gates.get("bg1")!(true);
  await tick();
  assert.deepEqual(appended.map(card => card.runId), ["bg1", "bg2"]);
});

test("a never-settling verification is skipped after 2s and later verified cards still append in order", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const appended: CompletionCard[] = [];
  const pi = { appendEntry: (_type: string, data: CompletionCard) => { appended.push(data); } } as unknown as ExtensionAPI;
  const ctx = { hasUI: false, sessionManager: { getEntries: () => [] } } as unknown as ExtensionContext;
  const qualify = (_child: string, run: string) => run === "hang" ? new Promise<boolean>(() => {}) : Promise.resolve(true);
  const notify = completionNotifier(pi, ctx, new AbortController().signal, () => undefined, async () => ({}), qualify);
  for (const run of ["hang", "later"]) notify({ childId: "c", runId: run, status: "completed" });
  await tick();
  assert.equal(appended.length, 0, "the later card waits behind the pending check");
  t.mock.timers.tick(2_000);
  await tick();
  assert.deepEqual(appended.map(card => card.runId), ["later"]);
});

test("the summary is looked up only at the queue head, so access revoked while waiting yields a summary-free card", async () => {
  const appended: CompletionCard[] = [];
  const pi = { appendEntry: (_type: string, data: CompletionCard) => { appended.push(data); } } as unknown as ExtensionAPI;
  const ctx = { hasUI: false, sessionManager: { getEntries: () => [] } } as unknown as ExtensionContext;
  let readable = true, lookups = 0;
  const details = async (_child: string, run: string) => { lookups++; if (!readable) throw new Error("denied"); return { summary: `secret ${run}` }; };
  let releaseFirst!: (ok: boolean) => void;
  const qualify = (_child: string, run: string) => run === "first" ? new Promise<boolean>(resolve => { releaseFirst = resolve; }) : Promise.resolve(true);
  const notify = completionNotifier(pi, ctx, new AbortController().signal, () => undefined, details, qualify);
  notify({ childId: "c", runId: "first", status: "completed" });
  notify({ childId: "c", runId: "second", status: "completed" });
  await tick();
  assert.equal(lookups, 0, "no summary is read before the card reaches the head");
  readable = false; // access revoked while the enriched card waits
  releaseFirst(true);
  await tick();
  assert.deepEqual(appended, [
    { version: 1, childId: "c", runId: "first", status: "completed" },
    { version: 1, childId: "c", runId: "second", status: "completed" },
  ]);
});
