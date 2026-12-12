import assert from "node:assert/strict";
import test from "node:test";
import { createKeyedLock } from "../../core/locks.ts";

function gate(): { promise: Promise<void>; open: () => void } {
  let open!: () => void;
  const promise = new Promise<void>((resolve) => { open = resolve; });
  return { promise, open };
}

test("locks: same key is FIFO, unrelated keys proceed independently", async () => {
  const lock = createKeyedLock();
  const entered = gate();
  const release = gate();
  const order: string[] = [];
  const first = lock.withLock("agent-a", async () => {
    order.push("first-start");
    entered.open();
    await release.promise;
    order.push("first-end");
  });
  await entered.promise;
  const second = lock.withLock("agent-a", () => { order.push("second"); });
  await lock.withLock("agent-b", () => { order.push("independent"); });
  assert.deepEqual(order, ["first-start", "independent"]);
  release.open();
  await Promise.all([first, second]);
  assert.deepEqual(order, ["first-start", "independent", "first-end", "second"]);
});

test("locks: throwing or rejecting releases the queue", async () => {
  const lock = createKeyedLock();
  await assert.rejects(lock.withLock("key", () => { throw new Error("failed"); }), /failed/);
  await assert.rejects(lock.withLock("key", async () => { throw new Error("async failure"); }), /async failure/);
  assert.equal(await lock.withLock("key", () => 42), 42);
});
