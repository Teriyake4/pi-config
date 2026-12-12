import assert from "node:assert/strict";
import { chmod, lstat, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { createWorkspaceServices } from "../../../core/workspace/service.ts";
import type { HarnessRuntime } from "../../../core/runtime/index.ts";
import type { PolicySnapshot } from "../../../core/policy/index.ts";
import { registerEditReview } from "../../../extensions/edit-review/index.ts";
import { ReviewPanel } from "../../../extensions/edit-review/ui.ts";
import { testPolicy, testRuntime } from "../../helpers/runtime.ts";
import { piFixture } from "./pi-fixture.ts";
import { stub } from "./fixture.ts";

test("real backend review: all hunks preserve 0600; visible 0600 -> 0666 metadata cannot be published by review", async (t) => {
  // Test-owned files only; do not use the user's checkout, Git metadata or OS temp directory.
  const project = await realpath(await mkdtemp(join(dirname(fileURLToPath(import.meta.url)), ".mode-test-")));
  let services: Awaited<ReturnType<typeof createWorkspaceServices>> | undefined;
  let dispose = (): void => {};
  t.after(async () => { dispose(); await services?.close(); await rm(project, { recursive: true, force: true }); });
  const source = join(project, "source");
  await mkdir(source);
  const destination = join(source, "mode.txt");
  await writeFile(destination, "first\nkeep\nthird\n");
  await chmod(destination, 0o600);
  const { runtime: base, channel } = testRuntime();
  const policy: PolicySnapshot = { ...testPolicy(),
    read: [{ rootId: "main", relativePrefix: "", effect: "allow" }],
    write: [{ rootId: "main", relativePrefix: "", effect: "allow" }],
  };
  const backend = await createWorkspaceServices({ projectDirectory: project, policyResolver: async () => policy, events: channel });
  services = backend;
  const copy = await backend.workspace.createRootCopy("root", [
    { id: "main", workspaceId: "workspace", publishDirectory: source, publishTargetId: "user-files" },
  ], policy);
  const runtime: HarnessRuntime = { ...base, workspace: backend.workspace, journal: backend.journal,
    scope: { ...base.scope, workingCopyId: copy.id },
    sessions: stub<HarnessRuntime["sessions"]>({ async withReviewReservation(_ids, action) { return action(); } }),
  };
  const p = piFixture();
  const controller = registerEditReview(p.pi, runtime);
  dispose = () => { controller.dispose(); };
  const staged = join(copy.roots[0]!.stagedDirectory, "mode.txt");
  // Simulate command-generated staged edits, using the real core proposal/publication backend.
  await writeFile(staged, "FIRST\nkeep\nTHIRD\n");
  await chmod(staged, 0o666);

  await controller.refresh();
  const change = controller.snapshot().proposal.changes[0]!;
  assert.equal(change.hunks.length, 2);
  const panel = new ReviewPanel({ controller, agentId: "root", done() {}, redraw() {}, height: () => 40 });
  try {
    assert.match(panel.render(120).join("\n"), /mode 0600 → 0666/);
    panel.handleInput("j"); panel.handleInput(" ");
    panel.handleInput("j"); panel.handleInput(" ");
    assert.deepEqual(controller.snapshot().selection, [
      { changeId: change.id, scope: { kind: "hunks", hunkIds: change.hunks.map((hunk) => hunk.id) } },
    ]);
    assert.match(panel.render(120).join("\n"), /mode 0600 → 0666/);
    assert.doesNotMatch(panel.render(120).join("\n"), /even with all hunks selected. Review cannot chmod/);
    const acceptedId = await controller.accept();
    assert.equal(await readFile(destination, "utf8"), "FIRST\nkeep\nTHIRD\n");
    assert.equal((await lstat(destination)).mode & 0o777, 0o600);
    const accepted = await backend.journal.requireAppliedEntry("root", acceptedId);
    assert.equal(accepted.plan.writes[0]!.version.kind, "file");
    assert.ok(accepted.plan.writes.every((write) => write.version.kind === "file" && write.version.mode === 0o600));
  } finally { panel.dispose(); }

  const remaining = await controller.refresh();
  assert.equal(remaining.proposal.changes.length, 1);
  assert.equal(remaining.proposal.changes[0]!.hunks.length, 0, "chmod must remain as a metadata-only proposal");
  const metadataPanel = new ReviewPanel({ controller, agentId: "root", done() {}, redraw() {}, height: () => 24 });
  try {
    const display = metadataPanel.render(120).join("\n");
    assert.match(display, /^> \[ \] mode\.txt$/m);
    assert.doesNotMatch(display, /whole change/);
    assert.match(display, /mode 0600 → 0666/);
    metadataPanel.handleInput(" ");
    assert.equal(controller.snapshot().selection[0]!.scope.kind, "whole");
    await assert.rejects(controller.accept(), /cannot change the mode/);
    assert.equal((await lstat(destination)).mode & 0o777, 0o600);
  } finally { metadataPanel.dispose(); }
  assert.equal((await lstat(destination)).mode & 0o777, 0o600);
  assert.equal(await readFile(destination, "utf8"), "FIRST\nkeep\nTHIRD\n");
  assert.equal((await controller.refresh()).proposal.changes.length, 1);
});
