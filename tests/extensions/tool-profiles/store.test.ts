import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmod, link, mkdir, readFile, readdir, stat, symlink, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import type { ToolProfile } from "../../../core/policy/index.ts";
import type { ToolRegistry } from "../../../core/tools/index.ts";
import { StoreLockedError, withFileLock } from "../../../core/store/files.ts";
import { builtinProfiles, ProfileStore, validateProfile } from "../../../extensions/tool-profiles/index.ts";
import { draft, fixture, projectDirectory } from "./fixture.ts";

const valid: ToolProfile = { ...draft, schemaVersion: 1, id: "custom-example" };

test("profile store: private atomic saves reload custom IDs, serialize same-instance writes and leave no temporary files", async (t) => {
  const f = await fixture(t);
  const context = { registry: f.tools, rootIds: ["files"] };
  const store = new ProfileStore({ projectDirectory, privateStoreDirectory: f.privateStoreDirectory });
  const profiles = await Promise.all([store.create(draft, context), store.create({ ...draft, name: "Second" }, context)]);
  assert.notEqual(profiles[0]!.id, profiles[1]!.id);
  const reopened = new ProfileStore({ projectDirectory, privateStoreDirectory: f.privateStoreDirectory });
  const loaded = await reopened.list(context);
  assert.deepEqual(loaded.map((profile) => profile.id).sort(), profiles.map((profile) => profile.id).sort());
  assert.equal((await stat(store.directory)).mode & 0o777, 0o700);
  assert.equal((await stat(store.file)).mode & 0o777, 0o600);
  assert.equal((await readdir(store.directory)).some((name) => name.startsWith(".tool-profiles-")), false);
  assert.equal((await stat(join(store.directory, "tool-profiles.lock"))).mode & 0o777, 0o600);
  assert.deepEqual(JSON.parse(await readFile(store.file, "utf8")).profiles.map((profile: ToolProfile) => profile.id), loaded.map((profile) => profile.id));
});

test("profile store: upsert preserves IDs and duplicate copies rules, never overwrites built-ins", async (t) => {
  const f = await fixture(t);
  const context = { registry: f.tools, rootIds: ["files"] };
  const store = f.controller().store;
  const created = await store.create(draft, context);
  const renamed = await store.upsert({ ...created, name: "Renamed" }, context);
  assert.equal(renamed.id, created.id);
  assert.equal((await store.list(context)).length, 1);
  const ask = builtinProfiles(context, await f.runtime.workspace.policyFor("root"))[1]!;
  const copied = await store.duplicate(ask, "Copy of Ask", context);
  assert.notEqual(copied.id, ask.id);
  assert.deepEqual(copied.tools, ask.tools);
  assert.deepEqual(copied.read, ask.read);
  await assert.rejects(store.upsert({ ...ask, name: "Replacement" }, context), /built-ins cannot be replaced/u);
  await assert.rejects(store.create({ ...draft, id: "write" }, context), /draft.id: unknown field/u);
});

test("profile store: edit and delete are custom-only, stable-ID, and compare-and-swap operations", async (t) => {
  const f = await fixture(t);
  const context = { registry: f.tools, rootIds: ["files"] };
  const store = f.controller().store;
  const original = await store.create(draft, context);
  const edited = await store.update(original, { ...draft, name: "Edited" }, context);
  assert.equal(edited.id, original.id);
  assert.equal(edited.name, "Edited");
  await assert.rejects(store.update(original, { ...draft, name: "Lost update" }, context), /changed; reload/u);

  const ask = builtinProfiles(context, await f.runtime.workspace.policyFor("root"))[1]!;
  await assert.rejects(store.delete(ask, context), /built-ins cannot be deleted/u);
  await assert.rejects(store.delete(original, context), /changed; reload/u);

  const removed = await store.delete(edited, context);
  assert.equal(removed.id, edited.id);
  assert.deepEqual(await store.list(context), []);
  await assert.rejects(store.update(edited, draft, context), /unknown custom profile/u);
  await assert.rejects(store.delete(edited, context), /unknown custom profile/u);
});

test("profile store: editing preserves registered-optional tool intent while unavailable", async (t) => {
  const f = await fixture(t);
  const context = { registry: f.tools, rootIds: ["files"] };
  const store = f.controller().store;
  const seed = await store.create(draft, context);
  const unavailable = { ...seed, tools: ["subagents"] };
  await writeFile(store.file, JSON.stringify({ schemaVersion: 1, profiles: [unavailable] }), { mode: 0o600 });
  const [loaded] = await store.list(context);
  assert.ok(loaded);
  const edited = await store.update(loaded, { ...draft, name: "Kept unavailable", tools: ["subagents"] }, context);
  assert.deepEqual(edited.tools, ["subagents"]);
  assert.equal((await store.list(context))[0]!.name, "Kept unavailable");
});

test("profile store: unavailable thread-read intent can be retained or removed, but not newly added", async (t) => {
  const f = await fixture(t);
  const context = { registry: f.tools, rootIds: ["files"] };
  const store = f.controller().store;
  const seed = await store.create(draft, context);
  const unavailable = { ...seed, tools: ["thread-read"] };
  await writeFile(store.file, JSON.stringify({ schemaVersion: 1, profiles: [unavailable] }), { mode: 0o600 });
  const [loaded] = await store.list(context);
  assert.ok(loaded);

  const retained = await store.update(loaded, { ...draft, name: "Retain intent", tools: ["thread-read"] }, context);
  assert.deepEqual(retained.tools, ["thread-read"]);
  const removed = await store.update(retained, { ...draft, name: "Remove intent", tools: [] }, context);
  assert.deepEqual(removed.tools, []);
  await assert.rejects(
    store.update(removed, { ...draft, name: "Add intent", tools: ["thread-read"] }, context),
    /cannot add an unregistered tool/u,
  );
});

test("profile store: sparse overrides round-trip through custom CRUD and preserve explicit empty lists", async (t) => {
  const f = await fixture(t);
  const context = { registry: f.tools, rootIds: ["files"] };
  const workspace = await f.runtime.workspace.policyFor("root");
  const store = f.controller().store;
  const [, ask, minimal] = await store.catalog(context, workspace);
  const { id: _askId, schemaVersion: _askVersion, ...askDraft } = ask!;
  const { id: _minimalId, schemaVersion: _minimalVersion, ...minimalDraft } = minimal!;
  await store.update(ask!, { ...askDraft, tools: [] }, context, workspace);
  await store.update(minimal!, { ...minimalDraft, tools: ["search"] }, context, workspace);
  const custom = await store.create(draft, context);
  const copy = await store.duplicate(custom, "Copy", context);
  const updated = await store.update(copy, { ...draft, tools: ["list"] }, context);
  await store.delete(updated, context);

  const reopened = new ProfileStore({ projectDirectory, privateStoreDirectory: f.privateStoreDirectory });
  assert.deepEqual(JSON.parse(await readFile(store.file, "utf8")), {
    schemaVersion: 1, profiles: [custom], builtinTools: { ask: [], minimal: ["search"] },
  });
  const [, reopenedAsk, reopenedMinimal] = await reopened.catalog(context, workspace);
  assert.deepEqual(reopenedAsk, { ...ask, tools: [] });
  assert.deepEqual(reopenedMinimal, { ...minimal, tools: ["search"] });
});

test("profile store: absent optional tools may be retained in every built-in, not newly added", async (t) => {
  const f = await fixture(t);
  const context = { registry: f.tools, rootIds: ["files"] };
  const workspace = await f.runtime.workspace.policyFor("root");
  const store = f.controller().store;
  for (const profile of await store.catalog(context, workspace)) {
    const { id: _id, schemaVersion: _version, ...draft } = profile;
    await assert.rejects(store.update(profile, { ...draft, tools: ["subagents"] }, context, workspace), /unregistered/u);
  }
  await writeFile(store.file, JSON.stringify({ schemaVersion: 1, profiles: [], builtinTools: {
    write: ["subagents"], ask: ["subagents"], minimal: ["subagents"],
  } }), { mode: 0o600 });
  for (const profile of await store.catalog(context, workspace)) {
    const { id, schemaVersion: _version, ...draft } = profile;
    const edited = await store.update(profile, { ...draft, tools: ["read", "subagents"] }, context, workspace);
    assert.deepEqual(edited.tools, ["read", "subagents"]);
    assert.deepEqual(edited.write, []);
    assert.deepEqual((await f.controller().activate(id)).effective.toolIds, ["read"]);
  }
});

test("profile validation: untrusted fields, missing tools, malformed roots, schema and approval rules fail with field locations", async (t) => {
  const f = await fixture(t);
  const context = { registry: f.tools, rootIds: ["files"] };
  const cases: [unknown, RegExp][] = [
    [{ ...valid, schemaVersion: 2 }, /schemaVersion/u],
    [{ ...valid, id: "../write" }, /profile.id/u],
    [{ ...valid, name: "bad\nname" }, /profile.name/u],
    [{ ...valid, tools: "all" }, /profile.tools/u],
    [{ ...valid, tools: ["read", "read"] }, /duplicate tool/u],
    [{ ...valid, tools: ["unregistered-shell"] }, /missing policy-backed tool unregistered-shell/u],
    [{ ...valid, tools: ["thread-read"] }, /missing policy-backed tool thread-read/u],
    [{ ...valid, read: [{ rootId: "other", relativePrefix: "", effect: "allow" }] }, /read\[0\].rootId/u],
    [{ ...valid, read: [{ rootId: "files", relativePrefix: "../outside", effect: "allow" }] }, /relativePrefix/u],
    [{ ...valid, read: [{ rootId: "files", relativePrefix: "/absolute", effect: "allow" }] }, /relativePrefix/u],
    [{ ...valid, read: [{ rootId: "files", relativePrefix: "a\\b", effect: "allow" }] }, /relativePrefix/u],
    [{ ...valid, read: [{ rootId: "files", relativePrefix: "a//b", effect: "allow" }] }, /relativePrefix/u],
    [{ ...valid, read: [{ rootId: "files", relativePrefix: "a/./b", effect: "allow" }] }, /relativePrefix/u],
    [{ ...valid, read: [{ rootId: "files", relativePrefix: "", effect: "approve" }] }, /effect/u],
    [{ ...valid, write: [{ rootId: "files", relativePrefix: "", effect: "deny", unknown: true }] }, /unknown field/u],
    [{ ...valid, read: [...valid.read, ...valid.read] }, /duplicate\/conflicting/u],
    [{ ...valid, command: "sometimes" }, /profile.command/u],
    [{ ...valid, commandNetwork: "on" }, /profile.commandNetwork/u],
    [{ ...valid, commandNetwork: "approved" }, /must be off/u],
    [{ ...valid, approvals: "all" }, /unknown field/u],
    [{ ...valid, write: undefined }, /profile.write/u],
    [null, /expected an object/u],
  ];
  for (const [value, pattern] of cases) assert.throws(() => validateProfile(value, context), pattern);
});

test("profile store: loaded config is untrusted; invalid settings never get replaced with defaults or partially accepted", async (t) => {
  const f = await fixture(t);
  const store = f.controller().store;
  const context = { registry: f.tools, rootIds: ["files"] };
  const invalid = [
    "{", "null", "[]", JSON.stringify({ schemaVersion: 2, profiles: [] }),
    JSON.stringify({ schemaVersion: 1, profiles: [valid, { ...valid, id: "different", tools: ["missing"] }] }),
    JSON.stringify({ schemaVersion: 1, profiles: [{ ...valid, id: "write" }] }),
    JSON.stringify({ schemaVersion: 1, profiles: [valid, valid] }),
    JSON.stringify({ schemaVersion: 1, profiles: [], unexpected: [] }),
    JSON.stringify({ schemaVersion: 1, profiles: [{ ...valid, read: [{ rootId: "files", relativePrefix: "..", effect: "allow" }] }] }),
  ];
  for (const builtinTools of [null, [], { custom: [] }, { ask: ["host-only"] }, { minimal: ["missing"] },
    { write: ["missing"] }, { write: ["read", "read"] }, { write: false }, { ask: [0] }]) {
    invalid.push(JSON.stringify({ schemaVersion: 1, profiles: [], builtinTools }));
  }
  for (const contents of invalid) {
    await writeFile(store.file, contents, { mode: 0o600 });
    await assert.rejects(store.list(context));
    await assert.rejects(store.create(draft, context));
    assert.equal(await readFile(store.file, "utf8"), contents);
  }
  await writeFile(store.file, Buffer.from([0xff, 0xfe]), { mode: 0o600 });
  await assert.rejects(store.list(context), /invalid UTF-8 JSON/u);
  await writeFile(store.file, " ".repeat(1024 * 1024 + 1), { mode: 0o600 });
  await assert.rejects(store.list(context), /exceeds 1 MiB/u);
});

test("profile store: symlink files/directories and hard-linked settings fail without touching targets", async (t) => {
  const f = await fixture(t);
  const context = { registry: f.tools, rootIds: ["files"] };
  const store = f.controller().store;
  const target = join(f.directory, "other.json");
  const contents = JSON.stringify({ schemaVersion: 1, profiles: [] });
  await writeFile(target, contents, { mode: 0o600 });
  await symlink(target, store.file);
  await assert.rejects(store.list(context));
  await assert.rejects(store.create(draft, context));
  assert.equal(await readFile(target, "utf8"), contents);
  await unlink(store.file);
  await link(target, store.file);
  await assert.rejects(store.list(context), /singly linked/u);
  await unlink(store.file);
  const actual = join(f.directory, "actual");
  const redirected = join(f.directory, "redirected");
  await mkdir(actual, { mode: 0o700 });
  await symlink(actual, redirected);
  const redirectedStore = new ProfileStore({ projectDirectory, privateStoreDirectory: join(redirected, "private") });
  await assert.rejects(redirectedStore.list(context), /real directory/u);
  assert.deepEqual(await readdir(actual), []);
});

test("profile store: nonprivate modes fail closed and legacy lock contents do not block reopen", async (t) => {
  const f = await fixture(t);
  const context = { registry: f.tools, rootIds: ["files"] };
  const store = f.controller().store;
  await store.create(draft, context);
  await chmod(store.file, 0o644);
  await assert.rejects(store.list(context), /owner-only/u);
  await chmod(store.file, 0o600);
  const lock = join(store.directory, "tool-profiles.lock");
  await writeFile(lock, "stale or active owner", { mode: 0o600 });
  const lockIdentity = await stat(lock);
  const reopened = new ProfileStore({ projectDirectory, privateStoreDirectory: f.privateStoreDirectory });
  await reopened.create(draft, context);
  assert.equal(await readFile(lock, "utf8"), "stale or active owner");
  assert.equal((await stat(lock)).ino, lockIdentity.ino);
  await chmod(store.directory, 0o755);
  await assert.rejects(store.list(context), /mode 0700/u);
  await chmod(store.directory, 0o700);
  assert.equal((await store.list(context)).length, 2);
  assert.throws(() => new ProfileStore({ projectDirectory, privateStoreDirectory: projectDirectory }), /non-Git directory/u);
  assert.throws(() => new ProfileStore({ projectDirectory, privateStoreDirectory: join(projectDirectory, ".git", "profiles") }), /non-Git directory/u);
});

test("profile store: SIGKILL during upsert releases OS ownership and reopens without deleting the lock", { timeout: 15000 }, async (t) => {
  const f = await fixture(t);
  const context = { registry: f.tools, rootIds: ["files"] };
  const store = f.controller().store;
  const original = await store.create(draft, context);
  const contents = await readFile(store.file, "utf8");
  const lockPath = join(store.directory, "tool-profiles.lock");
  const lockIdentity = await stat(lockPath);
  const child = spawn(process.execPath, ["--experimental-strip-types",
    fileURLToPath(new URL("./store-sigkill-worker.ts", import.meta.url)), projectDirectory, f.privateStoreDirectory, original.id], {
    cwd: projectDirectory, stdio: ["ignore", "pipe", "pipe"], timeout: 10000, killSignal: "SIGKILL",
  });
  let output = "";
  let errors = "";
  child.stderr.on("data", (bytes: Buffer) => { errors += bytes.toString(); });
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (code, signal) => resolve({ code, signal }));
  });
  const ready = new Promise<void>((resolve, reject) => {
    child.stdout.on("data", (bytes: Buffer) => {
      output += bytes.toString();
      if (output.includes("profile-upsert-locked\n")) resolve();
    });
    child.once("error", reject);
    child.once("close", (code, signal) => reject(new Error(`Upsert worker exited before checkpoint (${code}/${signal}): ${errors}`)));
  });
  const stop = () => { if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL"); };
  t.signal.addEventListener("abort", stop, { once: true });
  try {
    await ready;
    await assert.rejects(withFileLock(store.directory, "tool-profiles.lock", async () => {
      assert.fail("A competing process acquired the upsert lock");
    }, { timeoutMs: 50 }), StoreLockedError);
    assert.equal(child.kill("SIGKILL"), true);
    assert.equal((await exited).signal, "SIGKILL");
    const reopened = new ProfileStore({ projectDirectory, privateStoreDirectory: f.privateStoreDirectory });
    assert.deepEqual(await reopened.list(context), [original]);
    assert.equal(await readFile(store.file, "utf8"), contents);
    const updated = await reopened.upsert({ ...original, name: "Reopened after kill" }, context);
    assert.deepEqual(await reopened.list(context), [updated]);
    assert.equal((await stat(lockPath)).ino, lockIdentity.ino, "the same lock inode survives death and reopen");
    assert.equal((await stat(lockPath)).dev, lockIdentity.dev);
    assert.deepEqual(JSON.parse(await readFile(store.file, "utf8")), { schemaVersion: 1, profiles: [updated] });
  } finally {
    t.signal.removeEventListener("abort", stop);
    stop();
    await exited;
  }
});

test("profile catalog: Ask does not trust an explicitly named read tool that declares command capability", async (t) => {
  const f = await fixture(t);
  const actual = f.tools.requirePolicyBackedTool("read");
  const capability = { ...actual.capability, operations: ["read", "command"] as const };
  const registry: ToolRegistry = { ...f.tools,
    capabilities: () => f.tools.capabilities().map((entry) => entry.id === "read" ? capability : entry),
    requirePolicyBackedTool: (id) => id === "read" ? { ...actual, capability } : f.tools.requirePolicyBackedTool(id),
  };
  const profiles = builtinProfiles({ registry, rootIds: ["files"] }, await f.runtime.workspace.policyFor("root"));
  assert.deepEqual(profiles[1]!.tools, ["list", "search"]);
});
