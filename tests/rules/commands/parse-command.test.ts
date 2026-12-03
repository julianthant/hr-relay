import assert from "node:assert/strict";
import { it } from "vitest";
import { z } from "zod";
import { parseCommand, safeParseCommand } from "../../../src/rules/commands/parse-command.js";
import { NOW, UUID_1, UUID_2 } from "../../support/fixtures/phase1c-contract-fixtures.js";

const pauseRequest = {
  commandId: UUID_1,
  requestedAt: NOW,
  requestedBy: "local-operator",
  source: "dashboard",
  family: "run",
  type: "pause",
  target: { runId: UUID_2, expectedVersion: 1 },
};

it("parses a version-bound run command", () => {
  assert.deepEqual(parseCommand(pauseRequest), pauseRequest);
  assert.deepEqual(safeParseCommand(pauseRequest), { success: true, data: pauseRequest });
});

it("preserves the structured refusal for an unknown action", () => {
  const invalidRequest = { ...pauseRequest, type: "unsupported-action" };
  const result = safeParseCommand(invalidRequest);

  assert.equal(result.success, false);
  assert.ok(result.error instanceof z.ZodError);
  assert.deepEqual(result.error.issues.map(({ code, message }) => ({ code, message })), [
    { code: "invalid_union", message: "Invalid input" },
  ]);
  assert.throws(
    () => parseCommand(invalidRequest),
    (error) => error instanceof z.ZodError && error.message === result.error.message,
  );
});
