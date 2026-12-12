import assert from "node:assert/strict";
import test from "node:test";
import { createChildContext, requireCachedChildCopy, ChildContextError, SKILL_MAX_BYTES } from "../../core/runtime/child-context.ts";
import type { ChildContextPorts, ParentVisibleText } from "../../core/runtime/child-context.ts";
import type { AgentRecord } from "../../core/sessions/index.ts";
import type { PolicySnapshot } from "../../core/policy/index.ts";

const allow = [{ rootId: "project", relativePrefix: "", effect: "allow" as const }];
const policy = (agentId: string, revision: string, read = allow): PolicySnapshot => ({ schemaVersion: 1, agentId, revision, profileId: "write", toolIds: ["read"], read, write: [], command: "deny", commandNetwork: "off" });
const child = (options: AgentRecord["childOptions"]): AgentRecord => ({ id: "child", parentId: "root", level: 2, task: "t", model: { provider: "p", id: "m" }, workspaceId: "w", workingCopyId: "copy-c", session: { id: "s", file: "/f" }, profileId: "write", policyRevision: "r1", status: "running", updatedAt: "", ...(options ? { childOptions: options } : {}) });

function fixture(options: AgentRecord["childOptions"], files: Record<string, string> = {}) {
  const state = { agent: child(options), policy: policy("child", "r1"), parent: policy("root", "p1"), copyKind: "git",
    text: { parentId: "root", provenance: "prov-1", entries: [{ entryId: "e1", role: "user", text: "hello" }, { entryId: "e2", role: "user", text: "hi" }] } as ParentVisibleText,
    reads: [] as string[], textCalls: [] as string[], readOptions: [] as unknown[],
    rootAgent: { ...child(undefined), id: "root", parentId: undefined, level: 1, policyRevision: "p1" } as unknown as AgentRecord };
  const ports: ChildContextPorts = {
    sessions: { async requireAgent(id) { return id === "root" ? state.rootAgent : state.agent; }, async parentPermissionCeiling() { return state.parent; } },
    policy: { async effective(id) { return id === "root" ? state.parent : state.policy; } },
    workspace: {
      async policyFor() { return policy("child", "ceiling"); },
      async currentWorkingCopy() { return { id: "copy-c", agentId: "child", workspaceId: "w", kind: "git", roots: [{ id: "project" }] } as never; },
      async readAllowedFile(_id, file, opts) {
        state.reads.push(file.path); state.readOptions.push(opts);
        assert.equal((opts as { allowOnly?: boolean }).allowOnly, true);
        assert.equal(opts.copyId, "copy-c"); assert.ok(opts.maxBytes <= SKILL_MAX_BYTES);
        const text = files[file.path]; if (text === undefined) throw new Error("missing");
        return { file, text, truncated: false } as never;
      },
    },
    async parentVisibleText(id) { state.textCalls.push(id); return structuredClone(state.text); },
  };
  return { state, augment: createChildContext(ports)(state.agent) };
}
const textOf = (messages: unknown[]) => JSON.stringify(messages[0]);

test("no options yields no augmentation", () => {
  assert.equal(fixture(undefined).augment, undefined);
  assert.equal(fixture({ inheritContext: false }).augment, undefined);
});

test("inherits direct-parent visible text request-locally, self-scoped, without mutating input", async () => {
  const { state, augment } = fixture({ inheritContext: true });
  const input = [{ role: "user", content: "task", timestamp: 1 }] as never[];
  const out = await augment!(input);
  assert.equal(input.length, 1);
  assert.equal(out.length, 2);
  assert.match(textOf(out), /hello/); assert.match(textOf(out), /hi/);
  assert.deepEqual(state.textCalls, ["child"]);
  // Parent growth after pinning is ignored; rewrites/provenance changes fail closed.
  state.text = { ...state.text, entries: [...state.text.entries, { entryId: "e3", role: "user", text: "later secret" }] };
  assert.doesNotMatch(textOf(await augment!(input)), /later secret/);
  state.text = { ...state.text, entries: [{ entryId: "e1", role: "user", text: "rewritten" }, state.text.entries[1]!] };
  await assert.rejects(augment!(input), ChildContextError);
});

test("assistant/tool entries from the endpoint are rejected, never injected", async () => {
  for (const role of ["assistant", "tool", "system"]) {
    const { state, augment } = fixture({ inheritContext: true });
    state.text = { ...state.text, entries: [{ entryId: "x", role, text: "ECHOED-ATTACHMENT-OR-TOOL" } as never] };
    await assert.rejects(augment!([]), /invalid entry/);
  }
});

test("native-root unavailable marker injects a notice, no text, and cannot smuggle entries", async () => {
  const { state, augment } = fixture({ inheritContext: true });
  state.text = { parentId: "root", provenance: "native", entries: [], unavailable: "no verifiable input" };
  const out = await augment!([]);
  assert.match(textOf(out), /unavailable: no verifiable input/);
  state.text = { ...state.text, entries: [{ entryId: "e", role: "user", text: "x" }] };
  await assert.rejects(augment!([]), /invalid parent provenance/);
});

test("fails closed on provenance, policy, resource, or wrong-parent changes", async () => {
  for (const mutate of [
    (s: ReturnType<typeof fixture>["state"]) => { s.text = { ...s.text, provenance: "prov-2" }; },
    (s: ReturnType<typeof fixture>["state"]) => { s.policy = policy("child", "r2"); s.agent = { ...s.agent, policyRevision: "r2" }; },
    (s: ReturnType<typeof fixture>["state"]) => { s.agent = { ...s.agent, workingCopyId: "other" }; },
    (s: ReturnType<typeof fixture>["state"]) => { s.parent = policy("root", "p1", []); },
  ]) {
    const { state, augment } = fixture({ inheritContext: true });
    await augment!([]);
    mutate(state);
    await assert.rejects(augment!([]), ChildContextError);
  }
  const { state, augment } = fixture({ inheritContext: true });
  state.text = { ...state.text, parentId: "sibling" };
  await assert.rejects(augment!([]), /invalid parent provenance/);
});

test("a fresh host (resume) re-reads and re-pins; inheritance without endpoint fails closed", async () => {
  const first = fixture({ inheritContext: true });
  await first.augment!([]);
  first.state.text = { ...first.state.text, provenance: "prov-resumed" };
  const resumed = createChildContext({ ...{ sessions: { requireAgent: async (id: string) => id === "root" ? first.state.rootAgent : first.state.agent, parentPermissionCeiling: async () => first.state.parent }, policy: { effective: async (id: string) => id === "root" ? first.state.parent : first.state.policy }, workspace: { policyFor: async () => policy("child", "c"), currentWorkingCopy: async () => ({ id: "copy-c", agentId: "child", workspaceId: "w", roots: [] }) as never, readAllowedFile: async () => { throw new Error(); } } } })(first.state.agent);
  await assert.rejects(resumed!([]), /no authorized parent text endpoint/);
});

test("skills load only from the staged copy, .pi first then .agents, text-only and bounded", async () => {
  const { state, augment } = fixture({ skills: ["alpha", "beta"] }, { ".pi/skills/alpha/SKILL.md": "ALPHA", ".agents/skills/beta/SKILL.md": "BETA" });
  const out = await augment!([]);
  assert.match(textOf(out), /ALPHA/); assert.match(textOf(out), /BETA/); assert.match(textOf(out), /grants no tools/);
  assert.deepEqual(state.reads, [".pi/skills/alpha/SKILL.md", ".pi/skills/beta/SKILL.md", ".agents/skills/beta/SKILL.md"]);
  assert.ok(state.reads.every(path => !path.startsWith("/") && !path.includes("~")));
});

test("skills allow→prompt change fails closed without any read or queued approval", async () => {
  const files = { ".pi/skills/a/SKILL.md": "one" };
  const f = fixture({ skills: ["a"] }, files);
  await f.augment!([]);
  f.state.reads.length = 0;
  f.state.policy = policy("child", "r1", [{ rootId: "project", relativePrefix: ".pi", effect: "prompt" as never }, ...allow]);
  await assert.rejects(f.augment!([]), /unavailable/);
  assert.ok(!f.state.reads.includes(".pi/skills/a/SKILL.md"), "prompt paths are never read; nothing can queue an approval");
  assert.ok(f.state.readOptions.every(o => (o as { allowOnly?: boolean }).allowOnly === true));
});

test("protected skill paths are never read", async () => {
  const f = fixture({ skills: ["a"] }, {});
  await assert.rejects(f.augment!([]), /unavailable/);
  assert.ok(f.state.reads.every(path => !path.includes(".env") && !path.includes(".ssh")));
});

test("missing, oversize, changed or prompt-only skills fail closed", async () => {
  await assert.rejects(fixture({ skills: ["gone"] }).augment!([]), /unavailable/);
  await assert.rejects(fixture({ skills: ["big"] }, { ".pi/skills/big/SKILL.md": "x".repeat(SKILL_MAX_BYTES + 1) }).augment!([]), /bounded/);
  const files = { ".pi/skills/a/SKILL.md": "one" };
  const changed = fixture({ skills: ["a"] }, files);
  await changed.augment!([]);
  files[".pi/skills/a/SKILL.md"] = "two";
  await assert.rejects(changed.augment!([]), /skill content changed/);
  const prompt = fixture({ skills: ["a"] }, files);
  prompt.state.policy = policy("child", "r1", [{ rootId: "project", relativePrefix: "", effect: "prompt" as never }]);
  await assert.rejects(prompt.augment!([]), /unavailable/);
  assert.deepEqual(prompt.state.reads, []);
});

test("cached child copies honor strict Git without silent fallback", () => {
  const git = { agentId: "c", kind: "git" }, dir = { agentId: "c", kind: "directory" };
  assert.equal(requireCachedChildCopy(dir, "c", false), dir);
  assert.equal(requireCachedChildCopy(git, "c", true, { requireDetachedGit: true }), git);
  assert.throws(() => requireCachedChildCopy(git, "c", false, { requireDetachedGit: true }), /without strict Git/);
  assert.throws(() => requireCachedChildCopy(dir, "c", true, { requireDetachedGit: true }), /no directory fallback/);
  assert.throws(() => requireCachedChildCopy(dir, "c", true), /no directory fallback/);
  assert.throws(() => requireCachedChildCopy(git, "other", true), /another agent/);
});

test("full ancestor chain is checked before and after each request, including an already-running grandchild", async () => {
  const policies: Record<string, PolicySnapshot> = { root: policy("root", "R1"), mid: policy("mid", "M1"), leaf: policy("leaf", "L1") };
  const agents: Record<string, AgentRecord> = {
    root: { ...child(undefined), id: "root", parentId: undefined, level: 1, policyRevision: "R1" } as unknown as AgentRecord,
    mid: { ...child(undefined), id: "mid", parentId: "root", level: 2, policyRevision: "M1" },
    leaf: { ...child({ skills: ["a"] }), id: "leaf", parentId: "mid", level: 3, policyRevision: "L1", workingCopyId: "copy-c", status: "running" },
  };
  let reads = 0, afterRead: (() => void) | undefined;
  const ports: ChildContextPorts = {
    sessions: { async requireAgent(id) { return agents[id]!; }, async parentPermissionCeiling(id) { return policies[agents[id]!.parentId!]; } },
    policy: { async effective(id) { return policies[id]!; } },
    workspace: { async policyFor() { return policy("leaf", "c"); },
      async currentWorkingCopy() { return { id: "copy-c", agentId: "leaf", workspaceId: "w", roots: [{ id: "project" }] } as never; },
      async readAllowedFile(_i, file) { reads++; afterRead?.(); return { file, text: "SKILL", truncated: false } as never; } },
  };
  const augment = createChildContext(ports)(agents.leaf!)!;
  assert.match(textOf(await augment([])), /SKILL/);
  // Root narrows (grandparent of the running leaf): next request refuses.
  policies.root = policy("root", "R2", []); agents.root = { ...agents.root!, policyRevision: "R2" };
  await assert.rejects(augment([]), /ancestor|narrowed/);
  // Restore, then narrow root DURING preparation: the post-check refuses.
  policies.root = policy("root", "R1"); agents.root = { ...agents.root!, policyRevision: "R1" };
  afterRead = () => { policies.root = policy("root", "R3", []); agents.root = { ...agents.root!, policyRevision: "R3" }; };
  await assert.rejects(augment([]), /ancestor|narrowed/);
  assert.ok(reads >= 2);
});
