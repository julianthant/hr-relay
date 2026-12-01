import { randomUUID } from "node:crypto";
import type { Page } from "playwright";
import { z } from "zod";
import { LOG_BATCH_SIZE } from "../../src/backend/storage/events/log-mutations.js";
import { WireErrorSchema } from "../../src/models/dashboard/primitives.js";
import { DashboardStreamEnvelopeSchema } from "../../src/models/dashboard/subscription.js";
import { RunIdSchema } from "../../src/rules/identity/ids.js";

export const G4LogRunSchema = z.strictObject({ runId: RunIdSchema, day: z.iso.date() });
export const G4LogPushRequestSchema = z.strictObject({
  type: z.literal("g4-log-push"),
  runId: RunIdSchema,
  batch: z.uuid(),
  count: z.literal(LOG_BATCH_SIZE),
});
export type G4LogPushRequest = z.infer<typeof G4LogPushRequestSchema>;

const PanelHeaderSchema = z.strictObject({ state: z.enum(["available", "refused"]), code: z.unknown().optional() });

export function requireG4LogPanel(header: unknown): void {
  const parsed = PanelHeaderSchema.safeParse(header);
  if (!parsed.success) {
    throw new Error(`read-lanes-g4-log-panel-unavailable state=${header === null ? "missing" : "invalid"}`);
  }
  if (parsed.data.state === "refused") {
    const code = WireErrorSchema.shape.code.safeParse(parsed.data.code);
    throw new Error(`read-lanes-g4-log-panel-unavailable state=refused code=${code.success ? code.data : "invalid"}`);
  }
}

export function bindG4LogPush(source: string, probe: string): string {
  const timeline = /\bconst\s*\{\s*noteWriter\s*,\s*stopTimeline\s*,\s*diagnosticRetentionTimer\s*\}\s*=\s*composeDashboardTimeline\s*\(\s*\{[^{}]*\}\s*\)(?:\s*;)?/u;
  const publish = /\btry\s*\{\s*listener\s*\(\s*notes\s*\)\s*;?\s*\}/u;
  if (source.split(timeline).length !== 2 || source.split(publish).length !== 2) throw new Error("read-lanes-g4-log-push-seam-changed");
  return source.replace(timeline, found => `${found}
    ${probe}.registerLogPush(async ({ runId, batch, count }) => {
      const run = database.authority.runs.get(runId);
      if (run?.lifecycle.state !== "terminal" || !run.envelope.dryRun) throw new Error("read-lanes-g4-log-push-requires-terminal-native-dry-run");
      const { workflow, attempt, traceId } = run.envelope;
      const start = performance.timeOrigin + performance.now();
      for (let offset = 0; offset < count; offset += 5) {
        database.withAuthorityTransaction(() => {
          for (let index = offset; index < Math.min(offset + 5, count); index++) {
            noteWriter.emitNote({ workflow, address: { runId, attempt, traceId, spanPath: traceId },
              level: "step", message: batch + ":" + index });
          }
        });
        await new Promise(resolve => setImmediate(resolve));
      }
      return start;
    });
  `).replace(publish, `try {
    const start = clock.monotonicMs();
    listener(notes);
    ${probe}.observeLogPush(notes, clock.monotonicMs() - start);
  }`);
}

export async function readG4LogPush(page: Page, session: string, run: z.infer<typeof G4LogRunSchema>,
  send: (request: G4LogPushRequest) => Promise<number>, timeout: number) {
  const batch = randomUUID();
  const expected = Array.from({ length: LOG_BATCH_SIZE }, (_, index) => `${batch}:${String(index)}`);
  await page.exposeFunction("relayG4EmitLogBatch", (header: unknown) => {
    requireG4LogPanel(header);
    return send({ type: "g4-log-push", runId: run.runId, batch, count: LOG_BATCH_SIZE });
  });
  const seen = await page.evaluate(async ({ path, token, expected, timeout, runId }) => {
    const response = await fetch(path, { headers: { "x-relay-session": token }, signal: AbortSignal.timeout(timeout) });
    const reader = response.body?.getReader();
    if (!response.ok || reader === undefined || !response.headers.get("content-type")?.startsWith("text/event-stream")) {
      throw new Error("read-lanes-g4-log-stream-refused");
    }
    const decoder = new TextDecoder(), pending = new Set(expected);
    const frames: unknown[] = [];
    let buffer = "", start: number | undefined;
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) throw new Error("read-lanes-g4-log-stream-ended");
        buffer += decoder.decode(value, { stream: true });
        for (let end = buffer.indexOf("\n\n"); end !== -1; end = buffer.indexOf("\n\n")) {
          const data = buffer.slice(0, end).split("\n").find(line => line.startsWith("data: "));
          buffer = buffer.slice(end + 2);
          if (data === undefined) continue;
          const frame: unknown = JSON.parse(data.slice(6));
          if (typeof frame !== "object" || frame === null || !("type" in frame)) throw new Error("read-lanes-g4-log-stream-invalid");
          if (frame.type === "snapshot" && start === undefined) {
            const rows: unknown[] = "rows" in frame && Array.isArray(frame.rows) ? frame.rows : [];
            const row = rows.find(candidate => typeof candidate === "object" && candidate !== null && "model" in candidate
              && candidate.model === "run-panel" && "key" in candidate && candidate.key === runId);
            const value = typeof row === "object" && row !== null && "value" in row ? row.value : undefined;
            const state = typeof value === "object" && value !== null && "state" in value ? value.state : undefined;
            const error = typeof value === "object" && value !== null && "error" in value ? value.error : undefined;
            const code = typeof error === "object" && error !== null && "code" in error ? error.code : undefined;
            const emit: unknown = Reflect.get(window, "relayG4EmitLogBatch");
            if (typeof emit !== "function") throw new Error("read-lanes-g4-log-trigger-unavailable");
            const emittedAt: unknown = await Reflect.apply(emit, window, [row === undefined ? null : { state, code }]);
            if (typeof emittedAt !== "number") throw new Error("read-lanes-g4-log-trigger-time-invalid");
            start = emittedAt;
          } else if (frame.type === "run-notes" && start !== undefined && "notes" in frame && Array.isArray(frame.notes)) {
            frames.push(frame);
            const notes: unknown[] = frame.notes;
            for (const note of notes) {
              if (typeof note === "object" && note !== null && "message" in note && typeof note.message === "string") pending.delete(note.message);
            }
            if (pending.size === 0) return { frames, deliveryMs: performance.timeOrigin + performance.now() - start };
          } else if (frame.type === "reset-required") throw new Error("read-lanes-g4-log-stream-reset");
        }
      }
    } finally { await reader.cancel(); }
  }, { path: `/events/v1?topics=dashboard-day:${run.day},run:${run.runId}`, token: session, expected, timeout, runId: run.runId });
  const pushed = seen.frames.flatMap(raw => {
    const envelope = DashboardStreamEnvelopeSchema.parse(raw);
    if (envelope.type !== "run-notes" || envelope.runId !== run.runId) throw new Error("read-lanes-g4-log-stream-run-mismatch");
    return envelope.notes.map(note => note.message).filter(message => message.startsWith(`${batch}:`));
  });
  if (pushed.length !== expected.length || pushed.some((message, index) => message !== expected[index])) {
    throw new Error("read-lanes-g4-log-stream-batch-mismatch");
  }
  return { notes: pushed.length, deliveryMs: z.number().nonnegative().parse(seen.deliveryMs) };
}
