import { useEffect, useState } from "react";

export function CodeLoading({ deadlineMs }: { deadlineMs: number }) {
  const [expired, setExpired] = useState(false);
  useEffect(() => {
    const timer = setTimeout(() => setExpired(true), deadlineMs);
    return () => clearTimeout(timer);
  }, [deadlineMs]);
  if (expired) throw new Error(`Page code did not load within ${deadlineMs} ms`);
  return <span data-loading-layout="" />;
}
