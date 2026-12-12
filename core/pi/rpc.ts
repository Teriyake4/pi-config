import type { Readable, Writable } from "node:stream";
import type { AgentRunner, AgentRun, InputMessage, RunnerEvents } from "../sessions/index.ts";
import type { JsonlTransport } from "./runners.ts";

/** Bounded JSONL framing. Stdout contains protocol records only; diagnostics use stderr. */
export function createJsonlTransport(input: Readable, output: Writable, stop: () => Promise<void> = async () => {}, maxBytes = 4 * 1024 * 1024): JsonlTransport {
  const listeners = new Set<(record: unknown) => void>();
  const exits = new Set<() => void>();
  let buffer = Buffer.alloc(0);
  let ended = false;
  let stopping: Promise<void> | undefined;
  let closing: Promise<void> | undefined;
  const stopOnce = (): Promise<void> => stopping ??= Promise.resolve().then(stop);
  const exit = (): void => { if (ended) return; ended = true; for (const listener of exits) { try { listener(); } catch { /* Still revoke every remaining observer. */ } } };
  const terminate = (): void => { exit(); void stopOnce().catch(() => {}); };
  const data = (chunk: Buffer | string): void => {
    if (ended) return;
    buffer = Buffer.concat([buffer, Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)]);
    let newline: number;
    while ((newline = buffer.indexOf(10)) >= 0) {
      if (newline > maxBytes) { terminate(); return; }
      const line = buffer.subarray(0, newline).toString("utf8"); buffer = buffer.subarray(newline + 1);
      if (!line.trim()) continue;
      let record: unknown;
      try { record = JSON.parse(line); } catch { terminate(); return; }
      if (!record || typeof record !== "object" || Array.isArray(record)) { terminate(); return; }
      for (const listener of listeners) { try { listener(record); } catch { terminate(); return; } }
    }
    if (buffer.length > maxBytes) terminate();
  };
  input.on("data", data); input.once("end", terminate); input.once("error", terminate); output.once("error", terminate);
  return {
    send(record) {
      if (ended || output.destroyed) throw new Error("Managed JSONL pipe closed.");
      const line = JSON.stringify(record);
      if (Buffer.byteLength(line) > maxBytes) throw new Error("Managed RPC frame exceeds its byte budget.");
      if (output.writableLength > maxBytes * 2) throw new Error("Managed RPC output is backpressured.");
      output.write(`${line}\n`);
    },
    subscribe(listener) { listeners.add(listener); return () => { listeners.delete(listener); }; },
    onExit(listener) { exits.add(listener); if (ended) queueMicrotask(listener); return () => { exits.delete(listener); }; },
    close() { closing ??= (async () => { exit(); input.off("data", data); input.off("end", terminate); input.off("error", terminate); output.off("error", terminate); listeners.clear(); exits.clear(); await stopOnce(); })(); return closing; },
  };
}

export function serveRunnerProtocol(transport: JsonlTransport, runner: AgentRunner, options: { shutdown?: () => Promise<void> } = {}): { wait(): Promise<void>; close(): void } {
  let finish!: () => void;
  const done = new Promise<void>((resolve) => { finish = resolve; });
  const unsubscribe: (() => void)[] = [];
  const eventNames: (keyof RunnerEvents)[] = ["activity", "input", "settled", "exited", "approval"];
  for (const name of eventNames) unsubscribe.push(runner.events.subscribe(name, (event) => transport.send({ type: "runner_event", event: name, data: event })));
  const off = transport.subscribe((raw) => {
    if (!raw || typeof raw !== "object") return;
    const command = raw as { type?: unknown; id?: unknown; data?: unknown };
    if (typeof command.id !== "string" || !["prompt", "prompt_run", "clear_queue", "abort", "set_tools", "shutdown", "ready"].includes(String(command.type))) return;
    const respond = (success: boolean, data?: unknown): void => transport.send({ type: "response", id: command.id, command: command.type, success, ...(success ? { data } : { error: "Managed worker request rejected." }) });
    // No serial await here: abort and approvals must not queue behind prompt_run.
    void (async () => {
      const data = command.data as Record<string, unknown>;
      switch (command.type) {
        case "ready": return { agentId: runner.agentId, protocol: 1 };
        case "prompt": return runner.submit(command.data as InputMessage);
        case "prompt_run": return runner.promptUntilSettled(data.run as AgentRun, data.input as InputMessage);
        case "clear_queue": return runner.clearQueuedInput();
        case "abort": await runner.abortAndWait(); return null;
        case "set_tools": if (!Array.isArray(data.ids) || data.ids.some((id) => typeof id !== "string")) throw new Error("Invalid tools."); await runner.setVisibleTools(data.ids); return null;
        case "shutdown": await runner.close(); await options.shutdown?.(); return null;
      }
    })().then((result) => { respond(true, result); if (command.type === "shutdown") finish(); }, () => { respond(false); }).catch(() => { finish(); });
  });
  unsubscribe.push(off, transport.onExit(finish));
  return { wait: () => done, close() { for (const off of unsubscribe) off(); finish(); } };
}
