import type { LineRange } from "../../core/types.ts";
import { validateRange } from "./service.ts";

/**
 * Native-TUI inline reference tokens: `@[relative/path]`, `@[folder/]`, `@[path:2-7]`, `@[path:3-]`.
 *
 * Only this explicit bracket syntax is a reference; plain `@path` prose never is. Inside the
 * brackets `\` escapes the next character (`\]`, `\\`); a literal colon that would otherwise read
 * as a line-range suffix is written `\:`. Paths with control/line-separator characters have no
 * inline form (callers fall back to the selected-attachment list).
 */
export interface InlineToken {
  readonly start: number;
  readonly end: number;
  /** Exact token text as it appears in the draft. */
  readonly token: string;
  readonly path: string;
  readonly directory: boolean;
  readonly range?: LineRange;
  /**
   * Explicit typed namespace (`@[fetch:…]`, `@[thread:…]`, `@[skill:…]`, `@[generated:…]`). Such
   * tokens are references only while bound in the current session (by exact token text); an
   * unbound typed token is plain prose and never triggers a lookup, fetch or capture. `path` then
   * holds the readable label. `@[file:…]` is an explicit file namespace using the file grammar.
   */
  readonly namespace?: TypedNamespace;
}
export type TypedNamespace = "fetch" | "thread" | "skill" | "generated";
const NAMESPACE = /^(fetch|thread|skill|generated|file):/;
export const MAX_TYPED_LABEL = 160;
/** Readable, bounded, terminal-safe typed token. The label is display text only, never resolved. */
export function formatTypedReference(namespace: TypedNamespace | "file", label: string, ordinal = 1): string {
  let clean = label.replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2066-\u2069]/g, " ").replace(/\s+/g, " ").trim() || "untitled";
  // The ordinal suffix is reserved inside the bound, so distinct ordinals always yield distinct tokens.
  const suffix = ordinal > 1 ? ` (${Math.floor(ordinal)})` : "";
  if (clean.length + suffix.length > MAX_TYPED_LABEL) clean = `${clean.slice(0, MAX_TYPED_LABEL - suffix.length - 1)}…`;
  clean += suffix;
  return `@[${namespace}:${clean.replace(/[\\\]]/g, (char) => `\\${char}`)}]`;
}

const CONTROL = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/;
const RANGE_TAIL = /^(\d+)(?:-(\d*))?$/;
// Not preceded by a word character, `@` or `\` (e.g. `a@[b]` or `\@[x]` stay prose).
const PATTERN = /(?<![\w@\\])@\[((?:[^\]\\\n]|\\[^\n])*)\]/g;
export const MAX_INLINE_TOKEN = 4096;

export function formatInlineReference(path: string, directory: boolean, range?: LineRange): string | undefined {
  const clean = path.replace(/\/+$/, "");
  if (!clean || CONTROL.test(clean) || clean.length > MAX_INLINE_TOKEN - 32 || (directory && range)) return undefined;
  let body = clean.replace(/[\\\]]/g, (char) => `\\${char}`);
  // A file literally named `x:12` must not read as `x` lines 12-EOF.
  if (!directory) body = body.replace(/:(?=\d+(?:-\d*)?$)/, "\\:");
  // A real path such as `thread:x` must not read as a typed namespace.
  body = body.replace(NAMESPACE, (prefix) => `${prefix.slice(0, -1)}\\:`);
  return `@[${body}${directory ? "/" : ""}${range ? `:${range.startLine}-${range.endLine ?? ""}` : ""}]`;
}

/** All well-formed inline tokens in `text`, in order. Malformed ones are ordinary prose. */
export function parseInlineReferences(text: string): InlineToken[] {
  const tokens: InlineToken[] = [];
  for (const match of text.matchAll(PATTERN)) {
    if (match[0].length > MAX_INLINE_TOKEN) continue;
    let body = match[1]!;
    const typed = NAMESPACE.exec(body)?.[1];
    if (typed && typed !== "file") {
      let label = "";
      const rest = body.slice(typed.length + 1);
      for (let index = 0; index < rest.length; index++) label += rest[index] === "\\" ? rest[++index] ?? "" : rest[index];
      if (!label.trim() || CONTROL.test(label)) continue;
      tokens.push({ start: match.index, end: match.index + match[0].length, token: match[0], path: label, directory: false, namespace: typed as TypedNamespace });
      continue;
    }
    if (typed === "file") body = body.slice(5);
    let path = "";
    let lastColon = -1;
    for (let index = 0; index < body.length; index++) {
      const char = body[index]!;
      if (char === "\\") { path += body[++index] ?? ""; continue; }
      if (char === ":") lastColon = path.length;
      path += char;
    }
    let range: LineRange | undefined;
    const tail = lastColon >= 0 ? RANGE_TAIL.exec(path.slice(lastColon + 1)) : null;
    if (tail) {
      range = { startLine: Number(tail[1]), ...(tail[2] ? { endLine: Number(tail[2]) } : {}) };
      try { validateRange(range); } catch { continue; }
      path = path.slice(0, lastColon);
    }
    const directory = path.endsWith("/");
    path = path.replace(/\/+$/, "");
    if (!path || CONTROL.test(path) || (directory && range)) continue;
    tokens.push({ start: match.index, end: match.index + match[0].length, token: match[0], path, directory, ...(range ? { range } : {}) });
  }
  return tokens;
}
