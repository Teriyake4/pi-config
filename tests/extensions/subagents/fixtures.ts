import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { TestContext } from "node:test";
import type { AgentSessionEvent } from "@earendil-works/pi-coding-agent";
import { createEventChannel } from "../../../core/events.ts";
import type { HarnessEvents, HarnessRuntime } from "../../../core/runtime/index.ts";
import { createPolicyService } from "../../../core/policy/service.ts";
import type { ConcretePolicyService } from "../../../core/policy/service.ts";
import type { PolicySnapshot, ToolProfile } from "../../../core/policy/index.ts";
import { createSessionServices } from "../../../core/sessions/service.ts";
import type { ChildPreparation, SessionServices } from "../../../core/sessions/service.ts";
import type { AgentRecord, ChildLaunch, ManagedScope } from "../../../core/sessions/index.ts";
import { createNativeRunner, createRunnerRegistry } from "../../../core/pi/runners.ts";
import type { ManagedRunnerRegistry, NativeSession } from "../../../core/pi/runners.ts";
import { createWorkspaceServices } from "../../../core/workspace/service.ts";
import type { WorkspaceServices } from "../../../core/workspace/service.ts";
import type { ToolRegistry, PolicyBackedTool } from "../../../core/tools/index.ts";
import type { OperationRequest } from "../../../core/policy/index.ts";
import type { JsonObject } from "../../../core/types.ts";
import { SubagentController } from "../../../extensions/subagents/controller.ts";
import type { SubagentServices } from "../../../extensions/subagents/controller.ts";
import { unavailableService } from "../../helpers/runtime.ts";

export function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}
export async function tick(): Promise<void> { await new Promise<void>((resolve) => setImmediate(resolve)); }
export async function until(predicate: () => boolean | Promise<boolean>): Promise<void> {
  for (let n = 0; n < 500; n++) { if (await predicate()) return; await new Promise((resolve) => setTimeout(resolve, 5)); }
  assert.fail("Condition did not become true.");
}
const rules = [{ rootId: "main", relativePrefix: "", effect: "allow" as const }];
export const full: ToolProfile = { schemaVersion: 1, id: "write", name: "Write", tools: ["subagents", "write", "read"], read: rules, write: rules, command: "allow", commandNetwork: "off" };
const minimal: ToolProfile = { ...full, id: "minimal", name: "Minimal", tools: ["read"], write: [], command: "deny" };
function ceiling(id: string): PolicySnapshot {
  return { schemaVersion: 1, agentId: id, revision: "workspace-ceiling", profileId: "workspace", toolIds: full.tools, read: rules, write: rules, command: "allow", commandNetwork: "off" };
}

export async function fixture(t: TestContext) {
  // All test writes stay inside this feature's owned directory (not OS temp or .git).
  const project = await mkdtemp(fileURLToPath(new URL("./.fixture-", import.meta.url)));
  const source = join(project, "source");
  await mkdir(source);
  await writeFile(join(source, "shared.txt"), "original\nsecond\n");
  const privateDirectory = join(project, ".harness");
  const sessionDirectory = join(privateDirectory, "pi");
  await mkdir(sessionDirectory, { recursive: true, mode: 0o700 });
  const events = createEventChannel<HarnessEvents>();
  const errors: unknown[] = [];
  let sessions!: SessionServices;
  let policy!: ConcretePolicyService;
  let backend!: WorkspaceServices;
  const launches: ChildLaunch[] = [];
  const reopened: AgentRecord[] = [];
  const registries: ManagedRunnerRegistry[] = [];
  const scripts = new Map<string, { emit(event: AgentSessionEvent): void; inputs: string[]; aborted: boolean }>();
  const behavior = {
    prompt: async (_agent: AgentRecord, _text: string): Promise<void> => {},
    start: async (_launch: ChildLaunch): Promise<void> => {},
  };
  const sessionRef = async (id: string) => {
    const file = join(sessionDirectory, `${id}.jsonl`);
    await writeFile(file, `${JSON.stringify({ type: "session", version: 3, id: `pi:${id}`, timestamp: "2026-01-01T00:00:00Z", cwd: source })}\n`, { mode: 0o600 });
    return { id: `pi:${id}`, file };
  };
  const prepareChild = async (input: ChildPreparation) => {
    const selected = input.task.profileId === "minimal" ? minimal : full;
    const workspace = await backend.workspace.policyFor(input.parent.id);
    const snapshot = await policy.resolve({ agentId: input.id, selected, workspace: { ...workspace, agentId: input.id }, parentCeiling: input.ceiling });
    await policy.install(input.id, snapshot);
    return { workingCopyId: `planned:${input.id}`, session: await sessionRef(input.id), policy: snapshot };
  };
  const open = async () => {
    sessions = await createSessionServices({
      projectDirectory: project, privateStoreDirectory: privateDirectory, events, onObserverError: (error) => errors.push(error),
      policyFor: (id) => policy.effective(id), currentPolicyRevision: async (id) => (await policy.effective(id)).revision,
      authorizeActor: async (actor, approval) => actor === "root" && (await sessions.sessions.listAgents("root")).some((agent) => agent.id === approval.binding.agentId),
      prepareChild,
      transcript: { source: { listThreads: async () => [], readEntries: async () => [] }, canRead: async () => false },
    });
    policy = createPolicyService({ store: sessions.store, approvals: sessions.approvals,
      resolveTarget: (request, snapshot) => backend.workspace.resolveTarget(request, snapshot) });
    backend = await createWorkspaceServices({ projectDirectory: project, privateDirectory, policyResolver: (id) => policy.effective(id),
          revalidateAuthorization: (authorization) => policy.revalidate(authorization),
          authorizeOperation: (request, cancellation) => policy.authorize(request, cancellation) });
  };
  await open();
  const rootPolicy = await policy.resolve({ agentId: "root", selected: full, workspace: ceiling("root") });
  await policy.install("root", rootPolicy);
  const rootCopy = await backend.workspace.createRootCopy("root", [{ id: "main", workspaceId: "workspace", publishDirectory: source, publishTargetId: "user-files" }], rootPolicy);
  await sessions.sessions.registerRoot({ id: "root", level: 1, task: "root", model: { provider: "test", id: "parent-model" }, workspaceId: "workspace", workingCopyId: rootCopy.id,
    session: await sessionRef("root"), profileId: rootPolicy.profileId, policyRevision: rootPolicy.revision, status: "idle", updatedAt: "2026-01-01T00:00:00Z" });

  const scopeFor = async (id: string): Promise<ManagedScope> => {
    const agent = await sessions.sessions.requireAgent(id);
    return {
      rootAgentId: "root", agentId: id, ...(agent.parentId ? { parentId: agent.parentId } : {}), workingCopyId: agent.workingCopyId, policyRevision: agent.policyRevision,
      configuration: { id: "managed", revision: "config-1", launcherPath: join(project, "managed.ts"), projectDirectory: project, privateStoreDirectory: privateDirectory, extensionIds: ["subagents"] },
    };
  };
  const makeRunner = async (id: string) => {
    const agent = await sessions.sessions.requireAgent(id);
    const listeners = new Set<(event: AgentSessionEvent) => void>();
    const script = {
      emit: (event: AgentSessionEvent) => { for (const listener of listeners) listener(event); },
      inputs: [] as string[], aborted: false,
    };
    const session: NativeSession = {
      subscribe(listener) { listeners.add(listener); return () => { listeners.delete(listener); }; },
      async prompt(text, options) {
        script.inputs.push(text);
        options?.preflightResult?.("started");
        script.emit({ type: "message_start", message: { role: "user", content: text, timestamp: Date.now() } });
        await behavior.prompt(agent, text);
        if (!script.aborted) script.emit({ type: "agent_settled", aborted: false });
      },
      async abort() { script.aborted = true; script.emit({ type: "agent_settled", aborted: true }); },
      clearQueue: () => ({ steering: [], followUp: [] }), getSteeringMessages: () => [], getFollowUpMessages: () => [], setActiveToolsByName() {},
    };
    scripts.set(id, script);
    return createNativeRunner({ agentId: id, kind: "rpc", session, cancelFor: () => sessions.approvals.cancelPendingFor(id), validateTools: async () => {}, onBackgroundError: (error) => errors.push(error) });
  };
  const servicesFor = async (id = "root"): Promise<SubagentServices> => {
    const scope = await scopeFor(id);
    const registry = createRunnerRegistry({ scope, sessions: sessions.sessions,
      async spawn(launch) {
        launches.push(launch);
        const actual = await backend.workspace.currentWorkingCopy(launch.agent.id);
        assert.equal(actual.id, launch.agent.workingCopyId);
        assert.equal((await sessions.sessions.requireAgent(launch.agent.id)).session.file, launch.agent.session.file);
        await behavior.start(launch);
        return makeRunner(launch.agent.id);
      },
      async reopen(childId) { reopened.push(await sessions.sessions.requireAgent(childId)); return makeRunner(childId); },
    });
    registries.push(registry);
    return { scope, sessions: sessions.sessions, policy, workspace: backend.workspace, journal: backend.journal, approvals: sessions.approvals, runners: registry,
      commands: { probe: async () => ({ available: false }), run: async () => { throw new Error("Test commands are disabled."); }, cancelFor: async () => {} } };
  };
  const controller = async (id = "root") => new SubagentController({ services: await servicesFor(id), reportError: (error) => errors.push(error) });
  const toolsFor = (): ToolRegistry => {
    const tools = new Map<string, PolicyBackedTool>();
    return {
      register(tool) { assert.equal(tools.has(tool.capability.id), false); tools.set(tool.capability.id, tool); },
      capabilities: () => [...tools.values()].map((tool) => tool.capability),
      requirePolicyBackedTool(id) { const tool = tools.get(id); if (!tool) throw new Error("Unknown tool."); return tool; },
      directToolsAllowedBy: (snapshot) => snapshot.toolIds, setIndirectPolicy: async () => {},
      async dispatch(agentId, id, args, cancellation) {
        const tool = this.requirePolicyBackedTool(id);
        return tool.execute(await policy.authorize(await tool.describeOperation(agentId, args), cancellation), args, cancellation);
      },
    };
  };
  const runtime = async (): Promise<HarnessRuntime> => ({ ...await servicesFor(), apiVersion: 1, events: events.source, tools: toolsFor(),
    transcripts: sessions.transcripts, attachments: unavailableService("attachments") });
  const write = async (id: string, text: string) => {
    const copy = await backend.workspace.currentWorkingCopy(id);
    const file = { workspaceId: copy.workspaceId, rootId: "main", path: "shared.txt" };
    const content = await backend.blobs.put(text);
    const request: OperationRequest = { id: `write:${id}:${content.sha256}`, agentId: id, toolId: "write", operation: "write", target: { kind: "file", copyId: copy.id, file, area: "staged" }, parameters: { sha256: content.sha256 } };
    await backend.workspace.writeStaged(await policy.authorize(request), { file, content, version: { kind: "file", mode: 0o644, sha256: content.sha256, sizeBytes: content.sizeBytes } });
  };
  const restart = async () => {
    for (const registry of registries.splice(0)) await registry.closeAll();
    await sessions.close(); await backend.close();
    scripts.clear();
    await open();
  };
  t.after(async () => {
    for (const registry of registries) await registry.closeAll();
    await sessions.close(); await backend.close();
    await rm(project, { recursive: true, force: true });
  });
  return { get sessions() { return sessions.sessions; }, get approvals() { return sessions.approvals; }, get policy() { return policy; }, get backend() { return backend; },
    project, source, launches, reopened, scripts, errors, events, behavior, servicesFor, controller, runtime, toolsFor, write, restart };
}
