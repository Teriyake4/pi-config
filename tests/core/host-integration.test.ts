import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { PassThrough } from "node:stream";
import test from "node:test";
import { composeManaged, loadManagedExtensions } from "../../core/runtime/composition.ts";
import type { CompositionOptions } from "../../core/runtime/composition.ts";
import { createPiHost } from "../../core/pi/host.ts";
import { defineManagedExtension } from "../../core/pi/index.ts";
import { ProfileStore } from "../../extensions/tool-profiles/index.ts";
import { RepositoryMapService, repositoryMapAttachment } from "../../extensions/repository-map/index.ts";
import { createWorkspaceServices } from "../../core/workspace/service.ts";

const project = fileURLToPath(new URL("../../", import.meta.url));
async function until(predicate: () => boolean | Promise<boolean>): Promise<void> {
  for (let index = 0; index < 500; index++) { if (await predicate()) return; await new Promise((resolve) => setTimeout(resolve, 10)); }
  throw new Error("Timed out waiting for managed integration acknowledgement.");
}
async function fixture(action: (context: { directory: string; input: PassThrough; text(): string; launch: Awaited<ReturnType<typeof composeManaged>> }) => Promise<void>, overrides: Partial<CompositionOptions> = {}) {
  const parent = join(project, ".test-tmp"); await mkdir(parent, { recursive: true });
  const directory = await mkdtemp(join(parent, "host-integration-"));
  await writeFile(join(directory, "source.ts"), "export const original = true;\n");
  const input = new PassThrough(); const output = new PassThrough(); let text = "";
  output.on("data", (chunk: Buffer) => { text += chunk.toString(); });
  let launch: Awaited<ReturnType<typeof composeManaged>> | undefined;
  let waiting: Promise<void> | undefined;
  try {
    launch = await composeManaged({ projectDirectory: directory, model: { provider: "anthropic", id: "claude-opus-4-6" }, presentation: "console", hostFactory(options) { return createPiHost({ ...options, input, output, diagnostics: new PassThrough() }); }, ...overrides });
    waiting = launch.wait();
    await action({ directory, input, text: () => text, launch });
  } finally { await launch?.close(); await waiting; input.end(); await rm(directory, { recursive: true, force: true }); }
}

test("host controls: real SDK /steer and /follow-up self-dispatch without ledger/input-lock recursion; runner slash text is literal", { timeout: 15000 }, async () => {
  const seen: string[] = [];
  const extensions = (await loadManagedExtensions()).map((extension) => extension.id !== "sandbox" ? extension : defineManagedExtension("sandbox", async (pi, runtime) => {
    await extension.forManagedStartup(runtime)(pi);
    pi.on("input", (event) => { seen.push(event.text); return { action: "handled" }; });
  }));
  await fixture(async ({ input, launch }) => {
    input.write("/steer first-control\n"); await until(() => seen.includes("first-control"));
    input.write("/follow-up second-control\n"); await until(() => seen.includes("second-control"));
    const id = launch.runtime.scope.agentId;
    const receipt = await launch.runtime.sessions.withInputLock(id, () => launch.runtime.runners.for(id).submit({ id: "literal-slash", text: "/profile switch minimal", intent: "steer" }));
    assert.equal(receipt.disposition, "handled");
    assert.ok(seen.includes("/profile switch minimal"));
    assert.equal((await launch.runtime.policy.effective(id)).profileId, "write");
  }, { extensions });
});

test("host user_bash: both ! and !! reach the policy registry before the sandbox's later hook, with no host-shell fallback", { timeout: 15000 }, async () => {
  const calls: { command: unknown; network: unknown }[] = [];
  const extensions = (await loadManagedExtensions()).map((extension) => extension.id !== "sandbox" ? extension : defineManagedExtension("sandbox", async (pi, runtime) => {
    await extension.forManagedStartup(runtime)(pi);
    const dispatch = runtime.tools.dispatch.bind(runtime.tools);
    runtime.tools.dispatch = async (agentId, toolId, args, cancellation) => {
      if (toolId !== "bash") return dispatch(agentId, toolId, args, cancellation);
      assert.equal(agentId, runtime.scope.agentId);
      calls.push({ command: args.command, network: args.network });
      return { text: "policy-registry-output", details: { exitCode: 0 } };
    };
  }));
  await fixture(async ({ input, text }) => {
    input.write("!first-policy-probe\n"); await until(() => calls.length === 1 && text().includes("policy-registry-output"));
    input.write("!!second-policy-probe\n"); await until(() => calls.length === 2);
    assert.deepEqual(calls, [{ command: "first-policy-probe", network: "off" }, { command: "second-policy-probe", network: "off" }]);
  }, { extensions });
});

test("host edit review: explicit confirmed recovery invokes the concrete workspace recovery exactly once; startup never retries", { timeout: 15000 }, async () => {
  let recovered = 0;
  await fixture(async ({ directory, input, text, launch }) => {
    const { runtime } = launch; const id = runtime.scope.agentId;
    await runtime.tools.dispatch(id, "write", { path: "source.ts", content: "export const recovered = true;\n" });
    const proposal = await runtime.workspace.proposal(id);
    const plan = await runtime.workspace.preparePublish(id, proposal.revision, proposal.changes.map((change) => ({ changeId: change.id, scope: { kind: "whole" } })), "accept");
    const pending = await runtime.journal.recordPending(plan);
    assert.equal(recovered, 0);
    assert.equal(await readFile(join(directory, "source.ts"), "utf8"), "export const original = true;\n");
    const offset = text().length;
    input.write("/review recovery\n");
    await until(() => /Recover edit transaction:.*\[yes\/no\]/s.test(text().slice(offset)) && /\/reply (\S+) <answer>/.test(text().slice(offset)));
    const match = /\/reply (\S+) <answer>/.exec(text().slice(offset))!;
    input.write(`/reply ${match[1]} yes\n`);
    await until(async () => recovered === 1 && (await runtime.journal.listIncomplete(id)).length === 0);
    assert.equal(await readFile(join(directory, "source.ts"), "utf8"), "export const recovered = true;\n");
    assert.equal(recovered, 1);
  }, { workspaceFactory: async (options) => {
    const services = await createWorkspaceServices(options);
    return { ...services, async recover(agentId, journalId) { recovered++; return services.recover(agentId, journalId); } };
  } });
});

test("host generated context: path-only repository-map manifests are reauthorized; tampered, legacy and unknown producers deny", { timeout: 15000 }, async () => {
  let hideSources = false;
  await fixture(async ({ launch }) => {
    const runtime = launch.runtime; const id = runtime.scope.agentId;
    const map = await new RepositoryMapService({ workspace: runtime.workspace, policy: runtime.policy, maxSourceBytes: 1, indexer: { async index() { throw new Error("This authorization fixture must remain path-only."); } } }).generate(id, 4096);
    assert.ok(map.entries.length > 0);
    const source = repositoryMapAttachment(map);
    const good = await runtime.attachments.storeGenerated(source);
    await runtime.attachments.queueDraftReference!(id, { kind: "generated", attachmentId: good.id });
    const prepared = await runtime.attachments.prepareForSend(id, "valid-map", [{ kind: "generated", attachmentId: good.id }], { maxBytes: 65536 });
    assert.equal(prepared.blocks[0]?.text, map.text);
    for (const invalidSource of [
      { ...source.source, files: source.source.files.map((entry) => ({ ...entry, fingerprint: "tampered" })) },
      { producer: "repository-map", copyId: map.copyId, revision: map.revision },
      { ...source.source, producer: "unknown-producer" },
    ]) {
      await assert.rejects(async () => {
        const bad = await runtime.attachments.storeGenerated({ ...source, source: invalidSource });
        await runtime.attachments.queueDraftReference!(id, { kind: "generated", attachmentId: bad.id });
      });
    }
    hideSources = true;
    await assert.rejects(runtime.attachments.prepareForSend(id, "revoked-map", [{ kind: "generated", attachmentId: good.id }], { maxBytes: 65536 }), /read access was revoked/);
  }, { workspaceFactory: async (options) => {
    const services = await createWorkspaceServices(options);
    return { ...services, workspace: { ...services.workspace, async listReadableFiles(...args) { return hideSources ? [] : services.workspace.listReadableFiles(...args); } } };
  } });
});

test("host child profiles: broker catalog preserves ask/custom/inherited selections, rejects unknown IDs, and boots concurrent real workers", { timeout: 25000 }, async () => {
  let store: ProfileStore | undefined; let constructors = 0;
  await fixture(async ({ input, launch }) => {
    const runtime = launch.runtime; const rootId = runtime.scope.agentId;
    const copy = await runtime.workspace.currentWorkingCopy(rootId);
    const custom = await store!.create({ name: "Broker custom read", tools: ["read"], read: [{ rootId: "project", relativePrefix: "", effect: "allow" }], write: [], command: "deny", commandNetwork: "off" }, { registry: runtime.tools, rootIds: copy.roots.map((root) => root.id) });
    input.write(`/profile switch ${custom.id}\n`);
    await until(async () => (await runtime.sessions.requireAgent(rootId)).profileId === custom.id);
    const group = await runtime.sessions.registerGroup(rootId, [{ task: "ask-child", profileId: "ask" }, { task: "custom-child", profileId: custom.id }, { task: "inherited-child" }], "blocking");
    const children = await Promise.all(group.childIds.map((id) => runtime.sessions.requireAgent(id)));
    assert.deepEqual(children.map((agent) => agent.profileId), ["ask", custom.id, custom.id]);
    await assert.rejects(runtime.sessions.registerGroup(rootId, [{ task: "must-not-reset", profileId: "unknown-profile" }], "blocking"), /Unknown child profile/);
    const parentCeiling = await runtime.policy.effective(rootId);
    const runners = await Promise.all(children.slice(0, 2).map(async (child) => {
      const run = await runtime.sessions.createRun(child.id);
      const agent = await runtime.sessions.requireAgent(child.id);
      return runtime.runners.startChild({ scope: { ...runtime.scope, agentId: agent.id, parentId: rootId, workingCopyId: agent.workingCopyId, policyRevision: agent.policyRevision }, agent, run, parentCeiling });
    }));
    assert.equal(constructors, 1);
    assert.deepEqual((await Promise.all(children.slice(0, 2).map((child) => runtime.sessions.requireAgent(child.id)))).map((child) => child.profileId), ["ask", custom.id]);
    await Promise.all(runners.map((runner) => runner.close()));
  }, { profileStoreFactory(options) { constructors++; store = new ProfileStore(options); return store; } });
});
