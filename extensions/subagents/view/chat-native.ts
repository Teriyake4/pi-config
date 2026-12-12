import { createRequire } from "node:module";
import type { ExtensionContext } from "../../../core/pi/index.ts";

type Factory = Parameters<ExtensionContext["ui"]["custom"]>[0];
export type Tui = Parameters<Factory>[0];
export type Theme = Parameters<Factory>[1];
export type Keys = Parameters<Factory>[2];
const requirePi = createRequire(import.meta.resolve("@earendil-works/pi-coding-agent"));
export const native = requirePi("@earendil-works/pi-tui") as {
  CURSOR_MARKER: string;
  matchesKey(data: string, key: string): boolean;
  isKeyRepeat(data: string): boolean;
  truncateToWidth(text: string, width: number, ellipsis?: string): string;
  sliceByColumn(text: string, start: number, width: number, strict?: boolean): string;
  visibleWidth(text: string): number;
  wrapTextWithAnsi(text: string, width: number): string[];
  stripTerminalSequences(text: string): string;
  Markdown: new (text: string, paddingX: number, paddingY: number, theme: object) => { render(width: number): string[] };
};
export function safeText(text: string): string {
  return native.stripTerminalSequences(text).replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, "").replace(/\t/g, "  ");
}
export function oneLine(text: string): string { return safeText(text).replace(/\n/g, " "); }

/** Laptop-friendly keys usable only while no configured Pi action claims them. */
export function unclaimedKeys<K extends string>(keys: Keys, wanted: readonly K[], ignoreActions: readonly string[] = []): Set<K> {
  const configured = new Set(Object.entries(keys.getEffectiveConfig()).filter(([action]) => !ignoreActions.includes(action))
    .flatMap(([, bound]) => [bound].flat()).map(key => key?.toLowerCase()));
  return new Set(wanted.filter(key => !configured.has(key)));
}

export function keyLabel(key: string): string {
  const arrows: Record<string, string> = { left: "←", right: "→", up: "↑", down: "↓" };
  return key.split("+").map(part => arrows[part] ?? part.charAt(0).toUpperCase() + part.slice(1)).join("+");
}

export type MouseEvent = { type: string; button?: string; x: number; y: number; screenX?: number; screenY?: number; shift?: boolean; alt?: boolean; ctrl?: boolean; wheelDelta?: number };

/** A captured event's local coordinates still use its press origin, even after reflow. */
export function stillDisplayed(tui: Tui, event: MouseEvent, text: string): boolean {
  const viewport = tui as Tui & { getScreenLines?(): string[] };
  if (typeof viewport.getScreenLines !== "function" || event.screenX === undefined || event.screenY === undefined) return true;
  const start = event.screenX - event.x;
  const line = viewport.getScreenLines()[event.screenY];
  return start >= 0 && line !== undefined && native.sliceByColumn(native.stripTerminalSequences(line), start, native.visibleWidth(text), true) === text;
}

/** Pi routes release and the synthesized click back to the component that handled press. */
export function clickOn<T>(hit: (event: MouseEvent) => T | undefined, same: (a: T, b: T) => boolean, activate: (target: T) => void) {
  let press: { x: number; y: number; target: T; released: boolean } | undefined;
  return (event: MouseEvent): { handled: true; render: false } | undefined => {
    const left = event.button === "left" && !event.shift && !event.alt && !event.ctrl;
    if (event.type === "press") {
      const target = left ? hit(event) : undefined;
      press = target === undefined ? undefined : { x: event.x, y: event.y, target, released: false };
      if (press) return { handled: true, render: false };
    } else if (event.type === "drag") {
      press = undefined;
    } else if (press && (event.type === "release" || event.type === "click")) {
      const target = left && press.x === event.x && press.y === event.y ? hit(event) : undefined;
      if (target === undefined || !same(press.target, target)) { press = undefined; return; }
      if (event.type === "release") press.released = true;
      else {
        const { released } = press;
        press = undefined;
        if (!released) return;
        activate(target);
      }
      return { handled: true, render: false };
    }
  };
}
