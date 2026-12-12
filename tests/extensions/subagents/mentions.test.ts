import assert from "node:assert/strict";
import test from "node:test";
import type { AgentRecord } from "../../../core/sessions/index.ts";
import { buildHandles, MentionIndex, mentionAutocomplete, parseMention, routeMention } from "../../../extensions/subagents/view/mentions.ts";
import { scopedAutocomplete } from "../../../core/pi/scoped-autocomplete.ts";

const rec = (id: string, parentId: string | undefined, extra: Partial<AgentRecord> & { name?: string } = {}) =>
  ({ id, parentId, status: "idle", lastRunId: "r0", ...extra }) as unknown as AgentRecord;

function harness(agents: AgentRecord[], send?: (...args: unknown[]) => Promise<{ disposition: string }>) {
  const sent: unknown[][] = [];
  const byId = new Map([rec("root", undefined), ...agents].map(a => [a.id, a]));
  const runtime = {
    scope: { agentId: "root", rootAgentId: "root" },
    events: { subscribe: () => () => {} },
    sessions: {
      listAgents: async () => [...byId.values()],
      requireAgent: async (id: string) => { const a = byId.get(id); if (!a) throw new Error("missing"); return a; },
    },
    native: send === undefined ? {} : { sendChildInput: async (...args: unknown[]) => { sent.push(args); return send(...args); } },
  };
  const notes: string[] = []; let editor = "";
  const ctx = { mode: "tui", hasUI: true, sessionManager: { getSessionId: () => "s" },
    ui: { notify: (m: string) => notes.push(m), getEditorText: () => editor, setEditorText: (t: string) => { editor = t; } } };
  const ac = new AbortController();
  const index = new MentionIndex({ runtime: runtime as never, context: ctx as never, signal: ac.signal });
  return { runtime, ctx, index, sent, notes, ac, editor: () => editor, byId };
}
const input = (text: string, source = "interactive") => ({ type: "input", text, source }) as never;

test("parses only leading handle-plus-message mentions", () => {
  assert.deepEqual(parseMention("@rev please look"), { kind: "child", handle: "rev", text: "please look" });
  assert.deepEqual(parseMention("@main hi"), { kind: "main", text: "hi" });
  for (const text of ["@rev", "@rev   ", "hi @rev x", "@src/a.ts explain", "@./x y", "@@x y", "@~/f y"]) assert.equal(parseMention(text), undefined, text);
});

test("handles: only unique, owned names resolve; internal IDs never do", () => {
  const h = buildHandles("root", [rec("c1", "root", { name: "rev" }), rec("c2", "root", { name: "dup" }), rec("c3", "c1", { name: "dup" }),
    rec("c4", "root", { name: "c1" }), rec("x", "other", { name: "foreign" }), rec("c5", "root", { name: "Bad Name" })]);
  assert.equal(h.byHandle.get("rev"), "c1");
  assert.equal(h.byHandle.has("c3"), false);
  assert.equal(h.byHandle.has("dup"), false);
  assert.equal(h.byHandle.get("c1"), "c4", "a name equal to another ID resolves by name");
  assert.equal(h.byHandle.has("foreign"), false);
  assert.equal(h.byHandle.has("x"), false);
  assert.equal(h.byHandle.has("main"), false);
});

test("routes active children as steer and settled children through the idle fence", async () => {
  const f = harness([rec("c1", "root", { name: "rev" }), rec("c2", "root", { name: "busy", status: "running", activeRunId: "r9" } as never)], async () => ({ disposition: "queued" }));
  await f.index.refresh();
  assert.deepEqual(await routeMention(input("@rev do it"), f.index, f.ctx as never), { action: "handled" });
  assert.deepEqual(await routeMention(input("@c2 stop"), f.index, f.ctx as never), { action: "continue" }, "raw IDs are not handles");
  assert.deepEqual(await routeMention(input("@busy stop"), f.index, f.ctx as never), { action: "handled" });
  const [a, b] = f.sent as [unknown[], unknown[]];
  assert.equal(a[0], "c1"); assert.deepEqual(a[2], { idleAfterRunId: "r0" }); assert.equal((a[1] as { intent: string; text: string }).intent, "followUp");
  assert.equal(b[0], "c2"); assert.equal(b[2], "r9"); assert.equal((b[1] as { intent: string }).intent, "steer");
});

test("unknown, bare, file, non-interactive and unbound input passes through", async () => {
  const f = harness([rec("c1", "root")], async () => ({ disposition: "started" }));
  await f.index.refresh();
  for (const text of ["@nobody hi", "@c1", "@src/x.ts read", "hello"]) assert.deepEqual(await routeMention(input(text), f.index, f.ctx as never), { action: "continue" });
  assert.deepEqual(await routeMention(input("@c1 hi", "rpc"), f.index, f.ctx as never), { action: "continue" });
  f.ac.abort();
  assert.deepEqual(await routeMention(input("@c1 hi"), f.index, f.ctx as never), { action: "continue" });
  assert.equal(f.sent.length, 0);
  assert.deepEqual(await routeMention(input("@main hi"), harness([]).index, f.ctx as never), { action: "transform", text: "hi" });
});

test("recognized but rejected or unavailable sends are handled without leaking and retain the draft", async () => {
  const f = harness([rec("c1", "root", { name: "rev" })], async () => { throw new Error("fence moved"); });
  await f.index.refresh();
  assert.deepEqual(await routeMention(input("@rev secret plan"), f.index, f.ctx as never), { action: "handled" });
  assert.equal(f.editor(), "@rev secret plan");
  assert.match(f.notes.at(-1)!, /Not sent.*fence moved/);
  const g = harness([rec("c1", "root", { name: "rev" })]);
  await g.index.refresh();
  assert.deepEqual(await routeMention(input("@rev x"), g.index, g.ctx as never), { action: "handled" });
  assert.match(g.notes.at(-1)!, /unavailable/);
});

test("autocomplete adds owned handles, preserves file suggestions and defers when unbound", async () => {
  const f = harness([rec("c1", "root", { name: "rev" })]);
  await f.index.refresh();
  let bound: MentionIndex | undefined = f.index;
  const base = { getSuggestions: async () => ({ prefix: "@r", items: [{ value: "@readme.md", label: "readme.md" }] }),
    applyCompletion: (l: string[]) => ({ lines: l, cursorLine: 0, cursorCol: 0 }) };
  const p = mentionAutocomplete(() => bound)(base as never);
  const s = await p.getSuggestions(["@r"], 0, 2, { signal: new AbortController().signal });
  assert.deepEqual(s!.items.map(i => i.label), ["@rev", "readme.md"]);
  const applied = p.applyCompletion(["@r"], 0, 2, s!.items[0]!, s!.prefix);
  assert.deepEqual(applied, { lines: ["@rev "], cursorLine: 0, cursorCol: 5 });
  bound = undefined;
  assert.deepEqual((await p.getSuggestions(["@r"], 0, 2, { signal: new AbortController().signal }))!.items.map(i => i.label), ["readme.md"]);
});

test("advertised local-only port never calls the wrapped provider and is inert when unbound", async () => {
  const f = harness([rec("c1", "root", { name: "rev" })]);
  await f.index.refresh();
  let bound: MentionIndex | undefined = f.index;
  const base = { getSuggestions: async () => { throw new Error("base called"); }, applyCompletion: () => { throw new Error("base apply"); } };
  const port = scopedAutocomplete(mentionAutocomplete(() => bound)(base as never))!;
  const s = await port.getSuggestions(["@r"], 0, 2, { signal: new AbortController().signal });
  assert.deepEqual(s!.items.map(i => i.label), ["@rev"]);
  assert.equal(await port.getSuggestions(["src/"], 0, 4, { signal: new AbortController().signal, force: true }), null);
  assert.deepEqual(port.applyCompletion(["@r"], 0, 2, s!.items[0]!, "@r"), { lines: ["@rev "], cursorLine: 0, cursorCol: 5 });
  assert.deepEqual(port.applyCompletion(["x"], 0, 1, { value: "x", label: "x" }, "x"), { lines: ["x"], cursorLine: 0, cursorCol: 1 });
  bound = undefined;
  assert.equal(await port.getSuggestions(["@r"], 0, 2, { signal: new AbortController().signal }), null);
  assert.deepEqual(port.applyCompletion(["@r"], 0, 2, s!.items[0]!, "@r"), { lines: ["@r"], cursorLine: 0, cursorCol: 2 });
});
