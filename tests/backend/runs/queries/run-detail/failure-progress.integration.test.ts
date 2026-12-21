import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { afterAll, afterEach, it } from "vitest";
import { buildRunSection } from "../../../../../src/backend/runs/queries/run-detail.js";
import { authenticateDelegationGroup, currentDelegationManifests } from "../../../../../src/backend/storage/sqlite/delegation-authority.js";
import { createI9Driver } from "../../../../../src/backend/systems/i9/driver/interpreter.js";
import { operatorFailureSentence } from "../../../../../src/models/failures/error-catalog.js";
import { createRunTerminalEvidenceResult, terminalEvidenceResult } from "../../../../../src/models/run/result.js";
import { I9ReadSection2Signer } from "../../../../../src/models/systems/i9/read-section2-signer.js";
import { FailureRecordSchema } from "../../../../../src/models/trust/failure.js";
import { IsoInstantSchema, PositiveIntSchema } from "../../../../../src/rules/identity/ids.js";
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

const signerFailurePages = {
  I9_LOOKUP_FAILED: (input: { lastName: string; firstName: string }) =>
    fakeI9Page({ rows: [i9SearchRow({ ...input, i9Id: "" })] }),
  I9_LOOKUP_AMBIGUOUS: (input: { lastName: string; firstName: string }) =>
    fakeI9Page({ rows: [i9SearchRow(input), i9SearchRow({ ...input, profileId: "900003" })] }),
  I9_AUDIT_INCONCLUSIVE: (input: { lastName: string; firstName: string }) =>
    fakeI9Page({ rows: [i9SearchRow({ ...input, nextAction: "Purge" })] }),
  I9_SEARCH_INCOMPLETE_RECORD: (input: { lastName: string; firstName: string }) =>
    fakeI9Page({ rows: [i9SearchRow({ ...input, nextAction: "Complete Section 2" })] }),
} satisfies Record<(typeof I9ReadSection2Signer.errorCodes)[number], (input: { lastName: string; firstName: string }) => ReturnType<typeof fakeI9Page>>;

async function executeFailedSigner(createPage: (input: { lastName: string; firstName: string }) => ReturnType<typeof fakeI9Page>) {
  const h = await world.executionFixture(false, { selectedRow: true, readSigner: input =>
    createI9Driver(() => undefined, createPage(input).page).readSection2Signer(input) });
  const root = h.start(), parentId = root.envelope.runId, { database } = h, { authority } = database;
  const { signal } = new AbortController();
  await h.rawExecution.execute(root, signal);
  const settled = await h.rawExecution.execute(root, signal);
  assert.ok(settled.run?.lifecycle.state === "terminal" && settled.run.lifecycle.outcome === "failed");
  const [child] = authority.runs.listChildren(parentId);
  assert.ok(child?.lifecycle.state === "terminal" && child.lifecycle.outcome === "failed" && child.lifecycle.failureId);
  const childId = child.envelope.runId, settlement = authority.runResults.getInitialSettlement(childId);
  assert.ok(settlement);
  const retained = terminalEvidenceResult(settlement.result);
  assert.ok(retained?.kind === "failed-evidence");
  const deps = operatorRunDetail(h), { canonical } = deps;
  assert.ok(canonical);
  const parent = availableFailure(deps, parentId);
  return { h, database, authority, child, childId, parentId, settlement, retained, deps, canonical, parent, parentVersion: settled.run.version };
}

async function settledSignerFailure() {
  const result = await executeFailedSigner(signerFailurePages.I9_AUDIT_INCONCLUSIVE);
  assert.equal(result.parent.display?.observation, "The I-9 audit did not establish whether Section 2 was signed. No profile was created.");
  return result;
}

function assertUnverifiedSignerObservation(served: ReturnType<typeof availableFailure>, parent: ReturnType<typeof availableFailure>) {
  const summary = "The I-9 lookup did not establish a result for this hire. No profile was created.";
  assert.equal(parent.summary, summary);
  assert.deepEqual(served, { ...parent, display: {
    ...parent.display, observation: `${summary} The delegated I-9 lookup reason could not be verified.`,
  } });
}

it.each(I9ReadSection2Signer.errorCodes)("serves the authenticated %s signer reason on the Onboarding parent", async code => {
  const { authority, child, parent } = await executeFailedSigner(signerFailurePages[code]);
  assert.ok(child.lifecycle.state === "terminal" && child.lifecycle.outcome === "failed" && child.lifecycle.failureId);
  assert.equal(authority.failures.get(child.lifecycle.failureId)?.code, code);
  assert.equal(parent.display?.observation, `${operatorFailureSentence(code)} No profile was created.`);
});

it.each([
  { evidence: "later than the parent", patch: { delayMs: 1000 } },
  { evidence: "from an unrelated task", patch: { taskId: "ucpath/read-paypath-position" } },
  { evidence: "an unrelated failure code", patch: { code: "UNEXPECTED_PAGE_STATE" } },
] as const)("keeps the Onboarding parent failure when the signer child is $evidence", async ({ patch }) => {
  const { database, authority, child, parentId, deps, canonical, parent } = await settledSignerFailure();
  assert.ok(child.lifecycle.state === "terminal" && child.lifecycle.outcome === "failed" && child.lifecycle.failureId);
  const failed = authority.failures.get(child.lifecycle.failureId);
  assert.ok(failed);
  const parentRun = authority.runs.get(parentId);
  assert.ok(parentRun?.lifecycle.state === "terminal" && parentRun.lifecycle.outcome === "failed" && parentRun.lifecycle.failureId);
  const parentFailed = authority.failures.get(parentRun.lifecycle.failureId);
  assert.ok(parentFailed);
  const delayMs = "delayMs" in patch ? patch.delayMs : undefined;
  const observed = FailureRecordSchema.parse({
    ...failed,
    ...(delayMs === undefined
      ? patch
      : { occurredAt: IsoInstantSchema.parse(new Date(Date.parse(parentFailed.occurredAt) + delayMs).toISOString()) }),
  });
  const failures = { ...authority.failures, get: (id: string) =>
    id === failed.failureId ? observed : authority.failures.get(id) };
  assertUnverifiedSignerObservation(availableFailure({ ...deps, canonical: { ...canonical, database: {
    authority: { ...authority, failures }, withAuthorityReadSnapshot: database.withAuthorityReadSnapshot.bind(database),
  } } }, parentId), parent);
});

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
