import { Worker } from "node:worker_threads";
import type { JsonObject } from "../types.ts";

/** Isolate arbitrary regex CPU cost; no model code is evaluated. */
export async function nativeMatchingLines(text: string, args: JsonObject, signal?: AbortSignal): Promise<readonly number[]> {
  signal?.throwIfAborted();
  const worker = new Worker(`const { parentPort, workerData: d } = require('node:worker_threads');
    try {
      const re = d.literal ? null : new RegExp(d.query, d.ignoreCase ? 'i' : '');
      const query = d.ignoreCase ? d.query.toLowerCase() : d.query;
      const hits = [];
      d.text.split('\\n').forEach((line, i) => {
        if (re ? re.test(line) : (d.ignoreCase ? line.toLowerCase() : line).includes(query)) hits.push(i);
      });
      parentPort.postMessage({ hits });
    } catch (error) { parentPort.postMessage({ error: String(error) }); }`, {
    eval: true, env: {}, resourceLimits: { maxOldGenerationSizeMb: 32 },
    workerData: { text, query: args.query, literal: args.literal === true, ignoreCase: args.ignoreCase === true },
  });
  let timer: ReturnType<typeof setTimeout> | undefined;
  let abort: (() => void) | undefined;
  try {
    return await new Promise<number[]>((resolve, reject) => {
      abort = () => reject(signal?.reason ?? new Error("Search cancelled"));
      signal?.addEventListener("abort", abort, { once: true });
      timer = setTimeout(() => reject(new Error("Search regex exceeded its execution budget")), 1000);
      worker.once("message", (result: { hits?: number[]; error?: string }) => result.error ? reject(new Error(result.error)) : resolve(result.hits ?? []));
      worker.once("error", reject);
      worker.once("exit", code => { if (code !== 0) reject(new Error("Search worker failed")); });
      if (signal?.aborted) abort();
    });
  } finally {
    clearTimeout(timer);
    if (abort) signal?.removeEventListener("abort", abort);
    await worker.terminate();
  }
}
