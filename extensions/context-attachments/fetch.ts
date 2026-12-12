import { lookup as dnsLookup } from "node:dns/promises";
import { request as httpsRequest, Agent } from "node:https";
import type { RequestOptions } from "node:https";
import { BlockList, isIP } from "node:net";
import type { IncomingHttpHeaders } from "node:http";

export interface FetchedPage { url: string; text: string; truncated: boolean }
export interface ResolvedAddress { address: string; family: number }
export interface TransportRequest { hostname: string; address: string; family: number; path: string; headers: Record<string, string>; signal: AbortSignal; timeoutMs: number }
export interface TransportResponse { status: number; headers: IncomingHttpHeaders; remoteAddress: string | undefined; body: AsyncIterable<Uint8Array>; close(): void }

export interface FetchContextOptions {
  signal?: AbortSignal;
  /** Required. Called before DNS, after DNS (before connecting), and after the result. Throw to deny. */
  authorize(url: string): Promise<void>;
  /** Test seams; defaults use system DNS and pinned-address HTTPS. */
  lookup?: (hostname: string) => Promise<ResolvedAddress[]>;
  transport?: (request: TransportRequest) => Promise<TransportResponse>;
  timeoutMs?: number;
  maxBytes?: number;
  maxChars?: number;
  /** Optional UTF-8 byte bound on the returned text, truncation marker included (code-point safe). */
  maxTextBytes?: number;
}

/** Shared bound for one Fetch (also used by native to bound the whole pending authority/storage work). */
export const FETCH_TIMEOUT_MS = 15_000;
const DEFAULT_TIMEOUT_MS = FETCH_TIMEOUT_MS;
const DEFAULT_MAX_BYTES = 1024 * 1024;
const DEFAULT_MAX_CHARS = 200_000;

export class FetchContextError extends Error { override name = "FetchContextError" }

/** Origin and path only; query and fragment are never shown. */
export function redactUrl(raw: string): string {
  try {
    const u = new URL(raw);
    return `${u.protocol}//${u.host}${u.pathname}${u.search ? "?[redacted]" : ""}`;
  } catch {
    return "[invalid URL]";
  }
}

const blocked = new BlockList();
for (const [net, prefix] of [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16], ["172.16.0.0", 12],
  ["192.0.0.0", 24], ["192.0.2.0", 24], ["192.88.99.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15], ["198.51.100.0", 24],
  ["203.0.113.0", 24], ["224.0.0.0", 4], ["240.0.0.0", 4],
] as const) blocked.addSubnet(net, prefix, "ipv4");
for (const [net, prefix] of [
  ["2001::", 23], ["2001:db8::", 32], ["2002::", 16], ["3fff::", 20], ["64:ff9b::", 96], ["64:ff9b:1::", 48],
] as const) blocked.addSubnet(net, prefix, "ipv6");
const globalUnicast = new BlockList();
globalUnicast.addSubnet("2000::", 3, "ipv6");

export function isPublicAddress(address: string): boolean {
  const family = isIP(address);
  if (family === 4) return !blocked.check(address, "ipv4");
  if (family !== 6) return false;
  const lower = address.toLowerCase();
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(lower);
  if (mapped) return false; // mapped/compat forms are never needed for public fetches
  return globalUnicast.check(lower, "ipv6") && !blocked.check(lower, "ipv6");
}

/** Synchronous public-HTTPS validation/normalization (fragment dropped); the single check used by every Fetch entry point. */
export function parseTarget(rawUrl: string): URL {
  let url: URL;
  try { url = new URL(rawUrl.trim()); } catch { throw new FetchContextError("Fetch needs a valid https:// URL."); }
  const shown = redactUrl(url.href);
  if (url.protocol !== "https:") throw new FetchContextError(`Only https:// URLs can be fetched: ${shown}`);
  if (url.username || url.password) throw new FetchContextError(`URLs with credentials are not allowed: ${shown}`);
  if (url.port) throw new FetchContextError(`Only the default HTTPS port is allowed: ${shown}`);
  const host = url.hostname.toLowerCase();
  if (host.startsWith("[") || isIP(host)) throw new FetchContextError(`IP address URLs are not allowed: ${shown}`);
  if (!host.includes(".") || host.endsWith(".") || /(^|\.)(localhost|local|localdomain|internal|intranet|lan|home|arpa|test|invalid|example|onion)$/.test(host))
    throw new FetchContextError(`Only public host names are allowed: ${shown}`);
  url.hash = "";
  return url;
}

async function systemLookup(hostname: string): Promise<ResolvedAddress[]> {
  return dnsLookup(hostname, { all: true, verbatim: true });
}

// Dedicated agent: no keep-alive reuse, no proxy, no cookies; TLS verifies the hostname via servername.
const agent = new Agent({ keepAlive: false, maxCachedSessions: 0 });

/** Production HTTPS options: pinned lookup, TLS hostname verification, no proxy/cookies/keep-alive. Exported for offline tests. */
export function httpsRequestOptions(req: TransportRequest): RequestOptions {
  return {
    agent, host: req.hostname, servername: req.hostname, port: 443, path: req.path, method: "GET",
    headers: { ...req.headers }, signal: req.signal, timeout: req.timeoutMs, rejectUnauthorized: true,
    lookup: (_host: string, opts: { all?: boolean }, cb: (...args: unknown[]) => void) => {
      if (opts?.all) cb(null, [{ address: req.address, family: req.family }]);
      else cb(null, req.address, req.family);
    },
  } as RequestOptions;
}

function httpsTransport(req: TransportRequest): Promise<TransportResponse> {
  return new Promise((resolve, reject) => {
    const r = httpsRequest(httpsRequestOptions(req), (res) => resolve({
      status: res.statusCode ?? 0, headers: res.headers, remoteAddress: res.socket.remoteAddress,
      body: res, close: () => r.destroy(),
    }));
    r.on("timeout", () => r.destroy(new FetchContextError("Fetch timed out.")));
    r.on("error", reject);
    r.end();
  });
}

/** Settles with the promise or rejects as soon as the signal aborts; listener is always removed. */
export function raceAbort<T>(promise: Promise<T>, signal: AbortSignal, onAbort: () => Error): Promise<T> {
  if (signal.aborted) { promise.catch(() => {}); return Promise.reject(onAbort()); }
  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(onAbort());
    signal.addEventListener("abort", abort, { once: true });
    promise.then(
      (v) => { signal.removeEventListener("abort", abort); resolve(v); },
      (e) => { signal.removeEventListener("abort", abort); reject(e); },
    );
  });
}

const sameAddress = (a: string | undefined, b: string) => !!a && a.replace(/^::ffff:/i, "").toLowerCase() === b.toLowerCase();

export async function fetchContextPage(rawUrl: string, options: FetchContextOptions): Promise<FetchedPage> {
  if (typeof options?.authorize !== "function") throw new FetchContextError("Fetch requires an authorization check.");
  const url = parseTarget(rawUrl);
  const shown = redactUrl(url.href);
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
  const maxChars = options.maxChars ?? DEFAULT_MAX_CHARS;

  const controller = new AbortController();
  const onAbort = () => controller.abort(options.signal?.reason);
  if (options.signal?.aborted) throw new FetchContextError("Fetch cancelled.");
  options.signal?.addEventListener("abort", onAbort, { once: true });
  const timer = setTimeout(() => controller.abort(new FetchContextError(`Fetch timed out: ${shown}`)), timeoutMs);
  const abortError = () => options.signal?.aborted ? new FetchContextError("Fetch cancelled.") : new FetchContextError(`Fetch timed out: ${shown}`);
  const checkAbort = () => { if (controller.signal.aborted) throw abortError(); };
  const bounded = <T>(p: Promise<T>) => raceAbort(p, controller.signal, abortError);
  let response: TransportResponse | undefined;
  let finished = false;
  try {
    await bounded(Promise.resolve().then(() => options.authorize(url.href)));
    checkAbort();
    let addresses: ResolvedAddress[];
    try { addresses = await bounded(Promise.resolve().then(() => (options.lookup ?? systemLookup)(url.hostname))); }
    catch (error) { checkAbort(); throw error instanceof FetchContextError ? error : new FetchContextError(`Could not resolve host: ${url.hostname}`); }
    checkAbort();
    if (!addresses.length) throw new FetchContextError(`Could not resolve host: ${url.hostname}`);
    const unsafe = addresses.find((a) => !isPublicAddress(a.address));
    if (unsafe) throw new FetchContextError(`Host resolves to a non-public address and was blocked: ${url.hostname}`);
    await bounded(Promise.resolve().then(() => options.authorize(url.href)));
    checkAbort();
    const pinned = addresses[0]!;
    try {
      const pending = (options.transport ?? httpsTransport)({
        hostname: url.hostname, address: pinned.address, family: pinned.family, path: url.pathname + url.search,
        headers: { Accept: "text/html, text/plain;q=0.9", "Accept-Encoding": "identity", "User-Agent": "pi-context-fetch" },
        signal: controller.signal, timeoutMs,
      });
      // A response arriving after abort is closed immediately and never read.
      pending.then((late) => { if (finished || controller.signal.aborted) late.close(); }, () => {});
      response = await bounded(pending);
    } catch (error) {
      checkAbort();
      if (error instanceof FetchContextError) throw error;
      throw new FetchContextError(`Could not connect to ${url.hostname} over verified HTTPS.`);
    }
    if (!sameAddress(response.remoteAddress, pinned.address)) throw new FetchContextError(`Connected address did not match the vetted address: ${url.hostname}`);
    if (response.status >= 300 && response.status < 400) throw new FetchContextError(`Redirects are not followed (HTTP ${response.status}): ${shown}`);
    if (response.status !== 200) throw new FetchContextError(`HTTP ${response.status}: ${shown}`);
    const kind = contentKind(response.headers, shown);
    const declared = Number(response.headers["content-length"]);

    const chunks: Uint8Array[] = [];
    let size = 0;
    let truncated = Number.isFinite(declared) && declared > maxBytes;
    const iterator = response.body[Symbol.asyncIterator]();
    try {
      for (;;) {
        const step = await bounded(iterator.next());
        if (step.done) break;
        const chunk = step.value;
        checkAbort();
        const room = maxBytes - size;
        if (chunk.byteLength > room) { chunks.push(chunk.subarray(0, room)); size += room; truncated = true; break; }
        chunks.push(chunk);
        size += chunk.byteLength;
      }
    } catch (error) {
      checkAbort();
      throw error instanceof FetchContextError ? error : new FetchContextError(`Connection failed while reading: ${shown}`);
    } finally {
      void Promise.resolve().then(() => iterator.return?.()).catch(() => {});
    }
    checkAbort();
    const bytes = Buffer.concat(chunks, size);
    if (bytes.includes(0)) throw new FetchContextError(`Response looks binary and was not attached: ${shown}`);
    let decoded: string;
    try { decoded = new TextDecoder("utf-8", { fatal: true }).decode(bytes, { stream: truncated }); }
    catch { throw new FetchContextError(`Response is not valid UTF-8 text: ${shown}`); }
    let text = sanitize(kind === "html" ? htmlToText(decoded) : decoded);
    if (text.length > maxChars) { text = text.slice(0, maxChars); truncated = true; }
    // Never leave a lone high surrogate from the character cut.
    if (/[\uD800-\uDBFF]$/.test(text)) text = text.slice(0, -1);
    const marker = `\n\n[Truncated: page exceeded the fetch size limit]`;
    const maxTextBytes = options.maxTextBytes;
    if (maxTextBytes !== undefined) {
      if (!truncated && Buffer.byteLength(text) > maxTextBytes) truncated = true;
      if (truncated) {
        const markerBytes = Buffer.byteLength(marker);
        // Marker omitted when it cannot fit at all; `truncated` still reports the cut.
        text = markerBytes <= maxTextBytes ? utf8Prefix(text, maxTextBytes - markerBytes) + marker : utf8Prefix(text, maxTextBytes);
      }
    } else if (truncated) text += marker;
    await bounded(Promise.resolve().then(() => options.authorize(url.href)));
    checkAbort();
    return { url: url.href, text, truncated };
  } finally {
    finished = true;
    controller.abort(new FetchContextError("Fetch finished."));
    clearTimeout(timer);
    options.signal?.removeEventListener("abort", onAbort);
    response?.close();
  }
}

/** Longest prefix of whole code points whose UTF-8 encoding fits in `limit` bytes. */
function utf8Prefix(text: string, limit: number): string {
  let bytes = 0, end = 0;
  for (const char of text) {
    const size = Buffer.byteLength(char);
    if (bytes + size > limit) break;
    bytes += size; end += char.length;
  }
  return text.slice(0, end);
}

function contentKind(headers: IncomingHttpHeaders, shown: string): "html" | "text" {
  const encoding = String(headers["content-encoding"] ?? "identity").trim().toLowerCase();
  if (encoding !== "identity") throw new FetchContextError(`Encoded responses are not supported: ${shown}`);
  const [type = "", ...params] = String(headers["content-type"] ?? "").toLowerCase().split(";").map((s) => s.trim());
  const charset = params.find((p) => p.startsWith("charset="))?.slice(8).replace(/"/g, "");
  if (charset && charset !== "utf-8" && charset !== "utf8") throw new FetchContextError(`Only UTF-8 text is supported (got ${charset}): ${shown}`);
  if (type === "text/html" || type === "application/xhtml+xml") return "html";
  if (type === "text/plain") return "text";
  throw new FetchContextError(`Only HTML and plain text pages can be attached (got ${type || "unknown type"}): ${shown}`);
}

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };

export function htmlToText(html: string): string {
  return html
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/<(script|style|noscript|template|svg|iframe|object|head)\b[\s\S]*?<\/\1\s*>/gi, "")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/?(p|div|section|article|header|footer|li|ul|ol|tr|table|h[1-6]|pre|blockquote|title)\b[^>]*>/gi, "\n")
    .replace(/<[^>]*>/g, "")
    .replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e: string) => {
      if (e[0] !== "#") return ENTITIES[e.toLowerCase()] ?? m;
      const code = e[1] === "x" || e[1] === "X" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return code > 0 && code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff) ? String.fromCodePoint(code) : "";
    })
    .replace(/[ \t\f\v\u00a0]+/g, " ")
    .replace(/ *\n */g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/** Removes terminal escape sequences and control characters except tab and newline. */
export function sanitize(text: string): string {
  return text
    .replace(/\r\n?/g, "\n")
    .replace(/\u001b\[[0-?]*[ -/]*[@-~]|\u001b\][^\u0007\u001b]*(\u0007|\u001b\\)?|\u001b[@-_]?/g, "")
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, "");
}
