import { describe, expect, it } from "vitest";
import { DISPLAY_STATUS_LABELS, queueDisplayOf } from "../../../src/models/dashboard/status-vocabulary.js";
import { IsoInstantSchema, PositiveIntSchema, WriteIntentIdSchema } from "../../../src/rules/identity/ids.js";
import { deriveRunStatus } from "../../../src/rules/runs/run-status.js";

const at = IsoInstantSchema.parse("2026-10-01T12:00:00.000Z");

describe("deriveRunStatus", () => {
  it("serves a terminal interruption as Interrupted and a parked write as Write parked", () => {
    const interrupted = deriveRunStatus({
      lifecycle: { state: "terminal", outcome: "interrupted", endedAt: at },
    });
    const parked = deriveRunStatus({
      lifecycle: {
        state: "parked-write",
        writeIntentId: WriteIntentIdSchema.parse("30000000-0000-4000-8000-000000000099"),
        intentGeneration: PositiveIntSchema.parse(1),
        parkedAt: at,
        code: "unknown",
        message: "The save could not be confirmed.",
      },
    });
    expect(interrupted).toBe("interrupted");
    expect(parked).toBe("blocked");
    expect(DISPLAY_STATUS_LABELS[queueDisplayOf(interrupted)]).toBe("Interrupted");
    expect(DISPLAY_STATUS_LABELS[queueDisplayOf(parked)]).toBe("Write parked");
    expect(queueDisplayOf(interrupted)).toBe("interrupted");
  });
});
