import assert from "node:assert/strict";
import test from "node:test";
import { fetchContextPage, httpsRequestOptions, isPublicAddress, redactUrl } from "../../../extensions/context-attachments/fetch.ts";
import type { FetchContextOptions, TransportRequest, TransportResponse } from "../../../extensions/context-attachments/fetch.ts";

const PUBLIC = "93.184.216.34";

function harness(response: Partial<TransportResponse> & { chunks?: (string | Uint8Array)[] } = {}, extra: Partial<FetchContextOptions> = {}) {
  const events: string[] = [];
  const requests: TransportRequest[] = [];
  const options: FetchContextOptions = {
    authorize: async (url) => { events.push(`authorize:${url}`); },
    lookup: async (host) => { events.push(`lookup:${host}`); return [{ address: PUBLIC, family: 4 }]; },
    transport: async (req) => {
      events.push("connect");
      requests.push(req);
      const chunks = response.chunks ?? ["hello"];
      return {
        status: 200, headers: { "content-type": "text/plain; charset=utf-8" }, remoteAddress: req.address,
        body: (async function* () { for (const c of chunks) yield typeof c === "string" ? Buffer.from(c) : c; })(),
        close: () => events.push("close"), ...response,
      };
    },
    ...extra,
  };
  return { events, requests, options };
}

test("authorizes before DNS, after DNS before connect, and after the result", async () => {
  const h = harness();
  const page = await fetchContextPage("https://example.org/a?token=x", h.options);
  assert.deepEqual(page, { url: "https://example.org/a?token=x", text: "hello", truncated: false });
  assert.deepEqual(h.events.map((e) => e.split(":")[0]), ["authorize", "lookup", "authorize", "connect", "authorize", "close"]);
  assert.equal(h.requests[0]!.address, PUBLIC, "connects to the vetted pinned address");
  assert.equal(h.requests[0]!.hostname, "example.org");
  assert.equal(h.requests[0]!.headers["Accept-Encoding"], "identity");
  assert.equal(Object.keys(h.requests[0]!.headers).some((k) => /cookie|authorization/i.test(k)), false);
});

test("denied authorization stops before DNS", async () => {
  const h = harness({}, {});
  h.options.authorize = async () => { h.events.push("deny"); throw new Error("not allowed"); };
  await assert.rejects(fetchContextPage("https://example.org/", h.options), /not allowed/);
  assert.deepEqual(h.events, ["deny"]);
});

test("rejects unsafe URLs without DNS or authorization", async () => {
  for (const url of ["http://example.org/", "https://u:p@example.org/", "https://example.org:8443/", "https://127.0.0.1/", "https://[::1]/", "https://localhost/", "https://printer.local/", "https://intranet/", "file:///etc/passwd"]) {
    const h = harness();
    await assert.rejects(fetchContextPage(url, h.options), (e: Error) => e.name === "FetchContextError" && !e.message.includes("p@"), url);
    assert.deepEqual(h.events, [], url);
  }
});

test("rejects DNS answers containing any non-public address and mismatched connected address", async () => {
  for (const address of ["10.0.0.1", "127.0.0.1", "169.254.169.254", "::1", "fd00::1", "fe80::1", "::ffff:127.0.0.1", "100.64.0.1"]) {
    const h = harness({}, { lookup: async () => [{ address: PUBLIC, family: 4 }, { address, family: address.includes(":") ? 6 : 4 }] });
    await assert.rejects(fetchContextPage("https://example.org/", h.options), /non-public/, address);
    assert.equal(h.events.includes("connect"), false);
  }
  const h = harness({ remoteAddress: "10.0.0.5" });
  await assert.rejects(fetchContextPage("https://example.org/", h.options), /did not match/);
  assert.equal(isPublicAddress("2606:4700::1111"), true);
  assert.equal(isPublicAddress("8.8.8.8"), true);
});

test("does not follow redirects and redacts query secrets in errors", async () => {
  const h = harness({ status: 302, headers: { location: "https://evil.example.net/" } });
  await assert.rejects(fetchContextPage("https://example.org/p?api_key=SECRET", h.options), (e: Error) => /Redirects are not followed/.test(e.message) && !e.message.includes("SECRET"));
  assert.equal(h.requests.length, 1);
  assert.equal(redactUrl("https://example.org/x?k=SECRET#f"), "https://example.org/x?[redacted]");
});

test("rejects binary, non-UTF-8, encoded and unsupported content", async () => {
  const cases: [Partial<TransportResponse> & { chunks?: (string | Uint8Array)[] }, RegExp][] = [
    [{ headers: { "content-type": "image/png" } }, /Only HTML and plain text/],
    [{ headers: { "content-type": "text/plain; charset=iso-8859-1" } }, /Only UTF-8/],
    [{ headers: { "content-type": "text/plain", "content-encoding": "gzip" } }, /Encoded/],
    [{ chunks: [new Uint8Array([0x61, 0, 0x62])] }, /binary/],
    [{ chunks: [new Uint8Array([0xff, 0xfe])] }, /UTF-8/],
  ];
  for (const [response, pattern] of cases) await assert.rejects(fetchContextPage("https://example.org/", harness(response).options), pattern);
});

test("bounds size and truncates clearly without splitting UTF-8", async () => {
  const h = harness({ chunks: ["abcdé", "fghij"] }, { maxBytes: 5 });
  const page = await fetchContextPage("https://example.org/", h.options);
  assert.equal(page.truncated, true);
  assert.match(page.text, /^abcd\n\n\[Truncated/);
  const chars = await fetchContextPage("https://example.org/", harness({ chunks: ["x".repeat(50)] }, { maxChars: 10 }).options);
  assert.equal(chars.truncated, true);
  assert.ok(chars.text.startsWith("x".repeat(10) + "\n\n[Truncated"));
});

test("cancellation and timeout abort the read", async () => {
  const controller = new AbortController();
  const hang = (req: TransportRequest): Promise<TransportResponse> => Promise.resolve({
    status: 200, headers: { "content-type": "text/plain" }, remoteAddress: req.address, close() {},
    body: (async function* () { yield Buffer.from("a"); await new Promise((_, rej) => req.signal.addEventListener("abort", () => rej(new Error("aborted")))); })(),
  });
  const pending = fetchContextPage("https://example.org/", { ...harness().options, signal: controller.signal, transport: hang });
  setTimeout(() => controller.abort(), 5);
  await assert.rejects(pending, /cancelled/);
  await assert.rejects(fetchContextPage("https://example.org/", { ...harness().options, transport: hang, timeoutMs: 10 }), /timed out/);
  const pre = new AbortController(); pre.abort();
  const h = harness();
  await assert.rejects(fetchContextPage("https://example.org/", { ...h.options, signal: pre.signal }), /cancelled/);
  assert.deepEqual(h.events, []);
});

test("HTML becomes readable plain text without scripts, assets, or terminal controls", async () => {
  const html = "<html><head><title>T</title><script>alert(1)</script></head><body><h1>Hi &amp; bye</h1><img src=\"https://x.example.com/a.png\"><p>One\u001b[31mred\u0007</p><style>p{}</style><p>Two&#33;</p></body></html>";
  const h = harness({ headers: { "content-type": "text/html; charset=UTF-8" }, chunks: [html] });
  const page = await fetchContextPage("https://example.org/", h.options);
  assert.equal(page.text, "Hi & bye\n\nOnered\n\nTwo!");
  assert.equal(h.requests.length, 1, "no external assets requested");
});

const never = <T>() => new Promise<T>(() => {});

test("stalled pre-DNS authorization times out and never resolves DNS or connects", async () => {
  const h = harness();
  let release!: () => void;
  h.options.authorize = () => new Promise<void>((r) => { h.events.push("authorize"); release = r; });
  await assert.rejects(fetchContextPage("https://example.org/", { ...h.options, timeoutMs: 10 }), /timed out/);
  release();
  await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(h.events, ["authorize"], "late authorization must not continue to DNS");
});

test("stalled DNS lookup times out, is cancellable, and late answers never connect", async () => {
  let resolveLate!: (v: { address: string; family: number }[]) => void;
  const h = harness({}, { lookup: () => new Promise((r) => { resolveLate = r; }), timeoutMs: 10 });
  await assert.rejects(fetchContextPage("https://example.org/", h.options), /timed out/);
  resolveLate([{ address: PUBLIC, family: 4 }]);
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(h.events.includes("connect"), false);
  assert.equal(h.events.filter((e) => e.startsWith("authorize")).length, 1);

  const controller = new AbortController();
  const c = harness({}, { lookup: never, signal: controller.signal });
  const pending = fetchContextPage("https://example.org/", c.options);
  setTimeout(() => controller.abort(), 5);
  await assert.rejects(pending, /cancelled/);
});

test("stalled post-result authorization and connect are bounded; late responses are closed", async () => {
  const h = harness();
  let calls = 0;
  h.options.authorize = async () => { if (++calls === 3) return never(); };
  await assert.rejects(fetchContextPage("https://example.org/", { ...h.options, timeoutMs: 20 }), /timed out/);

  let closed = false;
  let deliver!: (r: TransportResponse) => void;
  const c = harness({}, { timeoutMs: 10, transport: () => new Promise((r) => { deliver = r; }) });
  await assert.rejects(fetchContextPage("https://example.org/", c.options), /timed out/);
  deliver({ status: 200, headers: {}, remoteAddress: PUBLIC, body: (async function* () {})(), close: () => { closed = true; } });
  await new Promise((r) => setTimeout(r, 5));
  assert.equal(closed, true);
});

test("abort listeners are removed after completion", async () => {
  const controller = new AbortController();
  let added = 0, removed = 0;
  const add = controller.signal.addEventListener.bind(controller.signal);
  const remove = controller.signal.removeEventListener.bind(controller.signal);
  controller.signal.addEventListener = ((...a: Parameters<typeof add>) => { added++; add(...a); }) as typeof add;
  controller.signal.removeEventListener = ((...a: Parameters<typeof remove>) => { removed++; remove(...a); }) as typeof remove;
  await fetchContextPage("https://example.org/", { ...harness().options, signal: controller.signal });
  assert.equal(added, removed);
});

test("production HTTPS options pin the vetted address and verify the TLS hostname (offline)", async () => {
  const signal = new AbortController().signal;
  const opts = httpsRequestOptions({ hostname: "example.org", address: PUBLIC, family: 4, path: "/a?b=1", headers: { Accept: "text/plain" }, signal, timeoutMs: 50 });
  assert.equal(opts.host, "example.org");
  assert.equal(opts.servername, "example.org");
  assert.equal(opts.port, 443);
  assert.equal(opts.rejectUnauthorized, true);
  assert.equal(opts.method, "GET");
  assert.equal(opts.path, "/a?b=1");
  assert.equal(opts.signal, signal);
  assert.equal(opts.agent && (opts.agent as { keepAlive?: boolean }).keepAlive, false);
  assert.equal(Object.keys(opts.headers ?? {}).some((k) => /cookie|authorization|proxy/i.test(k)), false);
  const lookup = opts.lookup as unknown as (h: string, o: object, cb: (...a: unknown[]) => void) => void;
  const single = await new Promise<unknown[]>((r) => lookup("attacker.example", {}, (...a) => r(a)));
  assert.deepEqual(single, [null, PUBLIC, 4]);
  const all = await new Promise<unknown[]>((r) => lookup("attacker.example", { all: true }, (...a) => r(a)));
  assert.deepEqual(all, [null, [{ address: PUBLIC, family: 4 }]]);
});

test("maxTextBytes: output (marker included) never exceeds the cap; raw/char truncation, tiny caps, surrogate cuts", async () => {
  const MARKER = "\n\n[Truncated: page exceeded the fetch size limit]";
  const M = Buffer.byteLength(MARKER);
  const url = "https://example.org/";
  const run = async (body: string, extra: Partial<FetchContextOptions>) => fetchContextPage(url, harness({ chunks: [body] }, extra).options);
  // Raw-byte cap sets truncation; the surviving body is just under the text cap.
  for (const cap of [M + 20, M + 21, M + 22, M + 23]) {
    const page = await run("é".repeat(40), { maxBytes: cap - M - 1, maxTextBytes: cap });
    assert.equal(page.truncated, true);
    assert.ok(Buffer.byteLength(page.text) <= cap, `raw cap ${cap}`);
    assert.ok(page.text.endsWith(MARKER));
    assert.ok(!page.text.includes("\uFFFD"));
  }
  // Char cap sets truncation (body under the byte cap before the marker) and splits a surrogate pair.
  const emoji = await run("ab😀😀😀", { maxChars: 3, maxTextBytes: M + 10 });
  assert.equal(emoji.truncated, true);
  assert.equal(emoji.text, `ab${MARKER}`);
  assert.ok(Buffer.byteLength(emoji.text) <= M + 10);
  // Exactly fitting untruncated text keeps no marker.
  const exact = await run("x".repeat(30), { maxTextBytes: 30 });
  assert.deepEqual([exact.text, exact.truncated], ["x".repeat(30), false]);
  // Over cap via text alone.
  for (const cap of [0, 1, 3, M - 1, M, M + 1, M + 5]) {
    const page = await run("漢😀".repeat(50), { maxTextBytes: cap });
    assert.equal(page.truncated, true);
    assert.ok(Buffer.byteLength(page.text) <= cap, `cap ${cap}`);
    assert.ok(!/[\uD800-\uDBFF]$/.test(page.text) && !page.text.includes("\uFFFD"));
    // Smaller than the marker: marker omitted rather than corrupted.
    if (cap < M) assert.ok(!page.text.includes("[Truncated"));
  }
});
