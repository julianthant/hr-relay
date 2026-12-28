import { systemClock } from "../../../../rules/time/clock.js";
import type { DashboardStreamEnvelope } from "../../../../models/dashboard/subscription.js";
import { framedEnvelopeText, type DashboardStreamConnection } from "./dashboard-stream.js";

export function sseSerialize(envelope: DashboardStreamEnvelope): string {
  const id = "cursor" in envelope ? `id: ${envelope.cursor}\n` : "";
  return `${id}data: ${framedEnvelopeText(envelope) ?? JSON.stringify(envelope)}\n\n`;
}

function streamBody<T>(connection: Readonly<{ initial: readonly T[]; next(): Promise<T | undefined>; close(): void }>,
  serialize: (envelope: T, initial: boolean, finalInitial: boolean) => string,
  lifecycle?: (phase: "started" | "settled" | "failed" | "reset", durationMs: number) => void): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  const encode = (envelope: T, initial: boolean, finalInitial: boolean): Uint8Array => {
    if ((envelope as { type?: string }).type === "reset-required") reset = true;
    return encoder.encode(serialize(envelope, initial, finalInitial));
  };
  let closed = false;
  let reset = false;
  const started = systemClock.monotonicMs();
  const closeOnce = (failed = false): boolean => {
    if (closed) return false;
    closed = true;
    connection.close();
    lifecycle?.(failed ? "failed" : reset ? "reset" : "settled", systemClock.monotonicMs() - started);
    return true;
  };
  try {
    lifecycle?.("started", 0);
    return new ReadableStream<Uint8Array>({
      start(controller): void {
        for (const [index, envelope] of connection.initial.entries()) {
          controller.enqueue(encode(envelope, true, index === connection.initial.length - 1));
        }
      },
      async pull(controller): Promise<void> {
        try {
          const envelope = await connection.next();
          if (envelope === undefined) {
            if (closeOnce()) controller.close();
            return;
          }
          controller.enqueue(encode(envelope, false, false));
        } catch (error: unknown) {
          controller.error(error);
          closeOnce(true);
        }
      },
      cancel(): void {
        closeOnce();
      },
    });
  } catch (error) {
    try { closeOnce(true); } catch { throw error; }
    throw error;
  }
}

export function dashboardEventStreamBody(connection: DashboardStreamConnection, lifecycle?: Parameters<typeof streamBody>[2]): ReadableStream<Uint8Array> {
  return streamBody(connection, sseSerialize, lifecycle);
}
