import { setImmediate as nextImmediate } from "node:timers/promises";

export async function yieldToTimersAndRequests(): Promise<void> {
  await nextImmediate();
  await nextImmediate();
}
