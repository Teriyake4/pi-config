import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { CustomEditor, getSelectListTheme, initTheme } from "@earendil-works/pi-coding-agent";
import type { ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import type { ManagedPiStart } from "./index.ts";
import type { AgentRunner, InputReceipt } from "../sessions/index.ts";
import { sdkDirectory } from "./sdk.ts";
import { interruptManagedAgent, ManagedInterruptError } from "./interrupt.ts";
import { ManagedChatDocument, chatAnchor, chatAnchorRow } from "./chat-view.ts";
import type { ManagedChatAnchor, ManagedChatRow } from "./chat-view.ts";

type CustomFactory = Parameters<ExtensionUIContext["custom"]>[0];
type Tui = Parameters<CustomFactory>[0];
type Theme = Parameters<CustomFactory>[1];
type Keys = Parameters<CustomFactory>[2];
type NativeComponent = NonNullable<Parameters<Tui["setFocus"]>[0]>;
type Component = NativeComponent & { dispose?(): void };
interface StackEntry { component: Component; basis?: number | "auto"; grow?: number; shrink?: number; minSize?: number; maxSize?: number; visible?(viewport: { width: number; height: number }): boolean }
interface Stack extends Component { children: Component[]; addChild(component: Component): void; removeChild(component: Component): void; clear(): void }
interface ChatScroll extends Component {
  readonly scrollTop: number; readonly isFollowingEnd: boolean;
  getContentWidth(width: number): number;
  updateLayout(contentHeight: number, viewportHeight: number, requestRender: () => void): void;
  scrollTo(top: number, options?: { disableFollow?: boolean }): void;
}
type Editor = ReturnType<NonNullable<Parameters<ExtensionUIContext["setEditorComponent"]>[0]>>;

/** A Pi-component TUI, not InteractiveMode: no stock file, clipboard, shell or import commands. */
export async function createManagedTui(request: ManagedPiStart, runner: AgentRunner, options: { terminal?: Tui["terminal"]; dispatch?: (text: string, intent?: "steer" | "followUp") => Promise<InputReceipt> } = {}) {
  const require = createRequire(pathToFileURL(join(sdkDirectory, "dist/index.js")));
  const tuiModule = await import(pathToFileURL(require.resolve("@earendil-works/pi-tui")).href) as {
    TuiAltScreen: new (terminal: unknown, cursor?: boolean, logDirectory?: string, options?: { mouse?: boolean; copyOnSelect?: boolean; copySelection?: (text: string) => Promise<boolean> }) => Tui & { setLayoutRoot(component: Component): void; getScreenLines(): string[] };
    VStack: new (entries: StackEntry[]) => Stack;
    ScrollView: new (component: Component, options: { follow: "end"; primary: boolean; scrollbar: "hidden" }) => ChatScroll;
    wrapTextWithAnsi(text: string, width: number): string[];
    ProcessTerminal: new () => unknown;
    Container: new () => Stack;
    Text: new (text: string, paddingX?: number, paddingY?: number) => Component;
    matchesKey(data: string, key: string): boolean;
  };
  const { KeybindingsManager } = await import(pathToFileURL(join(sdkDirectory, "dist/core/keybindings.js")).href) as { KeybindingsManager: new () => Keys };
  const themeModule = await import(pathToFileURL(join(sdkDirectory, "dist/modes/interactive/theme/theme.js")).href) as { theme: Theme };
  initTheme("dark", false);
  const theme = themeModule.theme;
  const keys = new KeybindingsManager(); // No user/global keybinding file discovery.
  let routeComponentNavigation = (_data: string): boolean => false;
  const actualTerminal = (options.terminal ?? new tuiModule.ProcessTerminal()) as Tui["terminal"];
  const terminal = new Proxy(actualTerminal, {
    get(target, key) {
      if (key === "start") return (onInput: (data: string) => void, onResize: () => void) => target.start((data) => { if (!routeComponentNavigation(data)) onInput(data); }, onResize);
      const value: unknown = Reflect.get(target, key, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  const tui = new tuiModule.TuiAltScreen(terminal, true, undefined, { mouse: true, copyOnSelect: false, copySelection: async () => false });
  const chat = new ManagedChatDocument(tuiModule.wrapTextWithAnsi);
  let activeRows: readonly ManagedChatRow[] = [];
  let chatWidth = 1;
  class AnchoredChatScroll extends tuiModule.ScrollView {
    private anchor: ManagedChatAnchor | undefined;
    private lastTop = 0;
    private lastFollow = true;
    override getContentWidth(width: number): number { chatWidth = super.getContentWidth(width); return chatWidth; }
    override updateLayout(contentHeight: number, viewportHeight: number, render: () => void): void {
      if (this.scrollTop !== this.lastTop || this.isFollowingEnd !== this.lastFollow) this.anchor = undefined;
      const following = this.isFollowingEnd;
      if (!following) this.anchor ??= chatAnchor(activeRows, this.scrollTop);
      const next = chat.rows(chatWidth);
      super.updateLayout(contentHeight, viewportHeight, render);
      if (!following && this.anchor) this.scrollTo(chatAnchorRow(next, this.anchor), { disableFollow: true });
      activeRows = next; this.lastTop = this.scrollTop; this.lastFollow = this.isFollowingEnd;
    }
    snapshot() { return { anchor: this.anchor ?? chatAnchor(activeRows, this.scrollTop), following: this.isFollowingEnd, top: this.scrollTop, width: chatWidth }; }
  }
  const chatScroll = new AnchoredChatScroll({ render: (width) => chat.rows(width).map((row) => row.text), invalidate() {} }, { follow: "end", primary: true, scrollbar: "hidden" });
  const widgets = new Map<string, Component>();
  const widgetArea = new tuiModule.Container();
  const editorArea = new tuiModule.Container();
  const customScreens: Component[] = [];
  const parentLayout = new tuiModule.VStack([
    { component: chatScroll, basis: 0, grow: 1, shrink: 1 },
    { component: widgetArea, basis: "auto", maxSize: 8, shrink: 1 },
    { component: editorArea, basis: "auto", minSize: 3, shrink: 0 },
  ]);
  let editorFactory: Parameters<ExtensionUIContext["setEditorComponent"]>[0];
  const editorTheme = { borderColor: (text: string) => theme.fg("border", text), selectList: getSelectListTheme() };
  let editor: Editor = new CustomEditor(tui, editorTheme, keys);
  let ended = false;
  let started = false;
  let finish!: () => void;
  const done = new Promise<void>((resolve) => { finish = resolve; });
  const cleanups: (() => void)[] = [];
  const customClosers = new Set<() => void>();
  const print = (text: string): void => {
    // Text, not Markdown: never render model-controlled terminal escape sequences.
    chat.append(text.replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, "").replaceAll("\t", "    "));
    tui.requestRender();
  };
  const close = (): void => {
    if (ended) return;
    ended = true;
    for (const cleanup of cleanups) cleanup();
    for (const dismiss of customClosers) dismiss();
    for (const widget of widgets.values()) widget.dispose?.();
    widgets.clear();
    if (started) tui.stop();
    finish();
  };
  const interrupt = async (): Promise<void> => {
    const before = editor.getText();
    const restore = (unsent: readonly { text: string }[]): void => {
      if (!ended && editor.getText() === before && unsent.length) editor.setText([before, ...unsent.map((item) => item.text)].filter(Boolean).join("\n\n"));
      tui.requestRender();
    };
    try { restore(await interruptManagedAgent(request.runtime, runner)); }
    catch (error) { if (error instanceof ManagedInterruptError) restore(error.unsent); throw error; }
  };
  const dispatch = async (text: string, intent: "steer" | "followUp" = "steer"): Promise<void> => {
    if (!text.trim()) return;
    if (text.trim() === "/quit") { close(); return; }
    if (text.trim() === "/abort") { await interrupt(); return; }
    const approval = /^\/(approve|deny) (\S+)$/.exec(text.trim());
    if (approval) {
      const pending = (await request.runtime.approvals.pendingFor()).find((item) => item.id === approval[2]);
      if (!pending) throw new Error("Approval is no longer pending.");
      await request.runtime.approvals.resolve(request.scope.agentId, pending.id, pending.binding, approval[1] === "approve" ? "approve" : "deny"); return;
    }
    if (text.trimStart().startsWith("!") && !options.dispatch) throw new Error("No managed bash dispatcher is installed.");
    print(`You: ${text}`);
    const receipt = options.dispatch ? await options.dispatch(text, intent) : await runner.submit({ id: randomUUID(), text, intent });
    if (receipt.disposition === "queued") print(`Queued ${receipt.id}`);
  };
  const bindEditor = (): void => {
    editor.onSubmit = (text) => { editor.setText(""); void dispatch(text).catch((error: unknown) => print(error instanceof Error ? error.message : "Managed input rejected.")); };
    editorArea.clear(); editorArea.addChild(editor);
    tui.setFocus(editor);
  };
  bindEditor();
  tui.setLayoutRoot(parentLayout);
  // The SDK alternate-screen listener owns viewport navigation. Route those navigation
  // keys to an explicit custom screen before it can consume them.
  routeComponentNavigation = (data) => {
    const component = customScreens.at(-1);
    if (!component || !["pageUp", "pageDown", "ctrl+home", "ctrl+end", "ctrl+up", "ctrl+down", "ctrl+shift+up", "ctrl+shift+down"].some((key) => tuiModule.matchesKey(data, key))) return false;
    component.handleInput?.(data); tui.requestRender(); return true;
  };
  cleanups.push(tui.addInputListener((data) => {
    if (tuiModule.matchesKey(data, "ctrl+d") && !editor.getText()) { close(); return { consume: true }; }
    if (customScreens.length === 0 && tuiModule.matchesKey(data, "ctrl+c")) { void interrupt().catch(() => print("Interrupt failed.")); return { consume: true }; }
    if (customClosers.size === 0 && tuiModule.matchesKey(data, "escape")) { void interrupt().catch(() => print("Interrupt failed.")); return { consume: true }; }
    if (customClosers.size === 0 && keys.matches(data, "app.message.followUp")) {
      const text = editor.getText(); editor.setText(""); void dispatch(text, "followUp").catch(() => print("Follow-up rejected.")); return { consume: true };
    }
    // Clipboard/file-paste actions are consumed before any component handles them.
    if (keys.matches(data, "app.clipboard.pasteImage") || keys.matches(data, "app.editor.external")) return { consume: true };
    return undefined;
  }));
  const custom: ExtensionUIContext["custom"] = async (factory, options) => {
    if (options?.overlay) throw new Error("Overlay positioning is not supported by the managed TUI yet.");
    if (ended) throw new Error("Managed TUI closed.");
    const previous = customScreens.at(-1) ?? editor;
    return new Promise((resolve, reject) => {
      let component: Component | undefined;
      let dismissed = false;
      const dismiss = (value?: unknown, error?: unknown): void => {
        if (dismissed) return;
        dismissed = true; customClosers.delete(cancel);
        if (component) { const index = customScreens.indexOf(component); if (index >= 0) customScreens.splice(index, 1); component.dispose?.(); }
        if (!ended) { tui.setLayoutRoot(customScreens.at(-1) ?? parentLayout); tui.setFocus(previous); tui.requestRender(); }
        if (error) reject(error); else resolve(value as never);
      };
      const cancel = (): void => dismiss();
      customClosers.add(cancel);
      Promise.resolve().then(() => factory(tui, theme, keys, dismiss)).then((value) => {
        component = value;
        if (dismissed) { component.dispose?.(); return; }
        customScreens.push(component); tui.setLayoutRoot(component); tui.setFocus(component); tui.requestRender();
      }, (error: unknown) => { dismiss(undefined, error); });
    });
  };
  const ask = async (title: string, prefill = "", options?: Parameters<ExtensionUIContext["select"]>[2]): Promise<string | undefined> => custom<string | undefined>((_tui, _theme, _keys, complete) => {
    const field = new CustomEditor(tui, editorTheme, keys);
    field.setText(prefill);
    field.onSubmit = (value) => { complete(value); };
    field.onEscape = () => { complete(undefined); };
    const area = new tuiModule.Container();
    area.addChild(new tuiModule.Text(title, 1, 0)); area.addChild(field);
    const cancel = (): void => complete(undefined);
    const timer = options?.timeout === undefined ? undefined : setTimeout(cancel, options.timeout);
    options?.signal?.addEventListener("abort", cancel, { once: true });
    if (options?.signal?.aborted) cancel();
    return { render: (width) => area.render(width), invalidate: () => area.invalidate(), handleInput: (data) => field.handleInput(data), get focused() { return field.focused; }, set focused(value: boolean) { field.focused = value; }, dispose() { clearTimeout(timer); options?.signal?.removeEventListener("abort", cancel); } }; 
  });
  const ui: ExtensionUIContext = {
    theme,
    select: async (title, choices, options) => { const value = await ask(`${title}\n${choices.map((item, index) => `${index + 1}. ${item}`).join("\n")}`, "", options); return choices.includes(value ?? "") ? value : choices[Number(value) - 1]; },
    confirm: async (title, message, options) => (await ask(`${title}\n${message}\nType yes to confirm`, "", options)) === "yes",
    input: async (title, placeholder, options) => ask(title, placeholder, options),
    editor: async (title, prefill) => ask(title, prefill),
    notify: print,
    onTerminalInput: (handler) => tui.addInputListener(handler),
    setStatus: (key, text) => { ui.setWidget(`status:${key}`, text ? [text] : undefined); },
    setWorkingMessage: (text) => { ui.setStatus("working", text); },
    setWorkingVisible() {}, setWorkingIndicator() {}, setHiddenThinkingLabel() {},
    setWidget(key, content) {
      const prior = widgets.get(key); if (prior) { widgetArea.removeChild(prior); prior.dispose?.(); widgets.delete(key); }
      if (content) {
        const widget = typeof content === "function" ? content(tui, theme) : new tuiModule.Text(content.join("\n"), 1, 0);
        widgets.set(key, widget); widgetArea.addChild(widget);
      }
      tui.requestRender();
    },
    setFooter(factory) { if (factory) throw new Error("Custom footer is not supported by the managed TUI yet."); },
    setHeader(factory) { if (factory) throw new Error("Custom header is not supported by the managed TUI yet."); },
    setTitle() {}, custom,
    pasteToEditor: (text) => editor.insertTextAtCursor?.(text),
    setEditorText: (text) => editor.setText(text), getEditorText: () => editor.getText(),
    addAutocompleteProvider(factory) { editor.setAutocompleteProvider?.(factory({ getSuggestions: async () => null, applyCompletion: (_lines, _cursorLine, _cursorCol) => { throw new Error("No native file completion provider."); } })); },
    setEditorComponent(factory) { editorFactory = factory; editor = factory ? factory(tui, editorTheme, keys) : new CustomEditor(tui, editorTheme, keys); bindEditor(); tui.requestRender(); },
    getEditorComponent: () => editorFactory,
    getAllThemes: () => [{ name: "dark", path: undefined }], getTheme: (name) => name === "dark" ? theme : undefined,
    setTheme: () => ({ success: false, error: "Managed theme is fixed; resource discovery is disabled." }),
    getToolsExpanded: () => false, setToolsExpanded() {},
  };
  cleanups.push(request.runtime.events.subscribe("approval.requested", (approval) => print(`Approval ${approval.id} for ${approval.binding.agentId}: ${approval.description}\n/approve ${approval.id} | /deny ${approval.id}`)));
  cleanups.push(runner.events.subscribe("activity", (event) => ui.setStatus("activity", event.text)));
  print("Managed Pi 1.4.0 — /quit exits, Escape interrupts. Native shell, file discovery and clipboard attachment reads disabled.");
  return { ui, print, close,
    snapshot() { return { chat: chatScroll.snapshot(), fullscreen: customScreens.length > 0, screen: tui.getScreenLines() }; },
    renderNow() { tui.renderNow(true); },
    async run() { if (!options.terminal && (!process.stdin.isTTY || !process.stdout.isTTY)) throw new Error("Interactive TUI requires a terminal; use --console for the explicit text fallback."); started = true; tui.start(); await done; } };
}
