import { requireSessionFile } from "../../core/types.ts";
import { randomUUID } from "node:crypto";
import { ContractError } from "../../core/errors.ts";
import { fingerprintJson } from "../../core/policy/bindings.ts";
import { isPolicyAttenuated } from "../../core/policy/rules.ts";
import { SUBAGENTS_CAPABILITY_ID, SUBAGENT_TOOL_NAMES } from "../../core/tools/index.ts";
import type { PolicyBackedTool, SubagentToolName } from "../../core/tools/index.ts";
import type { AgentRecord, ChildTask, ConsumeReceipt, RunOutcome, SpawnMode, TranscriptIndex } from "../../core/sessions/index.ts";
import type { ChildRunMetrics } from "../../core/runtime/index.ts";
import type { JsonObject, JsonValue, ModelSelection } from "../../core/types.ts";
import {
  CHILD_NAME_MAX, CHILD_NAME_PATTERN, MAX_CONTEXT_TOKENS_LIMIT, MAX_TURNS_LIMIT, RESERVED_CHILD_NAMES, SKILL_NAME_MAX, SKILL_PATTERN, SKILLS_MAX,
  normalizeChildOptions, validateChildName,
} from "../../core/sessions/child-options.ts";
import { SubagentController } from "./controller.ts";
import type { ChildResult, SubagentServices } from "./controller.ts";

export const SUBAGENTS_TOOL_ID = SUBAGENTS_CAPABILITY_ID;
export { SUBAGENT_TOOL_NAMES };
export const LIST_MODELS_LIMIT = 50;
export const LIST_MODELS_QUERY_MAX = 200;
export const DESCRIPTION_MAX = 200;
/** Parse caps on execution-affecting fields: every accepted request fits APPROVAL_DESCRIPTION_MAX in full. */
export const MODEL_MAX = 256;
export const PROFILE_ID_MAX = 128;
/** Hard cap on prompt/message size: approval shows the complete payload, so it must stay displayable. */
export const PAYLOAD_MAX = 64_000;
function payload(value: JsonValue | undefined, field: string): string {
  const text = string(value, field);
  if (text.length > PAYLOAD_MAX) throw new ContractError(`Invalid ${field}; at most ${PAYLOAD_MAX} characters.`);
  return text;
}
export const VERBOSE_TRANSCRIPT_MAX = 20_000;
export const VERBOSE_MESSAGE_MAX = 1_000;

const nameSchema = { type: "string", pattern: CHILD_NAME_PATTERN.source, maxLength: CHILD_NAME_MAX, not: { enum: ["main"] } };

/** Flat JSON schemas of the four Pi tools backed by the single `subagents` policy capability. */
export const subagentToolParameters = {
  agent: {
    type: "object", additionalProperties: false, required: ["prompt"],
    properties: {
      prompt: { type: "string", minLength: 1, maxLength: PAYLOAD_MAX, description: "Full instructions for the subagent (or, with resume, the next message to it)." },
      description: { type: "string", minLength: 1, maxLength: DESCRIPTION_MAX, description: "Short 3–5 word label shown in the UI. Required unless resume is set." },
      name: { ...nameSchema, description: "Optional stable lowercase slug for @mentions and later references; unique within this agent tree. Generated from description when omitted." },
      model: { type: "string", minLength: 3, maxLength: MODEL_MAX, description: "Optional \"provider/id\" from list_models (split on the first \"/\"). Omit to inherit the parent's model." },
      run_in_background: { type: "boolean", default: false, description: "false (default) waits for the result; true returns immediately and delivers the result later (after your current turn, or before your next prompt)." },
      resume: { ...nameSchema, description: "Name of a settled agent you own; continues its saved conversation with prompt. Do not combine with spawn-only fields." },
      max_turns: { type: "integer", minimum: 1, maximum: MAX_TURNS_LIMIT },
      max_context_tokens: { type: "integer", minimum: 1, maximum: MAX_CONTEXT_TOKENS_LIMIT },
      inherit_context: { type: "boolean", description: "Give the subagent your verified original user inputs (per request, never stored). Parent replies, tool output and attachments are not inherited; unavailable for the native Pi root." },
      isolation: { type: "string", enum: ["worktree"], description: "Require a detached Git worktree for every root; fails instead of falling back." },
      profile: { type: "string", minLength: 1, maxLength: PROFILE_ID_MAX, description: "Tool profile ID for the subagent (never wider than yours)." },
      skills: { type: "array", maxItems: SKILLS_MAX, uniqueItems: true, items: { type: "string", pattern: SKILL_PATTERN.source, maxLength: SKILL_NAME_MAX }, description: "Exact skill names to preload." },
    },
  },
  steer_subagent: {
    type: "object", additionalProperties: false, required: ["agent", "message"],
    properties: {
      agent: { ...nameSchema, description: "Name of a running agent you own." },
      message: { type: "string", minLength: 1, maxLength: PAYLOAD_MAX, description: "Message delivered into the agent's current run." },
    },
  },
  get_subagent_result: {
    type: "object", additionalProperties: false, required: ["agent"],
    properties: {
      agent: { ...nameSchema, description: "Name of an agent you own." },
      wait: { type: "boolean", default: false, description: "Block until the agent settles." },
      verbose: { type: "boolean", default: false, description: "Append a capped transcript of recent messages." },
    },
  },
  list_models: {
    type: "object", additionalProperties: false,
    properties: {
      query: { type: "string", minLength: 1, maxLength: LIST_MODELS_QUERY_MAX, description: "Optional case-insensitive text matched against provider/id." },
    },
  },
} as const satisfies Record<SubagentToolName, JsonObject>;

export const subagentToolDescriptions: Record<SubagentToolName, string> = {
  agent: "Launch one subagent with prompt (levels 1–3), or continue a settled one with resume=<name>. Blocking by default; run_in_background returns immediately and the result is delivered later. Optional model is \"provider/id\" from list_models; otherwise the parent's model is inherited. Child edits are staged for review.",
  steer_subagent: "Send a message to a RUNNING subagent you own (by name); it is delivered into its current run. For a settled agent use agent with resume.",
  get_subagent_result: "Show a subagent's status and latest result by name. wait blocks until it settles; verbose appends a capped transcript.",
  list_models: "List available models as \"provider/id\" strings for the agent tool's model field (optional query filter; bounded list).",
};

export type AgentCall =
  | { tool: "agent"; kind: "spawn"; mode: SpawnMode; task: ChildTask }
  | { tool: "agent"; kind: "resume"; mode: SpawnMode; agent: string; prompt: string };
export type SubagentCall = AgentCall |
  { tool: "steer_subagent"; agent: string; message: string } |
  { tool: "get_subagent_result"; agent: string; wait: boolean; verbose: boolean } |
  { tool: "list_models"; query?: string };

/** Lifetime/session-bound read of the public available chat-model snapshot (exact pairs only). */
export type SubagentModelCatalog = () => { readonly available: readonly ModelSelection[]; readonly current?: ModelSelection };
/** Optional read-only observers for get_subagent_result. */
/** One consume attempt: whether it created the in-memory cancel, and the durable receipt. */
export interface ConsumeAttempt { readonly created: boolean; readonly receipt: ConsumeReceipt }
export interface SubagentObservers {
  metrics?(agentId: string): ChildRunMetrics | undefined;
  readonly transcripts?: TranscriptIndex;
  /** Cancel-on-read of an exact run's pending notification, durable before it resolves; called only right before return. */
  consume?(parentId: string, agentId: string, runId: string): Promise<ConsumeAttempt>;
  /** Roll back exactly this consume attempt (read not returned); never undoes an earlier successful read. */
  unconsume?(parentId: string, agentId: string, runId: string, attempt: ConsumeAttempt): Promise<void>;
  /** Serializes consume -> durable write -> final checks -> return-or-rollback per exact (parent, child, run). */
  serialize?<T>(parentId: string, agentId: string, runId: string, fn: () => Promise<T>): Promise<T>;
}

const LIST_HINT = "Use list_models (optionally with query) to find an exact \"provider/id\".";
const SPAWN_ONLY = ["description", "name", "model", "profile", "skills", "isolation", "inherit_context", "max_turns", "max_context_tokens"];
const STOPWORDS = new Set(["a", "an", "the", "for", "of", "to", "and", "in", "on", "with", "my", "this", "that"]);
const ACTIVE: readonly string[] = ["starting", "running", "waiting-approval", "stopping"];

function readCatalog(catalog: SubagentModelCatalog | undefined): ReturnType<SubagentModelCatalog> {
  if (!catalog) throw new ContractError("No model catalog is bound to this session; model selection is unavailable.");
  return catalog();
}
function sameModel(a: ModelSelection, b: ModelSelection): boolean { return a.provider === b.provider && a.id === b.id; }
function modelText(model: ModelSelection): string { return `${model.provider}/${model.id}`; }
function object(value: unknown): value is JsonObject {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
function string(value: JsonValue | undefined, name: string): string {
  if (typeof value !== "string" || !value.trim()) throw new ContractError(`Invalid ${name}.`);
  return value;
}
function bool(value: JsonValue | undefined, name: string): boolean {
  if (value === undefined) return false;
  if (typeof value !== "boolean") throw new ContractError(`Invalid ${name}; expected a boolean.`);
  return value;
}
function keys(tool: string, args: JsonObject, allowed: readonly string[]): void {
  const extra = Object.keys(args).find((key) => !allowed.includes(key));
  if (extra !== undefined) throw new ContractError(`Unexpected ${tool} argument: ${extra}.`);
}

/** Split "provider/id" on the FIRST "/" (ids may themselves contain "/"). */
export function parseModelString(value: JsonValue | undefined): ModelSelection {
  if (typeof value !== "string") throw new ContractError(`Invalid model; expected "provider/id". ${LIST_HINT}`);
  if (value.length > MODEL_MAX) throw new ContractError(`Invalid model; at most ${MODEL_MAX} characters.`);
  const slash = value.indexOf("/");
  const provider = slash < 0 ? "" : value.slice(0, slash);
  const id = slash < 0 ? "" : value.slice(slash + 1);
  if (!provider.trim() || !id.trim()) throw new ContractError(`Invalid model "${value}"; expected "provider/id". ${LIST_HINT}`);
  return { provider, id };
}

/** Deterministic slug from a short description; the supervisor appends -2, -3… on collision. */
export function autoChildName(description: string): string {
  const words = description.toLowerCase().split(/[^a-z0-9]+/).filter((word) => word && !STOPWORDS.has(word));
  // Leading digits cannot start a slug; drop them from the first word.
  const kept = words.slice(0, 4).map((word, index) => index === 0 ? word.replace(/^[0-9]+/, "") : word).filter(Boolean);
  while (kept.length > 1 && kept.join("-").length > CHILD_NAME_MAX) kept.pop();
  const slug = kept.join("-").slice(0, CHILD_NAME_MAX).replace(/-+$/, "");
  return slug && CHILD_NAME_PATTERN.test(slug) && !RESERVED_CHILD_NAMES.includes(slug) ? slug : "agent";
}

function parseAgent(args: JsonObject): AgentCall {
  keys("agent", args, Object.keys(subagentToolParameters.agent.properties));
  const prompt = payload(args.prompt, "prompt");
  const mode: SpawnMode = bool(args.run_in_background, "run_in_background") ? "async" : "blocking";
  if (args.resume !== undefined) {
    const extra = SPAWN_ONLY.find((key) => args[key] !== undefined);
    if (extra) throw new ContractError(`"${extra}" only applies when launching a new agent; it cannot be combined with resume.`);
    return { tool: "agent", kind: "resume", mode, agent: validateChildName(args.resume), prompt };
  }
  if (args.description === undefined) throw new ContractError("description is required (a short 3–5 word label) unless resume is set.");
  const description = string(args.description, "description");
  if (description.length > DESCRIPTION_MAX) throw new ContractError(`Invalid description; at most ${DESCRIPTION_MAX} characters.`);
  let task: ChildTask = { task: prompt, description };
  task = args.name !== undefined ? { ...task, name: validateChildName(args.name) } : { ...task, autoName: autoChildName(description) };
  if (args.model !== undefined) task = { ...task, model: parseModelString(args.model) };
  if (args.profile !== undefined) {
    const profile = string(args.profile, "profile");
    if (profile.length > PROFILE_ID_MAX) throw new ContractError(`Invalid profile; at most ${PROFILE_ID_MAX} characters.`);
    task = { ...task, profileId: profile };
  }
  const options = normalizeChildOptions({
    ...(args.inherit_context === undefined ? {} : { inheritContext: args.inherit_context }),
    ...(args.skills === undefined ? {} : { skills: args.skills }),
    ...(args.isolation === undefined ? {} : { isolation: args.isolation }),
    ...(args.max_turns === undefined ? {} : { maxTurns: args.max_turns }),
    ...(args.max_context_tokens === undefined ? {} : { maxContextTokens: args.max_context_tokens }),
  });
  return { tool: "agent", kind: "spawn", mode, task: options ? { ...task, ...options } : task };
}

/** Parse one Pi tool call (the public flat schema) into a typed call. */
export function parseSubagentCall(tool: string, args: JsonObject): SubagentCall {
  switch (tool) {
    case "agent": return parseAgent(args);
    case "steer_subagent":
      keys(tool, args, ["agent", "message"]);
      return { tool, agent: validateChildName(args.agent), message: payload(args.message, "message") };
    case "get_subagent_result":
      keys(tool, args, ["agent", "wait", "verbose"]);
      return { tool, agent: validateChildName(args.agent), wait: bool(args.wait, "wait"), verbose: bool(args.verbose, "verbose") };
    case "list_models": {
      keys(tool, args, ["query"]);
      if (args.query === undefined) return { tool };
      const query = string(args.query, "query");
      if (query.length > LIST_MODELS_QUERY_MAX) throw new ContractError(`Invalid query; at most ${LIST_MODELS_QUERY_MAX} characters.`);
      return { tool, query };
    }
    default: throw new ContractError("Unknown subagent tool.");
  }
}

/** Internal policy-registry envelope: `{ tool, input }` dispatched to the `subagents` capability. */
export function subagentEnvelope(tool: SubagentToolName, input: JsonObject): JsonObject {
  return { tool, input };
}
function parseEnvelope(args: JsonObject): SubagentCall {
  keys("subagents", args, ["tool", "input"]);
  if (typeof args.tool !== "string" || !(SUBAGENT_TOOL_NAMES as readonly string[]).includes(args.tool) || !object(args.input)) {
    throw new ContractError("Invalid subagent tool call.");
  }
  return parseSubagentCall(args.tool, args.input);
}

/** Bounded, credential-free projection of the bound available snapshot as "provider/id" strings. */
export function listSubagentModels(catalog: SubagentModelCatalog | undefined, query?: string): JsonObject {
  const { available, current } = readCatalog(catalog);
  const needle = query?.toLowerCase();
  const matched = needle === undefined ? available : available.filter((model) => modelText(model).toLowerCase().includes(needle));
  const models = matched.slice(0, LIST_MODELS_LIMIT).map(modelText);
  const parentDefault = current && available.some((model) => sameModel(model, current)) ? modelText(current) : null;
  return {
    models, matched: matched.length, available: available.length, limit: LIST_MODELS_LIMIT, truncated: matched.length > models.length,
    ...(query === undefined ? {} : { query }), default: parentDefault,
    note: "Omit model to inherit the parent's model (default). " +
      (matched.length > models.length ? `Showing ${models.length} of ${matched.length}; pass a narrower query to search more.` : "Pass query to filter."),
  };
}

function distance(a: string, b: string): number {
  const row = Array.from({ length: b.length + 1 }, (_, index) => index);
  for (let i = 1; i <= a.length; i++) {
    let previous = row[0]!;
    row[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const saved = row[j]!;
      row[j] = Math.min(row[j]! + 1, row[j - 1]! + 1, previous + (a[i - 1] === b[j - 1] ? 0 : 1));
      previous = saved;
    }
  }
  return row[b.length]!;
}
/** Up to five available models closest to the requested one. */
export function closeModels(available: readonly ModelSelection[], requested: ModelSelection, limit = 5): string[] {
  const wanted = modelText(requested).toLowerCase();
  const id = requested.id.toLowerCase();
  return available.map((model) => {
    const text = modelText(model).toLowerCase();
    const contains = text.includes(id) || id.includes(model.id.toLowerCase());
    return { text: modelText(model), score: (contains ? 0 : 1000) + distance(wanted, text) };
  }).sort((a, b) => a.score - b.score || a.text.localeCompare(b.text)).slice(0, limit).map((row) => row.text);
}

function oneLine(text: string): string { return text.replace(/\s+/g, " ").trim(); }
function label(agent: Pick<AgentRecord, "name" | "description">): string {
  const name = agent.name ?? "subagent";
  return agent.description ? `${name} (${oneLine(agent.description)})` : name;
}
/** Replace internal identifiers in user-facing text. */
function scrub(text: string, replacements: ReadonlyMap<string, string>): string {
  let out = text;
  for (const [id, name] of replacements) if (id) out = out.split(id).join(name);
  return out;
}
function outcomeText(outcome: RunOutcome | undefined, error: string | undefined): string {
  if (!outcome) return error ? `Error: ${error}` : "";
  return `${outcome.summary}${outcome.error && outcome.error !== outcome.summary ? `\nError: ${outcome.error}` : ""}`;
}
function cap(text: string, max: number): string {
  if (text.length <= max) return text;
  // The notice counts toward `max`: the rendered body never exceeds the per-message limit.
  const notice = (omitted: number) => `… [truncated ${omitted} chars]`;
  let keep = Math.max(0, max - notice(text.length).length);
  while (keep > 0 && keep + notice(text.length - keep).length > max) keep--;
  return `${text.slice(0, keep)}${notice(text.length - keep)}`.slice(0, max);
}
function duration(ms: number): string {
  return ms < 1000 ? `${ms}ms` : ms < 60_000 ? `${(ms / 1000).toFixed(1)}s` : `${Math.floor(ms / 60_000)}m${Math.round((ms % 60_000) / 1000)}s`;
}

/**
 * Capped, recency-preserving transcript. The whole rendered string (role labels, notices and
 * separators included) is ≤ max chars; each message body is ≤ per chars. `earlierDropped` marks
 * that the source read already omitted older messages.
 */
export function capTranscript(messages: readonly { role: string; text: string }[], max = VERBOSE_TRANSCRIPT_MAX, per = VERBOSE_MESSAGE_MAX, earlierDropped = false): string {
  // One backward pass: every label, per-message truncation notice, separator and the omission
  // notice is charged to `max`. Linear in the number of messages.
  const notice = (omitted: number): string | undefined =>
    omitted ? `[${omitted} earlier message${omitted === 1 ? "" : "s"} omitted]` : earlierDropped ? "[earlier messages omitted]" : undefined;
  const kept: string[] = [];
  let used = 0;
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index]!;
    const line = `${message.role}: ${cap(message.text, per)}`;
    const next = used + line.length + (kept.length ? 1 : 0);
    const head = notice(index);
    if (next + (head ? head.length + 1 : 0) > max) break;
    kept.push(line); used = next;
  }
  const head = notice(messages.length - kept.length);
  const out = [...(head ? [head] : []), ...kept.reverse()].join("\n");
  return out.length > max ? out.slice(0, max) : out;
}

export function createSubagentsTool(controller: SubagentController, services: SubagentServices, models?: SubagentModelCatalog, observers: SubagentObservers = {}): PolicyBackedTool {
  const owned = async (parentId: string, name: string): Promise<AgentRecord> => {
    const agents = await services.sessions.listAgents(services.scope.rootAgentId);
    const found = agents.find((agent) => agent.parentId === parentId && agent.name === name);
    if (!found) throw new ContractError(`No agent named "${name}" is owned by you.`);
    const child = await controller.ownedChild(parentId, found.id);
    if (child.name !== name) throw new ContractError("Agent identity changed.");
    return child;
  };
  const statusLine = (agent: AgentRecord): string => {
    const parts = [`Agent ${label(agent)}: ${agent.status}`];
    const metrics = agent.lastRunId || agent.activeRunId ? observers.metrics?.(agent.id) : undefined;
    if (metrics && (metrics.runId === agent.activeRunId || metrics.runId === agent.lastRunId)) {
      parts.push(`${metrics.toolUses} tool use${metrics.toolUses === 1 ? "" : "s"}`, `${metrics.tokens} tokens`);
      if (metrics.endedAt !== undefined || ACTIVE.includes(agent.status)) parts.push(duration(Math.max(0, (metrics.endedAt ?? Date.now()) - metrics.startedAt)));
    }
    return parts.join(" · ");
  };
  const childText = async (result: ChildResult, mode: SpawnMode, kind: string): Promise<string> => {
    const agent = await services.sessions.requireAgent(result.childId);
    // Redact both the allocated run ID and the outcome's own run ID (they can differ, e.g. on resume).
    const runIds = [result.runId, result.outcome?.runId].filter((id): id is string => !!id);
    const names = new Map([[result.childId, agent.name ?? "subagent"], ...runIds.map((id) => [id, "run"] as [string, string])]);
    if (result.error && !result.outcome) return scrub(`Agent ${label(agent)} ${kind} failed: ${result.error}`, names);
    if (!result.outcome) {
      return mode === "async"
        ? `Agent ${label(agent)} ${kind} in the background. Its result will be delivered when it finishes; use get_subagent_result with agent "${agent.name}" to check.`
        : `Agent ${label(agent)}: ${result.receipt?.disposition ?? agent.status}.`;
    }
    return scrub(`Agent ${label(agent)} ${result.outcome.status}.\n${outcomeText(result.outcome, result.error)}\nChanges remain staged in the child; review and explicitly merge them.`, names);
  };
  /** Policy-checked tail read, redacted before budgeting so the rendered text stays ≤ max. */
  const transcript = async (agent: AgentRecord, parentId: string, names: ReadonlyMap<string, string>, max: number, signal?: AbortSignal): Promise<string> => {
    const index = observers.transcripts;
    const fallback = (text: string) => text.slice(0, Math.max(0, max));
    if (!index?.readVisibleMessagesTailThrough) return fallback("Transcript unavailable.");
    try {
      await index.requireReadable(parentId, agent.id);
      signal?.throwIfAborted();
      const through = await index.lastCompletedEntry(parentId, agent.id);
      signal?.throwIfAborted();
      const read = await index.readVisibleMessagesTailThrough(parentId, agent.id, through, 512 * 1024);
      signal?.throwIfAborted();
      const messages = read.messages.map((message) => ({ role: message.role, text: scrub(message.text, names) }));
      return capTranscript(messages, max, VERBOSE_MESSAGE_MAX, read.truncated) || fallback("No completed visible messages.");
    } catch (error) {
      if (signal?.aborted) throw error;
      return fallback("Transcript unavailable.");
    }
  };

  /** The resolved child bound into the authorized request (and so into any approval). */
  const pinOf = (agent: AgentRecord): JsonObject => ({
    id: agent.id, name: agent.name ?? null, sessionId: agent.session.id, sessionFile: agent.session.file ?? null,
    activeRunId: agent.activeRunId ?? null, lastRunId: agent.lastRunId ?? null,
  });
  const referenceOf = (call: SubagentCall): string | undefined =>
    call.tool === "agent" ? call.kind === "resume" ? call.agent : undefined : call.tool === "list_models" ? undefined : call.agent;

  return {
    capability: { id: SUBAGENTS_TOOL_ID, kind: "delegate", operations: ["delegate"], execution: "policy-backed", exposure: "direct" },
    async describeOperation(agentId, args) {
      const call = parseEnvelope(args);
      if (agentId !== services.scope.agentId) throw new ContractError("Subagent tools belong to another agent.");
      const copy = await services.workspace.currentWorkingCopy(agentId);
      const root = copy.roots[0];
      if (!root) throw new ContractError("Delegation requires a permitted workspace root.");
      // Resolve the referenced child BEFORE authorization: the exact child, saved session and run
      // are part of the bound request, so an approval can never be replayed against another run.
      const reference = referenceOf(call);
      const child = reference === undefined ? undefined : pinOf(await owned(agentId, reference));
      const requester = (await services.sessions.requireAgent(agentId)).name ?? (agentId === services.scope.rootAgentId ? "main agent" : "subagent");
      // Reuse the workspace broker's pinned-directory reference, not the shell operation.
      return {
        id: randomUUID(), agentId, toolId: SUBAGENTS_TOOL_ID, operation: "delegate",
        target: { kind: "command", copyId: copy.id, cwd: { workspaceId: copy.workspaceId, rootId: root.id, path: "" } },
        parameters: { ...structuredClone(args), requester, ...(child ? { child } : {}) },
      };
    },
    async execute(authorization, args, cancellation) {
      cancellation?.signal?.throwIfAborted();
      const call = parseEnvelope(args);
      const request = authorization.request;
      // The shared registry binds both the described parameters and the complete raw call.
      // Compare the expected shape without rewriting the broker-issued proof (its identity matters).
      const { child: pin, requester, ...described } = request.parameters;
      const parameters = Object.hasOwn(described, "arguments") ? { ...args, arguments: args } : args;
      const reference = referenceOf(call);
      // Running at resolution (bound in the request): resume never dispatches, even if it settled since.
      if (call.tool === "agent" && call.kind === "resume" && object(pin) && pin.activeRunId !== null) {
        throw new ContractError("Agent is still running; use steer_subagent to message it.");
      }
      if (request.agentId !== services.scope.agentId || request.toolId !== SUBAGENTS_TOOL_ID || typeof requester !== "string" ||
          request.operation !== "delegate" || fingerprintJson(described) !== fingerprintJson(parameters) ||
          (reference === undefined) !== (pin === undefined) || (pin !== undefined && (!object(pin) || pin.name !== reference))) {
        throw new ContractError("Subagent authorization is stale or does not match this call.");
      }
      // Recheck the bound child (never re-resolve the name): same child, saved session and run.
      const recheckChild = async (): Promise<AgentRecord> => {
        const agent = await controller.ownedChild(request.agentId, String((pin as JsonObject).id));
        const now = pinOf(agent), bound = pin as JsonObject;
        // Steer/resume: the exact bound run. get_subagent_result: same child + session; its pinned-run
        // rereads below reject a newer run (a pinned run that merely settled is still the same run).
        const same = call.tool === "get_subagent_result"
          ? now.id === bound.id && now.name === bound.name && now.sessionId === bound.sessionId && now.sessionFile === bound.sessionFile
          : fingerprintJson(now) === fingerprintJson(bound);
        if (!same) throw new ContractError("Agent identity or run changed since this call was authorized.");
        return agent;
      };
      const target = pin === undefined ? undefined : await recheckChild();
      const readOnly = call.tool === "list_models" || call.tool === "get_subagent_result";
      // The controller invokes this under its input locks, just before accepting the action.
      // Every subagent tool runs the same authority checks and consumes the same single-use proof.
      // Caller's current capability + ancestry (no prompting, no proof); returns the ancestor fence.
      const checkAuthority = async (): Promise<{ agentId: string; revision: string } | undefined> => {
        cancellation?.signal?.throwIfAborted();
        const [current, copy, parent] = await Promise.all([
          services.policy.effective(request.agentId), services.workspace.currentWorkingCopy(request.agentId),
          services.sessions.requireAgent(request.agentId),
        ]);
        if (parent.level >= 3) throw new ContractError("Leaf children cannot delegate.");
        const root = copy.roots[0];
        if (current.agentId !== request.agentId || copy.agentId !== request.agentId || !root ||
            copy.id !== parent.workingCopyId || copy.id !== services.scope.workingCopyId || copy.workspaceId !== parent.workspaceId ||
            parent.parentId !== services.scope.parentId || parent.policyRevision !== current.revision ||
            authorization.policyRevision !== current.revision || !current.toolIds.includes(SUBAGENTS_TOOL_ID) ||
            request.target.kind !== "command" || request.target.copyId !== copy.id ||
            request.target.cwd.workspaceId !== copy.workspaceId || request.target.cwd.rootId !== root.id || request.target.cwd.path !== "" ||
            fingerprintJson(authorization.target.reference) !== fingerprintJson(request.target)) {
          throw new ContractError("Subagent authorization is stale or does not match this call.");
        }
        let ancestorFence: { agentId: string; revision: string } | undefined;
        if (parent.parentId) {
          const [ancestor, ceiling, inherited] = await Promise.all([
            services.sessions.requireAgent(parent.parentId), services.policy.effective(parent.parentId),
            services.sessions.parentPermissionCeiling(parent.id),
          ]);
          if (parent.level !== 2 || ancestor.level !== 1 || ancestor.id !== services.scope.rootAgentId ||
              ancestor.workspaceId !== copy.workspaceId || ceiling.agentId !== ancestor.id || ceiling.revision !== ancestor.policyRevision ||
              !inherited || inherited.agentId !== ancestor.id || !isPolicyAttenuated(current, inherited) || !isPolicyAttenuated(current, ceiling)) {
            throw new ContractError("Current ancestry no longer permits this delegation.");
          }
          ancestorFence = { agentId: ancestor.id, revision: ceiling.revision };
        } else if (parent.level !== 1 || parent.id !== services.scope.rootAgentId) {
          throw new ContractError("Invalid delegation ancestry.");
        }
        return ancestorFence;
      };
      const atDispatch = async (): Promise<void> => {
        const ancestorFence = await checkAuthority();
        if (target) await recheckChild();
        if (readOnly) {
          // Read-only tools never request approval nor consume a delegation proof; the effective
          // policy must still include the subagents capability (checked above).
          cancellation?.signal?.throwIfAborted();
          return;
        }
        if (!services.policy.consumeDelegationProof) throw new ContractError("Policy broker does not support delegation proofs.");
        await services.policy.consumeDelegationProof(authorization, cancellation, ancestorFence);
        cancellation?.signal?.throwIfAborted();
        // Final synchronous admission, after the last await and right before group registration:
        // an explicit model must be in the bound available physical set; no fallback.
        const requested = call.tool === "agent" && call.kind === "spawn" ? call.task.model : undefined;
        if (requested) {
          const available = readCatalog(models).available;
          if (!available.some((model) => sameModel(model, requested))) {
            const close = closeModels(available, requested);
            throw new ContractError(`Model ${modelText(requested)} is not an available model for children.${close.length ? ` Close matches: ${close.join(", ")}.` : ""} ${LIST_HINT}`);
          }
        }
      };
      const done = (text: string, isError = false) => ({ text, details: { result: text }, ...(isError ? { isError: true } : {}) });
      switch (call.tool) {
        case "list_models": {
          await atDispatch();
          return done(JSON.stringify(listSubagentModels(models, call.query)));
        }
        case "get_subagent_result": {
          const signal = cancellation?.signal;
          await atDispatch();
          signal?.throwIfAborted();
          // Pin the child resolved before authorization was consumed (never re-resolve the name):
          // saved session + run are fixed here and every later read must match this pin.
          const pinned = target!;
          const bound = pin as JsonObject;
          const pinnedRun = typeof bound.activeRunId === "string" ? bound.activeRunId : typeof bound.lastRunId === "string" ? bound.lastRunId : undefined;
          const reread = async (): Promise<AgentRecord> => {
            const agent = await controller.ownedChild(request.agentId, pinned.id);
            signal?.throwIfAborted();
            if (agent.name !== pinned.name || agent.session.id !== pinned.session.id || agent.session.file !== pinned.session.file) throw new ContractError("Agent identity changed.");
            if (agent.activeRunId && agent.activeRunId !== pinnedRun) throw new ContractError("Agent started a newer run; call get_subagent_result again.");
            if (!agent.activeRunId && (agent.lastRunId ?? undefined) !== pinnedRun) throw new ContractError("Agent started a newer run; call get_subagent_result again.");
            return agent;
          };
          const isSettled = (agent: AgentRecord) => !ACTIVE.includes(agent.status) && !agent.activeRunId;
          let agent = await reread();
          while (call.wait && !isSettled(agent)) {
            await new Promise<void>((resolve, reject) => {
              const timer = setTimeout(() => { signal?.removeEventListener("abort", stop); resolve(); }, 200);
              const stop = () => { clearTimeout(timer); reject(signal!.reason); };
              signal?.addEventListener("abort", stop, { once: true });
            });
            agent = await reread();
          }
          const settled = isSettled(agent);
          let outcome = settled && pinnedRun ? await services.sessions.latestOutcome?.(agent.id) : undefined;
          signal?.throwIfAborted();
          if (outcome && (outcome.agentId !== agent.id || outcome.runId !== pinnedRun)) outcome = undefined;
          // The outcome must still belong to the pinned, settled run after the awaited read.
          if (settled) { agent = await reread(); if (!isSettled(agent)) outcome = undefined; }
          const names = new Map([[agent.id, agent.name ?? "subagent"], ...(pinnedRun ? [[pinnedRun, "run"] as [string, string]] : [])]);
          const lines = [statusLine(agent)];
          if (outcome) lines.push(`Result (${outcome.status}):`, outcomeText(outcome, undefined));
          else if (!settled) lines.push("Still running; pass wait: true to block until it settles.");
          else lines.push("No result yet.");
          let text = scrub(lines.join("\n"), names);
          if (call.verbose) {
            const head = `${text}\n\nTranscript:\n`;
            if (head.length >= VERBOSE_TRANSCRIPT_MAX) text = head.slice(0, VERBOSE_TRANSCRIPT_MAX);
            else text = head + await transcript(agent, request.agentId, names, VERBOSE_TRANSCRIPT_MAX - head.length, signal);
            // The transcript read awaited: the pinned session and run must still be the ones shown.
            await reread();
          }
          signal?.throwIfAborted();
          // Last child read first; then the caller's authority/ancestor policy-revision fence. Only once
          // every check passed is the notification cancelled; the durable cancel is part of success:
          // if it fails the tool errors (no result) and the notification stays pending.
          await reread();
          await checkAuthority();
          signal?.throwIfAborted();
          const out = text.length > VERBOSE_TRANSCRIPT_MAX && call.verbose ? text.slice(0, VERBOSE_TRANSCRIPT_MAX) : text;
          if (outcome && settled && pinnedRun) {
            const run = pinnedRun, child = agent.id;
            // Overlapping reads of the same run wait for this one's commit/rollback decision, so a
            // later read never returns on a mark an earlier read then rolls back.
            const decide = async (): Promise<ReturnType<typeof done>> => {
              const attempt: ConsumeAttempt = observers.consume
                ? await observers.consume(request.agentId, child, run)
                : { created: true, receipt: await services.sessions.consumeResult?.(request.agentId, child, run) ?? {} };
              // The write awaited: re-run the final authority fence, then abort check and return with no
              // await in between. On failure no result is returned and only this attempt is rolled back.
              try { await checkAuthority(); signal?.throwIfAborted(); }
              catch (error) {
                if (observers.unconsume) await observers.unconsume(request.agentId, child, run, attempt).catch(() => {});
                else await services.sessions.unconsumeResult?.(request.agentId, child, run, attempt.receipt).catch(() => {});
                throw error;
              }
              return done(out);
            };
            return observers.serialize ? await observers.serialize(request.agentId, child, run, decide) : await decide();
          }
          return done(out);
        }
        case "steer_subagent": {
          const result = await controller.steer(request.agentId, target!.id, call.message, cancellation, atDispatch,
            { run: target!.activeRunId ?? null, session: { id: target!.session.id, file: requireSessionFile(target!.session) } });
          if (result.error) return done(scrub(`Agent ${label(target!)}: ${result.error}`, new Map([[target!.id, target!.name ?? "subagent"]])), true);
          return done(`Message ${result.receipt?.disposition === "handled" ? "handled by" : "queued for"} agent ${label(target!)}.`);
        }
        case "agent": {
          if (call.kind === "resume") {
            // Running at resolution: never dispatch (it could settle before the locks and resume instead).
            if (target!.activeRunId || ACTIVE.includes(target!.status)) throw new ContractError("Agent is still running; use steer_subagent to message it.");
            const pinned = { run: { idleAfterRunId: target!.lastRunId ?? null }, session: { id: target!.session.id, file: requireSessionFile(target!.session) } };
            const result = await controller.resume(request.agentId, target!.id, call.prompt, call.mode, cancellation, atDispatch, pinned);
            return done(await childText(result, call.mode, "resumed"), !!result.error);
          }
          const group = await controller.spawnGroup(request.agentId, [call.task], call.mode, cancellation, atDispatch);
          const childId = group.childIds[0];
          if (!childId) throw new ContractError("No agent was launched.");
          const result: ChildResult = group.results?.[0] ?? { childId };
          return done(await childText(result, call.mode, "started"), !!result.error);
        }
      }
    },
  };
}
