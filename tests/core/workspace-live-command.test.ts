import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { nativeSafety } from "../../native/index.ts";
import { seedLiveCommandView } from "../../core/workspace/live-command.ts";

async function fixture(t: TestContext) {
  const tmp = await mkdtemp(join(await realpath(tmpdir()), "live-command-test-"));
  t.after(() => rm(tmp, { recursive: true, force: true }));
  const source = join(tmp, "source"), view = join(tmp, "view");
  await mkdir(source, { mode: 0o755 });
  await chmod(source, 0o755);
  await mkdir(view, { mode: 0o700 });
  const pin = (path: string) => {
    const native = nativeSafety();
    const { fd, dev, ino } = native.pin(path);
    native.close(fd);
    return { dev, ino };
  };
  return { checkout: source, source, sourceIdentity: pin(source), view, viewIdentity: pin(view), limits: { maxFileBytes: 4096 }, permitRead: () => true };
}

test("bounded native listing rejects before capture and charges parent names before descending", async t => {
  const input = await fixture(t);
  await mkdir(join(input.source, "a"));
  await writeFile(join(input.source, "a", "nested"), "1");
  await writeFile(join(input.source, "z"), "2");
  const native = nativeSafety();
  const { fd } = native.pin(input.source);
  try {
    assert.throws(() => native.list(fd, 1), { code: "E2BIG" });
    assert.deepEqual(native.list(fd, 2).sort(), ["a", "z"]);
  } finally { native.close(fd); }
  const visited: string[] = [];
  await assert.rejects(seedLiveCommandView({ ...input, limits: { maxFileBytes: 4, maxEntries: 2 },
    permitRead(path) { visited.push(path); return true; } }), /entry budget/);
  assert.deepEqual(visited, ["a"], "the child cannot list using entries already charged to the parent");
});

test("read-only prep yields during descriptor scanning and aborts before copying", async t => {
  const input = await fixture(t);
  await Promise.all(Array.from({ length: 160 }, (_, i) => writeFile(join(input.source, `file-${i}`), "data")));
  const controller = new AbortController();
  let visited = 0;
  await assert.rejects(seedLiveCommandView({ ...input, readOnly: true, signal: controller.signal,
    permitRead() { if (++visited === 1) setImmediate(() => controller.abort()); return true; } }), { name: "AbortError" });
  assert.ok(visited > 0 && visited < 160);
  await assert.rejects(readFile(join(input.view, "file-0")), { code: "ENOENT" });
});

test("filtered read-only seeds check actual directory/file permission before unsupported entries", async t => {
  const input = await fixture(t);
  await mkdir(join(input.source, "real-dir"));
  await writeFile(join(input.source, "real-dir", "must-not-traverse"), "data");
  await symlink(join(input.source, "real-dir"), join(input.source, "dir-link"));
  const checked: [string, boolean][] = [];
  const permitRead = (path: string, directory: boolean) => { checked.push([path, directory]); return false; };
  await assert.rejects(seedLiveCommandView({ ...input, permitRead }), /Unsupported live command entry \(symlink\): dir-link/);
  assert.equal(checked.length, 0, "dense diagnostics remain unchanged");
  await seedLiveCommandView({ ...input, readOnly: true, filterBeforeDiagnostics: true, permitRead });
  assert.deepEqual(checked, [["dir-link", false], ["real-dir", true]]);
  await assert.rejects(readFile(join(input.view, "real-dir", "must-not-traverse")), { code: "ENOENT" });
});

test("private delta excludes real edits, preserves launch bytes, and distinguishes new directories", async t => {
  const input = await fixture(t);
  const { source, view } = input;
  await mkdir(join(source, "existing"), { mode: 0o755 });
  await writeFile(join(source, "existing", "changed"), "before");
  await writeFile(join(source, "deleted"), "remove me");
  await mkdir(join(source, ".git"));
  await writeFile(join(source, ".git", "config"), "not seeded");
  const seed = await seedLiveCommandView({ ...input, async classifyNewPaths(candidates) {
    assert.deepEqual(candidates, ["cache", "cache/artifact", "new", "new/nested", "new/nested/script"].map(path => ({ path, directory: !/artifact|script/.test(path) })));
    return new Set(["cache", "cache/artifact", "new"]);
  } });
  assert.deepEqual(seed.launchDirectories.get(""), { ...input.sourceIdentity, mode: 0o755 });
  assert.ok(seed.launchDirectories.has("existing"));
  await assert.rejects(readFile(join(view, ".git", "config")), { code: "ENOENT" });
  await writeFile(join(source, "external"), "external");
  await writeFile(join(source, "existing", "changed"), "overlap the agent edit");
  await writeFile(join(view, "existing", "changed"), "after");
  await rm(join(view, "deleted"));
  await mkdir(join(view, "new", "nested"), { recursive: true });
  await writeFile(join(view, "new", "nested", "script"), "exit 0");
  await chmod(join(view, "new", "nested", "script"), 0o751);
  await mkdir(join(view, "cache"));
  await writeFile(join(view, "cache", "artifact"), "ignore");
  const delta = await seed.collect();
  assert.deepEqual(delta.files.map(({ path, before, after }) => [path, before?.bytes.toString(), after?.bytes.toString()]), [
    ["deleted", "remove me", undefined], ["existing/changed", "before", "after"], ["new/nested/script", undefined, "exit 0"],
  ]);
  assert.equal(delta.files[2]?.after?.mode, 0o751);
  assert.deepEqual(delta.createdDirectories.map(({ path }) => path), ["new", "new/nested"]);
  assert.equal(await readFile(join(source, "existing", "changed"), "utf8"), "overlap the agent edit");
  await assert.rejects(seed.collect(), /already collected/);
});

for (const created of [".env", "config/.env.local", "x.pem", "k.key"]) {
  test(`live command view rejects a new deny-listed file: ${created}`, async t => {
    const input = await fixture(t);
    const seed = await seedLiveCommandView(input);
    await mkdir(join(input.view, "config"), { recursive: true });
    await writeFile(join(input.view, created), "SECRET");
    await assert.rejects(seed.collect(), (e: Error) => /Protected live command output/.test(e.message) && !e.message.includes("SECRET"));
  });
}

for (const unsafe of ["symlink", "protected", "remove-directory", "bytes", "abort"] as const) {
  test(`private delta fails closed: ${unsafe}`, async t => {
    const input = await fixture(t);
    await mkdir(join(input.source, "present"));
    const seed = await seedLiveCommandView(input);
    if (unsafe === "symlink") await symlink(input.source, join(input.view, "link"));
    if (unsafe === "protected") await mkdir(join(input.view, ".git"));
    if (unsafe === "remove-directory") await rm(join(input.view, "present"), { recursive: true });
    if (unsafe === "bytes") await writeFile(join(input.view, "huge"), Buffer.alloc(4097));
    await assert.rejects(seed.collect(unsafe === "abort" ? AbortSignal.abort() : undefined), /symlink|Protected|seeded directory|byte budget|abort/i);
  });
}
