import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import test from "node:test";
import type { PendingApproval } from "../../../core/sessions/index.ts";
import type { WorkingCopy, WorkspaceService } from "../../../core/workspace/index.ts";
import { builtinEditableTools, resolveProfileSelector } from "../../../core/profiles/schema.ts";
import { ruleEffect } from "../../../core/policy/rules.ts";
import { ToolProfilesController } from "../../../extensions/tool-profiles/index.ts";
import { draft, fixture, partialService, rootRules } from "./fixture.ts";

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

test("profiles: stable built-ins derive from real registry capabilities, not native Pi names", async (t) => {
  const f = await fixture(t);
  const controller = f.controller();
  const profiles = await controller.list();
  assert.deepEqual(profiles.map((profile) => [profile.id, profile.name]), [["write", "Write"], ["ask", "Ask"], ["minimal", "Minimal"]]);
  assert.deepEqual(profiles[0]!.tools, f.tools.capabilities().map((tool) => tool.id).sort());
  assert.deepEqual(profiles[1]!.tools, ["list", "read", "search"]);
  assert.deepEqual(profiles[2]!.tools, []);
  assert.equal(profiles[1]!.command, "deny");
  assert.deepEqual(profiles[1]!.write, []);
  assert.deepEqual(profiles[2]!.read, rootRules);
  await controller.create({ ...draft, name: "Write" });
  await controller.duplicate("ask", "Ask");
  assert.deepEqual((await controller.list()).slice(0, 3), profiles);
  assert.equal(Object.isFrozen(profiles[0]!.tools), true);
});

test("profiles: canonical delegate operation validates without adding delegation approval to profiles", async (t) => {
  const f = await fixture(t);
  f.tools.register({
    capability: { id: "subagents", kind: "delegate", operations: ["delegate"], execution: "policy-backed", exposure: "both" },
    async describeOperation() { throw new Error("Validation-only delegate tool"); },
    async execute() { throw new Error("Validation-only delegate tool"); },
  });

  const profiles = await f.controller().list();
  assert.ok(profiles.find((profile) => profile.id === "write")!.tools.includes("subagents"));
  assert.ok(!profiles.find((profile) => profile.id === "ask")!.tools.includes("subagents"));
  assert.deepEqual(profiles.find((profile) => profile.id === "minimal")!.tools, []);
  for (const profile of profiles) {
    assert.ok(!("delegation" in profile));
    assert.ok(!("delegationApproval" in profile));
  }
});

test("profiles: create, duplicate, activate and reopen persist independent stable IDs and session revision", async (t) => {
  const f = await fixture(t);
  const controller = f.controller();
  const custom = await controller.create(draft);
  const duplicate = await controller.duplicate(custom.id, "Other name");
  assert.match(custom.id, /^custom-/u);
  assert.notEqual(custom.id, duplicate.id);
  assert.deepEqual(duplicate.tools, custom.tools);
  const active = await controller.activate(duplicate.id);
  assert.deepEqual(f.visible.get("root"), ["read"]);
  assert.equal(f.indirect.get("root")?.revision, active.effective.revision);
  assert.equal((await f.sessions.requireAgent("root")).profileId, duplicate.id);
  assert.equal((await f.sessions.requireAgent("root")).policyRevision, active.effective.revision);
  assert.ok(f.rechecks.some((call) => call.revision === active.effective.revision));
  await f.restart();
  // A policy installation hook also syncs metadata, so selection must be read before the transition fence.
  const reopened = await f.controller().reopen();
  assert.equal(reopened.selected.id, duplicate.id);
  assert.notEqual(reopened.effective.revision, active.effective.revision);
  assert.deepEqual(f.visible.get("root"), ["read"]);
  assert.equal((await f.sessions.requireAgent("root")).profileId, duplicate.id);
  assert.deepEqual(f.observerErrors, []);
});

test("profiles: Minimal -> Write restores the creation ceiling, not the previous effective profile", async (t) => {
  const f = await fixture(t);
  const controller = f.controller();
  await controller.activate("minimal");
  const write = await controller.activate("write");
  assert.deepEqual(write.effective.toolIds, f.tools.capabilities().map((tool) => tool.id).sort());
  assert.deepEqual(f.visible.get("root"), f.tools.directToolsAllowedBy(write.effective));
  assert.ok(!f.visible.get("root")!.includes("nested"), "indirect-only tools must not be sent to setActiveTools");
  assert.equal((await f.dispatch("bash")).text, "bash executed");
});

test("profiles: Ask rejects commands and nested writes even if Pi visibility is stale", async (t) => {
  const f = await fixture(t);
  await f.controller().activate("ask");
  assert.deepEqual(f.visible.get("root"), ["list", "read", "search"]);
  f.visible.set("root", ["bash", "write", "nested", "read"]);
  assert.equal((await f.dispatch("read")).text, "read executed");
  await assert.rejects(f.dispatch("bash"), /denied/u);
  await assert.rejects(f.dispatch("write"), /denied/u);
  await assert.rejects(f.dispatch("nested", { tool: "bash" }), /denied/u);
  const narrow = await f.controller().create({ ...draft, tools: ["read", "nested"] });
  await f.controller().activate(narrow.id);
  assert.equal((await f.dispatch("nested", { tool: "read" })).text, "read executed");
  await assert.rejects(f.dispatch("nested", { tool: "write" }), /denied/u);
});

test("profiles: Minimal has zero direct and indirect callable tools but retains explicit attachment read scope", async (t) => {
  const f = await fixture(t);
  const active = await f.controller().activate("minimal");
  assert.deepEqual(active.effective.toolIds, []);
  assert.deepEqual(f.visible.get("root"), []);
  assert.deepEqual(f.indirect.get("root")?.toolIds, []);
  for (const tool of f.tools.capabilities()) await assert.rejects(f.dispatch(tool.id), /denied/u);
  const file = { workspaceId: "workspace", rootId: "files", path: "src/source.ts" };
  assert.equal((await f.runtime.workspace.readAllowedFile("root", file, { maxBytes: 100 })).text, "attached");
  await assert.rejects(f.runtime.workspace.readAllowedFile("root", { ...file, rootId: "outside" }, { maxBytes: 100 }), /denied/u);
});

test("profiles: child switching or duplicating Write never widens the original inherited ceiling, including reopen", async (t) => {
  const f = await fixture(t);
  await f.controller().activate("ask");
  const childId = await f.child();
  await f.controller().activate("write");
  const child = f.controller(childId);
  const copy = await child.duplicate("write", "Try broader");
  const selected = await child.activate(copy.id);
  assert.deepEqual(selected.effective.toolIds, ["list", "read", "search"]);
  assert.equal(selected.effective.command, "deny");
  assert.equal(ruleEffect(selected.effective.write, "files", "src/source.ts"), "deny");
  assert.ok(selected.effective.parentCeilingRevision);
  assert.deepEqual(f.visible.get(childId), ["list", "read", "search"]);
  await assert.rejects(f.dispatch("bash", {}, childId), /denied/u);
  await f.restart();
  const reopened = await f.controller(childId).reopen();
  assert.equal(reopened.selected.id, copy.id);
  assert.deepEqual(reopened.effective.toolIds, ["list", "read", "search"]);
  await assert.rejects(f.dispatch("write", {}, childId), /denied/u);
});

test("profiles: workspace ceiling constrains activation and actual visibility", async (t) => {
  const f = await fixture(t);
  const creationCeiling = await f.runtime.workspace.policyFor("root");
  f.ceilings.set("root", { ...creationCeiling, toolIds: ["read"], write: [], command: "deny", commandNetwork: "off" });
  const write = await f.controller().activate("write");
  assert.deepEqual(write.selected.tools, f.tools.capabilities().map((tool) => tool.id).sort());
  assert.deepEqual(write.effective.toolIds, ["read"]);
  assert.deepEqual(f.visible.get("root"), ["read"]);
  assert.deepEqual(f.indirect.get("root")?.toolIds, ["read"]);
  await assert.rejects(f.dispatch("bash"), /denied/u);
});

test("profiles: unresolved widening grants nothing; concurrent switches serialize and end with matching visibility", { timeout: 10000 }, async (t) => {
  const f = await fixture(t);
  const controller = f.controller();
  await controller.activate("ask");
  const entered = deferred();
  const proceed = deferred();
  f.hooks.beforeResolve = async (profile) => {
    if (profile.id === "write") { entered.resolve(); await proceed.promise; }
  };
  const widening = controller.activate("write");
  await entered.promise;
  const narrowing = controller.activate("minimal");
  assert.deepEqual((await f.policy.effective("root")).toolIds, []);
  assert.deepEqual(f.visible.get("root"), []);
  await assert.rejects(f.dispatch("bash"), /denied/u);
  await assert.rejects(f.dispatch("nested", { tool: "write" }), /denied/u);
  proceed.resolve();
  await Promise.all([widening, narrowing]);
  const effective = await f.policy.effective("root");
  assert.equal(effective.profileId, "minimal");
  assert.deepEqual(f.visible.get("root"), []);
  assert.equal(f.indirect.get("root")?.revision, effective.revision);
  assert.equal((await f.sessions.requireAgent("root")).policyRevision, effective.revision);
});

test("profiles: pending approvals are stale after a revision change and cannot grant extra permissions", { timeout: 10000 }, async (t) => {
  const f = await fixture(t);
  const prompting = await f.controller().create({ ...draft, name: "Prompt write", tools: ["write"], write: [{ ...rootRules[0]!, effect: "prompt" }] });
  await f.controller().activate(prompting.id);
  const next = new Promise<PendingApproval>((done) => {
    const off = f.events.source.subscribe("approval.requested", (approval) => { off(); done(approval); });
  });
  const waiting = f.dispatch("write");
  const rejection = assert.rejects(waiting, /stale|cancelled/u);
  const pending = await next;
  const changed = await f.controller().activate("minimal");
  await rejection;
  await assert.rejects(f.approvals.resolve("root", pending.id, pending.binding, "approve"), /no longer pending|stale/u);
  assert.ok(f.rechecks.some((call) => call.revision === changed.effective.revision));
  await assert.rejects(f.dispatch("write"), /denied/u);
});

for (const failure of ["failVisible", "failIndirect", "failPersist"] as const) {
  test(`profiles: ${failure} leaves no callable authority instead of restoring older permissions`, async (t) => {
    const f = await fixture(t);
    f.hooks[failure] = true;
    await assert.rejects(f.controller().activate("write"), /injected/u);
    const current = await f.policy.effective("root");
    assert.deepEqual(current.toolIds, []);
    assert.deepEqual(f.visible.get("root"), []);
    assert.equal(f.indirect.get("root")?.revision, current.revision);
    await assert.rejects(f.dispatch("bash"), /denied/u);
  });
}

test("profiles: edited settings are revalidated on activation and invalid data never installs prospective authority", async (t) => {
  const f = await fixture(t);
  const controller = f.controller();
  const custom = await controller.create(draft);
  await controller.activate("ask");
  await writeFile(controller.store.file, JSON.stringify({ schemaVersion: 1, profiles: [{ ...custom, tools: ["missing-executable"] }] }), { mode: 0o600 });
  await assert.rejects(controller.activate(custom.id), /profiles\[0\]\.tools\[0\].*missing policy-backed tool/u);
  assert.deepEqual((await f.policy.effective("root")).toolIds, []);
  assert.deepEqual(f.visible.get("root"), []);
});

test("profiles: catalog edit and delete preserve IDs without activating or changing authority", async (t) => {
  const f = await fixture(t);
  const controller = f.controller();
  const pickerCatalog = await controller.pickerCatalog();
  assert.deepEqual(pickerCatalog.rootIds, ["files"]);
  assert.deepEqual(pickerCatalog.tools.map((tool) => tool.id), f.tools.capabilities().filter((tool) => tool.exposure !== "indirect").map((tool) => tool.id));
  const original = await controller.create(draft);
  const before = await f.policy.effective("root");
  const sessionBefore = await f.sessions.requireAgent("root");

  const edited = await controller.edit(original, { ...draft, name: "Edited without activation", tools: ["read", "write"] });
  assert.equal(edited.id, original.id);
  assert.equal(edited.name, "Edited without activation");
  assert.deepEqual(await f.policy.effective("root"), before);
  assert.equal((await f.sessions.requireAgent("root")).profileId, sessionBefore.profileId);

  const duplicate = await controller.duplicate(edited.id, "Unselected copy");
  assert.notEqual(duplicate.id, edited.id);
  assert.equal((await f.policy.effective("root")).revision, before.revision);
  const removed = await controller.delete(duplicate);
  assert.equal(removed.id, duplicate.id);
  assert.deepEqual((await controller.list()).map((profile) => profile.id), ["write", "ask", "minimal", edited.id]);
  assert.equal((await f.policy.effective("root")).profileId, before.profileId);
  await assert.rejects(controller.edit(original, { ...draft, name: "stale" }), /changed; reload/u);
});

test("profiles: command surface lists IDs, displays effective state, creates conservatively and duplicates without switching", async (t) => {
  const f = await fixture(t);
  const controller = new ToolProfilesController({ runtime: f.runtime });
  assert.match(await controller.command("list"), /write — Write/u);
  assert.match(await controller.command("create My scratch profile"), /Created My scratch profile \[custom-.*Use \/profile custom-/u);
  assert.match(await controller.command(`create ${JSON.stringify(draft)}`), /Created Custom read/u);
  assert.match(await controller.command("duplicate ask Read only copy"), /Created Read only copy/u);
  assert.equal((await f.policy.effective("root")).profileId, "write");
  assert.match(await controller.command("switch ask"), /Profile: Ask \[ask\]/u);
  assert.match(await controller.command("show"), /Commands: deny; network: off/u);
  assert.match(await controller.command("reload"), /Profile: Ask/u);
  assert.match(await controller.command("switch Ask"), /Profile: Ask/u);
  const before = await f.policy.effective("root");
  await assert.rejects(controller.command("switch My scratch profile"), /Usage: \/profile switch <id>/u);
  assert.deepEqual(await f.policy.effective("root"), before);
  assert.match(await controller.command("My scratch profile"), /Profile: My scratch profile/u);
  await assert.rejects(controller.activate("Ask"), /unknown profile Ask/u);
  await assert.rejects(controller.command("duplicate ask"), /Usage/u);
  await assert.rejects(controller.command("create {"), /invalid JSON/u);
});


test("profiles: built-in edit is tools-only, compare-and-swap, and takes effect on reopen", async (t) => {
  const f = await fixture(t);
  const controller = f.controller();
  const read = f.tools.requirePolicyBackedTool("read");
  f.tools.register({ ...read, capability: { ...read.capability, id: "inspect" } });
  f.tools.register({ ...read, capability: { ...read.capability, id: "mixed", operations: ["read", "write"] } });
  const { profiles, tools } = await controller.pickerCatalog();
  const ask = resolveProfileSelector(profiles, "ASK"), minimal = resolveProfileSelector(profiles, "Minimal");
  assert.ok(!ask.tools.includes("inspect"));
  for (const profile of profiles) assert.deepEqual(builtinEditableTools(profile.id, tools), tools);
  assert.ok(tools.some(tool => tool.id === "mixed"));
  for (const profile of [ask, minimal]) {
    const { id: _id, schemaVersion: _version, ...fixed } = profile;
    for (const delta of [{ name: "Renamed" }, { read: [] }, { write: rootRules }, { command: "allow" as const },
      { command: "prompt" as const, commandNetwork: "approved" as const }]) {
      await assert.rejects(controller.edit(profile, { ...fixed, ...delta }), /only built-in tools/u);
    }
    await assert.rejects(controller.edit(profile, { ...fixed, tools: ["host-only"] }), /missing policy-backed tool/u);
    await assert.rejects(controller.delete(profile), /built-ins cannot be deleted/u);
  }
  const active = await controller.activate("ask");
  const { id: _id, schemaVersion: _version, ...askDraft } = ask;
  await controller.edit(ask, { ...askDraft, tools: ["inspect"] });
  assert.equal((await f.policy.effective("root")).revision, active.effective.revision);
  await assert.rejects(controller.edit(ask, { ...askDraft, tools: [] }), /changed; reload/u);
  const reopened = await f.controller().reopen();
  assert.deepEqual(reopened.effective.toolIds, ["inspect"]);
  assert.equal(reopened.effective.command, "deny");
  assert.deepEqual(reopened.effective.read, active.effective.read);
});

test("profiles: a customized Ask cannot widen a child's original read-only ceiling", async (t) => {
  const f = await fixture(t);
  const controller = f.controller();
  await controller.activate("ask");
  const childId = await f.child();
  const [, ask] = await controller.list();
  const { id: _id, schemaVersion: _version, ...draft } = ask!;
  const writable = await controller.edit(ask!, { ...draft, tools: ["read", "write"] });
  assert.equal(ruleEffect((await controller.activate("ask")).effective.write, "files", "src/source.ts"), "allow");
  const child = await f.controller(childId).activate("ask");
  assert.deepEqual(child.effective.toolIds, ["read"]);
  assert.equal(ruleEffect(child.effective.write, "files", "src/source.ts"), "deny");
  await assert.rejects(f.dispatch("write", {}, childId), /denied/u);
  const readOnly = await controller.edit(writable, { ...draft, write: writable.write, tools: ["read"] });
  assert.deepEqual(readOnly.write, []);
  assert.deepEqual((await controller.duplicate("ask", "Read-only copy")).write, []);
});

test("profiles: text selectors prefer IDs and distinguish ambiguous and unknown names", async (t) => {
  const f = await fixture(t);
  const controller = f.controller();
  const first = await controller.create({ ...draft, name: "Ask" });
  const second = await controller.create({ ...draft, name: "Shared Name" });
  await controller.create({ ...draft, name: "shared name" });
  const profiles = await controller.list();
  assert.equal(resolveProfileSelector(profiles, "ASK").id, "ask");
  assert.equal(resolveProfileSelector(profiles, first.id.toUpperCase()).id, first.id);
  assert.equal(resolveProfileSelector(profiles, second.id).id, second.id);
  assert.throws(() => resolveProfileSelector(profiles, "shared name"), /ambiguous.*use its ID/u);
  assert.throws(() => resolveProfileSelector(profiles, "shared"), /unknown profile/u);
});

test("profiles: unknown and ambiguous /profile names reject before fencing authority", async (t) => {
  const f = await fixture(t);
  const controller = f.controller();
  await controller.create({ ...draft, name: "Twin" });
  await controller.create({ ...draft, name: "twin" });
  await controller.activate("write");
  const before = await f.policy.effective("root");
  const agent = await f.sessions.requireAgent("root");
  const visible = f.visible.get("root");
  for (const [input, pattern] of [["wirte", /unknown profile/u], ["twin", /ambiguous/u]] as const) {
    await assert.rejects(controller.command(input), pattern);
    assert.deepEqual(await f.policy.effective("root"), before);
    const after = await f.sessions.requireAgent("root");
    assert.equal(after.profileId, agent.profileId);
    assert.equal(after.policyRevision, agent.policyRevision);
    assert.deepEqual(f.visible.get("root"), visible);
  }
});

test("profiles: describe reports a deleted active profile as unavailable without changing policy", async (t) => {
  const f = await fixture(t);
  const controller = f.controller();
  const custom = await controller.create(draft);
  await controller.activate(custom.id);
  await controller.delete((await controller.list()).find((profile) => profile.id === custom.id)!);
  const before = await f.policy.effective("root");
  assert.match(await controller.describe(), new RegExp(`^Profile: unavailable \\[${custom.id}\\]`, "u"));
  assert.match(await controller.command("show"), /unavailable/u);
  assert.deepEqual(await f.policy.effective("root"), before);
});

test("profiles: catalog binding uses the metadata-only copy API on the owning receiver, never a scan", async (t) => {
  const f = await fixture(t);
  const base = f.runtimeFor().workspace;
  let scans = 0, metadata = 0;
  let receiver: unknown;
  const workspace = {
    async policyFor(id: string) { return base.policyFor(id); },
    async currentWorkingCopy(id: string) { scans++; return base.currentWorkingCopy(id); },
    async currentWorkingCopyMetadata(this: WorkspaceService, id: string) {
      metadata++;
      receiver = this;
      const { revision: _revision, ...copy } = await base.currentWorkingCopy(id);
      return copy;
    },
  } as WorkspaceService;
  const controller = new ToolProfilesController({ runtime: { ...f.runtimeFor(), workspace } });
  assert.deepEqual((await controller.list()).map((profile) => profile.id), ["write", "ask", "minimal"]);
  assert.deepEqual((await controller.pickerCatalog()).rootIds, ["files"]);
  await controller.activate("ask");
  assert.equal(receiver, workspace, "metadata lookup must run on the owning workspace");
  assert.equal(scans, 0, "catalog listing and profile activation must not scan the staged project");
  assert.equal(metadata, 3);
  assert.equal((await f.sessions.requireAgent("root")).profileId, "ask");

  // A get-only proxy providing the metadata API must still be detected; an `in` probe would miss it.
  scans = 0; metadata = 0;
  const proxied = partialService<WorkspaceService>("workspace", {
    async policyFor(id: string) { return base.policyFor(id); },
    async currentWorkingCopy(id: string) { scans++; return base.currentWorkingCopy(id); },
    async currentWorkingCopyMetadata(id: string) { metadata++; const { revision: _revision, ...copy } = await base.currentWorkingCopy(id); return copy; },
  });
  const through = new ToolProfilesController({ runtime: { ...f.runtimeFor(), workspace: proxied } });
  assert.deepEqual((await through.pickerCatalog()).rootIds, ["files"]);
  assert.equal(metadata, 1, "get-only proxies providing the metadata API are detected");
  assert.equal(scans, 0);
});

test("profiles: compat runtimes fall back to the full copy, and rejecting metadata never falls back to a scan", async (t) => {
  const f = await fixture(t);
  const base = f.runtimeFor().workspace;
  let scans = 0, metadata = 0;
  const legacy = {
    async policyFor(id: string) { return base.policyFor(id); },
    async currentWorkingCopy(id: string) { scans++; return base.currentWorkingCopy(id); },
  } as WorkspaceService;
  const fallback = new ToolProfilesController({ runtime: { ...f.runtimeFor(), workspace: legacy } });
  assert.deepEqual((await fallback.pickerCatalog()).rootIds, ["files"]);
  assert.equal(scans, 1, "compat runtimes without the metadata API fall back to the full working copy");
  assert.equal(metadata, 0);

  scans = 0; metadata = 0;
  const rejecting = {
    async policyFor(id: string) { return base.policyFor(id); },
    async currentWorkingCopy(id: string) { scans++; return base.currentWorkingCopy(id); },
    async currentWorkingCopyMetadata(_id: string): Promise<Omit<WorkingCopy, "revision">> { metadata++; throw new Error("metadata rejected"); },
  } as WorkspaceService;
  const failing = new ToolProfilesController({ runtime: { ...f.runtimeFor(), workspace: rejecting } });
  await assert.rejects(failing.list(), /metadata rejected/u);
  assert.equal(metadata, 1);
  assert.equal(scans, 0, "a rejecting metadata API must never fall back to a full-copy scan");
});
