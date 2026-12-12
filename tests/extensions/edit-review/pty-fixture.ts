import { appendFileSync, existsSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import type { ExtensionAPI, ProviderConfig } from "@earendil-works/pi-coding-agent";

type Stream = ReturnType<NonNullable<ProviderConfig["streamSimple"]>>;
const requirePi = createRequire(import.meta.resolve("@earendil-works/pi-coding-agent"));

export default async function (pi: ExtensionAPI) {
  const trace = process.env.EDIT_REVIEW_TEST_TRACE;
  if (!trace) throw new Error("This offline fixture needs EDIT_REVIEW_TEST_TRACE.");
  const ai = requirePi.resolve.paths("@earendil-works/pi-ai")?.map(path => join(path, "@earendil-works/pi-ai/dist/index.js")).find(existsSync);
  if (!ai) throw new Error("Missing installed pi-ai event stream.");
  const { createAssistantMessageEventStream } = await import(pathToFileURL(ai).href) as { createAssistantMessageEventStream(): Stream };

  pi.on("agent_start", (_event, ctx) => appendFileSync(trace, `start idle=${ctx.isIdle()}\n`));
  pi.on("agent_end", (_event, ctx) => appendFileSync(trace, `end idle=${ctx.isIdle()}\n`));
  pi.on("agent_settled", (event, ctx) => appendFileSync(trace, `settled aborted=${event.aborted} idle=${ctx.isIdle()}\n`));
  pi.registerProvider("edit-review-offline", {
    baseUrl: "https://example.invalid", apiKey: "offline-fixture", api: "edit-review-offline",
    models: [{ id: "fixture", name: "Offline fixture", reasoning: false, input: ["text"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 10000, maxTokens: 1000 }],
    streamSimple(model, context, options) {
      const stream = createAssistantMessageEventStream();
      const user = context.messages.findLast(message => message.role === "user");
      const prompt = user && (typeof user.content === "string" ? user.content : user.content.map(part => part.type === "text" ? part.text : "").join(""));
      const stageDemo = prompt?.includes("stage demo") && !context.messages.some(message => message.role === "toolResult" && message.toolCallId === "edit-review-demo");
      const stageKeep = prompt?.includes("stage keep") && !context.messages.some(message => message.role === "toolResult" && message.toolCallId === "edit-review-keep");
      const stageReject = prompt?.includes("stage reject") && !context.messages.some(message => message.role === "toolResult" && message.toolCallId === "edit-review-reject");
      const content = stageDemo
        ? [{ type: "toolCall" as const, id: "edit-review-demo", name: "write", arguments: { path: "demo.txt", content: "const answer = 20\nconst marker1 = 1\nconst marker2 = 2\nconst marker3 = 3\nconst marker4 = 4\nconst marker5 = 5\nconst marker6 = 6\nconst marker7 = 7\nconst marker8 = 8\nconst enabled = true\n" } }]
        : stageKeep
          ? [{ type: "toolCall" as const, id: "edit-review-keep", name: "write", arguments: { path: "keep.txt", content: "kept proposal\n" } }]
          : stageReject
            ? [{ type: "toolCall" as const, id: "edit-review-reject", name: "write", arguments: { path: "reject.txt", content: "reject proposal\n" } }]
            : [{ type: "text" as const, text: "Offline response complete." }];
      const reason = content[0]?.type === "toolCall" ? "toolUse" as const : "stop" as const;
      const message = { role: "assistant" as const, api: model.api, provider: model.provider, model: model.id, timestamp: Date.now(), content, stopReason: reason,
        usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } };
      stream.push({ type: "start", partial: message });
      const finish = () => { stream.push({ type: "done", reason, message }); stream.end(message); };
      // Keep the normal completion visibly busy long enough for the PTY reader to observe it.
      const timer = reason === "stop" ? setTimeout(finish, 1200) : undefined;
      options?.signal?.addEventListener("abort", () => {
        if (timer) clearTimeout(timer);
        const error = { ...message, content: [], stopReason: "aborted" as const };
        stream.push({ type: "error", reason: "aborted", error }); stream.end(error);
      }, { once: true });
      if (reason === "toolUse") finish();
      return stream;
    },
  });
}
