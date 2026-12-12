import { AsyncLocalStorage } from "node:async_hooks";
import { createRequire } from "node:module";
import type { ExtensionAPI, ExtensionContext, InputEvent, InputEventResult } from "@earendil-works/pi-coding-agent";
import { sendIds } from "../../core/attachments/send-markers.ts";
import { confirmMenu, selectMenu } from "../../core/pi/menu.ts";

export const QUEUE_KEY = "alt+j";
const requirePi = createRequire(import.meta.resolve("@earendil-works/pi-coding-agent"));
const { truncateToWidth } = requirePi("@earendil-works/pi-tui") as { truncateToWidth(text: string, width: number): string };
const WIDGET = "steering-queue";
const RESUME = "Resume untouched follow-ups…";
type Content = Exclude<Parameters<ExtensionAPI["sendUserMessage"]>[0], string>;
interface Item {
  readonly id: number;
  readonly text: string;
  readonly images: NonNullable<InputEvent["images"]>;
}

export function createNativeQueue(pi: ExtensionAPI, live: (ctx: ExtensionContext) => boolean,
  stop: () => Promise<void>) {
  const items = new Map<number, Item>();
  // Pi 1.6.0 starts the prompt and emits its settlement in the send's async chain.
  // If this cannot be observed (e.g. rejected preflight), do not advance on an unrelated run.
  type Attempt = { readonly item: Item; started: boolean; draftEdited: boolean; retired: boolean };
  const dispatchScope = new AsyncLocalStorage<Attempt>();
  let waiting: Attempt | undefined;
  const quarantined = new Set<number>();
  let stopping = false;
  let menuOpen = false;
  const dialogs = new AbortController();
  let nextId = 0;
  let scheduled: ReturnType<typeof setImmediate> | undefined;

  const preview = (item: Item) => `#${item.id} ${item.text.replace(/[\x00-\x1f\x7f-\x9f]+/g, " ").trim().slice(0, 76) || "(image only)"}${item.images.length ? ` [${item.images.length} image(s)]` : ""}${quarantined.has(item.id) ? " [unconfirmed copy; not sent again]" : ""}`;

  function render(ctx: ExtensionContext): void {
    if (!live(ctx)) return;
    const state = stopping ? "waiting for stop" : waiting ? `#${waiting.item.id} ${waiting.started ? "started; settlement pending" : "requested; start unconfirmed"}` : "follow-ups";
    const visible = [...items.values()].slice(0, 5).map(preview);
    if (items.size > visible.length) visible.push(`… ${items.size - visible.length} more`);
    const count = waiting && !waiting.started ? `${items.size} local drafts` : `${items.size} unsent`;
    const rows = [`Steering: ${count} • ${state} • ${QUEUE_KEY}`, ...visible];
    ctx.ui.setWidget(WIDGET, items.size || stopping || waiting ? () => ({
      render: (width) => rows.map(row => truncateToWidth(row, width)),
      invalidate() {},
      handleMouse(event) {
        if (event.type !== "click" || event.button !== "left" || (!items.size && !waiting) || stopping) return;
        void queue.open(ctx);
        return { handled: true };
      },
    }) : undefined);
  }

  function requireItem(ctx: ExtensionContext, item: Item): void {
    if (!live(ctx) || items.get(item.id) !== item) throw new Error("Item is no longer editable (dispatched, cancelled, or session changed).");
  }

  function dispatch(ctx: ExtensionContext, item: Item, intent: "steer" | "followUp", wait: boolean): void {
    requireItem(ctx, item);
    if (quarantined.has(item.id)) throw new Error("This draft is an unconfirmed copy; it cannot be resent from the queue.");
    const content: string | Content = item.images.length ? [{ type: "text", text: item.text }, ...item.images] : item.text;
    if (wait) {
      if (waiting) throw new Error("A previous start request is still unconfirmed or active; no other item was sent.");
      const attempt = { item, started: false, draftEdited: false, retired: false };
      waiting = attempt;
      try {
        // No deliverAs: Pi rejects at its post-input-hook streaming check instead of
        // silently attaching this request to a competing run. Keep the original
        // until the exact start is observed; a void return does not acknowledge it.
        dispatchScope.run(attempt, () => pi.sendUserMessage(content, { expandPromptTemplates: false }));
      } catch (error) {
        if (waiting === attempt) waiting = undefined;
        throw error;
      }
    } else {
      pi.sendUserMessage(content, { deliverAs: intent, expandPromptTemplates: false });
      items.delete(item.id);
    }
    render(ctx);
    ctx.ui.notify(`#${item.id} requested from Pi (${intent}); delivery unconfirmed.`, "info");
  }

  function scheduleDrain(ctx: ExtensionContext): void {
    if (stopping || waiting || scheduled || ![...items.keys()].some(id => !quarantined.has(id))) return;
    scheduled = setImmediate(() => {
      scheduled = undefined;
      if (!live(ctx) || stopping || waiting || !ctx.isIdle() || ctx.hasPendingMessages()) return;
      const item = [...items.values()].find(draft => !quarantined.has(draft.id));
      if (!item) return;
      try { dispatch(ctx, item, "followUp", true); }
      catch (error) { ctx.ui.notify(String(error), "error"); }
    });
  }

  async function resumeUntouched(ctx: ExtensionContext, attempt: Attempt): Promise<void> {
    const validate = () => {
      if (!live(ctx) || waiting !== attempt || attempt.started || !ctx.isIdle() || ctx.hasPendingMessages()) {
        throw new Error("Can only resume with the same unconfirmed request, while Pi is idle and has no pending messages.");
      }
    };
    validate();
    const confirmed = await confirmMenu(ctx, "Resume untouched follow-ups?",
      `Pi may still accept request #${attempt.item.id}. This does not retract or retry it. Any local copy will remain editable but never be sent from this queue.`, { signal: dialogs.signal });
    if (!confirmed) return;
    validate();
    attempt.retired = true;
    if (items.has(attempt.item.id)) quarantined.add(attempt.item.id);
    waiting = undefined;
    scheduleDrain(ctx);
  }

  const queue = {
    capture(event: InputEvent, ctx: ExtensionContext): InputEventResult | undefined {
      const attempt = dispatchScope.getStore();
      if (event.source === "extension" && attempt && !attempt.started) {
        if (!live(ctx) || waiting !== attempt) return { action: "handled" };
        if (items.get(attempt.item.id) !== attempt.item || !ctx.isIdle() || ctx.hasPendingMessages()) {
          waiting = undefined;
          render(ctx);
          ctx.ui.notify(`Start request #${attempt.item.id} was withheld before dispatch to a run.`, "warning");
          return { action: "handled" };
        }
      }
      // Stock Enter is reported as "steer" while streaming; Alt+Enter stays Pi-owned.
      // Leave commands/templates and already prepared attachment markers on their native path.
      if (!live(ctx) || event.source !== "interactive" || event.streamingBehavior !== "steer" ||
        /^\s*[/!]/.test(event.text) || sendIds(event.text).length || (!event.text.trim() && !event.images?.length)) return;
      const item = { id: ++nextId, text: event.text, images: structuredClone(event.images ?? []) };
      items.set(item.id, item);
      try { render(ctx); }
      catch (error) {
        // Pi continues processing when an input handler throws. Do not retain a second copy.
        items.delete(item.id);
        throw error;
      }
      return { action: "handled" };
    },
    started(ctx: ExtensionContext): void {
      if (!live(ctx) || !waiting || dispatchScope.getStore() !== waiting) return;
      waiting.started = true;
      if (items.get(waiting.item.id) === waiting.item) items.delete(waiting.item.id);
      render(ctx);
    },
    settled(aborted: boolean, ctx: ExtensionContext): void {
      if (!live(ctx) || dispatchScope.getStore()?.retired) return;
      if (waiting) {
        if (!waiting.started || dispatchScope.getStore() !== waiting) return;
        const { draftEdited } = waiting;
        waiting = undefined;
        render(ctx);
        if (draftEdited) return;
      }
      // Esc stays Pi-owned. An aborted run never auto-dispatches another input.
      if (!aborted) scheduleDrain(ctx);
    },
    async open(ctx: ExtensionContext): Promise<void> {
      if (!live(ctx) || menuOpen || stopping) return;
      if (!items.size && !waiting) { ctx.ui.notify("No unsent steering items."); return; }
      menuOpen = true;
      try {
        const options = new Map([...items.values()].map((item) => [preview(item), item]));
        const unconfirmed = waiting && !waiting.started ? waiting : undefined;
        const choice = await selectMenu(ctx, "Unsent follow-ups", [...options.keys(), ...(unconfirmed ? [RESUME] : [])], { signal: dialogs.signal });
        if (choice === RESUME && unconfirmed) { await resumeUntouched(ctx, unconfirmed); return; }
        if (choice === undefined) return;
        const item = options.get(choice);
        if (!item) return;
        requireItem(ctx, item);
        const action = await selectMenu(ctx, `Follow-up #${item.id}`, quarantined.has(item.id) ? ["Edit text", "Cancel item"] : ["Edit text", "Cancel item", "Steer at next boundary", "Interrupt and send"], { signal: dialogs.signal });
        if (action === undefined) return;
        requireItem(ctx, item);
        switch (action) {
          case "Edit text": {
            const text = await ctx.ui.editor(`Edit follow-up #${item.id}`, item.text);
            if (text === undefined) return;
            requireItem(ctx, item);
            if ((!text.trim() && !item.images.length) || sendIds(text).length) throw new Error("Enter nonempty input without prepared attachment markers.");
            items.set(item.id, { ...item, text });
            if (waiting?.item === item && !waiting.started) {
              waiting.draftEdited = true;
              ctx.ui.notify("Local draft edited; the earlier start request cannot be retracted.", "warning");
            }
            break;
          }
          case "Cancel item":
            items.delete(item.id);
            quarantined.delete(item.id);
            if (waiting?.item === item && !waiting.started) ctx.ui.notify("Local draft cancelled; the earlier start request cannot be retracted.", "warning");
            break;
          case "Steer at next boundary": {
            if (waiting && !waiting.started) throw new Error("Cannot send while an earlier start request is unconfirmed.");
            if (ctx.isIdle()) throw new Error("No active run to steer; select Interrupt and send to send while idle.");
            dispatch(ctx, item, "steer", false);
            break;
          }
          case "Interrupt and send": {
            if (waiting && !waiting.started) throw new Error("Cannot send while an earlier start request is unconfirmed.");
            if (ctx.hasPendingMessages()) throw new Error("Pi has pending messages. Resolve them with Pi’s native controls first.");
            stopping = true;
            render(ctx);
            try {
              if (!ctx.isIdle()) await stop();
              // Yield out of agent_settled before starting the replacement.
              await new Promise<void>((resolve) => setImmediate(resolve));
              requireItem(ctx, item);
              if (!ctx.isIdle() || ctx.hasPendingMessages()) throw new Error("Pi is not stopped with an empty native queue; item remains unsent.");
              stopping = false;
              dispatch(ctx, item, "followUp", true);
            } finally { stopping = false; }
            break;
          }
        }
      } catch (error) {
        if (live(ctx)) ctx.ui.notify(String(error), "warning");
      } finally {
        menuOpen = false;
        render(ctx);
      }
    },
    dispose(ctx: ExtensionContext): void {
      dialogs.abort();
      if (scheduled) clearImmediate(scheduled);
      items.clear();
      quarantined.clear();
      waiting = undefined;
      ctx.ui.setWidget(WIDGET, undefined);
    },
  };
  return queue;
}
