import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { TestContext } from "node:test";
import { createEventChannel } from "../../../core/events.ts";
import { createPolicyService } from "../../../core/policy/service.ts";
import type { ConcretePolicyService } from "../../../core/policy/service.ts";
import { createSessionSupervisor } from "../../../core/sessions/supervisor.ts";
import { createApprovalService, openMetadataStore } from "../../../core/sessions/service.ts";
import type { AgentRunner, ApprovalService, ManagedScope, RunnerRegistry } from "../../../core/sessions/index.ts";
import type { HarnessEvents, HarnessRuntime } from "../../../core/runtime/index.ts";
import type { OperationRequest, PolicySnapshot, ResolvedTarget, ToolProfile } from "../../../core/policy/index.ts";
import type { PolicyBackedTool, ToolCapability, ToolRegistry } from "../../../core/tools/index.ts";
import type { JsonObject } from "../../../core/types.ts";
import type { WorkingCopy, WorkspaceService } from "../../../core/workspace/index.ts";
import { ruleEffect } from "../../../core/policy/rules.ts";
import { builtinProfiles, ToolProfilesController } from "../../../extensions/tool-profiles/index.ts";
import { testServices, testScope, unavailableService } from "../../helpers/runtime.ts";

export const projectDirectory = fileURLToPath(new URL("../../../", import.meta.url));
const testDirectory = fileURLToPath(new URL("./", import.meta.url));
export const rootRules = [{ rootId: "files", relativePrefix: "", effect: "allow" as const }];
export const draft = { name: "Custom read", tools: ["read"], read: rootRules, write: [], command: "deny" as const, commandNetwork: "off" as const };

export function partialService<T extends object>(name: string, methods: Partial<T>): T {
  const fallback = unavailableService<T>(name);
  return new Proxy(fallback, { get(_target, key) {
    return key in methods ? Reflect.get(methods, key) : Reflect.get(fallback, key);
  } });
}

export function canonical(request: OperationRequest): ResolvedTarget {
  return { reference: request.target, fingerprint: "canonical-v1", canonicalPaths: ["/staged/source.txt"] };
}

export async function fixture(t: TestContext) {
  const directory = await mkdtemp(join(testDirectory, ".test-tmp-"));
  const privateStoreDirectory = join(directory, "private");
  let store = await openMetadataStore({ projectDirectory, privateStoreDirectory });
  const events = createEventChannel<HarnessEvents>();
  const observerErrors: unknown[] = [];
  const onObserverError = (error: unknown) => observerErrors.push(error);
  const registered = new Set<string>();
  const copies = new Map<string, WorkingCopy>();
  const ceilings = new Map<string, PolicySnapshot>();
  const visible = new Map<string, readonly string[]>();
  const indirect = new Map<string, PolicySnapshot>();
  const rechecks: { agentId: string; revision: string }[] = [];
  const installed: PolicySnapshot[] = [];
  const hooks: { beforeResolve?: (profile: ToolProfile) => Promise<void>; failVisible?: boolean; failIndirect?: boolean; failPersist?: boolean } = {};
  let requests = 0;
  let policy: ConcretePolicyService;
  const toolsById = new Map<string, PolicyBackedTool>();
  const capability = (id: string, kind: ToolCapability["kind"], operation: ToolCapability["operations"][number], exposure: ToolCapability["exposure"] = "both"): ToolCapability => ({
    id, kind, operations: [operation], execution: "policy-backed", exposure,
  });
  const tools: ToolRegistry = {
    capabilities: () => [...toolsById.values()].map((tool) => tool.capability),
    register(tool) { if (toolsById.has(tool.capability.id)) throw new Error("duplicate tool"); toolsById.set(tool.capability.id, tool); },
    requirePolicyBackedTool(id) { const tool = toolsById.get(id); if (!tool) throw new Error(`Unknown tool ${id}`); return tool; },
    directToolsAllowedBy(snapshot) { return snapshot.toolIds.filter((id) => tools.requirePolicyBackedTool(id).capability.exposure !== "indirect"); },
    async setIndirectPolicy(id, snapshot) {
      if (hooks.failIndirect && snapshot.toolIds.length) throw new Error("injected indirect synchronization failure");
      assert.equal((await policy.effective(id)).revision, snapshot.revision);
      indirect.set(id, snapshot);
    },
    async dispatch(id, toolId, args, cancellation) {
      const tool = tools.requirePolicyBackedTool(toolId);
      const snapshot = await policy.effective(id);
      if (!snapshot.toolIds.includes(toolId) || indirect.get(id)?.revision !== snapshot.revision) throw new Error("Tool denied by current direct/indirect policy");
      const operation = await tool.describeOperation(id, args);
      const authorization = await policy.authorize(operation, cancellation);
      await policy.revalidate(authorization);
      return tool.execute(authorization, args, cancellation);
    },
  };
  for (const descriptor of [capability("read", "read", "read"), capability("list", "list", "list"), capability("search", "search", "search"),
    capability("write", "write", "write"), capability("bash", "command", "command"), capability("nested", "other", "read", "indirect")]) {
    tools.register({ capability: descriptor,
      async describeOperation(agentId, args) {
        const file = { workspaceId: "workspace", rootId: "files", path: "src/source.ts" };
        return { id: `request-${++requests}`, agentId, toolId: descriptor.id, operation: descriptor.operations[0]!, parameters: args,
          target: descriptor.kind === "command" ? { kind: "command", copyId: `${agentId}-copy`, cwd: { ...file, path: "" } } :
            { kind: "file", copyId: `${agentId}-copy`, file, area: "staged" } };
      },
      async execute(authorization, args) {
        if (descriptor.id === "nested") return tools.dispatch(authorization.request.agentId, typeof args.tool === "string" ? args.tool : "write", {});
        return { text: `${descriptor.id} executed` };
      },
    });
  }
  const baseCeiling = (id: string): PolicySnapshot => ({ schemaVersion: 1, agentId: id, profileId: "workspace", revision: `workspace-${id}`,
    toolIds: tools.capabilities().map((tool) => tool.id), read: rootRules, write: rootRules, command: "allow", commandNetwork: "approved" });
  const ceilingFor = (id: string) => ceilings.get(id) ?? baseCeiling(id);
  const makeCopy = (agentId: string): WorkingCopy => ({ id: `${agentId}-copy`, agentId, workspaceId: "workspace", kind: "directory", revision: "copy-1", baselineRevision: "base-1",
    roots: [{ id: "files", workspaceId: "workspace", writable: true, publishDirectory: directory, stagedDirectory: directory, publishTargetId: "target" }] });
  copies.set("root", makeCopy("root"));
  const makeApprovals = () => createApprovalService({ store, events, onObserverError, authorizeActor: async (actor) => actor === "root",
    currentPolicyRevision: async (id) => (await policy.effective(id)).revision });
  let approvals = makeApprovals();
  const makePolicy = () => createPolicyService({ store, approvals, events, onObserverError, resolveTarget: async (request) => canonical(request),
    workspacePolicyFor: async (id) => ceilingFor(id),
    async onInstalled(snapshot) {
      installed.push(snapshot);
      if (registered.has(snapshot.agentId)) await sessions.setProfile(snapshot.agentId, snapshot.profileId, snapshot.revision);
    },
  });
  const makeSessions = () => createSessionSupervisor({ store, events, onObserverError, policyFor: (id) => policy.effective(id),
    cancelApprovals: (id) => approvals.cancelPendingFor(id),
    async prepareChild(input) {
      const workspace = ceilingFor(input.id);
      const selected = builtinProfiles({ registry: tools, rootIds: ["files"] }, workspace).find((profile) => profile.id === (input.task.profileId ?? input.parent.profileId));
      if (!selected) throw new Error("fixture requires a built-in child bootstrap profile");
      const snapshot = await policy.resolve({ agentId: input.id, selected, workspace, parentCeiling: input.ceiling });
      await policy.install(input.id, snapshot);
      copies.set(input.id, makeCopy(input.id));
      return { policy: snapshot, workingCopyId: `${input.id}-copy`, session: { id: `pi-${input.id}`, file: join(privateStoreDirectory, `${input.id}.jsonl`) } };
    },
  });
  policy = makePolicy();
  let sessions = makeSessions();
  const initialProfile = builtinProfiles({ registry: tools, rootIds: ["files"] }, ceilingFor("root"))[0]!;
  const initial = await policy.resolve({ agentId: "root", selected: initialProfile, workspace: ceilingFor("root") });
  await policy.install("root", initial);
  await sessions.registerRoot({ id: "root", level: 1, task: "profiles test", model: { provider: "test", id: "scripted" }, workspaceId: "workspace", workingCopyId: "root-copy",
    session: { id: "pi-root", file: join(privateStoreDirectory, "root.jsonl") }, profileId: initial.profileId, policyRevision: initial.revision, status: "idle", updatedAt: "2026-01-01T00:00:00Z" });
  registered.add("root");
  await tools.setIndirectPolicy("root", initial);
  const workspace = partialService<WorkspaceService>("workspace", {
    async policyFor(id) { return structuredClone(ceilingFor(id)); },
    async currentWorkingCopy(id) { const copy = copies.get(id); if (!copy) throw new Error("Unknown copy"); return copy; },
    async currentWorkingCopyMetadata(id) { const copy = copies.get(id); if (!copy) throw new Error("Unknown copy"); const { revision: _revision, ...metadata } = copy; return metadata; },
    async readAllowedFile(id, file) {
      const snapshot = await policy.effective(id);
      if (ruleEffect(snapshot.read, file.rootId, file.path) !== "allow") throw new Error("Attachment read denied");
      return { file, copyId: `${id}-copy`, fingerprint: "attachment-v1", sizeBytes: 8, text: "attached", truncated: false };
    },
  });
  const runners = partialService<RunnerRegistry>("runners", {
    for(id) { return partialService<AgentRunner>("runner", { agentId: id, async setVisibleTools(ids) {
      if (hooks.failVisible && ids.length) throw new Error("injected visibility failure");
      visible.set(id, [...ids]);
    } }); },
  });
  const runtimeFor = (id = "root"): HarnessRuntime => {
    const base = testScope();
    const scope: ManagedScope = { ...base, agentId: id, workingCopyId: `${id}-copy`,
      ...(id !== "root" ? { parentId: "root" } : {}), configuration: { ...base.configuration, projectDirectory, privateStoreDirectory } };
    const observedApprovals: ApprovalService = { ...approvals, async recheckPendingFor(agentId, revision) {
      rechecks.push({ agentId, revision }); await approvals.recheckPendingFor(agentId, revision);
    } };
    return { apiVersion: 1, scope, events: events.source, ...testServices({ workspace, tools, runners, approvals: observedApprovals,
      policy: { ...policy, async resolve(input) { await hooks.beforeResolve?.(input.selected); return policy.resolve(input); } },
      sessions: { ...sessions, async setProfile(agentId, profileId, revision) {
        if (hooks.failPersist) throw new Error("injected session persistence failure");
        return sessions.setProfile(agentId, profileId, revision);
      } },
    }) };
  };
  t.after(async () => { await approvals.close(); await store.close(); await rm(directory, { recursive: true, force: true }); });
  return {
    directory, privateStoreDirectory, tools, hooks, visible, indirect, rechecks, installed, events, ceilings, observerErrors,
    get policy() { return policy; }, get sessions() { return sessions; }, get approvals() { return approvals; },
    get runtime() { return runtimeFor(); }, runtimeFor,
    controller(id = "root") { return new ToolProfilesController({ runtime: runtimeFor(id) }); },
    async child() { const group = await sessions.registerGroup("root", [{ task: "child" }], "async"); const id = group.childIds[0]!; registered.add(id); return id; },
    async restart() {
      await approvals.close(); await store.close();
      store = await openMetadataStore({ projectDirectory, privateStoreDirectory });
      approvals = makeApprovals(); policy = makePolicy(); sessions = makeSessions();
      await approvals.recoverAfterRestart(); await sessions.recoverAfterRestart();
    },
    async dispatch(toolId: string, args: JsonObject = {}, id = "root") { return tools.dispatch(id, toolId, args); },
  };
}
