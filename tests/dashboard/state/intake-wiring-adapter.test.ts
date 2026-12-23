// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, it } from "vitest";
import { createDashboardClient } from "../../../src/dashboard/client/index.js";
import { DashboardClientProvider } from "../../../src/dashboard/state/client-context.js";
import { useIntakeWiringAdapter } from "../../../src/dashboard/state/intake-wiring-adapter.js";
import { FixtureCommandBinding } from "../../support/helpers/dashboard/command-binding.js";
import { FIXTURE_INTAKE_MANIFEST, FIXTURE_INTAKE_MAPPING, FIXTURE_INTAKE_VALIDATED } from "../../support/fixtures/dashboard/fixture-intake.js";
import { createIntakeAuthority } from "../../support/fixtures/dashboard/fixture-intake-authority.js";
import { intakeReadinessBlockers, rejectionReviewEligibility } from "../../../src/dashboard/surfaces/intake/intake-review-model.js";
import { IntakeSessionWireSchema, type IntakeSessionWire } from "../../../src/models/intake/wire.js";
import { IntakeCommandRequestSchema } from "../../../src/rules/commands/commands.js";
import type { IntakeCommand } from "../../../src/dashboard/surfaces/intake/intake-command-model.js";
import { INTAKE_FIXTURE_WORKFLOW_ID } from "../../support/fixtures/intake-workflow-fixture.js";
Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
let root: Root | undefined;
const authorities: Awaited<ReturnType<typeof createIntakeAuthority>>[] = [];
afterEach(async () => { await act(async () => root?.unmount()); root = undefined; document.body.replaceChildren(); for (const authority of authorities.splice(0)) await authority.close(); });
type Adapter = ReturnType<typeof useIntakeWiringAdapter>;
let model: Adapter;
const applied: string[] = [];
const onApplied = (command: { type: string }) => { applied.push(command.type); };
function Harness({ client, sessionId }: { client: ReturnType<typeof createDashboardClient>; sessionId: string }) {
  model = useIntakeWiringAdapter(client, sessionId, onApplied);
  return null;
}
async function mount(client: ReturnType<typeof createDashboardClient>, sessionId: string | undefined, requestKey = 0, nowIso?: string) {
  if (!root) { const host = document.createElement("div"); document.body.append(host); root = createRoot(host); applied.length = 0; }
  await act(async () => root?.render(createElement(DashboardClientProvider, { client, children: createElement(FixtureCommandBinding, { actorId: "local-operator", requestKey, nowIso,
    children: sessionId === undefined ? null : createElement(Harness, { client, sessionId }) }) })));
}
function session(): IntakeSessionWire { assert.equal(model.resource.state, "loaded"); if (model.resource.state !== "loaded") throw new Error("session not loaded"); return model.resource.session; }
async function issue(command: IntakeCommand) { const before = session(); await act(async () => model.issue(before, command, command.type)); }
function json(body: unknown) { return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } }); }

it("preserves served sheets, canonical fields, exclusions and exact review authority without projection copies", async () => {
  const wire = { ...FIXTURE_INTAKE_VALIDATED, sheets: ["Roster", "Notes"], sheet: "Roster" };
  const client = createDashboardClient({ baseUrl: "http://intake.test", fetchImpl: async () => json(wire) });
  await mount(client, wire.intakeSessionId);
  const served = session();
  assert.deepEqual(served.sheets, wire.sheets);
  assert.deepEqual(served.targets, wire.targets); assert.deepEqual(served.bindings, wire.bindings);
  for (const binding of served.bindings) assert.equal(served.targets.find(target => target.targetFieldId === binding.targetFieldId)?.canonicalFieldId, binding.canonicalFieldId);
  assert.deepEqual(served.validation, wire.validation);
  assert.equal(served.reviewBinding, wire.reviewBinding); assert.equal(served.reservedManifestId, wire.reservedManifestId);
  assert.deepEqual(intakeReadinessBlockers(served), intakeReadinessBlockers(wire));
  assert.deepEqual(rejectionReviewEligibility(served, undefined), rejectionReviewEligibility(wire, undefined));
  assert.equal(model.busy, false);
});
it("suppresses superseded reads and refuses commands using a displaced session object", async () => {
  let release!: (response: Response) => void;
  const posts: string[] = [];
  const client = createDashboardClient({ baseUrl: "http://intake.test", fetchImpl: async (url, init) => {
    if (init?.method === "POST") { posts.push(url); throw new Error("unexpected dispatch"); }
    if (url.endsWith(FIXTURE_INTAKE_MAPPING.intakeSessionId)) return new Promise(resolve => { release = resolve; });
    return json(FIXTURE_INTAKE_VALIDATED);
  } });
  await mount(client, FIXTURE_INTAKE_MAPPING.intakeSessionId); assert.equal(model.resource.state, "loading"); assert.equal(model.busy, true);
  await mount(client, FIXTURE_INTAKE_VALIDATED.intakeSessionId);
  await act(async () => release(json(FIXTURE_INTAKE_MAPPING)));
  assert.equal(session().intakeSessionId, FIXTURE_INTAKE_VALIDATED.intakeSessionId);
  await act(async () => model.issue(FIXTURE_INTAKE_MAPPING, { type: "validate-intake" }, "old"));
  assert.deepEqual(posts, []);
});
it("retains stale data during refresh, blocks writes and exposes failed refresh distinctly", async () => {
  let reads = 0, reject!: (cause: unknown) => void;
  const client = createDashboardClient({ baseUrl: "http://intake.test", fetchImpl: async () => {
    if (++reads === 1) return json(FIXTURE_INTAKE_MAPPING);
    return new Promise((_resolve, fail) => { reject = fail; });
  } });
  await mount(client, FIXTURE_INTAKE_MAPPING.intakeSessionId);
  const before = session();
  await mount(client, before.intakeSessionId, 1);
  assert.equal(session(), before); assert.equal(model.busy, true);
  assert.equal(model.resource.state === "loaded" && model.resource.stale, true);
  await act(async () => model.issue(before, { type: "validate-intake" }, "validate"));
  assert.equal(reads, 2);
  await act(async () => reject(new Error("read unavailable")));
  assert.equal(model.resource.state, "failed");
  if (model.resource.state !== "failed") throw new Error("refresh did not fail");
  assert.equal(model.resource.retained, before); assert.equal(model.busy, true);
});
it("blocks dispatch after a conflict until a current session read succeeds", async () => {
  const before = FIXTURE_INTAKE_VALIDATED;
  const latest = { ...before, expectedVersion: before.expectedVersion + 2 };
  const posts: ReturnType<typeof IntakeCommandRequestSchema.parse>[] = [];
  let reads = 0;
  const client = createDashboardClient({ baseUrl: "http://intake.test", fetchImpl: async (_url, init) => {
    if (init?.method === "POST") {
      assert.ok(typeof init.body === "string");
      const request = IntakeCommandRequestSchema.parse(JSON.parse(init.body));
      posts.push(request);
      return json({ state: "conflict", commandId: request.commandId, currentVersion: latest.expectedVersion, message: "Synthetic conflict." });
    }
    reads++;
    if (reads === 2) throw new Error("Synthetic read failure");
    if (reads === 3) return json({ ...FIXTURE_INTAKE_MAPPING, expectedVersion: latest.expectedVersion });
    return json(reads < 5 ? before : latest);
  } });
  await mount(client, before.intakeSessionId);
  await issue({ type: "validate-intake" });
  assert.equal(model.problem?.kind, "conflict");
  assert.equal(model.busy, true);
  const correction = { type: "correct-intake-row", payload: { sourceRow: 2, field: "emplId", correctedValue: "10456712" } } as const;
  await issue(correction);
  assert.equal(posts.length, 1);
  await act(async () => model.reload());
  assert.equal(model.resource.state, "failed");
  assert.equal(model.busy, true);
  await act(async () => model.issue(before, correction, "fix"));
  assert.equal(posts.length, 1);
  for (const failedRead of [3, 4]) {
    await act(async () => model.reload());
    assert.equal(reads, failedRead);
    assert.equal(model.resource.state, "failed");
    assert.deepEqual(model.session, before);
    assert.equal(model.busy, true);
    await act(async () => { if (model.session !== undefined) model.issue(model.session, correction, "fix"); });
    assert.equal(posts.length, 1);
  }
  await act(async () => model.reload());
  assert.equal(model.busy, false);
  assert.equal(session().expectedVersion, latest.expectedVersion);
  await issue(correction);
  assert.equal(posts.length, 2);
  assert.equal(posts[1].target.expectedVersion, latest.expectedVersion);
});
it("retains the superseded save's version floor after reload and reopen", async () => {
  const before = FIXTURE_INTAKE_MAPPING;
  const latest = { ...before, expectedVersion: before.expectedVersion + 2 };
  const command = { type: "validate-intake" } as const;
  const reads: string[] = [];
  let posts = 0;
  const client = createDashboardClient({ baseUrl: "http://intake.test", fetchImpl: async (url, init) => {
    if (init?.method !== "POST") {
      reads.push(url);
      return json(reads.length % 2 === 0 ? latest : before);
    }
    posts++;
    assert.ok(typeof init.body === "string");
    const { commandId } = IntakeCommandRequestSchema.parse(JSON.parse(init.body));
    return json({ state: "applied", commandId,
      affectedTargets: [{ family: "intake", intakeSessionId: before.intakeSessionId }] });
  } });
  await mount(client, before.intakeSessionId);
  await issue(command);
  assert.equal(model.problem?.kind === "conflict" && model.problem.applied, true);
  assert.deepEqual({ recovery: model.recovery, busy: model.busy }, { recovery: null, busy: true });
  assert.equal(reads.length, 2);
  for (const read of [async () => act(async () => model.reload()), async () => mount(client, before.intakeSessionId)]) {
    await read();
    assert.ok(model.resource.state === "failed", "accepted read below superseded save's version floor");
    assert.match(String(model.resource.cause),
      new RegExp(`version ${before.expectedVersion}, below recorded version ${latest.expectedVersion}`, "u"));
    assert.equal(model.busy, true);
    await act(async () => model.issue(model.session ?? before, command, "held"));
    await act(async () => model.reload());
    assert.equal(session().expectedVersion, latest.expectedVersion);
    assert.equal(model.busy, false);
    await mount(client, undefined);
  }
  assert.deepEqual(reads, Array<string>(6).fill(`http://intake.test/api/v1/intake/${before.intakeSessionId}`));
  assert.equal(posts, 1);
});

it("holds a recovered comparison conflict across a displaced reload and stale reads of the original session", async () => {
  const before = FIXTURE_INTAKE_MAPPING;
  const other = { ...FIXTURE_INTAKE_VALIDATED, expectedVersion: 1 };
  const minimum = before.expectedVersion + 1;
  const posts: ReturnType<typeof IntakeCommandRequestSchema.parse>[] = [];
  const reads: string[] = [];
  let originalReads = 0;
  let receiptReads = 0;
  let finishReload!: (response: Response) => void;
  const client = createDashboardClient({ baseUrl: "http://intake.test", fetchImpl: async (url, init) => {
    if (init?.method === "POST") {
      assert.ok(typeof init.body === "string");
      posts.push(IntakeCommandRequestSchema.parse(JSON.parse(init.body)));
      throw new Error("Synthetic lost reply");
    }
    reads.push(url);
    if (url.includes("/commands/")) {
      if (++receiptReads === 1) return json({ state: "unavailable" });
      const [request] = posts;
      assert.ok(request);
      return json({ state: "recorded", request, appliedVersion: null,
        result: { state: "conflict", commandId: request.commandId, currentVersion: minimum, message: "Synthetic conflict." } });
    }
    if (url.endsWith(other.intakeSessionId)) return json(other);
    originalReads++;
    if (originalReads === 2) return new Promise(resolve => { finishReload = resolve; });
    return json(originalReads < 4 ? before : { ...before, expectedVersion: minimum + 1 });
  } });
  const comparisonManifestId = FIXTURE_INTAKE_MANIFEST.intakeManifestId;
  assert.ok(comparisonManifestId);
  const compare = { type: "inspect-intake", payload: { comparisonManifestId } } as const;
  await mount(client, before.intakeSessionId);
  await issue(compare);
  const recovery = model.recovery;
  assert.ok(recovery);
  assert.equal(model.busy, true);
  await act(async () => recovery.retry());
  const retry = model.recovery;
  assert.ok(retry);
  assert.equal(model.busy, true);
  await issue(compare);
  assert.equal(posts.length, 1);
  await act(async () => retry.retry());
  assert.equal(model.recovery, null);
  assert.equal(model.problem?.kind === "conflict" && model.problem.currentVersion, minimum);
  assert.equal(model.busy, true);
  await act(async () => model.reload());
  assert.equal(model.reloading, true);
  await mount(client, undefined);
  await mount(client, other.intakeSessionId);
  assert.deepEqual([session(), model.recovery, model.problem, model.draftOnly], [other, null, null, false]);
  assert.equal(model.busy, false);
  await act(async () => finishReload(json({ ...before, expectedVersion: minimum })));
  assert.equal(session().intakeSessionId, other.intakeSessionId);
  await mount(client, undefined);
  await mount(client, before.intakeSessionId);
  assert.equal(model.resource.state, "failed");
  assert.equal(model.busy, true);
  await act(async () => model.issue(before, compare, "comparison"));
  await act(async () => model.reload());
  assert.equal(session().expectedVersion, minimum + 1);
  assert.equal(model.busy, false);
  const sessionUrl = reads[0];
  const receiptUrl = `${sessionUrl}/commands/${posts[0]?.commandId}`;
  assert.deepEqual(reads, [sessionUrl, receiptUrl, receiptUrl, sessionUrl,
    `http://intake.test/api/v1/intake/${other.intakeSessionId}`, sessionUrl, sessionUrl]);
  assert.equal(posts.length, 1);
  assert.deepEqual(applied, []);
});

async function reopenDuringCheck(checkOnNewDay = false, holdDayRead = false) {
  const before = FIXTURE_INTAKE_MAPPING;
  const binding = before.bindings[0];
  assert.ok(binding);
  const correction = { sourceRow: 2, field: binding.targetFieldId, correctedValue: "10456712" };
  const command = { type: "correct-intake-row", payload: correction } as const;
  const checkedAt = "2026-08-03T17:10:00.000Z";
  const reopenedAt = "2026-08-03T17:11:00.000Z";
  const checked = IntakeSessionWireSchema.parse({ ...before, expectedVersion: before.expectedVersion + 1,
    updatedAt: checkedAt, corrections: [{ ...correction, correctedAt: checkedAt }] });
  const reopened = IntakeSessionWireSchema.parse({ ...checked, expectedVersion: checked.expectedVersion + 1, updatedAt: reopenedAt,
    corrections: [{ ...correction, correctedValue: "10998801", correctedAt: reopenedAt }] });
  const check = Promise.withResolvers<Response>();
  const reopen = Promise.withResolvers<IntakeSessionWire>();
  const reads: string[] = [];
  const posts: ReturnType<typeof IntakeCommandRequestSchema.parse>[] = [];
  const sessionUrl = `http://intake.test/api/v1/intake/${before.intakeSessionId}`;
  const checkRead = checkOnNewDay ? 4 : 3;
  const client = createDashboardClient({ baseUrl: "http://intake.test", fetchImpl: async (url, init) => {
    if (init?.method === "POST") {
      assert.ok(typeof init.body === "string");
      posts.push(IntakeCommandRequestSchema.parse(JSON.parse(init.body)));
      throw new Error("Synthetic delivery loss");
    }
    reads.push(url);
    if (url.includes("/commands/")) {
      const request = posts[0];
      assert.ok(request);
      return json({ state: "recorded", request, appliedVersion: checked.expectedVersion,
        result: { state: "applied", commandId: request.commandId, affectedTargets: [{ family: "intake", intakeSessionId: before.intakeSessionId }] } });
    }
    if (reads.length === checkRead) return check.promise;
    if (reads.length === checkRead + 1 || (holdDayRead && reads.length === checkRead + 2)) return json(await reopen.promise);
    return json(before);
  } });
  await mount(client, before.intakeSessionId);
  await issue(command);
  const day = Number(checkOnNewDay);
  if (checkOnNewDay) await mount(client, before.intakeSessionId, day);
  const recovery = model.recovery;
  assert.ok(recovery);
  await act(async () => recovery.retry());
  await mount(client, undefined, day);
  await mount(client, before.intakeSessionId, day);
  assert.equal(model.busy, true);
  assert.equal(model.recovery?.waiting, true);
  const receiptUrl = `${sessionUrl}/commands/${posts[0]?.commandId}`;
  const expectedReads = [...(checkOnNewDay ? [sessionUrl] : []), sessionUrl, receiptUrl, sessionUrl, sessionUrl];
  assert.deepEqual(reads, expectedReads);
  return { client, command, checked, reopened, reads, posts, expectedReads,
    settleCheck: () => act(async () => check.resolve(json(checked))),
    settleReopen: (wire = reopened) => act(async () => reopen.resolve(wire)),
    failReopen: (cause: Error) => act(async () => reopen.reject(cause)) };
}
async function settleFirstReopen(checkOnNewDay: boolean, checkFirst: boolean, scenario: "control" | "regression") {
  const race = await reopenDuringCheck(checkOnNewDay);
  const { command, checked, reopened, settleCheck, settleReopen } = race;
  await (checkFirst ? settleCheck() : settleReopen());
  const reopenFirstControl = !checkFirst && scenario === "control";
  if (!reopenFirstControl) assert.equal(model.recovery === null, checkFirst);
  assert.equal(model.busy, true);
  if (reopenFirstControl) await issue(command);
  else await act(async () => model.issue(model.session ?? checked, command, "held"));
  await (checkFirst ? settleReopen() : settleCheck());
  if (scenario === "regression") assert.equal(model.recovery, null);
  assert.equal(model.busy, false);
  const { corrections, expectedVersion } = session();
  assert.deepEqual({ corrections, expectedVersion }, { corrections: reopened.corrections, expectedVersion: reopened.expectedVersion });
  return race;
}
function assertReopenRequests({ reads, posts }: Awaited<ReturnType<typeof reopenDuringCheck>>, expectedReads: readonly (string | undefined)[]) {
  assert.deepEqual({ reads, postCount: posts.length, applied }, { reads: expectedReads, postCount: 1, applied: [] });
}
it.each([false, true])("waits for the newer reopen after Check settles first (new day before Check: %s)", async checkOnNewDay => {
  const race = await settleFirstReopen(checkOnNewDay, true, "control");
  assertReopenRequests(race, race.expectedReads);
});
it("keeps the newer reopen when it settles before Check", async () => {
  const race = await settleFirstReopen(false, false, "control");
  assertReopenRequests(race, race.expectedReads);
});
it.each([[false, true], [true, true], [false, false]] as const)(
  "retains the newer reopen through another close (new day: %s, Check first: %s)", async (checkOnNewDay, checkFirst) => {
    const race = await settleFirstReopen(checkOnNewDay, checkFirst, "regression");
    const { client, command, checked, reopened, expectedReads } = race;
    const day = Number(checkOnNewDay);
    await mount(client, undefined, day);
    await mount(client, reopened.intakeSessionId, day);
    assert.equal(model.resource.state, "failed");
    assert.equal(model.busy, true);
    assert.deepEqual(model.session, reopened);
    await act(async () => model.issue(model.session ?? checked, command, "held"));
    assertReopenRequests(race, [...expectedReads, expectedReads.at(-1)]);
  });

it.each([["failed", true], ["failed", false], ["wrong session", true], ["wrong session", false]])("holds editing when the reopen read is %s (Check first: %s)", async (failure, checkFirst) => {
  const race = await reopenDuringCheck();
  const { command, checked, settleCheck, settleReopen, failReopen } = race;
  if (checkFirst) await settleCheck();
  if (failure === "failed") await failReopen(new Error("Synthetic reopen failure"));
  else await settleReopen(FIXTURE_INTAKE_VALIDATED);
  if (!checkFirst) await settleCheck();
  assert.deepEqual({ recovery: model.recovery, state: model.resource.state, busy: model.busy },
    { recovery: null, state: "failed", busy: true });
  await act(async () => model.issue(model.session ?? checked, command, "held"));
  assertReopenRequests(race, race.expectedReads);
});
async function assertEditingHeldAfterDayChange(holdDayRead: boolean) {
  const { client, command, checked, reopened, reads, expectedReads, posts, settleCheck, settleReopen } = await reopenDuringCheck(false, holdDayRead);
  await mount(client, checked.intakeSessionId, 1);
  if (!holdDayRead) await settleReopen();
  await settleCheck();
  assert.equal(model.recovery?.waiting, false);
  assert.equal(session().expectedVersion, checked.expectedVersion - 1);
  assert.equal(model.busy, true);
  await issue(command);
  if (holdDayRead) await settleReopen();
  assert.deepEqual(session(), holdDayRead ? reopened : FIXTURE_INTAKE_MAPPING);
  assert.equal(model.busy, true);
  assert.deepEqual(reads, [...expectedReads, expectedReads.at(-1)]);
  assert.deepEqual({ postCount: posts.length, applied }, { postCount: 1, applied: [] });
}
it("keeps editing held when the day scope changes during the reopen and Check", () => assertEditingHeldAfterDayChange(false));
it("keeps editing held after the pending new-day read resolves during Check recovery", () => assertEditingHeldAfterDayChange(true));
it("uses real intake mapping validation, keeps excluded rows and admits only the exact reviewed enqueue", async () => {
  const authority = await createIntakeAuthority(); authorities.push(authority);
  const uploaded = await authority.intake.upload({ workflow: INTAKE_FIXTURE_WORKFLOW_ID, fileName: "synthetic.csv", mediaType: "text/csv",
    bytes: Uint8Array.from(new TextEncoder().encode("Employee ID#,Effective Date,Dept\n10456712,07/01/2026,Housing\n10-4567,07/01/2026,Housing\n10998801,07/01/2026,Student Affairs\n")) });
  assert.notEqual(uploaded.state, "refused"); if (uploaded.state === "refused") throw new Error(uploaded.message);
  const sent: unknown[] = [];
  const client = createDashboardClient({ baseUrl: "http://intake.test", fetchImpl: async (url, init) => {
    if (init?.method === "POST") { assert.ok(typeof init.body === "string"); const body: unknown = JSON.parse(init.body); sent.push(body); return authority.post(body); }
    return authority.app.request(url);
  } });
  await mount(client, uploaded.session.intakeSessionId, 0, authority.clock.now().toISOString());
  await issue({ type: "confirm-intake-mapping", payload: { targetFieldId: "missing", sourceColumnId: session().columns[0].sourceColumnId, headerFingerprint: session().headerFingerprint ?? "" } });
  assert.equal(model.problem?.kind, "rejected"); assert.equal(session().expectedVersion, 1);
  for (const [targetFieldId, column] of [["emplId", 0], ["effectiveDate", 1]] as const) await issue({ type: "confirm-intake-mapping", payload: { targetFieldId, sourceColumnId: session().columns[column].sourceColumnId, headerFingerprint: session().headerFingerprint ?? "" } });
  const mapped = session();
  const binding = mapped.bindings[0]; assert.ok(binding);
  await issue({ type: "confirm-intake-mapping", payload: { targetFieldId: binding.targetFieldId, sourceColumnId: binding.sourceColumnId, headerFingerprint: mapped.headerFingerprint ?? "" } });
  assert.equal(session().expectedVersion, mapped.expectedVersion);
  assert.equal(session().bindings.filter(entry => entry.targetFieldId === binding.targetFieldId).length, 1);
  await issue({ type: "validate-intake" });
  let reviewed = session(); assert.equal(reviewed.validation.state, "validated");
  assert.ok(intakeReadinessBlockers(reviewed).some(text => text === "1 rejected row to fix or exclude"));
  await issue({ type: "exclude-intake-row", payload: { sourceRow: 2, reason: "Reviewed invalid source value" } });
  await issue({ type: "validate-intake" });
  reviewed = session(); assert.equal(reviewed.validation.state, "validated");
  if (reviewed.validation.state !== "validated") throw new Error("validation missing");
  assert.deepEqual(reviewed.validation.excluded, [2]); assert.equal(reviewed.validation.validRows, 2);
  assert.equal(reviewed.rowCount, 3); assert.deepEqual(intakeReadinessBlockers(reviewed), []);
  assert.ok(reviewed.reviewBinding);
  await issue({ type: "enqueue-intake-manifest", payload: { dryRun: false, reviewBinding: "f".repeat(64) } });
  assert.equal(model.problem?.kind, "rejected"); assert.equal(authority.database.authority.runSessions.list().length, 0);
  await issue({ type: "enqueue-intake-manifest", payload: { dryRun: false, reviewBinding: reviewed.reviewBinding } });
  assert.equal(model.problem, null);
  const terminal = session(); assert.equal(terminal.state, "enqueued");
  assert.equal(terminal.intakeManifestId, reviewed.reservedManifestId); assert.equal(terminal.manifest?.manifestId, reviewed.reservedManifestId);
  assert.equal(terminal.manifest?.validRows.length, 2); assert.equal(terminal.manifest?.totals.excluded, 1);
  assert.equal(authority.database.authority.runSessions.list().length, 1);
  assert.ok(applied.includes("enqueue-intake-manifest")); assert.ok(sent.length > 0);
});
