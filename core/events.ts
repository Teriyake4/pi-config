import type { Unsubscribe } from "./types.ts";

export interface EventSource<Events extends object> {
  subscribe<K extends keyof Events>(type: K, listener: (event: Events[K]) => void): Unsubscribe;
}

export interface EventChannel<Events extends object> {
  readonly source: EventSource<Events>;
  /** Deliver to every current observer; callers must report any observer errors. */
  publish<K extends keyof Events>(type: K, event: Events[K]): readonly unknown[];
}

export function createEventChannel<Events extends object>(): EventChannel<Events> {
  const listeners = new Map<keyof Events, Set<(event: never) => void>>();
  const source: EventSource<Events> = {
    subscribe(type, listener) {
      let bucket = listeners.get(type);
      if (!bucket) {
        bucket = new Set();
        listeners.set(type, bucket);
      }
      const callback = (event: never): void => listener(event);
      bucket.add(callback);
      let active = true;
      return () => {
        if (!active) return;
        active = false;
        bucket.delete(callback);
        if (bucket.size === 0 && listeners.get(type) === bucket) listeners.delete(type);
      };
    },
  };
  return {
    source,
    publish(type, event) {
      const errors: unknown[] = [];
      for (const listener of [...(listeners.get(type) ?? [])]) {
        try {
          listener(event as never);
        } catch (error) {
          errors.push(error);
        }
      }
      return errors;
    },
  };
}
