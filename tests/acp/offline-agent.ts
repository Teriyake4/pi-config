import { join } from "node:path";
import { serveAcpStdio } from "../../core/acp/stdio.ts";
import type { HarnessRuntime } from "../../core/runtime/index.ts";
import { offlineModels } from "../core/runner-fixtures.ts";

const cwd = process.cwd();
const offline = await offlineModels();
const model = offline.models.getModel("anthropic", "claude-opus-4-6")!;
const original = offline.models.streamSimple;
offline.models.streamSimple = (model, context, options) => {
  const index = context.messages.findLastIndex(message => message.role === "user");
  const latest = context.messages[index];
  const task = typeof latest?.content === "string" ? latest.content : latest?.content?.filter(part => part.type === "text").map(part => part.text).join("\n") ?? "";
  if (task === "provider error fixture") throw new Error("internal-provider-secret-fixture");
  const after = context.messages.slice(index + 1);
  const resume = /^resume fixture (\S+)$/.exec(task);
  const tool = task.includes("stage proposal") ? { name: "write", arguments: { path: "status", content: "staged payload\n" } }
    : task === "profile queue fixture" ? { name: "write", arguments: { path: "profile-queued-write", content: "must remain denied\n" } }
    : task === "profile next prompt fixture" ? { name: "write", arguments: { path: "profile-next-write", content: "next run is Write\n" } }
    : task === "root bash fixture" ? { name: "bash", arguments: { command: ":" } }
    : task === "read custom fixture" ? { name: "read", arguments: { path: "x.custom" } }
    : task === "delegate fixture" ? { name: "agent", arguments: { prompt: "offline child context", description: "offline child", name: "offline-child" } }
    : task === "oversized delegate fixture" ? { name: "agent", arguments: { prompt: "x".repeat(20_000), description: "oversized", name: "oversized-child" } }
    : task === "nested fixture" ? { name: "agent", arguments: { prompt: "delegate fixture", description: "nested parent", name: "nested-parent" } }
    : resume ? { name: "agent", arguments: { resume: resume[1]!, prompt: "offline child follow-up" } }
    : undefined;
  if (task === "oversized delegate fixture" || task === "read custom fixture") for (const message of after) if (message.role === "toolResult") process.stderr.write(`fixture tool result: ${JSON.stringify(message.content)}\n`);
  if (tool && !after.some(message => message.role === "toolResult")) {
    // Reuse the offline SDK stream as a factory, replacing its final answer with a scripted tool turn.
    const held = (() => { offline.hold = true; try { return original(model, context, options); } finally { offline.hold = false; } })();
    const message = { role: "assistant" as const, api: model.api, provider: model.provider, model: model.id,
      content: [{ type: "toolCall" as const, id: "offline-tool", ...tool }],
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      stopReason: "toolUse" as const, timestamp: Date.now() };
    offline.pending.pop();
    const finish = () => {
      held.push({ type: "done", reason: "toolUse", message });
      held.end(message);
    };
    if (task === "profile queue fixture" && process.argv.includes("--gate-profile")) {
      process.send?.({ gate: "profile-turn" });
      const release = (value: unknown) => {
        if (value !== null && typeof value === "object" && "release" in value && value.release === "profile-turn") {
          process.off("message", release);
          finish();
        }
      };
      process.on("message", release);
    } else finish();
    return held;
  }
  return original(model, context, options);
};
await serveAcpStdio({ cwd, enableSessionLoad: true, allowReviewWrites: process.argv.includes("--allow-review-writes"),
  ignoreForwardedMcp: process.argv.includes("--ignore-forwarded-mcp"), model, modelRuntime: offline.models, agentDir: process.env.ACP_FIXTURE_AGENT_DIR || join(cwd, ".harness", "config"),
  // Scripted USER decision for a child's prompted delegation (production ACP has no child presenter
  // and denies these immediately). Approves only delegations; never any other operation.
  ...(process.argv.includes("--approve-child-delegations") ? { childApprovalPrompt: async ({ binding }: { binding: { operation: string } }) => binding.operation === "delegate" } : {}),
  observeRuntime(runtime) {
  console.log("offline ACP diagnostic belongs on stderr");

  if (process.argv.includes("--truncate-child-transcript")) {
    const read = runtime.transcripts.readVisibleMessagesThrough.bind(runtime.transcripts);
    Object.defineProperty(runtime.transcripts, "readVisibleMessagesThrough", { value: (...args: Parameters<typeof read>) =>
      read(args[0], args[1], args[2], args[0] === args[1] ? args[3] : 1) });
  }
  if (process.argv.includes("--deny-child-transcript")) {
    const readable = runtime.transcripts.requireReadable.bind(runtime.transcripts);
    Object.defineProperty(runtime.transcripts, "requireReadable", { value: async (root: string, source: string) => {
      if (root !== source) throw new Error("Fixture denies child transcript access");
      await readable(root, source);
    } });
  }
  if (!process.argv.includes("--gate-review")) return;
  const originalApply = runtime.workspace.applyOrRecover.bind(runtime.workspace);
  Object.defineProperty(runtime.workspace, "applyOrRecover", { value: async (...args: Parameters<typeof originalApply>) => {
    const signal = args[1]?.signal;
    if (!signal) throw new Error("Missing native operation cancellation signal");
    process.send?.({ gate: "pre-commit" });
    await new Promise<void>(resolve => {
      if (signal.aborted) resolve();
      else signal.addEventListener("abort", () => resolve(), { once: true });
    });
    return originalApply(...args);
  } });
} });
