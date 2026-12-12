import type { SymbolIndexer, TokenCounter } from "../../core/attachments/index.ts";
import { defineManagedExtension } from "../../core/pi/index.ts";
import { confirmMenu } from "../../core/pi/menu.ts";
import { findGeneratedDraftEditor } from "../../core/pi/attachment-draft.ts";
import type { GeneratedDraftEditor } from "../../core/pi/attachment-draft.ts";
import type { ExtensionCommandContext, ExtensionContext, NativeFeatureAccess } from "../../core/pi/index.ts";
import type { ExtensionAPI } from "../../core/pi/index.ts";
import type { NativeHostPorts } from "../../core/runtime/native-services.ts";
import type { HarnessRuntime } from "../../core/runtime/index.ts";
import type { AgentId } from "../../core/types.ts";
import { conservativeCounter, fileKey, RepositoryMapService } from "./map.ts";
import type { MapHints } from "./map.ts";
import { compare, TreeSitterSymbolIndexer } from "./tree-sitter.ts";
import { repositoryMapAttachment } from "./attachments.ts";
import { NativeTreeSitterUnavailable } from "./native-loader.ts";

export interface RepositoryMapOptions {
  readonly indexer?: SymbolIndexer;

  readonly defaultTokenBudget?: number;
  readonly maxSourceBytes?: number;
  readonly selectedAgent?: (context: ExtensionCommandContext, runtime: HarnessRuntime) => AgentId | Promise<AgentId>;
  readonly hints?: (agentId: AgentId, context: ExtensionCommandContext) => MapHints | Promise<MapHints>;
  /** Must count for context.model, not a provider's unrelated default model. */
  readonly selectedTokenizer?: (context: ExtensionCommandContext) => TokenCounter | undefined | Promise<TokenCounter | undefined>;
}

export function createRepositoryMapExtension(options: RepositoryMapOptions = {}) {
  const defaultBudget = options.defaultTokenBudget ?? 2048;
  if (!Number.isSafeInteger(defaultBudget) || defaultBudget < 0) throw new Error("Invalid default repository-map token budget");
  return defineManagedExtension("repository-map", (pi, runtime) => {
    const syntaxDiagnostics = new Map<string, string>();
    const indexer = options.indexer ?? new TreeSitterSymbolIndexer(undefined, (language, error) => {
      syntaxDiagnostics.set(language, error instanceof NativeTreeSitterUnavailable ? error.message : "Tree-sitter parser/query failed; using paths only.");
    });
    const service = new RepositoryMapService({
      workspace: runtime.workspace, policy: runtime.policy, indexer,
      ...(options.maxSourceBytes === undefined ? {} : { maxSourceBytes: options.maxSourceBytes }),
    });
    let closed = false;
    let busy = false;
    const assertOpen = () => { if (closed) throw new Error("Repository map session is closed"); };
    pi.on("session_shutdown", () => { closed = true; service.cache.clear(); });
    pi.registerCommand("repo-map", {
      description: "Preview a repository map; insert it into the current draft when the context-attachments composer is active. Usage: /repo-map [token-budget]",
      async handler(args, context) {
        if (busy) { context.ui.notify("A repository-map preview is already open", "warning"); return; }
        if (!context.hasUI) { context.ui.notify("/repo-map requires preview-capable UI; no attachment was queued", "warning"); return; }
        const value = args.trim();
        const budget = value === "" ? defaultBudget : /^\d+$/u.test(value) ? Number(value) : NaN;
        if (!Number.isSafeInteger(budget) || budget < 0) { context.ui.notify("Usage: /repo-map [nonnegative token-budget]", "error"); return; }
        busy = true;
        try {
          assertOpen();
          const agentId = options.selectedAgent ? await options.selectedAgent(context, runtime) : runtime.scope.agentId;
          const hints = options.hints ? await options.hints(agentId, context) : await editedFiles(runtime, agentId);
          const counter = await options.selectedTokenizer?.(context) ?? conservativeCounter;
          const map = await service.generate(agentId, budget, hints, counter);
          const summary = `${map.tokenCount}/${budget} tokens${map.estimated ? " (conservative estimate; selected-model tokenizer unavailable)" : " (selected-model tokenizer)"}; ${map.entries.length} files; ${map.omitted} omitted.`;
          // Capture the exact draft editor for THIS runtime/context before offering Attach; no hidden queue.
          const editor = findGeneratedDraftEditor(pi, runtime, context);
          const canAttach = editor !== undefined && map.entries.length > 0;
          const diagnostics = [...syntaxDiagnostics].map(([language, message]) => `${language}: ${message}`).join("\n");
          const accepted = await confirmMenu(context,
            `Repository map preview — ${JSON.stringify(agentId)}`,
            `${summary}${diagnostics ? `\n${diagnostics}` : ""}\n\n${map.text || "The header does not fit this budget."}\n${canAttach ? "Attach this map to the next prompt?" : "Preview only: " + (editor ? "no complete file entries fit." : "no context-attachments draft editor is active for this session; nothing will be attached.")}`,
          );
          if (!accepted || !canAttach) return;
          assertOpen();
          await service.reauthorize(map);
          const attachment = await runtime.attachments.storeGenerated(repositoryMapAttachment(map));
          // Storage is asynchronous; do not insert a map revoked while it was being stored.
          assertOpen();
          await service.reauthorize(map);
          notifyInserted(context, editor!, attachment.id);
        } catch (error) {
          // Broker errors can contain protected host paths; do not echo them into the UI.
          context.ui.notify(error instanceof Error && error.message.startsWith("Repository map") ? error.message : "Repository map could not be prepared. Access or working-copy state may have changed; regenerate the preview.", "error");
        } finally {
          busy = false;
        }
      },
    });
  }, (pi, native) => registerNativeRepositoryMap(pi, native, options, defaultBudget));
}

function registerNativeRepositoryMap(pi: ExtensionAPI, native: NativeFeatureAccess, options: RepositoryMapOptions, defaultBudget: number): void {
  type Binding = { runtime: HarnessRuntime; host: NativeHostPorts; service: RepositoryMapService; diagnostics: Map<string, string>; closed: boolean; busy: boolean };
  let bound: Binding | undefined;
  const current = (context: ExtensionContext): Binding => {
    const runtime = native.requireRuntime(context);
    if (!bound || bound.closed || bound.host.signal.aborted || bound.runtime !== runtime) throw new Error("Repository map is not bound to this native session.");
    return bound;
  };
  native.onLifecycle({
    ready(runtime, host) {
      const syntaxDiagnostics = new Map<string, string>();
      const indexer = options.indexer ?? new TreeSitterSymbolIndexer(undefined, (language, error) => {
        syntaxDiagnostics.set(language, error instanceof NativeTreeSitterUnavailable ? error.message : "Tree-sitter parser/query failed; using paths only.");
      });
      const binding: Binding = { runtime, host, diagnostics: syntaxDiagnostics, service: new RepositoryMapService({ workspace: runtime.workspace, policy: runtime.policy, indexer, ...(options.maxSourceBytes === undefined ? {} : { maxSourceBytes: options.maxSourceBytes }) }), closed: false, busy: false };
      bound = binding;
      const cleanup = () => { if (binding.closed) return; binding.closed = true; binding.service.cache.clear(); if (bound === binding) bound = undefined; };
      host.signal.addEventListener("abort", cleanup, { once: true });
      return cleanup;
    },
  });
  pi.registerCommand("repo-map", {
    description: "Preview a repository map; insert it into the current draft when the context-attachments composer is active. Usage: /repo-map [token-budget]",
    async handler(args, context) {
      let binding: Binding;
      try { binding = current(context); } catch { context.ui.notify("Repository map is unavailable for this native session.", "error"); return; }
      const { runtime, service, host } = binding;
      const live = () => { if (binding.closed || host.signal.aborted || bound !== binding) throw new Error("Repository map session was replaced"); };
      if (binding.busy) { context.ui.notify("A repository-map preview is already open", "warning"); return; }
      if (!context.hasUI) { context.ui.notify("/repo-map requires preview-capable UI; no attachment was queued", "warning"); return; }
      const value = args.trim();
      const budget = value === "" ? defaultBudget : /^\d+$/u.test(value) ? Number(value) : NaN;
      if (!Number.isSafeInteger(budget) || budget < 0) { context.ui.notify("Usage: /repo-map [nonnegative token-budget]", "error"); return; }
      binding.busy = true;
      try {
        live();
        const agentId = options.selectedAgent ? await options.selectedAgent(context, runtime) : runtime.scope.agentId;
        live();
        const hints = options.hints ? await options.hints(agentId, context) : await editedFiles(runtime, agentId);
        live();
        const counter = await options.selectedTokenizer?.(context) ?? conservativeCounter;
        const map = await service.generate(agentId, budget, hints, counter);
        live();
        const summary = `${map.tokenCount}/${budget} tokens${map.estimated ? " (conservative estimate; selected-model tokenizer unavailable)" : " (selected-model tokenizer)"}; ${map.entries.length} files; ${map.omitted} omitted.`;
        // Exact bound runtime + requesting context; absent/ambiguous editor => explicit preview only.
        const editor = host.attachmentInputRegistered === true ? findGeneratedDraftEditor(pi, runtime, context) : undefined;
        const canAttach = editor !== undefined && map.entries.length > 0;
        const diagnostics = [...binding.diagnostics].map(([language, message]) => `${language}: ${message}`).join("\n");
        const accepted = await confirmMenu(context, `Repository map preview — ${JSON.stringify(agentId)}`, `${summary}${diagnostics ? `\n${diagnostics}` : ""}\n\n${map.text || "The header does not fit this budget."}\n${canAttach ? "Attach this map to the next prompt?" : "Preview only: " + (editor ? "no complete file entries fit." : "no context-attachments draft editor is active for this session; nothing will be attached.")}`);
        live();
        if (!accepted || !canAttach) return;
        await service.reauthorize(map); live();
        const attachment = await runtime.attachments.storeGenerated(repositoryMapAttachment(map));
        live(); await service.reauthorize(map); live();
        notifyInserted(context, editor!, attachment.id);
      } catch (error) {
        if (!binding.closed && !host.signal.aborted && bound === binding) context.ui.notify(error instanceof Error && error.message.startsWith("Repository map") ? error.message : "Repository map could not be prepared. Access or working-copy state may have changed; regenerate the preview.", "error");
      } finally { binding.busy = false; }
    },
  });
}

const MAP_LABEL = "Repository map";

/** Synchronous insertion through the editor captured before preview; a refusal never falls back to a queue. */
function notifyInserted(context: ExtensionContext, editor: GeneratedDraftEditor, attachmentId: string): void {
  if (editor({ kind: "generated", attachmentId }, MAP_LABEL)) {
    context.ui.notify(`Repository map inserted into the draft as @[generated:${MAP_LABEL}]; delete the token to remove it`, "info");
  } else {
    context.ui.notify("Repository map was not attached: the draft or session changed after preview. Run /repo-map again.", "warning");
  }
}

async function editedFiles(runtime: HarnessRuntime, agentId: AgentId): Promise<MapHints> {
  const proposal = await runtime.workspace.proposal(agentId);
  const files = new Map(proposal.changes.flatMap((change) => change.after.map((image) => [fileKey(image.file), image.file] as const)));
  // The shared proposal has no timestamps: ties use identity, never pretend this is recency.
  const drafts = await runtime.attachments.draftReferences?.(agentId) ?? [];
  const attachedFiles = drafts.flatMap(({ reference }) => reference.kind === "file" && reference.copyId === proposal.copyId ? [reference.file] : []);
  return { attachedFiles, recentEdits: [...files.values()].sort((a, b) => compare(fileKey(a), fileKey(b))) };
}

export default createRepositoryMapExtension();

export { RepositoryMapService, RepositoryIndexCache, conservativeCounter, rankEntries, packEntries } from "./map.ts";
export type { MapHints, MapEntry, RepositoryMap, MapSourceFile } from "./map.ts";
export { authorizeRepositoryMapAttachment, repositoryMapAttachment } from "./attachments.ts";
export type { RepositoryMapGeneratedSource } from "./attachments.ts";
export { TreeSitterSymbolIndexer, SYMBOL_QUERIES, languageFor } from "./tree-sitter.ts";
export type { TreeSitterBinding } from "./tree-sitter.ts";
export { createNativeTreeSitterLoader, NATIVE_TREE_SITTER_PACKAGES, NativeTreeSitterUnavailable } from "./native-loader.ts";
export type { NativeModuleLoader } from "./native-loader.ts";
