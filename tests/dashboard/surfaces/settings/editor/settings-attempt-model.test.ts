import assert from "node:assert/strict";
import { it } from "vitest";
import type { CommandOutcome } from "../../../../../src/dashboard/app/commands/command-executor.js";
import { commandSaveState } from "../../../../../src/dashboard/surfaces/settings/editor/settings-attempt-model.js";
import { createErrorCatalogFailure, formatErrorCatalogFailure } from "../../../../../src/models/failures/error-catalog.js";
import { CommandResultSchema } from "../../../../../src/rules/commands/commands.js";

const COMMAND = "00000010-1111-4111-8111-111111111111";
const RUN = "00000001-1111-4111-8111-111111111111";
const feedback = formatErrorCatalogFailure(createErrorCatalogFailure("COMMAND_CONFLICT", {}));
const reply = CommandResultSchema.parse({ state: "applied", commandId: COMMAND, affectedTargets: [{ family: "run", runId: RUN }] });
const ended = (kind: "conflict" | "refused" | "failed"): CommandOutcome => ({ kind, commandId: COMMAND, reply, readback: {}, feedback });
const lost: CommandOutcome = { kind: "uncertain", commandId: COMMAND, cause: new Error("lost"), feedback };

it("reads every settled outcome as an end state, never as pending", () => {
  const states = [lost, ended("conflict"), ended("refused"), ended("failed"), undefined].map(outcome => commandSaveState(outcome).state);
  assert.deepEqual(states, ["unconfirmed", "conflict", "refused", "refused", "refused"]);
});
