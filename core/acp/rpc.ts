import type { Readable } from "node:stream";

export const MAX_FRAME = 16 * 1024 * 1024;
type Id = string | number;
export type ObjectValue = Record<string, unknown>;
export function object(value: unknown): ObjectValue | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as ObjectValue : undefined;
}
export class RpcError extends Error {
  readonly code: number;
  constructor(code: number, message: string) { super(message); this.code = code; }
}

export class RpcPeer {
  readonly lifetime = new AbortController();
  private readonly pending = new Map<string, (value: unknown) => void>();
  private readonly active = new Set<Id>();
  private frame = Buffer.alloc(0);
  private bytes = 0;
  private next = 0;
  private readonly input: Readable;
  private readonly write: (line: string) => boolean;
  private readonly dispatch: (method: string, params: ObjectValue, notification: boolean) => Promise<unknown>;
  constructor(input: Readable, write: (line: string) => boolean, dispatch: RpcPeer["dispatch"]) {
    this.input = input; this.write = write; this.dispatch = dispatch;
    input.on("data", this.receive);
    input.once("end", this.close);
    input.once("close", this.close);
    input.once("error", this.close);
  }
  close = (): void => {
    if (this.lifetime.signal.aborted) return;
    this.input.off("data", this.receive);
    this.input.pause();
    this.frame = Buffer.alloc(0);
    this.lifetime.abort();
    for (const finish of this.pending.values()) finish(undefined);
  };
  private send(body: ObjectValue): void {
    if (this.lifetime.signal.aborted) return;
    const line = JSON.stringify({ jsonrpc: "2.0", ...body }) + "\n";
    if (Buffer.byteLength(line) > MAX_FRAME) { this.close(); return; }
    try { if (!this.write(line)) this.close(); } catch { this.close(); }
  }
  notify(method: string, params: ObjectValue): void { this.send({ method, params }); }
  request(method: string, params: ObjectValue, signal: AbortSignal, timeout: number): Promise<unknown> {
    if (signal.aborted || this.lifetime.signal.aborted || this.pending.size >= 8) return Promise.resolve(undefined);
    const id = `pi-acp:${++this.next}`;
    return new Promise(resolve => {
      const finish = (value: unknown) => {
        clearTimeout(timer);
        signal.removeEventListener("abort", abort);
        this.pending.delete(id);
        resolve(value);
      };
      const abort = () => finish(undefined);
      const timer = setTimeout(abort, timeout);
      this.pending.set(id, finish);
      signal.addEventListener("abort", abort, { once: true });
      this.send({ id, method, params });
    });
  }
  private receive = (chunk: Buffer): void => {
    for (let start = 0; start < chunk.length && !this.lifetime.signal.aborted;) {
      const end = chunk.indexOf(10, start);
      const part = chunk.subarray(start, end < 0 ? chunk.length : end);
      const needed = this.bytes + part.length;
      if (needed > MAX_FRAME) { this.close(); return; }
      if (needed > this.frame.length) {
        const larger = Buffer.allocUnsafe(Math.min(MAX_FRAME, Math.max(4096, needed, this.frame.length * 2)));
        this.frame.copy(larger, 0, 0, this.bytes);
        this.frame = larger;
      }
      part.copy(this.frame, this.bytes);
      this.bytes = needed;
      if (end < 0) return;
      const line = this.frame.subarray(0, this.bytes);
      this.bytes = 0;
      start = end + 1;
      if (line.length) this.handle(line);
    }
  };
  private handle(line: Buffer): void {
    const error = (id: Id | null, code: number, message: string) => this.send({ id, error: { code, message } });
    let message: ObjectValue | undefined;
    try { message = object(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(line))); }
    catch { error(null, -32700, "Parse error"); return; }
    if (!message || message.jsonrpc !== "2.0") { error(null, -32600, "Invalid request"); return; }
    const id = message.id;
    if (typeof message.method !== "string") {
      if (typeof id === "string") this.pending.get(id)?.(
        !Object.hasOwn(message, "method") && Object.hasOwn(message, "result") && !Object.hasOwn(message, "error") ? message.result : undefined);
      return;
    }
    if (id !== undefined && typeof id !== "string" && !Number.isSafeInteger(id)) { error(null, -32600, "Invalid request id"); return; }
    const requestId = id as Id | undefined;
    const params = message.params === undefined ? {} : object(message.params);
    if (!params) { if (requestId !== undefined) error(requestId, -32602, "Expected object params"); return; }
    if (requestId !== undefined) {
      if (this.active.has(requestId)) { this.close(); return; }
      if (this.active.size >= 16) { error(requestId, -32000, "Too many active requests"); return; }
      this.active.add(requestId);
    }
    void this.dispatch(message.method, params, requestId === undefined).then(result => {
      if (requestId !== undefined) this.send({ id: requestId, result: result ?? {} });
    }).catch((cause: unknown) => {
      if (requestId !== undefined) error(requestId, cause instanceof RpcError ? cause.code : -32603,
        cause instanceof RpcError ? cause.message.slice(0, 4096) : "Internal Pi ACP error");
    }).finally(() => { if (requestId !== undefined) this.active.delete(requestId); });
  }
}
