import { createKeyedLock } from "../../core/locks.ts";
import type { PolicySnapshot, ToolProfile } from "../../core/policy/index.ts";
import type { HarnessRuntime } from "../../core/runtime/index.ts";

import type { AgentId, PolicyRevision, ProfileId } from "../../core/types.ts";
import type { ToolCapability } from "../../core/tools/index.ts";
import type { WorkingCopy, WorkspaceService } from "../../core/workspace/index.ts";

import { availableProfile, object, originalAskProfile, profileSwitchAlias, ProfileValidationError, registeredCapabilities, resolveProfileSelector } from "./schema.ts";
import type { ProfileDraft, ProfileValidationContext } from "./schema.ts";
import { ProfileStore } from "./store.ts";

/** Optional dependency injection for tests/adapters; defaults use the shared service contracts. */
export interface ToolProfilesPorts {
  workspacePolicyFor(agentId: AgentId): Promise<PolicySnapshot>;
  setProfile(agentId: AgentId, profileId: ProfileId, policyRevision: PolicyRevision): Promise<void>;
}

/** Bind through the owning service so backend methods retain their receiver. */
export function requireBackendPorts(runtime: HarnessRuntime): ToolProfilesPorts {
  return {
    workspacePolicyFor: (agentId) => runtime.workspace.policyFor(agentId),
    setProfile: (agentId, profileId, revision) => runtime.sessions.setProfile(agentId, profileId, revision),
  };
}

export interface ToolProfilesControllerOptions {
  readonly runtime: HarnessRuntime;
  readonly ports?: ToolProfilesPorts;
  readonly store?: ProfileStore;
  readonly signal?: AbortSignal;
}

export interface ActiveProfile {
  readonly selected: ToolProfile;
  readonly effective: PolicySnapshot;
}

export interface ToolProfilesCatalog {
  readonly profiles: readonly ToolProfile[];
  readonly tools: readonly ToolCapability[];
  readonly rootIds: readonly string[];
}

/** Catalog binding needs the copy's roots only, never a scanned revision. A present metadata API is
 * called on the owning workspace (receiver preserved) and its rejection propagates; only runtimes
 * without the API fall back to the full copy. */
function catalogCopy(workspace: WorkspaceService, agentId: AgentId): Promise<Omit<WorkingCopy, "revision">> {
  return workspace.currentWorkingCopyMetadata
    ? workspace.currentWorkingCopyMetadata(agentId)
    : workspace.currentWorkingCopy(agentId);
}

export class ToolProfilesController {
  readonly store: ProfileStore;
  private readonly runtime: HarnessRuntime;
  private readonly ports: ToolProfilesPorts;
  private readonly lock = createKeyedLock();
  private readonly signal: AbortSignal | undefined;

  constructor(options: ToolProfilesControllerOptions) {
    this.runtime = options.runtime;
    this.signal = options.signal;
    this.ports = options.ports ?? requireBackendPorts(options.runtime);
    this.store = options.store ?? new ProfileStore(options.runtime.scope.configuration);
  }

  private async active<T>(action: () => Promise<T>): Promise<T> {
    this.signal?.throwIfAborted();
    const result = await action();
    this.signal?.throwIfAborted();
    return result;
  }

  private async catalog(): Promise<{ context: ProfileValidationContext; workspace: PolicySnapshot; profiles: readonly ToolProfile[] }> {
    const agentId = this.runtime.scope.agentId;
    const [workspace, copy] = await this.active(() => Promise.all([
      this.ports.workspacePolicyFor(agentId), catalogCopy(this.runtime.workspace, agentId),
    ]));
    const external = this.runtime.native?.externalTools;
    const context: ProfileValidationContext = { registry: this.runtime.tools, rootIds: copy.roots.map((root) => root.id),
      ...(external ? { externalToolIds: () => external.inventory().map(({ id }) => id) } : {}) };
    const profiles = await this.active(() => this.store.catalog(context, workspace));
    return { context, workspace, profiles };
  }

  async list(): Promise<readonly ToolProfile[]> {
    return (await this.catalog()).profiles;
  }

  /** Directly callable policy-backed tools and working-copy roots for profile editing. */
  async pickerCatalog(): Promise<ToolProfilesCatalog> {
    const { context, profiles } = await this.catalog();
    return { profiles, tools: registeredCapabilities(context.registry).filter((tool) => tool.exposure !== "indirect"), rootIds: context.rootIds };
  }

  async create(draft: unknown): Promise<ToolProfile> {
    const { context } = await this.catalog();
    return this.active(() => this.store.create(draft, context));
  }

  async duplicate(profileId: ProfileId, name: string): Promise<ToolProfile> {
    const { context, profiles } = await this.catalog();
    return this.active(() => this.store.duplicate(this.require(profiles, profileId), name, context));
  }

  async edit(expected: ToolProfile, draft: ProfileDraft): Promise<ToolProfile> {
    const { context, workspace } = await this.catalog();
    return this.active(() => this.store.update(expected, draft, context, workspace));
  }

  async delete(expected: ToolProfile): Promise<ToolProfile> {
    const { context, profiles } = await this.catalog();
    this.require(profiles, expected.id);
    return this.active(() => this.store.delete(expected, context));
  }

  private require(profiles: readonly ToolProfile[], id: string): ToolProfile {
    const profile = profiles.find((entry) => entry.id === id);
    if (!profile) throw new ProfileValidationError("profileId", `unknown profile ${id}; use /profile list for stable IDs`);
    return profile;
  }

  /** Re-read supervisor metadata, not a process-local or global last-selected preference. */
  async reopen(): Promise<ActiveProfile> {
    return this.change(async () => {
      const profileId = (await this.runtime.sessions.requireAgent(this.runtime.scope.agentId)).profileId;
      const pending = await this.runtime.native?.profiles?.pending();
      if (pending?.blocked) throw new Error(pending.blocked);
      return { profileId, fallbackAsk: pending?.fallbackAsk === true };
    });
  }

  async activate(profileId: ProfileId): Promise<ActiveProfile> {
    return this.change(async () => ({ profileId }));
  }

  private async fence(): Promise<void> {
    const { runtime } = this;
    const agentId = runtime.scope.agentId;
    const current = await this.active(() => runtime.policy.effective(agentId));
    // No locally invented revisions, policy evaluator, or use of effective policy as the permanent workspace ceiling.
    const closed = await this.active(() => runtime.policy.resolve({ agentId, workspace: current, selected: {
      schemaVersion: 1, id: "minimal", name: "Profile transition", tools: [], read: [], write: [], command: "deny", commandNetwork: "off",
    } }));
    await this.active(() => runtime.policy.install(agentId, closed));
    await this.active(() => runtime.tools.setIndirectPolicy(agentId, closed));
    await this.active(() => runtime.runners.for(agentId).setVisibleTools([]));
    await this.active(() => runtime.approvals.recheckPendingFor(agentId, closed.revision));
  }

  private async change(select: () => Promise<{ profileId: ProfileId; fallbackAsk?: boolean }>): Promise<ActiveProfile> {
    const { runtime } = this;
    const agentId = runtime.scope.agentId;
    return this.lock.withLock(agentId, () => this.active(() => runtime.sessions.withInputLock(agentId, async () => {
      try {
        // Capture durable selection before install hooks can synchronize the transition profile.
        const { profileId, fallbackAsk } = await this.active(select);
        // Freeze authority before any untrusted catalog read or asynchronous profile resolution.
        await this.fence();
        const { context, workspace, profiles } = await this.catalog();
        const selected = fallbackAsk ? originalAskProfile(context, workspace) :
          this.require(profiles, profileId);
        const parentCeiling = await this.active(() => runtime.sessions.parentPermissionCeiling(agentId));
        if (runtime.scope.parentId !== undefined && parentCeiling === undefined) {
          throw new Error("Cannot activate a child profile without its inherited permission ceiling");
        }
        const effective = await this.active(() => runtime.policy.resolve({ agentId, selected: runtime.native?.externalTools ? selected : availableProfile(selected, runtime.tools), workspace,
          ...(parentCeiling === undefined ? {} : { parentCeiling }),
        }));
        if (effective.agentId !== agentId || effective.profileId !== selected.id || !effective.revision.trim()) {
          throw new Error("PolicyService.resolve returned a mismatched profile, agent, or empty revision");
        }
        // install is the authority commit point. Every dispatch/approval must re-read that revision.
        await this.active(() => runtime.policy.install(agentId, effective));
        await this.active(() => runtime.tools.setIndirectPolicy(agentId, effective));
        await this.active(() => runtime.runners.for(agentId).setVisibleTools(runtime.native?.visibleToolIds?.(effective) ?? runtime.tools.directToolsAllowedBy(effective)));
        await this.active(() => runtime.approvals.recheckPendingFor(agentId, effective.revision));
        await this.active(() => this.ports.setProfile(agentId, selected.id, effective.revision));
        return { selected, effective };
      } catch (error) {
        // Session replacement owns disposal; never touch a retired runtime to install another fence.
        if (this.signal?.aborted) throw error;
        // Never roll back to a previously wider profile after a partial failure.
        try { await this.fence(); }
        catch (closingError) {
          throw new AggregateError([error, closingError], "Profile change failed and fail-closed synchronization failed; stop the managed runner");
        }
        throw error;
      }
    })));
  }

  async describe(): Promise<string> {
    const [profiles, effective] = await this.active(() => Promise.all([this.list(), this.runtime.policy.effective(this.runtime.scope.agentId)]));
    const selected = profiles.find((entry) => entry.id === effective.profileId);
    // A deleted/invalid active profile is reported, never re-resolved; the installed policy stays authoritative.
    return this.render(selected?.name ?? "unavailable", effective);
  }

  format({ selected, effective }: ActiveProfile): string {
    return this.render(selected.name, effective, selected.id);
  }

  private render(name: string, effective: PolicySnapshot, id: string = effective.profileId): string {
    const external = this.runtime.native?.externalTools?.visibleNames(effective) ?? [];
    return `Profile: ${name} [${id}]\nPolicy: ${effective.revision}\nCallable tools: ${effective.toolIds.join(", ") || "none"}${external.length ? `\nExtension tools (not sandboxed): ${external.join(", ")}` : ""}\nCommands: ${effective.command}; network: ${effective.commandNetwork}\nRead rules: ${effective.read.length}; write rules: ${effective.write.length}${effective.parentCeilingRevision ? `\nParent ceiling: ${effective.parentCeilingRevision}` : ""}`;
  }

  async command(args: string): Promise<string> {
    this.signal?.throwIfAborted();
    const input = args.trim();
    if (!input || input === "show") return this.describe();
    if (input === "list" || input === "ls") {
      const effective = await this.runtime.policy.effective(this.runtime.scope.agentId);
      return (await this.list()).map((profile) => `${profile.id === effective.profileId ? "*" : " "} ${profile.id} — ${profile.name} (${profile.tools.length} tools)`).join("\n");
    }
    if (input === "reload") return this.format(await this.reopen());
    const switchId = profileSwitchAlias(input);
    if (switchId) {
      // Resolve once, outside the lock: invalid input must not fence the agent.
      return this.format(await this.activate(this.require(await this.list(), switchId).id));
    }
    const match = /^(\S+)(?:\s+([\s\S]+))?$/u.exec(input);
    const action = match?.[1];
    const rest = match?.[2]?.trim() ?? "";

    if (action === "duplicate") {
      const duplicate = /^(\S+)\s+([\s\S]+)$/u.exec(rest);
      if (duplicate?.[1] && duplicate[2]) {
        const source = resolveProfileSelector(await this.list(), duplicate[1]);
        const profile = await this.duplicate(source.id, duplicate[2]);
        return `Created ${profile.name} [${profile.id}]. Use /profile ${profile.id} to activate.`;
      }
    }
    if (action === "create" && rest) {
      let draft: unknown;
      if (rest.startsWith("{")) {
        try { draft = JSON.parse(rest); }
        catch (error) { throw new ProfileValidationError("draft", `invalid JSON: ${error instanceof Error ? error.message : String(error)}`); }
        object(draft, "draft", ["name", "tools", "read", "write", "command", "commandNetwork"]);
      } else {
        const minimal = this.require(await this.list(), "minimal");
        draft = { name: rest, tools: [], read: minimal.read, write: [], command: "deny", commandNetwork: "off" };
      }
      const profile = await this.create(draft);
      return `Created ${profile.name} [${profile.id}]. Use /profile ${profile.id} to activate.`;
    }
    if (action !== "create" && action !== "duplicate") {
      // Resolve unknown/ambiguous names before change(): its fence is deny-all.
      const profile = resolveProfileSelector(await this.list(), input);
      return this.format(await this.activate(profile.id));
    }
    throw new Error("Usage: /profile [<id or name>|show|list|reload|switch <id>|create <name or JSON draft>|duplicate <id> <name>]");
  }
}
