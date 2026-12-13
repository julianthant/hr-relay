import { useEffect, useState } from "react";

export function useDsEnterTransition(): { "data-demo-enter": "from" | "to" } {
  const [entered, setEntered] = useState(false);
  useEffect(() => {
    let inner = 0;
    const outer = requestAnimationFrame(() => {
      inner = requestAnimationFrame(() => setEntered(true));
    });
    return () => {
      cancelAnimationFrame(outer);
      cancelAnimationFrame(inner);
    };
  }, []);
  return { "data-demo-enter": entered ? "to" : "from" };
}
