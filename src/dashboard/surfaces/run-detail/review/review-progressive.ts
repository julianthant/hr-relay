import { useDeferredValue } from "react";

const FIRST_CHUNK = 4;

export function useProgressiveCount(total: number, required: number): number {
  const deferred = useDeferredValue(total, Math.min(total, FIRST_CHUNK));
  return Math.min(total, Math.max(deferred, required + 1));
}
