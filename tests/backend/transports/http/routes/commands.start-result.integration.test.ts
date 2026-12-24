import assert from "node:assert/strict";
import { afterEach, it } from "vitest";
import { RUN_ID } from "../../../../support/fixtures/phase1f-run-fixtures.js";
import { assertHttpFaultOnly, disposeHttpRouteHarness, faultAuthoritySnapshot, harness } from "../../../../support/helpers/backend/http-route-harness.js";

afterEach(disposeHttpRouteHarness);

it("answers a start lookup without writing and refuses a malformed command ID", async () => {
  const h = await harness();
  const before = faultAuthoritySnapshot(h);
  const absent = await h.app.request(`/api/v1/start-commands/${RUN_ID}`);
  assert.equal(absent.status, 200);
  assert.equal(await absent.text(), '{"state":"unavailable"}');
  assertHttpFaultOnly(h, before, 0);
  const malformed = await h.app.request("/api/v1/start-commands/malformed");
  assert.equal(malformed.status, 400);
  assert.match(await malformed.text(), /"code":"SCHEMA_INVALID".*commandId/u);
});
