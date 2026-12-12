import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { CustomEditor } from "@earendil-works/pi-coding-agent";
import { ContractError } from "../../core/errors.ts";
import type { ExtensionContext } from "../../core/pi/index.ts";
import { retryCause, type RootRetryUI } from "./escalation.ts";

type Choice = "allow" | "deny" | "cancelled" | "unavailable";
interface ReviewTerminal {
  readonly mode: unknown;
  readonly terminal: { readonly columns: number; readonly rows: number };
  readonly hasOverlayEntries: boolean;
  hasOverlay(): boolean;
  getFocusedComponent(): unknown;
  getScreenLines(): string[];
  requestRender(): void;
}

function display(value: unknown): string {
  return (JSON.stringify(value) ?? "null").replace(/[^\x20-\x7e]/gu, character => `\\u{${character.codePointAt(0)!.toString(16)}}`);
}

function review(ui: ExtensionContext["ui"], details: string[], signal: AbortSignal): Promise<Choice> {
  const { matchesKey, isKeyRelease, isKeyRepeat, stripTerminalSequences } = createRequire(import.meta.resolve("@earendil-works/pi-coding-agent"))("@earendil-works/pi-tui") as {
    matchesKey(data: string, key: string): boolean;
    isKeyRelease(data: string): boolean;
    isKeyRepeat(data: string): boolean;
    stripTerminalSequences(text: string): string;
  };
  const key = `sandbox-review-${randomUUID()}`;
  return new Promise(resolve => {
    let done = false, installed = false, stop: (() => void) | undefined;
    let tui: ReviewTerminal | undefined, editor: object | undefined;
    let columns = 0, rows = 0, page = 0, reviewed = 0, armed = false, revision = 0;
    let frame: { lines: string[]; pages: number } | undefined;
    const finish = (choice: Choice) => {
      if (done) return;
      done = true; frame = undefined;
      signal.removeEventListener("abort", cancel);
      // Pi can call dispose from inside setWidget/reset; don't reenter its widget maps.
      queueMicrotask(() => {
        try { stop?.(); } catch { /* Closed listeners cannot process input. */ }
        try { if (installed) ui.setWidget(key, undefined); } catch { /* Closed widgets render nothing. */ }
        resolve(choice);
      });
    };
    const cancel = () => finish("cancelled");
    const invalidate = () => { frame = undefined; revision++; };
    const reset = () => { page = 0; reviewed = 0; armed = false; invalidate(); };
    const safeEditor = (): object | undefined => {
      if (!tui || tui.mode !== "fullscreen" || typeof tui.getScreenLines !== "function" ||
          typeof tui.getFocusedComponent !== "function" || typeof tui.hasOverlay !== "function" ||
          tui.hasOverlayEntries !== false || tui.hasOverlay() !== false) return;
      const focused = tui.getFocusedComponent();
      // Do not trust duck typing, subclass editors, or a class from a different SDK graph.
      if (focused instanceof CustomEditor && Object.getPrototypeOf(focused) === CustomEditor.prototype) return focused;
    };
    const geometry = () => {
      const width = tui?.terminal?.columns, height = tui?.terminal?.rows;
      return typeof width === "number" && Number.isSafeInteger(width) && width >= 64 &&
        typeof height === "number" && Number.isSafeInteger(height) && height >= 12 ? { width, height } : undefined;
    };
    const visible = () => {
      if (!tui || !frame) return false;
      const screen = tui.getScreenLines();
      if (!Array.isArray(screen) || screen.length !== rows || !screen.every(line => typeof line === "string")) return false;
      const lines = screen.map(line => stripTerminalSequences(line).trimEnd());
      return lines.some((line, index) => line === frame!.lines[0] && frame!.lines.every((part, offset) => lines[index + offset] === part));
    };
    signal.addEventListener("abort", cancel, { once: true });
    if (signal.aborted) { cancel(); return; }
    try {
      ui.setWidget(key, (terminal) => {
        tui = terminal as unknown as ReviewTerminal;
        editor = safeEditor();
        if (!editor || !geometry()) finish("unavailable");
        return {
          invalidate: reset,
          dispose() { installed = false; cancel(); },
          render(width) {
            if (done) return [];
            try {
              const size = geometry();
              if (!size || width !== size.width || safeEditor() !== editor) { finish("unavailable"); return []; }
              if (columns !== width || rows !== size.height) { reset(); columns = width; rows = size.height; }
              if (frame) return frame.lines;
              const contentWidth = Math.min(width, 120) - 4;
              const lines = details.flatMap(detail => {
                const result: string[] = [];
                while (detail.length > contentWidth) { result.push(detail.slice(0, contentWidth - 1) + ">"); detail = detail.slice(contentWidth - 1); }
                return [...result, detail];
              });
              const pageSize = Math.min(6, Math.floor(rows / 3));
              const pages = Math.ceil(lines.length / pageSize);
              const end = page === pages - 1;
              frame = { pages, lines: [
                `Sandbox ${key.slice(-12)}.${revision} - page ${page + 1}/${pages}`,
                ...lines.slice(page * pageSize, (page + 1) * pageSize).map(line => `| ${line} |`),
                armed ? "Armed: Alt+Y allows once; Alt+D denies." : end ?
                  "End of review: Alt+A arms; Alt+D denies." : "Alt+N reviews this page and advances; Alt+D denies.",
              ] };
              return frame.lines;
            } catch { finish("unavailable"); return []; }
          },
        };
      }, { placement: "aboveEditor" });
      installed = true;
      if (done) return;
      if (!tui || !editor) { finish("unavailable"); return; }
      stop = ui.onTerminalInput(data => {
        if (done || signal.aborted) return;
        try {
          const size = geometry();
          if (!size || safeEditor() !== editor) { finish("unavailable"); return; }
          if (isKeyRelease(data) || isKeyRepeat(data)) return;
          const deny = matchesKey(data, "alt+d"), next = matchesKey(data, "alt+n"), arm = matchesKey(data, "alt+a"), yes = matchesKey(data, "alt+y");
          if (!deny && !next && !arm && !yes) {
            if (armed) { reset(); tui?.requestRender(); }
            return;
          }
          if (!frame || size.width !== columns || size.height !== rows || !visible()) {
            // Unknown or stale geometry: do not steal keys from an editor that may not show this review.
            if (frame || size.width !== columns || size.height !== rows) reset();
            tui?.requestRender();
            return;
          }
          if (deny) finish("deny");
          else if (next && !armed && page === reviewed && page < frame.pages - 1) { reviewed++; page++; invalidate(); }
          else if (arm && !armed && page === reviewed && page === frame.pages - 1) { armed = true; invalidate(); }
          else if (yes && armed) finish("allow");
          if (!done) tui?.requestRender();
          return { consume: true };
        } catch { finish("unavailable"); return; }
      });
      if (typeof stop !== "function") finish("unavailable");
    } catch { finish("unavailable"); }
  });
}

export function createRootRetryUI(context: ExtensionContext): RootRetryUI {
  return { async requestRetry(request, signal) {
    if (signal.aborted) throw new ContractError("Sandbox approval cancelled.");
    if (!context.hasUI || context.mode !== "tui" || typeof context.ui?.setWidget !== "function" || typeof context.ui?.onTerminalInput !== "function") {
      throw new ContractError("Sandbox approval unavailable outside the Pi terminal; no trusted ACP permission integration is bound.");
    }
    const cause = retryCause(request);
    if (cause.kind !== "verified-restriction" || !request.restriction?.evidence || request.narrowAvailable === false ||
        (!request.requested.paths.length && !request.requested.hosts.length)) throw new ContractError("Sandbox approval unavailable: no verified, executable narrow scope.");
    const paths = request.requested.paths.map(({ path, access }) => ({ path, access: access === "write" ? "read + write" : "read" }));
    const scope = `Requested additional access (not granted): paths ${display(paths)}; exact hosts ${display(request.requested.hosts)}.`;
    const details = [
      `Invocation: ${display(request.requestId)}; requester: ${display(request.agentId)}`,
      `Command: ${display(request.command)}`, `Cwd: ${display(request.cwd)}`, `Reason: ${display(request.reason)}`,
      `Policy: ${display(request.policyRevision)}; binding: ${display(request.proposalFingerprint)}`,
      "Requested additional access (not granted):",
      ...paths.map(({ path, access }) => `  ${access}: ${display(path)}`),
      `  Exact hosts: ${display(request.requested.hosts)}`,
      "Directory grants include descendants. Baseline policy is unchanged.",
      `Verified evidence: ${display(cause.detail)}`, "The first attempt may already have changed state. This reruns once.",
    ];
    const result = await review(context.ui, details, signal);
    if (signal.aborted || result === "cancelled") throw new ContractError("Sandbox approval cancelled.");
    if (result === "deny") return { kind: "deny" };
    if (result !== "allow") throw new ContractError(`Sandbox approval unavailable: cannot verify unobscured review in a focused Pi fullscreen editor. No retry launched.\n${scope}`);
    return { kind: "allow-once", reason: request.reason, paths: request.requested.paths, hosts: request.requested.hosts };
  } };
}
