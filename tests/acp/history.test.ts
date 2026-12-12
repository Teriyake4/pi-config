import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { openHistory } from "../../core/acp/history.ts";

test("SDK history lookup is workspace-bound, rejects corruption and excludes a second writer", async () => {
  await mkdir(".test-tmp", { recursive: true });
  const cwd = await mkdtemp(join(process.cwd(), ".test-tmp", "acp-history-"));
  const other = await mkdtemp(join(process.cwd(), ".test-tmp", "acp-history-"));
  const signal = new AbortController().signal;
  const newHistory = await openHistory(cwd, undefined, false, signal);
  try {
    const id = newHistory.manager.getSessionId();
    newHistory.manager.appendMessage({ role: "user", content: "history fixture", timestamp: 1 });
    const file = newHistory.manager.getSessionFile()!;
    await chmod(file, 0o600);
    await assert.rejects(openHistory(cwd, id, true, signal), /history is locked/);
    await assert.rejects(openHistory(other, id, true, signal), /invalid ACP session/);
    await assert.rejects(openHistory(cwd, "../escape.jsonl", true, signal), /invalid ACP session/);
    await newHistory.release();
    const loaded = await openHistory(cwd, id, true, signal);
    try { assert.equal(loaded.manager.getSessionFile(), file); }
    finally { await loaded.release(); }
    const raw = await readFile(file, "utf8");
    await writeFile(file, `${raw}{bad line}\n`);
    await assert.rejects(openHistory(cwd, id, true, signal), /invalid ACP session/);
  } finally {
    await newHistory.release();
    await Promise.all([rm(cwd, { recursive: true, force: true }), rm(other, { recursive: true, force: true })]);
  }
});
