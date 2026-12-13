import assert from "node:assert/strict";
import { it } from "vitest";
import { z } from "zod";
import { parseCrossDateSearchRouteQuery } from "../../../../../src/backend/transports/http/routes/search-schema.js";

const search = "http://localhost/api/v1/search?q=queue";

it("reports an inherited property name as an unknown search field", () => {
  assert.throws(() => parseCrossDateSearchRouteQuery(`${search}&toString=value`),
    error => error instanceof z.ZodError && error.issues[0]?.code === "unrecognized_keys");
});

it.each(["limit=2&limit=3", "version=1&version=2", "q=other", "limit=01"])(
  "rejects ambiguous or malformed search parameters %s", query => {
    assert.throws(() => parseCrossDateSearchRouteQuery(`${search}&${query}`), z.ZodError);
  },
);

it("parses the search page size separately from the version facet", () => {
  assert.deepEqual(parseCrossDateSearchRouteQuery(`${search}&limit=5&version=2`),
    { q: "queue", scope: "all", limit: 5, facets: { version: 2 } });
});
