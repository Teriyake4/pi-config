import { createHash } from "node:crypto";
import type { ControlledContextAugmentation } from "../pi/sdk.ts";
import type { PolicyService } from "../policy/index.ts";
import { isPolicyAttenuated, protectedPath, ruleEffect } from "../policy/rules.ts";
import type { AgentRecord, SessionSupervisor } from "../sessions/index.ts";
import { SKILL_PATTERN } from "../sessions/child-options.ts";
import type { WorkspaceService } from "../workspace/index.ts";

/** One receipt-verified ORIGINAL user input of the DIRECT parent (pre-attachment-expansion).
 * Assistant text is never inherited: it can echo attachments, tool results, summaries,
 * inherited context or skills whose dependencies cannot be re-authorized. */
export interface InheritedVisibleEntry { readonly entryId: string; readonly role: "user"; readonly text: string }
/** Result of the fixed direct-parent endpoint. `provenance` binds parent session/copy/policy identity. */
export interface ParentVisibleText {
  readonly parentId: string;
  readonly provenance: string;
  readonly entries: readonly InheritedVisibleEntry[];
  /** Set when the parent has no trustworthy original-user provenance (native root). */
  readonly unavailable?: string;
}

export interface ChildContextPorts {
  readonly sessions: Pick<SessionSupervisor, "requireAgent" | "parentPermissionCeiling">;
  readonly policy: Pick<PolicyService, "effective">;
  readonly workspace: Pick<WorkspaceService, "currentWorkingCopy" | "readAllowedFile" | "policyFor">;
  /** Fixed, self-scoped endpoint: callers pass only the CHILD id; the parent is derived
   * from the broker record. It must authorize visible text against the child's narrowed policy. */
  readonly parentVisibleText?: (childId: string) => Promise<ParentVisibleText>;
  /** Full current ancestor-chain authorization for the CHILD (self-scoped). Defaults to a
   * local walk over `sessions`/`policy`; worker processes use a broker-side endpoint
   * because they cannot read ancestor records. */
  readonly verifyChain?: (childId: string) => Promise<void>;
}

/** Every link child→…→root: saved revision matches the installed policy, each policy is
 * attenuated below its parent's CURRENT policy and its inherited ceiling. */
export async function verifyAncestorChain(ports: { sessions: Pick<SessionSupervisor, "requireAgent" | "parentPermissionCeiling">; policy: Pick<PolicyService, "effective"> }, childId: string): Promise<void> {
  let agent = await ports.sessions.requireAgent(childId);
  let policy = await ports.policy.effective(agent.id);
  const seen = new Set<string>();
  while (true) {
    if (seen.has(agent.id) || seen.size > 3) deny("invalid ancestor chain");
    seen.add(agent.id);
    if (policy.agentId !== agent.id || policy.revision !== agent.policyRevision) deny(`policy binding for ${agent.level === 1 ? "root" : "an ancestor"} changed`);
    if (!agent.parentId) { if (agent.level !== 1) deny("invalid ancestor chain"); return; }
    const parent = await ports.sessions.requireAgent(agent.parentId);
    const parentPolicy = await ports.policy.effective(parent.id);
    const ceiling = await ports.sessions.parentPermissionCeiling(agent.id);
    if (parent.level + 1 !== agent.level || !ceiling || ceiling.agentId !== parent.id || !isPolicyAttenuated(policy, ceiling) || !isPolicyAttenuated(policy, parentPolicy)) deny("ancestor authority narrowed below a descendant");
    agent = parent; policy = parentPolicy;
  }
}

export const INHERITED_CONTEXT_MAX_BYTES = 256 * 1024;
export const SKILL_MAX_BYTES = 64 * 1024;
export const SKILLS_MAX_BYTES = 256 * 1024;
export const SKILL_LOCATIONS = [".pi/skills", ".agents/skills"] as const;

export class ChildContextError extends Error { override name = "ChildContextError"; }
const deny = (reason: string): never => { throw new ChildContextError(`Child context withheld: ${reason}`); };
const digest = (value: unknown): string => createHash("sha256").update(JSON.stringify(value)).digest("hex");
type Messages = Parameters<ControlledContextAugmentation>[0];

function validateParentText(value: unknown, parentId: string): ParentVisibleText {
  if (!value || typeof value !== "object") deny("invalid parent text response");
  const data = value as Record<string, unknown>;
  if (data.parentId !== parentId || typeof data.provenance !== "string" || !data.provenance || !Array.isArray(data.entries) || data.entries.length > 100000 ||
      (data.unavailable !== undefined && typeof data.unavailable !== "string")) deny("invalid parent provenance");
  const seen = new Set<string>();
  const entries = (data.entries as unknown[]).map((raw) => {
    const entry = (raw && typeof raw === "object" ? raw : deny("invalid entry")) as Record<string, unknown>;
    if (typeof entry.entryId !== "string" || !entry.entryId || seen.has(entry.entryId) || entry.role !== "user" || typeof entry.text !== "string") deny("invalid entry");
    seen.add(entry.entryId as string);
    return { entryId: entry.entryId as string, role: "user" as const, text: entry.text as string };
  });
  return { parentId, provenance: data.provenance as string, entries, ...(typeof data.unavailable === "string" ? { unavailable: data.unavailable } : {}) };
}

/** Request-local child augmentation for explicit `inheritContext` / `skills` launch options.
 * Nothing it returns is persisted: Pi's transformContext output is a request view only. */
export function createChildContext(ports: ChildContextPorts): (agent: AgentRecord) => ControlledContextAugmentation | undefined {
  return (launched) => {
    const options = launched.childOptions;
    const inherit = options?.inheritContext === true;
    const skills = [...(options?.skills ?? [])];
    if (!launched.parentId || (!inherit && !skills.length)) return undefined;
    for (const skill of skills) if (!SKILL_PATTERN.test(skill)) deny("invalid skill name");
    const parentId = launched.parentId;
    // Pinned on first request of this host lifetime (fresh on resume). Any later difference fails closed.
    let pinned: { policyRevision: string; parentProvenance?: string; inherited?: readonly { entryId: string; hash: string }[]; window?: number; skills?: string } | undefined;

    /** Child authority must still be its exact saved copy, narrowed below parent and workspace ceilings. */
    const authority = async (): Promise<{ copyId: string; revision: string; policy: Awaited<ReturnType<ChildContextPorts["policy"]["effective"]>> }> => {
      const agent = await ports.sessions.requireAgent(launched.id);
      if (agent.parentId !== parentId || agent.session.id !== launched.session.id || agent.session.file !== launched.session.file ||
          agent.workingCopyId !== launched.workingCopyId || agent.workspaceId !== launched.workspaceId ||
          JSON.stringify(agent.childOptions ?? null) !== JSON.stringify(launched.childOptions ?? null)) deny("child resources changed");
      const policy = await ports.policy.effective(agent.id);
      const copy = await ports.workspace.currentWorkingCopy(agent.id);
      if (policy.agentId !== agent.id || policy.revision !== agent.policyRevision || copy.id !== agent.workingCopyId || copy.agentId !== agent.id || copy.workspaceId !== agent.workspaceId) deny("child policy or copy binding changed");
      const ceiling = await ports.sessions.parentPermissionCeiling(agent.id);
      if (!ceiling || ceiling.agentId !== parentId || !isPolicyAttenuated(policy, ceiling) || !isPolicyAttenuated(policy, await ports.workspace.policyFor(agent.id))) deny("child authority is not narrowed below its parent");
      await (ports.verifyChain ?? ((id: string) => verifyAncestorChain(ports, id)))(agent.id);
      if (pinned && pinned.policyRevision !== policy.revision) deny("child policy changed");
      return { copyId: copy.id, revision: policy.revision, policy };
    };

    /** First request pins the parent's visible prefix (provenance + per-entry hashes) and a
     * bounded most-recent window. Later requests re-read through the endpoint and must match. */
    const readInherited = async (): Promise<InheritedVisibleEntry[] | string> => {
      if (!ports.parentVisibleText) deny("no authorized parent text endpoint");
      const response = validateParentText(await ports.parentVisibleText!(launched.id), parentId);
      if (response.unavailable !== undefined) {
        if (response.entries.length) deny("invalid parent provenance");
        if (pinned?.inherited && pinned.parentProvenance !== response.provenance) deny("parent provenance changed");
        if (pinned) pinned = { ...pinned, parentProvenance: response.provenance, inherited: [], window: 0 };
        return response.unavailable;
      }
      const entries = response.entries;
      if (!pinned?.inherited) {
        let bytes = 0, start = entries.length;
        while (start > 0) { const size = Buffer.byteLength(entries[start - 1]!.text); if (bytes + size > INHERITED_CONTEXT_MAX_BYTES) break; bytes += size; start--; }
        pinned = { ...(pinned ?? { policyRevision: "" }), parentProvenance: response.provenance,
          inherited: entries.map((entry) => ({ entryId: entry.entryId, hash: digest(entry) })), window: start };
      } else if (pinned.parentProvenance !== response.provenance || entries.length < pinned.inherited.length ||
          pinned.inherited.some((item, index) => entries[index]!.entryId !== item.entryId || digest(entries[index]) !== item.hash)) deny("parent provenance changed");
      // Later parent growth is ignored; only the pinned window is ever injected.
      return entries.slice(pinned!.window ?? 0, pinned!.inherited!.length).map((entry) => ({ ...entry }));
    };

    const readSkills = async (copyId: string, policy: Awaited<ReturnType<typeof authority>>["policy"]): Promise<{ name: string; text: string }[]> => {
      const copy = await ports.workspace.currentWorkingCopy(launched.id);
      if (copy.id !== copyId) deny("child copy changed");
      const loaded: { name: string; text: string }[] = [];
      let total = 0;
      for (const name of skills) {
        let found: string | undefined;
        search: for (const location of SKILL_LOCATIONS) for (const root of copy.roots) {
          const path = `${location}/${name}/SKILL.md`;
          // Never prompt and never touch protected paths: only already-allowed reads qualify.
          if (protectedPath(path) || ruleEffect(policy.read, root.id, path) !== "allow") continue;
          let read;
          // allowOnly: the workspace itself refuses prompt/deny outcomes (no approval is ever queued).
          try { read = await ports.workspace.readAllowedFile(launched.id, { workspaceId: copy.workspaceId, rootId: root.id, path }, { maxBytes: SKILL_MAX_BYTES, copyId, allowOnly: true }); }
          catch { continue; }
          if (read.truncated || read.file.path !== path || read.file.rootId !== root.id || Buffer.byteLength(read.text) > SKILL_MAX_BYTES || read.text.includes("\u0000")) deny(`skill ${name} is not bounded text`);
          found = read.text; break search;
        }
        if (found === undefined) deny(`skill ${name} is unavailable in the child's staged copy`);
        total += Buffer.byteLength(found!);
        if (total > SKILLS_MAX_BYTES) deny("skills exceed their aggregate budget");
        loaded.push({ name, text: found! });
      }
      return loaded;
    };

    return async (messages: Messages, signal?: AbortSignal): Promise<Messages> => {
      signal?.throwIfAborted();
      const before = await authority();
      pinned ??= { policyRevision: before.revision };
      const sections: string[] = [];
      if (inherit) {
        const shown = await readInherited();
        if (typeof shown === "string") sections.push(`[Inherited parent context unavailable: ${shown}]`);
        else if (shown.length) sections.push(["[Inherited parent context: the direct parent's original user inputs (read-only, this request only; parent replies are not inherited).]",
          ...shown.map((entry) => `user: ${entry.text}`)].join("\n\n"));
      }
      if (skills.length) {
        const loaded = await readSkills(before.copyId, before.policy);
        const hash = digest(loaded);
        if (pinned?.skills !== undefined && pinned.skills !== hash) deny("skill content changed");
        pinned.skills = hash;
        for (const skill of loaded) sections.push(`[Preloaded skill: ${skill.name} (instructions only; grants no tools or permissions)]\n\n${skill.text}`);
      }
      signal?.throwIfAborted();
      const after = await authority();
      if (after.revision !== before.revision || after.copyId !== before.copyId) deny("authority changed during preparation");
      if (!sections.length) return messages;
      const injected = { role: "user", content: [{ type: "text", text: sections.join("\n\n---\n\n") }], timestamp: 0 } as Messages[number];
      return [injected, ...messages];
    };
  };
}

/** A broker-prepared copy cache may only satisfy a request with the SAME strictness:
 * strict requests never silently accept a plain-directory fallback, and a copy prepared
 * strictly must have detached Git lineage. Non-strict requests keep existing behavior. */
export function requireCachedChildCopy<T extends { readonly agentId: string; readonly kind: string }>(copy: T, id: string, preparedStrict: boolean | undefined, options?: { readonly requireDetachedGit?: boolean }): T {
  const strict = options?.requireDetachedGit === true;
  if (copy.agentId !== id) throw new ChildContextError("Cached child copy belongs to another agent.");
  if (strict && !preparedStrict) throw new ChildContextError("Worktree isolation was requested but the cached child copy was prepared without strict Git.");
  if ((strict || preparedStrict) && copy.kind !== "git") throw new ChildContextError("Worktree isolation requires a detached Git child copy; no directory fallback is permitted.");
  return copy;
}
