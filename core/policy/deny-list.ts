// Hard deny list: resource patterns that no profile, approval, grant or retry can override.
// Pure matching lives here so every route (policy broker, workspace enumeration, attachments,
// native command staging) reaches it through `isProtectedPath`, regardless of loaded extensions.
//
// Bash contract: on macOS (Seatbelt) the generated globs deny read/write of matching files at any
// time. On Linux (bubblewrap) sandbox-runtime expands denyRead globs only for files that EXIST when
// the command is wrapped and ignores glob denyWrite, so the contract is narrower: existing
// deny-listed files are unreadable by bash, but a command may create and use a NEW deny-listed file
// inside its writable private copy during that one invocation. Such a file is never visible to
// in-process tools, never proposed/published, and is rejected when a live command view is collected.
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { EMPTY_NETWORK_SETTINGS, parseNetworkConfig, parsePromptTimeout, type SandboxNetworkSettings } from "./network.ts";

export const DEFAULT_DENY_PATTERNS: readonly string[] = Object.freeze([".env", ".env.*", "*.pem", "*.key"]);
export const SANDBOX_CONFIG_FILE = "sandbox.json";
const MAX_CONFIG_BYTES = 64 * 1024;
/** Project file lives in the private, always-protected `.harness` store: agents can never write it. */
export const PROJECT_SANDBOX_CONFIG = join(".harness", SANDBOX_CONFIG_FILE);

export interface SandboxSettings {
  /** Effective deny patterns: always-on defaults ∪ global ∪ trusted project. */
  readonly denyPatterns: readonly string[];
  /** Global-only opt-in. */
  readonly allowSSHAgentSocket: boolean;
  /** Bash network domain lists (global ∪ trusted project; denies always win). Omitted = none. */
  readonly network?: SandboxNetworkSettings;
  /** Network permission prompt timeout in seconds (0 = wait); global wins over project. */
  readonly permissionPromptTimeoutSeconds?: number;
  /** Human-readable config problems (never file contents). */
  readonly warnings: readonly string[];
  /** Present when any configured entry/file is invalid: runtimes must refuse to start (fail closed). */
  readonly invalid?: readonly string[];
}

// ASCII-only case folding, identical to the `[xX]` sets emitted for sandbox-runtime (whose regexes are case-sensitive).
const foldAscii = (text: string): string => text.replace(/[A-Za-z]/g, (c) => `[${c.toLowerCase()}${c.toUpperCase()}]`);
const literal = (c: string): string => /[A-Za-z]/.test(c) ? foldAscii(c) : c.replace(/[.+^${}()|[\]\\]/g, "\\$&");

interface Compiled { readonly pattern: string; readonly basename: boolean; readonly regex: RegExp }
const compile = (pattern: string): Compiled => {
  const trimmed = normalizePattern(pattern);
  const basename = !trimmed.includes("/");
  let source = "";
  for (let i = 0; i < trimmed.length; i++) {
    const c = trimmed[i]!;
    if (c === "*" && trimmed[i + 1] === "*") {
      const slash = trimmed[i + 2] === "/";
      source += slash ? "(?:.*/)?" : ".*"; i += slash ? 2 : 1;
    } else if (c === "*") source += "[^/]*";
    else source += literal(c);
  }
  // No `i`/`u` flags: ASCII folding only; `*`/`**` are unit-count independent, so NFC/NFD names match identically.
  return { pattern, basename, regex: new RegExp(`^${source}$`, "s") };
};

/** Grammar: printable ASCII literals, `*`, `**`, `/`. Rejected: non-ASCII (Unicode case folding/normalization
 * differ from the OS globs), `?` (Linux runtime counts UTF-16 units, macOS Seatbelt matches UTF-8 path text, so a
 * single-character wildcard cannot match identically), brackets/braces (runtime sets vs. literal text). */
const UNSUPPORTED = /[^\x20-\x7e]|[?[\]{}\\]/;
const segmentsCanonical = (p: string): boolean => normalizePattern(p).split("/").every((s) => s !== "" && s !== "." && s !== "..");
/** Strip ONE leading `./` and trailing `/` (the only accepted noncanonical spellings). */
export const normalizePattern = (p: string): string => p.replace(/^\.\//, "").replace(/\/$/, "");
const validPattern = (p: unknown): p is string =>
  typeof p === "string" && p.trim() !== "" && p.length <= 512 && !UNSUPPORTED.test(p) && !p.startsWith("/") && segmentsCanonical(p);

export const DEFAULT_SANDBOX_SETTINGS: SandboxSettings = Object.freeze({ denyPatterns: DEFAULT_DENY_PATTERNS, allowSSHAgentSocket: false, warnings: Object.freeze([]) as readonly string[] });
const DEFAULT_COMPILED: readonly Compiled[] = DEFAULT_DENY_PATTERNS.map(compile);
const compiledCache = new WeakMap<SandboxSettings, readonly Compiled[]>();
/** Defaults are ALWAYS enforced; runtime settings can only add. No process-global mutable state. */
function compiledFor(settings?: SandboxSettings): readonly Compiled[] {
  if (!settings || settings === DEFAULT_SANDBOX_SETTINGS) return DEFAULT_COMPILED;
  let compiled = compiledCache.get(settings);
  if (!compiled) {
    const extra = settings.denyPatterns.filter((p) => !DEFAULT_DENY_PATTERNS.includes(p) && validPattern(p));
    compiled = [...DEFAULT_COMPILED, ...extra.map(compile)];
    compiledCache.set(settings, compiled);
  }
  return compiled;
}

/** Returns the matching rule for a relative (or absolute) path, checking every suffix of components.
 * Without runtime settings only the built-in defaults apply (never fewer). */
export function denyListMatch(path: string, settings?: SandboxSettings): string | undefined {
  const parts = path.replaceAll("\\", "/").split("/").filter((part) => part !== "" && part !== ".");
  for (const rule of compiledFor(settings)) {
    if (rule.basename ? parts.some((part) => rule.regex.test(part))
      : parts.some((_part, start) => parts.slice(start).some((_x, end) => rule.regex.test(parts.slice(start, start + end + 1).join("/"))))) return rule.pattern;
  }
  return undefined;
}
export function denyListMessage(path: string, settings?: SandboxSettings): string | undefined {
  const rule = denyListMatch(path, settings);
  return rule === undefined ? undefined : `protected (blocked by deny list: ${rule})`;
}

function readJson(file: string, errors: string[]): Record<string, unknown> | undefined {
  let fd: number;
  // Keep regular-file symlinks usable, but never block opening a FIFO or read a special target.
  try { fd = openSync(file, constants.O_RDONLY | constants.O_NONBLOCK); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") errors.push(`Cannot read ${file}.`); return undefined; }
  let text: string;
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) { errors.push(`${file} must be a regular file.`); return undefined; }
    if (stat.size > MAX_CONFIG_BYTES) { errors.push(`${file} exceeds ${MAX_CONFIG_BYTES} bytes.`); return undefined; }
    // Read at most one byte beyond the cap even if the open file grows after fstat.
    const bytes = Buffer.allocUnsafe(MAX_CONFIG_BYTES + 1);
    let offset = 0;
    while (offset < bytes.length) {
      const received = readSync(fd, bytes, offset, bytes.length - offset, null);
      if (!received) break;
      offset += received;
    }
    if (offset > MAX_CONFIG_BYTES) { errors.push(`${file} exceeds ${MAX_CONFIG_BYTES} bytes.`); return undefined; }
    text = bytes.toString("utf8", 0, offset);
  } catch { errors.push(`Cannot read ${file}.`); return undefined; }
  finally { closeSync(fd); }
  try {
    const value: unknown = JSON.parse(text);
    if (value && typeof value === "object" && !Array.isArray(value)) return value as Record<string, unknown>;
  } catch { /* reported below */ }
  errors.push(`${file} is not a valid JSON object.`);
  return undefined;
}
function patternsOf(config: Record<string, unknown> | undefined, file: string, errors: string[]): string[] {
  const denyList = config?.denyList;
  if (denyList === undefined) return [];
  if (!denyList || typeof denyList !== "object" || Array.isArray(denyList)) { errors.push(`denyList in ${file} must be an object.`); return []; }
  const list = (denyList as Record<string, unknown>).patterns;
  if (list === undefined) return [];
  if (!Array.isArray(list)) { errors.push(`denyList.patterns in ${file} must be an array.`); return []; }
  for (const p of list) if (!validPattern(p)) errors.push(`Invalid deny pattern ${JSON.stringify(p)} in ${file}: ${patternProblem(p)}`);
  return list.filter(validPattern).map(normalizePattern);
}
function patternProblem(p: unknown): string {
  if (typeof p !== "string" || p.trim() === "") return "must be a non-empty string.";
  if (p.length > 512) return "is longer than 512 characters.";
  if (UNSUPPORTED.test(p)) return "only printable ASCII literals, *, ** and / are supported (no non-ASCII, ?, brackets, braces or backslashes).";
  if (p.startsWith("/")) return "must be relative (no leading /).";
  return "segments must be non-empty and may not be . or .. (only one leading ./ and trailing / are allowed).";
}

export interface LoadSandboxSettingsOptions {
  /** Pi agent dir (getAgentDir(), honoring PI_CODING_AGENT_DIR). Global file: <agentDir>/pi-config/sandbox.json. */
  readonly agentDir: string;
  readonly projectDirectory?: string;
  readonly projectTrusted?: boolean;
}
/**
 * Global: { "denyList": { "patterns": [...] }, "allowSSHAgentSocket": false }
 * Project (<project>/.harness/sandbox.json, trusted projects only): { "denyList": { "patterns": [...] } }.
 * Built-in defaults are always on and cannot be disabled. Project entries are additive; project
 * `allowSSHAgentSocket` is ignored. The result is runtime-scoped: thread it into that runtime's
 * workspace/policy/OS backend; never install it process-wide.
 */
export function loadSandboxSettings(options: LoadSandboxSettingsOptions): SandboxSettings {
  const warnings: string[] = [], errors: string[] = [];
  const globalFile = join(options.agentDir, "pi-config", SANDBOX_CONFIG_FILE);
  const global = readJson(globalFile, errors);
  const patterns = [...DEFAULT_DENY_PATTERNS, ...patternsOf(global, globalFile, errors)];
  const net = parseNetworkConfig(global, globalFile, errors, warnings);
  let timeout = parsePromptTimeout(global, globalFile, errors);
  if (options.projectDirectory && options.projectTrusted === true) {
    const projectFile = join(options.projectDirectory, PROJECT_SANDBOX_CONFIG);
    const project = readJson(projectFile, errors);
    patterns.push(...patternsOf(project, projectFile, errors));
    const projectNet = parseNetworkConfig(project, projectFile, errors, warnings);
    net.allowed.push(...projectNet.allowed); net.denied.push(...projectNet.denied); net.allowAll ||= projectNet.allowAll;
    if (projectNet.allowPrivateNetworks) warnings.push(`${projectFile}: network.allowPrivateNetworks is global-only and was ignored.`);
    timeout ??= parsePromptTimeout(project, projectFile, errors);
    if (project && "allowSSHAgentSocket" in project) warnings.push(`${projectFile}: allowSSHAgentSocket is global-only and was ignored.`);
  }
  const network: SandboxNetworkSettings = net.allowed.length || net.denied.length || net.allowAll || net.allowPrivateNetworks
    ? Object.freeze({ allowedDomains: Object.freeze([...new Set(net.allowed)]), deniedDomains: Object.freeze([...new Set(net.denied)]), allowAll: net.allowAll,
      ...(net.allowPrivateNetworks ? { allowPrivateNetworks: true } : {}) }) : EMPTY_NETWORK_SETTINGS;
  return Object.freeze({ denyPatterns: Object.freeze([...new Set(patterns)]), allowSSHAgentSocket: global?.allowSSHAgentSocket === true, network,
    ...(timeout === undefined ? {} : { permissionPromptTimeoutSeconds: timeout }), warnings: Object.freeze(warnings),
    ...(errors.length ? { invalid: Object.freeze(errors) } : {}) });
}

export class SandboxConfigError extends Error {
  readonly problems: readonly string[];
  constructor(problems: readonly string[]) {
    super(`Sandbox deny-list configuration is invalid (deny list or network domains), so file and bash access is disabled. Fix it and restart:\n- ${problems.join("\n- ")}`);
    this.problems = problems;
    this.name = "SandboxConfigError";
  }
}
/** Fail closed: a hard-deny policy with an invalid configured entry must not start a runtime. */
export function assertSandboxSettingsValid(settings: SandboxSettings): void {
  if (settings.invalid?.length) throw new SandboxConfigError(settings.invalid);
}

/** Canonical SSH agent socket, or undefined if disabled/unset/missing/not a socket. */
export function resolveSSHAgentSocket(enabled: boolean, value = process.env.SSH_AUTH_SOCK): string | undefined {
  if (!enabled || !value || !value.startsWith("/")) return undefined;
  try {
    const real = realpathSync(value);  // e.g. /var/... → /private/var/... on macOS
    return lstatSync(real).isSocket() ? real : undefined;
  } catch { return undefined; }
}

const segmentRegex = (segment: string): RegExp =>
  new RegExp(`^${segment.split("").map((c) => c === "*" ? "[^/]*" : literal(c)).join("")}$`, "s");

/** Intersect a slash pattern with a mount's logical prefix. Mirrors `denyListMatch`: the pattern may match a
 * window starting at any prefix offset. Returns "all" when some window completes inside the prefix (or only `**`
 * remains), else the anchored mount-relative remainders. Segments mixing `**` with other text fail closed. */
function prefixRemainders(pattern: string, parts: readonly string[]): "all" | string[] {
  const segs = pattern.split("/").filter((s) => s !== "");
  if (segs.some((s) => s.includes("**") && s !== "**")) return "all";
  const out = new Set<string>();
  for (let start = 0; start < parts.length; start++) {
    let states = new Set([0]);
    for (const part of parts.slice(start)) {
      const next = new Set<number>();
      for (const i of states) {
        if (i >= segs.length) return "all";
        if (segs[i] === "**") { next.add(i); if (i + 1 < segs.length && segmentRegex(segs[i + 1]!).test(part)) next.add(i + 2); }
        else if (segmentRegex(segs[i]!).test(part)) next.add(i + 1);
      }
      states = next;
      if (!states.size) break;
    }
    for (const i of states) {
      const rest = segs.slice(i);
      // Window completed, or only `**` remains (any mount entry extends it): the whole mount is covered.
      if (rest.every((s) => s === "**") || (rest.length === 1 && /^\*+$/.test(rest[0]!))) return "all";
      out.add(rest.join("/"));
      if (rest[0] === "**") out.add(rest.slice(1).join("/"));
    }
  }
  return [...out];
}

/** True when a slash deny pattern covers every entry of a mount at `prefix` (whole-root mounts must fail closed). */
export function denyCoversWholeMount(prefix: string, settings?: SandboxSettings): boolean {
  const parts = prefix.split("/").filter((part) => part !== "" && part !== ".");
  if (!parts.length) return false;
  if (denyListMatch(prefix, settings)) return true;
  const patterns = [...new Set([...DEFAULT_DENY_PATTERNS, ...(settings?.denyPatterns ?? [])])].filter(validPattern);
  return patterns.some((p) => { const rel = normalizePattern(p); return rel.includes("/") && prefixRemainders(rel, parts) === "all"; });
}

/** Absolute sandbox-runtime glob entries for one mount root. Basename patterns match at any depth.
 * `prefix` is the mount's project-relative logical path; slash patterns are intersected with it
 * (see `prefixRemainders`), denying the whole mount when the prefix alone satisfies the pattern. */
export function sandboxDenyGlobs(root: string, patterns: readonly string[] = DEFAULT_DENY_PATTERNS, prefix = ""): string[] {
  const base = root.replace(/\/+$/, "");
  const parts = prefix.split("/").filter((part) => part !== "" && part !== ".");
  // sandbox-runtime compiles globs to case-sensitive regexes (macOS Seatbelt and Linux expansion); fold each letter
  // of the PATTERN part into a `[xX]` set (passed through as a regex class) to match the case-insensitive in-process rule.
  const fold = foldAscii;
  return [...new Set([...DEFAULT_DENY_PATTERNS, ...patterns.filter(validPattern)])].flatMap((p) => {
    const rel = normalizePattern(p);
    if (!rel.includes("/")) return [`${base}/**/${fold(rel)}`];
    // denyListMatch protects a path when ANY ancestor window matches, so every glob also covers descendants.
    const tails = [rel, `${rel}/**`, `**/${rel}`, `**/${rel}/**`];
    let whole = false;
    if (parts.length && denyListMatch(parts.join("/"), { denyPatterns: [p], allowSSHAgentSocket: false, warnings: [] }) === p) whole = true;
    if (parts.length) {
      const remainders = prefixRemainders(rel, parts);
      if (remainders === "all") whole = true;
      else for (const r of remainders) if (r) tails.push(r, `${r}/**`);
    }
    return [...new Set([...(whole ? [base, `${base}/**`] : []), ...tails.map((t) => `${base}/${fold(t)}`)])];
  });
}
