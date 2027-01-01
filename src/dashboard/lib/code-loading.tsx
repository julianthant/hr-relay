import { useEffect, useState, type ReactNode } from "react";

export function CodeLoading({ deadlineMs, children }: { deadlineMs: number; children?: ReactNode }) {
  const [expired, setExpired] = useState(false);
  useEffect(() => {
    const timer = setTimeout(() => setExpired(true), deadlineMs);
    return () => clearTimeout(timer);
  }, [deadlineMs]);
  if (expired) throw new Error(`Page code did not load within ${deadlineMs} ms`);
  return children ?? <span data-loading-layout="" />;
}
