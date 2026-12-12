import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { fstatSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, realpath, rename, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { scheduler } from "node:timers/promises";
import type { TestContext } from "node:test";
import { nativeSafety } from "../../native/index.ts";
import { assertSameGitCheckoutBinding, bindGitCheckout, captureGitIgnoreSnapshot, checkoutMarker, classifyGitIgnoredPaths, execFileGitProcess, type GitInvocation, type GitProcess } from "../../core/workspace/git.ts";
import { createWorkspaceServices } from "../../core/workspace/service.ts";
import { file, policy, staged, wholePlan, workspaceFixture } from "./workspace-fixtures.ts";

test("trusted Git process abort waits for the child process close", { timeout: 15000 }, async t => {
  const directory = await mkdtemp(join(tmpdir(), "pi-git-abort-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const readyFile = join(directory, "ready"), controller = new AbortController();
  const run = execFileGitProcess.run({ executable: process.execPath,
    args: ["-e", "require('node:fs').writeFileSync(process.argv[1], String(process.pid)); setInterval(() => {}, 1000)", readyFile],
    cwd: directory, env: { PATH: "/usr/bin:/bin" }, timeoutMs: 10000, maxOutputBytes: 1024 * 1024, signal: controller.signal });
  let pid: number | undefined;
  const deadline = Date.now() + 5000;
  while (pid === undefined && Date.now() < deadline) {
    try { pid = Number(await readFile(readyFile, "utf8")); } catch { await new Promise(resolve => setTimeout(resolve, 10)); }
  }
  assert.ok(pid && Number.isSafeInteger(pid), "child started before abort");
  controller.abort(new Error("cancel child process"));
  await assert.rejects(run, /cancel child process/);
  assert.throws(() => process.kill(pid!, 0), { code: "ESRCH" });
});

test("Git ignore classifier uses sealed rules and preserves Git's tracked-path exclusions", async () => {
  let verified = 0;
  const snapshot = { workTree: "/sealed/tree", gitDirectory: "/sealed/admin", async verify() { verified++; } };
  const process: GitProcess = { async run(call) {
    assert.equal(call.cwd, snapshot.workTree);
    assert.ok(call.args.includes("check-ignore"));
    assert.ok(!call.args.includes("--no-index"));
    assert.equal(call.env.GIT_OPTIONAL_LOCKS, "0");
    assert.equal(call.stdin, "./cache/item\0./tracked\0./-literal\nname\0");
    return { exitCode: 0, stdout: "./cache/item\0", stderr: "" };
  } };
  assert.deepEqual(await classifyGitIgnoredPaths(snapshot, ["cache/item", "tracked", "-literal\nname"], process), new Set(["cache/item"]));
  assert.equal(verified, 2);
  assert.deepEqual(await classifyGitIgnoredPaths(undefined, ["cache/item"], process), new Set());
  await assert.rejects(classifyGitIgnoredPaths(snapshot, ["nested/.git/index"], process), /Unsafe Git ignore candidate/);
  await assert.rejects(classifyGitIgnoredPaths(snapshot, ["tracked"], { async run() {
    return { exitCode: 0, stdout: "./unexpected\0", stderr: "" };
  } }), /Unexpected Git ignore classification output/);
});

async function ignoreFixture(t: TestContext) {
  const base = await mkdtemp(join(await realpath(tmpdir()), "pi-ignore-test-"));
  t.after(() => rm(base, { recursive: true, force: true }));
  const checkout = join(base, "checkout"), directory = join(base, "sealed"), admin = join(checkout, ".git");
  for (const path of [directory, join(admin, "objects"), join(admin, "refs"), join(admin, "info"), join(checkout, "pkg/.ssh")]) {
    await mkdir(path, { recursive: true, mode: 0o700 });
  }
  await writeFile(join(admin, "HEAD"), "ref: refs/heads/main\n");
  await writeFile(join(admin, "config"), "[include]\npath = /nonexistent\n[core]\nfsmonitor = /nonexistent\nexcludesFile = /nonexistent\n");
  await writeFile(join(admin, "info/exclude"), "*.local\n");
  await writeFile(join(checkout, ".gitignore"), "*.tmp\ncache/\n");
  await writeFile(join(checkout, "pkg/.gitignore"), "/generated/\n!keep.tmp\n");
  await writeFile(join(checkout, "pkg/.ssh/.gitignore"), "never-read\n");
  // One ordinary v2 cache entry, with no need to write or invoke Git against the source index.
  const tracked = Buffer.from("pkg/tracked.tmp");
  const header = Buffer.alloc(12), entry = Buffer.alloc(Math.ceil((63 + tracked.length) / 8) * 8);
  header.write("DIRC"); header.writeUInt32BE(2, 4); header.writeUInt32BE(1, 8);
  entry.writeUInt32BE(0o100644, 24); entry.fill(1, 40, 60); entry.writeUInt16BE(tracked.length, 60); tracked.copy(entry, 62);
  const body = Buffer.concat([header, entry]);
  const index = Buffer.concat([body, createHash("sha1").update(body).digest()]);
  await writeFile(join(admin, "index"), index);
  const identity = (path: string) => {
    const native = nativeSafety(), pin = native.pin(path);
    native.close(pin.fd);
    return { dev: pin.dev, ino: pin.ino };
  };
  const input = async (source = checkout) => ({ checkout, source, sourceIdentity: identity(source), directory,
    directoryIdentity: identity(directory), expectedCheckoutMarker: await checkoutMarker(checkout, source),
    permitRead: (path: string) => { assert.ok(!path.includes(".ssh")); return true; } });
  return { checkout, directory, admin, index, input, identity };
}

test("sealed capture uses pre-launch inherited, nested and info rules and preserves tracked content", async t => {
  const f = await ignoreFixture(t);
  const source = join(f.checkout, "pkg");
  // Bypass Apple's /usr/bin/git shim in the test sandbox: xcrun's own cache is outside writable temp.
    const executable = process.platform === "darwin" ? execFileSync("/usr/bin/xcrun", ["--find", "git"], { encoding: "utf8", timeout: 2000 }).trim() : "/usr/bin/git";
    const capture = await captureGitIgnoreSnapshot({ ...await f.input(source), permitAncestorRule: path => path === ".gitignore" }, {
      run: call => execFileGitProcess.run({ ...call, executable }),
    });
  assert.ok(capture);
  await writeFile(join(f.checkout, ".gitignore"), "*\n");
  await writeFile(join(source, ".gitignore"), "*\n");
  await writeFile(join(f.admin, "info/exclude"), "*\n");
  assert.deepEqual(await readFile(join(f.admin, "index")), f.index);
  await rm(join(f.admin, "index")); // The classifier must still preserve the previously tracked path.
  const file = (path: string) => ({ path, directory: false });
  const dir = (path: string) => ({ path, directory: true });
  assert.deepEqual(await capture.classify([file("new.tmp"), file("tracked.tmp"), file("keep.tmp"), file("env.local"),
    file("source.ts"), dir("cache"), file("cache/nested"), dir("generated"), file("generated/output"), file("generated")]),
  new Set(["new.tmp", "env.local", "cache", "cache/nested", "generated", "generated/output"]));
  await assert.rejects(capture.classify([file("../outside")]), /Unsafe relative path/);
  await rename(join(f.directory, "tree"), join(f.directory, "replaced"));
  await mkdir(join(f.directory, "tree"), { mode: 0o700 });
  await assert.rejects(capture.classify([file("new.tmp")]), /identity changed/);
});

test("sealed capture rejects stale identities, nested staging and oversized rule files", async t => {
  const f = await ignoreFixture(t);
  const input = await f.input();
  await assert.rejects(captureGitIgnoreSnapshot({ ...input, expectedCheckoutMarker: "stale" }), /checkout changed/);
  await assert.rejects(captureGitIgnoreSnapshot({ ...input, sourceIdentity: input.directoryIdentity }), /identity changed/);
  await assert.rejects(captureGitIgnoreSnapshot({ ...input, directory: f.checkout }), /disjoint/);
  await writeFile(join(f.checkout, ".gitignore"), Buffer.alloc(1024 * 1024 + 1));
  await assert.rejects(captureGitIgnoreSnapshot(input));
});

const commit = "1".repeat(40);
const looseName = "2".repeat(38);

/** Pure scripted port: fixture files model Git outputs; no real Git process (including init) runs. */
function scriptedGit() {
  const calls: GitInvocation[] = [];
  const admins = new Map<string, string>();
  let fail: "init" | "fsck" | "add" | undefined;
  let addsBeforeFailure: number | undefined;
  let unexpectedCheckout = false;
  let outsidePointer: string | undefined;
  let invalidPointer = false;
  let executing = 0; let maximumConcurrent = 0;
  const process: GitProcess = { async run(call) {
    calls.push(structuredClone(call));
    executing++; maximumConcurrent = Math.max(maximumConcurrent, executing);
    try {
      const empty = join(call.cwd, "empty");
      const prefix = ["--no-pager", "--no-replace-objects", ...[
        `core.hooksPath=${empty}`, "core.fsmonitor=false", "core.untrackedCache=false", "credential.helper=", "core.askPass=",
        "protocol.allow=never", "protocol.file.allow=never", "submodule.recurse=false", "fetch.recurseSubmodules=false", "gc.auto=0", "maintenance.auto=false",
      ].flatMap((entry) => ["-c", entry])];
      assert.deepEqual(call.args.slice(0, prefix.length), prefix);
      assert.equal(call.executable, "/usr/bin/git");
      assert.equal(call.timeoutMs, 30000); assert.equal(call.maxOutputBytes, 1024 * 1024);
      const args = call.args.slice(prefix.length);
      assert.ok(!Object.values(call.env).some((value) => value.includes("HOST-MALICIOUS")));
      assert.deepEqual(call.env, { PATH: "/usr/bin:/bin", HOME: join(call.cwd, "home"), XDG_CONFIG_HOME: join(call.cwd, "home"), TMPDIR: join(call.cwd, "tmp"), LC_ALL: "C",
        GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_SYSTEM: "/dev/null", GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_COUNT: "0", GIT_ATTR_NOSYSTEM: "1",
        GIT_TERMINAL_PROMPT: "0", GIT_PROTOCOL_FROM_USER: "0", GIT_ALLOW_PROTOCOL: "", GIT_OPTIONAL_LOCKS: "0", GIT_NO_REPLACE_OBJECTS: "1", GIT_NO_LAZY_FETCH: "1" });
      if (args[0] === "init") {
        const repository = args.at(-1)!;
        assert.deepEqual(args, ["init", "--bare", "--initial-branch=harness", "--object-format=sha1", `--template=${empty}`, repository]);
        assert.equal(dirname(repository), join(call.cwd, "repositories"));
        if (fail === "init") return { exitCode: 1, stdout: "", stderr: "scripted init failure" };
        await mkdir(join(repository, "objects"), { recursive: true, mode: 0o700 });
        await writeFile(join(repository, "config"), "[core]\n\tbare = true\n", { mode: 0o600 });
      } else {
        const repository = args[0]!.slice("--git-dir=".length);
        assert.equal(args[0], `--git-dir=${repository}`);
        assert.equal(dirname(repository), join(call.cwd, "repositories"));
        if (args[1] === "cat-file") assert.deepEqual(args, [`--git-dir=${repository}`, "cat-file", "-e", `${commit}^{commit}`]);
        else if (args[1] === "fsck") {
          assert.deepEqual(args, [`--git-dir=${repository}`, "fsck", "--no-reflogs", "--no-dangling", commit]);
          assert.equal(await readFile(join(repository, "objects/22", looseName), "utf8"), "inert mock object bytes");
          if (fail === "fsck") return { exitCode: 1, stdout: "", stderr: "scripted missing/corrupt object" };
        } else if (args[1] === "worktree" && args[2] === "add") {
          const stage = args.at(-2)!;
          assert.deepEqual(args, [`--git-dir=${repository}`, "worktree", "add", "--detach", "--no-checkout", "--lock", "--reason", "pi-config broker-managed", "--", stage, commit]);
          if (fail === "add") return { exitCode: 128, stdout: "", stderr: "scripted registration failure" };
          if (addsBeforeFailure !== undefined && addsBeforeFailure-- <= 0) return { exitCode: 128, stdout: "", stderr: "scripted later-root registration failure" };
          const admin = join(repository, "worktrees", `mock-${admins.size + 1}${invalidPointer ? "�" : ""}`);
          admins.set(stage, admin);
          await mkdir(admin, { recursive: true, mode: 0o700 });
          await writeFile(join(admin, "HEAD"), `${commit}\n`, { mode: 0o600 });
          await writeFile(join(admin, "commondir"), "../..\n", { mode: 0o600 });
          await writeFile(join(admin, "gitdir"), `${stage}/.git\n`, { mode: 0o600 });
          await writeFile(join(admin, "locked"), "pi-config broker-managed\n", { mode: 0o600 });
          if (invalidPointer) {
            const replacement = Buffer.from("�");
            const adminBytes = Buffer.from(admin);
            const marker = adminBytes.indexOf(replacement);
            assert.notEqual(marker, -1);
            await writeFile(join(stage, ".git"), Buffer.concat([Buffer.from("gitdir: "), adminBytes.subarray(0, marker), Buffer.from([0xff]), adminBytes.subarray(marker + replacement.length), Buffer.from("\n")]), { mode: 0o600 });
          } else await writeFile(join(stage, ".git"), `gitdir: ${outsidePointer ?? admin}\n`, { mode: 0o600 });
          if (unexpectedCheckout) await writeFile(join(stage, "FROM-HEAD.txt"), "must not be mounted");
        } else if (args[1] === "worktree" && args[2] === "unlock") {
          const stage = args.at(-1)!;
          assert.deepEqual(args, [`--git-dir=${repository}`, "worktree", "unlock", "--", stage]);
          assert.equal(await readFile(join(stage, ".git"), "utf8"), `gitdir: ${admins.get(stage)}\n`);
          await rm(join(admins.get(stage)!, "locked"));
        } else if (args[1] === "worktree" && args[2] === "remove") {
          const stage = args.at(-1)!;
          assert.deepEqual(args, [`--git-dir=${repository}`, "worktree", "remove", "--force", "--", stage]);
          await rm(stage, { recursive: true }); await rm(admins.get(stage)!, { recursive: true });
        } else assert.fail(`Unexpected Git command: ${JSON.stringify(args)}`);
      }
      return { exitCode: 0, stdout: "", stderr: "" };
    } finally { executing--; }
  } };
  return { process, calls, admins, get maximumConcurrent() { return maximumConcurrent; }, fail(command: typeof fail) { fail = command; }, failAddAfter(count: number | undefined) { addsBeforeFailure = count; }, checkoutUnexpectedly() { unexpectedCheckout = true; }, pointOutside(path: string) { outsidePointer = path; }, invalidatePointer() { invalidPointer = true; } };
}

async function fixture(t: TestContext, mode: "commit" | "unborn" = "commit", options: { sparseLiveRoots?: boolean; maxGitObjectBytes?: number; maxGitObjectFiles?: number } = {}) {
  const script = scriptedGit();
  const f = await workspaceFixture(t, { "dirty.txt": "actual dirty disk, not HEAD\n", "untracked.ts": "export const value = 1;\n", ".env": "SECRET" }, { gitProcess: script.process, ...options });
  const metadata = join(f.project, "mock-source-metadata");
  await mkdir(join(metadata, "objects/22"), { recursive: true, mode: 0o700 });
  await mkdir(join(metadata, "refs/heads"), { recursive: true, mode: 0o700 });
  await writeFile(join(metadata, "HEAD"), "ref: refs/heads/main\n", { mode: 0o600 });
  if (mode === "commit") await writeFile(join(metadata, "refs/heads/main"), `${commit}\n`, { mode: 0o600 });
  await writeFile(join(metadata, "objects/22", looseName), "inert mock object bytes", { mode: 0o600 });
  await writeFile(join(metadata, "index"), "USER INDEX SENTINEL", { mode: 0o600 });
  await writeFile(join(metadata, "config"), "[include]\npath = HOST-MALICIOUS\n[core]\nhooksPath = HOST-MALICIOUS\n[remote \"origin\"]\nurl = HOST-MALICIOUS\n", { mode: 0o600 });
  await writeFile(join(f.source, ".git"), `gitdir: ${metadata}\n`, { mode: 0o600 });
  const index = await stat(join(metadata, "index"), { bigint: true });
  const unchangedIndex = async () => {
    const next = await stat(join(metadata, "index"), { bigint: true });
    assert.equal(await readFile(join(metadata, "index"), "utf8"), "USER INDEX SENTINEL");
    assert.equal(next.ino, index.ino); assert.equal(next.mtimeNs, index.mtimeNs); assert.equal(next.ctimeNs, index.ctimeNs);
  };
  return { ...f, script, metadata, unchangedIndex };
}

test("built-in Git: exact trusted commands, private detached no-checkout registration and dirty/untracked disk seeding", async (t) => {
  const f = await fixture(t);
  const original = process.env.GIT_CONFIG_GLOBAL; process.env.GIT_CONFIG_GLOBAL = "HOST-MALICIOUS";
  t.after(() => { if (original === undefined) delete process.env.GIT_CONFIG_GLOBAL; else process.env.GIT_CONFIG_GLOBAL = original; });
  const native = nativeSafety(); const inspect = native.inspect; const source = native.pin(f.metadata); const ino = source.ino; native.close(source.fd);
  t.mock.method(native, "inspect", (fd: number, leaf: string, body: boolean, maximum: number) => {
    if (body && leaf === "config" && String(fstatSync(fd).ino) === ino) assert.fail("Source config must never be read, including include/hook/credential configuration");
    return inspect(fd, leaf, body, maximum);
  });
  const copy = await f.create(); assert.equal(copy.kind, "git");
  assert.equal(f.script.calls.length, 4);
  assert.ok(f.script.calls.every((call) => !JSON.stringify(call).includes(f.metadata)), "Git only receives the sanitized private repository, never the user's Git metadata");
  const registrations = await f.backend.git!.listRegistrations(copy.id); assert.equal(registrations.length, 1);
  const registration = registrations[0]!;
  assert.equal(registration.status, "ready"); assert.equal(registration.commit, commit);
  assert.ok(registration.worktreeGitDirectory!.startsWith(`${registration.repositoryDirectory}/worktrees/`));
  await assert.rejects(stat(join(copy.roots[0]!.stagedDirectory, ".git")), { code: "ENOENT" });
  assert.equal(await readFile(join(f.backend.privateDirectory, "git/registrations", registration.id, "git-pointer"), "utf8"), `gitdir: ${registration.worktreeGitDirectory}\n`);
  assert.deepEqual((await f.backend.workspace.listReadableFiles("root", copy.id)).map((entry) => entry.file.path), ["dirty.txt", "untracked.ts"]);
  assert.equal((await f.backend.workspace.readAllowedFile("root", file("dirty.txt"), { maxBytes: 100 })).text, "actual dirty disk, not HEAD\n");
  const scope = await f.backend.workspace.commandScope("root", policy());
  assert.equal(scope.mounts[0]!.hostPath, copy.roots[0]!.stagedDirectory);
  assert.ok(scope.mounts.every((mount) => !mount.hostPath.startsWith(registration.repositoryDirectory)));
  await staged(f.backend, "dirty.txt", "published dirty edit\n"); await f.backend.publish(await wholePlan(f.backend));
  assert.equal(f.script.calls.length, 4, "file tools/publishing do not run Git commands");
  await f.unchangedIndex();
});

test("built-in Git: ordinary folders and unborn HEAD use the directory adapter without any Git invocation", async (t) => {
  const plainScript = scriptedGit(); const plain = await workspaceFixture(t, { "a.txt": "disk" }, { gitProcess: plainScript.process });
  assert.equal((await plain.create()).kind, "directory"); assert.equal(plainScript.calls.length, 0);
  const unborn = await fixture(t, "unborn"); const copy = await unborn.create();
  assert.equal(copy.kind, "directory"); assert.equal(unborn.script.calls.length, 0);
  assert.deepEqual(await unborn.backend.git!.listRegistrations(), []);
  await unborn.unchangedIndex();
});

test("built-in Git: child worktrees inherit private lineage and publish only into parent staging", async (t) => {
  const f = await fixture(t); const parent = await f.create();
  const base = await f.backend.workspace.snapshotPermittedState("root");
  const child = await f.backend.workspace.createChildCopy("child", base, policy("child"));
  assert.equal(child.kind, "git"); assert.equal(child.roots[0]!.publishDirectory, parent.roots[0]!.stagedDirectory);
  const registrations = await f.backend.git!.listRegistrations(); assert.equal(registrations.length, 2);
  const root = registrations.find((entry) => entry.copyId === parent.id)!; const sub = registrations.find((entry) => entry.copyId === child.id)!;
  assert.equal(sub.parentRegistrationId, root.id); assert.equal(sub.repositoryDirectory, root.repositoryDirectory);
  assert.equal(f.script.calls.length, 5, "child requires only another detached worktree, no user-repository discovery or index access");
  await assert.rejects(stat(join(child.roots[0]!.stagedDirectory, ".git")), { code: "ENOENT" });
  await staged(f.backend, "dirty.txt", "child bytes\n", "child");
  await f.backend.publish(await wholePlan(f.backend, "child", "child-merge"));
  assert.equal((await f.backend.workspace.readAllowedFile("root", file("dirty.txt"), { maxBytes: 100 })).text, "child bytes\n");
  assert.equal(await readFile(join(f.source, "dirty.txt"), "utf8"), "actual dirty disk, not HEAD\n");
  await f.unchangedIndex();
});

test("built-in Git: durable registrations reopen without Git side effects and fail closed if a pointer reappears in a stage", async (t) => {
  const f = await fixture(t); const copy = await f.create(); const before = f.script.calls.length;
  const reopened = await f.open();
  assert.equal((await reopened.workspace.currentWorkingCopy("root")).kind, "git");
  assert.equal((await reopened.git!.listRegistrations(copy.id))[0]!.status, "ready");
  assert.equal(f.script.calls.length, before);
  await writeFile(join(copy.roots[0]!.stagedDirectory, ".git"), "gitdir: forbidden\n");
  await assert.rejects(reopened.workspace.currentWorkingCopy("root"), /forbidden Git registration metadata/);
  await assert.rejects(reopened.workspace.commandScope("root", policy()), /forbidden Git registration metadata/);
  await f.unchangedIndex();
});

for (const point of ["init", "fsck", "add"] as const) {
  test(`built-in Git: ${point} failure retains durable recovery state, never silently falls back or exposes a partial copy`, async (t) => {
    const f = await fixture(t); f.script.fail(point);
    await assert.rejects(f.create(), /Detached Git setup failed/);
    await assert.rejects(f.backend.workspace.currentWorkingCopy("root"), /does not own/);
    const registrations = await f.backend.git!.listRegistrations(); assert.equal(registrations.length, 1);
    assert.equal(registrations[0]!.status, "recovery-required"); assert.equal(registrations[0]!.commit, commit);
    const reopened = await f.open(); const count = f.script.calls.length;
    await assert.rejects(reopened.git!.validate(registrations[0]!.id), /not ready/);
    assert.equal(f.script.calls.length, count, "restart never repeats an uncertain Git mutation");
    await f.unchangedIndex();
  });
}

test("built-in Git: unexpected checkout data and escaped administrative pointers fail before worker exposure", async (t) => {
  const checkout = await fixture(t); checkout.script.checkoutUnexpectedly();
  await assert.rejects(checkout.create(), /Detached Git setup failed/);
  assert.equal((await checkout.backend.git!.listRegistrations())[0]!.status, "recovery-required");
  const outside = await fixture(t); outside.script.pointOutside(outside.metadata);
  await assert.rejects(outside.create(), /Detached Git setup failed/);
  assert.equal((await outside.backend.git!.listRegistrations())[0]!.status, "recovery-required");
  await checkout.unchangedIndex(); await outside.unchangedIndex();
});

for (const unsafe of ["symlink-marker", "alternates", "promisor", "corrupt-head"] as const) {
  test(`built-in Git: ${unsafe} cannot import unsafe source metadata or degrade into a plain copy`, async (t) => {
    const f = await fixture(t);
    if (unsafe === "symlink-marker") { await rm(join(f.source, ".git")); await symlink(join(f.metadata, "HEAD"), join(f.source, ".git")); }
    if (unsafe === "alternates") { await mkdir(join(f.metadata, "objects/info")); await writeFile(join(f.metadata, "objects/info/alternates"), "/HOST-MALICIOUS\n"); }
    if (unsafe === "promisor") { await mkdir(join(f.metadata, "objects/pack")); await writeFile(join(f.metadata, "objects/pack/pack.promisor"), ""); }
    if (unsafe === "corrupt-head") await writeFile(join(f.metadata, "HEAD"), "not a commit or reference\n");
    await assert.rejects(f.create(), /Git|Detached/);
    await assert.rejects(f.backend.workspace.currentWorkingCopy("root"), /does not own/);
    assert.ok(f.script.calls.every((call) => !call.args.includes("worktree")));
    await f.unchangedIndex();
  });
}

test("built-in Git: directory marker and packed refs are read without executing against original Git metadata", async (t) => {
  const f = await fixture(t); await rm(join(f.source, ".git")); await rename(f.metadata, join(f.source, ".git"));
  const metadata = join(f.source, ".git"); await rm(join(metadata, "refs/heads/main"));
  await writeFile(join(metadata, "packed-refs"), `# pack-refs with: peeled fully-peeled sorted\n${commit} refs/heads/main\n${commit} refs/tags/v1\n^${commit}\n`);
  assert.equal((await f.create()).kind, "git");
  assert.ok(f.script.calls.every((call) => !JSON.stringify(call).includes(metadata)));
  assert.equal(await readFile(join(metadata, "index"), "utf8"), "USER INDEX SENTINEL");
});

test("sparse default root resolves exact checkout metadata without reading oversized unrelated packed refs", async (t) => {
  const f = await fixture(t, "commit", { sparseLiveRoots: true });
  await rm(join(f.source, ".git")); await rename(f.metadata, join(f.source, ".git"));
  const metadata = join(f.source, ".git");
  await writeFile(join(metadata, "packed-refs"), Buffer.alloc(5 * 1024 * 1024, 0x78));
  const root = await f.backend.workspace.createRootCopy("root", [
    { id: "main", workspaceId: "workspace", publishDirectory: f.source, publishTargetId: "user-files" },
  ], policy("root"), "live");
  assert.equal(root.liveBacking, "sparse-v1");
  assert.equal((await stat(join(metadata, "packed-refs"))).size, 5 * 1024 * 1024);
  assert.equal(f.script.calls.length, 0, "default sparse root discovery must not import Git objects");
});

test("Git discovery ignores oversized packed refs for detached HEAD and rejects malformed/duplicate records when required", async (t) => {
  const f = await fixture(t);
  await rm(join(f.source, ".git")); await rename(f.metadata, join(f.source, ".git"));
  const metadata = join(f.source, ".git");
  await writeFile(join(metadata, "HEAD"), `${commit}\n`);
  await writeFile(join(metadata, "packed-refs"), Buffer.alloc(5 * 1024 * 1024, 0x78));
  assert.match(await checkoutMarker(f.project, f.source), /^[a-f0-9]{64}$/u);

  await writeFile(join(metadata, "HEAD"), "ref: refs/heads/main\n");
  await rm(join(metadata, "refs/heads/main"), { force: true });
  await writeFile(join(metadata, "packed-refs"), `${commit} refs/heads/main\n${commit} refs/heads/main\n`);
  await assert.rejects(checkoutMarker(f.project, f.source), /Duplicate packed Git reference/);
  await writeFile(join(metadata, "packed-refs"), "broken packed refs\n");
  await assert.rejects(checkoutMarker(f.project, f.source), /Malformed Git packed-refs/);
  await writeFile(join(metadata, "packed-refs"), `${commit} refs/heads/main`);
  await assert.rejects(checkoutMarker(f.project, f.source), /Malformed Git packed-refs/);
  await writeFile(join(metadata, "packed-refs"), `# pack-refs with: peeled fully-peeled sorted \n${commit} refs/heads/main\n^${commit}\n`);
  assert.match(await checkoutMarker(f.project, f.source), /^[a-f0-9]{64}$/u, "peeled records may follow non-tag refs");
});

test("Git loose-ref directories fall back only at the exact leaf and shared worktree refs use commondir", async t => {
  const leaf = await fixture(t);
  await rm(join(leaf.source, ".git")); await rename(leaf.metadata, join(leaf.source, ".git"));
  const metadata = join(leaf.source, ".git");
  await rm(join(metadata, "refs/heads/main"));
  await mkdir(join(metadata, "refs/heads/main"));
  await writeFile(join(metadata, "packed-refs"), `${commit} refs/heads/main\n`);
  assert.equal((await leaf.create()).kind, "git");
  assert.equal((await leaf.backend.git!.listRegistrations())[0]!.commit, commit);
  await rm(join(metadata, "refs/heads"), { recursive: true });
  await symlink(join(leaf.project, "outside"), join(metadata, "refs/heads"));
  await assert.rejects(checkoutMarker(leaf.project, leaf.source));

  const linked = await fixture(t);
  const common = join(linked.source, "shared-metadata");
  await mkdir(join(common, "objects/22"), { recursive: true });
  await mkdir(join(common, "refs/heads"), { recursive: true });
  await writeFile(join(common, "objects/22", looseName), "inert mock object bytes");
  await writeFile(join(common, "refs/heads/main"), `${commit}\n`);
  const admin = join(linked.source, "admin-worktree-metadata");
  await mkdir(admin, { recursive: true });
  await writeFile(join(admin, "commondir"), "../shared-metadata\n");
  await writeFile(join(admin, "HEAD"), "ref: refs/heads/main\n");
  await mkdir(join(admin, "refs/heads"), { recursive: true });
  await writeFile(join(admin, "refs/heads/main"), "not a valid object id\\n");
  await writeFile(join(linked.source, ".git"), `gitdir: ${admin}\n`);
  assert.equal((await linked.create()).kind, "git");
  assert.equal((await linked.backend.git!.listRegistrations())[0]!.commit, commit);
});

test("created worktree pointer metadata rejects invalid UTF-8 before recording or moving it", async t => {
  const f = await fixture(t); f.script.invalidatePointer();
  await assert.rejects(f.create(), /Detached Git setup failed/);
  const registration = (await f.backend.git!.listRegistrations())[0]!;
  assert.equal(registration.worktreeGitDirectory, undefined);
  assert.equal((await readdir(registration.stagedDirectory)).includes(".git"), true);
});

test("Git packed-refs produced by pack-refs --all resolves refs with plus signs", async t => {
  const f = await fixture(t);
  await rm(join(f.source, ".git"));
  const git = (args: string[]) => execFileSync("git", args, { cwd: f.source, stdio: "ignore" });
  git(["init", "-q"]);
  git(["config", "user.name", "Test"]); git(["config", "user.email", "test@example.invalid"]);
  await writeFile(join(f.source, "tracked.txt"), "content\n");
  git(["add", "tracked.txt"]); git(["commit", "-qm", "initial"]);
  git(["branch", "release+test"]); git(["checkout", "-q", "release+test"]);
  git(["branch", "release./test"]);
  git(["branch", `refs-${String.fromCodePoint(0xe000)}`]);
  git(["branch", `refs-${String.fromCodePoint(0x10000)}`]);
  git(["tag", "-a", "annotated", "-m", "annotated"]);
  git(["pack-refs", "--all", "--prune"]);
  assert.match(await checkoutMarker(f.project, f.source), /^[a-f0-9]{64}$/u);
  assert.match(await readFile(join(f.source, ".git/packed-refs"), "utf8"), /# pack-refs with:.* $/mu);
});

test("Git HEAD does not trim Unicode whitespace into a different loose or packed ref", async t => {
  const loose = await fixture(t);
  await rm(join(loose.source, ".git")); await rename(loose.metadata, join(loose.source, ".git"));
  const looseMetadata = join(loose.source, ".git");
  await writeFile(join(looseMetadata, "HEAD"), "ref: refs/heads/main\u00a0\n");
  assert.equal((await loose.create()).kind, "directory");

  const packed = await fixture(t);
  await rm(join(packed.source, ".git")); await rename(packed.metadata, join(packed.source, ".git"));
  const packedMetadata = join(packed.source, ".git");
  await rm(join(packedMetadata, "refs/heads/main"));
  await writeFile(join(packedMetadata, "HEAD"), "ref: refs/heads/main\u00a0\n");
  await writeFile(join(packedMetadata, "packed-refs"), `${commit} refs/heads/main\n`);
  assert.equal((await packed.create()).kind, "directory");
});

test("Git discovery rejects invalid UTF-8 in required HEAD, loose refs, and packed refs", async t => {
  const head = await fixture(t);
  await rm(join(head.source, ".git")); await rename(head.metadata, join(head.source, ".git"));
  const headMetadata = join(head.source, ".git");
  await writeFile(join(headMetadata, "HEAD"), Buffer.from([0x72, 0x65, 0x66, 0x3a, 0x20, 0xff, 0x0a]));
  await assert.rejects(checkoutMarker(head.project, head.source), /Git metadata is not valid UTF-8/);

  const loose = await fixture(t);
  await rm(join(loose.source, ".git")); await rename(loose.metadata, join(loose.source, ".git"));
  const looseMetadata = join(loose.source, ".git");
  await writeFile(join(looseMetadata, "refs/heads/main"), Buffer.from([0x31, 0x31, 0xff, 0x0a]));
  await assert.rejects(checkoutMarker(loose.project, loose.source), /Git metadata is not valid UTF-8/);

  const packed = await fixture(t);
  await rm(join(packed.source, ".git")); await rename(packed.metadata, join(packed.source, ".git"));
  const packedMetadata = join(packed.source, ".git");
  const replacementRef = "refs/heads/name�";
  await writeFile(join(packedMetadata, "HEAD"), `ref: ${replacementRef}\n`);
  await rm(join(packedMetadata, "refs/heads/main"));
  await writeFile(join(packedMetadata, "packed-refs"), Buffer.concat([
    Buffer.from(`${commit} refs/heads/name`), Buffer.from([0xff]), Buffer.from("\n"),
  ]));
  await assert.rejects(checkoutMarker(packed.project, packed.source), /Git metadata is not valid UTF-8/);
});

test("Git ref names reject a trailing dot only at the end of the full ref", async t => {
  const f = await fixture(t);
  await rm(join(f.source, ".git")); await rename(f.metadata, join(f.source, ".git"));
  const metadata = join(f.source, ".git");
  await writeFile(join(metadata, "HEAD"), "ref: refs/heads/release./test\n");
  await rm(join(metadata, "refs/heads/main"));
  await writeFile(join(metadata, "packed-refs"), `${commit} refs/heads/release./test\n`);
  assert.match(await checkoutMarker(f.project, f.source), /^[a-f0-9]{64}$/u);
  await writeFile(join(metadata, "HEAD"), "ref: refs/heads/release/test.\n");
  await assert.rejects(checkoutMarker(f.project, f.source), /Malformed Git HEAD\/reference/);
});

test("checkout-marker discovery rejects unsafe index directories and links", async (t) => {
  const f = await fixture(t);
  await rm(join(f.source, ".git")); await rename(f.metadata, join(f.source, ".git"));
  const metadata = join(f.source, ".git");
  await rm(join(metadata, "index")); await mkdir(join(metadata, "index"));
  await assert.rejects(checkoutMarker(f.project, f.source), /index must not be a directory, link, or special file/);
  await rm(join(metadata, "index"), { recursive: true }); await symlink(join(metadata, "HEAD"), join(metadata, "index"));
  await assert.rejects(checkoutMarker(f.project, f.source), /index must not be a directory, link, or special file/);
});

test("Git discovery reports when a required packed-refs file exceeds its read bound", async (t) => {
  const f = await fixture(t);
  await rm(join(f.source, ".git")); await rename(f.metadata, join(f.source, ".git"));
  const metadata = join(f.source, ".git");
  await rm(join(metadata, "refs/heads/main"));
  await writeFile(join(metadata, "packed-refs"), Buffer.alloc(1024 * 1024 + 1, 0x78));
  await assert.rejects(checkoutMarker(f.project, f.source), /Git packed-refs exceeds the 1048576-byte read limit/);
});

test("built-in Git: approved subdirectory roots discover only ancestors within the project boundary", async (t) => {
  const f = await fixture(t);
  await mkdir(join(f.source, "subtree")); await writeFile(join(f.source, "subtree/allowed.txt"), "subtree disk bytes\n");
  const copy = await f.backend.workspace.createRootCopy("nested", [{ id: "main", workspaceId: "workspace", publishDirectory: join(f.source, "subtree"), publishTargetId: "nested-source" }], policy("nested"));
  assert.equal(copy.kind, "git");
  assert.deepEqual((await f.backend.workspace.listReadableFiles("nested", copy.id)).map((entry) => entry.file.path), ["allowed.txt"]);
  assert.equal(f.script.calls.length, 4);
  await f.unchangedIndex();
});

test("built-in Git: explicit quiescent GC alone restores the pointer and removes its locked private worktree", async (t) => {
  const f = await fixture(t); const copy = await f.create(); const registration = (await f.backend.git!.listRegistrations(copy.id))[0]!;
  const count = f.script.calls.length;
  await assert.rejects(f.backend.git!.cleanup(registration.id, { discardDraft: true, assertQuiescent: async () => { throw new Error("still mounted"); } }), /still mounted/);
  assert.equal(f.script.calls.length, count);
  await assert.rejects(stat(join(registration.stagedDirectory, ".git")), { code: "ENOENT" });
  let checked = false;
  await f.backend.git!.cleanup(registration.id, { discardDraft: true, assertQuiescent: async (entry) => { checked = true; assert.equal(entry.status, "ready"); } });
  assert.ok(checked); assert.equal((await f.backend.git!.listRegistrations(copy.id))[0]!.status, "removed");
  await assert.rejects(stat(registration.stagedDirectory), { code: "ENOENT" });
  await assert.rejects(f.backend.workspace.currentWorkingCopy("root"), /not ready/);
  await f.unchangedIndex();
});

test("built-in Git: an uncertain child setup blocks further shared-repository mutations and GC after reopen", async (t) => {
  const f = await fixture(t); const parent = await f.create(); const base = await f.backend.workspace.snapshotPermittedState("root");
  f.script.fail("add");
  await assert.rejects(f.backend.workspace.createChildCopy("failed", base, policy("failed")), /Detached Git setup failed/);
  f.script.fail(undefined);
  const reopened = await f.open(); const count = f.script.calls.length;
  const uncertain = (await reopened.git!.listRegistrations()).find(entry => entry.copyId !== parent.id)!;
  assert.equal(uncertain.status, "recovery-required");
  await reopened.workspace.discardUnregisteredChildCopy!("failed", { parentCopyId: parent.id });
  assert.ok((await stat(uncertain.stagedDirectory)).isDirectory());
  const legacy = await createWorkspaceServices({ ...f.options, gitAdapter: { prepare: async () => assert.fail("rollback must not call Git") } });
  try {
    await legacy.workspace.discardUnregisteredChildCopy!("failed", uncertain.copyId);
    assert.ok((await stat(uncertain.stagedDirectory)).isDirectory(), "an adapter without registration inspection must not reclaim uncertain Git");
  } finally { await legacy.close(); }
  await assert.rejects(reopened.workspace.createChildCopy("next", base, policy("next")), /incomplete registration/);
  const registration = (await reopened.git!.listRegistrations(parent.id))[0]!;
  await assert.rejects(reopened.git!.cleanup(registration.id, { discardDraft: true, assertQuiescent: async () => {} }), /incomplete registration/);
  assert.equal(f.script.calls.length, count);
  assert.equal((await reopened.workspace.currentWorkingCopy("root")).id, parent.id, "parent file access does not execute Git or expose incomplete child metadata");
});

test("built-in Git: sibling registration mutations use the same broker lock", async (t) => {
  const f = await fixture(t); await f.create(); const base = await f.backend.workspace.snapshotPermittedState("root");
  await Promise.all(["first", "second"].map((id) => f.backend.workspace.createChildCopy(id, base, policy(id))));
  assert.equal(f.script.maximumConcurrent, 1);
  assert.equal((await f.backend.git!.listRegistrations()).length, 3);
});

test("worktree isolation: strict detached Git succeeds for an existing repository and leaves user metadata untouched", async (t) => {
  const f = await fixture(t); await f.create();
  const base = await f.backend.workspace.snapshotPermittedState("root");
  const calls = f.script.calls.length;
  const child = await f.backend.workspace.createChildCopy("child", base, policy("child"), { requireDetachedGit: true });
  assert.equal(child.kind, "git");
  assert.equal(f.script.calls.length, calls + 1, "only one private detached worktree add, no checkout or commit");
  assert.ok(f.script.calls.every((call) => !JSON.stringify(call).includes(f.metadata)));
  await f.unchangedIndex();
});

for (const mode of ["inherited", "sparse"] as const) {
  test(`strict ${mode} Git abort after durable intent but before process dispatch removes the untouched registration`, { timeout: 15000 }, async t => {
    const f = await fixture(t, "commit", { sparseLiveRoots: mode === "sparse" });
    if (mode === "sparse") {
      await rm(join(f.source, ".git"));
      await rename(f.metadata, join(f.source, ".git"));
    }
    const parent = mode === "inherited" ? await f.create() : await f.backend.workspace.createRootCopy("root", [
      { id: "main", workspaceId: "workspace", publishDirectory: f.source, publishTargetId: "user-files" },
    ], policy("root"), "live");
    const base = await f.backend.workspace.snapshotPermittedState("root");
    const copies = dirname(dirname(parent.roots[0]!.stagedDirectory));
    const [beforeStages, beforeRegistrations] = await Promise.all([readdir(copies), f.backend.git!.listRegistrations()]);
    const beforeCalls = f.script.calls.length;
    const controller = new AbortController(), reason = new Error("cancel before Git dispatch");
    const native = nativeSafety(), mutate = native.mutate;
    const replacement = t.mock.method(native, "mutate", (...args: Parameters<typeof mutate>) => {
      mutate(...args);
      if (args[3] === "git.json" && !controller.signal.aborted) controller.abort(reason);
    });
    await assert.rejects(f.backend.workspace.createChildCopy("aborted", base, policy("aborted"), { requireDetachedGit: true, signal: controller.signal }), error => error === reason);
    replacement.mock.restore();
    assert.equal(f.script.calls.length, beforeCalls, "the process port was never called");
    assert.deepEqual(await f.backend.git!.listRegistrations(), beforeRegistrations);
    assert.deepEqual(await readdir(copies), beforeStages);
    await assert.rejects(f.backend.workspace.currentWorkingCopy("aborted"), /does not own/);
    const reopened = await f.open();
    const next = await reopened.workspace.createChildCopy("next", base, policy("next"), { requireDetachedGit: true });
    const [registration] = await reopened.git!.listRegistrations(next.id);
    assert.equal(registration?.status, "ready");
    if (mode === "inherited") assert.equal(registration!.repositoryDirectory, beforeRegistrations[0]!.repositoryDirectory);
  });
}

test("worktree isolation: checkout commit/marker swap during object import is detected before readiness", { timeout: 30000 }, async t => {
  let source = "";
  let changed = false;
  const gitProcess: GitProcess = { async run(invocation) {
    const result = await execFileGitProcess.run(invocation);
    if (!changed && invocation.args.includes("init")) {
      changed = true;
      await writeFile(join(source, ".git", "HEAD"), `${"2".repeat(40)}\n`);
    }
    return result;
  } };
  const f = await workspaceFixture(t, { "tracked.txt": "committed\n" }, { sparseLiveRoots: true, gitProcess });
  source = f.source;
  execFileSync("/usr/bin/git", ["init", "-q"], { cwd: source });
  execFileSync("/usr/bin/git", ["-c", "user.name=Test", "-c", "user.email=test@example.invalid", "add", "."], { cwd: source });
  execFileSync("/usr/bin/git", ["-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "fixture"], { cwd: source });
  const parent = await f.backend.workspace.createRootCopy("root", [
    { id: "main", workspaceId: "workspace", publishDirectory: source, publishTargetId: "user-files" },
  ], policy("root"), "live");
  const base = await f.backend.workspace.snapshotPermittedState("root");
  const before = await f.backend.git!.listRegistrations();
  await assert.rejects(f.backend.workspace.createChildCopy("strict", base, policy("strict"), { requireDetachedGit: true }), /Detached Git setup failed/);
  assert.equal(changed, true);
  assert.ok((await f.backend.git!.listRegistrations()).some(record => !before.some(item => item.id === record.id) && record.status === "recovery-required"));
  assert.deepEqual(await readdir(parent.roots[0]!.stagedDirectory), []);
});

test("worktree isolation: bounded object import errors stay explicit and never fall back", async t => {
  const f = await fixture(t, "commit", { sparseLiveRoots: true, maxGitObjectBytes: 1 });
  await rm(join(f.source, ".git"));
  await rename(f.metadata, join(f.source, ".git"));
  const parent = await f.backend.workspace.createRootCopy("root", [
    { id: "main", workspaceId: "workspace", publishDirectory: f.source, publishTargetId: "user-files" },
  ], policy("root"), "live");
  const base = await f.backend.workspace.snapshotPermittedState("root");
  const before = await f.backend.git!.listRegistrations();
  await assert.rejects(f.backend.workspace.createChildCopy("strict", base, policy("strict"), { requireDetachedGit: true }), error => {
    assert.match(String(error), /byte limit/);
    assert.doesNotMatch(String(error), /HOST-MALICIOUS|mock-source-metadata/);
    return true;
  });
  assert.ok((await f.backend.git!.listRegistrations()).some(record => !before.some(item => item.id === record.id) && record.status === "recovery-required"));
  await assert.rejects(f.backend.workspace.currentWorkingCopy("strict"));
  assert.deepEqual(await readdir(parent.roots[0]!.stagedDirectory), []);
});

test("worktree isolation: real sparse-checkout commands preserve checkout metadata and create a private detached stage", { timeout: 30000 }, async t => {
  const f = await workspaceFixture(t, { "tracked.txt": "committed\n", "dirty.txt": "disk\n", "excluded/secret.txt": "not in sparse view\n" }, { sparseLiveRoots: true });
  const git = (args: string[]) => execFileSync("/usr/bin/git", args, { cwd: f.source, stdio: "pipe" });
  git(["init", "-q"]);
  git(["-c", "user.name=Test", "-c", "user.email=test@example.invalid", "add", "."]);
  git(["-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "fixture"]);
  git(["sparse-checkout", "init", "--no-cone"]);
  git(["sparse-checkout", "set", "/tracked.txt", "/dirty.txt"]);
  const metadata = join(f.source, ".git");
  const head = await readFile(join(metadata, "HEAD"));
  const index = await readFile(join(metadata, "index"));
  const indexStat = await stat(join(metadata, "index"), { bigint: true });
  const metadataNames = await readdir(metadata);
  const parent = await f.backend.workspace.createRootCopy("root", [
    { id: "main", workspaceId: "workspace", publishDirectory: f.source, publishTargetId: "user-files" },
  ], policy("root"), "live");
  assert.equal(parent.liveBacking, "sparse-v1");
  assert.deepEqual(await readdir(parent.roots[0]!.stagedDirectory), []);
  assert.deepEqual(await f.backend.git!.listRegistrations(), [], "startup must not import Git material");
  const base = await f.backend.workspace.snapshotPermittedState("root");
  const child = await f.backend.workspace.createChildCopy("strict", base, policy("strict"), { requireDetachedGit: true });
  assert.equal(child.kind, "git");
  assert.equal(await readFile(join(child.roots[0]!.stagedDirectory, "dirty.txt"), "utf8"), "disk\n");
  assert.equal(await readFile(join(child.roots[0]!.stagedDirectory, "tracked.txt"), "utf8"), "committed\n");
  await assert.rejects(readFile(join(child.roots[0]!.stagedDirectory, "excluded/secret.txt")), { code: "ENOENT" });
  assert.deepEqual(await readFile(join(metadata, "HEAD")), head);
  assert.deepEqual(await readFile(join(metadata, "index")), index);
  const afterIndex = await stat(join(metadata, "index"), { bigint: true });
  assert.equal(afterIndex.ino, indexStat.ino); assert.equal(afterIndex.mtimeNs, indexStat.mtimeNs); assert.equal(afterIndex.ctimeNs, indexStat.ctimeNs);
  assert.deepEqual(await readdir(metadata), metadataNames);
  const registration = (await f.backend.git!.listRegistrations(child.id))[0]!;
  assert.equal((await readFile(join(registration.worktreeGitDirectory!, "HEAD"), "utf8")).trim(), registration.commit);
  assert.ok(registration.worktreeGitDirectory);
});

test("strict sparse activation rechecks index binding inside the child persistence update", { timeout: 30000 }, async t => {
  let source = "";
  let changeIndex = false;
  const f = await workspaceFixture(t, { "tracked.txt": "committed\\n" }, { sparseLiveRoots: true, checkPermission: async check => {
    if (changeIndex && check.agentId === "strict" && check.area === "staged") {
      changeIndex = false;
      const path = join(source, ".git", "index");
      await writeFile(path, Buffer.concat([await readFile(path), Buffer.from([0])]));
    }
  } });
  source = f.source;
  execFileSync("/usr/bin/git", ["init", "-q"], { cwd: source });
  execFileSync("/usr/bin/git", ["-c", "user.name=Test", "-c", "user.email=test@example.invalid", "add", "."], { cwd: source });
  execFileSync("/usr/bin/git", ["-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "fixture"], { cwd: source });
  const parent = await f.backend.workspace.createRootCopy("root", [
    { id: "main", workspaceId: "workspace", publishDirectory: source, publishTargetId: "user-files" },
  ], policy("root"), "live");
  const base = await f.backend.workspace.snapshotPermittedState("root");
  changeIndex = true;
  await assert.rejects(f.backend.workspace.createChildCopy("strict", base, policy("strict"), { requireDetachedGit: true }), /Bound Git checkout identity changed/);
  assert.equal(changeIndex, false, "index mutation ran after strict worktree setup while the child was materialized");
  await assert.rejects(f.backend.workspace.currentWorkingCopy("strict"));
  assert.deepEqual(await readdir(parent.roots[0]!.stagedDirectory), []);
});

test("strict preflight abort stops supplied-base sparse capture before staging", { timeout: 30000 }, async t => {
  let armed = false, entered!: () => void, release!: () => void, gitCalls = 0;
  const enteredCapture = new Promise<void>(resolve => { entered = resolve; });
  const waiting = new Promise<void>(resolve => { release = resolve; });
  const captured: string[] = [];
  const f = await workspaceFixture(t, { "a.txt": "first\n", "b.txt": "second\n" }, { sparseLiveRoots: true,
    gitProcess: { run: invocation => { gitCalls++; return execFileGitProcess.run(invocation); } },
    async checkPermission(check) {
      if (!armed || check.agentId !== "root" || check.area !== "publish" || check.operation !== "read" || !check.file.path) return;
      captured.push(check.file.path);
      if (captured.length === 1) { entered(); await waiting; }
    },
  });
  execFileSync("/usr/bin/git", ["init", "-q"], { cwd: f.source });
  execFileSync("/usr/bin/git", ["-c", "user.name=Test", "-c", "user.email=test@example.invalid", "add", "."], { cwd: f.source });
  execFileSync("/usr/bin/git", ["-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "fixture"], { cwd: f.source });
  const parent = await f.backend.workspace.createRootCopy("root", [
    { id: "main", workspaceId: "workspace", publishDirectory: f.source, publishTargetId: "user-files" },
  ], policy("root"), "live");
  const base = await f.backend.workspace.snapshotPermittedState("root");
  armed = true;
  const controller = new AbortController();
  const creating = f.backend.workspace.createChildCopy("strict", base, policy("strict"), { requireDetachedGit: true, signal: controller.signal });
  await enteredCapture;
  controller.abort(new Error("cancel strict preflight capture"));
  release();
  await assert.rejects(creating, /cancel strict preflight capture/);
  assert.deepEqual(captured, ["a.txt"]);
  assert.equal(gitCalls, 0);
  await assert.rejects(f.backend.workspace.currentWorkingCopy("strict"));
  assert.deepEqual(await readdir(parent.roots[0]!.stagedDirectory), []);
});

test("strict sparse activation fences checkout and file edits made during cooperative verification", { timeout: 30000 }, async t => {
  for (const mutation of ["file", "index"] as const) {
    let source = "", holdFinalPolicy = false, finalFenceArmed = false, changed = false, entered!: () => void, release!: () => void;
    const reached = new Promise<void>(resolve => { entered = resolve; });
    const waiting = new Promise<void>(resolve => { release = resolve; });
    const files = Object.fromEntries([["a-tracked.txt", "before\\n"], ...Array.from({ length: 130 }, (_, i) => [`z-${String(i).padStart(3, "0")}.txt`, "fixture\\n"])]);
    const f = await workspaceFixture(t, files, { sparseLiveRoots: true,
      async policyResolver(agentId) {
        if (agentId === "strict" && holdFinalPolicy) { holdFinalPolicy = false; entered(); await waiting; finalFenceArmed = true; }
        return policy(agentId);
      },
      async checkPermission(check) { if (check.agentId === "strict" && check.area === "staged") holdFinalPolicy = true; },
    });
    source = f.source;
    execFileSync("/usr/bin/git", ["init", "-q"], { cwd: source });
    execFileSync("/usr/bin/git", ["-c", "user.name=Test", "-c", "user.email=test@example.invalid", "add", "."], { cwd: source });
    execFileSync("/usr/bin/git", ["-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "fixture"], { cwd: source });
    const parent = await f.backend.workspace.createRootCopy("root", [
      { id: "main", workspaceId: "workspace", publishDirectory: source, publishTargetId: "user-files" },
    ], policy("root"), "live");
    const base = await f.backend.workspace.snapshotPermittedState("root");
    const indexPath = join(source, ".git", "index"), originalIndex = await readFile(indexPath), originalHead = await readFile(join(source, ".git", "HEAD"));
    const originalYield = scheduler.yield.bind(scheduler);
    Object.defineProperty(scheduler, "yield", { configurable: true, value: async () => {
      await originalYield();
      if (finalFenceArmed && !changed) {
        changed = true;
        if (mutation === "file") await writeFile(join(source, "a-tracked.txt"), "changed-after-early-stamp\\n");
        else await writeFile(indexPath, Buffer.concat([originalIndex, Buffer.from([0])]));
      }
    } });
    try {
      const creating = f.backend.workspace.createChildCopy("strict", base, policy("strict"), { requireDetachedGit: true });
      await reached;
      release();
      await assert.rejects(creating, mutation === "file" ? /changed during child snapshot capture/ : /Bound Git checkout identity changed/);
      assert.equal(changed, true, "mutation occurs after an earlier cooperative stamp check");
      await assert.rejects(f.backend.workspace.currentWorkingCopy("strict"));
      assert.deepEqual(await readdir(parent.roots[0]!.stagedDirectory), []);
      await writeFile(indexPath, originalIndex);
      assert.deepEqual(await readFile(join(source, ".git", "HEAD")), originalHead);
      assert.deepEqual(await readFile(indexPath), originalIndex);
    } finally { Object.defineProperty(scheduler, "yield", { configurable: true, value: originalYield }); }
  }
});

test("worktree isolation: sparse checkout imports Git only for a snapshot-bound detached child", async (t) => {
  const f = await fixture(t, "commit", { sparseLiveRoots: true });
  // Sparse live roots require checkout metadata bound within the approved checkout.
  await rm(join(f.source, ".git"));
  await rename(f.metadata, join(f.source, ".git"));
  const metadata = join(f.source, ".git");
  const originalIndex = await readFile(join(metadata, "index"));
  const originalIndexStat = await stat(join(metadata, "index"), { bigint: true });
  const originalHead = await readFile(join(metadata, "HEAD"));
  const originalMetadata = await readdir(metadata);
  const parent = await f.backend.workspace.createRootCopy("root", [
    { id: "main", workspaceId: "workspace", publishDirectory: f.source, publishTargetId: "user-files" },
  ], policy("root"), "live");
  assert.equal(parent.liveBacking, "sparse-v1");
  assert.equal(f.script.calls.length, 0, "root startup must not import or walk Git objects");
  assert.deepEqual(await readdir(parent.roots[0]!.stagedDirectory), []);

  const base = await f.backend.workspace.snapshotPermittedState("root");
  const child = await f.backend.workspace.createChildCopy("child", base, policy("child"), { requireDetachedGit: true });
  assert.equal(child.kind, "git");
  assert.equal(child.roots[0]!.publishDirectory, parent.roots[0]!.stagedDirectory, "child writes remain isolated to the parent's private stage");
  assert.equal(await readFile(join(child.roots[0]!.stagedDirectory, "dirty.txt"), "utf8"), "actual dirty disk, not HEAD\n");
  const registration = (await f.backend.git!.listRegistrations(child.id))[0]!;
  assert.equal(registration.sourceDirectory, f.source, "the private adapter binds to the approved public root");
  assert.equal(registration.commit, commit);
  await assert.rejects(stat(join(child.roots[0]!.stagedDirectory, ".git")), { code: "ENOENT" });
  assert.deepEqual(await readFile(join(metadata, "index")), originalIndex);
  assert.deepEqual(await readFile(join(metadata, "HEAD")), originalHead);
  assert.deepEqual(await readdir(metadata), originalMetadata);
  const childBase = await f.backend.workspace.snapshotPermittedState("child");
  const grandchild = await f.backend.workspace.createChildCopy("grandchild", childBase, policy("grandchild"));
  assert.equal(grandchild.kind, "git");
  const grandchildRegistration = (await f.backend.git!.listRegistrations(grandchild.id))[0]!;
  assert.equal(grandchildRegistration.parentRegistrationId, registration.id, "sparse activation establishes normal private lineage for descendants");
  const afterIndexStat = await stat(join(metadata, "index"), { bigint: true });
  assert.equal(afterIndexStat.ino, originalIndexStat.ino);
  assert.equal(afterIndexStat.mtimeNs, originalIndexStat.mtimeNs);
  assert.equal(afterIndexStat.ctimeNs, originalIndexStat.ctimeNs);

  await writeFile(join(f.source, "dirty.txt"), "changed after snapshot\n");
  const callsBeforeStale = f.script.calls.length;
  const registrationsBeforeStale = await f.backend.git!.listRegistrations();
  const stagesBeforeStale = await readdir(join(f.project, ".private/workspace/copies"));
  await assert.rejects(f.backend.workspace.createChildCopy("stale", base, policy("stale"), { requireDetachedGit: true }), /changed since the requested strict child snapshot/);
  assert.equal(f.script.calls.length, callsBeforeStale);
  assert.deepEqual(await f.backend.git!.listRegistrations(), registrationsBeforeStale);
  assert.deepEqual(await readdir(join(f.project, ".private/workspace/copies")), stagesBeforeStale);
  await assert.rejects(f.backend.workspace.currentWorkingCopy("stale"));
});

test("strict checkout binding accepts an absent index and detects absent-to-file changes", async t => {
  const f = await fixture(t, "commit", { sparseLiveRoots: true });
  await rm(join(f.source, ".git")); await rename(f.metadata, join(f.source, ".git"));
  const metadata = join(f.source, ".git");
  await rm(join(metadata, "index"));
  const marker = await checkoutMarker(f.project, f.source);
  const native = nativeSafety(), source = native.pin(f.source);
  const identity = { dev: source.dev, ino: source.ino };
  native.close(source.fd);
  const binding = await bindGitCheckout(f.project, f.source, marker, identity);
  await writeFile(join(metadata, "index"), "created after absent-index binding");
  await assert.rejects(async () => assertSameGitCheckoutBinding(binding, await bindGitCheckout(f.project, f.source, marker, identity)), /Bound Git checkout identity changed/);
  assert.ok(binding.indexStamp);
});

test("strict two-root preflight rejects root-two alternates before any stage or Git operation", async t => {
  const f = await fixture(t, "commit", { sparseLiveRoots: true });
  await rm(join(f.source, ".git"));
  await rename(f.metadata, join(f.source, ".git"));
  const second = join(f.project, "second-root"), git = join(second, ".git");
  await mkdir(join(git, "objects/info"), { recursive: true });
  await mkdir(join(git, "refs/heads"), { recursive: true });
  await writeFile(join(git, "HEAD"), "ref: refs/heads/main\n");
  await writeFile(join(git, "refs/heads/main"), `${commit}\n`);
  await writeFile(join(git, "objects/info/alternates"), "/untrusted/alternate\n");
  await writeFile(join(second, "second.txt"), "second root\n");
  const parent = await f.backend.workspace.createRootCopy("root", [
    { id: "main", workspaceId: "workspace", publishDirectory: f.source, publishTargetId: "main" },
    { id: "extra", workspaceId: "workspace", publishDirectory: second, publishTargetId: "extra" },
  ], policy("root"), "live");
  const base = await f.backend.workspace.snapshotPermittedState("root");
  const copiesDirectory = join(f.project, ".private/workspace/copies");
  const before = await readdir(copiesDirectory);
  assert.deepEqual(await f.backend.git!.listRegistrations(), []);
  assert.equal(f.script.calls.length, 0);
  await assert.rejects(f.backend.workspace.createChildCopy("strict", base, policy("strict"), { requireDetachedGit: true }), /alternates/);
  assert.deepEqual(await readdir(copiesDirectory), before);
  assert.deepEqual(await f.backend.git!.listRegistrations(), []);
  assert.equal(f.script.calls.length, 0);
  assert.deepEqual(await Promise.all(parent.roots.map(root => readdir(root.stagedDirectory))), [[], []]);
});

test("worktree isolation: plain directories and mixed roots reject before staging; default keeps directory fallback", async (t) => {
  const plain = await workspaceFixture(t, { "a.txt": "disk" }, { gitProcess: scriptedGit().process });
  await plain.create();
  const base = await plain.backend.workspace.snapshotPermittedState("root");
  await assert.rejects(plain.backend.workspace.createChildCopy("strict", base, policy("strict"), { requireDetachedGit: true }), /Worktree isolation/);
  await assert.rejects(plain.backend.workspace.currentWorkingCopy("strict"));
  await assert.rejects(plain.backend.workspace.createChildCopy("bad", base, policy("bad"), { requireDetachedGit: "yes" } as never), /Invalid child copy options/);
  assert.equal((await plain.backend.workspace.createChildCopy("fallback", base, policy("fallback"))).kind, "directory");

  const f = await fixture(t);
  const other = join(f.project, "plain-root"); await mkdir(other); await writeFile(join(other, "b.txt"), "plain");
  const rootPolicy = policy("root");
  await f.backend.workspace.createRootCopy("root", [
    { id: "main", workspaceId: "workspace", publishDirectory: f.source, publishTargetId: "user-files" },
    { id: "extra", workspaceId: "workspace", publishDirectory: other, publishTargetId: "plain-files" },
  ], rootPolicy);
  const mixed = await f.backend.workspace.snapshotPermittedState("root");
  const calls = f.script.calls.length;
  const registrations = await f.backend.git!.listRegistrations();
  const stages = await readdir(join(f.project, ".private/workspace/copies"));
  await assert.rejects(f.backend.workspace.createChildCopy("mixed", mixed, policy("mixed"), { requireDetachedGit: true }), /plain-directory root/);
  assert.equal(f.script.calls.length, calls, "no Git worktree was staged for a rejected mixed workspace");
  assert.deepEqual(await f.backend.git!.listRegistrations(), registrations);
  assert.deepEqual(await readdir(join(f.project, ".private/workspace/copies")), stages);
  await f.unchangedIndex();
});

async function multiRootGit(t: TestContext) {
  const f = await fixture(t);
  const second = join(f.project, "second-source"); await mkdir(second); await writeFile(join(second, "b.txt"), "second\n");
  await writeFile(join(second, ".git"), `gitdir: ${f.metadata}\n`, { mode: 0o600 });
  const parent = await f.backend.workspace.createRootCopy("root", [
    { id: "main", workspaceId: "workspace", publishDirectory: f.source, publishTargetId: "user-files" },
    { id: "extra", workspaceId: "workspace", publishDirectory: second, publishTargetId: "second-files" },
  ], policy("root"));
  const stages = async () => (await readdir(join(f.project, ".private/workspace/copies"))).sort();
  return { ...f, parent, stages };
}

test("worktree isolation: multi-root Git lineage succeeds with one private detached worktree per root", async (t) => {
  const f = await multiRootGit(t); assert.equal(f.parent.kind, "git");
  const base = await f.backend.workspace.snapshotPermittedState("root");
  const calls = f.script.calls.length;
  const child = await f.backend.workspace.createChildCopy("child", base, policy("child"), { requireDetachedGit: true });
  assert.equal(child.kind, "git"); assert.equal(child.roots.length, 2);
  assert.equal(f.script.calls.length, calls + 2);
  assert.ok(f.script.calls.slice(calls).every((call) => call.args.includes("add") && !JSON.stringify(call).includes(f.metadata)));
  await f.unchangedIndex();
});

test("worktree isolation: a non-quiescent later root rejects before any child stage or Git command", async (t) => {
  const f = await multiRootGit(t);
  const base = await f.backend.workspace.snapshotPermittedState("root");
  f.script.failAddAfter(1); // First root's worktree registers; the second root's add is left uncertain.
  await assert.rejects(f.backend.workspace.createChildCopy("failed", base, policy("failed")), /Detached Git setup failed/);
  f.script.failAddAfter(undefined);
  const [before, calls] = [await f.stages(), f.script.calls.length];
  await assert.rejects(f.backend.workspace.createChildCopy("strict", base, policy("strict"), { requireDetachedGit: true }), /incomplete registration/);
  assert.deepEqual(await f.stages(), before, "no staging directory was allocated for any root");
  assert.equal(f.script.calls.length, calls, "preflight is read-only");
  await assert.rejects(f.backend.workspace.currentWorkingCopy("strict"));
  // The locked recheck in prepare() still guards non-strict creation against the same repository state.
  await assert.rejects(f.backend.workspace.createChildCopy("loose", base, policy("loose")), /incomplete registration/);
  await f.unchangedIndex();
});
