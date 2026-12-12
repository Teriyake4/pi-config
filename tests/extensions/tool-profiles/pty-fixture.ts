import { appendFileSync, existsSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import type { ExtensionAPI, ProviderConfig } from "@earendil-works/pi-coding-agent";
import { NATIVE_PROFILES_CHANGED, NATIVE_PROFILES_REQUEST } from "../../../extensions/tool-profiles/index.ts";

type StreamSimple = NonNullable<ProviderConfig["streamSimple"]>;
type Stream = ReturnType<StreamSimple>;
const requirePi = createRequire(import.meta.resolve("@earendil-works/pi-coding-agent"));

export default async function (pi: ExtensionAPI) {
  const trace = process.env.TOOL_PROFILES_TEST_TRACE;
  if (!trace) throw new Error("This offline fixture needs TOOL_PROFILES_TEST_TRACE.");
  const ai = requirePi.resolve.paths("@earendil-works/pi-ai")?.map((path) => join(path, "@earendil-works/pi-ai/dist/index.js")).find(existsSync);
  if (!ai) throw new Error("Missing installed pi-ai event stream.");
  const { createAssistantMessageEventStream, getCurrentTools } = await import(pathToFileURL(ai).href) as {
    createAssistantMessageEventStream(): Stream;
    getCurrentTools(messages: Parameters<StreamSimple>[1]["messages"]): readonly { name: string }[];
  };
  const record = (line: string): void => appendFileSync(trace, `${line}\n`);

  function probe(source: string): void {
    const timeout = setTimeout(() => record(`probe-timeout:${source}`), 3000);
    pi.events.emit(NATIVE_PROFILES_REQUEST, {
      type: "list",
      reply(result: { readonly selectedId?: string; readonly queuedId?: string; readonly error?: string }) {
        clearTimeout(timeout);
        const selected = result.selectedId ?? `error:${result.error ?? "no response"}`;
        record(`state:${source}:${selected}:${result.queuedId ?? "-"}:write=${Number(pi.getActiveTools().includes("write"))}`);
      },
    });
  }

  pi.events.on(NATIVE_PROFILES_CHANGED, () => probe("changed"));
  pi.on("agent_start", () => probe("start"));
  pi.on("agent_settled", () => probe("settled"));
  pi.on("before_agent_start", (event) => {
    if (event.messageType !== "user" || event.prompt !== "minimal tool probe") return;
    pi.registerTool({ name: "late_profile_probe", label: "Late profile probe", description: "Benign late registration fixture",
      parameters: { type: "object", properties: {} }, execute: async () => ({ content: [{ type: "text", text: "fixture" }], details: {} }) });
  });
  let firstContext: Parameters<StreamSimple>[1]["messages"] | undefined;
  pi.registerProvider("tool-profiles-offline", {
    baseUrl: "https://example.invalid",
    apiKey: "offline-fixture",
    api: "tool-profiles-offline",
    models: [{ id: "fixture", name: "Offline fixture", reasoning: false, input: ["text"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 10000, maxTokens: 1000 }],
    streamSimple(model, context, options) {
      const stream = createAssistantMessageEventStream();
      const user = context.messages.findLast((message) => message.role === "user");
      const text = user && (typeof user.content === "string" ? user.content : user.content.map((part) => part.type === "text" ? part.text : "").join(""));
      const active = pi.getActiveTools();
      record(`request:${text ?? ""}:write=${Number(active.includes("write"))}`);
      if (text === "profile history marker") firstContext = structuredClone(context.messages);
      if (text === "minimal tool probe") {
        const declarations = getCurrentTools(context.messages).map(tool => tool.name).sort();
        const samePrefix = firstContext !== undefined &&
          JSON.stringify(firstContext) === JSON.stringify(context.messages.slice(0, firstContext.length));
        record(`loadout:${text}:active=${[...active].sort().join(",")}:declared=${declarations.join(",")}:prefix=${Number(samePrefix)}`);
      }
      const message = { role: "assistant" as const, api: model.api, provider: model.provider, model: model.id,
        timestamp: Date.now(), content: [{ type: "text" as const, text: "Offline response complete." }], stopReason: "stop" as const,
        usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } };
      stream.push({ type: "start", partial: message });
      const finish = () => { stream.push({ type: "done", reason: "stop", message }); stream.end(message); };
      const timer = setTimeout(finish, text === "hold profile boundary" ? 6000 : 100);
      options?.signal?.addEventListener("abort", () => {
        clearTimeout(timer);
        const error = { ...message, content: [], stopReason: "aborted" as const };
        stream.push({ type: "error", reason: "aborted", error });
        stream.end(error);
      }, { once: true });
      return stream;
    },
  });
}
