import assert from "node:assert/strict";
import { it } from "vitest";
import { httpError } from "../../../src/dashboard/client/errors.js";

it("reads a reply outside the wire-error contract as an operator sentence, never the status text", () => {
  const error = httpError(500, "<html>boom</html>");
  assert.equal(error.message, "The dashboard could not read the server's reply.");
  assert.equal(error.status, 500);
  assert.equal(error.code, undefined);
  assert.equal(error.retryable, false);
});

it("keeps the server's own sentence and retry flag for a reply that carries the contract", () => {
  const error = httpError(409, { state: "error", code: "RUN_VERSION_CHANGED", message: "This run changed.", retryable: true });
  assert.deepEqual([error.message, error.code, error.retryable], ["This run changed.", "RUN_VERSION_CHANGED", true]);
});
