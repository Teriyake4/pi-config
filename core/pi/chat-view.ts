export interface ManagedChatAnchor { readonly itemId: number; readonly offset: number }
export interface ManagedChatRow extends ManagedChatAnchor { readonly text: string }

/** In-memory display anchors only, not a transcript store or a historical-context replay path. */
export class ManagedChatDocument {
  private nextId = 0;
  private readonly items: { id: number; text: string }[] = [];
  private readonly cached = new Map<number, readonly ManagedChatRow[]>();
  private readonly wrap: (text: string, width: number) => string[];
  constructor(wrap: (text: string, width: number) => string[]) { this.wrap = wrap; }

  append(text: string): void {
    this.items.push({ id: ++this.nextId, text });
    if (this.items.length > 300) this.items.shift();
    this.cached.clear();
  }

  rows(width: number): readonly ManagedChatRow[] {
    const size = Math.max(1, width);
    const cached = this.cached.get(size); if (cached) return cached;
    const rows: ManagedChatRow[] = [];
    for (const item of this.items) {
      let offset = 0;
      for (const text of this.wrap(item.text, Math.max(1, size - 2))) {
        const found = item.text.indexOf(text, offset);
        if (found >= 0) offset = found;
        rows.push({ itemId: item.id, offset, text: ` ${text}` });
        offset += text.length;
      }
    }
    this.cached.set(size, rows);
    return rows;
  }
}

export function chatAnchor(rows: readonly ManagedChatRow[], top: number): ManagedChatAnchor | undefined {
  const row = rows[Math.max(0, Math.min(rows.length - 1, top))];
  return row ? { itemId: row.itemId, offset: row.offset } : undefined;
}

export function chatAnchorRow(rows: readonly ManagedChatRow[], anchor: ManagedChatAnchor): number {
  let match = -1;
  for (let index = 0; index < rows.length; index++) {
    const row = rows[index]!;
    if (row.itemId === anchor.itemId && row.offset <= anchor.offset) match = index;
  }
  return Math.max(0, match);
}
