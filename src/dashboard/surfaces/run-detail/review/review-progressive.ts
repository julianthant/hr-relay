import { useEffect, useState } from "react";

const FIRST_CHUNK = 4;
const NEXT_CHUNK = 4;

export function useProgressiveCount(total: number, required: number): number {
  const [shown, setShown] = useState(FIRST_CHUNK);
  useEffect(() => {
    if (shown >= total) return;
    const timer = setTimeout(() => setShown(count => count + NEXT_CHUNK), 0);
    return () => clearTimeout(timer);
  }, [shown, total]);
  return Math.min(total, Math.max(shown, required + 1));
}
