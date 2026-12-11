import { useRef } from "react";
import { useServedView } from "./served-clock.js";

export const STREAM_DOWN_NOTICE_DELAY_MS = 3000;
export const STREAM_RECONNECTED_NOTICE_MS = 2500;

export type StreamNotice = "none" | "down" | "reconnected";

interface StreamMarks { downAtMs: number | undefined; shown: boolean; clearAtMs: number | undefined }

function noticeAt(marks: StreamMarks, down: boolean, nowMs: number): StreamNotice {
  if (down) {
    marks.downAtMs ??= nowMs;
    marks.clearAtMs = undefined;
    if (nowMs - marks.downAtMs < STREAM_DOWN_NOTICE_DELAY_MS) return "none";
    marks.shown = true;
    return "down";
  }
  marks.downAtMs = undefined;
  if (marks.shown) { marks.shown = false; marks.clearAtMs = nowMs + STREAM_RECONNECTED_NOTICE_MS; }
  return marks.clearAtMs !== undefined && nowMs < marks.clearAtMs ? "reconnected" : "none";
}

export function useStreamNotice(down: boolean, frozenIso: string): StreamNotice {
  const marks = useRef<StreamMarks>({ downAtMs: undefined, shown: false, clearAtMs: undefined });
  return useServedView(frozenIso, iso => noticeAt(marks.current, down, Date.parse(iso)));
}
