import assert from "node:assert/strict";
import { setImmediate } from "node:timers/promises";
import test from "node:test";
import { ReviewSession } from "../../../extensions/edit-review/session.ts";
import { changes, deferred, fixture, textChange } from "./fixture.ts";
import { piFixture } from "./pi-fixture.ts";

const changed = (f: ReturnType<typeof fixture>) => f.channel.publish("workspace.changed", { agentId: "root", copyId: "root-copy", revision: "new" });

async function flushFooter(): Promise<void> {
  // The footer starts in a detached turn; these fixtures resolve all scope reads immediately.
  await setImmediate();
  await setImmediate();
}

test("footer counts distinct authorized files and real patch lines, and follows descendant settlement", async (t) => {
  const f = fixture(); const p = piFixture();
  const session = new ReviewSession(f.runtime);
  t.after(() => session.dispose());
  const replace = (id: string, pending: ReturnType<typeof changes>) => f.proposals.set(id, { ...f.proposals.get(id)!, changes: pending });
  const rename = changes().find(({ kind }) => kind === "rename")!;
  const edit = textChange();
  replace("root", [{ ...edit, hunks: [{ ...edit.hunks[0]!, patch: "--- a/a.txt\n+++ b/a.txt\n@@ -1 +1 @@\n---text\n+++text" }] }, rename]);
  f.addAgent("child", "root");
  replace("child", [textChange("same", "a.txt"), textChange("endpoint", "new.txt")]);
  const child = f.agents.get("child")!;
  f.agents.set("child", { ...child, activeRunId: "child-run" });
  await session.start(p.ctx);
  await flushFooter();
  assert.deepEqual(p.statuses, ["Edits: 2 files · \x1b[32m+1\x1b[39m \x1b[31m-1\x1b[39m"]);

  f.agents.set("child", child);
  f.channel.publish("run.settled", { runId: "child-run", agentId: "child", status: "completed", summary: "done" });
  await flushFooter();
  assert.equal(p.statuses.at(-1), "Edits: 2 files · \x1b[32m+5\x1b[39m \x1b[31m-5\x1b[39m");

  replace("root", [edit]);
  replace("child", []);
  const reads = f.log.filter((line) => line === "proposal:root").length;
  changed(f); changed(f); changed(f);
  await flushFooter();
  assert.equal(f.log.filter((line) => line === "proposal:root").length, reads + 1);
  assert.equal(p.statuses.at(-1), "Edits: 1 file · \x1b[32m+2\x1b[39m \x1b[31m-2\x1b[39m");

  replace("root", []);
  session.controller.resetSession(true);
  await flushFooter();
  assert.equal(p.statuses.at(-1), undefined);
  assert.equal(p.statuses.length, 4);
});

test("footer clears on read failure and late reads cannot paint after replacement", async (t) => {
  const f = fixture(); const p = piFixture();
  const host = new AbortController();
  const session = new ReviewSession(f.runtime, {}, { signal: host.signal });
  t.after(() => session.dispose());
  await session.start(p.ctx);
  await flushFooter();
  assert.equal(p.statuses.at(-1), "Edits: 5 files · \x1b[32m+2\x1b[39m \x1b[31m-2\x1b[39m");
  f.hooks.proposal = () => { throw new Error("scope unavailable"); };
  changed(f);
  await flushFooter();
  assert.equal(p.statuses.at(-1), undefined);
  assert.equal(p.notices.length, 0);

  const entered = deferred(); const release = deferred();
  f.hooks.proposal = async () => { entered.resolve(); await release.promise; };
  changed(f);
  await entered.promise;
  host.abort();
  await session.dispose();
  const before = [...p.statuses];
  p.setSession("replacement");
  release.resolve();
  await flushFooter();
  assert.deepEqual(p.statuses, before);
});

test("non-TUI sessions do not read proposals or paint the footer", async (t) => {
  const f = fixture(); const p = piFixture();
  const session = new ReviewSession(f.runtime);
  t.after(() => session.dispose());
  await session.start({ ...p.ctx, mode: "rpc" });
  changed(f);
  await flushFooter();
  assert.deepEqual(p.statuses, []);
  assert.ok(!f.log.some((line) => line.startsWith("proposal:")));
});
