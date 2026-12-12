export interface KeyedLock {
  withLock<T>(key: string, action: () => Promise<T> | T): Promise<T>;
}

/** In-process only; durable and cross-process exclusion is the store/broker's job. */
export function createKeyedLock(): KeyedLock {
  const tails = new Map<string, Promise<void>>();
  return {
    async withLock(key, action) {
      const previous = tails.get(key) ?? Promise.resolve();
      let release!: () => void;
      const next = new Promise<void>((resolve) => { release = resolve; });
      tails.set(key, next);
      await previous;
      try {
        return await action();
      } finally {
        release();
        if (tails.get(key) === next) tails.delete(key);
      }
    },
  };
}
