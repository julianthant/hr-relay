export type G4QueueTarget = Readonly<{ day: string; readySelector: string; timeout: number }>;

export function armG4QueueClick(node: Element, { timeout }: G4QueueTarget): void {
  Reflect.deleteProperty(window, "relayG4Click");
  const started = Promise.withResolvers<void>();
  Reflect.set(window, "relayG4WorkStart", started.promise);
  const deadline = setTimeout(() => { started.reject(new Error("read-lanes-g4-pointerup-timeout")); }, timeout);
  void started.promise.catch(() => undefined);
  node.addEventListener("pointerup", () => {
    clearTimeout(deadline);
    Reflect.set(window, "relayG4Click", performance.timeOrigin + performance.now());
    started.resolve();
  }, { once: true });
}

export async function readG4QueueClick() {
  const start: unknown = Reflect.get(window, "relayG4Click");
  if (typeof start !== "number") throw new Error("read-lanes-g4-click-missing");
  await new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
  const driverObservedAt = performance.timeOrigin + performance.now();
  return { start, end: driverObservedAt, driverObservedAt };
}
