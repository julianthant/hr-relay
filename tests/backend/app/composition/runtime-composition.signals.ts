export async function settleEventLoop(): Promise<void> {
  for (let turn = 0; turn < 4; turn += 1) {
    await new Promise((resolve) => setImmediate(resolve));
  }
}

interface SignalSeamFake {
  readonly seam: {
    subscribe(handler: (signal: "SIGINT" | "SIGTERM") => void): () => void;
  };
  emit(signal: "SIGINT" | "SIGTERM"): void;
  readonly counts: { subscriptions: number; disposals: number };
}

export function signalSeamFake(): SignalSeamFake {
  const handlers: ((signal: "SIGINT" | "SIGTERM") => void)[] = [];
  const counts = { subscriptions: 0, disposals: 0 };
  return {
    seam: {
      subscribe(handler): () => void {
        counts.subscriptions += 1;
        handlers.push(handler);
        return (): void => {
          counts.disposals += 1;
        };
      },
    },
    emit(signal): void {
      for (const handler of handlers) handler(signal);
    },
    counts,
  };
}
