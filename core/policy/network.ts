// Bash network domain allow/deny lists (sandbox.json `network`) and scoped network approvals.
// Pure validation/matching plus the trusted, runtime-scoped permission authority. Nothing here is
// reachable from tool arguments: config files are written only by the user's explicit prompt choice.
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import { nativeSafety } from "../../native/index.ts";
import { atomicWriteFile, isCode, readRegularFile, withFileLock } from "../store/files.ts";

export interface SandboxNetworkSettings {
  /** Validated, lowercased patterns (`example.com`, `*.example.com`). `"*"` is kept out of this list; see `allowAll`. */
  readonly allowedDomains: readonly string[];
  /** Always wins over allows, session grants and prompts; never promptable. */
  readonly deniedDomains: readonly string[];
  /** `"*"` was configured in allowedDomains: every non-denied host is allowed without a prompt. */
  readonly allowAll: boolean;
  /** Global-only opt-in: allowed hostnames may resolve to private/CGNAT/ULA ranges. Default false. */
  readonly allowPrivateNetworks?: boolean;
}
export const EMPTY_NETWORK_SETTINGS: SandboxNetworkSettings = Object.freeze({ allowedDomains: Object.freeze([]) as readonly string[], deniedDomains: Object.freeze([]) as readonly string[], allowAll: false });
export const DEFAULT_PROMPT_TIMEOUT_SECONDS = 600;

const LABEL = /^(?!-)[a-z0-9-]{1,63}(?<!-)$/;
/** Strict ASCII hostname: ≥2 labels, LDH labels, non-numeric TLD (so no IPv4), ≤253 chars. Punycode (`xn--`) only. */
export function validHostname(host: string): boolean {
  if (host.length > 253 || /[^a-z0-9.-]/.test(host)) return false;
  const labels = host.split(".");
  return labels.length >= 2 && labels.every((l) => LABEL.test(l)) && !/^[0-9]+$/.test(labels.at(-1)!);
}
/** Problem text for a config domain entry, or undefined when valid. Patterns are case-insensitive. */
export function domainPatternProblem(value: unknown, list: "allowedDomains" | "deniedDomains"): string | undefined {
  if (typeof value !== "string" || value === "") return "must be a non-empty string.";
  if (value === "*") return undefined;
  if (/[^\x21-\x7e]/.test(value)) return "must be ASCII; write internationalized names in punycode (xn--…).";
  if (/[/:@?#[\]\\]/.test(value)) return "must be a bare hostname (no scheme, path, port, user or IPv6 literal).";
  if (value.endsWith(".")) return "must not end with a dot.";
  const lower = value.toLowerCase();
  const wildcard = lower.startsWith("*.");
  const base = wildcard ? lower.slice(2) : lower;
  if (base.includes("*")) return "only a single leading *. wildcard is supported.";
  if (!validHostname(base)) return "must be a hostname with at least two labels (IP addresses are not supported).";
  if (wildcard && base.split(".").length < 2) return `is too broad for ${list}.`;
  return undefined;
}
/** Lowercase; strip ONE trailing dot (absolute DNS name). Returns undefined for anything that is not a strict hostname. */
export function normalizeHost(host: string): string | undefined {
  const lower = host.toLowerCase().replace(/\.$/, "");
  return validHostname(lower) ? lower : undefined;
}
export function domainMatches(host: string, pattern: string): boolean {
  const h = normalizeHost(host);
  if (!h) return false;
  if (pattern === "*") return true;
  const p = pattern.toLowerCase();
  return p.startsWith("*.") ? h.endsWith(p.slice(1)) : h === p;
}
export const isDeniedHost = (host: string, network: SandboxNetworkSettings): boolean => network.deniedDomains.some((p) => domainMatches(host, p));
export const isAllowedHost = (host: string, network: SandboxNetworkSettings): boolean =>
  !isDeniedHost(host, network) && (network.allowAll ? normalizeHost(host) !== undefined : network.allowedDomains.some((p) => domainMatches(host, p)));

/** Parse one file's `network` object. Invalid entries are reported (caller fails closed). */
export function parseNetworkConfig(config: Record<string, unknown> | undefined, file: string, errors: string[], warnings: string[]): { allowed: string[]; denied: string[]; allowAll: boolean; allowPrivateNetworks: boolean } {
  const out = { allowed: [] as string[], denied: [] as string[], allowAll: false, allowPrivateNetworks: false };
  const network = config?.network;
  if (network === undefined) return out;
  if (!network || typeof network !== "object" || Array.isArray(network)) { errors.push(`network in ${file} must be an object.`); return out; }
  for (const key of Object.keys(network)) if (key !== "allowedDomains" && key !== "deniedDomains" && key !== "allowPrivateNetworks") errors.push(`Unknown key network.${key} in ${file}.`);
  const priv = (network as Record<string, unknown>).allowPrivateNetworks;
  if (priv !== undefined && typeof priv !== "boolean") errors.push(`network.allowPrivateNetworks in ${file} must be a boolean.`);
  out.allowPrivateNetworks = priv === true;
  for (const list of ["allowedDomains", "deniedDomains"] as const) {
    const value = (network as Record<string, unknown>)[list];
    if (value === undefined) continue;
    if (!Array.isArray(value)) { errors.push(`network.${list} in ${file} must be an array.`); continue; }
    for (const entry of value) {
      const problem = domainPatternProblem(entry, list);
      if (problem) { errors.push(`Invalid network.${list} entry ${JSON.stringify(entry)} in ${file}: ${problem}`); continue; }
      const p = (entry as string).toLowerCase();
      if (list === "allowedDomains" && p === "*") { out.allowAll = true; warnings.push(`${file}: network.allowedDomains contains "*": bash may reach any host not in deniedDomains without asking.`); }
      else (list === "allowedDomains" ? out.allowed : out.denied).push(p);
    }
  }
  return out;
}
export function parsePromptTimeout(config: Record<string, unknown> | undefined, file: string, errors: string[]): number | undefined {
  const value = config?.permissionPromptTimeoutSeconds;
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0 || value > 86_400) { errors.push(`permissionPromptTimeoutSeconds in ${file} must be an integer from 0 (wait) to 86400.`); return undefined; }
  return value;
}

/**
 * Append a domain to `network.allowedDomains` of a sandbox.json, preserving every other key, under a
 * cross-process OS lock (re-read inside the lock, so concurrent writers merge). The write is atomic and
 * no-follow (private 0600 file in a private directory). Refuses a malformed file (never clobbers config).
 */
export async function appendAllowedDomain(anchor: string, file: string, domain: string): Promise<void> {
  if (domainPatternProblem(domain, "allowedDomains") || domain === "*") throw new Error("Refusing to save an invalid domain.");
  const directory = dirname(file);
  const parts = relative(anchor, directory).split(sep);
  if (!isAbsolute(anchor) || !isAbsolute(file) || parts.some((p) => p === "" || p === "." || p === "..")) throw new Error("Config file must be below its trusted anchor directory.");
  // Walk anchor → config dir → lock dir with no-follow pinned opens BEFORE creating anything:
  // a symlinked component is rejected and nothing is created in its target.
  const native = nativeSafety();
  let current = native.pin(anchor);
  let configIdentity: { dev: string; ino: string };
  let lockIdentity: { dev: string; ino: string };
  try {
    for (const part of parts) { const next = native.pinAt(current.fd, part, true); native.close(current.fd); current = next; }
    configIdentity = { dev: current.dev, ino: current.ino };
    const lock = native.pinAt(current.fd, ".sandbox-json-lock", true);
    try { native.secure(lock.fd); lockIdentity = { dev: lock.dev, ino: lock.ino }; } finally { native.close(lock.fd); }
  } finally { native.close(current.fd); }
  const lockDirectory = join(directory, ".sandbox-json-lock");
  await withFileLock(lockDirectory, "lock", async () => {
    let config: Record<string, unknown> = {};
    let text: string | undefined;
    try { text = (await readRegularFile(file, 1024 * 1024, { parentIdentity: configIdentity })).toString("utf8"); } catch (error) { if (!isCode(error, "ENOENT")) throw error; }
    if (text !== undefined) {
      const parsed: unknown = JSON.parse(text);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error(`${file} is not a JSON object; not modified.`);
      config = parsed as Record<string, unknown>;
    }
    const network = config.network === undefined ? {} : config.network;
    if (!network || typeof network !== "object" || Array.isArray(network)) throw new Error(`network in ${file} is not an object; not modified.`);
    const current = (network as Record<string, unknown>).allowedDomains ?? [];
    if (!Array.isArray(current)) throw new Error(`network.allowedDomains in ${file} is not an array; not modified.`);
    if (current.some((d) => typeof d === "string" && d.toLowerCase() === domain)) return;
    config.network = { ...network, allowedDomains: [...current, domain] };
    await atomicWriteFile(file, Buffer.from(JSON.stringify(config, null, 2) + "\n"), { mode: 0o600, rootIdentity: configIdentity });
  }, { timeoutMs: 5000, directoryIdentity: lockIdentity });
}

export type NetworkChoice = "abort" | "once" | "session" | "project" | "everywhere";
export const NETWORK_CHOICE_LABELS: Readonly<Record<NetworkChoice, string>> = Object.freeze({
  abort: "Abort (deny)", once: "Allow once (this command)", session: "Allow for this session",
  project: "Allow for this project (save to .harness/sandbox.json)", everywhere: "Allow everywhere (save to global sandbox.json)",
});
export interface NetworkPromptRequest {
  readonly host: string; readonly port?: number; readonly agentId: string; readonly choices: readonly NetworkChoice[];
  /** Sanitized, secret-redacted, ≤120-char summary of the requesting command (see summarizeCommand). */
  readonly command?: string;
  /** Human label for the requesting agent ("main agent" / "subagent <id>"), sanitized and bounded. */
  readonly agentLabel?: string;
  /** Resolves after the choice is applied: a user-facing note when the outcome differs from the choice (e.g. save fell back to session-only). */
  readonly outcome?: Promise<string | undefined>;
}
export const COMMAND_SUMMARY_MAX = 120;
/**
 * Conservative summary: shell-tokenized (quotes/escapes honored), control chars stripped. Keeps the
 * program name and flag NAMES only; every flag value (`--x=v`, `--x v`, `-x v`), every `NAME=value`
 * assignment and every other argument becomes `…`, except plain hostnames and http(s) URLs, which keep
 * only scheme://host[:port] (userinfo, path, query and fragment dropped). Summarizing stops at the first
 * line break, unquoted `#` comment, unquoted redirection (`>`, `<`, `>>`, `2>`, `&>`, …), heredoc/herestring (`<<`), or substitution (`$(`, backtick, `<(`, `>(`);
 * the remainder becomes a single `…`. Bounded to `max` characters.
 */
export function summarizeCommand(command: string, max = COMMAND_SUMMARY_MAX): string {
  const cut = summaryCutIndex(command);
  const words = shellWords(command.slice(0, cut).replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+/gu, " "));
  if (cut < command.length) words.push("\u0000rest");
  const out: string[] = [];
  let program = true, flagValue = false;
  for (const word of words) {
    if (word === "\u0000rest") { out.push("…"); break; }
    if (/^(?:&&|\|\||[|;&])$/.test(word)) { out.push(word); program = true; flagValue = false; continue; }
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(word) && program) { out.push(`${word.slice(0, word.indexOf("="))}=…`); continue; }
    if (program) { out.push(safeProgram(word)); program = false; continue; }
    const flag = /^(--?[A-Za-z0-9][A-Za-z0-9_-]*)(=.*)?$/.exec(word);
    if (flag) { out.push(flag[2] !== undefined ? `${flag[1]}=…` : flag[1]!); flagValue = flag[2] === undefined; continue; }
    // A word right after a flag may be that flag's value: always hide it (even if host-shaped, e.g. a JWT).
    out.push(flagValue ? "…" : safePositional(word) ?? "…");
    flagValue = false;
  }
  const text = out.join(" ").replace(/(?:… )+…/g, "…");
  const chars = Array.from(text);
  return chars.length > max ? chars.slice(0, max - 1).join("") + "…" : text;
}
function safeProgram(word: string): string {
  const base = word.split("/").pop() ?? "";
  return /^[A-Za-z0-9._+-]{1,64}$/.test(base) ? base : "…";
}
function safePositional(word: string): string | undefined {
  if (validHostname(word.toLowerCase())) return word.toLowerCase();
  if (!/^https?:\/\//i.test(word)) return undefined;
  try {
    const url = new URL(word);
    if (!validHostname(url.hostname)) return undefined;
    return `${url.protocol}//${url.host}`;
  } catch { return undefined; }
}
/**
 * Index where summarizing stops (conservative: quotes are ignored for everything except `#`): any line
 * break, `<<` (heredoc/herestring), `$(`, backtick, `<(`, `>(`, or an unquoted `#` at word start.
 */
function summaryCutIndex(text: string): number {
  let quote: string | undefined;
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!, two = text.slice(i, i + 2);
    if (/[\n\r\v\f\u0085\u2028\u2029]/.test(c) || c === "`" || two === "<<" || two === "$(" || two === "<(" || two === ">(") return i;
    if (quote) { if (c === quote) quote = undefined; else if (quote === '"' && c === "\\") i++; continue; }
    if (c === "'" || c === '"') quote = c;
    else if (c === "\\") i++;
    else if (c === "#" && (i === 0 || /[\s|;&()<>]/.test(text[i - 1]!))) return i;
    else if (c === ">" || c === "<") {
      // Redirection (>, >>, <, <>, >|, N>, &>, N>&M): cut, backing over a leading fd number or `&`.
      let j = i;
      while (j > 0 && /[0-9&]/.test(text[j - 1]!)) j--;
      return j > 0 && !/[\s|;&()]/.test(text[j - 1]!) ? i : j;
    }
  }
  return text.length;
}
/** Minimal POSIX-ish word splitting: '…', "…" (with \ escapes), backslash, and the operators | ; & && ||. */
export function shellWords(text: string): string[] {
  const words: string[] = [];
  let current = "", has = false;
  const push = (): void => { if (has) words.push(current); current = ""; has = false; };
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (c === "'") { const end = text.indexOf("'", i + 1); current += text.slice(i + 1, end < 0 ? text.length : end); has = true; i = end < 0 ? text.length : end; }
    else if (c === '"') {
      i++; has = true;
      for (; i < text.length && text[i] !== '"'; i++) current += text[i] === "\\" && i + 1 < text.length ? text[++i] : text[i];
    } else if (c === "\\" && i + 1 < text.length) { current += text[++i]; has = true; }
    else if (/\s/.test(c)) push();
    else if (c === "|" || c === ";" || c === "&") {
      push();
      const two = text.slice(i, i + 2);
      if (two === "&&" || two === "||") { words.push(two); i++; } else words.push(c);
    } else { current += c; has = true; }
  }
  push();
  return words;
}
const boundLabel = (label: string): string => Array.from(label.replace(/[\p{Cc}\p{Cf}]+/gu, " ").replace(/\s+/g, " ").trim()).slice(0, 80).join("");
/** Trusted presenter (TUI select / ACP permission). Anything but a listed choice is treated as abort. */
export type NetworkPrompt = (request: NetworkPromptRequest, signal: AbortSignal) => Promise<NetworkChoice | undefined>;

export interface NetworkPermissionsOptions {
  readonly settings: SandboxNetworkSettings;
  readonly agentDir: string;
  readonly projectDirectory?: string;
  readonly projectTrusted: boolean;
  /** Absent: unknown domains are denied without asking. */
  readonly prompt?: NetworkPrompt | undefined;
  /** Seconds; 0 waits indefinitely. Default 600. */
  readonly timeoutSeconds?: number | undefined;
  readonly onError?: (message: string) => void;
  /** Non-error outcome notices (e.g. a saved grant fell back to session-only). Defaults to onError. */
  readonly onNotice?: (message: string) => void;
  /** Max prompts per command (default 5); further unknown hosts are denied silently after one notice. */
  readonly maxPromptsPerCommand?: number | undefined;
}
/** One command's network decisions. `end()` aborts pending prompts (late answers are ignored, nothing persisted). */
export interface NetworkInvocation {
  decide(host: string, port: number | undefined): Promise<boolean>;
  end(): void;
  readonly signal: AbortSignal;
}
/**
 * Runtime-scoped network authority. Session grants live only in this object (never written, never
 * exposed to tools). Saved grants also update this runtime's in-memory allow list. Prompts are
 * serialized per runtime; "allow once" lasts for one command (invocation) only.
 */
export class NetworkPermissions {
  private allowed: string[];
  private readonly session = new Set<string>();
  private queue: Promise<unknown> = Promise.resolve();
  private readonly options: NetworkPermissionsOptions;
  constructor(options: NetworkPermissionsOptions) { this.options = options; this.allowed = [...options.settings.allowedDomains]; }
  /** Effective settings for building a command's runtime config (config ∪ saved ∪ session grants). */
  current(): SandboxNetworkSettings {
    return Object.freeze({ allowedDomains: Object.freeze([...new Set([...this.allowed, ...this.session])]), deniedDomains: this.options.settings.deniedDomains, allowAll: this.options.settings.allowAll,
      ...(this.options.settings.allowPrivateNetworks ? { allowPrivateNetworks: true } : {}) });
  }
  get canPrompt(): boolean { return !!this.options.prompt || this.options.settings.allowAll; }
  begin(agentId: string, parent?: AbortSignal, context: { command?: string; agentLabel?: string } = {}): NetworkInvocation {
    const summary = { ...(context.command !== undefined ? { command: summarizeCommand(context.command) } : {}), agentLabel: boundLabel(context.agentLabel ?? agentId) };
    const controller = new AbortController();
    const signal = parent ? AbortSignal.any([parent, controller.signal]) : controller.signal;
    const once = new Set<string>();
    const pending = new Map<string, Promise<boolean>>();
    const limit = this.options.maxPromptsPerCommand ?? 5;
    let prompts = 0, noticed = false;
    return {
      signal,
      end: () => { controller.abort(); once.clear(); pending.clear(); },
      decide: async (rawHost, port) => {
        const host = normalizeHost(rawHost);
        const settings = this.current();
        if (signal.aborted || !host || isDeniedHost(host, settings)) return false;
        if (once.has(host) || isAllowedHost(host, settings)) return true;
        const prompt = this.options.prompt;
        if (!prompt) return false;
        let decision = pending.get(host);
        if (!decision) {
          if (prompts >= limit) {
            if (!noticed) { noticed = true; this.options.onError?.(`This command asked for more than ${limit} unlisted network hosts; further hosts were denied without prompting.`); }
            return false;
          }
          prompts++;
          decision = this.enqueue(() => this.ask(prompt, host, port, agentId, signal, once, summary));
          pending.set(host, decision);
        }
        return decision;
      },
    };
  }
  /** Convenience single decision (own invocation). */
  async decide(host: string, port: number | undefined, agentId: string, signal?: AbortSignal): Promise<boolean> {
    const invocation = this.begin(agentId, signal);
    try { return await invocation.decide(host, port); } finally { invocation.end(); }
  }
  private enqueue<T>(task: () => Promise<T>): Promise<T> {
    const run = this.queue.then(task, task);
    this.queue = run.catch(() => undefined);
    return run;
  }
  private async ask(prompt: NetworkPrompt, host: string, port: number | undefined, agentId: string, signal: AbortSignal, once: Set<string>, context: { command?: string; agentLabel: string }): Promise<boolean> {
    let settle!: (note: string | undefined) => void;
    const outcome = new Promise<string | undefined>((resolve) => { settle = resolve; });
    try { return await this.decideChoice(prompt, host, port, agentId, signal, once, { ...context, outcome }, settle); }
    finally { settle(undefined); }
  }
  private async decideChoice(prompt: NetworkPrompt, host: string, port: number | undefined, agentId: string, signal: AbortSignal, once: Set<string>,
    summary: { command?: string; agentLabel: string; outcome: Promise<string | undefined> }, settle: (note: string | undefined) => void): Promise<boolean> {
    if (signal.aborted) return false;
    // A grant made while this ask waited in the queue answers it without a second prompt.
    const settings = this.current();
    if (isDeniedHost(host, settings)) return false;
    if (once.has(host) || isAllowedHost(host, settings)) return true;
    const choices: NetworkChoice[] = ["abort", "once", "session", ...(this.options.projectTrusted && this.options.projectDirectory ? ["project" as const] : []), "everywhere"];
    const seconds = this.options.timeoutSeconds ?? DEFAULT_PROMPT_TIMEOUT_SECONDS;
    const timeout = new AbortController();
    const timer = seconds > 0 ? setTimeout(() => timeout.abort(), seconds * 1000) : undefined;
    const scope = AbortSignal.any([signal, timeout.signal]);
    let choice: NetworkChoice | undefined;
    try {
      const answer = prompt({ host, ...(port === undefined ? {} : { port }), agentId, choices, ...summary }, scope);
      const aborted = new Promise<undefined>((resolve) => { if (scope.aborted) resolve(undefined); scope.addEventListener("abort", () => resolve(undefined), { once: true }); });
      choice = await Promise.race([answer, aborted]);
    } catch { choice = undefined; }
    finally { clearTimeout(timer); }
    if (scope.aborted || !choice || !choices.includes(choice) || choice === "abort") return false;
    if (choice === "once") once.add(host);
    if (choice === "session") this.session.add(host);
    if (choice === "project" || choice === "everywhere") {
      const [anchor, file] = choice === "project"
        ? [this.options.projectDirectory!, join(this.options.projectDirectory!, ".harness", "sandbox.json")]
        : [this.options.agentDir, join(this.options.agentDir, "pi-config", "sandbox.json")];
      try { await appendAllowedDomain(anchor, file, host); this.allowed.push(host); }
      catch {
        // Non-error notice: ACP shows warnings verbatim (error-level text is replaced with a generic line).
        const notice = `Saved permission failed; allowed for this session only: ${host}`;
        (this.options.onNotice ?? this.options.onError)?.(notice);
        this.session.add(host);
        settle(notice);
      }
    }
    return !signal.aborted;
  }
}
