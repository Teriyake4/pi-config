import { isSubagentToolName } from "../tools/index.ts";
import { randomUUID } from "node:crypto";
import { readFile, realpath } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { Readable } from "node:stream";
import { createAgentSession, DefaultResourceLoader, getAgentDir, ProjectTrustStore, SettingsManager, VERSION } from "@earendil-works/pi-coding-agent";
import type { AgentSession, AgentSessionEvent, ExtensionAPI, ExtensionUIContext, ModelRuntime, Theme } from "@earendil-works/pi-coding-agent";
import { getNativeCoordinator } from "../pi/index.ts";
import type { HarnessRuntime } from "../runtime/index.ts";
import { EDIT_REVIEW_OPERATION_SIGNAL_EVENT, parseReview } from "../review/contract.ts";
import { projectChildren, ownedAgentStatus } from "./children.ts";
import { configureNativeApprovalPrompt, configureNativeChildApprovalPrompt, configureNativeNetworkPrompt } from "../pi/approval-prompt.ts";
import type { NetworkPromptRequest } from "../policy/network.ts";
import { acpNetworkPrompt } from "./network-prompt.ts";
import { configureNativeServices } from "../pi/native-coordinator.ts";
import { SandboxConfigError } from "../policy/deny-list.ts";
import type { RootApprovalPrompt, RootApprovalPromptRequest } from "../pi/approval-prompt.ts";
/** Largest approval description this ACP presenter shows (UTF-8 bytes); larger requests are rejected explicitly by core. */
export const ACP_APPROVAL_DESCRIPTION_MAX = 16_384;
import { NATIVE_PROFILES_CHANGED, NATIVE_PROFILES_REQUEST } from "../profiles/bridge.ts";
import { openHistory } from "./history.ts";
import { loadPiBuiltInExtensions } from "../pi/builtins.ts";
import { PI_MANAGED_EXTENSIONS } from "../profiles/schema.ts";
import { PROFILED_MCP_EXTENSION_FILE } from "../pi/mcp-extension-path.ts";
import { decodePrompt } from "./content.ts";
import { object, RpcError, RpcPeer } from "./rpc.ts";
import type { ObjectValue } from "./rpc.ts";

const reviewSignalQuery = EDIT_REVIEW_OPERATION_SIGNAL_EVENT;
const profileId = "pi-profile";
const project = fileURLToPath(new URL("../../", import.meta.url));
const commands = [
  { name: "review", description: "Preview staged edits, check status, or confirm accept/reject/undo", input: { hint: "status|accept|reject [-- <path>] | undo | -- <path>" } },
  { name: "profile", description: "Show or manage the effective Pi profile", input: { hint: "show|list|switch <id>|create|duplicate|reload" } },
  { name: "agents", description: "Show owned agents in text", input: { hint: "status | show <id>" } },
];
const text = (value: string) => ({ type: "text", text: value });
const bounded = (value: string, limit: number) => value.length <= limit ? value : `${value.slice(0, limit)}\n[Output truncated]`;
const output = (value: string) => ({ type: "content", content: text(bounded(value, 65_536)) });
const invalid = (message: string) => new RpcError(-32602, message);

type Choice = { id: string; name: string; description: string };
function profileState(result: ObjectValue) {
  const choices = Array.isArray(result.choices) ? result.choices.flatMap(value => {
    const choice = object(value);
    return typeof choice?.id === "string" && typeof choice.name === "string" && typeof choice.description === "string"
      ? [{ id: choice.id, name: choice.name, description: choice.description }]
      : [];
  }) : [];
  const selectedId = typeof result.selectedId === "string" ? result.selectedId : "";
  const queuedId = typeof result.queuedId === "string" ? result.queuedId : undefined;
  const activeName = choices.find(choice => choice.id === selectedId)?.name ?? (selectedId || "Unknown profile");
  const queuedName = queuedId ? choices.find(choice => choice.id === queuedId)?.name ?? queuedId : undefined;
  const blocked = result.blocked;
  const blockedMessage = typeof blocked === "string" ? blocked
    : typeof object(blocked)?.message === "string" ? String(object(blocked)!.message)
    : typeof object(blocked)?.reason === "string" ? String(object(blocked)!.reason)
    : blocked ? "The queued profile could not be applied; choose a valid profile."
    : undefined;
  return { choices, selectedId, queuedId, activeName, queuedName, blockedMessage };
}
function profileConfigOptions(result: ObjectValue) {
  const state = profileState(result);
  const description = [
    `Active: ${state.activeName}.`,
    state.queuedId ? `Queued: ${state.queuedName ?? state.queuedId}; takes effect before the next run.` : undefined,
    state.blockedMessage ? `Blocked: ${state.blockedMessage}` : undefined,
  ].filter(Boolean).join(" ");
  // ACP has one currentValue; keep it truthful and represent a pending switch separately.
  return [{ id: profileId, name: "Pi Profile", description, type: "select", currentValue: state.selectedId,
    options: state.choices.map(choice => ({ value: choice.id,
      name: `${choice.name}${choice.id === state.selectedId ? " (active)" : choice.id === state.queuedId ? " (queued)" : ""}`,
      description: [choice.description, choice.id === state.selectedId ? "Active" : undefined,
        choice.id === state.queuedId ? "Queued; not active until the next run" : undefined,
        choice.id === state.queuedId && state.blockedMessage ? `Blocked: ${state.blockedMessage}` : undefined,
      ].filter(Boolean).join(" · ") })) }];
}
function profileNotice(result: ObjectValue): string | undefined {
  const state = profileState(result);
  if (state.blockedMessage) return `Active profile: ${state.activeName}. ${state.blockedMessage}`;
  if (state.queuedId) return `Active profile: ${state.activeName}. ${state.queuedName ?? state.queuedId} is queued and will take effect before the next run.`;
  return undefined;
}
export interface Options {
  cwd: string;
  allowReviewWrites?: boolean;
  /** Accepted for launcher compatibility; forwarded MCP servers are always ignored. */
  ignoreForwardedMcp?: boolean;
  enableSessionLoad?: boolean;
  agentDir?: string;
  modelRuntime?: ModelRuntime;
  /** Trusted offline fixture seam. Never populated by the launcher or ACP client. */
  observeRuntime?: (runtime: HarnessRuntime) => void;
  /** Trusted offline fixture seam: presents child (subagent) approvals. Never set by the launcher; production ACP denies them. */
  childApprovalPrompt?: RootApprovalPrompt;
  model?: NonNullable<Parameters<typeof createAgentSession>[0]>["model"];
}
interface Turn { signal: AbortController; reviewMutation: boolean; operationSignal?: AbortSignal; confirmed: boolean; reviewOutcomes: Partial<Record<"committed" | "recovery-required", readonly string[]>>; streamed: boolean; stop?: string }

export function startAcp(input: Readable, write: (line: string) => boolean, options: Options) {
  let initialized = false, creating = false, session: AgentSession | undefined, runtime: HarnessRuntime | undefined, pi: ExtensionAPI | undefined;
  let sessionId: string | undefined, turn: Turn | undefined, active: Promise<unknown> | undefined, configActive: Promise<unknown> | undefined, cleanup: Promise<void> | undefined;
  let releaseHistory: (() => Promise<void>) | undefined;
  let configBusy = false, configGeneration = 0;
  let theme: Theme;
  const off: (() => void)[] = [];
  const startupNotices: string[] = [];
  const tools = new Map<string, string>();
  let subagents = false;
  const update = (sessionUpdate: string, fields: ObjectValue, owner?: string) => {
    if (sessionId) peer.notify("session/update", { sessionId: owner ?? sessionId, update: { sessionUpdate, ...fields } });
  };
  const say = (message: string) => { if (turn && (turn.reviewMutation || !turn.signal.signal.aborted)) update("agent_message_chunk", { content: text(bounded(message, 262_144)) }); };
  const shutdown = async () => {
    turn?.signal.abort();
    const current = session;
    if (current) await current.abort();
    await Promise.all([active?.catch(() => {}), configActive?.catch(() => {})]);
    for (const dispose of off.splice(0)) dispose();
    try {
      if (session) {
        try { await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" }); }
        finally { session.dispose(); session = undefined; }
      }
    } finally { await releaseHistory?.(); releaseHistory = undefined; }
  };
  function profileRequest(fields: ObjectValue): Promise<ObjectValue> {
    const signal = peer.lifetime.signal;
    signal.throwIfAborted();
    return new Promise((ok, reject) => {
      const finish = (value?: ObjectValue) => {
        signal.removeEventListener("abort", abort); clearTimeout(timer);
        if (!value || typeof value.error === "string") reject(new RpcError(-32000, typeof value?.error === "string" ? "Native Pi profile operation failed" : "Native profile bridge unavailable"));
        else ok(value);
      };
      const abort = () => finish();
      // A list is observational and may time out. A set retains ownership until the
      // native service accepts or rejects the selection; shutdown has its own watchdog.
      const timer = fields.type === "set" ? undefined : setTimeout(abort, 5000);
      if (timer) signal.addEventListener("abort", abort, { once: true });
      pi?.events.emit(NATIVE_PROFILES_REQUEST, { ...fields, reply: finish });
    });
  }
  async function configOptions() {
    return profileConfigOptions(await profileRequest({ type: "list" }));
  }
  const noop = () => {};
  const ui: ExtensionUIContext = {
    notify(message, level) {
      const notice = level === "error" ? "A native Pi operation failed. Use the relevant status command to inspect its state." : message;
      if (creating && startupNotices.length < 32) startupNotices.push(bounded(notice, 4096));
      else say(notice);
    },
    async confirm(title, message, opts) {
      const current = turn;
      if (!options.allowReviewWrites || !current?.operationSignal || current.confirmed || !sessionId || !runtime?.native) return false;
      if (Buffer.byteLength(message) > 16_384 || /[\u202a-\u202e\u2066-\u2069]/u.test(message)) { say("Review confirmation is too large to present safely; narrow the scope."); return false; }
      current.confirmed = true;
      const sig = AbortSignal.any([current.operationSignal, ...(opts?.signal ? [opts.signal] : [])]);
      const toolCallId = `review:${randomUUID()}`;
      const fence = "~".repeat(Math.max(3, ...Array.from(message.matchAll(/~+/g), match => match[0].length + 1)));
      const literal = `${fence}text\n${message}\n${fence}`;
      if (Buffer.byteLength(literal) > 16_384) { say("Review scope cannot be presented in full; narrow the scope."); return false; }
      const toolCall = { toolCallId, title, kind: "other", status: "pending", content: [{ type: "content", content: text(literal) }] };
      update("tool_call", toolCall);
      const allowId = `${toolCallId}:allow`;
      const rejectId = `${toolCallId}:reject`;
      const result = object(await peer.request("session/request_permission", { sessionId, toolCall, options: [
        { optionId: allowId, name: "Allow this review operation once", kind: "allow_once" },
        { optionId: rejectId, name: "Reject", kind: "reject_once" },
      ] }, sig, Math.min(opts?.timeout ?? 60_000, 60_000)));
      const outcome = object(result?.outcome);
      const allowed = !sig.aborted && !peer.lifetime.signal.aborted && turn === current && outcome?.outcome === "selected" && outcome.optionId === allowId;
      update("tool_call_update", { toolCallId, status: allowed ? "completed" : "failed", content: [output(allowed ? "Review confirmation granted; native preflight still applies." : "Review confirmation not granted.")] });
      return allowed;
    },
    async select() { return undefined; }, async input() { return undefined; }, async editor() { return undefined; },
    async custom() { throw new Error("Terminal UI is not available over ACP"); },
    onTerminalInput() { return noop; }, setStatus: noop, setWorkingMessage: noop, setWorkingVisible: noop, setWorkingIndicator: noop,
    setHiddenThinkingLabel: noop, setWidget: noop, setFooter: noop, setHeader: noop, setTitle: noop, pasteToEditor: noop,
    setEditorText: noop, getEditorText: () => "", addAutocompleteProvider: noop, setEditorComponent: noop, getEditorComponent: () => undefined,
    get theme() { return theme; }, getAllThemes: () => [], getTheme: () => undefined,
    setTheme: () => ({ success: false, error: "Terminal theme unavailable" }), getToolsExpanded: () => false, setToolsExpanded: noop,
  };
  // Core owns which root approvals are prompted and resolves the broker; ACP only presents them.
  const promptRootApproval: RootApprovalPrompt = Object.assign(async ({ title, description }: RootApprovalPromptRequest, signal: AbortSignal) => {
    const current = turn;
    const owner = sessionId;
    const lifecycle = runtime?.native?.signal;
    if (!current || !owner || !lifecycle) return false;
    const scope = AbortSignal.any([current.signal.signal, lifecycle, peer.lifetime.signal, signal]);
    if (scope.aborted || Buffer.byteLength(description) > ACP_APPROVAL_DESCRIPTION_MAX) return false; // core rejected it with a reason already
    const fence = "~".repeat(Math.max(3, ...Array.from(description.matchAll(/~+/g), match => match[0].length + 1)));
    const literal = `${fence}text\n${description}\n${fence}`;
    const toolCallId = `approval:${randomUUID()}`;
    const toolCall = { toolCallId, title, kind: "other", status: "pending", content: [{ type: "content", content: text(literal) }] };
    const allowId = `${toolCallId}:allow`;
    update("tool_call", toolCall);
    let allowed = false;
    try {
      const response = object(await peer.request("session/request_permission", { sessionId: owner, toolCall, options: [
        { optionId: allowId, name: "Allow once", kind: "allow_once" },
        { optionId: `${toolCallId}:reject`, name: "Reject", kind: "reject_once" },
      ] }, scope, 60_000));
      const outcome = object(response?.outcome);
      allowed = !scope.aborted && turn === current && sessionId === owner && outcome?.outcome === "selected" && outcome.optionId === allowId;
    } finally {
      update("tool_call_update", { toolCallId, status: allowed ? "completed" : "failed", content: [output(allowed ? "Approved once; native checks still apply." : "Approval not granted.")] });
    }
    return allowed;
  }, { maxDescriptionBytes: ACP_APPROVAL_DESCRIPTION_MAX });
  const promptNetwork = async (request: NetworkPromptRequest, signal: AbortSignal) => {
    const current = turn, owner = sessionId, lifecycle = runtime?.native?.signal;
    if (!current || !owner || !lifecycle) return undefined;
    const scope = AbortSignal.any([current.signal.signal, lifecycle, peer.lifetime.signal, signal]);
    // The authority owns the timeout (permissionPromptTimeoutSeconds) via `signal`.
    return acpNetworkPrompt(request, scope, (params) => peer.request("session/request_permission", { sessionId: owner, ...params }, scope, 2_147_483_647),
      (kind, fields) => update(kind, fields), () => turn === current && sessionId === owner);
  };
  function toolText(result: unknown) {
    const content = object(result)?.content;
    return Array.isArray(content) ? content.slice(0, 16).flatMap(part => typeof object(part)?.text === "string" ? [output(part.text)] : []) : [];
  }
  function event(event: AgentSessionEvent) {
    if (!turn) return;
    if (event.type === "agent_start" && turn.signal.signal.aborted) {
      void session?.abort().catch(() => {});
      return;
    }
    if (event.type === "message_update") {
      const change = event.assistantMessageEvent;
      if (change.type === "text_delta") { turn.streamed = true; say(change.delta); }
      // Private reasoning is not forwarded.
    } else if (event.type === "message_end" && event.message.role === "assistant") {
      if (!turn.streamed) for (const part of event.message.content) if (part.type === "text") say(part.text);
      turn.streamed = false;
      if (event.message.stopReason === "aborted") turn.stop = "cancelled";
      if (event.message.stopReason === "length") turn.stop = "max_tokens";
      if (event.message.stopReason === "error") { turn.stop = "error"; say("Pi model request failed."); }
    } else if (event.type === "tool_execution_start") {
      if (tools.size >= 512) return;
      const toolCallId = `pi:${randomUUID()}`;
      tools.set(event.toolCallId, toolCallId);
      update("tool_call", { toolCallId, title: event.toolName, kind: "other", status: "in_progress" });
    } else if (event.type === "tool_execution_update" || event.type === "tool_execution_end") {
      const toolCallId = tools.get(event.toolCallId);
      if (!toolCallId) return;
      if (event.type === "tool_execution_end") tools.delete(event.toolCallId);
      update("tool_call_update", { toolCallId, status: event.type === "tool_execution_update" ? "in_progress" : event.isError ? "failed" : "completed",
        content: isSubagentToolName(event.toolName) || (event.type === "tool_execution_end" && event.isError) ? [] : toolText(event.type === "tool_execution_update" ? event.partialResult : event.result) });
    }
  }
  async function open(params: ObjectValue, load: boolean) {
    if (session || creating) throw new RpcError(-32000, "One native root session per ACP process");
    if (typeof params.cwd !== "string" || !Array.isArray(params.mcpServers)) throw invalid("Expected the launch workspace and an MCP server list");
    // Client-forwarded MCP servers are not connected. Pi's own MCP configuration is not loaded in ACP either.
    if (params.mcpServers.length && !options.ignoreForwardedMcp) startupNotices.push("Client-forwarded MCP servers are ignored by Pi ACP; no connection was attempted.");
    creating = true;
    try {
      const cwd = await realpath(options.cwd);
      if (resolve(params.cwd) !== params.cwd || await realpath(params.cwd) !== cwd) throw invalid("ACP cwd must match the launcher workspace");
      const agentDir = options.agentDir ?? getAgentDir();
      // SDK-created settings default to trusted. Require saved Pi trust or an explicit global default instead.
      const source = SettingsManager.create(cwd, agentDir, { projectTrusted: false });
      let projectTrusted = false;
      try { projectTrusted = new ProjectTrustStore(agentDir).get(cwd) ?? (source.getDefaultProjectTrust() === "always"); }
      catch { startupNotices.push("Pi project trust could not be read; project settings were skipped."); }
      source.setProjectTrusted(projectTrusted);
      const settings = SettingsManager.inMemory(source.getSettings(), { projectTrusted });

      peer.lifetime.signal.throwIfAborted();
      const manifest = JSON.parse(await readFile(new URL("../../package.json", import.meta.url), "utf8")) as { pi: { extensions: string[] } };
      const builtins = await loadPiBuiltInExtensions();
      // Native services must read sandbox.json from the SAME agent dir as this ACP session (not getAgentDir()).
      const { createNativeCompositionFactory } = await import("../runtime/native-composition.ts");
      const nativeFactory = createNativeCompositionFactory({ contextFetch: process.env.PI_CONTEXT_FETCH !== "0", agentDir });
      const loader = new DefaultResourceLoader({ cwd, agentDir, settingsManager: settings,
        noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
        additionalExtensionPaths: [...PI_MANAGED_EXTENSIONS, PROFILED_MCP_EXTENSION_FILE, ...manifest.pi.extensions.map(path => resolve(project, path))],
        extensionFactories: [...builtins, api => {
          peer.lifetime.signal.throwIfAborted();
          pi = api;
          configureNativeServices(api, nativeFactory);
          configureNativeApprovalPrompt(api, promptRootApproval);
          configureNativeNetworkPrompt(api, promptNetwork);
          if (options.childApprovalPrompt) configureNativeChildApprovalPrompt(api, options.childApprovalPrompt);
        }],
      });
      await loader.reload();
      const discovered = loader.getExtensions();
      if (discovered.errors.length || discovered.extensions.length !== manifest.pi.extensions.length + PI_MANAGED_EXTENSIONS.length + 2) {
        throw new RpcError(-32000, "Could not load all native Pi registrations from package.json.");
      }
      peer.lifetime.signal.throwIfAborted();
      const history = await openHistory(cwd, params.sessionId, load, peer.lifetime.signal);
      releaseHistory = history.release;
      session = (await createAgentSession({ cwd, agentDir, settingsManager: settings, resourceLoader: loader,
        sessionManager: history.manager,
        ...(load ? { sessionStartEvent: { type: "session_start" as const, reason: "resume" as const } } : {}),
        ...(options.modelRuntime ? { modelRuntime: options.modelRuntime } : {}), ...(options.model ? { model: options.model } : {}),
      })).session;
      peer.lifetime.signal.throwIfAborted();
      theme = session.extensionRunner.createContext().ui.theme;
      await session.bindExtensions({ mode: "rpc", uiContext: ui, onError: () => say("A native Pi extension reported an error.") });
      peer.lifetime.signal.throwIfAborted();
      if (!pi) throw new Error("Missing ACP native binding");
      const coordinator = getNativeCoordinator(pi);
      // Fail closed with an actionable, content-free reason when the sandbox deny-list config is invalid.
      if (coordinator.error instanceof SandboxConfigError) throw new RpcError(-32000, coordinator.error.message);
      runtime = coordinator.requireRuntime(session.extensionRunner.createContext());
      options.observeRuntime?.(runtime);
      const config = await configOptions();
      const id = runtime.scope.rootAgentId;
      const record = await runtime.sessions.requireAgent(id);
      if (record.parentId || record.session.id !== history.manager.getSessionId() || record.session.file !== history.manager.getSessionFile()) throw new Error("Native root history ownership did not match the ACP session");
      let replay: Awaited<ReturnType<HarnessRuntime["transcripts"]["readVisibleMessagesThrough"]>> | undefined;
      if (load) {
        // Current policy and native provenance checks precede replay. Never fall back to raw prompt history.
        await runtime.transcripts.requireReadable(id, id);
        try {
          const through = await runtime.transcripts.lastCompletedEntry(id, id);
          replay = await runtime.transcripts.readVisibleMessagesThrough(id, id, through, 256 * 1024);
        } catch (error) {
          if (!(error instanceof Error) || error.message !== "Thread has no completed visible user/assistant text.") throw error;
        }
      }
      peer.lifetime.signal.throwIfAborted();
      sessionId = session.sessionManager.getSessionId();
      if (load) {
        for (const message of replay?.messages ?? []) update(message.role === "user" ? "user_message_chunk" : "agent_message_chunk", { content: text(message.text) });
        update("agent_message_chunk", { content: text(replay?.truncated ? "[ACP replay limited to 256 KiB of policy-visible text.]" : "[ACP replay includes only policy-visible text; unverified history, tools and attachments are omitted.]") });
      }
      off.push(pi.events.on(reviewSignalQuery, (value: unknown) => {
        const query = object(value);
        const current = turn;
        const signal = current?.operationSignal;
        if (!current || !signal || signal.aborted || typeof query?.reply !== "function") return;
        query.reply(signal, (value: unknown) => {
          const result = object(value);
          if (turn !== current || (result?.kind !== "committed" && result?.kind !== "recovery-required") || !Array.isArray(result.journalIds) || result.journalIds.length > 256 ||
            !result.journalIds.every(id => typeof id === "string" && /^[a-zA-Z0-9._:-]{1,160}$/.test(id))) return;
          current.reviewOutcomes[result.kind] = [...result.journalIds];
        });
      }));
      off.push(session.subscribe(event), pi.events.on(NATIVE_PROFILES_CHANGED, () => {
        const generation = ++configGeneration;
        void configOptions().then(configOptions => {
          if (generation === configGeneration) update("config_option_update", { configOptions });
        }).catch(() => {});
      }));
      off.push(projectChildren(runtime, subagents, update));
      return { sessionId, configOptions: config };
    } catch (error) {
      startupNotices.length = 0;
      try {
        if (session) {
          try { await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" }); }
          finally { session.dispose(); session = undefined; sessionId = undefined; }
        }
      } finally { await releaseHistory?.(); releaseHistory = undefined; }
      throw error;
    } finally { creating = false; }
  }
  async function dispatch(method: string, params: ObjectValue, notification: boolean): Promise<unknown> {
    if (notification && method !== "session/cancel") return;
    if (method === "initialize") {
      if (VERSION !== "1.6.0") throw new RpcError(-32000, `Pi ACP requires installed SDK 1.6.0 (found ${VERSION})`);
      if (initialized || !Number.isSafeInteger(params.protocolVersion) || Number(params.protocolVersion) < 1) throw invalid("Expected ACP initialization with a valid protocol version");
      initialized = true;
      subagents = object(object(params.clientCapabilities)?.subagents) !== undefined;
      return { protocolVersion: 1, agentInfo: { name: "pi-acp", version: VERSION }, authMethods: [],
        agentCapabilities: { loadSession: options.enableSessionLoad === true, promptCapabilities: { image: true, embeddedContext: true },
          mcpCapabilities: { http: false, sse: false } } };
    }
    if (!initialized) throw new RpcError(-32000, "Initialize ACP first");
    if (method === "session/new" || (method === "session/load" && options.enableSessionLoad)) {
      if (session || creating) throw new RpcError(-32000, "One native root session per ACP process");
      const job = open(params, method === "session/load");
      active = job;
      try {
        const result = await job;
        setImmediate(() => {
          update("available_commands_update", { availableCommands: commands.map(command => command.name === "review" && !options.allowReviewWrites ? { ...command, description: "Read-only staged edit preview and status", input: { hint: "status [-- <path>] | -- <path>" } } : command) });
          for (const notice of startupNotices.splice(0)) update("agent_message_chunk", { content: text(notice) });
        });
        return method === "session/load" ? { configOptions: result.configOptions } : result;
      } finally { if (active === job) active = undefined; }
    }
    if (!["session/prompt", "session/cancel", "session/set_config_option"].includes(method)) throw new RpcError(-32601, "Method not supported");
    if (!session || !sessionId || params.sessionId !== sessionId) throw invalid("Unknown ACP session");
    if (method === "session/cancel") {
      turn?.signal.abort();
      if (turn) await session.abort();
      return {};
    }
    if (method === "session/set_config_option") {
      if (configBusy) throw new RpcError(-32000, "Native session is busy; wait or cancel the current configuration change");
      if (params.configId !== profileId || typeof params.value !== "string") throw invalid("Unknown configuration option or invalid value");
      configBusy = true;
      const job = (async () => {
        const id = params.value as string;
        const before = await profileRequest({ type: "list" });
        if (!profileState(before).choices.some(option => option.id === id)) throw invalid("Unknown Pi profile");
        await profileRequest({ type: "set", id });
        const state = await profileRequest({ type: "list" });
        const notice = profileNotice(state);
        if (notice) update("agent_message_chunk", { content: text(bounded(notice, 4096)) });
        return { configOptions: profileConfigOptions(state) };
      })();
      configActive = job;
      try { return await job; } finally { configBusy = false; if (configActive === job) configActive = undefined; }
    }
    if (turn || configBusy) throw new RpcError(-32000, "Native session is busy; wait or cancel the current prompt");
    const prompt = decodePrompt(params.prompt);
    let reviewMutation = false;
    let agentStatus: { id?: string } | undefined;
    if (prompt.images.length && !session.model?.input.includes("image")) throw invalid("The selected Pi model does not accept images");
    if (prompt.command) {
      const name = /^\/([^ ]+)/.exec(prompt.text)?.[1];
      if (!name || !commands.some(command => command.name === name) || !session.extensionRunner.getCommand(name)) throw invalid("Unsupported ACP slash command");
      const args = prompt.text.slice(name.length + 1).trim();
      if (name === "agents") {
        const show = /^show (\S+)$/.exec(args);
        if (args !== "status" && !show) throw invalid("Use /agents status or /agents show <name>; ACP cannot focus child chat");
        agentStatus = show ? { id: show[1]! } : {};
      }
      if (name === "review") {
        const { action } = parseReview(prompt.text.slice(name.length + 1));
        reviewMutation = !["preview", "status", "recheck"].includes(action);
        if (reviewMutation && !options.allowReviewWrites) throw invalid("ACP review is read-only; use a compatible client with explicitly enabled review writes");
        if (action === "recovery") throw invalid("ACP does not confirm recovery without a complete literal scope; use native Pi or /review recheck to inspect");
      }
    }
    const current: Turn = { signal: new AbortController(), reviewMutation, confirmed: false, reviewOutcomes: {}, streamed: false };
    if (reviewMutation && runtime?.native) {
      current.operationSignal = AbortSignal.any([current.signal.signal, runtime.native.signal, peer.lifetime.signal]);
    }
    turn = current;
    const root = session;
    const job = agentStatus && runtime ? ownedAgentStatus(runtime, agentStatus.id).then(say) : root.prompt(prompt.text, { source: "rpc", images: prompt.images, expandPromptTemplates: prompt.command,
      preflightResult(disposition) {
        if (disposition === "started" && current.signal.signal.aborted) queueMicrotask(() => {
          if (turn === current) void root.abort().catch(() => {});
        });
      } });
    active = job;
    try {
      await job;
      const committed = current.reviewOutcomes.committed;
      const recovery = current.reviewOutcomes["recovery-required"];
      if (recovery) say(`Review recovery is required. Journals: ${recovery.join(", ")}`);
      if (current.signal.signal.aborted) {
        if (committed) say(`Review committed before cancellation took effect; it was not rolled back. Journals: ${committed.join(", ")}`);
        if (committed && !recovery) return { stopReason: "end_turn" };
        if (current.reviewMutation && current.confirmed) say("Cancellation requested. Check the native review result above and /review status or /review recheck before retrying; cancellation does not roll back a committed operation.");
        return { stopReason: "cancelled" };
      }
      if (current.stop === "error") throw new RpcError(-32000, "Pi model request failed");
      return { stopReason: current.stop ?? "end_turn" };
    } finally {
      for (const toolCallId of tools.values()) update("tool_call_update", { toolCallId, status: "failed", content: [output("Pi turn ended before this tool reported a result.")] });
      tools.clear(); turn = undefined;
      current.signal.abort();
      if (active === job) active = undefined;
    }
  }
  const peer = new RpcPeer(input, write, dispatch);
  const closed = new Promise<void>((ok, reject) => peer.lifetime.signal.addEventListener("abort", () => {
    cleanup ??= shutdown();
    void cleanup.then(ok, reject);
  }, { once: true }));
  return { close: peer.close, signal: peer.lifetime.signal, closed };
}
