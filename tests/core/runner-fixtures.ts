import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import type { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { createEphemeralModelRuntime } from "../../core/pi/host.ts";
import { sdkDirectory } from "../../core/pi/sdk.ts";

export function gate() {
  let open!: () => void;
  const promise = new Promise<void>((resolve) => { open = resolve; });
  return { promise, open };
}

export async function until(predicate: () => boolean | Promise<boolean>): Promise<void> {
  for (let index = 0; index < 500; index++) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error("Timed out waiting for native integration acknowledgement.");
}

/** Only model authentication/streaming is scripted. Sessions, queues and persistence are native. */
export async function offlineModels(options: { streamText?: boolean; onTextDelta?(push: (delta: string) => void): void; toolCalls?: readonly { name: string; arguments: Record<string, unknown> }[] } = {}) {
  const models = await createEphemeralModelRuntime();
  models.hasConfiguredAuth = () => true;
  models.getAuth = async () => undefined;
  const require = createRequire(pathToFileURL(join(sdkDirectory, "dist/index.js")));
  const aiPath = require.resolve.paths("@earendil-works/pi-ai")?.map((directory) => join(directory, "@earendil-works/pi-ai/dist/index.js")).find(existsSync);
  assert.ok(aiPath, "The pinned SDK's installed pi-ai event stream must be available offline.");
  const ai = await import(pathToFileURL(aiPath).href) as { createAssistantMessageEventStream(): ReturnType<ModelRuntime["streamSimple"]> };
  const pending: (() => void)[] = [];
  const pendingBySession = new Map<string | undefined, number>();
  let hold = false;
  /** When set, only requests of this session are held; others finish at once. */
  let holdOnly: string | undefined;
  let requests = 0;
  const bySession = new Map<string | undefined, number>();
  models.streamSimple = (model, context, streamOptions) => {
    requests++;
    const session = (streamOptions as { sessionId?: string } | undefined)?.sessionId;
    bySession.set(session, (bySession.get(session) ?? 0) + 1);
    const stream = ai.createAssistantMessageEventStream();
    // Scripted tool calls go out on the first request only; later requests answer with text.
    const calls = requests === 1 ? options.toolCalls ?? [] : [];
    const message = { role: "assistant" as const, api: model.api, provider: model.provider, model: model.id,
      content: calls.length ? calls.map((call, index) => ({ type: "toolCall" as const, id: `call-${index}`, name: call.name, arguments: call.arguments as never })) : [{ type: "text" as const, text: "offline response" }],
      usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      stopReason: calls.length ? "toolUse" as const : "stop" as const, timestamp: Date.now() };
    stream.push({ type: "start", partial: message as never });
    if (options.streamText && !calls.length) {
      const push = (delta: string) => stream.push({ type: "text_delta", contentIndex: 0, delta, partial: message as never });
      push("offline response"); options.onTextDelta?.(push);
    }
    const finish = () => { stream.push({ type: "done", reason: message.stopReason, message } as never); stream.end(message as never); };
    if (hold && (holdOnly === undefined || holdOnly === session)) {
      pendingBySession.set(session, (pendingBySession.get(session) ?? 0) + 1);
      pending.push(() => { pendingBySession.set(session, (pendingBySession.get(session) ?? 1) - 1); finish(); });
    } else finish();
    return stream;
  };
  return { models, pending, get requests() { return requests; }, requestsFor(sessionId: string) { return bySession.get(sessionId) ?? 0; }, pendingFor(sessionId: string) { return pendingBySession.get(sessionId) ?? 0; }, holdOnly(sessionId: string | undefined) { holdOnly = sessionId; }, set hold(value: boolean) { hold = value; }, releaseAll() { hold = false; for (const finish of pending.splice(0)) finish(); } };
}
