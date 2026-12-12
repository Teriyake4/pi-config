import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import extension, { registerEditReview } from "../../../extensions/edit-review/index.ts";
import { getNativeCoordinator } from "../../../core/pi/index.ts";
import { fixture } from "./fixture.ts";
import { beforeSettle, piFixture } from "./pi-fixture.ts";
import { policy, staged, workspaceFixture } from "../../core/workspace-fixtures.ts";

test("edit-review: normal Pi discovery synchronously collects native commands and guards unavailable services", async () => {
  const p = piFixture();
  assert.doesNotThrow(() => extension(p.pi));
  assert.ok(p.commands.has("review"));
  assert.deepEqual([...p.commands.keys()], ["review"], "no /mcp replacement");
  assert.equal(getNativeCoordinator(p.pi).state, "collecting");
  assert.equal([...p.tools.keys()].length, 8, "shared native coordinator owns root tool overrides; no codemode replacement");
  await p.command("review", "status");
  assert.match(p.notices.at(-1)!.text, /Native harness unavailable \(collecting\)/);
  const guarded = await p.emit("tool_call", { type: "tool_call", toolCallId: "t", toolName: "read", input: { path: "blocked" } });
  assert.equal((guarded[0] as { block: boolean }).block, true);
  await p.emit("session_shutdown", { type: "session_shutdown", reason: "quit" });
});

test("edit-review: managed registration remains explicit and bypasses native collection", async () => {
  const f = fixture(); const p = piFixture();
  assert.equal(extension.id, "edit-review");
  assert.equal(extension.implementation, "ready");
  assert.equal(p.commands.size, 0);
  assert.equal(p.tools.size, 0);
  await extension.forManagedStartup(f.runtime)(p.pi);
  assert.ok(p.commands.has("review"));
  assert.deepEqual([...p.commands.keys()], ["review"], "no /mcp replacement");
  assert.ok(p.handlers.has("agent_settled"));
  assert.equal(p.tools.size, 0, "managed registration does not install native coordinator overrides");
  assert.equal(p.handlers.has("agent_end"), false);
  assert.equal(f.log.length, 0, "registration itself must not publish or recover");
  await p.emit("session_shutdown", { type: "session_shutdown", reason: "quit" });
});

test("edit-review Pi TUI: snapshot, hunk selection, SDK keybinding confirmation and acceptance", async () => {
  const f = fixture(); const p = piFixture();
  registerEditReview(p.pi, f.runtime);
  p.menuScripts.push(["<confirm>"]);
  p.selects.push("Yes");
  p.panelScripts.push(["j", " ", "<confirm>"]);
  await p.command("review");
  assert.ok(p.rendered.flat().some((line) => line.includes("-one")));
  assert.ok(p.rendered.flat().some((line) => line.includes("+ONE")));
  assert.ok(p.keyNames.includes("tui.select.confirm"));
  assert.deepEqual(f.prepared.at(-1)!.selection, [{ changeId: "text", scope: { kind: "hunks", hunkIds: ["text-h1"] } }]);
  assert.ok(p.notices.some((notice) => notice.text.includes("Applied selected proposals")));
  assert.equal(f.commits.length, 1);
});

test("live root review applies only marked hunks as one mixed batch on Enter", async (t) => {
  const gap = Array.from({ length: 10 }, (_, i) => `context ${i}\n`).join("");
  const live = `ONE\n${gap}TWO\n${gap}THREE\n`;
  const { backend, source } = await workspaceFixture(t, { "a.txt": `one\n${gap}two\n${gap}three\n` });
  const copy = await backend.workspace.createRootCopy("root", [{ id: "main", workspaceId: "workspace", publishDirectory: source, publishTargetId: "user-files" }], policy(), "live");
  const f = fixture();
  f.agents.set("root", { ...f.agents.get("root")!, workingCopyId: copy.id });
  const runtime = { ...f.runtime, scope: { ...f.runtime.scope, workingCopyId: copy.id }, workspace: backend.workspace, journal: backend.journal };
  await staged(backend, "a.txt", live);
  const p = piFixture();
  const controller = registerEditReview(p.pi, runtime);
  t.after(async () => { await p.emit("session_shutdown", { type: "session_shutdown", reason: "quit" }); });
  const expectFooter = async (text: string): Promise<void> => {
    const deadline = Date.now() + 2000;
    while (p.statuses.at(-1) !== text && Date.now() < deadline) await delay(10);
    assert.equal(p.statuses.at(-1), text);
  };
  await p.emit("session_start", { type: "session_start", reason: "startup" });
  await expectFooter("Edits: 1 file · \x1b[32m+3\x1b[39m \x1b[31m-3\x1b[39m");
  const apply = t.mock.method(controller, "applyLiveDecision");
  const before = await backend.workspace.proposal("root");
  const [first, second, third] = before.changes[0]!.hunks;
  assert.ok(first && second && third);

  for (const script of [["<confirm>", " ", "a", "Y", "y", "j", "d", "q"], ["d", "<cancel>"]]) {
    p.menuScripts.push(["<confirm>"]);
    p.panelScripts.push(script);
    await p.command("review");
    assert.equal(apply.mock.callCount(), 0);
    assert.deepEqual(await backend.workspace.proposal("root"), before);
    assert.equal(await readFile(join(source, "a.txt"), "utf8"), live);
  }

  p.menuScripts.push(["<confirm>"]);
  p.panelScripts.push(["y", "j", "d", "<confirm>"]);
  await p.command("review");
  assert.equal(apply.mock.callCount(), 1);
  const [scope, keep, reject] = apply.mock.calls[0]!.arguments;
  const changeId = scope.proposal.changes[0]!.id;
  assert.deepEqual(keep, [{ changeId, scope: { kind: "hunks", hunkIds: [first.id] } }]);
  assert.deepEqual(reject, [{ changeId, scope: { kind: "hunks", hunkIds: [second.id] } }]);
  const pending = await backend.workspace.proposal("root");
  assert.deepEqual(pending.changes.flatMap(({ hunks }) => hunks.map(({ id }) => id)), [third.id]);
  assert.equal(await readFile(join(source, "a.txt"), "utf8"), `ONE\n${gap}two\n${gap}THREE\n`);
  await expectFooter("Edits: 1 file · \x1b[32m+1\x1b[39m \x1b[31m-1\x1b[39m");
  await p.command("review", "undo");
  await expectFooter("Edits: 1 file · \x1b[32m+3\x1b[39m \x1b[31m-3\x1b[39m");
  assert.equal(p.selects.length, 0);
  assert.equal(p.confirms.length, 0);
  assert.equal(p.dialogs.length, 0);
  assert.equal(await readFile(join(source, "a.txt"), "utf8"), live);
  assert.deepEqual((await backend.workspace.proposal("root")).changes[0]!.hunks.map(({ id }) => id), [first.id, second.id, third.id]);
});

test("a root-only file review does not pick up a same-path descendant after Keep", async (t) => {
  const { backend, source } = await workspaceFixture(t, { "a.txt": "before\n" });
  const rootCopy = await backend.workspace.createRootCopy("root", [{ id: "main", workspaceId: "workspace", publishDirectory: source, publishTargetId: "user-files" }], policy(), "live");
  const childCopy = await backend.workspace.createChildCopy("child", await backend.workspace.snapshotPermittedState("root"), policy("child"));
  const f = fixture();
  f.addAgent("child", "root");
  f.agents.set("root", { ...f.agents.get("root")!, workingCopyId: rootCopy.id });
  f.agents.set("child", { ...f.agents.get("child")!, workingCopyId: childCopy.id });
  const runtime = { ...f.runtime, scope: { ...f.runtime.scope, workingCopyId: rootCopy.id }, workspace: backend.workspace, journal: backend.journal };
  await staged(backend, "a.txt", "root edit\n");
  await staged(backend, "a.txt", "child edit\n", "child");
  const childBefore = await backend.workspace.proposal("child");
  const p = piFixture();
  const controller = registerEditReview(p.pi, runtime);
  t.after(() => controller.dispose());
  p.menuScripts.push(["j", "j", "j", "j", "j", "<confirm>"], ["<confirm>"]); // First file row: root a.txt.
  p.panelScripts.push(["y", "<confirm>"], ["q"]);
  await p.command("review");
  const rendered = p.rendered.flat().map((line) => line.replace(/\x1b\[[0-9;]*m/g, ""));
  assert.ok(rendered.some((line) => line.includes("+root edit")));
  assert.ok(!rendered.some((line) => line.includes("+child edit")));
  assert.deepEqual(p.panelScripts, [["q"]], "the root-only selector should not reopen on the descendant");
  assert.deepEqual((await backend.workspace.proposal("root")).changes, []);
  assert.deepEqual(await backend.workspace.proposal("child"), childBefore);
  assert.equal(await readFile(join(source, "a.txt"), "utf8"), "root edit\n");
});

test("live checkbox decisions cannot include a staged descendant", async (t) => {
  const { backend, source } = await workspaceFixture(t, { "a.txt": "one\nkeep\nthree\n" });
  const rootCopy = await backend.workspace.createRootCopy("root", [{ id: "main", workspaceId: "workspace", publishDirectory: source, publishTargetId: "user-files" }], policy(), "live");
  const f = fixture();
  f.agents.set("root", { ...f.agents.get("root")!, workingCopyId: rootCopy.id });
  const childCopy = await backend.workspace.createChildCopy("child", await backend.workspace.snapshotPermittedState("root"), policy("child"));
  f.addAgent("child", "root");
  f.agents.set("child", { ...f.agents.get("child")!, workingCopyId: childCopy.id });
  const runtime = { ...f.runtime, scope: { ...f.runtime.scope, workingCopyId: rootCopy.id }, workspace: backend.workspace, journal: backend.journal };
  await staged(backend, "a.txt", "ONE\nkeep\nTHREE\n");
  await staged(backend, "child.txt", "child\n", "child");
  const p = piFixture();
  const controller = registerEditReview(p.pi, runtime);
  t.after(() => controller.dispose());
  p.menuScripts.push(["<confirm>"]);
  const childBefore = await backend.workspace.proposal("child");
  p.panelScripts.push(["j", "j", "j", "y", "d", "<confirm>", "q"]);
  await p.command("review");
  assert.ok(p.rendered.flat().some((line) => line.includes("Staged proposal: open its file separately")));
  assert.deepEqual(await backend.workspace.proposal("child"), childBefore);
  assert.equal(await readFile(join(source, "a.txt"), "utf8"), "ONE\nkeep\nTHREE\n");
  assert.equal(p.selects.length, 0, "the live panel does not prompt for staged confirmation");
  assert.equal(p.confirms.length, 0);

  p.menuScripts.push(["j", "<confirm>"]); // Keep All · live changes from this chat
  await p.command("review");
  assert.equal(p.selects.length, 0, "the scoped live bulk action needs no secondary approval");
  await p.command("review", "status");
  assert.match(p.notices.at(-1)!.text, /child\.txt/);
  assert.doesNotMatch(p.notices.at(-1)!.text, /a\.txt/);
  assert.equal(await readFile(join(source, "a.txt"), "utf8"), "ONE\nkeep\nTHREE\n");
});

test("edit-review summary menus: file Reject is explicit and No leaves the proposal unchanged", async () => {
  const f = fixture(); const p = piFixture();
  registerEditReview(p.pi, f.runtime);
  p.menuScripts.push(["j", "j", "j", "<confirm>"], ["<down>", "j", "<confirm>"]);
  p.selects.push("No");
  await p.command("review");
  assert.equal(f.commits.length, 0);
  assert.equal(f.transactions.size, 0);
  assert.ok(p.rendered.some((rows) => rows[1] === "a.txt \x1b[32m+2\x1b[39m \x1b[31m-2\x1b[39m" && rows[4] === "→ Reject"));
  assert.match(p.dialogs[0]!, /Reject selected changes/);
});

test("edit-review summary menus: declining returns to the same file submenu until Back", async () => {
  const f = fixture(); const p = piFixture();
  registerEditReview(p.pi, f.runtime);
  p.menuScripts.push(["j", "j", "<confirm>"], ["j", "j", "j", "<confirm>"]);
  p.selects.push("No");
  await p.command("review", "a.txt");
  assert.equal(f.commits.length, 0);
  assert.match(p.dialogs[0]!, /Reject selected changes/);
  assert.equal(p.rendered.filter((rows) => rows[1]?.startsWith("a.txt ") && rows[2] === "→ Review").length, 2);
  assert.ok(p.rendered.some((rows) => rows[5] === "→ Back"));
});

test("edit-review summary menus: declining all returns to the main menu", async () => {
  const f = fixture(); const p = piFixture();
  registerEditReview(p.pi, f.runtime);
  p.menuScripts.push(["j", "<confirm>"], ["<confirm>"]);
  p.selects.push("No");
  p.panelScripts.push(["\r"]);
  await p.command("review");
  assert.equal(f.commits.length, 0);
  const rendered = p.rendered.flat().join("\n");
  assert.match(rendered, /Review pending changes/);
  for (const path of ['a.txt', 'data.bin', 'old.txt', 'new-file', 'gone']) assert.ok(rendered.includes(path), `missing confirmation path ${path}`);
});

test("edit-review summary menus: /review <file> opens its file actions", async () => {
  const f = fixture(); const p = piFixture();
  registerEditReview(p.pi, f.runtime);
  p.menuScripts.push(["<expand-tools>", "<confirm>"]);
  p.panelScripts.push(["q"]);
  await p.command("review", "a.txt");
  assert.equal(p.ctx.ui.getToolsExpanded(), true);
  assert.ok(p.rendered.some((rows) => rows[1]?.startsWith("a.txt ") && rows[2] === "→ Review"));
  assert.ok(p.rendered.some((rows) => rows[0] === "Edit review | staged proposals"));
  assert.equal(f.commits.length, 0);
});

test("edit-review Pi lifecycle: agent_end/before-settle never publish, successful agent_settled publishes in order", async () => {
  const f = fixture(); const p = piFixture();
  registerEditReview(p.pi, f.runtime);
  await p.command("review", "skip");
  await p.emit("agent_start", { type: "agent_start" });
  f.newTaskEdit();
  await p.emit("agent_end", { type: "agent_end", messages: [] });
  await p.emit("agent_before_settle", beforeSettle());
  assert.equal(f.transactions.size, 0);
  await p.emit("agent_settled", { type: "agent_settled", aborted: false });
  assert.equal(f.transactions.get("journal-1")!.plan.kind, "yolo");
  assert.deepEqual(f.log.filter((line) => /^(lock:|prepare:|pending|apply:|progress:|commit:|unlock:)/.test(line)), [
    "prepare:yolo:routing", "lock:user-files", "prepare:yolo:locked", "pending", "apply:journal-1", "progress:journal-1", "commit:journal-1", "unlock:user-files",
  ]);
  await p.emit("agent_settled", { type: "agent_settled", aborted: false });
  assert.equal(f.transactions.size, 1);
  await p.emit("session_shutdown", { type: "session_shutdown", reason: "quit" });
  assert.equal(p.statuses.at(-1), undefined);
});

for (const reason of ["error", "aborted", "pending-input", "busy"] as const) {
  test(`edit-review Pi lifecycle: ${reason} settlement does not skip-publish`, async () => {
    const f = fixture(); const p = piFixture();
    registerEditReview(p.pi, f.runtime);
    await p.command("review", "skip");
    await p.emit("agent_start", { type: "agent_start" });
    await p.emit("agent_before_settle", beforeSettle(reason === "error" ? "error" : "completed"));
    if (reason === "pending-input") p.setPending(true);
    if (reason === "busy") p.setIdle(false);
    await p.emit("agent_settled", { type: "agent_settled", aborted: reason === "aborted" });
    assert.equal(f.transactions.size, 0);
  });
}

test("edit-review Pi undo confirms the latest journal only", async () => {
  const f = fixture(); const p = piFixture();
  const controller = registerEditReview(p.pi, f.runtime);
  await controller.refresh(); controller.selectAll(); await controller.accept();
  f.proposals.set("root", { ...f.proposals.get("root")!, changes: [] });
  await p.command("review", "undo");
  assert.equal(f.transactions.size, 1);
  p.confirms.push(true);
  await p.command("review", "undo");
  assert.equal(f.transactions.get("journal-2")!.plan.undoOf, "journal-1");
  assert.equal(f.commits[1]!.rebaseStagedDraft, true);
  await p.command("review", "undo");
  assert.equal(f.transactions.size, 2);
});

test("edit-review Pi recovery: reopen only reports; explicit selection/confirmation invokes the injected port once", async () => {
  const f = fixture(); const p = piFixture();
  const controller = registerEditReview(p.pi, f.runtime, f.ports);
  await controller.refresh(); controller.selectAll();
  f.hooks.apply = () => { throw new Error("partial publish"); };
  await assert.rejects(controller.accept(), /partial/);
  await p.emit("session_start", { type: "session_start", reason: "resume" });
  assert.ok(p.notices.some((notice) => notice.text.includes("RECOVERY REQUIRED")));
  assert.equal(f.log.filter((line) => line.startsWith("recover-port:")).length, 0);
  await p.command("review", "skip");
  assert.equal(controller.mode, "skip");
  delete f.hooks.apply;
  p.confirms.push(true);
  await p.command("review", "recovery");
  assert.equal(f.log.filter((line) => line.startsWith("recover-port:")).length, 1);
  assert.equal(f.log.filter((line) => line === "pending").length, 1);
  assert.equal((await controller.recovery()).transactions.length, 0);
});

test("edit-review non-TUI status is concise, explicitly scoped paths are read-only, and only confirm permits mutation", async () => {
  const f = fixture(); const p = piFixture();
  registerEditReview(p.pi, f.runtime);
  const rpc = Object.assign({}, p.ctx, { mode: "rpc" as const });
  await p.command("review", "--", rpc);
  assert.equal(p.notices.at(-1)!.type, "error");
  await p.command("review", "status", rpc);
  assert.match(p.notices.at(-1)!.text, /^M main:"a.txt"/);
  assert.doesNotMatch(p.notices.at(-1)!.text, /-one|Metadata|snapshot/);
  await p.command("review", "-- a.txt", rpc);
  assert.match(p.notices.at(-1)!.text, /-one/);
  assert.doesNotMatch(p.notices.at(-1)!.text, /data.bin/);
  await p.command("review", "accept -- a.txt", rpc);
  assert.equal(p.rendered.length, 0);
  assert.equal(f.transactions.size, 0);
  p.confirms.push(true);
  await p.command("review", "accept -- a.txt", rpc);
  assert.equal(f.transactions.size, 1);
});
