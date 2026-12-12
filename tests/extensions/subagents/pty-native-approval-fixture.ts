import { appendFileSync, existsSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import type { ExtensionAPI, ProviderConfig } from "@earendil-works/pi-coding-agent";
import { configureNativeServices, getNativeCoordinator } from "../../../core/pi/index.ts";
import { createNativeCompositionFactory } from "../../../core/runtime/native-composition.ts";
import subagents from "../../../extensions/subagents/index.ts";

type Stream = ReturnType<NonNullable<ProviderConfig["streamSimple"]>>;
const provider = "agents-pty-offline";
const rootPrompt = "Run native approval smoke";
const childTask = "PTY native approval child";
const command = "printf pty-offline-command";
const stdout = "offline backend success";
const delegationId = "pty-native-delegation";
const commandId = "pty-native-command";
const mentionText = "follow up with exact child";
const mentionReply = "Offline mention completed";

// Pi runs the native sessions, delegation, policy and approvals. The fixture never launches a shell.
export default async function (pi: ExtensionAPI): Promise<void> {
  const trace = process.env.AGENTS_PTY_APPROVAL_TRACE;
  if (!trace) throw new Error("This offline fixture needs AGENTS_PTY_APPROVAL_TRACE.");
  const record = (event: string, data: Record<string, unknown> = {}) => appendFileSync(trace, `${JSON.stringify({ event, ...data })}\n`);
  const requirePi = createRequire(import.meta.resolve("@earendil-works/pi-coding-agent"));
  const ai = requirePi.resolve.paths("@earendil-works/pi-ai")?.map(path => join(path, "@earendil-works/pi-ai/dist/index.js")).find(existsSync);
  if (!ai) throw new Error("Missing installed pi-ai event stream.");
  const { createAssistantMessageEventStream } = await import(pathToFileURL(ai).href) as { createAssistantMessageEventStream(): Stream };

  configureNativeServices(pi, createNativeCompositionFactory({ commandBackend: () => ({
    async probe() { return { available: true }; },
    async cancelFor() {},
    async run(request) {
      record("backend", { child: request.agentId, command: request.command, network: request.network });
      if (request.command !== command || request.network !== "off") throw new Error("Unexpected offline Bash request.");
      return { exitCode: 0, stdout, stderr: "", truncated: false, termination: "exited" };
    },
  }) }));
  await subagents(pi);
  pi.on("session_start", (_event, ctx) => {
    const runtime = getNativeCoordinator(pi).requireRuntime(ctx);
    const offRequest = runtime.events.subscribe("approval.requested", ({ id, binding }) => {
      // The root's own delegation (`command: "prompt"`) is answered in the native select dialog first.
      record(binding.operation === "delegate" ? "delegate-requested" : "requested", { id, child: binding.agentId, operation: binding.operation, rootIdle: ctx.isIdle() });
    });
    const offResolution = runtime.events.subscribe("approval.resolved", ({ id, outcome }) => {
      record("resolved", { id, outcome, rootIdle: ctx.isIdle() });
    });
    const offMention = runtime.events.subscribe("run.settled", ({ agentId, status, summary }) => {
      if (summary === mentionReply) record("mention-settled", { child: agentId, status });
    });
    runtime.native!.signal.addEventListener("abort", () => { offRequest(); offResolution(); offMention(); }, { once: true });
    ctx.ui.notify("Agents PTY ready", "info");
  });
  pi.on("agent_settled", (event, ctx) => record("root-settled", { aborted: event.aborted, rootIdle: ctx.isIdle() }));
  pi.registerProvider(provider, {
    baseUrl: "https://example.invalid", apiKey: "fixture", api: provider,
    models: [{ id: "fixture", name: "Offline fixture", reasoning: false, input: ["text"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 10000, maxTokens: 1000 }],
    streamSimple(model, context) {
      const user = context.messages.findLast(entry => entry.role === "user");
      const text = user && (typeof user.content === "string" ? user.content : user.content.flatMap(part => part.type === "text" ? [part.text] : []).join("\n"));
      const mentioned = text === mentionText;
      if (!mentioned && text !== rootPrompt && text !== childTask) {
        record("unexpected-model-input", { text });
        throw new Error("Unexpected input to the offline model.");
      }
      const root = text === rootPrompt;
      const callId = root ? delegationId : commandId;
      const result = context.messages.findLast(entry => entry.role === "toolResult" && entry.toolCallId === callId);
      if (mentioned) {
        // Only the original child conversation has this exact Bash call/result in its history.
        record("mention-model", { text, childHistory: !!result });
        if (!result) throw new Error("The mention did not reach the saved child conversation.");
      } else if (result?.role === "toolResult") {
        record(root ? "delegation-result" : "bash-result", { isError: result.isError,
          ...(!root ? { text: result.content.flatMap(part => part.type === "text" ? [part.text] : []).join("\n") } : {}) });
      }
      const reply = mentioned ? mentionReply : root ? "Offline root completed" : "Offline child completed";
      const content = result ? [{ type: "text" as const, text: reply }]
        : [{ type: "toolCall" as const, id: callId, name: root ? "agent" : "bash",
          arguments: root ? { prompt: childTask, description: "approval child" } : { command } }];
      const reason = result ? "stop" as const : "toolUse" as const;
      const message = { role: "assistant" as const, api: model.api, provider: model.provider, model: model.id, content,
        usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
        stopReason: reason, timestamp: Date.now() };
      const stream = createAssistantMessageEventStream();
      stream.push({ type: "start", partial: message });
      stream.push({ type: "done", reason, message });
      stream.end(message);
      return stream;
    },
  });
}
