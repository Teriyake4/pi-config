import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  DEFAULT_DENY_PATTERNS, denyListMatch, denyListMessage, loadSandboxSettings, type SandboxSettings,
  resolveSSHAgentSocket, sandboxDenyGlobs, denyCoversWholeMount, assertSandboxSettingsValid, SandboxConfigError,
} from "../../core/policy/deny-list.ts";
import { isProtectedPath } from "../../core/policy/protected.ts";
import { runtimeConfig } from "../../core/execution/os-runtime.ts";
import { globToRegex } from "@anthropic-ai/sandbox-runtime/dist/sandbox/glob-pattern.js";
import { explainSetupFailure, missingPrerequisites, NESTED_SANDBOX_EPERM } from "../../core/execution/setup-diagnostics.ts";
import { OsCommandBackend } from "../../core/execution/os-backend.ts";
import { file, workspaceFixture } from "./workspace-fixtures.ts";

const temp = async (t: test.TestContext) => { const dir = await realpath(await mkdtemp(join(tmpdir(), "deny-list-"))); t.after(() => rm(dir, { recursive: true, force: true })); return dir; };

test("default deny list matches .env, x.pem, nested config/.env.local by rule", () => {
  assert.deepEqual([...DEFAULT_DENY_PATTERNS], [".env", ".env.*", "*.pem", "*.key"]);
  assert.equal(denyListMessage(".env"), "protected (blocked by deny list: .env)");
  assert.equal(denyListMessage("x.pem"), "protected (blocked by deny list: *.pem)");
  assert.equal(denyListMessage("config/.env.local"), "protected (blocked by deny list: .env.*)");
  assert.equal(denyListMatch("src/main.ts"), undefined);
  assert.equal(isProtectedPath("deep/a/b.key"), true);
});

test("runtime-scoped path and basename patterns; no settings means defaults; defaults cannot be removed", () => {
  const settings: SandboxSettings = { denyPatterns: ["secrets/**", "*.sqlite"], allowSSHAgentSocket: false, warnings: [] };
  assert.equal(denyListMatch("secrets/a/b.txt", settings), "secrets/**");
  assert.equal(denyListMatch("pkg/secrets/x", settings), "secrets/**");
  assert.equal(denyListMatch("db/app.sqlite", settings), "*.sqlite");
  assert.equal(isProtectedPath("db/app.sqlite", settings), true);
  assert.equal(isProtectedPath("db/app.sqlite"), false, "no process-global leakage");
  assert.equal(denyListMatch(".env", settings), ".env", "defaults always apply even if omitted from settings");
});

test("global config: defaults always on; project adds but cannot remove; untrusted project ignored", async (t) => {
  const agentDir = await temp(t), project = await temp(t);
  await mkdir(join(agentDir, "pi-config")); await mkdir(join(project, ".harness"));
  await writeFile(join(agentDir, "pi-config", "sandbox.json"), JSON.stringify({ denyList: { patterns: ["*.p12"] }, allowSSHAgentSocket: true }));
  await writeFile(join(project, ".harness", "sandbox.json"), JSON.stringify({ denyList: { patterns: ["local.secret"] }, allowSSHAgentSocket: false }));
  const trusted = loadSandboxSettings({ agentDir, projectDirectory: project, projectTrusted: true });
  assert.deepEqual(trusted.denyPatterns, [...DEFAULT_DENY_PATTERNS, "*.p12", "local.secret"]);
  assert.equal(trusted.allowSSHAgentSocket, true, "project cannot disable global SSH setting");
  assert.ok(trusted.warnings.some(w => /global-only/.test(w)));
  const untrusted = loadSandboxSettings({ agentDir, projectDirectory: project, projectTrusted: false });
  assert.deepEqual(untrusted.denyPatterns, [...DEFAULT_DENY_PATTERNS, "*.p12"]);
  await writeFile(join(agentDir, "pi-config", "sandbox.json"), JSON.stringify({ denyList: { includeDefaults: false, patterns: ["x"] } }));
  assert.deepEqual(loadSandboxSettings({ agentDir }).denyPatterns, [...DEFAULT_DENY_PATTERNS, "x"], "includeDefaults is not an option");
  await writeFile(join(project, ".harness", "sandbox.json"), JSON.stringify({ allowSSHAgentSocket: true }));
  await writeFile(join(agentDir, "pi-config", "sandbox.json"), "{}");
  assert.equal(loadSandboxSettings({ agentDir, projectDirectory: project, projectTrusted: true }).allowSSHAgentSocket, false, "project SSH setting ignored");
});

test("workspace: deny-listed files are not listed, completed, read or writable even with full write access", async (t) => {
  const f = await workspaceFixture(t, { ".env": "SECRET=1", "x.pem": "PEM", "config/.env.local": "S=2", "ok.txt": "fine" });
  const copy = await f.create();
  const listed = (await f.backend.workspace.listReadableFiles("root", copy.id)).map(entry => entry.file.path);
  assert.ok(listed.includes("ok.txt"));
  for (const p of [".env", "x.pem", "config/.env.local"]) assert.ok(!listed.includes(p), p);
  const completions = (await f.backend.workspace.completeReadablePaths("root", "env", 50)).map(c => JSON.stringify(c));
  assert.ok(!completions.some(c => /\.env|\.pem/.test(c)));
  for (const p of [".env", "x.pem", "config/.env.local"]) {
    await assert.rejects(f.backend.workspace.readAllowedFile("root", file(p), { maxBytes: 100 }), (e: Error) => /blocked by deny list|protected/i.test(e.message) && !e.message.includes("SECRET"));
    await assert.rejects(f.backend.workspace.resolveTarget({ id: `w-${p}`, agentId: "root", operation: "write", toolId: "write",
      target: { kind: "file", file: file(p), copyId: copy.id, area: "staged" }, parameters: {} }, f.policies.get("root") ?? await f.backend.workspace.policyFor("root")), /blocked by deny list/);
  }
});

test("nested approved root: slash rule secrets/** covers mount-relative paths, bash globs and command scope", async (t) => {
  const settings: SandboxSettings = { denyPatterns: ["secrets/**"], allowSSHAgentSocket: false, warnings: [] };
  const f = await workspaceFixture(t, { "old.txt": "S" }, { sandboxSettings: settings }, { rootDirectory: "secrets" });
  const copy = await f.create();
  assert.equal(copy.roots[0]!.logicalPrefix, "secrets");
  assert.deepEqual((await f.backend.workspace.listReadableFiles("root", copy.id)).map(e => e.file.path), []);
  for (const p of ["new.txt", "old.txt"]) {
    await assert.rejects(f.backend.workspace.readAllowedFile("root", file(p), { maxBytes: 100 }), /blocked by deny list: secrets\/\*\*/);
    await assert.rejects(f.backend.workspace.resolveTarget({ id: `w-${p}`, agentId: "root", operation: "write", toolId: "write",
      target: { kind: "file", file: file(p), copyId: copy.id, area: "staged" }, parameters: {} }, f.policies.get("root") ?? await f.backend.workspace.policyFor("root")), /blocked by deny list: secrets\/\*\*/);
  }
  await assert.rejects(f.backend.workspace.commandScope("root", await f.backend.workspace.policyFor("root")), /Protected staged path prevents a whole-root command mount/);
  const globs = sandboxDenyGlobs("/stage/root", settings.denyPatterns, "secrets");
  assert.ok(globs.includes("/stage/root") && globs.includes("/stage/root/**"), "whole mount denied");
  assert.ok(sandboxDenyGlobs("/stage/root", ["secrets/a/**"], "secrets").includes("/stage/root/[aA]/**"), "prefix stripped");
  assert.ok(!sandboxDenyGlobs("/stage/root", ["secrets/**"], "src").includes("/stage/root/**"));
});

test("OS backend scan applies mount logical prefix", async (t) => {
  const dir = await temp(t);
  const staging = join(dir, "staging"), mount = join(staging, "copy");
  await mkdir(mount, { recursive: true }); await writeFile(join(mount, "new.txt"), "x");
  const settings: SandboxSettings = { denyPatterns: ["secrets/**"], allowSSHAgentSocket: false, warnings: [] };
  const m = [{ hostPath: mount, guestPath: mount, writable: true, logicalPrefix: "secrets" }];
  const backend = new OsCommandBackend({ stagingDirectory: staging, systemReadPaths: [], permittedMounts: async () => m, revalidateAuthorization: async () => {}, denyProtected: [], sandboxSettings: settings });
  const request = { id: "r", agentId: "root", copyId: "c", command: "true", network: "off", timeoutMs: 1000, maxOutputBytes: 100, cwd: mount, env: {}, mounts: m } as never;
  await assert.rejects((backend as any).scope(request, {} as never), /Protected native command path/);
});

// The REAL sandbox-runtime glob→regex (case-sensitive, as Seatbelt and Linux expansion use it).
const globMatches = (glob: string, path: string): boolean => new RegExp(globToRegex(glob), "s").test(path);

test("config: unsupported patterns mark settings invalid (fail closed), naming file and pattern", async (t) => {
  const agentDir = await temp(t);
  await mkdir(join(agentDir, "pi-config"));
  await writeFile(join(agentDir, "pi-config", "sandbox.json"), JSON.stringify({ denyList: { patterns: ["[0-9].txt", "{a,b}.key2", "\u212Aey", "stra\u00DFe", "\u1E9E.txt", "?.pem", "ok.*"] } }));
  const s = loadSandboxSettings({ agentDir, projectTrusted: false });
  assert.equal(s.invalid?.filter(w => /only printable ASCII literals/.test(w) && w.includes(join(agentDir, "pi-config", "sandbox.json"))).length, 6);
  assert.ok(s.invalid?.some(w => w.includes('"?.pem"')));
  assert.throws(() => assertSandboxSettingsValid(s), (e: Error) => e instanceof SandboxConfigError && /Fix it and restart/.test(e.message));
  assert.doesNotThrow(() => assertSandboxSettingsValid(loadSandboxSettings({ agentDir: join(agentDir, "none") })));
  assert.deepEqual(sandboxDenyGlobs("/r", ["\u212Aey", "stra\u00DFe", "?.pem"]), sandboxDenyGlobs("/r"), "unsupported patterns never emitted");
  // ASCII-only folding: the Kelvin sign is not `k` in-process either (as with the OS `[kK]` set).
  assert.equal(denyListMatch("a.\u212Aey"), undefined);
  assert.equal(denyListMatch("a.KEY"), "*.key");
});

test("config: noncanonical segments are invalid; one leading ./ and trailing / are normalized; malformed files fail closed", async (t) => {
  const agentDir = await temp(t), project = await temp(t);
  await mkdir(join(agentDir, "pi-config")); await mkdir(join(project, ".harness"));
  await writeFile(join(agentDir, "pi-config", "sandbox.json"), JSON.stringify({ denyList: { patterns: ["./secrets/", "a//b", "a/./b", "./x/../y", "././a", "a//", "..", "."] } }));
  const s = loadSandboxSettings({ agentDir });
  assert.deepEqual(s.denyPatterns, [...DEFAULT_DENY_PATTERNS, "secrets"]);
  for (const bad of ["a//b", "a/./b", "./x/../y", "././a", "a//", "..", "."]) assert.ok(s.invalid?.some(w => w.includes(JSON.stringify(bad))), bad);
  assert.equal(denyListMatch("pkg/secrets/k", s), "secrets");
  assert.ok(sandboxDenyGlobs("/r", ["./a/b/"]).includes("/r/[aA]/[bB]"));
  await writeFile(join(agentDir, "pi-config", "sandbox.json"), "{oops");
  assert.match(loadSandboxSettings({ agentDir }).invalid?.join() ?? "", /not a valid JSON object/);
  await writeFile(join(agentDir, "pi-config", "sandbox.json"), JSON.stringify({ denyList: { patterns: "*.x" } }));
  assert.match(loadSandboxSettings({ agentDir }).invalid?.join() ?? "", /must be an array/);
  await writeFile(join(agentDir, "pi-config", "sandbox.json"), "{}");
  await writeFile(join(project, ".harness", "sandbox.json"), "[]");
  assert.match(loadSandboxSettings({ agentDir, projectDirectory: project, projectTrusted: true }).invalid?.join() ?? "", /\.harness\/sandbox\.json is not a valid JSON object/);
  assert.equal(loadSandboxSettings({ agentDir, projectDirectory: project, projectTrusted: false }).invalid, undefined);
});

test("config: caps bytes, permits links to regular files, and rejects directories or pipes without reading", async t => {
  const agentDir = await temp(t);
  const dir = join(agentDir, "pi-config"), file = join(dir, "sandbox.json"), linked = join(agentDir, "linked.json");
  await mkdir(dir); await symlink(linked, file);
  const json = JSON.stringify({ denyList: { patterns: ["linked-secret"] } });
  await writeFile(linked, json.padEnd(64 * 1024));
  assert.ok(loadSandboxSettings({ agentDir }).denyPatterns.includes("linked-secret"));
  await writeFile(linked, json.padEnd(64 * 1024 + 1));
  assert.match(loadSandboxSettings({ agentDir }).invalid?.join() ?? "", /exceeds 65536 bytes/);
  await rm(linked); await mkdir(linked);
  assert.match(loadSandboxSettings({ agentDir }).invalid?.join() ?? "", /must be a regular file/);
  await rm(linked, { recursive: true });
  execFileSync("mkfifo", [linked], { timeout: 5000 });
  // A separate, timed reader makes regressions that block in open fail without hanging this test.
  const problems = execFileSync(process.execPath, ["--experimental-strip-types", "--input-type=module", "-e",
    "const { loadSandboxSettings } = await import(process.argv[1]); console.log(loadSandboxSettings({ agentDir: process.argv[2] }).invalid)",
    new URL("../../core/policy/deny-list.ts", import.meta.url).href, agentDir], { timeout: 5000, encoding: "utf8" });
  assert.match(problems, /must be a regular file/);
});

test("property: generated mount globs cover every in-process deny match for any logical prefix", () => {
  const patterns = ["secrets/**", "*/secrets/*", "foo/*/x", "**/x", "a/**/b", ".env", "*.pem", "caf*.txt", "*/x/*"];
  const prefixes = ["", "foo", "Foo", "foo/secrets", "foo/SECRETS", "a/b", "x/y/z", "a", "a/c"];
  const nfc = "caf\u00E9.txt", nfd = "cafe\u0301.txt";
  const rels = ["new.txt", "secrets/new.txt", "Secrets/new.txt", "SECRETS/D/E", "x", "X", "q/x", "b", "c/B", "d/x", "secrets/d/e", ".env", ".ENV", ".Env.Local", "k/key.pem", "X.PEM", "z/x/y", "foo/q/x", "FOO/q/X", "ok/file.ts",
    nfc, nfd, `x/${nfd}`, `secrets/${nfc}`, "\u00E9.pem", "e\u0301.PEM", "\u{1F512}/x", "x/\u{1F512}", "\u212A.pem", "stra\u00DFe/x/y"];
  for (const rel of [nfc, nfd, "e\u0301.PEM", "\u{1F512}/x"]) {
    const settings: SandboxSettings = { denyPatterns: ["caf*.txt", "**/x"], allowSSHAgentSocket: false, warnings: [] };
    assert.ok(denyListMatch(rel, settings), `wildcards match ${JSON.stringify(rel)} regardless of NFC/NFD/surrogates`);
  }
  const root = "/stage/mount";
  for (const p of patterns) for (const prefix of prefixes) {
    const settings: SandboxSettings = { denyPatterns: [p], allowSSHAgentSocket: false, warnings: [] };
    const globs = sandboxDenyGlobs(root, [p], prefix);
    for (const rel of rels) {
      if (!denyListMatch(prefix ? `${prefix}/${rel}` : rel, settings)) {
        // Converse for whole-path anchored/unprefixed globs: no OS glob may deny a path the in-process rule allows
        // (excluding whole-mount and prefix-remainder globs, which are deliberately conservative).
        if (!prefix) assert.ok(!globs.filter(g => g !== root && g !== `${root}/**`).some(g => globMatches(g, `${root}/${rel}`)) || !!denyListMatch(rel), `${p}: ${rel} over-denied`);
        continue;
      }
      assert.ok(globs.some(g => globMatches(g, `${root}/${rel}`)), `${p} @ ${prefix || "<root>"}: ${rel} not covered by ${JSON.stringify(globs)}`);
    }
  }
  const wild = sandboxDenyGlobs(root, ["*/secrets/*"], "foo");
  // Why `?` is rejected: the runtime's `?` is `[^/]` without the `u` flag, i.e. one UTF-16 code unit, so it matches
  // NFC `é` but not NFD `é` (and not a surrogate pair) — a single-character wildcard can't match NFC/NFD alike.
  assert.ok(globMatches("/r/caf?.txt", `/r/${nfc}`) && !globMatches("/r/caf?.txt", `/r/${nfd}`));
  assert.ok(globMatches("/r/caf*.txt", `/r/${nfc}`) && globMatches("/r/caf*.txt", `/r/${nfd}`), "`*` is normalization-independent");
  assert.ok(wild.includes(`${root}/[sS][eE][cC][rR][eE][tT][sS]/*`));
  assert.ok(globMatches(`${root}/**/.[eE][nN][vV]`, `${root}/sub/.ENV`) && !globMatches(`${root}/**/.env`, `${root}/.ENV`), "runtime regex is case-sensitive; folded sets cover case");
  assert.ok(denyCoversWholeMount("foo/secrets", { denyPatterns: ["*/secrets/*"], allowSSHAgentSocket: false, warnings: [] }));
  assert.ok(!denyCoversWholeMount("foo", { denyPatterns: ["*/secrets/*"], allowSSHAgentSocket: false, warnings: [] }));
});

test("nested root at foo/secrets with */secrets/*: whole-root commandScope fails closed", async (t) => {
  const settings: SandboxSettings = { denyPatterns: ["*/secrets/*"], allowSSHAgentSocket: false, warnings: [] };
  const f = await workspaceFixture(t, { "ok.txt": "x" }, { sandboxSettings: settings }, { rootDirectory: "foo/secrets" });
  await f.create();
  await assert.rejects(f.backend.workspace.commandScope("root", await f.backend.workspace.policyFor("root")), /Protected staged path prevents a whole-root command mount/);
});

test("two concurrent runtimes with different trusted project patterns each enforce their own", async (t) => {
  const agentDir = await temp(t), pa = await temp(t), pb = await temp(t);
  for (const [dir, pattern] of [[pa, "*.alpha"], [pb, "*.beta"]] as const) {
    await mkdir(join(dir, ".harness")); await writeFile(join(dir, ".harness", "sandbox.json"), JSON.stringify({ denyList: { patterns: [pattern] } }));
  }
  const sa = loadSandboxSettings({ agentDir, projectDirectory: pa, projectTrusted: true });
  const sb = loadSandboxSettings({ agentDir, projectDirectory: pb, projectTrusted: true });
  const files = { "x.alpha": "A", "x.beta": "B", "ok.txt": "ok" };
  const [fa, fb] = await Promise.all([workspaceFixture(t, files, { sandboxSettings: sa }), workspaceFixture(t, files, { sandboxSettings: sb })]);
  const [ca, cb] = await Promise.all([fa.create(), fb.create()]);
  const la = (await fa.backend.workspace.listReadableFiles("root", ca.id)).map(e => e.file.path).sort();
  const lb = (await fb.backend.workspace.listReadableFiles("root", cb.id)).map(e => e.file.path).sort();
  assert.deepEqual(la, ["ok.txt", "x.beta"]);
  assert.deepEqual(lb, ["ok.txt", "x.alpha"]);
  await assert.rejects(fa.backend.workspace.readAllowedFile("root", file("x.alpha"), { maxBytes: 10 }), /deny list: \*\.alpha/);
  await assert.rejects(fb.backend.workspace.readAllowedFile("root", file("x.beta"), { maxBytes: 10 }), /deny list: \*\.beta/);
  assert.equal(denyListMatch("x.alpha", sb), undefined);
});

test("OS backend deny globs cover the complete final read scope including system-read roots", async (t) => {
  const dir = await temp(t);
  const staging = join(dir, "staging"), sys = join(dir, "sys-ssl"), mount = join(staging, "copy");
  await mkdir(mount, { recursive: true }); await mkdir(sys);
  await writeFile(join(sys, "canary.pem"), "CANARY");
  const settings: SandboxSettings = { denyPatterns: ["*.canary"], allowSSHAgentSocket: false, warnings: [] };
  const backend = new OsCommandBackend({ stagingDirectory: staging, systemReadPaths: [sys], permittedMounts: async () => [], revalidateAuthorization: async () => {}, denyProtected: [], sandboxSettings: settings });
  const request = { id: "r", agentId: "root", copyId: "c", command: "cat canary.pem", network: "off", timeoutMs: 1000, maxOutputBytes: 100, cwd: mount, env: {},
    mounts: [{ hostPath: mount, guestPath: mount, writable: true }] } as never;
  (backend as any).options.permittedMounts = async () => [{ hostPath: mount, guestPath: mount, writable: true }];
  const { scope } = await (backend as any).scope(request, {} as never);
  const config = runtimeConfig(scope) as any;
  const fold = (s: string) => s.replace(/[a-z]/g, c => `[${c}${c.toUpperCase()}]`);
  for (const pattern of ["*.pem", "*.key", ".env", "*.canary"].map(fold)) {
    assert.ok(config.filesystem.denyRead.includes(`${sys}/**/${pattern}`), `system root ${pattern}`);
    assert.ok(config.filesystem.denyRead.includes(`${mount}/**/${pattern}`), `mount ${pattern}`);
  }
  assert.ok(scope.read.includes(sys));
});

test("Linux contract: a NEW deny-listed file created in the staged copy (as bash could) is never proposed or published", async (t) => {
  const settings: SandboxSettings = { denyPatterns: ["*.secret"], allowSSHAgentSocket: false, warnings: [] };
  const f = await workspaceFixture(t, { "ok.txt": "ok" }, { sandboxSettings: settings });
  const copy = await f.create();
  const staged = copy.roots[0]!.stagedDirectory;
  await mkdir(join(staged, "config"));
  for (const p of [".env", "config/.env.local", "x.pem", "y.secret"]) await writeFile(join(staged, p), "CREATED");
  await writeFile(join(staged, "new.txt"), "visible");
  const proposal = await f.backend.workspace.proposal("root");
  const paths = JSON.stringify(proposal.changes);
  assert.match(paths, /new\.txt/);
  for (const p of [".env", ".env.local", "x.pem", "y.secret"]) assert.ok(!paths.includes(p), p);
});

test("bash sandbox config carries deny patterns as denyRead/denyWrite globs", () => {
  const globs = sandboxDenyGlobs("/stage/root", ["config/x"]);
  const E = "[eE]", K = "[kK][eE][yY]";
  assert.deepEqual(globs, [`/stage/root/**/.${E}[nN][vV]`, `/stage/root/**/.${E}[nN][vV].*`, "/stage/root/**/*.[pP][eE][mM]", `/stage/root/**/*.${K}`,
    "/stage/root/[cC][oO][nN][fF][iI][gG]/[xX]", "/stage/root/[cC][oO][nN][fF][iI][gG]/[xX]/**", "/stage/root/**/[cC][oO][nN][fF][iI][gG]/[xX]", "/stage/root/**/[cC][oO][nN][fF][iI][gG]/[xX]/**"]);
  assert.deepEqual(sandboxDenyGlobs("/Stage/Root", ["[0-9].txt", "{a,b}/x"]).filter(g => /0-9|\{/.test(g)), [], "bracket/brace patterns are never emitted");
  assert.ok(sandboxDenyGlobs("/Stage/Root").every(g => g.startsWith("/Stage/Root/")), "root path is not case-folded");
  const config = runtimeConfig({ command: "true", cwd: "/stage/root", env: {}, read: ["/stage/root"], write: ["/stage/root"], deny: [], denyGlobs: globs, hosts: [] }) as any;
  for (const g of globs) { assert.ok(config.filesystem.denyRead.includes(g)); assert.ok(config.filesystem.denyWrite.includes(g)); }
  assert.equal(config.network.allowAllUnixSockets, false);
  assert.equal(config.network.allowUnixSockets, undefined);
  const withSock = runtimeConfig({ command: "true", cwd: "/", env: {}, read: [], write: [], deny: [], unixSockets: ["/private/tmp/agent.sock"], hosts: [] }) as any;
  assert.deepEqual(withSock.network.allowUnixSockets, ["/private/tmp/agent.sock"]);
  assert.equal(withSock.network.allowAllUnixSockets, false);
});

test("setup diagnostics: missing rg, Linux bwrap/socat, EPERM", async () => {
  const none = { path: "/nowhere", executable: () => false };
  const mac = missingPrerequisites({ platform: "darwin", ...none });
  assert.equal(mac.length, 1); assert.match(mac[0]!, /ripgrep.*brew install ripgrep.*GUI launcher/s);
  const linux = missingPrerequisites({ platform: "linux", ...none }).join("\n");
  assert.match(linux, /bubblewrap \(bwrap\)/); assert.match(linux, /socat/); assert.match(linux, /apt install ripgrep/);
  assert.deepEqual(missingPrerequisites({ platform: "linux", path: "/bin", executable: () => true }), []);
  const eperm = Object.assign(new Error("spawn EPERM"), { code: "EPERM" });
  assert.equal(explainSetupFailure(eperm, { platform: "darwin", path: "" }), NESTED_SANDBOX_EPERM);
  assert.equal(explainSetupFailure(new Error("x", { cause: eperm }), { platform: "darwin", path: "" }), NESTED_SANDBOX_EPERM);
  const backend = new OsCommandBackend({ stagingDirectory: "/tmp", permittedMounts: async () => [], revalidateAuthorization: async () => {}, denyProtected: [],
    setupProbe: { platform: "darwin", ...none }, supervisor: { probe: async () => true } as never });
  const probe = await backend.probe();
  assert.equal(probe.available, false); assert.match(probe.reason!, /ripgrep/);
  const epermBackend = new OsCommandBackend({ stagingDirectory: "/tmp", permittedMounts: async () => [], revalidateAuthorization: async () => {}, denyProtected: [],
    setupProbe: { platform: "darwin", path: "/bin", executable: () => true }, supervisor: { probe: async () => { throw eperm; } } as never });
  assert.equal((await epermBackend.probe()).reason, NESTED_SANDBOX_EPERM);
});

test("SSH agent socket: opt-in, realpath through symlink, non-socket and missing ignored", async (t) => {
  await mkdir(".test-tmp", { recursive: true });
  const dir = await realpath(await mkdtemp(join(".test-tmp", "ssh-")));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const sock = join(dir, "agent.sock");
  const server = createServer(); await new Promise<void>(r => server.listen(sock, r)); t.after(() => server.close());
  const link = join(dir, "link.sock"); await symlink(sock, link);
  const plain = join(dir, "plain"); await writeFile(plain, "");
  assert.equal(resolveSSHAgentSocket(true, link), sock);
  assert.equal(resolveSSHAgentSocket(false, sock), undefined);
  assert.equal(resolveSSHAgentSocket(true, plain), undefined);
  assert.equal(resolveSSHAgentSocket(true, join(dir, "missing")), undefined);
  assert.equal(resolveSSHAgentSocket(true, ""), undefined);
  assert.equal(resolveSSHAgentSocket(true, "relative.sock"), undefined);
});
