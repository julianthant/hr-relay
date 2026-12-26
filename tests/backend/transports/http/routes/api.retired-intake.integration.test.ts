import { afterAll, afterEach, it } from "vitest";
import { createProfileFixtureSet } from "../../../../support/helpers/admission-fixture.js";
import { disposeHttpRouteHarness, harness, json } from "../../../../support/helpers/backend/http-route-harness.js";

import assert from "node:assert/strict";

const profileFixtures = createProfileFixtureSet();
afterAll(() => profileFixtures.close());

afterEach(disposeHttpRouteHarness);

it("leaves session and command receipt addresses unmounted", async () => {
  const { app } = await harness({ profileFixture: profileFixtures.create });
  const id = "00000000-0000-4000-8000-000000000001";
  for (const path of [`/api/v1/intake/${id}`, `/api/v1/intake/${id}/commands/${id}`]) {
    const response = await app.request(path);
    assert.equal(response.status, 404);
    assert.equal((await json(response)).code, "ROUTE_NOT_FOUND");
  }
});

it.each([
  ["/api/v1/intake/files?workflow=fixture-graph&filename=roster.csv", "text/csv", "eid"],
  ["/api/v1/workbooks/library/intake", "application/json", "{}"],
])("does not mount the unused intake entry door %s", async (path, mediaType, body) => {
  const { app } = await harness({ profileFixture: profileFixtures.create });
  const response = await app.request(`http://localhost${path}`, {
    method: "POST", headers: { host: "localhost", origin: "http://localhost", "content-type": mediaType }, body,
  });
  assert.equal(response.status, 404);
  assert.equal((await json(response)).code, "ROUTE_NOT_FOUND");
});
