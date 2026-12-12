import type { ExtensionContext } from "../../core/pi/index.ts";
import type { HarnessRuntime } from "../../core/runtime/index.ts";
import { createEditReviewController, ReviewError } from "./controller.ts";
import type { EditReviewPorts } from "./controller.ts";
import { recoveryMessage, safeText } from "./ui.ts";
import { hunkCounts } from "./menu.ts";
import type { ProposedChange } from "../../core/workspace/index.ts";

function pendingStatus(changes: readonly ProposedChange[]): string | undefined {
  const paths = new Map<string, string>();
  const root = (path: string): string => {
    while (paths.has(path) && paths.get(path) !== path) path = paths.get(path)!;
    return path;
  };
  let added = 0, removed = 0;
  for (const change of changes) {
    // Count a rename once, including when either endpoint also occurs in another proposal.
    const keys = [...new Set([...change.before, ...change.after].map(({ file }) =>
      JSON.stringify([file.workspaceId, file.rootId, file.path])))];
    const first = keys[0];
    if (first !== undefined) {
      const group = root(first);
      for (const key of keys) paths.set(root(key), group);
    }
    const counts = hunkCounts(change);
    added += counts.added;
    removed += counts.removed;
  }
  const files = new Set([...paths.keys()].map(root)).size;
  return files ? `Edits: ${files} ${files === 1 ? "file" : "files"} · \x1b[32m+${added}\x1b[39m \x1b[31m-${removed}\x1b[39m` : undefined;
}

export function reportReviewError(ctx: ExtensionContext, error: unknown): void {
  ctx.ui.notify(safeText(`Edit review: ${error instanceof Error ? error.message : String(error)}`), "error");
}

/** Owns only this feature's controller/UI jobs, never the native root or service lifetime. */
export class ReviewSession {
  readonly controller: ReturnType<typeof createEditReviewController>;
  readonly signal: AbortSignal;
  readonly native: boolean;
  private readonly runtime: HarnessRuntime;
  private readonly abort = new AbortController();
  private readonly jobs = new Set<Promise<void>>();
  private readonly guard: (ctx: ExtensionContext) => void;
  private readonly unsubscribeStatus: () => void;
  private readonly removeAbort: () => void;
  private footer: { ctx: ExtensionContext; id: string; file: string | undefined } | undefined;
  private unsubscribeFooter: (() => void)[] = [];
  private footerVersion = 0;
  private footerTimer: ReturnType<typeof setImmediate> | undefined;
  private footerReading = false;
  private footerText: string | undefined;
  private closed = false;
  private disposing: Promise<void> | undefined;

  constructor(runtime: HarnessRuntime, ports: EditReviewPorts = {}, options: {
    signal?: AbortSignal;
    guard?: (ctx: ExtensionContext) => void;
  } = {}) {
    this.signal = this.abort.signal;
    this.runtime = runtime;
    this.native = runtime.native !== undefined;
    this.guard = options.guard ?? (() => {});
    this.controller = createEditReviewController(runtime, { ...ports, signal: this.signal });
    this.unsubscribeStatus = this.controller.subscribe(() => this.invalidateFooter());
    const onAbort = (): void => { this.close(); };
    options.signal?.addEventListener("abort", onAbort, { once: true });
    this.removeAbort = () => { options.signal?.removeEventListener("abort", onAbort); };
    if (options.signal?.aborted) this.close();
  }
  require(ctx: ExtensionContext): void {
    if (this.closed) throw new ReviewError("Edit review session was replaced or closed.");
    this.guard(ctx);
  }
  isCurrent(ctx: ExtensionContext): boolean {
    try { this.require(ctx); return true; } catch { return false; }
  }
  async checked<T>(ctx: ExtensionContext, promise: Promise<T>): Promise<T> {
    const result = await promise;
    this.require(ctx);
    return result;
  }
  private invalidateFooter(): void {
    if (!this.footer || this.closed) return;
    this.footerVersion++;
    this.scheduleFooter();
  }
  private scheduleFooter(): void {
    if (!this.footer || this.closed || this.footerReading || this.footerTimer) return;
    // Never make a Pi lifecycle handler or a publication wait for this read.
    this.footerTimer = setImmediate(() => {
      this.footerTimer = undefined;
      void this.refreshFooter();
    });
  }
  private async refreshFooter(): Promise<void> {
    const footer = this.footer;
    if (!footer || this.closed) return;
    const version = this.footerVersion;
    const current = (): boolean => !this.closed && this.footer === footer && this.footerVersion === version &&
      footer.ctx.sessionManager.getSessionId() === footer.id && footer.ctx.sessionManager.getSessionFile() === footer.file;
    this.footerReading = true;
    try {
      if (!current()) return;
      const scope = await this.controller.scope();
      if (current() && this.controller.isScopeCurrent(scope)) this.paintFooter(pendingStatus(scope.proposal.changes));
    } catch {
      try { if (current()) this.paintFooter(undefined); } catch { /* Detached UI. */ }
    } finally {
      this.footerReading = false;
      if (version !== this.footerVersion) this.scheduleFooter();
    }
  }
  private paintFooter(text: string | undefined): void {
    if (this.footerText === text || !this.footer) return;
    this.footer.ctx.ui.setStatus("edit-review", text);
    this.footerText = text;
  }
  private detachFooter(): void {
    this.footerVersion++;
    if (this.footerTimer) clearImmediate(this.footerTimer);
    this.footerTimer = undefined;
    for (const unsubscribe of this.unsubscribeFooter) unsubscribe();
    this.unsubscribeFooter = [];
    try { this.paintFooter(undefined); } catch { /* Detached UI. */ }
    this.footerText = undefined;
    this.footer = undefined;
  }
  /** During native ready, use its explicit runtime rather than requireRuntime (not ready yet). */
  async start(ctx: ExtensionContext): Promise<void> {
    if (this.closed) return;
    this.detachFooter();
    this.controller.resetSession();
    if (ctx.mode === "tui" && ctx.hasUI) {
      this.footer = { ctx, id: ctx.sessionManager.getSessionId(), file: ctx.sessionManager.getSessionFile() };
      this.unsubscribeFooter = [
        this.runtime.events.subscribe("agent.changed", () => this.invalidateFooter()),
        this.runtime.events.subscribe("run.settled", () => this.invalidateFooter()),
      ];
      this.invalidateFooter();
    }
    try {
      const state = await this.controller.checkStartup();
      if (!this.closed && (state.transactions.length || state.uncertainty)) {
        ctx.ui.notify(recoveryMessage(state), "warning");
        if (!this.controller.canRecover && state.transactions.length) ctx.ui.notify("Forward recovery is not wired in this registration. Composition must inject the current workspace services.recover port; publication stays blocked.", "warning");
      }
    } catch (error) { if (!this.closed) reportReviewError(ctx, error); }
  }
  run(ctx: ExtensionContext, action: () => Promise<void>): Promise<void> {
    this.require(ctx);
    const job = Promise.resolve().then(() => { this.require(ctx); return action(); }).catch((error: unknown) => {
      if (this.isCurrent(ctx)) { try { reportReviewError(ctx, error); } catch { /* UI was detached. */ } }
    });
    this.jobs.add(job);
    void job.finally(() => { this.jobs.delete(job); });
    return job;
  }
  /** Pi dispatches settled handlers serially. The durable root handler may follow review's. */
  async waitForNativeSettlement(): Promise<void> {
    const { sessions, events, scope } = this.runtime;
    let wake!: () => void;
    const settled = new Promise<void>((resolve) => { wake = resolve; });
    const off = events.subscribe("run.settled", (outcome) => { if (outcome.agentId === scope.agentId) wake(); });
    this.signal.addEventListener("abort", wake, { once: true });
    try {
      this.signal.throwIfAborted();
      if ((await sessions.requireAgent(scope.agentId)).activeRunId) await settled;
      this.signal.throwIfAborted();
    } finally {
      off();
      this.signal.removeEventListener("abort", wake);
    }
  }
  async waitForIdle(): Promise<void> {
    while (this.jobs.size) await Promise.allSettled([...this.jobs]);
  }
  private close(): void {
    if (this.closed) return;
    this.closed = true;
    this.removeAbort();
    this.unsubscribeStatus();
    this.detachFooter();
    this.abort.abort();
    this.controller.dispose();
  }
  dispose(): Promise<void> {
    this.close();
    return this.disposing ??= this.waitForIdle();
  }
}
