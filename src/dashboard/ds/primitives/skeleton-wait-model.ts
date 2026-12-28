import { createContext, useContext, useEffect, useState } from "react";

export const SKELETON_WAIT_MS = 300;
export const SkeletonWaitContext = createContext<boolean | undefined>(undefined);
export const OpeningWaitContext = createContext<boolean | undefined>(undefined);

export function useSkeletonWait(active = true): boolean {
  const shared = useContext(SkeletonWaitContext);
  const local = active && shared === undefined;
  const [waiting, setWaiting] = useState(true);
  if (!local && !waiting) setWaiting(true);
  useEffect(() => {
    if (!local) return;
    const timer = setTimeout(() => setWaiting(false), SKELETON_WAIT_MS);
    return () => clearTimeout(timer);
  }, [local]);
  return shared ?? waiting;
}
