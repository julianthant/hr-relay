export function createSerialization() {
  const tails = new Map<string, Promise<void>>();
  async function serialize<Result>(key: string, work: () => Promise<Result>): Promise<Result> {
    const previous = tails.get(key);
    let release: () => void = () => undefined;
    const current = new Promise<void>(resolve => { release = resolve; });
    tails.set(key, current);
    if (previous !== undefined) await previous;
    try { return await work(); }
    finally {
      if (tails.get(key) === current) tails.delete(key);
      release();
    }
  }
  return serialize;
}

export type Serialize = ReturnType<typeof createSerialization>;
