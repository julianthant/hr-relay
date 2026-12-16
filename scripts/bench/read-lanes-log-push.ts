import { randomUUID } from "node:crypto";
import type { Page } from "playwright";
import { z } from "zod";
import { LOG_BATCH_SIZE } from "../../src/backend/storage/events/log-mutations.js";
import { WireErrorSchema } from "../../src/models/dashboard/primitives.js";
import { DashboardStreamEnvelopeSchema } from "../../src/models/dashboard/subscription.js";
import type { TimelineEventRecord } from "../../src/models/events/timeline.js";
import { RunIdSchema } from "../../src/rules/identity/ids.js";

export const G4LogRunSchema = z.strictObject({ runId: RunIdSchema, day: z.iso.date() });
const BatchMarkerSchema = z.uuid().transform(id => id.replaceAll(/\d{3}/gu, "$&_"));
const G4LogPushRequestSchema = z.strictObject({
  type: z.literal("g4-log-push"),
  runId: RunIdSchema,
  batch: BatchMarkerSchema,
  count: z.literal(LOG_BATCH_SIZE),
});
export type G4LogPushRequest = z.infer<typeof G4LogPushRequestSchema>;

export function createG4LogProbe(measuring: () => boolean) {
  let append: ((request: G4LogPushRequest) => Promise<number>) | undefined;
  let request: G4LogPushRequest | undefined;
  let pushedNotes = 0, publishMaxMs = 0;
  return {
    registerLogPush(producer: NonNullable<typeof append>) { append = producer; },
    observeLogPush(notes: readonly TimelineEventRecord[], durationMs: number) {
      const batch = request;
      if (!measuring() || batch === undefined) return;
      const matching = notes.filter(({ scope, payload }) => scope.kind === "run" && scope.runId === batch.runId
        && payload.kind === "note" && payload.note.message.startsWith(`${batch.batch}:`));
      if (matching.length === 0) return;
      pushedNotes += matching.length;
      publishMaxMs = Math.max(publishMaxMs, durationMs);
    },
    async emit(this: void, message: unknown) {
      try {
        if (!measuring() || append === undefined || request !== undefined) throw new Error("read-lanes-g4-log-push-unavailable");
        request = G4LogPushRequestSchema.parse(message);
        return { type: "g4-log-push-emitted", state: "emitted", startedAt: await append(request) };
      } catch (error) {
        process.stderr.write(`G4 log push failed: ${error instanceof Error ? error.name : "unknown"}\n`);
        return { type: "g4-log-push-emitted", state: "failed" };
      }
    },
    result: () => pushedNotes === 0 ? undefined : { notes: pushedNotes, publishMaxMs },
  };
}

const PanelHeaderSchema = z.strictObject({ state: z.enum(["available", "refused"]), code: z.unknown().optional(), retryable: z.boolean().optional() });

export function requireG4LogPanel(header: unknown): "available" | "retry" {
  const parsed = PanelHeaderSchema.safeParse(header);
  if (!parsed.success) {
    throw new Error(`read-lanes-g4-log-panel-unavailable state=${header === null ? "missing" : "invalid"}`);
  }
  if (parsed.data.state === "refused") {
    const code = WireErrorSchema.shape.code.safeParse(parsed.data.code);
    if (code.success && code.data === "DASHBOARD_READ_FAILED" && parsed.data.retryable === true) return "retry";
    throw new Error(`read-lanes-g4-log-panel-unavailable state=refused code=${code.success ? code.data : "invalid"}`);
  }
  return "available";
}

export function bindG4LogPush(source: string, probe: string): string {
  const timeline = /\bconst\s*\{\s*noteWriter\s*,\s*stopTimeline\s*,\s*diagnosticRetentionTimer\s*\}\s*=\s*(?:await\s+)?composeDashboardTimeline\s*\(\s*\{[^{}]*\}\s*\)(?:\s*;)?/u;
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

interface G4PageInput {
  path: string; token: string; expected: readonly string[]; timeout: number; runId: string;
}
async function captureG4LogPush({ path, token, expected, timeout, runId }: G4PageInput) {
  const response = await fetch(path, { headers: { "x-relay-session": token }, signal: AbortSignal.timeout(timeout) });
  if (!response.ok || response.body === null || !response.headers.get("content-type")?.startsWith("text/event-stream"))
    throw new Error("read-lanes-g4-log-stream-refused");
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = "", start: unknown;
  const stream = {
    field(this: void, value: unknown, key: string): unknown { return typeof value === "object" && value !== null ? Reflect.get(value, key) : undefined; },
    panel(frame: unknown, first: boolean) {
      const type = this.field(frame, "type"), rows = this.field(frame, "rows");
      if (first && type !== "snapshot") return undefined;
      if (type === "snapshot" && !Array.isArray(rows)) throw new Error("read-lanes-g4-log-snapshot-invalid");
      const row: unknown = Array.isArray(rows) ? rows.find(candidate => this.field(candidate, "model") === "run-panel" && this.field(candidate, "key") === runId) : undefined;
      const panel = this.field(row, "value"), error = this.field(panel, "error");
      return row === undefined ? (first ? null : undefined) : { state: this.field(panel, "state"), code: this.field(error, "code"), retryable: this.field(error, "retryable") };
    },
    async next(): Promise<unknown> {
      while (!buffer.includes("\n\n")) {
        const { value, done } = await reader.read();
        if (done) throw new Error("read-lanes-g4-log-stream-ended");
        buffer += value;
      }
      const end = buffer.indexOf("\n\n"), data = buffer.slice(0, end).split("\n").find(line => line.startsWith("data: "));
      buffer = buffer.slice(end + 2);
      if (data === undefined) return undefined;
      const frame: unknown = JSON.parse(data.slice(6)), type = this.field(frame, "type");
      if (typeof type !== "string" || type === "reset-required") throw new Error("read-lanes-g4-log-stream-invalid");
      return frame;
    },
  };
  const { field } = stream, pending = new Set<unknown>(expected), frames: unknown[] = [];
  try {
    const emit: unknown = Reflect.get(window, "relayG4EmitLogBatch");
    if (typeof emit !== "function") throw new Error("read-lanes-g4-log-trigger-unavailable");
    while (typeof start !== "number") {
      const header = stream.panel(await stream.next(), start === undefined);
      if (header === undefined) continue;
      start = await Reflect.apply(emit, window, [header]);
      if (start !== null && typeof start !== "number") throw new Error("read-lanes-g4-log-trigger-time-invalid");
    }
    while (pending.size > 0) {
      const frame = await stream.next();
      if (field(frame, "type") !== "run-notes") continue;
      const notes = field(frame, "notes");
      if (!Array.isArray(notes)) throw new Error("read-lanes-g4-log-stream-invalid");
      notes.forEach(note => pending.delete(field(note, "message"))); frames.push(frame);
    }
    return { frames, deliveryMs: performance.timeOrigin + performance.now() - start };
  } finally { await reader.cancel(); }
}

export async function readG4LogPush({ page, session, run, timeout }: {
  page: Page; session: string; run: z.infer<typeof G4LogRunSchema>; timeout: number;
}, send: (request: G4LogPushRequest) => Promise<number>) {
  const batch = randomUUID();
  const marker = BatchMarkerSchema.parse(batch);
  const expected = Array.from({ length: LOG_BATCH_SIZE }, (_, index) => `${marker}:${String(index)}`);
  const retries: number[] = [];
  await page.exposeFunction("relayG4EmitLogBatch", (header: unknown) => {
    if (requireG4LogPanel(header) === "retry") {
      retries.push(performance.now());
      process.stderr.write("G4 log panel retry: DASHBOARD_READ_FAILED\n");
      return null;
    }
    for (const at of retries) process.stderr.write("G4 log panel recovered after " + (performance.now() - at).toFixed(1) + " ms\n");
    return send({ type: "g4-log-push", runId: run.runId, batch, count: LOG_BATCH_SIZE });
  });
  const seen = await page.evaluate(captureG4LogPush,
    { path: `/events/v1?topics=dashboard-day:${run.day},run:${run.runId}`, token: session, expected, timeout, runId: run.runId });
  const pushed = seen.frames.flatMap(raw => {
    const envelope = DashboardStreamEnvelopeSchema.parse(raw);
    if (envelope.type !== "run-notes" || envelope.runId !== run.runId) throw new Error("read-lanes-g4-log-stream-run-mismatch");
    return envelope.notes.map(note => note.message).filter(message => message.startsWith(`${marker}:`));
  });
  if (pushed.length !== expected.length || pushed.some((message, index) => message !== expected[index])) {
    throw new Error("read-lanes-g4-log-stream-batch-mismatch");
  }
  return { notes: pushed.length, deliveryMs: z.number().nonnegative().parse(seen.deliveryMs) };
}
