import { z } from "zod";
import { WireErrorSchema } from "../../src/models/dashboard/primitives.js";
import { DashboardStreamEnvelopeSchema, type DashboardStreamEnvelope } from "../../src/models/dashboard/subscription.js";

const StreamRetryRefusal = WireErrorSchema.extend({
  code: z.enum(["STORAGE_SNAPSHOT_CHANGED", "DASHBOARD_SNAPSHOT_OVERTAKEN"]), retryable: z.literal(true),
});

async function streamRefusal(response: Response, seen: string[]) {
  const body: unknown = await response.json().catch((error: unknown) => error);
  const retry = response.status === 503 ? StreamRetryRefusal.safeParse(body) : undefined;
  if (retry?.success !== true) throw new Error(`run-detail-bench-stream-status: ${String(response.status)}`, { cause: body });
  seen.push(`503:${retry.data.code}`);
  return "reset" as const;
}

export async function readBenchStream<T>(response: Response, consume: (event: DashboardStreamEnvelope) => T | undefined, seen: string[]) {
  if (!response.ok || response.body === null) return streamRefusal(response, seen);
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let pending = "";
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) throw new Error("run-detail-bench-stream-closed");
      pending += decoder.decode(chunk.value, { stream: true });
      const panel = consumeFrames();
      if (panel !== undefined) return panel;
    }
  } finally {
    await reader.cancel();
  }

  function consumeFrames() {
    let boundary = pending.indexOf("\n\n");
    while (boundary >= 0) {
      const data = pending.slice(0, boundary).split("\n").find(line => line.startsWith("data: "));
      pending = pending.slice(boundary + 2);
      boundary = pending.indexOf("\n\n");
      if (data === undefined) continue;
      const panel = consume(DashboardStreamEnvelopeSchema.parse(JSON.parse(data.slice(6))));
      if (panel !== undefined) return panel;
    }
    return undefined;
  }
}
