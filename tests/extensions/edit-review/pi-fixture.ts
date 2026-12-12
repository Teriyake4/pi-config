import { EventEmitter } from "node:events";
import type { ExtensionAPI, ExtensionCommandContext, ExtensionContext } from "../../../core/pi/index.ts";
import type { ExtensionEvent, RegisteredCommand } from "@earendil-works/pi-coding-agent";
import { PendingMenu } from "../../../extensions/edit-review/menu.ts";
import { ScopeConfirmation } from "../../../extensions/edit-review/ui.ts";
import { stub } from "./fixture.ts";

type Handler = (event: unknown, ctx: ExtensionContext) => unknown;
type CustomFactory = Parameters<ExtensionContext["ui"]["custom"]>[0];
type PiComponent = Awaited<ReturnType<CustomFactory>>;

export function piFixture() {
  const commands = new Map<string, Omit<RegisteredCommand, "name" | "sourceInfo">>();
  const handlers = new Map<string, Set<Handler>>();
  const notices: { text: string; type: string | undefined }[] = [];
  const noticeWaiters = new Set<() => void>();
  const bus = new EventEmitter();
  const tools = new Set<string>();
  let sessionId = "native-a";
  let sessionFile: string | undefined = "/sessions/native-a.jsonl";
  const statuses: (string | undefined)[] = [];
  const dialogs: string[] = [];
  const selects: (string | undefined)[] = [];
  const inputs: (string | undefined)[] = [];
  const confirms: boolean[] = [];
  const panelScripts: string[][] = [];
  const menuScripts: string[][] = [];
  const rendered: (readonly string[])[] = [];
  const keyNames: string[] = [];
  let idle = true;
  let pending = false;
  let toolsExpanded = false;
  const tui = stub<Parameters<CustomFactory>[0]>({
    terminal: stub<Parameters<CustomFactory>[0]["terminal"]>({ rows: 24, columns: 90 }), requestRender() {},
  }, "tui");
  const theme = stub<Parameters<CustomFactory>[1]>({ fg(_token, text) { return text; } }, "theme");
  const keybindings = stub<Parameters<CustomFactory>[2]>({ matches(data, key) {
    keyNames.push(key);
    return data === (key === "app.tools.expand" ? "<expand-tools>" : `<${key.slice("tui.select.".length)}>`);
  }, getKeys() { return []; } }, "keys");
  async function custom<T>(factory: (tui: Parameters<CustomFactory>[0], theme: Parameters<CustomFactory>[1],
    keys: Parameters<CustomFactory>[2], done: (result: T) => void) => PiComponent | Promise<PiComponent>): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      void Promise.resolve(factory(tui, theme, keybindings, resolve)).then(async (component) => {
        const initial = component.render(90);
        rendered.push(initial);
        const pendingMenu = component instanceof PendingMenu;
        const scopeConfirmation = component instanceof ScopeConfirmation || initial.some((line) => line.includes("Tab choose"));
        const commonMenu = !pendingMenu && !scopeConfirmation &&
          (component.constructor.name === "SingleSelectMenu" || initial[0] === "─".repeat(90));
        if (commonMenu) dialogs.push(initial.find((line) => !/^─+$/u.test(line)) ?? "");
        if (commonMenu && initial.length === 0) {
          await new Promise<void>((continueAfterFallback) => queueMicrotask(continueAfterFallback));
          component.dispose?.();
          return;
        }
        let script: string[];
        if (pendingMenu) script = menuScripts.shift() ?? ["<cancel>"];
        else if (scopeConfirmation) script = panelScripts.shift() ?? ["q"];
        else if (!commonMenu) script = panelScripts.shift() ?? ["q"];
        else {
          const selected = selects.shift() ?? (confirms.length ? confirms.shift() ? "Yes" : "No" : undefined);
          if (selected === undefined) script = menuScripts.shift() ?? ["<cancel>"];
          else {
            for (let attempt = 0; attempt < 32; attempt++) {
              const active = component.render(90).find((line) => line.startsWith("→ "));
              if (active?.slice(2) === selected) break;
              component.handleInput?.("<down>");
              rendered.push(component.render(90));
            }
            const active = component.render(90).find((line) => line.startsWith("→ "));
            if (active?.slice(2) !== selected) throw new Error(`No visible menu option matches ${selected}`);
            script = ["<confirm>"];
          }
        }
        for (const data of script) {
          component.handleInput?.(data);
          rendered.push(component.render(90));
        }
        component.dispose?.();
      }).catch(reject);
    });
  }
  const ctx: ExtensionCommandContext = stub<ExtensionCommandContext>({
    mode: "tui", hasUI: true, cwd: "/stage/root", signal: undefined,
    isIdle: () => idle, hasPendingMessages: () => pending,
    sessionManager: stub<ExtensionContext["sessionManager"]>({ getSessionId: () => sessionId, getSessionFile: () => sessionFile, getCwd: () => ctx.cwd }),
    ui: stub<ExtensionContext["ui"]>({
      notify(text, type) { notices.push({ text, type }); for (const notify of [...noticeWaiters]) notify(); },
      setStatus(_key, value) { statuses.push(value); },
      getToolsExpanded() { return toolsExpanded; },
      setToolsExpanded(value) { toolsExpanded = value; },
      async select(title) { dialogs.push(title); return selects.shift(); },
      async input(title) { dialogs.push(title); return inputs.shift(); },
      async confirm(title) { dialogs.push(title); return confirms.shift() ?? false; },
      custom,
    }, "ui"),
  }, "ctx");
  const on = ((event: string, handler: Handler): (() => void) => {
    const bucket = handlers.get(event) ?? new Set<Handler>();
    bucket.add(handler); handlers.set(event, bucket);
    return () => { bucket.delete(handler); };
  }) as ExtensionAPI["on"];
  const pi: ExtensionAPI = stub<ExtensionAPI>({
    registerCommand(name, command) { commands.set(name, command); }, on,
    registerTool(tool) { tools.add(tool.name); },
    events: {
      emit(name, data) { bus.emit(name, data); },
      on(name, listener) { bus.on(name, listener); return () => { bus.off(name, listener); }; },
    },
  }, "pi");
  async function emit<K extends ExtensionEvent["type"]>(name: K, event: Extract<ExtensionEvent, { type: K }>, context: ExtensionContext = ctx): Promise<unknown[]> {
    const results: unknown[] = [];
    for (const handler of handlers.get(name) ?? []) results.push(await handler(event, context));
    return results;
  }
  async function command(name: string, args = "", context: ExtensionCommandContext = ctx): Promise<void> {
    const registered = commands.get(name);
    if (!registered) throw new Error(`Unregistered command ${name}`);
    await registered.handler(args, context);
  }
  function waitForNotice(predicate: (text: string) => boolean): Promise<void> {
    if (notices.some((notice) => predicate(notice.text))) return Promise.resolve();
    return new Promise((resolve) => {
      const check = (): void => { if (notices.some((notice) => predicate(notice.text))) { noticeWaiters.delete(check); resolve(); } };
      noticeWaiters.add(check);
    });
  }
  return { pi, ctx, handlers, commands, notices, statuses, dialogs, selects, inputs, confirms, panelScripts, menuScripts, rendered, keyNames,
    tools, emit, command, waitForNotice,
    setSession(id: string, file: string | undefined = `/sessions/${id}.jsonl`) { sessionId = id; sessionFile = file; },
    setIdle(value: boolean) { idle = value; }, setPending(value: boolean) { pending = value; } };
}

export function beforeSettle(outcome: "completed" | "aborted" | "error" = "completed"): Extract<ExtensionEvent, { type: "agent_before_settle" }> {
  return { type: "agent_before_settle", outcome, entries: [], continue: false,
    context: { contextEntries: [], contextMessages: [], llmMessages: [], pendingMessages: [], canContinue: false } };
}
