import assert from "node:assert/strict";
import { afterAll, afterEach, it } from "vitest";
import { buildRunSection } from "../../../../../src/backend/runs/queries/run-detail.js";
import { authenticateDelegationGroup, currentDelegationManifests } from "../../../../../src/backend/storage/sqlite/delegation-authority.js";
import { createI9Driver } from "../../../../../src/backend/systems/i9/driver/interpreter.js";
import { createRunTerminalEvidenceResult, terminalEvidenceResult } from "../../../../../src/models/run/result.js";
import { PositiveIntSchema } from "../../../../../src/rules/identity/ids.js";
import { createOnboardingRunWorld, operatorRunDetail } from "../../../../support/helpers/backend/onboarding-run-world.js";
import { fakeI9Page, i9SearchRow } from "../../../../support/helpers/browser/fake-i9-page.js";

const world = createOnboardingRunWorld();
afterAll(world.close);
afterEach(world.cleanup);

function availableFailure(deps: ReturnType<typeof operatorRunDetail>, runId: string) {
  const section = buildRunSection(deps, runId, "failure");
  assert.ok(section.section === "failure" && section.payload.state === "available");
  return section.payload.value;
}

it.each([
  { evidence: "missing", refusal: "delegation-child-terminal-evidence-unavailable" },
  { evidence: "from the wrong attempt", refusal: "delegation-child-terminal-evidence-mismatch" },
] as const)("keeps the Onboarding parent failure when signer terminal evidence is $evidence", async ({ evidence, refusal }) => {
  const h = await world.executionFixture(false, { selectedRow: true, readSigner: input =>
    createI9Driver(() => undefined, fakeI9Page({ rows: [i9SearchRow({ ...input, nextAction: "Purge" })] }).page).readSection2Signer(input) });
  const root = h.start(), parentId = root.envelope.runId, { database } = h, { authority } = database;
  const { signal } = new AbortController();
  await h.rawExecution.execute(root, signal);
  await h.rawExecution.execute(root, signal);
  const [child] = authority.runs.listChildren(parentId);
  assert.ok(child?.lifecycle.state === "terminal" && child.lifecycle.outcome === "failed");
  const childId = child.envelope.runId, settlement = authority.runResults.getInitialSettlement(childId);
  assert.ok(settlement);
  const retained = terminalEvidenceResult(settlement.result);
  assert.ok(retained?.kind === "failed-evidence");
  const attempt = PositiveIntSchema.parse(child.envelope.attempt + 1);
  const result = evidence === "missing" ? undefined : createRunTerminalEvidenceResult(
    { ...settlement.run, envelope: { ...settlement.run.envelope, attempt } },
    { ...retained, authorization: { ...retained.authorization, attempt } },
  );

  const deps = operatorRunDetail(h), { canonical } = deps;
  assert.ok(canonical);
  const parent = availableFailure(deps, parentId);
  assert.equal(parent.display?.observation, "The I-9 audit did not establish whether Section 2 was signed. No profile was created.");
  const observed = { ...authority, runResults: { ...authority.runResults,
    getInitialSettlement: (id: string) => {
      if (id !== childId) return authority.runResults.getInitialSettlement(id);
      return result === undefined ? undefined : { ...settlement, result };
    },
    get: (id: string) => id === childId ? result : authority.runResults.get(id),
  } };
  const groups: typeof authority.dependencies.groups = (id, selection) => id === parentId && selection !== "retained"
    ? currentDelegationManifests(observed, id).map(manifest => ({ manifest, group: authenticateDelegationGroup(observed, manifest) }))
    : authority.dependencies.groups(id, selection);
  assert.throws(() => database.withAuthorityReadSnapshot(() => groups(parentId)), { message: refusal });

  const served = availableFailure({ ...deps, canonical: { ...canonical, database: {
    authority: { ...observed, dependencies: { ...authority.dependencies, groups } },
    withAuthorityReadSnapshot: database.withAuthorityReadSnapshot.bind(database),
  } } }, parentId);
  const summary = "The I-9 lookup did not establish a result for this hire. No profile was created.";
  assert.deepEqual(served, { ...parent, summary, display: {
    ...parent.display, observation: `${summary} The delegated I-9 lookup reason could not be verified.`,
  } });
});
