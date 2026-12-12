import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { loadSandboxSettings } from "../../core/policy/deny-list.ts";
import {
  appendAllowedDomain, COMMAND_SUMMARY_MAX, summarizeCommand, domainMatches, domainPatternProblem, EMPTY_NETWORK_SETTINGS, isAllowedHost, NetworkPermissions,
  type NetworkChoice, type NetworkPrompt, type SandboxNetworkSettings,
} from "../../core/policy/network.ts";
import { PRIVATE_RESOLVED_ADDRESSES, runtimeConfig } from "../../core/execution/os-runtime.ts";
import { createResolvedAddressGuard } from "@anthropic-ai/sandbox-runtime/dist/sandbox/resolved-address-guard.js";
import { SandboxRuntimeConfigSchema } from "@anthropic-ai/sandbox-runtime/dist/sandbox/sandbox-config.js";
import { selectNetworkPrompt } from "../../core/pi/approval-prompt.ts";
import { acpNetworkOptions, acpNetworkPrompt } from "../../core/acp/network-prompt.ts";

const net = (allowedDomains: string[], deniedDomains: string[] = [], allowAll = false): SandboxNetworkSettings => ({ allowedDomains, deniedDomains, allowAll });
async function dirs(t: test.TestContext) {
  const root = await mkdtemp(join(tmpdir(), "pi-net-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const agentDir = join(root, "agent"), project = join(root, "project");
  await mkdir(join(agentDir, "pi-config"), { recursive: true }); await mkdir(join(project, ".harness"), { recursive: true });
  return { agentDir, project, global: join(agentDir, "pi-config", "sandbox.json"), local: join(project, ".harness", "sandbox.json") };
}

test("domain validation is strict", () => {
  for (const ok of ["example.com", "*.example.com", "API.Example.COM", "xn--bcher-kva.example", "*"]) assert.equal(domainPatternProblem(ok, "allowedDomains"), undefined, ok);
  for (const bad of ["", "https://example.com", "example.com/x", "example.com:443", "1.2.3.4", "[::1]", "bücher.de", "example.com.", "*.com", "a.*.com", "**.example.com", "localhost", "-a.com", "user@example.com"])
    assert.ok(domainPatternProblem(bad, "allowedDomains"), bad);
});
test("domain matching: wildcard, case, trailing dot, denied wins", () => {
  assert.ok(domainMatches("API.example.com.", "example.com") === false);
  assert.ok(domainMatches("Example.COM.", "example.com"));
  assert.ok(domainMatches("a.b.example.com", "*.example.com"));
  assert.ok(!domainMatches("example.com", "*.example.com"));
  assert.ok(!domainMatches("badexample.com", "*.example.com"));
  assert.ok(!domainMatches("1.2.3.4", "*"));
  const s = net(["*.example.com"], ["evil.example.com"]);
  assert.ok(isAllowedHost("ok.example.com", s));
  assert.ok(!isAllowedHost("evil.example.com", s));
  assert.ok(!isAllowedHost("evil.example.com", net([], ["evil.example.com"], true)));
});
test("config: union global+trusted project, project cannot remove denies, * warns, invalid fails closed, timeout", async t => {
  const d = await dirs(t);
  await writeFile(d.global, JSON.stringify({ network: { allowedDomains: ["Registry.npmjs.org"], deniedDomains: ["evil.com"] }, permissionPromptTimeoutSeconds: 30 }));
  await writeFile(d.local, JSON.stringify({ network: { allowedDomains: ["*.github.com", "evil.com"], deniedDomains: [] }, permissionPromptTimeoutSeconds: 0 }));
  const s = loadSandboxSettings({ agentDir: d.agentDir, projectDirectory: d.project, projectTrusted: true });
  assert.equal(s.invalid, undefined);
  assert.deepEqual(s.network?.allowedDomains, ["registry.npmjs.org", "*.github.com", "evil.com"]);
  assert.deepEqual(s.network?.deniedDomains, ["evil.com"]);
  assert.ok(!isAllowedHost("evil.com", s.network!));
  assert.equal(s.permissionPromptTimeoutSeconds, 30, "global wins");
  assert.deepEqual(loadSandboxSettings({ agentDir: d.agentDir, projectDirectory: d.project, projectTrusted: false }).network?.allowedDomains, ["registry.npmjs.org"]);
  await writeFile(d.global, JSON.stringify({ network: { allowedDomains: ["*"] } }));
  const star = loadSandboxSettings({ agentDir: d.agentDir });
  assert.ok(star.network?.allowAll); assert.ok(star.warnings.some(w => /"\*"/.test(w)));
  for (const bad of [{ network: { allowedDomains: ["https://x.com"] } }, { network: { deniedDomains: "x.com" } }, { network: { other: [] } }, { network: [] }, { permissionPromptTimeoutSeconds: -1 }]) {
    await writeFile(d.global, JSON.stringify(bad));
    assert.ok(loadSandboxSettings({ agentDir: d.agentDir }).invalid?.length, JSON.stringify(bad));
  }
});
test("runtime config: approved lists hosts/denies; off has none", () => {
  const base = { command: "true", cwd: "/", env: {}, read: [], write: [], deny: [] };
  const on = runtimeConfig({ ...base, hosts: ["a.com", "*.b.com"], deniedHosts: ["evil.com"], askNetwork: true }) as any;
  assert.deepEqual(on.network.allowedDomains, ["a.com", "*.b.com"]);
  assert.deepEqual(on.network.deniedDomains, ["evil.com"]);
  assert.equal(on.network.strictAllowlist, undefined, "unmatched hosts reach the ask callback");
  const off = runtimeConfig({ ...base, hosts: [] }) as any;
  assert.deepEqual(off.network.allowedDomains, []);
});

function fakePrompt(choice: NetworkChoice | undefined | "hang", calls: unknown[] = []): NetworkPrompt {
  return async (request, signal) => {
    calls.push(request);
    if (choice === "hang") return new Promise(resolve => signal.addEventListener("abort", () => resolve(undefined)));
    return choice;
  };
}
async function perms(t: test.TestContext, choice: NetworkChoice | undefined | "hang", extra: Partial<ConstructorParameters<typeof NetworkPermissions>[0]> = {}) {
  const d = await dirs(t);
  const calls: any[] = [];
  const p = new NetworkPermissions({ settings: net(["ok.com"], ["evil.com"]), agentDir: d.agentDir, projectDirectory: d.project, projectTrusted: true, prompt: fakePrompt(choice, calls), ...extra });
  return { d, p, calls };
}
test("prompt: abort / undefined denies, nothing persisted", async t => {
  for (const choice of ["abort", undefined] as const) {
    const { d, p } = await perms(t, choice);
    assert.equal(await p.decide("new.com", 443, "root"), false);
    await assert.rejects(readFile(d.global, "utf8"));
  }
});
test("prompt: once allows only this decision; session grant in memory only", async t => {
  const { d, p, calls } = await perms(t, "once");
  const cmd1 = p.begin("root");
  assert.equal(await cmd1.decide("new.com", 443), true);
  assert.equal(await cmd1.decide("NEW.com", 80), true, "repeat connection in same command");
  assert.equal(calls.length, 1, "once grant held for the command's lifetime");
  cmd1.end();
  assert.equal(await cmd1.decide("new.com", 443), false, "cleared at invocation end");
  const cmd2 = p.begin("root");
  assert.equal(await cmd2.decide("new.com", 443), true); cmd2.end();
  assert.equal(calls.length, 2, "once does not persist across commands");
  assert.deepEqual(calls[0].choices, ["abort", "once", "session", "project", "everywhere"]);
  const s = await perms(t, "session");
  assert.equal(await s.p.decide("NEW.com.", undefined, "root"), true);
  assert.equal(await s.p.decide("new.com", undefined, "root"), true);
  assert.equal(s.calls.length, 1);
  assert.ok(s.p.current().allowedDomains.includes("new.com"));
  await assert.rejects(readFile(s.d.global, "utf8")); await assert.rejects(readFile(s.d.local, "utf8"));
  void d;
});
test("prompt: project and everywhere write atomically, preserve keys, update runtime", async t => {
  const { d, p } = await perms(t, "project");
  await writeFile(d.local, JSON.stringify({ denyList: { patterns: ["x"] }, network: { deniedDomains: ["evil.com"] } }));
  assert.equal(await p.decide("new.com", undefined, "root"), true);
  assert.deepEqual(JSON.parse(await readFile(d.local, "utf8")), { denyList: { patterns: ["x"] }, network: { deniedDomains: ["evil.com"], allowedDomains: ["new.com"] } });
  assert.ok(p.current().allowedDomains.includes("new.com"));
  const e = await perms(t, "everywhere");
  await writeFile(e.d.global, JSON.stringify({ allowSSHAgentSocket: true }));
  assert.equal(await e.p.decide("new.com", undefined, "root"), true);
  assert.deepEqual(JSON.parse(await readFile(e.d.global, "utf8")), { allowSSHAgentSocket: true, network: { allowedDomains: ["new.com"] } });
  assert.equal(loadSandboxSettings({ agentDir: e.d.agentDir }).network?.allowedDomains[0], "new.com", "new sessions see it");
});
test("prompt: project only offered when trusted; forged project choice denied", async t => {
  const { d, p, calls } = await perms(t, "project", { projectTrusted: false });
  assert.equal(await p.decide("new.com", undefined, "root"), false);
  assert.ok(!calls[0].choices.includes("project"));
  await assert.rejects(readFile(d.local, "utf8"));
});
test("prompt: denied/invalid hosts never prompted; allowed not prompted; no UI denies", async t => {
  const { p, calls } = await perms(t, "once");
  assert.equal(await p.decide("evil.com", 443, "root"), false);
  assert.equal(await p.decide("1.2.3.4", 443, "root"), false);
  assert.equal(await p.decide("ok.com", 443, "root"), true);
  assert.equal(calls.length, 0);
  const none = new NetworkPermissions({ settings: EMPTY_NETWORK_SETTINGS, agentDir: "/nonexistent", projectTrusted: false });
  assert.equal(await none.decide("new.com", 443, "root"), false);
});
test("prompt: timeout denies", async t => {
  const { p } = await perms(t, "hang", { timeoutSeconds: 0.05 as number });
  assert.equal(await p.decide("new.com", undefined, "root"), false);
});
test("appendAllowedDomain refuses malformed files and invalid domains", async t => {
  const d = await dirs(t);
  await writeFile(d.global, "[1]");
  await assert.rejects(appendAllowedDomain(d.agentDir, d.global, "a.com"), /not a JSON object/);
  assert.equal(await readFile(d.global, "utf8"), "[1]");
  await assert.rejects(appendAllowedDomain(d.agentDir, d.global, "*"));
  await rm(d.global);
  await symlink(join(d.project, "target.json"), d.global);
  await assert.rejects(appendAllowedDomain(d.agentDir, d.global, "a.com"));
  await assert.rejects(readFile(join(d.project, "target.json"), "utf8"));
});
test("appendAllowedDomain: concurrent appends all persist, file is 0600", async t => {
  const d = await dirs(t);
  await writeFile(d.global, JSON.stringify({ keep: 1 }));
  const hosts = Array.from({ length: 8 }, (_, i) => `h${i}.example.com`);
  await Promise.all(hosts.map(h => appendAllowedDomain(d.agentDir, d.global, h)));
  const saved = JSON.parse(await readFile(d.global, "utf8"));
  assert.equal(saved.keep, 1);
  assert.deepEqual([...saved.network.allowedDomains].sort(), [...hosts].sort());
  assert.equal((await stat(d.global)).mode & 0o777, 0o600);
});
test("late selection after command end: no grant, no file write", async t => {
  let answer!: (c: NetworkChoice) => void;
  const d = await dirs(t);
  const p = new NetworkPermissions({ settings: net([]), agentDir: d.agentDir, projectDirectory: d.project, projectTrusted: true,
    prompt: () => new Promise(resolve => { answer = resolve; }) });
  const cmd = p.begin("root");
  const decision = cmd.decide("late.com", 443);
  await new Promise(r => setImmediate(r));
  cmd.end();
  answer("everywhere");
  assert.equal(await decision, false);
  await new Promise(r => setTimeout(r, 20));
  await assert.rejects(readFile(d.global, "utf8"));
  assert.ok(!p.current().allowedDomains.includes("late.com"));
});
test("prompt flooding: serialized per runtime, capped per command with one notice", async t => {
  const d = await dirs(t);
  let active = 0, max = 0, count = 0;
  const notices: string[] = [];
  const p = new NetworkPermissions({ settings: net([]), agentDir: d.agentDir, projectTrusted: false, maxPromptsPerCommand: 3, onError: m => notices.push(m),
    prompt: async () => { active++; max = Math.max(max, active); count++; await new Promise(r => setTimeout(r, 5)); active--; return "abort"; } });
  const a = p.begin("root"), b = p.begin("child");
  const results = await Promise.all([...Array.from({ length: 6 }, (_, i) => a.decide(`a${i}.com`, 443)), b.decide("b.com", 443)]);
  assert.ok(results.every(r => r === false));
  assert.equal(max, 1, "one prompt at a time");
  assert.equal(count, 4, "3 for a (cap) + 1 for b");
  assert.equal(notices.length, 1);
});
test("runtime config denies private/rebinding ranges unless allowPrivateNetworks", async t => {
  const base = { command: "true", cwd: "/", env: {}, read: [], write: [], deny: [], hosts: ["a.com"] };
  const cfg = runtimeConfig(base) as any;
  assert.deepEqual(cfg.network.deniedResolvedAddresses, [...PRIVATE_RESOLVED_ADDRESSES]);
  for (const r of ["10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16", "100.64.0.0/10", "fc00::/7", "169.254.0.0/16", "127.0.0.0/8", "224.0.0.0/4"]) assert.ok(PRIVATE_RESOLVED_ADDRESSES.includes(r), r);
  assert.deepEqual((runtimeConfig({ ...base, allowPrivateNetworks: true }) as any).network.deniedResolvedAddresses, []);
  const guard = createResolvedAddressGuard({ allowedDomains: ["a.com"], deniedResolvedAddresses: cfg.network.deniedResolvedAddresses, localAddresses: () => [] });
  for (const a of ["10.1.2.3", "192.168.1.1", "172.20.0.1", "100.64.0.1", "fd00::1", "169.254.169.254", "127.0.0.1"]) assert.equal(guard.permits("a.com", a, 443), false, a);
  assert.equal(guard.permits("a.com", "8.8.8.8", 443), true);
  const parsed = SandboxRuntimeConfigSchema.safeParse(cfg);
  assert.ok(parsed.success, JSON.stringify(parsed.error?.issues));
  // Config: global-only opt-in, project ignored with a warning.
  const d = await dirs(t);
  await writeFile(d.local, JSON.stringify({ network: { allowPrivateNetworks: true } }));
  const s = loadSandboxSettings({ agentDir: d.agentDir, projectDirectory: d.project, projectTrusted: true });
  assert.ok(!s.network?.allowPrivateNetworks); assert.ok(s.warnings.some(w => /global-only/.test(w)));
  await writeFile(d.global, JSON.stringify({ network: { allowPrivateNetworks: true } }));
  assert.equal(loadSandboxSettings({ agentDir: d.agentDir }).network?.allowPrivateNetworks, true);
  await writeFile(d.global, JSON.stringify({ network: { allowPrivateNetworks: "yes" } }));
  assert.ok(loadSandboxSettings({ agentDir: d.agentDir }).invalid?.length);
});
test("TUI select presenter maps labels; escape is abort", async () => {
  let seen: string[] = [];
  const prompt = selectNetworkPrompt(async (_title, options) => { seen = options; return options[2]; });
  assert.equal(await prompt({ host: "a.com", agentId: "root", choices: ["abort", "once", "session"] }, new AbortController().signal), "session");
  assert.equal(seen.length, 3);
  assert.equal(await selectNetworkPrompt(async () => undefined)({ host: "a.com", agentId: "r", choices: ["abort", "once"] }, new AbortController().signal), undefined);
});
test("ACP mapping: option kinds and selected outcome", async () => {
  assert.deepEqual(acpNetworkOptions("t", ["abort", "once", "session", "everywhere"]).map(o => o.kind), ["reject_once", "allow_once", "allow_always", "allow_always"]);
  const updates: string[] = [];
  const pick = (suffix: string) => async (params: Record<string, unknown>) => ({ outcome: { outcome: "selected", optionId: `${(params.toolCall as { toolCallId: string }).toolCallId}:${suffix}` } });
  const req = { host: "a.com", agentId: "root", choices: ["abort", "once", "session"] as NetworkChoice[] };
  assert.equal(await acpNetworkPrompt(req, new AbortController().signal, pick("session"), k => updates.push(k), () => true), "session");
  assert.equal(await acpNetworkPrompt(req, new AbortController().signal, pick("project"), () => {}, () => true), undefined, "unoffered option");
  assert.equal(await acpNetworkPrompt(req, new AbortController().signal, async () => ({ outcome: { outcome: "cancelled" } }), () => {}, () => true), undefined);
  assert.equal(await acpNetworkPrompt(req, new AbortController().signal, pick("once"), () => {}, () => false), undefined, "stale turn");
  assert.deepEqual(updates, ["tool_call", "tool_call_update"]);
});
test("command summary: control chars stripped, secrets redacted, bounded", () => {
  const s = summarizeCommand("curl -H 'Authorization: Bearer abc123' https://user:pw@x.com/a\u001b[31m\u202e && API_KEY=sk-1 TOKEN=t GH_SECRET='s' mysql -u root -p hunter2 --password=pw2 --token tok3");
  for (const secret of ["abc123", "user:pw", "sk-1", "=t ", "'s'", "hunter2", "pw2", "tok3"]) assert.ok(!s.includes(secret), `${secret} in ${s}`);
  assert.ok(!/[\u0000-\u001f\u007f\u202e]/.test(s));
  assert.ok(!s.includes("Bearer") && !s.includes("Authorization:"), s);
  assert.match(s, /https:\/\/x\.com(?![\/\w])/);
  assert.match(s, /API_KEY=…/);
  const long = summarizeCommand("cmd" + " --flag".repeat(100));
  assert.equal(Array.from(long).length, COMMAND_SUMMARY_MAX); assert.ok(long.endsWith("…"));
  assert.equal(summarizeCommand("npm  install\n\tfoo").replace(/ …( …)*$/, " …"), "npm …");
  assert.equal(summarizeCommand("curl  \t\tx.com"), "curl x.com");
});
test("command summary: flag/assignment values and non-host positionals hidden", () => {
  const q = summarizeCommand(`curl --token="my secret" https://a.com`);
  assert.match(q, /--token=…/); assert.ok(!q.includes("my") && !q.includes("secret"), q);
  const c = summarizeCommand("tool --client-secret abc");
  assert.match(c, /--client-secret …/); assert.ok(!c.includes("abc"), c);
  const h = summarizeCommand("curl -H 'Authorization: Bearer x' https://u:p@h.com/x?k=v");
  for (const bad of ["Bearer", "u:p", "k=v", " x "]) assert.ok(!h.includes(bad), `${bad} in ${h}`);
  assert.match(h, /https:\/\/h\.com$/);
  assert.equal(summarizeCommand("API_KEY=x cmd"), "API_KEY=… cmd");
});
test("command summary: stops at newline, comment, heredoc, substitution; URL paths dropped", () => {
  const cases: [string, string][] = [
    ["cat <<EOF\nsecret.example.com\nEOF", "cat …"],
    ["printf x # secret.example.com", "printf …"],
    ["curl https://h.com/api/sk-123/x", "curl https://h.com"],
    ["curl $(cat secret) a.com", "curl …"],
    ["curl `cat secret.example.com` a.com", "curl …"],
    ["cat <<< secret.example.com", "cat …"],
    ["diff <(curl secret.example.com) >(tee x.com)", "diff …"],
    ["curl a.com\ncurl secret.example.com", "curl a.com …"],
    ["echo 'a#b' x.com", "echo … x.com"],
    ["curl https://one.example > secret.txt", "curl https://one.example …"],
    ["curl a.com >> secret.txt", "curl a.com …"],
    ["cat < secret.txt", "cat …"],
    ["curl a.com 2> secret.example.com", "curl a.com …"],
    ["curl a.com &> secret.example.com", "curl a.com …"],
    ["curl a.com >| secret.txt", "curl a.com …"],
    ["curl a.com 2>&1 secret.example.com", "curl a.com …"],
    ["curl a.com>secret.txt", "curl a.com …"],
    ["grep '>' x.com", "grep … x.com"],
    ["grep \"a > b\" x.com", "grep … x.com"],
  ];
  for (const [cmd, want] of cases) {
    const s = summarizeCommand(cmd);
    assert.equal(s, want, cmd);
    assert.ok(!/secret|sk-123/.test(s), s);
  }
});
test("prompt request carries summary + label; both presenters show them", async t => {
  const d = await dirs(t);
  const seen: any[] = [];
  const p = new NetworkPermissions({ settings: net([]), agentDir: d.agentDir, projectTrusted: false, prompt: async r => { seen.push(r); return "abort"; } });
  const cmd = p.begin("child-1", undefined, { command: "curl --password s3cret https://x.com", agentLabel: "subagent\u0007 child-1" });
  await cmd.decide("x.com", 443); cmd.end();
  assert.equal(seen[0].command, "curl --password … https://x.com");
  assert.equal(seen[0].agentLabel, "subagent child-1");
  let title = "";
  await selectNetworkPrompt(async (t2) => { title = t2; return undefined; })(seen[0], new AbortController().signal);
  assert.match(title, /subagent child-1.*x\.com:443.*Command: curl --password …/);
  let sent: any;
  await acpNetworkPrompt(seen[0], new AbortController().signal, async params => { sent = params; return undefined; }, () => {}, () => true);
  assert.match(sent.toolCall.content[0].content.text, /subagent child-1.*Command: curl --password …/);
});
test("symlinked pi-config parent: save rejected, nothing created in target", async t => {
  const d = await dirs(t);
  const target = join(d.project, "elsewhere");
  await mkdir(target);
  await rm(join(d.agentDir, "pi-config"), { recursive: true });
  await symlink(target, join(d.agentDir, "pi-config"));
  await assert.rejects(appendAllowedDomain(d.agentDir, d.global, "a.com"));
  assert.deepEqual(await readdir(target), []);
  const notices: string[] = [], errors: string[] = [];
  const p = new NetworkPermissions({ settings: net([]), agentDir: d.agentDir, projectTrusted: false, onError: m => errors.push(m), onNotice: m => notices.push(m), prompt: async () => "everywhere" });
  assert.equal(await p.decide("b.com", 443, "root"), true, "falls back to session-only");
  assert.deepEqual(await readdir(target), []);
  assert.deepEqual(notices, ["Saved permission failed; allowed for this session only: b.com"]);
  assert.deepEqual(errors, []);
});
test("ACP card shows the save-fallback notice as its final update", async () => {
  const note = "Saved permission failed; allowed for this session only: x.com";
  const updates: [string, any][] = [];
  const request = { host: "x.com", port: 443, agentId: "root", choices: ["abort", "once", "session", "everywhere"] as const, outcome: Promise.resolve(note) };
  const choice = await acpNetworkPrompt(request as any, new AbortController().signal,
    async (params: any) => ({ outcome: { outcome: "selected", optionId: `${params.toolCall.toolCallId}:everywhere` } }), (k, f) => updates.push([k, f]), () => true);
  assert.equal(choice, "everywhere");
  await new Promise(r => setImmediate(r));
  const last = updates.at(-1)!;
  assert.equal(last[0], "tool_call_update"); assert.equal(last[1].status, "completed");
  assert.equal(last[1].content[0].content.text, note);
});
