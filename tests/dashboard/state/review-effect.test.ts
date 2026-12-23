import assert from "node:assert/strict";
import { it } from "vitest";
import { createDashboardClient } from "../../../src/dashboard/client/index.js";
import { verifyOcrReviewEffect } from "../../../src/dashboard/state/review-effect.js";
import { correctedOcrRecord } from "../../../src/dashboard/surfaces/run-detail/review/review-model.js";
import { parseCommand } from "../../../src/rules/commands/parse-command.js";
import { ocrReviewPageFixture } from "../../support/fixtures/dashboard/ocr-review.js";

it.each(["exact", "missing", "kind", "address2", "country"] as const)("checks a correction's %s address readback", async variant => {
  const page = ocrReviewPageFixture();
  assert.ok(page.ocr);
  const record = page.ocr.revision.records[0];
  const payload = correctedOcrRecord(page, record.recordId, { "contactAddress.kind": "explicit",
    "contactAddress.fields.address2": "Unit 2", "contactAddress.fields.country": "Canada" });
  const request = parseCommand({ commandId: "00000000-0000-4000-8000-000000000701", requestedAt: "2026-12-07T05:45:21.400Z",
    requestedBy: "local-operator", source: "dashboard", family: "ocr-review", type: "correct-ocr-record",
    target: { runId: page.runId, expectedRevision: 1 }, payload });
  const address = payload.contactAddress;
  assert.ok(address);
  Object.assign(record, payload);
  if (variant === "missing") delete record.contactAddress;
  else if (variant === "kind") record.contactAddress = { ...address, kind: "same-as-employee" };
  else if (variant !== "exact") record.contactAddress = { ...address, fields: { ...address.fields, [variant]: variant === "country" ? "United States" : "Unit 3" } };
  Object.assign(page.ocr.revision, { revision: 2, id: `${page.runId}#2`, origin: { kind: "command", commandId: request.commandId } });
  const client = createDashboardClient({ baseUrl: "http://fixture.test", fetchImpl: async input => Response.json(
    String(input).endsWith("/review") ? { section: "review", payload: page } : { state: "recorded", request,
      result: { state: "applied", commandId: request.commandId, affectedTargets: [{ family: "ocr-review", runId: page.runId }, { family: "run", runId: page.runId }] } }) });
  assert.equal((await verifyOcrReviewEffect(client, request)).state, variant === "exact" ? "matched" : "mismatch");
});
