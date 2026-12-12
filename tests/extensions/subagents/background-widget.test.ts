import assert from "node:assert/strict";
import test from "node:test";
import { createRequire } from "node:module";
import { createEventChannel } from "../../../core/events.ts";
import type { HarnessEvents, HarnessRuntime } from "../../../core/runtime/index.ts";
import type { AgentRecord } from "../../../core/sessions/index.ts";
import type { ExtensionContext } from "../../../core/pi/index.ts";
import { installBackgroundWidget } from "../../../extensions/subagents/view/widget.ts";

const tick = async () => { await new Promise<void>(resolve => setImmediate(resolve)); };
type Component = { render(width: number): string[]; handleMouse(event: { type: string; button: string; x: number; y: number }): unknown; dispose?(): void };
const requirePi = createRequire(import.meta.resolve("@earendil-works/pi-coding-agent"));
const { Container, TuiAltScreen } = requirePi("@earendil-works/pi-tui") as {
  Container: new () => { addChild(component: object): void };
  TuiAltScreen: new (terminal: object) => {
    setLayoutRoot(component: object): void;
    start(): void;
    stop(): void;
    renderNow(): void;
    getScreenLines(): string[];
  };
};
function fullscreen() {
  let input!: (data: string) => void;
  const tui = new TuiAltScreen({
    rows: 15, columns: 80, write() {}, stop() {}, hideCursor() {}, showCursor() {}, clearScreen() {},
    start(handler: typeof input) { input = handler; },
  });
  tui.start();
  return { tui, mouse(x: number, y: number, type: "M" | "m", button = 0) { input(`\x1b[<${button};${x + 1};${y + 1}${type}`); } };
}
function mouse(component: Component, type: string, x: number, y: number, button = "left") {
  return component.handleMouse({ type, button, x, y });
}
function fixture(count = 4, tui: object = {}, extra: AgentRecord[] = []) {
  const channel = createEventChannel<HarnessEvents>();
  const root = { id: "root" } as AgentRecord;
  const agents = [...Array.from({ length: count }, (_, index) => ({ id: `a${index}`, parentId: "root", task: `Task ${index}`, status: "running", activeRunId: `r${index}` }) as AgentRecord), ...extra];
  let component: Component | undefined;
  const opened: [string, boolean | undefined][] = [];
  const background = new Set(agents.map(agent => agent.activeRunId));
  const pending = new Map<string, { id: string; childRunId?: string; status: string }>([["a1", { id: "approval-1", childRunId: "r1", status: "pending" }]]);
  let sessionId = "root-session";
  const runtime = {
    scope: { agentId: "root", rootAgentId: "root" }, events: channel.source,
    sessions: {
      listAgents: async () => [root, ...agents],
      requireAgent: async (id: string) => { const agent = id === "root" ? root : agents.find(agent => agent.id === id); if (!agent) throw new Error("Missing"); return agent; },
      isBackgroundRun: async (_id: string, run: string) => background.has(run),
    },
    approvals: { pendingFor: async (id: string) => pending.has(id) ? [pending.get(id)!] : [] },
  } as unknown as HarnessRuntime;
  const placements: unknown[] = [];
  const ctx = { sessionManager: { getSessionId: () => sessionId, getSessionFile: () => undefined }, ui: { setWidget(_id: string, factory: unknown, options?: unknown) {
    placements.push(options);
    component = typeof factory === "function" ? factory(tui, { fg: (_color: string, text: string) => text, bold: (text: string) => text }) as Component : undefined;
  } } } as unknown as ExtensionContext;
  const abort = new AbortController();
  const dispose = installBackgroundWidget(runtime, ctx, (id, approval) => opened.push([id, approval]), abort.signal);
  return { channel, agents, background, pending, opened, abort, dispose, placements, runtime,
    switchSession() { sessionId = "other-session"; }, get component() { return component; } };
}
const markerX = (line: string, marker = "Needs approval") => line.indexOf(marker) + 2;
const rowOf = (rows: string[], text: string) => rows.findIndex(line => line.includes(text) && /^[│ ]*[├└]─ /.test(line));
const metrics = (agentId: string, runId: string, extra: Partial<HarnessEvents["child.metrics.changed"]> = {}): HarnessEvents["child.metrics.changed"] =>
  ({ agentId, runId, startedAt: Date.now() - 9_600, toolUses: 0, tokens: 0, activity: "thinking", ...extra });

test("widget is above editor, a headed tree with distinct glyphs, prioritized approvals and no summary when nothing is omitted", async () => {
  const f = fixture(); await tick();
  const rows = f.component!.render(80);
  assert.deepEqual(f.placements.at(-1), { placement: "aboveEditor" });
  assert.equal(rows[0], "● Agents");
  assert.match(rows[1]!, /^├─ ! Agent · Needs approval  Task 1/);
  assert.equal(rows[2], "│    └ waiting for approval");
  assert.match(rows[3]!, /^├─ ⠋|^├─ [⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏] Agent  Task 0$/);
  assert.equal(rows[4], "│    └ working…");
  assert.match(rows.at(-2)!, /^└─ . Agent  Task 3$/, "the final branch closes normally");
  assert.equal(rows.at(-1), "     └ working…");
  assert.doesNotMatch(rows.join("\n"), /◦|more/);
  assert.doesNotMatch(rows.join("\n"), /queued/);
  const { activeRunId: _run, ...completed } = f.agents[1]!;
  f.agents[1] = { ...completed, status: "completed", lastRunId: "r1" };
  f.pending.delete("a1"); f.channel.publish("agent.changed", f.agents[1]!); await tick();
  const updated = f.component!.render(80);
  assert.match(updated[rowOf(updated, "Task 1")]!, /[├└]─ ✓ Agent  Task 1$/, "a recent success stays beside active work");
  assert.doesNotMatch(updated.join("\n"), /◦/);
  f.dispose(); assert.equal(f.component, undefined);
});

test("foreground and background active runs are both shown; recent success expires after its short TTL", async t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 50_000 });
  const f = fixture(1); f.pending.clear(); f.background.clear(); await tick();
  assert.match(f.component!.render(80)[1]!, /Agent  Task 0/, "a blocking foreground child is visible without background classification");
  const { activeRunId: _run, ...done } = f.agents[0]!;
  f.agents[0] = { ...done, status: "completed", lastRunId: "r0" };
  f.channel.publish("agent.changed", f.agents[0]!); await tick();
  assert.match(f.component!.render(80)[1]!, /✓ Agent  Task 0/);
  t.mock.timers.tick(9_999); await tick(); assert.ok(f.component);
  t.mock.timers.tick(1); await tick(); assert.equal(f.component, undefined);
  f.dispose();
});

test("supplied exact-run metrics render genuine stats and compact activity; stale or replaced runs never inherit them", async t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 100_000 });
  const f = fixture(2); f.pending.clear();
  f.agents[0] = { ...f.agents[0]!, name: "auditor", task: "auditor agent (security review)" };
  await tick();
  f.channel.publish("child.metrics.changed", metrics("a0", "r0", { toolUses: 4, tokens: 41_300, activity: "tool", toolName: "grep\u001b[31m" }));
  f.channel.publish("child.metrics.changed", metrics("a1", "stale-run", { toolUses: 9, tokens: 999 }));
  f.channel.publish("child.metrics.changed", metrics("root", "root-run", { toolUses: 7 }));
  let rows = f.component!.render(100);
  const auditor = rowOf(rows, "auditor agent");
  assert.match(rows[auditor]!, /├─ [⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏] auditor  auditor agent \(security review\) · 4 tool uses · 41\.3k tokens · 9\.6s$/);
  assert.match(rows[auditor + 1]!, /^│    └ using grep…$/, "only a sanitized registered tool name, never args or results");
  const other = rowOf(rows, "Task 1");
  assert.match(rows[other]!, /Agent  Task 1$/, "metrics for a different run of the same child are ignored");
  assert.equal(rows[other + 1], "     └ working…");
  f.channel.publish("child.metrics.changed", metrics("a1", "r1", { activity: "thinking" }));
  rows = f.component!.render(100);
  assert.match(rows[rowOf(rows, "Task 1")]!, /Task 1 · 0 tokens · 9\.6s$/);
  assert.match(rows[rowOf(rows, "Task 1") + 1]!, /^[│ ]    └ thinking…$/);
  t.mock.timers.tick(2_000);
  assert.match(f.component!.render(100)[rowOf(rows, "Task 1")]!, /11\.6s$/, "elapsed is from the run's own start, not updatedAt");
  // Resume: a new exact run starts without the previous run's counters.
  f.agents[0] = { ...f.agents[0]!, activeRunId: "r0-resumed" }; f.channel.publish("agent.changed", f.agents[0]!); await tick();
  rows = f.component!.render(100);
  assert.match(rows[rowOf(rows, "auditor agent")]!, /\(security review\)$/);
  assert.match(rows[rowOf(rows, "auditor agent") + 1]!, /^[│ ]    └ working…$/);
  f.dispose();
});

test("animation repaints are bounded, never re-read broker state and stop on unbind", async () => {
  let renders = 0;
  const f = fixture(1, { requestRender() { renders++; } }); f.pending.clear(); await tick();
  let reads = 0;
  const list = f.runtime.sessions.listAgents.bind(f.runtime.sessions);
  (f.runtime.sessions as { listAgents: typeof list }).listAgents = async id => { reads++; return list(id); };
  const pending = f.runtime.approvals.pendingFor.bind(f.runtime.approvals);
  (f.runtime.approvals as { pendingFor: typeof pending }).pendingFor = async id => { reads++; return pending(id); };
  await new Promise(resolve => setTimeout(resolve, 350));
  assert.ok(renders >= 2 && renders <= 6, `bounded frame rate: ${renders}`);
  assert.equal(reads, 0, "spinner frames must not re-list agents or approvals");
  f.channel.publish("child.metrics.changed", metrics("a0", "r0", { toolUses: 1 }));
  assert.equal(reads, 0, "a metrics event repaints without broker reads");
  f.dispose(); const after = renders;
  await new Promise(resolve => setTimeout(resolve, 250));
  assert.equal(renders, after, "no frames after unbind");
});

test("short terminals compact activity lines first, then clip rows with an honest N more", async () => {
  const f = fixture(8, { terminal: { rows: 14 } }); await tick();
  const rows = f.component!.render(80);
  assert.ok(rows.length <= 5, rows.join("\n"));
  assert.equal(rows[0], "● Agents");
  assert.match(rows[1]!, /Needs approval  Task 1/);
  assert.equal(rows.at(-1), "└─ ◦ 6 more · /agents");
  assert.equal(rows.length, 4, "14-row laptop: header, two agent rows, summary");
  assert.doesNotMatch(rows.join("\n"), /└ waiting|└ working|queued/);
  const tall = fixture(8, { terminal: { rows: 60 } }); await tick();
  const generous = tall.component!.render(100);
  assert.equal(generous.filter(line => /^├─ /.test(line)).length, 6, "about six agent rows in a generous terminal");
  assert.equal(generous.filter(line => /^│    └ /.test(line)).length, 6);
  assert.equal(generous.at(-1), "└─ ◦ 2 more · /agents");
  f.dispose(); tall.dispose();
});

test("saved ancestry forms nested branches, adds status-free context, and excludes other trees", async () => {
  const extras = [
    { id: "branch", parentId: "root", task: "Structural parent", status: "completed", lastRunId: "old", updatedAt: "2000-01-01T00:00:00Z" },
    { id: "nested", parentId: "branch", task: "Nested approval", status: "waiting-approval", activeRunId: "nested-run" },
    { id: "sibling", parentId: "root", task: "Root worker", status: "running", activeRunId: "sibling-run" },
    { id: "other-root", task: "Other root", status: "running", activeRunId: "other-run" },
    { id: "foreign", parentId: "other-root", task: "Foreign approval", status: "waiting-approval", activeRunId: "foreign-run" },
  ] as unknown as AgentRecord[];
  const f = fixture(0, {}, extras);
  f.pending.set("nested", { id: "nested-approval", childRunId: "nested-run", status: "pending" });
  f.pending.set("foreign", { id: "foreign-approval", childRunId: "foreign-run", status: "pending" });
  await tick();
  const rows = f.component!.render(80);
  assert.equal(rows[1], "├─ Agent  Structural parent");
  assert.match(rows[2]!, /^│  └─ ! Agent · Needs approval  Nested approval · waiting$/);
  assert.equal(rows[3], "│       └ waiting for approval");
  assert.match(rows[4]!, /^└─ . Agent  Root worker$/);
  assert.doesNotMatch(rows.join("\n"), /Foreign approval|Other root|completed/);
  const x = markerX(rows[2]!);
  mouse(f.component!, "press", x, 2); mouse(f.component!, "release", x, 2); mouse(f.component!, "click", x, 2); await tick();
  mouse(f.component!, "press", 4, 1); mouse(f.component!, "release", 4, 1); mouse(f.component!, "click", 4, 1); await tick();
  assert.deepEqual(f.opened, [["nested", true]], "the exact nested child opens; structural context is not a target");
  f.dispose();
});

test("pending foreground approvals win bounded overflow and remain clickable", async () => {
  const f = fixture(9); f.background.delete("r8"); f.pending.set("a8", { id: "foreground-approval", childRunId: "r8", status: "pending" });
  await tick();
  const rows = f.component!.render(80);
  const target = rowOf(rows, "Task 8");
  assert.ok(target >= 0); assert.match(rows.at(-1)!, /3 more · \/agents$/);
  assert.doesNotMatch(rows.join("\n"), /Task 6/);
  const x = markerX(rows[target]!);
  mouse(f.component!, "press", x, target); mouse(f.component!, "release", x, target); mouse(f.component!, "click", x, target);
  await tick(); assert.deepEqual(f.opened, [["a8", true]]);
  for (const y of [0, target + 1, rows.length - 1]) { mouse(f.component!, "press", 2, y); mouse(f.component!, "release", 2, y); mouse(f.component!, "click", 2, y); }
  await tick(); assert.deepEqual(f.opened, [["a8", true]], "header, activity and summary lines are not targets");
  f.dispose();
});

test("a blocking foreground child waiting for approval is shown and its marker opens approvals", async () => {
  const f = fixture(1); f.agents[0] = { ...f.agents[0]!, status: "waiting-approval" };
  f.background.delete("r0"); f.pending.set("a0", { id: "blocking-approval", childRunId: "r0", status: "pending" });
  f.channel.publish("agent.changed", f.agents[0]!); await tick();
  const line = f.component!.render(80)[1]!;
  assert.match(line, /! Agent · Needs approval  Task 0 · waiting$/);
  const x = markerX(line);
  mouse(f.component!, "press", x, 1); mouse(f.component!, "release", x, 1); mouse(f.component!, "click", x, 1);
  await tick(); assert.deepEqual(f.opened, [["a0", true]]);
  f.dispose();
});

test("stopping rows keep status but lose approval badges and stale approval clicks", async () => {
  const f = fixture(1);
  f.pending.set("a0", { id: "approval-A", childRunId: "r0", status: "pending" }); await tick();
  const original = f.component!;
  const initial = original.render(80)[1]!;
  assert.match(initial, /Needs approval/);
  const x = markerX(initial);

  mouse(original, "press", x, 1);
  f.agents[0] = { ...f.agents[0]!, status: "stopping" };
  mouse(original, "release", x, 1); mouse(original, "click", x, 1); await tick();
  assert.deepEqual(f.opened, []);

  mouse(original, "press", x, 1);
  f.channel.publish("agent.changed", f.agents[0]!); await tick();
  const stopping = f.component!.render(80);
  assert.match(stopping[1]!, /stopping/); assert.doesNotMatch(stopping.join("\n"), /approval/);
  assert.equal(stopping[2], "     └ stopping…");
  assert.equal(mouse(original, "release", x, 1), undefined);
  assert.equal(mouse(original, "click", x, 1), undefined);
  await tick(); assert.deepEqual(f.opened, []);
  f.dispose();
});

test("older-run approvals never badge or open replacement and finished child rows", async () => {
  const f = fixture(1);
  f.pending.set("a0", { id: "approval-old-run", childRunId: "r0", status: "pending" }); await tick();
  const original = f.component!;
  const initial = original.render(80)[1]!;
  assert.match(initial, /Needs approval/);
  const x = markerX(initial);
  mouse(original, "press", x, 1);
  f.agents[0] = { ...f.agents[0]!, activeRunId: "replacement-run" };
  mouse(original, "release", x, 1); mouse(original, "click", x, 1); await tick();
  assert.deepEqual(f.opened, []);
  f.channel.publish("agent.changed", f.agents[0]!); await tick();
  const replacement = f.component!.render(80).join("\n");
  assert.match(replacement, /Agent  Task 0/); assert.doesNotMatch(replacement, /approval/);

  f.pending.set("a0", { id: "unbound-request", status: "pending" });
  f.channel.publish("agent.changed", f.agents[0]!); await tick();
  assert.doesNotMatch(f.component!.render(80).join("\n"), /approval/);

  f.pending.set("a0", { id: "approved-request", childRunId: "replacement-run", status: "approved" });
  f.channel.publish("agent.changed", f.agents[0]!); await tick();
  assert.doesNotMatch(f.component!.render(80).join("\n"), /approval/);

  f.pending.set("a0", { id: "approval-current-run", childRunId: "replacement-run", status: "pending" });
  f.channel.publish("agent.changed", f.agents[0]!); await tick();
  assert.match(f.component!.render(80)[1]!, /Needs approval/);

  const { activeRunId: _run, ...finished } = f.agents[0]!;
  f.agents[0] = { ...finished, status: "completed", lastRunId: "replacement-run" };
  f.channel.publish("agent.changed", f.agents[0]!); await tick();
  const done = f.component!.render(80);
  assert.match(done[1]!, /^└─ ✓ Agent  Task 0$/); assert.doesNotMatch(done.join("\n"), /approval/);
  mouse(f.component!, "press", x, 1); mouse(f.component!, "release", x, 1); mouse(f.component!, "click", x, 1); await tick();
  assert.deepEqual(f.opened, [["a0", false]], "a finished row opens its child, never approvals");
  f.dispose();
});

test("narrow rendering clips the approval marker and refreshed targets reject stale clicks", async () => {
  const f = fixture(1); f.background.delete("r0"); f.pending.set("a0", { id: "approval-old", childRunId: "r0", status: "pending" }); await tick();
  const original = f.component!;
  const narrow = original.render(12)[1]!;
  assert.match(narrow, /! Agent/); assert.doesNotMatch(narrow, /approval/);
  const compact = original.render(24)[1]!;
  assert.match(compact, /! Agent · approval/); assert.doesNotMatch(compact, /Needs approval/);
  const compactX = markerX(compact, "approval");
  mouse(original, "press", compactX, 1); mouse(original, "release", compactX, 1); mouse(original, "click", compactX, 1); await tick();
  assert.deepEqual(f.opened, [["a0", true]]);

  mouse(original, "press", 1, 1); mouse(original, "release", 1, 1); mouse(original, "click", 1, 1); await tick();
  assert.deepEqual(f.opened, [["a0", true], ["a0", false]]);

  const full = original.render(80)[1]!;
  const x = markerX(full);
  mouse(original, "press", x, 1);
  f.pending.set("a0", { id: "approval-new", childRunId: "r0", status: "pending" }); f.channel.publish("agent.changed", f.agents[0]!); await tick();
  mouse(original, "release", x, 1); mouse(original, "click", x, 1); await tick();
  assert.deepEqual(f.opened, [["a0", true], ["a0", false]]);
  f.dispose();
});

test("fullscreen mouse press and release open only the widget row or marker that was pressed", async t => {
  const { tui, mouse } = fullscreen();
  const f = fixture(2, tui); await tick();
  t.after(() => { tui.stop(); f.dispose(); });
  let shifted = false;
  const layout = new Container();
  layout.addChild({ render: () => shifted ? ["other content"] : [], invalidate() {} });
  layout.addChild(f.component!);
  tui.setLayoutRoot(layout); tui.renderNow();
  const y = tui.getScreenLines().findIndex(line => line.includes("Task 1"));
  assert.ok(y >= 0);
  const x = markerX(tui.getScreenLines()[y]!);
  mouse(x, y, "M"); await tick(); assert.deepEqual(f.opened, []);
  tui.renderNow(); // An animation frame between press and release keeps the exact target.
  mouse(x, y, "m"); await tick(); assert.deepEqual(f.opened, [["a1", true]]);
  mouse(1, y, "M"); mouse(1, y, "m"); await tick(); assert.deepEqual(f.opened, [["a1", true], ["a1", false]]);
  mouse(1, y, "M"); mouse(2, y, "M", 32); mouse(1, y, "m");
  mouse(79, y, "M"); mouse(79, y, "m");
  mouse(1, y + 1, "M"); mouse(1, y + 1, "m");
  mouse(1, y, "M", 4); mouse(1, y, "m", 4); await tick(); assert.equal(f.opened.length, 2);
  mouse(1, y, "M"); shifted = true; tui.renderNow();
  assert.notEqual(tui.getScreenLines().findIndex(line => line.includes("Task 1")), y);
  mouse(1, y, "m"); await tick(); assert.equal(f.opened.length, 2);
});

test("widget rejects bare clicks and revalidates the displayed hit, run, approvals and session", async () => {
  const f = fixture(2); await tick();
  const original = f.component!; const first = original.render(80);
  const y = rowOf(first, "Task 1"); const x = markerX(first[y]!);
  assert.equal(mouse(original, "click", 1, y), undefined);
  assert.equal(mouse(original, "press", 1, y, "right"), undefined);
  assert.ok(mouse(original, "press", x, y));
  f.pending.set("a1", { id: "replacement-approval", childRunId: "r1", status: "pending" });
  assert.ok(mouse(original, "release", x, y));
  assert.ok(mouse(original, "click", x, y)); await tick(); assert.deepEqual(f.opened, []);
  assert.ok(mouse(original, "press", 1, y));
  f.agents[1] = { ...f.agents[1]!, activeRunId: "new-run" };
  for (const type of ["release", "click"]) assert.ok(mouse(original, type, 1, y));
  await tick(); assert.deepEqual(f.opened, []);
  assert.ok(mouse(original, "press", 1, y));
  f.channel.publish("agent.changed", f.agents[1]!); await tick();
  f.component!.render(80);
  assert.equal(mouse(original, "release", 1, y), undefined);
  assert.equal(mouse(original, "click", 1, y), undefined);
  const latest = f.component!;
  const targetY = rowOf(latest.render(80), "Task 1");
  assert.ok(targetY >= 0);
  assert.ok(mouse(latest, "press", 1, targetY));
  f.channel.publish("agent.changed", f.agents[1]!); await tick();
  latest.render(80);
  assert.ok(mouse(latest, "release", 1, targetY));
  assert.ok(mouse(latest, "click", 1, targetY)); await tick();
  assert.deepEqual(f.opened, [["a1", false]]);
  assert.ok(mouse(latest, "press", 1, targetY));
  f.switchSession();
  assert.equal(mouse(latest, "release", 1, targetY), undefined);
  assert.equal(mouse(latest, "click", 1, targetY), undefined);
  f.abort.abort(); await tick();
  assert.equal(f.component, undefined); assert.deepEqual(f.opened, [["a1", false]]); assert.deepEqual(original.render(80), []);
});

test("failed/stopped rows expire at 30s and old expiry cannot hide a replacement run", async t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 10_000 });
  const f = fixture(1); f.pending.clear(); await tick();
  const { activeRunId: _run, ...stopped } = f.agents[0]!;
  f.agents[0] = { ...stopped, status: "interrupted", lastRunId: "r0" };
  f.channel.publish("agent.changed", f.agents[0]!); await tick(); assert.match(f.component!.render(80)[1]!, /^└─ ■ Agent  Task 0 · stopped$/);
  t.mock.timers.tick(29_999); await tick(); assert.ok(f.component);
  f.agents[0] = { ...f.agents[0]!, status: "running", activeRunId: "replacement" };
  f.channel.publish("agent.changed", f.agents[0]!); await tick(); t.mock.timers.tick(1); await tick(); assert.match(f.component!.render(80)[1]!, /Agent  Task 0$/);
  const { activeRunId: _replacement, ...failed } = f.agents[0]!;
  f.agents[0] = { ...failed, status: "failed", lastRunId: "replacement" };
  f.channel.publish("agent.changed", f.agents[0]!); await tick(); assert.match(f.component!.render(80)[1]!, /^└─ ✗ Agent  Task 0 · failed$/);
  t.mock.timers.tick(30_000); await tick(); assert.equal(f.component, undefined); f.dispose();
});

test("old failure or success history does not acquire a fresh lifetime on installation", async () => {
  const f = fixture(2); f.pending.clear();
  const { activeRunId: _run, ...agent } = f.agents[0]!;
  const { activeRunId: _run1, ...other } = f.agents[1]!;
  f.agents[0] = { ...agent, status: "failed", lastRunId: "r0", updatedAt: "2000-01-01T00:00:00Z" };
  f.agents[1] = { ...other, status: "completed", lastRunId: "r1", updatedAt: "2000-01-01T00:00:00Z" };
  f.channel.publish("agent.changed", f.agents[0]!); await tick(); assert.equal(f.component, undefined); f.dispose();
});

test("short terminals keep a 3-deep approval visible and clickable over its structural or active ancestors", async () => {
  for (const ancestors of ["structural", "active"] as const) {
    const active = ancestors === "active";
    const extras = [
      { id: "lvl1", parentId: "root", task: "Level one", status: active ? "running" : "completed", ...(active ? { activeRunId: "run-1" } : { lastRunId: "old-1" }), updatedAt: "2000-01-01T00:00:00Z" },
      { id: "lvl2", parentId: "lvl1", task: "Level two", status: active ? "running" : "completed", ...(active ? { activeRunId: "run-2" } : { lastRunId: "old-2" }), updatedAt: "2000-01-01T00:00:00Z" },
      { id: "lvl3", parentId: "lvl2", task: "Deep approval", status: "waiting-approval", activeRunId: "run-3" },
      { id: "busy", parentId: "root", task: "Busy sibling", status: "running", activeRunId: "run-busy" },
    ] as unknown as AgentRecord[];
    const f = fixture(0, { terminal: { rows: 11 } }, extras); f.pending.clear();
    f.pending.set("lvl3", { id: "deep-approval", childRunId: "run-3", status: "pending" });
    await tick();
    const rows = f.component!.render(80);
    assert.ok(rows.length <= 4, `viewport bound (${ancestors}): ${rows.join("\n")}`);
    const y = rowOf(rows, "Deep approval");
    assert.ok(y > 0, `approval visible (${ancestors}): ${rows.join("\n")}`);
    assert.match(rows[y]!, /! Agent · Needs approval  Deep approval/);
    // Omitted structural context is not a target; omitted active ancestors are counted.
    if (active) {
      assert.match(rows[1]!, /^├─ [⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏] Agent  Level one$/);
      assert.equal(rows[2], "│  └─ ! Agent · Needs approval  Deep approval · waiting", "promoted under the nearest shown ancestor");
      assert.equal(rows[3], "└─ ◦ 2 more · /agents");
    }
    else assert.doesNotMatch(rows.join("\n"), /◦/);
    const x = markerX(rows[y]!);
    mouse(f.component!, "press", x, y); mouse(f.component!, "release", x, y); mouse(f.component!, "click", x, y); await tick();
    mouse(f.component!, "press", 4, y); mouse(f.component!, "release", 4, y); mouse(f.component!, "click", 4, y); await tick();
    assert.deepEqual(f.opened, [["lvl3", true], ["lvl3", false]], ancestors);
    const tall = fixture(0, { terminal: { rows: 60 } }, extras); tall.pending.clear();
    tall.pending.set("lvl3", { id: "deep-approval", childRunId: "run-3", status: "pending" });
    await tick();
    const full = tall.component!.render(80);
    assert.match(full[rowOf(full, "Level one")]!, /^├─ /);
    assert.match(full[rowOf(full, "Level two")]!, /^│  └─ /);
    assert.match(full[rowOf(full, "Deep approval")]!, /^│     └─ ! Agent/);
    assert.match(full[rowOf(full, "Busy sibling")]!, /^└─ /);
    assert.doesNotMatch(full.join("\n"), /◦/);
    f.dispose(); tall.dispose();
  }
});

test("a stale metrics snapshot for an older run delivered after newer data never overwrites the current run", async t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 100_000 });
  const f = fixture(1); f.pending.clear(); await tick();
  f.agents[0] = { ...f.agents[0]!, activeRunId: "r0-new" }; f.channel.publish("agent.changed", f.agents[0]!); await tick();
  f.channel.publish("child.metrics.changed", metrics("a0", "r0-new", { toolUses: 2, tokens: 500 }));
  f.channel.publish("child.metrics.changed", metrics("a0", "r0", { toolUses: 9, tokens: 9_999, endedAt: Date.now(), activity: "idle" }));
  let row = f.component!.render(100)[1]!;
  assert.match(row, /2 tool uses · 500 tokens/); assert.doesNotMatch(row, /9 tool uses|10\.0k/);
  f.channel.publish("child.metrics.changed", metrics("a0", "r0-new", { toolUses: 3, tokens: 700, endedAt: Date.now(), activity: "idle" }));
  f.channel.publish("child.metrics.changed", metrics("a0", "r0-new", { toolUses: 2, tokens: 500 }));
  row = f.component!.render(100)[1]!;
  assert.match(row, /3 tool uses · 700 tokens/, "a late in-progress snapshot cannot reopen a finished run");
  f.dispose();
});
