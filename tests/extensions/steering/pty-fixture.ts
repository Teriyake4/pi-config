import { appendFileSync, existsSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import type { ExtensionAPI, ProviderConfig } from "@earendil-works/pi-coding-agent";
import { configureNativeServices, defineManagedExtension, EXTENSION_IDS } from "../../../core/pi/index.ts";
import { createNativeRootRunner } from "../../../core/pi/native-root.ts";
import steering from "../../../extensions/steering/index.ts";
import { steeringFixture } from "./fixture.ts";

type Stream = ReturnType<NonNullable<ProviderConfig["streamSimple"]>>;
const requirePi = createRequire(import.meta.resolve("@earendil-works/pi-coding-agent"));

export default async function (pi: ExtensionAPI) {
  if (!process.env.STEERING_TEST_TRACE) throw new Error("This offline fixture needs STEERING_TEST_TRACE.");
  const trace = process.env.STEERING_TEST_TRACE;
  const ai = requirePi.resolve.paths("@earendil-works/pi-ai")?.map(path => join(path, "@earendil-works/pi-ai/dist/index.js")).find(existsSync);
  if (!ai) throw new Error("Missing installed pi-ai event stream.");
  const { createAssistantMessageEventStream } = await import(pathToFileURL(ai).href) as { createAssistantMessageEventStream(): Stream };
  configureNativeServices(pi, async (host) => {
    const { runtime, agents } = steeringFixture();
    const id = host.binding.rootAgentId;
    agents.set(id, { ...agents.get("root")!, id, session: { id: host.binding.id, file: host.binding.file ?? "in-memory" } });
    const root = createNativeRootRunner(host, { async cancelFor() {}, async validateTools() {} });
    return { runtime: { ...runtime, scope: { ...runtime.scope, rootAgentId: id, agentId: id },
      runners: { ...runtime.runners, for: (agentId) => agentId === id ? root : runtime.runners.for(agentId) } }, dispose: () => root.close() };
  });
  for (const id of EXTENSION_IDS) {
    if (id === "steering") await steering(pi);
    else await defineManagedExtension(id, () => {}, () => {})(pi);
  }
  pi.on("input", (event) => event.source === "extension" && event.text === "withhold me" ? { action: "handled" } : undefined);
  pi.on("agent_settled", (event) => { appendFileSync(trace, `settled:${event.aborted}\n`); });
  pi.registerProvider("steering-offline", {
    baseUrl: "https://example.invalid", apiKey: "offline-fixture", api: "steering-offline",
    models: [{ id: "fixture", name: "Offline fixture", reasoning: false, input: ["text"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 10000, maxTokens: 1000 }],
    streamSimple(model, context, options) {
      const stream = createAssistantMessageEventStream();
      const latest = context.messages.findLast(message => message.role === "user");
      const text = latest && (typeof latest.content === "string" ? latest.content : latest.content.map(part => part.type === "text" ? part.text : "").join(""));
      appendFileSync(trace, `request:${text}\n`);
      const base = { role: "assistant" as const, api: model.api, provider: model.provider, model: model.id, timestamp: Date.now(),
        usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } };
      const complete = () => {
        const message = { ...base, stopReason: "stop" as const, content: [{ type: "text" as const, text: "Offline response" }] };
        stream.push({ type: "done", reason: "stop", message }); stream.end(message);
      };
      const timer = setTimeout(complete, ["original", "escape original"].includes(text ?? "") ? 20000 : text === "boundary original" ? 2500 : 150);
      options?.signal?.addEventListener("abort", () => {
        clearTimeout(timer);
        const error = { ...base, content: [], stopReason: "aborted" as const };
        stream.push({ type: "error", reason: "aborted", error }); stream.end(error);
      }, { once: true });
      return stream;
    },
  });
}
