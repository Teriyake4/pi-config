import assert from "node:assert/strict";
import { createRequire } from "node:module";
import test from "node:test";
import { createEventChannel } from "../../../core/events.ts";
import type { ExtensionAPI, ExtensionContext } from "../../../core/pi/index.ts";
import { makeApprovalBinding } from "../../../core/policy/bindings.ts";
import { describeApprovalRequest } from "../../../core/policy/description.ts";
import type { OperationRequest, PolicySnapshot, ResolvedTarget } from "../../../core/policy/index.ts";
import type { HarnessEvents, HarnessRuntime } from "../../../core/runtime/index.ts";
import type { AgentRecord, AgentRunner, ApprovalResolution, InputMessage, PendingApproval } from "../../../core/sessions/index.ts";
import { NoVisibleMessagesError } from "../../../core/sessions/transcripts.ts";
import { approvalDetails } from "../../../extensions/subagents/view/approvals.ts";
import { registerManagedAgentsView } from "../../../extensions/subagents/view/index.ts";
import { registerAgentsMenu, safeText, type AgentsViewBound } from "../../../extensions/subagents/view/menu.ts";

type CustomFactory = Parameters<ExtensionContext["ui"]["custom"]>[0];
type Keys = Parameters<CustomFactory>[2];
type Component = Awaited<ReturnType<CustomFactory>> & { focused?: boolean };
const requirePi = createRequire(import.meta.resolve("@earendil-works/pi-coding-agent"));
const { KeybindingsManager } = requirePi("./core/keybindings.js") as { KeybindingsManager: new (overrides?: Record<string, string>) => Keys };
const { CURSOR_MARKER, setKittyProtocolActive, stripTerminalSequences, visibleWidth } = requirePi("@earendil-works/pi-tui") as {
  CURSOR_MARKER: string;
  setKittyProtocolActive(value: boolean): void;
  stripTerminalSequences(text: string): string;
  visibleWidth(text: string): number;
};

const tick = () => new Promise<void>((resolve) => setImmediate(resolve));
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

test("menu sanitizes terminal controls from child-supplied labels", () => {
  assert.equal(safeText("task\u001b]0;title\u0007\nnext"), "tasknext");
});

const approvalRunId = (index = 0) => `approval-run-${index}`;

function request(description = "Run the requested operation", id = "approval", agentId = "child", childRunId: string | null = approvalRunId()): PendingApproval {
  return { id, status: "pending", description, createdAt: "now", ...(childRunId === null ? {} : { childRunId }), binding: {
    agentId, requestId: id, operation: "command", operationFingerprint: "internal-op", targetFingerprint: "internal-target", policyRevision: "child-rev",
  } };
}

test("approval details remove only broker envelope metadata and preserve argument whitespace and escapes", () => {
  const payload = JSON.stringify({
    toolId: "bash", operation: "command", parameters: {
      command: "  git   status  \u202e \u001b\n\t", cwd: "/workspace/a b", documentFingerprint: "display-digest",
      policyRevision: "user-revision", binding: { operationFingerprint: "user-op", targetFingerprint: "user-target" },
    },
    canonicalPaths: ["folder with spaces/file.txt"], binding: { operationFingerprint: "internal-op", targetFingerprint: "internal-target" },
    policyRevision: "internal-revision",
  }).replaceAll("\u202e", "\\u202e");
  const rendered = approvalDetails(request(`Approve command?\n${payload}`)).join("\n");
  assert.match(rendered, /Tool: bash/);
  assert.match(rendered, /Operation: command/);
  assert.ok(rendered.includes(String.raw`  git   status  \u202e \u001b\n\t`));
  assert.match(rendered, /workspace\/a b/);
  assert.match(rendered, /folder with spaces\/file\.txt/);
  assert.match(rendered, /display-digest/);
  assert.match(rendered, /user-revision/);
  assert.match(rendered, /user-op/);
  assert.match(rendered, /user-target/);
  assert.doesNotMatch(rendered, /internal-|\x1b|\u202e/);
});

test("approval details distinguish and round-trip default-ignorable characters in Bash arguments", () => {
  const command = "  printf '%s' 'a\u034fb\u{e0100}\ufe0f'  \\u034f  ";
  const render = (value: string) => approvalDetails(request(`Approve command?\n${JSON.stringify({ toolId: "bash", parameters: { command: value } })}`))
    .find(line => line.startsWith("Command: "))!;
  const detail = render(command);
  assert.equal(detail, String.raw`Command: "  printf '%s' 'a\u034fb\udb40\udd00\ufe0f'  \\u034f  "`);
  assert.doesNotMatch(detail, /\p{Default_Ignorable_Code_Point}/u);
  assert.notEqual(detail, render(command.replace(/\p{Default_Ignorable_Code_Point}/gu, "")));
  assert.equal(JSON.parse(detail.slice("Command: ".length)), command);
});

test("actual broker Bash detail is compact, preserves exact cwd and access, and uses broker redaction", () => {
  const cwd = "/staging/primary copy";
  const command = `  printf '%s' 'a  b'  \t\n`;
  const target: OperationRequest["target"] = { kind: "command", copyId: "copy", cwd: { workspaceId: "work", rootId: "project", path: "" } };
  const operation: OperationRequest = {
    id: "internal-request", agentId: "child", toolId: "bash", operation: "command-network", target,
    parameters: { command, network: "approved", timeoutMs: 1250, maxOutputBytes: 512,
      scope: { cwd, env: { ORDINARY_NAME: "sensitive-env-value" }, mounts: [
        { hostPath: cwd, guestPath: cwd, writable: true },
        { hostPath: "/staging/other", guestPath: "/inputs", writable: false },
      ] }, extra: { path: " a  b ", authorization: "sensitive-param-value" } },
  };
  const policy: PolicySnapshot = { schemaVersion: 1, agentId: "child", revision: "internal-rev", profileId: "profile", toolIds: ["bash"],
    read: [], write: [], command: "prompt", commandNetwork: "approved" };
  const makeDetails = (canonical: string, args: OperationRequest["parameters"] = { command }) => {
    const resolved: ResolvedTarget = { reference: target, canonicalPaths: [canonical], fingerprint: "internal-target" };
    const bound = { ...operation, parameters: { ...operation.parameters, arguments: args } };
    return approvalDetails({ ...request(), binding: makeApprovalBinding(bound, resolved, policy),
      description: describeApprovalRequest(bound, resolved, policy, "Effective policy requires approval.") });
  };
  const details = makeDetails(cwd);
  const rendered = details.join("\n");
  assert.ok(details.length <= 13, rendered);
  assert.match(rendered, /Operation: command-network/);
  assert.ok(details.includes(`Command: ${JSON.stringify(command)}`));
  assert.ok(details.includes(`Cwd: ${JSON.stringify(cwd)}`));
  assert.ok(details.includes("Network request: on · Network policy: permitted"));
  assert.ok(details.includes("Mount (read/write): cwd"));
  assert.ok(details.includes('Mount (read-only): "/inputs" from "/staging/other"'));
  assert.match(rendered, /Timeout: 1250 ms · Max output: 512 bytes/);
  assert.match(rendered, /"ORDINARY_NAME":"\[REDACTED\]"/);
  assert.match(rendered, /"path":" a  b ","authorization":"\[REDACTED\]"/);
  assert.doesNotMatch(rendered, /internal-|Fingerprint|sensitive-|Canonical paths|Original arguments|^Request:/m);
  assert.ok(makeDetails("/staging/actual target").includes('Canonical paths: ["/staging/actual target"]'));
  assert.ok(makeDetails(cwd, { command, timeout: 1.25, note: "  x " }).includes('Original arguments: {"timeout":1.25,"note":"  x "}'));
  assert.ok(makeDetails(cwd, { command: "  distinct  ", note: " z " }).includes('Original arguments: {"command":"  distinct  ","note":" z "}'));
});

function viewFixture(options: {
  status?: AgentRecord["status"]; run?: string; terminalRows?: number; terminalColumns?: number; childCount?: number;
  overlay?: boolean; keybindings?: Record<string, string>; mode?: "regular" | "fullscreen";
} = {}) {
  const root = { id: "root", task: "root", status: "idle", updatedAt: "now", policyRevision: "root-rev" } as AgentRecord;
  const children = Array.from({ length: options.childCount ?? 1 }, (_, index) => ({
    id: index === 0 ? "child" : `child-${index}`, parentId: "root", task: index === 0 ? "exact child" : `task ${index}`,
    status: options.status ?? "idle", ...(index === 0 && options.run ? { activeRunId: options.run } : {}), updatedAt: "now",
    policyRevision: "child-rev", session: { id: `child-session-${index}`, file: `child-${index}.jsonl` },
  }) as AgentRecord);
  const child = children[0]!;
  let readable = true;
  let outcomeCalls = 0;
  let pending: PendingApproval[] = [];
  const decisions: Parameters<HarnessRuntime["approvals"]["resolve"]>[] = [];
  const channel = createEventChannel<HarnessEvents>();
  const runtime = {
    scope: { agentId: "root", rootAgentId: "root" },
    events: channel.source,
    sessions: {
      requireAgent: async (id: string) => { if (id === "root") return root; const agent = children.find((item) => item.id === id); if (agent) return agent; throw new Error("Missing"); },
      listAgents: async () => [root, ...children],
      latestOutcome: async (id: string) => { outcomeCalls++; return { agentId: id, runId: "run", status: "completed", summary: "sensitive result" }; },
      readDraft: async () => [],
      withInputLock: async (_id: string, action: () => Promise<unknown>) => action(),
    },
    transcripts: {
      requireReadable: async () => { if (!readable) throw new Error("Denied"); },
      lastCompletedEntry: async () => "entry",
      readVisibleMessagesThrough: async () => ({ messages: [{ entryId: "entry", role: "assistant", text: "visible transcript" }], truncated: false }),
    },
    approvals: {
      pendingFor: async (childId?: string) => pending.filter(request => childId === undefined || request.binding.agentId === childId),
      resolve: async (...args: Parameters<HarnessRuntime["approvals"]["resolve"]>): Promise<ApprovalResolution> => {
        decisions.push(args);
        pending = pending.filter(item => item.id !== args[1]);
        return { id: args[1], outcome: args[3] === "approve" ? "approved" : "denied", resolvedAt: "now" };
      },
    },
    policy: { effective: async () => ({ revision: "child-rev" }) },
    runners: { for: () => { throw new Error("A replacement run must not be stopped"); } },
    commands: { cancelFor: async () => {} },
  } as unknown as HarnessRuntime;
  const lifetime = new AbortController();
  const bound: AgentsViewBound = { runtime, context: {} as ExtensionContext, closed: false, signal: lifetime.signal, drafts: new Map() };
  let command: Parameters<ExtensionAPI["registerCommand"]>[1] | undefined;
  const pi = { registerCommand(_name: string, value: Parameters<ExtensionAPI["registerCommand"]>[1]) { command = value; } } as unknown as ExtensionAPI;
  const notices: string[] = [];
  const transitions: string[] = [];
  const customOptions: unknown[] = [];
  const rootKeys: string[] = [];
  let component: Component | undefined;
  const tuiChildren: { render(width: number): readonly string[] }[] = [];
  const tui = {
    mode: options.mode ?? "fullscreen", terminal: { rows: options.terminalRows ?? 24, columns: options.terminalColumns ?? 110 }, children: tuiChildren,
    render(width: number) { return tuiChildren.flatMap(child => child.render(width)); }, requestRender() {},
  };
  const keys = new KeybindingsManager(options.keybindings);
  const colors: Record<string, string> = { border: "\x1b[34m", accent: "\x1b[35m", muted: "\x1b[90m" };
  const theme = { fg: (color: string, text: string) => colors[color] ? `${colors[color]}${text}\x1b[0m` : text };
  const ctx = {
    mode: "tui", hasUI: true,
    ui: {
      notify: (message: string) => notices.push(message),
      select: () => assert.fail("Agents must never open a nested stock dialog"),
      setFooter: () => assert.fail("Agents must not take ownership of the footer"),
      setEditorComponent: () => assert.fail("Agents must not replace the root editor"),
      custom: (factory: (...args: unknown[]) => Component, opts?: unknown) => {
        assert.equal(component, undefined, "only one custom surface is active");
        customOptions.push(opts);
        return new Promise<unknown>(resolve => {
          let closed = false;
          const created = factory(tui, theme, keys, (value: unknown) => {
            if (closed) return;
            closed = true;
            const previous = component;
            component = undefined;
            if (previous) { previous.focused = false; previous.dispose?.(); }
            transitions.push("custom closed");
            resolve(value);
          });
          if (closed) return;
          component = created;
          component.focused = true;
          transitions.push("custom opened");
        });
      },
    },
  } as unknown as ExtensionContext;
  bound.context = ctx;
  const opener = registerAgentsMenu(pi, () => bound, { overlay: options.overlay ?? false });
  return { root, child, children, runtime, lifetime, bound, command: () => command!, ctx, opener, notices, channel, tui, transitions, customOptions, decisions, rootKeys,
    get component() { return component; }, set pending(requests: PendingApproval[]) { pending = requests; },
    key(data: string) { if (component) component.handleInput?.(data); else rootKeys.push(data); },
    hostReset() {
      const previous = component;
      component = undefined;
      if (previous) { previous.focused = false; previous.dispose?.(); }
      transitions.push("host reset"); // Stock Pi removes it without resolving custom().
    },
    set readable(value: boolean) { readable = value; }, get outcomeCalls() { return outcomeCalls; } };
}

const plain = (component: Component, width = 72) => component.render(width).map(stripTerminalSequences).map(line => line.trimEnd());



test("/agents open <name> shows the name separately from a bounded task label", async () => {
  const f = viewFixture();
  Object.assign(f.child, { name: "child", task: `exact child ${"long title ".repeat(200)}` });
  const opening = f.command().handler("open child", f.ctx as never);
  await tick();
  const lines = plain(f.component!);
  assert.match(lines[0]!, /^─ child ─+ idle ─$/);
  assert.ok(lines[1]!.startsWith(" Task: exact child") && lines[1]!.endsWith("..."));
  assert.ok(lines.includes(" enter resume · shift+↑↓ page · shift+← back"), "opens the viewer directly, no action menu");
  assert.ok(!lines.some(line => line.startsWith("→ ")));
  for (const width of [1, 21, 60]) {
    for (let rows = 1; rows <= 7; rows++) {
      f.tui.terminal.rows = rows;
      const output = f.component!.render(width);
      assert.ok(output.length <= rows && output.every(line => visibleWidth(line) <= width));
    }
  }
  f.key("\x1b");
  await opening;
  assert.deepEqual(f.transitions, ["custom opened", "custom closed"]);
});

test("picker uses Pi's focused Input, plain themed borders and a bounded dense viewport", async () => {
  const f = viewFixture({ childCount: 24 });
  const opening = f.command().handler("", f.ctx as never);
  await tick();
  const component = f.component!;
  const rendered = component.render(72);
  const lines = plain(component);
  assert.equal(rendered[0], `\x1b[34m${"─".repeat(72)}\x1b[0m`);
  assert.equal(rendered.at(-1), rendered[0]);
  assert.ok(rendered[1]!.includes(CURSOR_MARKER));
  assert.equal(lines[1], ">");
  assert.equal(lines[2], "");
  assert.match(rendered[3]!, /^\x1b\[35m→ exact child/);
  assert.equal(lines.slice(3, -3).length, 10);
  assert.ok(lines.slice(3, -3).every(Boolean));
  assert.equal(lines.at(-3), "");
  assert.equal(rendered.at(-2), "\x1b[90m↑↓ navigate · Enter open · Esc/Ctrl+C back\x1b[0m");
  component.handleInput!("\x1b[A");
  assert.ok(plain(component).includes("→ task 23  idle"), "up wraps to the last row like Pi");
  component.handleInput!("\x1b[B");
  assert.ok(plain(component).includes("→ exact child  idle"));
  component.handleInput!("\x1b[6~");
  assert.ok(plain(component).includes("→ task 10  idle"));

  for (let rows = 1; rows <= 7; rows++) {
    f.tui.terminal.rows = rows;
    for (const width of [1, 21, 60]) {
      const output = component.render(width);
      assert.ok(output.length <= rows && output.every(line => visibleWidth(line) <= width));
      assert.ok(plain(component, width).some(line => line.startsWith(">")));
    }
    if (rows > 1) assert.ok(plain(component).includes("→ task 10  idle"));
  }
  component.handleInput!("\x1b");
  await opening;
});

test("native fullscreen reserves live footer and below-editor rows on resize", async () => {
  const f = viewFixture({ overlay: true, terminalRows: 20, childCount: 24 });
  let footer = ["cwd", "usage/model"];
  f.tui.children.push({ render: () => ["editor"] }, { render: () => ["below-editor widget"] }, { render: () => footer });
  const opening = f.command().handler("", f.ctx as never);
  await tick();
  const screen = f.component!;
  const overlay = (f.customOptions[0] as { overlayOptions: { anchor: string; margin: { bottom: number } } }).overlayOptions;
  assert.equal(overlay.anchor, "bottom-center");
  assert.ok(screen.render(72).length <= 17);
  assert.equal(overlay.margin.bottom, 3);

  footer = ["custom one", "custom two", "custom three", "custom four"];
  f.tui.terminal.rows = 13;
  const resized = plain(screen, 34);
  assert.equal(overlay.margin.bottom, 5);
  assert.ok(resized.length <= 8 && resized.includes(">"));
  assert.equal(resized.at(-1), "─".repeat(34));

  f.tui.terminal.rows = 4;
  assert.deepEqual(plain(screen, 34), [">"]);
  assert.equal(overlay.margin.bottom, 3);
  f.key("\r"); // No selectable row fits, but closing still works.
  assert.equal(f.component, screen);
  f.key("\x03");
  await opening;
  assert.deepEqual(f.transitions, ["custom opened", "custom closed"]);
});

test("native regular mode anchors above the footer even before the buffer fills a terminal", async () => {
  const f = viewFixture({ overlay: true, mode: "regular", terminalRows: 28, childCount: 14 });
  const body = Array<string>(10).fill("editor and transcript");
  f.tui.children.push({ render: () => body }, { render: () => ["widget"] }, { render: () => ["footer 1", "footer 2", "footer 3"] });
  const opening = f.command().handler("", f.ctx as never);
  await tick();
  const screen = f.component!;
  const { margin } = (f.customOptions[0] as { overlayOptions: { margin: { bottom: number } } }).overlayOptions;
  assert.ok(screen.render(60).length <= 10);
  assert.equal(margin.bottom, 18, "reserve the footer plus the part of the terminal below the document");
  body.push(...Array<string>(28).fill("more transcript"));
  assert.ok(screen.render(60).length <= 24);
  assert.equal(margin.bottom, 4, "after scrolling, reserve only rows below the editor");
  f.key("\x1b");
  await opening;
  assert.deepEqual(f.rootKeys, []);
});

test("Kitty input edits search and navigates; stock Escape and Ctrl+C cancel", async () => {
  setKittyProtocolActive(true);
  try {
    for (const cancel of ["\x1b[27;1:1u", "\x1b[99;5:1u", "\x1b", "\x03"]) {
      const f = viewFixture({ childCount: 5 });
      const opening = f.command().handler("", f.ctx as never);
      await tick();
      const component = f.component!;
      component.render(72);
      for (const key of ["\x1b[116u", "\x1b[120u", "\x1b[D", "\x1b[3~", "\x1b[200~ask\x1b[201~"]) component.handleInput!(key);
      assert.equal(plain(component)[1], "> task");
      component.handleInput!("\x1b[1;1B");
      assert.ok(plain(component).includes("→ task 2  idle"));
      component.handleInput!("\x1b[1;1A");
      assert.ok(plain(component).includes("→ task 1  idle"));
      component.handleInput!(cancel);
      await opening;
      assert.equal(f.component, undefined);
    }
  } finally { setKittyProtocolActive(false); }
});

test("picker honors remapped selection bindings without stealing ordinary search keys", async () => {
  const f = viewFixture({ childCount: 2, keybindings: { "tui.select.down": "ctrl+n", "tui.select.cancel": "ctrl+x" } });
  const opening = f.command().handler("", f.ctx as never);
  await tick();
  const component = f.component!;
  component.render(72);
  component.handleInput!("\x1b[110;5u");
  assert.ok(plain(component).includes("→ task 1  idle"));
  component.handleInput!("j");
  assert.equal(plain(component)[1], "> j");
  assert.ok(plain(component).includes("  No matching children"));
  component.handleInput!("\x1b[120;5u");
  await opening;
  assert.equal(f.component, undefined);
});

test("empty groups and filtered misses have no selectable row; live refresh keeps focus by child ID", async () => {
  const f = viewFixture({ childCount: 0 });
  const opening = f.command().handler("", f.ctx as never);
  await tick();
  const component = f.component!;
  const group = { id: "group", parentId: "root", mode: "async", childIds: [] } as const;
  f.channel.publish("group.created", group);
  await tick();
  assert.ok(plain(component).includes("  No child agents"));
  for (const key of ["\x1b[A", "\x1b[B", "\x1b[6~", "\x1b[13u"]) component.handleInput!(key);
  assert.ok(plain(component).includes("  No child agents"));
  const parent = { id: "p", parentId: "root", task: "parent", status: "idle" } as AgentRecord;
  const child = { id: "a", parentId: "p", task: "nested child", status: "running" } as AgentRecord;
  f.children.push(parent, child, { id: "u", parentId: "unrelated", task: "exclude me", status: "idle" } as AgentRecord);
  f.channel.publish("group.created", { ...group, childIds: [parent.id, child.id] });
  await tick();
  assert.doesNotMatch(plain(component).join("\n"), /exclude me/);
  component.handleInput!("\x1b[B");
  assert.ok(plain(component).includes("→ └─ nested child  running"));
  f.children.unshift({ id: "b", parentId: "root", task: "new first row", status: "idle" } as AgentRecord);
  f.channel.publish("agent.changed", child);
  await tick();
  assert.ok(plain(component).includes("→ └─ nested child  running"));
  component.handleInput!("junk");
  component.handleInput!("\x1b[13u");
  assert.ok(plain(component).includes("  No matching children"));
  assert.doesNotMatch(plain(component).join("\n"), /→|Read transcript/);
  component.handleInput!("\x1b");
  await opening;
});

test("fleet shows true connectors, ancestor context while searching, handles and stable identity", async () => {
  const f = viewFixture({ childCount: 0 });
  const mk = (id: string, parentId: string, task: string, extra: Partial<AgentRecord> = {}) =>
    ({ id, parentId, task, status: "idle", updatedAt: "now", policyRevision: "child-rev", session: { id: `s-${id}`, file: `${id}.jsonl` }, ...extra }) as AgentRecord;
  f.children.push(mk("a", "root", "alpha"), mk("a1", "a", "build", { name: "builder" } as Partial<AgentRecord>), mk("a1x", "a1", "leaf one", { status: "running" }),
    mk("a2", "a", "second"), mk("b", "root", "beta"));
  f.children[3] = { ...f.children[3]!, status: "waiting-approval", activeRunId: approvalRunId() } as AgentRecord;
  f.pending = [request("Run it", "ap", "a2")];
  const opening = f.command().handler("", f.ctx as never);
  await tick();
  const screen = f.component!;
  assert.deepEqual(plain(screen).slice(3, 8), [
    "→ alpha  idle", "  ├─ @builder build  idle", "  │  └─ leaf one  running", "  └─ second  waiting-approval  ! approval pending", "  beta  idle",
  ]);
  for (const key of "leaf") f.key(key);
  assert.deepEqual(plain(screen).slice(3, 6), ["  alpha  idle", "  └─ @builder build  idle", "→    └─ leaf one  running"]);
  const rendered = screen.render(72);
  assert.match(rendered[3]!, /^\x1b\[90m  alpha/, "ancestor context is muted");
  for (let i = 0; i < 4; i++) f.key("\x7f");
  for (const key of "@builder") f.key(key);
  assert.ok(plain(screen).includes("→ └─ @builder build  idle") || plain(screen).includes("→ ├─ @builder build  idle"));
  f.children.unshift(mk("z", "root", "new first"));
  f.channel.publish("agent.changed", f.children[0]!);
  await tick();
  assert.ok(plain(screen).some(line => line.startsWith("→") && line.includes("@builder build")), "focus follows identity across refresh");
  f.key("\t");
  await tick(); await tick();
  assert.ok(plain(screen).some(line => /build/.test(line)), "Tab opens the conversation directly");
  assert.doesNotMatch(plain(screen).join("\n"), /Read transcript/);
  f.key("\x1b[21~"); // Chat Back returns to the fleet with filter and focus intact.
  await tick(); await tick();
  assert.equal(plain(screen)[1], "> @builder");
  assert.ok(plain(screen).some(line => line.startsWith("→") && line.includes("@builder build")));
  f.key("\x1b");
  await opening;
  assert.deepEqual(f.transitions, ["custom opened", "custom closed"]);
});

test("fleet rows open chat on a fullscreen click and ignore drags", async () => {
  const f = viewFixture({ childCount: 3 });
  const opening = f.command().handler("", f.ctx as never);
  await tick();
  const screen = f.component!;
  const lines = plain(screen);
  const y = lines.indexOf("  task 2  idle");
  const mouse = (type: string, x = 3) => screen.handleMouse!({ type, button: "left", x, y } as never);
  mouse("press"); mouse("drag"); mouse("release"); mouse("click");
  assert.equal(f.component, screen);
  assert.ok(plain(screen).includes("  task 2  idle"));
  mouse("press"); mouse("release"); mouse("click");
  await tick(); await tick();
  assert.doesNotMatch(plain(screen).join("\n"), /Read transcript|^> /m);
  f.key("\x1b[21~");
  await tick(); await tick();
  assert.ok(plain(screen).includes("→ task 2  idle"));
  f.key("\x1b");
  await opening;
});

test("picker, actions and chat retain one focus owner and preserve drafts, filter and focus on Back", async () => {
  const f = viewFixture({ childCount: 5, status: "running", overlay: true });
  const opening = f.command().handler("", f.ctx as never);
  await tick();
  const screen = f.component!;
  screen.render(72);
  for (const key of ["task", "\x1b[1;1B", "\x1b[57414;1u"]) f.key(key);
  await tick();
  // The moved selection was never painted: Enter only repaints and opens nothing.
  assert.match(plain(screen).join("\n"), /^> task/m);
  for (const key of ["\x1b[57414;1u", "\x1b[57414;1u", "ignored while loading"]) f.key(key);
  await tick();
  f.key("\r"); // The viewer exists, but has not been painted yet: Enter must not open the composer.
  assert.match(plain(screen)[0]!, /^─ agent ─+ running ─$/);
  assert.doesNotMatch(plain(screen).join("\n"), /steer ›/);
  await f.opener("child", f.ctx, f.bound); // A widget click must not open another dialog.
  assert.deepEqual(f.transitions, ["custom opened"]);
  screen.render(72);
  f.key("\r");
  await tick();
  assert.equal(f.component, screen);
  assert.equal((screen as Component & { capturesViewportInput?: boolean }).capturesViewportInput, true);
  screen.focused = false;
  assert.ok(!screen.render(72).some(line => line.includes(CURSOR_MARKER)));
  screen.focused = true;
  assert.ok(screen.render(72).some(line => line.includes(CURSOR_MARKER)));
  f.key("child draft");
  assert.match(plain(screen).join("\n"), /child draft/);
  f.key("\x1b[21~"); // Dedicated F10 Back, not interrupt.
  await tick();
  assert.equal(f.bound.drafts.get("child-2"), "child draft");
  let lines = plain(screen);
  assert.equal(lines[1], "> task");
  assert.ok(lines.includes("→ task 2  running"));
  f.key("\r");
  await tick();
  screen.render(72);
  f.key("\r");
  assert.match(plain(screen).join("\n"), /child draft/);
  f.key("\x1b[21~");
  await tick();
  lines = plain(screen);
  assert.equal(lines[1], "> task");
  assert.ok(lines.includes("→ task 2  running"));
  assert.equal(f.customOptions.length, 1);
  assert.ok((f.customOptions[0] as { overlay?: boolean }).overlay);
  f.key("\x1b[99;5u");
  await opening;
  assert.deepEqual(f.transitions, ["custom opened", "custom closed"]);
  assert.deepEqual(f.rootKeys, []);
  assert.equal(f.bound.dismiss, undefined);
  assert.deepEqual(f.notices, []);
});

test("loading consumes buffered keys and can be cancelled without waiting for the child lookup", async () => {
  const f = viewFixture();
  const opening = f.command().handler("", f.ctx as never);
  await tick();
  const screen = f.component!;
  screen.render(72);
  const lookup = deferred<AgentRecord>();
  f.runtime.sessions.requireAgent = () => lookup.promise;
  f.key("\r");
  await tick();
  assert.match(plain(screen).join("\n"), /Opening agent…/);
  for (const key of ["\r", "\x1b[13u", "\x1b[27u", "\r"]) f.key(key);
  await opening;
  assert.deepEqual(f.rootKeys, []);
  lookup.resolve(f.child);
  await tick();
  assert.deepEqual(f.transitions, ["custom opened", "custom closed"]);
  assert.equal(f.bound.dismiss, undefined);
  assert.deepEqual(f.notices, []);
});

test("a Pi-reported shrink blocks child sends before repaint, but not Escape or Back", async () => {
  const f = viewFixture({ overlay: true, terminalRows: 12, status: "running", run: "run", keybindings: { "app.message.followUp": "ctrl+f" } });
  f.tui.children.push({ render: () => ["editor"] }, { render: () => [] }, { render: () => ["cwd", "usage/model"] });
  const stopped = deferred<void>();
  let sends = 0;
  Object.assign(f.runtime, { native: {
    signal: f.lifetime.signal,
    async sendChildInput() { sends++; throw new Error("must not submit an invisible draft"); },
  } });
  Object.assign(f.runtime.sessions, {
    setStatus: async (_id: string, status: string) => { Object.assign(f.child, { status }); },
    recordInterruption: async () => { Object.assign(f.child, { activeRunId: undefined, status: "interrupted" }); stopped.resolve(); },
  });
  Object.assign(f.runtime.approvals, { cancelPendingFor: async () => {} });
  f.runtime.runners.for = () => ({ agentId: f.child.id, clearQueuedInput: async () => [], abortAndWait: async () => {} } as unknown as AgentRunner);
  const opening = f.opener("child", f.ctx, f.bound);
  await tick();
  const screen = f.component!;
  screen.render(34);
  f.key("\r"); // Open the steer composer; it accepts input only after it is painted.
  screen.render(34);
  const draft = "child draft ".repeat(20);
  f.key(draft);
  const lines = screen.render(34);
  assert.ok(lines.length <= 10 && lines.some(line => line.includes(CURSOR_MARKER)));
  assert.match(plain(screen, 34).join("\n"), /steer ›/);
  assert.doesNotMatch(plain(screen, 34).join("\n"), /Resize terminal/);

  f.tui.terminal.rows = 3;
  f.key("\r");
  f.key("\x06"); // Both arrive after Pi reports the new size but before it paints.
  await tick();
  assert.equal(sends, 0);
  assert.equal(f.bound.drafts.get("child"), draft);
  assert.equal(sends, 0);
  assert.equal(f.component, screen);
  f.tui.terminal.rows = 12;
  f.key("\x1b[21~"); // Back also works before the larger viewport repaints.
  await opening;
  assert.equal(f.bound.drafts.get("child"), draft);
  stopped.resolve();
  assert.deepEqual(f.transitions, ["custom opened", "custom closed"]);
  assert.deepEqual(f.rootKeys, []);
});

test("a child receipt can reconcile its draft across dialog close within the same root lifetime", async () => {
  const f = viewFixture({ status: "running", run: "run" });
  const dispatched = deferred<InputMessage>();
  const accepted = deferred<void>();
  Object.assign(f.runtime, { native: {
    signal: f.lifetime.signal,
    async sendChildInput(id: string, input: InputMessage) {
      dispatched.resolve(input);
      await accepted.promise;
      return { id: input.id, agentId: id, disposition: "queued" };
    },
  } });
  const opening = f.opener("child", f.ctx, f.bound);
  await tick();
  f.component!.render(72);
  assert.match(plain(f.component!).join("\n"), /visible transcript/);
  f.key("\r");
  f.component!.render(72);
  f.key("sent child draft");
  f.component!.render(72);
  f.key("\r");
  assert.equal((await dispatched.promise).text, "sent child draft");
  f.key("\x1b[21~");
  await tick();
  f.component!.render(72);
  f.key("\x1b");
  await opening;
  assert.equal(f.bound.drafts.get("child"), "sent child draft");
  accepted.resolve();
  await tick();
  assert.equal(f.bound.drafts.get("child"), "");
});

test("closing an Agents flow aborts the active surface and ignores late refreshes", async () => {
  const f = viewFixture();
  const rows = deferred<AgentRecord[]>();
  Object.assign(f.runtime.sessions, { listAgents: () => rows.promise });
  const opening = f.command().handler("", f.ctx as never);
  await tick();
  f.lifetime.abort();
  await opening;
  rows.resolve([f.root, f.child]);
  await tick();
  assert.deepEqual(f.transitions, ["custom opened", "custom closed"]);
  assert.deepEqual(f.notices, []);
  assert.equal(f.bound.dismiss, undefined);
});

test("SDK disposal during chat ends the flow without remounting an old picker", async () => {
  const f = viewFixture({ overlay: true });
  const opening = f.command().handler("", f.ctx as never);
  await tick();
  f.component!.render(72);
  f.key("\r");
  await tick();
  assert.deepEqual(f.notices, []);
  assert.match(plain(f.component!).join("\n"), /visible transcript/);
  f.hostReset();
  await opening;
  assert.equal(f.component, undefined);
  assert.equal(f.bound.dismiss, undefined);
  assert.deepEqual(f.transitions, ["custom opened", "host reset"], "host reset must not call SDK done()");
  assert.deepEqual(f.notices, []);
});

function approvalFixture(options?: Parameters<typeof viewFixture>[0]) {
  const f = viewFixture(options);
  for (const [index, child] of f.children.entries()) Object.assign(child, { status: "waiting-approval", activeRunId: approvalRunId(index) });
  return f;
}

function chooseDecision(f: ReturnType<typeof viewFixture>, decision: "Deny" | "Approve once", width = 72) {
  const screen = plain(f.component!, width).join("\n");
  assert.match(screen, decision === "Deny" ? /d deny/ : /y approve(?! \(locked\))/);
  f.key(decision === "Deny" ? "d" : "y");
}

test("/agents approvals opens the sole owned descendant request directly without deciding", async () => {
  const f = approvalFixture({ childCount: 3 });
  Object.assign(f.children[1]!, { parentId: f.child.id });
  Object.assign(f.children[2]!, { parentId: "unrelated-root" });
  f.pending = [request("Root request must not appear", "root-approval", "root", null),
    request("Unrelated request must not appear", "unrelated-approval", f.children[2]!.id, approvalRunId(2)),
    request("Exact owned request", "grandchild-approval", f.children[1]!.id, approvalRunId(1))];
  const opening = f.command().handler("approvals", f.ctx as never);
  await tick();
  f.key("\r"); // Loading/unpainted input cannot select anything.
  const output = plain(f.component!).join("\n");
  assert.match(output, /Child: unnamed · Approval: grandchild-approval/);
  assert.doesNotMatch(output, /child-1/);
  assert.match(output, /Exact owned request/);
  assert.doesNotMatch(output, /Root request|Unrelated request|Pending child approvals/);
  f.key("\r"); // Enter is not a decision key.
  await tick();
  assert.deepEqual(f.decisions, []);
  f.key("\x1b");
  await opening;
  assert.deepEqual(f.decisions, []);
  assert.deepEqual(f.transitions, ["custom opened", "custom closed"]);
  assert.equal((await f.runtime.approvals.pendingFor()).length, 3);
});

test("/agents approvals is TUI-only and reports empty or unavailable approvals without exposing errors", async () => {
  const f = viewFixture();
  const pendingFor = f.runtime.approvals.pendingFor;
  let reads = 0;
  f.runtime.approvals.pendingFor = async (id) => { reads++; return pendingFor(id); };
  for (const other of [{ ...f.ctx, mode: "rpc" }, { ...f.ctx, hasUI: false }]) await f.command().handler("approvals", other as never);
  assert.equal(reads, 0);
  assert.deepEqual(f.transitions, []);
  assert.ok(f.notices.every(notice => notice.includes("interactive Pi TUI")));
  await f.command().handler("approvals", f.ctx as never);
  assert.match(f.notices.at(-1)!, /No pending approvals/);
  f.runtime.approvals.pendingFor = async () => { throw new Error("private broker error"); };
  await f.command().handler("approvals", f.ctx as never);
  assert.equal(f.notices.at(-1), "Child approvals are unavailable.");
  assert.deepEqual(f.decisions, []);
});

test("multiple approvals select an exact ID, restore focus by ID on Back, and never decide the next request", async () => {
  const f = approvalFixture();
  const first = request("Same description", "first-approval");
  const second = request("Same description", "second-approval");
  f.pending = [first, second];
  const opening = f.command().handler("approvals", f.ctx as never);
  await tick();
  const screen = f.component!;
  const list = plain(screen).join("\n");
  assert.match(list, /Pending child approvals \(2\)/);
  assert.match(list, /→ .*first-approval/);
  assert.match(list, /  .*second-approval/);
  f.key("\x1b[B"); f.key("\r"); // Enter cannot select before the new focused row renders.
  assert.match(plain(screen).join("\n"), /→ .*second-approval/);
  f.key("\r");
  await tick();
  assert.match(plain(screen).join("\n"), /Approval: second-approval/);
  f.key("\x1b");
  await tick();
  assert.match(plain(screen).join("\n"), /→ .*second-approval/);
  f.key("\r");
  await tick();
  assert.match(plain(screen).join("\n"), /Approval: second-approval/);
  chooseDecision(f, "Deny");
  await tick();
  const remaining = plain(screen).join("\n");
  assert.match(remaining, /Pending child approvals \(1\)/);
  assert.match(remaining, /→ .*first-approval/);
  assert.doesNotMatch(remaining, /second-approval|Approve once/);
  assert.deepEqual(f.decisions.map(args => args.slice(0, 4)), [["root", second.id, second.binding, "deny"]]);
  assert.equal(f.decisions[0]?.[4]?.expectedRunId, f.child.activeRunId);
  assert.equal(f.notices.at(-1), "Denied · second-approval");
  f.key("\x1b");
  await opening;
  assert.deepEqual(f.transitions, ["custom opened", "custom closed"]);
});

test("a first-open picker excludes old and unbound requests when a replacement run is already active", async () => {
  const f = approvalFixture({ childCount: 2 });
  const old = request("For run A", "old-approval");
  const unbound = request("Unbound request", "legacy-approval", f.child.id, null);
  Object.assign(f.child, { activeRunId: "replacement-run", status: "running" });
  const current = request("For run B", "live-approval", f.child.id, "replacement-run");
  const other = request("Other child", "other-approval", f.children[1]!.id, approvalRunId(1));
  f.pending = [old, unbound, current, other];
  const opening = f.command().handler("approvals", f.ctx as never);
  await tick();
  const output = plain(f.component!).join("\n");
  assert.match(output, /Pending child approvals \(2\)/);
  assert.match(output, /→ .*live-approval/);
  assert.match(output, /other-approval/);
  assert.doesNotMatch(output, /old-approval|legacy-approval|For run A|Unbound request/);
  f.key("\r");
  await tick();
  assert.match(plain(f.component!).join("\n"), /Approval: live-approval/);
  chooseDecision(f, "Approve once");
  await tick();
  assert.deepEqual(f.decisions.map(args => [args[1], args[4]?.expectedRunId]), [[current.id, "replacement-run"]]);
  assert.deepEqual((await f.runtime.approvals.pendingFor(f.child.id)).map(item => item.id), [old.id, unbound.id]);
  assert.match(plain(f.component!).join("\n"), /Pending child approvals \(1\)/);
  f.key("\x1b");
  await opening;
});

test("old and unbound approvals are not reviewable in the child action, widget path, or tree badge", async () => {
  const f = approvalFixture();
  Object.assign(f.child, { activeRunId: "replacement-run" });
  const old = request("Old request", "old-approval");
  const legacy = request("Unbound request", "legacy-approval", f.child.id, null);
  f.pending = [old, legacy];
  await f.opener(f.child.id, f.ctx, f.bound, true);
  assert.match(f.notices.at(-1)!, /no matching active child run/);
  const actions = f.opener(f.child.id, f.ctx, f.bound);
  await tick();
  const menu = plain(f.component!).join("\n");
  assert.match(menu, /visible transcript/, "stale requests skip review and open the chat");
  assert.doesNotMatch(menu, /Wants to run|old-approval|legacy-approval/);
  f.key("\x1b");
  await actions;

  const tree = f.command().handler("", f.ctx as never);
  await tick();
  assert.match(plain(f.component!).join("\n"), /exact child/);
  assert.doesNotMatch(plain(f.component!).join("\n"), /approval pending/);
  const current = request("Current request", "live-approval", f.child.id, "replacement-run");
  f.pending = [old, legacy, current];
  f.channel.publish("approval.requested", current);
  await tick();
  assert.match(plain(f.component!).join("\n"), /approval pending/);
  f.key("\x1b");
  await tree;
  assert.deepEqual(f.decisions, []);
});

test("a listed request that settled elsewhere never opens its replacement automatically", async () => {
  const f = approvalFixture();
  const stale = request("Unavailable request", "first");
  const remaining = request("Different request", "second");
  f.pending = [stale, remaining];
  const opening = f.command().handler("approvals", f.ctx as never);
  await tick();
  assert.match(plain(f.component!).join("\n"), /→ .*first/);
  f.pending = [remaining];
  f.key("\r");
  await tick();
  const lines = plain(f.component!).join("\n");
  assert.match(lines, /Pending child approvals \(1\)/);
  assert.match(lines, /→ .*second/);
  assert.doesNotMatch(lines, /Approval: second/);
  assert.deepEqual(f.decisions, []);
  assert.match(f.notices.at(-1)!, /no decision recorded here/);
  f.key("\x1b");
  await opening;
});

test("a picker refresh does not bind a still-pending approval to a replacement run", async () => {
  const f = approvalFixture({ childCount: 2 });
  const first = request("For the original run", "first");
  const second = request("Other request", "second", f.children[1]!.id, approvalRunId(1));
  f.pending = [first, second];
  const opening = f.command().handler("approvals", f.ctx as never);
  await tick();
  assert.match(plain(f.component!).join("\n"), /→ .*first/);
  Object.assign(f.child, { activeRunId: "replacement-run" });
  f.key("\r");
  await tick();
  const output = plain(f.component!).join("\n");
  assert.match(output, /Pending child approvals \(1\)/);
  assert.match(output, /→ .*second/);
  assert.doesNotMatch(output, /first|For the original run/);
  assert.match(f.notices.at(-1)!, /child run changed; no decision recorded/);
  assert.deepEqual(f.decisions, []);
  f.key("\x1b");
  await opening;
});

test("pending requests are unavailable when their child is stopping or has no active run", async () => {
  for (const child of [{ status: "stopping" }, { status: "running", activeRunId: undefined }]) {
    const f = approvalFixture();
    Object.assign(f.child, child);
    f.pending = [request()];
    await f.command().handler("approvals", f.ctx as never);
    assert.match(f.notices.at(-1)!, /no matching active child run/);
    assert.deepEqual(f.decisions, []);
    assert.equal((await f.runtime.approvals.pendingFor(f.child.id)).length, 1);
  }
});

test("approval detail stays bounded with discoverable decisions; buffered paging cannot skip unseen detail", async () => {
  const f = approvalFixture({ terminalRows: 9 });
  const rows = Array.from({ length: 10 }, (_, index) => `argument ${index}   with spaces`);
  const pending = request(["Run these exact arguments", ...rows, "Final path: /workspace/a b"].join("\n"));
  f.pending = [pending];
  const opening = f.opener(f.child.id, f.ctx, f.bound, true);
  await tick();
  const screen = f.component!;
  const first = plain(screen, 65);
  assert.ok(first.at(-1) === " y approve (locked) · d deny · shift+↑↓ page · shift+← back");
  assert.match(first.join("\n"), /\[details 1\/\d+ read — scroll to read all before approving\]/);
  assert.doesNotMatch(first.join("\n"), /Final path/);
  screen.handleInput!("y");
  await tick();
  assert.deepEqual(f.decisions, [], "y is locked before all details are read");
  // Buffered paging before a repaint cannot count unseen pages as read.
  for (let i = 0; i < 10; i++) screen.handleInput!("\x1b[6~");
  screen.handleInput!("y");
  await tick();
  assert.deepEqual(f.decisions, []);
  const second = plain(screen, 65);
  assert.doesNotMatch(second.join("\n"), /Final path/);
  assert.match(second.join("\n"), /y approve \(locked\)/);
  screen.handleInput!("y");
  await tick();
  assert.deepEqual(f.decisions, [], "skipped pages were never painted");
  const consumed = [...first, ...second];
  screen.handleInput!("\x1b[5~");
  for (let i = 0; i < 12; i++) {
    const page = plain(screen, 65);
    assert.ok(page.length <= 9 && page.every(line => visibleWidth(line) <= 65));
    consumed.push(...page);
    screen.handleInput!("\x1b[6~");
  }
  for (const row of rows) assert.ok(consumed.some(line => line.includes(row)), `Missing ${row}`);
  const end = plain(screen, 65);
  assert.ok(end.some(line => line.includes("Final path: /workspace/a b")));
  assert.match(end.join("\n"), /\[details (\d+)\/\1 read\]/);
  assert.match(end.at(-1)!, /^ y approve · d deny/);
  screen.handleInput!("\r");
  screen.handleInput!("\x1b");
  await opening;
  assert.deepEqual(f.decisions, []);
});

test("approval detail pages with laptop Shift+Up/Down aliases under the same read-all guard", async () => {
  const f = approvalFixture({ terminalRows: 9 });
  const rows = Array.from({ length: 10 }, (_, index) => `argument ${index}`);
  f.pending = [request(["Run these exact arguments", ...rows, "Final path: /workspace/a b"].join("\n"))];
  const opening = f.opener(f.child.id, f.ctx, f.bound, true);
  await tick();
  const screen = f.component!;
  const first = plain(screen, 65);
  assert.match(first.at(-1)!, /shift\+↑↓ page/);
  assert.doesNotMatch(first.join("\n"), /PgUp|Final path/);
  screen.handleInput!("\x1b[1;2B");
  const second = plain(screen, 65);
  assert.notDeepEqual(second, first);
  assert.match(second.join("\n"), /y approve \(locked\)/, "one page down is not yet the end");
  screen.handleInput!("\x1b[1;2A");
  assert.deepEqual(plain(screen, 65).slice(0, 6), first.slice(0, 6), "Shift+Up returns to the first page");
  for (let i = 0; i < 10; i++) { screen.handleInput!("\x1b[b"); plain(screen, 65); } // rxvt Shift+Down
  const end = plain(screen, 65);
  assert.ok(end.some(line => line.includes("Final path: /workspace/a b")) && /^ y approve ·/.test(end.at(-1)!));
  assert.deepEqual(f.decisions, [], "paging never decides");
  screen.handleInput!("\r");
  screen.handleInput!("\x1b");
  await opening;
  assert.deepEqual(f.decisions, []);
});

test("approval Shift paging is not added when the user bound Shift+arrows", async () => {
  const f = approvalFixture({ terminalRows: 9, keybindings: { "tui.select.pageUp": "shift+up" } });
  f.pending = [request(["Run", ...Array.from({ length: 10 }, (_, i) => `arg ${i}`)].join("\n"))];
  const opening = f.opener(f.child.id, f.ctx, f.bound, true);
  await tick();
  const screen = f.component!;
  const first = plain(screen, 65);
  assert.match(first.at(-1)!, /PgUp\/PgDn page/);
  screen.handleInput!("\x1b[1;2B");
  assert.deepEqual(plain(screen, 65), first);
  screen.handleInput!("\x1b");
  await opening;
  assert.deepEqual(f.decisions, []);
});

test("approval requires a rendered focused decision and rejects pre-paint row or column resizes", async () => {
  for (const axis of ["rows", "columns"] as const) {
    const f = approvalFixture({ terminalColumns: 72 });
    f.pending = [request()];
    const opening = f.opener(f.child.id, f.ctx, f.bound, true);
    await tick();
    const screen = f.component!;
    f.key("y");
    await tick();
    assert.deepEqual(f.decisions, [], "no decision before the review is painted");
    assert.match(plain(screen).at(-1)!, /^ y approve · d deny/);
    const prior = f.tui.terminal[axis];
    f.tui.terminal[axis] = axis === "rows" ? 4 : 12;
    f.key("y");
    f.key("d");
    await tick();
    assert.deepEqual(f.decisions, [], "Pi has reported a smaller terminal but not yet painted it");
    const small = plain(screen, f.tui.terminal.columns);
    assert.ok(small.length <= f.tui.terminal.rows && small.every(line => visibleWidth(line) <= f.tui.terminal.columns));
    assert.match(small[0]!, /^Resize/);
    f.key("y");
    await tick();
    assert.deepEqual(f.decisions, []);
    f.tui.terminal[axis] = prior;
    f.key("y");
    await tick();
    assert.deepEqual(f.decisions, [], "the restored geometry must be painted again");
    plain(screen);
    f.key("\x1b");
    await opening;
    assert.deepEqual(f.decisions, []);
  }
});

test("a terminal resize reported on the turn after confirmation cannot decide the old frame", async () => {
  const f = approvalFixture({ terminalColumns: 72 });
  f.pending = [request()];
  const opening = f.command().handler("approvals", f.ctx as never);
  await tick();
  const screen = f.component!;
  plain(screen);
  chooseDecision(f, "Approve once");
  f.tui.terminal.columns = 34; // Pi processes the resize after dispatching the key.
  await tick();
  assert.match(plain(screen, 34).at(-1)!, /y approve/);
  assert.equal(f.component, screen);
  assert.deepEqual(f.decisions, []);
  f.key("\x1b");
  await opening;
});

test("refocusing the approval review requires a new rendered view before deciding", async () => {
  const f = approvalFixture();
  f.pending = [request()];
  const opening = f.command().handler("approvals", f.ctx as never);
  await tick();
  const screen = f.component!;
  plain(screen);
  screen.focused = false;
  plain(screen);
  screen.focused = true;
  f.key("d");
  await tick();
  assert.deepEqual(f.decisions, [], "refocus requires a new painted frame");
  plain(screen);
  chooseDecision(f, "Deny");
  await opening;
  assert.equal(f.decisions[0]?.[3], "deny");
});

test("viewer opens a live approval first, Esc continues to chat, and a replaced request is rejected", async () => {
  const f = approvalFixture();
  const pending = request();
  f.pending = [pending];
  let opening = f.opener(f.child.id, f.ctx, f.bound);
  await tick();
  assert.match(plain(f.component!).join("\n"), /Run the requested operation/);
  assert.deepEqual(f.transitions, ["custom opened"]);
  f.key("\x1b[27u");
  await tick();
  assert.deepEqual(f.decisions, []);
  assert.match(plain(f.component!)[0]!, /^─ agent ─+ needs approval/, "Esc leaves review for the chat viewer");
  f.key("\x1b");
  await opening;
  opening = f.opener(f.child.id, f.ctx, f.bound);
  await tick();
  const screen = f.component!;
  plain(screen);
  f.pending = [{ ...pending, id: "replacement" }];
  chooseDecision(f, "Approve once");
  await tick();
  await tick();
  assert.deepEqual(f.decisions, []);
  assert.match(f.notices.at(-1)!, /no decision recorded/);
  f.lifetime.abort();
  await opening;
  assert.equal(f.bound.dismiss, undefined);
});

test("explicit approval forwards the displayed binding and run across eligible status changes", async () => {
  for (const outcome of ["approved", "stale", "cancelled"] as const) {
    const f = approvalFixture();
    const pending = request();
    f.pending = [pending];
    const resolve = f.runtime.approvals.resolve;
    f.runtime.approvals.resolve = async (...args) => ({ ...await resolve(...args), outcome });
    const opening = f.opener(f.child.id, f.ctx, f.bound, true);
    await tick();
    const screen = f.component!;
    plain(screen);
    Object.assign(f.child, { status: "running" });
    f.channel.publish("agent.changed", f.child);
    chooseDecision(f, "Approve once");
    await opening;
    assert.deepEqual(f.decisions.map(args => args.slice(0, 4)), [["root", pending.id, pending.binding, "approve"]]);
    assert.ok(f.decisions[0]?.[4]?.signal instanceof AbortSignal);
    assert.equal(f.decisions[0]?.[4]?.expectedRunId, f.child.activeRunId);
    assert.equal(f.customOptions.length, 1);
    if (outcome === "approved") assert.equal(f.notices.at(-1), "Approved once · approval");
    else assert.match(f.notices.at(-1)!, /no decision recorded/);
  }
});

test("a stopping or replaced run is rejected before submit even without a change event", async () => {
  for (const child of [{ status: "stopping" }, { activeRunId: "replacement-run" }]) {
    const f = approvalFixture();
    f.pending = [request()];
    const opening = f.command().handler("approvals", f.ctx as never);
    await tick();
    plain(f.component!);
    Object.assign(f.child, child);
    chooseDecision(f, "Approve once");
    await opening;
    assert.deepEqual(f.decisions, []);
    assert.match(f.notices.at(-1)!, /child run changed; no decision recorded/);
    assert.equal((await f.runtime.approvals.pendingFor(f.child.id)).length, 1);
  }
});

test("a changed broker child-run binding rejects the picked approval even when its ID and policy binding match", async () => {
  const f = approvalFixture();
  const pending = request();
  f.pending = [pending];
  const opening = f.command().handler("approvals", f.ctx as never);
  await tick();
  plain(f.component!);
  f.pending = [{ ...pending, childRunId: "different-run" }];
  chooseDecision(f, "Approve once");
  await opening;
  assert.deepEqual(f.decisions, []);
  assert.match(f.notices.at(-1)!, /no decision recorded here/);
});

test("a resolution or stop observed during the submission recheck prevents broker submission", async () => {
  for (const race of ["resolution", "stop"] as const) {
    const f = approvalFixture();
    const pending = request();
    f.pending = [pending];
    const resolving = deferred<void>();
    const release = deferred<void>();
    const pendingFor = f.runtime.approvals.pendingFor;
    let reads = 0;
    f.runtime.approvals.pendingFor = async id => {
      const snapshot = await pendingFor(id);
      if (id && ++reads === 2) { resolving.resolve(); await release.promise; }
      return snapshot;
    };
    const opening = f.command().handler("approvals", f.ctx as never);
    await tick();
    plain(f.component!);
    chooseDecision(f, "Approve once");
    await resolving.promise;
    if (race === "stop") {
      Object.assign(f.child, { status: "stopping" });
      f.channel.publish("agent.changed", f.child); // The approval row is still pending during Stop.
    } else {
      f.channel.publish("approval.resolved", { id: pending.id, outcome: "denied", resolvedAt: "now" });
      f.pending = [];
    }
    release.resolve();
    await opening;
    assert.deepEqual(f.decisions, []);
    assert.match(f.notices.at(-1)!, /no decision recorded here/);
  }
});

test("approval closes on policy, broker or run invalidation, and unexpected selections cannot decide", async () => {
  for (const invalidate of ["policy", "broker", "stop", "dispose", "unexpected"] as const) {
    const f = approvalFixture();
    const pending = request();
    f.pending = [pending];
    if (invalidate === "unexpected") f.ctx.ui.custom = async () => "Approve once" as never;
    const opening = f.opener(f.child.id, f.ctx, f.bound, true);
    await tick();
    if (invalidate === "policy") f.channel.publish("policy.changed", { agentId: f.child.id, revision: "changed" } as HarnessEvents["policy.changed"]);
    if (invalidate === "broker") f.channel.publish("approval.resolved", { id: pending.id, outcome: "cancelled", resolvedAt: "now" });
    if (invalidate === "stop") f.channel.publish("agent.changed", { ...f.child, status: "stopping" });
    if (invalidate === "dispose") f.hostReset();
    await opening;
    assert.equal(f.component, undefined);
    assert.equal(f.bound.dismiss, undefined);
    assert.deepEqual(f.decisions, []);
    if (invalidate === "policy" || invalidate === "broker" || invalidate === "stop") assert.match(f.notices.at(-1)!, /no decision recorded/);
  }
});

test("/agents show never exposes latestOutcome when transcript authorization fails", async () => {
  const f = viewFixture(); f.readable = false;
  Object.assign(f.child, { name: "child" });
  await f.command().handler("show child", f.ctx as never);
  assert.equal(f.outcomeCalls, 0);
  assert.match(f.notices[0]!, /Transcript unavailable/);
  assert.doesNotMatch(f.notices[0]!, /sensitive result/);
});

test("JSON inspection exposes only the authorized result summary and recognizes empty transcripts across loaders", async (t) => {
  const isolated = await import(new URL("../../../core/sessions/transcripts.ts?isolated", import.meta.url).href) as typeof import("../../../core/sessions/transcripts.ts");
  const emptyError = new isolated.NoVisibleMessagesError();
  assert.notEqual(isolated.NoVisibleMessagesError, NoVisibleMessagesError, "the loader must construct an independent error class");
  const f = viewFixture();
  Object.assign(f.child, { name: "child" });
  const output: string[] = [];
  t.mock.method(process.stdout, "write", (text: string) => { output.push(text); return true; });
  const ctx = { ...f.ctx, mode: "json", hasUI: false } as const;
  const result = { agentId: f.child.id, runId: "completed-run", status: "failed", summary: "Display summary\x1b[2J", proposal: { private: "staged path" }, error: "private error" };
  Object.assign(f.runtime.sessions, { latestOutcome: async () => result });
  const show = async () => {
    output.length = 0;
    await f.command().handler("show child", ctx as never);
    assert.equal(output.length, 2);
    return JSON.parse(JSON.parse(output[0]!).message.content);
  };
  assert.deepEqual((await show()).latestResult, { status: "failed", summary: "Display summary" });
  f.runtime.transcripts.lastCompletedEntry = async () => { throw emptyError; };
  const empty = await show();
  assert.equal(empty.transcript, "No completed visible messages.");
  assert.equal(empty.latestResult?.summary, "Display summary");
  f.runtime.transcripts.lastCompletedEntry = async () => { throw new Error(emptyError.message); };
  const unavailable = await show();
  assert.match(unavailable.transcript, /Transcript unavailable/);
  assert.equal(unavailable.latestResult, undefined);

  let readabilityChecks = 0;
  f.runtime.transcripts.lastCompletedEntry = async () => { throw emptyError; };
  f.runtime.transcripts.requireReadable = async () => {
    if (++readabilityChecks === 2) throw new Error("Access revoked");
  };
  const revoked = await show();
  assert.equal(readabilityChecks, 2);
  assert.match(revoked.transcript, /Transcript unavailable/);
  assert.equal(revoked.latestResult, undefined);
});

test("approval notice redraws on hydration and resolution without appending duplicates", async () => {
  const root = { id: "root", task: "root", status: "idle", updatedAt: "now", policyRevision: "root-rev" } as AgentRecord;
  const child = { id: "child", name: "child", parentId: "root", task: "child", status: "waiting-approval", activeRunId: "run-b", updatedAt: "now", policyRevision: "child-rev" } as AgentRecord;
  const listeners = new Map<string, Set<(event: never) => void>>();
  const emit = (name: string, value: unknown) => { for (const listener of listeners.get(name) ?? []) listener(value as never); };
  type NoticeRenderer = (entry: { data: unknown }, options: unknown, theme: { fg(color: string, text: string): string }) => { render(width: number): string[] } | undefined;
  let renderer: NoticeRenderer | undefined;
  let redraws = 0;
  const noticeType = "subagents.approval-notice.v1";
  const entries: { type: "custom"; customType: string; data: unknown }[] = [];
  const lifecycle = new Map<string, (event: never, ctx: ExtensionContext) => unknown>();
  const pi = {
    registerCommand() {},
    registerEntryRenderer(_type: string, value: NoticeRenderer) { renderer = value; },
    appendEntry: (customType: string, data: unknown) => entries.push({ type: "custom", customType, data }),
    on(name: string, handler: (event: never, ctx: ExtensionContext) => unknown) { lifecycle.set(name, handler); return () => lifecycle.delete(name); },
  } as unknown as ExtensionAPI;
  let pending: PendingApproval[] = [];
  let gate: ReturnType<typeof deferred<void>> | undefined;
  let ownershipStarted: ReturnType<typeof deferred<void>> | undefined;
  let parentGate: ReturnType<typeof deferred<void>> | undefined;
  let parentStarted: ReturnType<typeof deferred<void>> | undefined;
  const runtime = {
    scope: { agentId: "root", rootAgentId: "root" },
    events: { subscribe(name: string, listener: (event: never) => void) {
      let group = listeners.get(name); if (!group) { group = new Set(); listeners.set(name, group); }
      group.add(listener); return () => group!.delete(listener);
    } },
    sessions: {
      requireAgent: async (id: string) => {
        if (id === "child" && gate) { ownershipStarted?.resolve(); await gate.promise; }
        if (id === "root" && parentGate) { parentStarted?.resolve(); await parentGate.promise; }
        if (id === "root") return root;
        if (id === "child") return { ...child };
        throw new Error("Missing");
      },
      listAgents: async () => [root, child], isBackgroundRun: async () => false,
    },
    approvals: { pendingFor: async (id?: string) => pending.filter((item) => id === undefined || item.binding.agentId === id) },
  } as unknown as HarnessRuntime;
  const ctx = {
    mode: "tui", hasUI: true,
    sessionManager: { getSessionId: () => "root-session", getSessionFile: () => "root.jsonl", getEntries: () => entries },
    ui: { setWidget(key: string) { if (key === noticeType) redraws++; }, notify() {} },
  } as unknown as ExtensionContext;
  registerManagedAgentsView(pi, runtime);
  await lifecycle.get("session_start")!({ type: "session_start" } as never, ctx);
  await tick();

  const binding = { agentId: "child", requestId: "request", operation: "command" as const, operationFingerprint: "op", targetFingerprint: "target", policyRevision: "child-rev" };
  const request = (id: string, childRunId: string | null = "run-b"): PendingApproval => ({
    id, binding, description: "Run command", createdAt: "now", status: "pending", ...(childRunId === null ? {} : { childRunId }),
  });
  pending = [request("resolved-before-publish")];
  gate = deferred<void>(); ownershipStarted = deferred<void>();
  emit("approval.requested", pending[0]);
  await ownershipStarted.promise;
  emit("approval.resolved", { id: "resolved-before-publish", outcome: "approved", resolvedAt: "now" });
  pending = [];
  gate.resolve(); await tick(); await tick();
  assert.equal(entries.length, 0, "a resolution that races ownership validation invalidates the pending publish");

  pending = [request("no-longer-pending")];
  gate = deferred<void>(); ownershipStarted = deferred<void>();
  emit("approval.requested", pending[0]);
  await ownershipStarted.promise;
  pending = [];
  gate.resolve(); await tick(); await tick();
  assert.equal(entries.length, 0, "publication also checks the broker's current pending request list");

  gate = undefined;
  emit("approval.requested", { ...request("missing-child"), binding: { ...binding, agentId: "missing" } });
  await tick();
  assert.equal(entries.length, 0, "ownership lookup failures do not publish or escape the async subscriber");

  const earlier = request("old-run", "run-a");
  const unbound = request("unbound", null);
  pending = [earlier, unbound];
  emit("approval.requested", earlier);
  emit("approval.requested", unbound);
  await tick();
  assert.equal(entries.length, 0, "notices do not borrow the replacement run for old or unbound requests");

  pending = [request("live")];
  emit("approval.requested", pending[0]);
  await tick();
  assert.equal(entries.length, 1);
  const theme = { fg: (_color: string, text: string) => text };
  const notice = renderer!(entries[0]!, {}, theme)!;
  assert.match(notice.render(100).join("\n"), /\/agents approvals · Child approval pending · @child · command/);
  assert.deepEqual(renderer!({ data: { version: 1, approvalId: "live", childId: "forged", operation: "command" } }, {}, theme)?.render(100), []);
  pending = [];
  emit("approval.resolved", { id: "live", outcome: "cancelled", resolvedAt: "now" });
  assert.equal(redraws, 1);
  assert.equal(entries.length, 1, "resolution does not append another history entry");
  assert.deepEqual(notice.render(100), [], "an already-mounted notice reads current state");

  pending = [request("restored"), earlier];
  entries.push({ type: "custom", customType: noticeType, data: { version: 1, approvalId: "old-run", childId: "child", operation: "command" } });
  const outdated = renderer!(entries.at(-1)!, {}, theme)!;
  entries.push({ type: "custom", customType: noticeType, data: { version: 1, approvalId: "restored", childId: "child", operation: "command" } });
  const restored = renderer!(entries.at(-1)!, {}, theme)!;
  assert.deepEqual(restored.render(100), []);
  await lifecycle.get("session_start")!({ type: "session_start" } as never, ctx);
  await tick();
  assert.equal(entries.length, 3, "hydration reuses the saved notice rather than appending");
  assert.equal(redraws, 2);
  assert.deepEqual(outdated.render(100), [], "an earlier-run notice stays hidden on hydration");
  assert.match(restored.render(100).join("\n"), /Child approval pending/);
  const inFlight = request("stop-before-publish");
  pending.push(inFlight);
  parentGate = deferred<void>(); parentStarted = deferred<void>();
  emit("approval.requested", inFlight);
  await parentStarted.promise; // The child read is already captured, but its ownership lookup is still pending.
  Object.assign(child, { status: "stopping" });
  emit("agent.changed", child);
  parentGate.resolve();
  await tick();
  assert.equal(redraws, 3);
  assert.equal(entries.length, 3, "a stop also prevents in-flight notice publication from an older child read");
  assert.deepEqual(restored.render(100), [], "a stop hides the notice before the broker cancels the pending row");
  await lifecycle.get("session_shutdown")!({ type: "session_shutdown" } as never, ctx);
  assert.deepEqual(restored.render(100), []);
});

test("closing during approval submission aborts the broker cancellation signal", async () => {
  const f = approvalFixture();
  f.pending = [request()];
  const started = deferred<AbortSignal>();
  const allowCommit = deferred<void>();
  let committed = false;
  f.runtime.approvals.resolve = async (_actor, id, _binding, _decision, cancellation) => {
    assert.ok(cancellation?.signal);
    started.resolve(cancellation.signal);
    await allowCommit.promise;
    cancellation.signal.throwIfAborted();
    committed = true;
    return { id, outcome: "approved", resolvedAt: "now" };
  };
  const opening = f.opener("child", f.ctx, f.bound, true);
  await tick();
  f.component!.render(72);
  chooseDecision(f, "Approve once");
  const signal = await started.promise;
  assert.equal(signal.aborted, false);
  f.key("\x03");
  await opening;
  assert.equal(signal.aborted, true);
  allowCommit.resolve();
  await tick();
  assert.equal(committed, false);
  assert.deepEqual(f.notices, []);
});

function stopFromViewer(f: ReturnType<typeof viewFixture>) {
  if (!f.runtime.native) Object.assign(f.runtime, { native: { signal: f.lifetime.signal, async sendChildInput() { throw new Error("unused"); } } });
  plain(f.component!);
  f.key("x");
  assert.match(plain(f.component!).at(-1)!, /press x again to stop/);
  f.key("x");
}

test("Stop is fenced to the run displayed when the action was offered", async () => {
  const f = viewFixture({ status: "running", run: "old-run" });
  Object.assign(f.runtime, { native: { signal: f.lifetime.signal, async sendChildInput() { throw new Error("unused"); } } });
  const opening = f.opener("child", f.ctx, f.bound);
  await tick();
  assert.match(plain(f.component!).at(-1)!, /x stop/);
  Object.assign(f.child, { activeRunId: "replacement-run" });
  stopFromViewer(f);
  await tick(); await tick();
  assert.match(plain(f.component!).join("\n"), /A replacement run must not be stopped/);
  f.key("\x1b");
  await opening;
});

test("x arms stop; any other key disarms without stopping", async () => {
  const f = viewFixture({ status: "running", run: "run" });
  let initiated = 0;
  Object.assign(f.runtime.sessions, { setStatus: async () => { initiated++; } });
  // Spy instead of the default throwing stub so an unintended stop attempt is counted, not masked.
  f.runtime.runners.for = () => { initiated++; return { agentId: f.child.id, clearQueuedInput: async () => [], abortAndWait: async () => {} } as unknown as AgentRunner; };
  Object.assign(f.runtime, { native: { signal: f.lifetime.signal, async sendChildInput() { throw new Error("unused"); } } });
  const opening = f.opener("child", f.ctx, f.bound);
  await tick();
  plain(f.component!);
  f.key("x");
  assert.match(plain(f.component!).at(-1)!, /press x again to stop unnamed|press x again to stop/);
  f.key("j");
  assert.doesNotMatch(plain(f.component!).at(-1)!, /press x again/);
  f.key("x");
  f.key("\x1b[1;2A");
  f.key("x");
  await tick();
  assert.equal(initiated, 0);
  f.key("\x1b");
  await opening;
});

test("stop confirmation ignores key repeat and is cleared by invalidation, focus loss and paging", async () => {
  const f = viewFixture({ status: "running", run: "run" });
  let initiated = 0;
  Object.assign(f.runtime.sessions, { setStatus: async () => { initiated++; } });
  f.runtime.runners.for = () => { initiated++; return { agentId: f.child.id, clearQueuedInput: async () => [], abortAndWait: async () => {} } as unknown as AgentRunner; };
  Object.assign(f.runtime, { native: { signal: f.lifetime.signal, async sendChildInput() { throw new Error("unused"); } } });
  const opening = f.opener("child", f.ctx, f.bound);
  await tick();
  const screen = f.component!;
  plain(screen);
  f.key("\x1b[120;1:2u"); // a held x before arming does nothing
  assert.doesNotMatch(plain(screen).at(-1)!, /press x again/);
  f.key("x");
  assert.match(plain(screen).at(-1)!, /press x again/);
  f.key("\x1b[120;1:2u"); // Kitty repeat is not a second press
  await tick();
  assert.equal(initiated, 0);
  screen.invalidate();
  assert.doesNotMatch(plain(screen).at(-1)!, /press x again/);
  f.key("x"); // re-arms only
  await tick();
  assert.equal(initiated, 0);
  screen.focused = false; screen.focused = true;
  f.key("x"); // focus loss disarmed; this arms again
  await tick();
  assert.equal(initiated, 0);
  f.key("\x1b[6~"); // paging disarms
  f.key("x");
  await tick();
  assert.equal(initiated, 0);
  assert.match(plain(screen).at(-1)!, /press x again/);
  f.key("\x1b");
  await opening;
});

test("a held x types repeatedly in the open composer and never arms stop", async () => {
  const f = viewFixture({ status: "running", run: "run" });
  const opening = f.opener("child", f.ctx, f.bound);
  await tick();
  const screen = f.component!;
  screen.render(72);
  f.key("\r");
  screen.render(72);
  f.key("x");
  f.key("\x1b[120;1:2u");
  f.key("\x1b[120;1:2u");
  const text = plain(screen).join("\n");
  assert.match(text, /steer › xxx/);
  assert.doesNotMatch(text, /press x again/);
  f.key("\x1b[21~");
  await opening;
});

test("holding y across the locked-to-ready transition never approves", async () => {
  const f = approvalFixture({ terminalRows: 9 });
  const rows = Array.from({ length: 10 }, (_, index) => `argument ${index}`);
  f.pending = [request(["Run these", ...rows, "Final path"].join("\n"))];
  const opening = f.opener(f.child.id, f.ctx, f.bound, true);
  await tick();
  const screen = f.component!;
  const held = "\x1b[121;1:2u";
  for (let i = 0; i < 15; i++) {
    plain(screen, 65);
    screen.handleInput!(held);
    screen.handleInput!("\x1b[6~");
    screen.handleInput!(held);
    await tick();
  }
  const end = plain(screen, 65);
  assert.match(end.at(-1)!, /^ y approve · d deny/);
  screen.handleInput!(held);
  screen.handleInput!("\x1b[100;1:2u");
  await tick();
  assert.deepEqual(f.decisions, [], "repeat events never decide");
  screen.handleInput!("\x1b");
  await opening;
});

test("closing while Stop waits for the input lock prevents initiation", async () => {
  const f = viewFixture({ status: "running", run: "run" });
  const waiting = deferred<void>();
  const release = deferred<void>();
  const settled = deferred<void>();
  let initiated = 0;
  Object.assign(f.runtime.sessions, { setStatus: async () => { initiated++; } });
  f.runtime.runners.for = () => ({ agentId: f.child.id } as AgentRunner);
  f.runtime.sessions.withInputLock = async (_id, action) => {
    waiting.resolve();
    await release.promise;
    try { return await action(); } finally { settled.resolve(); }
  };
  const opening = f.opener("child", f.ctx, f.bound);
  await tick();
  stopFromViewer(f);
  await waiting.promise;
  f.key("\x1b[27u");
  await opening;
  release.resolve();
  await settled.promise;
  assert.equal(initiated, 0);
  assert.equal(f.child.status, "running");
  assert.deepEqual(f.notices, []);
});

test("an admitted Stop settles the exact run even after the dialog closes", async () => {
  const f = viewFixture({ status: "running", run: "run" });
  const aborting = deferred<void>();
  const acknowledgement = deferred<void>();
  const recorded = deferred<void>();
  const calls: string[] = [];
  Object.assign(f.runtime.sessions, {
    setStatus: async (id: string, status: string) => {
      assert.equal(id, f.child.id);
      calls.push(status);
      Object.assign(f.child, { status });
    },
    recordInterruption: async (id: string) => {
      assert.equal(id, f.child.id);
      assert.equal(f.child.activeRunId, "run");
      calls.push("interrupted");
      Object.assign(f.child, { status: "interrupted", activeRunId: undefined });
      recorded.resolve();
    },
  });
  Object.assign(f.runtime.approvals, { cancelPendingFor: async () => {} });
  f.runtime.runners.for = () => ({
    agentId: f.child.id, clearQueuedInput: async () => [],
    abortAndWait: async () => { aborting.resolve(); await acknowledgement.promise; },
  } as unknown as AgentRunner);
  const opening = f.opener("child", f.ctx, f.bound);
  await tick();
  stopFromViewer(f);
  await aborting.promise;
  f.key("\x1b");
  await opening;
  assert.deepEqual(calls, ["stopping"]);
  acknowledgement.resolve();
  await recorded.promise;
  assert.deepEqual(calls, ["stopping", "interrupted"]);
  assert.deepEqual(f.transitions, ["custom opened", "custom closed"]);
});

test("/agents picker orders most recent activity first", async () => {
  const { byRecency } = await import("../../../extensions/subagents/view/menu.ts");
  const rows = [{ n: "old", t: "2026-01-01T00:00:00Z" }, { n: "new", t: "2026-01-03T00:00:00Z" }, { n: "mid", t: "2026-01-02T00:00:00Z" }, { n: "mid-later-created", t: "2026-01-02T00:00:00Z" }];
  assert.deepEqual(byRecency(rows, (row) => row.t).map((row) => row.n), ["new", "mid-later-created", "mid", "old"]);
});
