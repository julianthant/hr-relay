import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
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

async function settledSignerFailure() {
  const h = await world.executionFixture(false, { selectedRow: true, readSigner: input =>
    createI9Driver(() => undefined, fakeI9Page({ rows: [i9SearchRow({ ...input, nextAction: "Purge" })] }).page).readSection2Signer(input) });
  const root = h.start(), parentId = root.envelope.runId, { database } = h, { authority } = database;
  const { signal } = new AbortController();
  await h.rawExecution.execute(root, signal);
  const settled = await h.rawExecution.execute(root, signal);
  assert.ok(settled.run?.lifecycle.state === "terminal" && settled.run.lifecycle.outcome === "failed");
  const [child] = authority.runs.listChildren(parentId);
  assert.ok(child?.lifecycle.state === "terminal" && child.lifecycle.outcome === "failed");
  const childId = child.envelope.runId, settlement = authority.runResults.getInitialSettlement(childId);
  assert.ok(settlement);
  const retained = terminalEvidenceResult(settlement.result);
  assert.ok(retained?.kind === "failed-evidence");
  const deps = operatorRunDetail(h), { canonical } = deps;
  assert.ok(canonical);
  const parent = availableFailure(deps, parentId);
  assert.equal(parent.display?.observation, "The I-9 audit did not establish whether Section 2 was signed. No profile was created.");
  return { h, database, authority, child, childId, parentId, settlement, retained, deps, canonical, parent, parentVersion: settled.run.version };
}

function assertUnverifiedSignerObservation(served: ReturnType<typeof availableFailure>, parent: ReturnType<typeof availableFailure>) {
  const summary = "The I-9 lookup did not establish a result for this hire. No profile was created.";
  assert.equal(parent.summary, summary);
  assert.deepEqual(served, { ...parent, display: {
    ...parent.display, observation: `${summary} The delegated I-9 lookup reason could not be verified.`,
  } });
}

it.each(["manifest", "dependency"] as const)("keeps the Onboarding parent failure when native membership lacks its %s", async missing => {
  const { h, database, authority, parentId, deps, parent } = await settledSignerFailure();
  const [manifest] = authority.delegationManifests.listByParentRun(parentId);
  const member = manifest?.children[0];
  assert.ok(manifest && member);
  const invocations = authority.lifecycleJournal.listCheckedDelegationInvocations(parentId);
  assert.equal(invocations.length, 1);

  using raw = new DatabaseSync(h.profilePath, { enableForeignKeyConstraints: false });
  const deleted = missing === "manifest"
    ? raw.prepare("DELETE FROM run_delegations WHERE id=?").run(manifest.manifestId)
    : raw.prepare("DELETE FROM delegation_dependencies WHERE id=?").run(member.dependencyId);
  assert.equal(deleted.changes, 1);
  assert.deepEqual(authority.lifecycleJournal.listCheckedDelegationInvocations(parentId), invocations);
  assert.throws(() => database.withAuthorityReadSnapshot(() => authority.dependencies.groups(parentId)),
    { message: "delegation-group-incomplete" });

  assertUnverifiedSignerObservation(availableFailure(deps, parentId), parent);
});

it("keeps the Onboarding parent failure when the delegated signer lookup group is missing", async () => {
  const { database, authority, parentId, deps, canonical, parent } = await settledSignerFailure();
  const groupCount = database.withAuthorityReadSnapshot(() => authority.dependencies.groups(parentId).length);
  assert.equal(groupCount, 1);
  const groups: typeof authority.dependencies.groups = (id, selection) =>
    id === parentId && selection !== "retained" ? [] : authority.dependencies.groups(id, selection);
  const served = availableFailure({ ...deps, canonical: { ...canonical, database: {
    authority: { ...authority, dependencies: { ...authority.dependencies, groups } },
    withAuthorityReadSnapshot: database.withAuthorityReadSnapshot.bind(database),
  } } }, parentId);
  assertUnverifiedSignerObservation(served, parent);
});

it.each([
  { evidence: "missing", refusal: "delegation-child-terminal-evidence-unavailable" },
  { evidence: "from the wrong attempt", refusal: "delegation-child-terminal-evidence-mismatch" },
] as const)("keeps the Onboarding parent failure when signer terminal evidence is $evidence", async ({ evidence, refusal }) => {
  const { database, authority, child, childId, parentId, settlement, retained, deps, canonical, parent } = await settledSignerFailure();
  const attempt = PositiveIntSchema.parse(child.envelope.attempt + 1);
  const result = evidence === "missing" ? undefined : createRunTerminalEvidenceResult(
    { ...settlement.run, envelope: { ...settlement.run.envelope, attempt } },
    { ...retained, authorization: { ...retained.authorization, attempt } },
  );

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
  assertUnverifiedSignerObservation(served, parent);
});

it("keeps the Onboarding parent failure when native signer settlement references a missing failure row", async () => {
  const { h, database, authority, childId, parentId, retained, deps, canonical, parent, parentVersion } = await settledSignerFailure();
  const { failureId } = retained.authorization;
  assert.equal(authority.failures.get(failureId)?.code, "I9_AUDIT_INCONCLUSIVE");
  assert.ok(parent.retry?.kind === "command");
  assert.equal(parent.retry.command, "retry");
  assert.equal(parent.retry.expectedVersion, parentVersion);
  assert.equal(availableFailure(deps, childId).retry, undefined);

  using raw = new DatabaseSync(h.profilePath, { enableForeignKeyConstraints: false });
  assert.equal(raw.prepare("DELETE FROM run_failures WHERE id=? AND run_id=?").run(failureId, childId).changes, 1);
  assert.ok(raw.prepare("SELECT 1 FROM run_results WHERE run_id=?").get(childId));
  assert.equal(authority.failures.get(failureId), undefined);
  assert.throws(() => database.withAuthorityReadSnapshot(() => authority.dependencies.groups(parentId)),
    { message: "terminal-failure-result-mismatch" });

  const failures = { ...authority.failures, get: (id: string) => {
    if (id === failureId) assert.fail("native settlement must refuse before the child observation reads its failure");
    return authority.failures.get(id);
  } };
  const served = availableFailure({ ...deps, canonical: { ...canonical, database: {
    authority: { ...authority, failures }, withAuthorityReadSnapshot: database.withAuthorityReadSnapshot.bind(database),
  } } }, parentId);
  assertUnverifiedSignerObservation(served, parent);
  assert.throws(() => availableFailure(deps, childId),
    { message: `run ${childId} terminalized failed against failure ${failureId}, which authority does not hold` });

  const unrelated = new Error("terminal-failure-result-mismatch");
  const dependencies = { ...authority.dependencies, groups: () => { throw unrelated; } };
  assert.throws(() => availableFailure({ ...deps, canonical: { ...canonical, database: {
    authority: { ...authority, dependencies }, withAuthorityReadSnapshot: database.withAuthorityReadSnapshot.bind(database),
  } } }, parentId), error => error === unrelated);
});
