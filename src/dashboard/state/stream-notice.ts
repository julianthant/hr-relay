import { useEffect, useRef, useState } from "react";

export const STREAM_DOWN_NOTICE_DELAY_MS = 3000;
export const STREAM_RECONNECTED_NOTICE_MS = 2500;

export type StreamNotice = "none" | "down" | "reconnected";

export function useStreamNotice(down: boolean): StreamNotice {
  const [notice, setNotice] = useState<StreamNotice>("none");
  const shown = useRef(false);
  useEffect(() => {
    if (down) {
      const timer = setTimeout(() => { shown.current = true; setNotice("down"); }, STREAM_DOWN_NOTICE_DELAY_MS);
      return () => clearTimeout(timer);
    }
    if (!shown.current) return undefined;
    shown.current = false;
    setNotice("reconnected");
    const timer = setTimeout(() => setNotice("none"), STREAM_RECONNECTED_NOTICE_MS);
    return () => clearTimeout(timer);
  }, [down]);
  if (down) return notice === "down" ? "down" : "none";
  return notice === "down" ? "none" : notice;
}
