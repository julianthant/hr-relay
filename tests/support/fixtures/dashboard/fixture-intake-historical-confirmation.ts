import { IntakeCommandResultWireSchema } from "../../../../src/models/dashboard/workbooks.js";
import { IntakeSessionWireSchema } from "../../../../src/models/intake/wire.js";
import type { IntakeCommandRequestSchema } from "../../../../src/rules/commands/commands.js";
import type { z } from "zod";
import { intakeSession } from "./run-dialog-story-fixtures.js";

export const UNCHANGED_INTAKE_CORRECTION = "10-4567";
export const LATER_INTAKE_CORRECTION = "10998801";
export const LATER_INTAKE_EXCLUSION = { sourceRow: 3, reason: "Duplicate export line" } as const;
const UPDATED_AT = "2026-08-03T17:10:00.000Z";

export function historicalIntakeSessions(accepted: boolean) {
  const original = intakeSession("validated");
  const before = accepted ? IntakeSessionWireSchema.parse({
    ...original,
    corrections: [{ sourceRow: 3, field: "emplId", correctedValue: UNCHANGED_INTAKE_CORRECTION, correctedAt: original.updatedAt }],
  }) : original;
  if (before.validation.state !== "validated") throw new Error("Historical Intake requires a validated fixture");
  const latest = IntakeSessionWireSchema.parse({
    ...before,
    expectedVersion: before.expectedVersion + 3,
    updatedAt: UPDATED_AT,
    validation: { ...before.validation, validatedAt: UPDATED_AT, readAt: UPDATED_AT },
    corrections: [...before.corrections, { sourceRow: 2, field: "emplId", correctedValue: LATER_INTAKE_CORRECTION, correctedAt: UPDATED_AT }],
  });
  return { before, latest };
}

export function historicalValidationSessions() {
  const { before, latest } = historicalIntakeSessions(false);
  const validation = before.validation;
  if (validation.state !== "validated") throw new Error("Historical Intake requires a validated fixture");
  return {
    initial: IntakeSessionWireSchema.parse({
      ...before, expectedVersion: before.expectedVersion - 1, state: "mapping", validation: { state: "none" }, reviewBinding: undefined,
    }),
    validated: IntakeSessionWireSchema.parse({
      ...before, validation: { ...validation, validatedAt: before.updatedAt, readAt: before.updatedAt },
    }),
    corrected: IntakeSessionWireSchema.parse({
      ...latest,
      expectedVersion: latest.expectedVersion + 1,
      state: "mapping",
      exclusions: [{ ...LATER_INTAKE_EXCLUSION, excludedAt: UPDATED_AT }],
      validation: { state: "none" },
      reviewBinding: undefined,
    }),
  };
}

export function historicalIntakeReceipt(request: z.input<typeof IntakeCommandRequestSchema>, accepted: boolean) {
  const receipt = IntakeCommandResultWireSchema.parse({
    state: "recorded",
    request,
    ...(accepted ? { appliedVersion: null, noOpVersion: request.target.expectedVersion + 2 }
      : { appliedVersion: request.target.expectedVersion + 2 }),
    result: {
      commandId: request.commandId,
      state: "applied",
      affectedTargets: [{ family: "intake", intakeSessionId: request.target.intakeSessionId }],
    },
  });
  if (receipt.state !== "recorded") throw new Error("Historical Intake requires a recorded receipt");
  return receipt;
}
