/** The assistant mark directions; the launcher uses orbit. */
export const MARK_DIRECTIONS = ["relay", "nodes", "orbit"] as const;
export type MarkDirection = (typeof MARK_DIRECTIONS)[number];
export type MarkState = "idle" | "thinking" | "working" | "done" | "needs-you" | "error";
