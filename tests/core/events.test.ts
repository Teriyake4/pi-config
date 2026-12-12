import assert from "node:assert/strict";
import test from "node:test";
import { createEventChannel } from "../../core/events.ts";

interface Events { count: number; message: string }

test("events: typed subscriptions, independent registrations, idempotent unsubscribe", () => {
  const channel = createEventChannel<Events>();
  const seen: number[] = [];
  const listener = (value: number): void => { seen.push(value); };
  const offA = channel.source.subscribe("count", listener);
  const offB = channel.source.subscribe("count", listener);
  channel.publish("count", 1);
  offA();
  channel.publish("count", 2);
  offB();
  const offC = channel.source.subscribe("count", listener);
  offA();
  offB();
  channel.publish("count", 3);
  offC();
  channel.publish("count", 4);
  assert.deepEqual(seen, [1, 1, 2, 3]);
});

test("events: errors are returned without suppressing other observers", () => {
  const channel = createEventChannel<Events>();
  const error = new Error("observer failed");
  let delivered = false;
  channel.source.subscribe("message", () => { throw error; });
  channel.source.subscribe("message", () => { delivered = true; });
  assert.deepEqual(channel.publish("message", "hello"), [error]);
  assert.equal(delivered, true);
});

test("events: delivery snapshots subscribers before notifications", () => {
  const channel = createEventChannel<Events>();
  const seen: string[] = [];
  channel.source.subscribe("count", () => {
    seen.push("first");
    channel.source.subscribe("count", () => { seen.push("late"); });
  });
  channel.publish("count", 1);
  assert.deepEqual(seen, ["first"]);
  channel.publish("count", 2);
  assert.deepEqual(seen, ["first", "first", "late"]);
});
