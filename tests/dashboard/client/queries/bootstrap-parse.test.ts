import assert from "node:assert/strict";
import { it } from "vitest";
import { BOOTSTRAP_WORKFLOWS_PER_TURN, parseBootstrapInChunks } from "../../../../src/dashboard/client/queries/bootstrap-parse.js";
import { DashboardClientError } from "../../../../src/dashboard/client/errors.js";
import { FrontendBootstrapWireSchema } from "../../../../src/models/dashboard/bootstrap.js";
import { createDashboardModelFixtures } from "../../../support/helpers/dashboard-model-fixtures.js";

const { WORKFLOW_PRIMITIVE, BOOTSTRAP } = createDashboardModelFixtures();
const COUNT = BOOTSTRAP_WORKFLOWS_PER_TURN * 2 + 1;

function bootstrapWith(mutate: (workflows: Record<string, unknown>[]) => void) {
  const workflows = Array.from({ length: COUNT }, (_, index) => ({ ...WORKFLOW_PRIMITIVE, id: `workflow-${index}` }));
  mutate(workflows);
  return { ...BOOTSTRAP, workflows };
}

it("returns what the synchronous schema returns and yields between chunks", async () => {
  const body = bootstrapWith(() => undefined);
  let turns = 0;
  const parsed = await parseBootstrapInChunks("GET /api/v1/bootstrap", body, async () => { turns += 1; });
  assert.deepEqual(parsed, FrontendBootstrapWireSchema.parse(body));
  assert.equal(turns, 2);
});

it("rejects a malformed workflow in the last chunk with its path", async () => {
  const body = bootstrapWith(workflows => { workflows[COUNT - 1] = { ...workflows[COUNT - 1], icon: "unknown-icon" }; });
  const failure = await parseBootstrapInChunks("GET /api/v1/bootstrap", body, async () => undefined).then(() => undefined, (error: unknown) => error);
  assert.ok(failure instanceof DashboardClientError);
  assert.equal(failure.kind, "schema");
  assert.match(failure.message, new RegExp(`"workflows",\\s*${COUNT - 1},\\s*"icon"`));
  assert.equal(FrontendBootstrapWireSchema.safeParse(body).success, false);
});

it("keeps the cross-workflow identity check", async () => {
  const body = bootstrapWith(workflows => { workflows[COUNT - 1] = { ...workflows[COUNT - 1], id: "workflow-0" }; });
  await assert.rejects(parseBootstrapInChunks("GET /api/v1/bootstrap", body, async () => undefined), /identities must be unique/);
});

it("rejects a malformed shell field", async () => {
  await assert.rejects(parseBootstrapInChunks("GET /api/v1/bootstrap", { ...BOOTSTRAP, extra: 1 }, async () => undefined), DashboardClientError);
});
