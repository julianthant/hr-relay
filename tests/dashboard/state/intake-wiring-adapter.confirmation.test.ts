// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, it } from "vitest";
import { createDashboardClient } from "../../../src/dashboard/client/index.js";
import { DashboardClientProvider } from "../../../src/dashboard/state/client-context.js";
import { useIntakeWiringAdapter } from "../../../src/dashboard/state/intake-wiring-adapter.js";
import { FixtureCommandBinding } from "../../support/helpers/dashboard/command-binding.js";
import { createIntakeAuthority } from "../../support/fixtures/dashboard/fixture-intake-authority.js";
import { FIXTURE_INTAKE_MAPPING } from "../../support/fixtures/dashboard/fixture-intake.js";
import { IntakeSessionWireSchema } from "../../../src/models/intake/wire.js";
import { CommandResultSchema, IntakeCommandRequestSchema } from "../../../src/rules/commands/commands.js";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
let root: Root | undefined;
let authority: Awaited<ReturnType<typeof createIntakeAuthority>> | undefined;
let model: ReturnType<typeof useIntakeWiringAdapter>;
const applied: string[] = [];
const onApplied = (command: { type: string }) => { applied.push(command.type); };
afterEach(async () => {
  await act(async () => root?.unmount());
  root = undefined;
  document.body.replaceChildren();
  applied.length = 0;
  await authority?.close();
  authority = undefined;
});
function Harness({ client, sessionId }: { client: ReturnType<typeof createDashboardClient>; sessionId: string }) {
  model = useIntakeWiringAdapter(client, sessionId, onApplied);
  return null;
}
async function prepare() {
  const fixture = await createIntakeAuthority();
  authority = fixture;
  const uploaded = await fixture.upload();
  const id = uploaded.session.intakeSessionId;
  const url = `http://intake.test/api/v1/intake/${id}`;
  const read = async () => IntakeSessionWireSchema.parse(await (await fixture.app.request(url)).json());
  for (const [targetFieldId, column] of [["emplId", 0], ["effectiveDate", 1]] as const) {
    const before = await read();
    const reply = await fixture.post(fixture.request(before, "confirm-intake-mapping", {
      targetFieldId, sourceColumnId: before.columns[column].sourceColumnId, headerFingerprint: before.headerFingerprint,
    }));
    assert.equal(CommandResultSchema.parse(await reply.json()).state, "applied");
  }
  const before = await read();
  let refresh: Promise<Response> | undefined;
  let posts = 0;
  const client = createDashboardClient({ baseUrl: "http://intake.test", fetchImpl: async (target, init) => {
    if (init?.method === "POST") {
      posts++;
      assert.ok(typeof init.body === "string");
      const request = IntakeCommandRequestSchema.parse(JSON.parse(init.body));
      const edit = await fixture.post(fixture.request(before, "correct-intake-row", { sourceRow: 2, field: "emplId", correctedValue: "10456712" }));
      assert.equal(CommandResultSchema.parse(await edit.json()).state, "applied");
      const reply = await fixture.post(request);
      assert.equal(CommandResultSchema.parse(await reply.json()).state, "applied");
      throw new Error("Synthetic lost reply");
    }
    if (target === url && refresh !== undefined) {
      const held = refresh;
      refresh = undefined;
      return held;
    }
    return fixture.app.request(target);
  } });
  const host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root?.render(createElement(DashboardClientProvider, { client, children: createElement(FixtureCommandBinding, {
    actorId: "local-operator", nowIso: fixture.clock.now().toISOString(), children: createElement(Harness, { client, sessionId: id }),
  }) })));
  const served = model.session;
  assert.ok(served);
  await act(async () => model.issue(served, { type: "validate-intake" }, "validate"));
  assert.ok(model.recovery);
  const latest = await read();
  assert.equal(latest.expectedVersion, before.expectedVersion + 2);
  return { latest, posts: () => posts, holdRefresh: (held: Promise<Response>) => { refresh = held; } };
}

it.each(["failed", "stale", "newer"] as const)("keeps dispatch locked during a %s refresh and opens the stage only for a matching read", async state => {
  const fixture = await prepare();
  const held = Promise.withResolvers<Response>();
  fixture.holdRefresh(held.promise);
  await act(async () => model.reload());
  if (state === "failed") await act(async () => held.reject(new Error("Synthetic read failure")));
  await act(async () => model.recovery?.retry());
  assert.equal(model.recovery, null);
  assert.deepEqual(model.session, fixture.latest);
  assert.equal(model.busy, true);
  assert.equal(model.canDraftCorrection, false);
  await act(async () => model.issue(fixture.latest, { type: "validate-intake" }, "held"));
  assert.equal(model.resource.state === "loaded" && model.resource.stale, state !== "failed");
  assert.deepEqual(applied, []);
  const latest = state === "newer" ? IntakeSessionWireSchema.parse({ ...fixture.latest,
    expectedVersion: fixture.latest.expectedVersion + 1, state: "mapping", validation: { state: "none" },
    corrections: fixture.latest.corrections.map(row => ({ ...row, correctedValue: "10998801" })),
  }) : fixture.latest;
  if (state === "failed") await act(async () => model.reload());
  else await act(async () => held.resolve(Response.json(latest)));
  assert.equal(model.busy, false);
  assert.deepEqual(model.session, latest);
  const expected = state === "newer" ? [] : ["validate-intake"];
  assert.deepEqual(applied, expected);
  fixture.holdRefresh(Promise.resolve(Response.json(latest)));
  await act(async () => model.reload());
  assert.deepEqual(applied, expected);
  assert.equal(fixture.posts(), 1);
});

it.each(["reload", "refusal"] as const)("applies the command at the displayed revision and dismisses its confirmation on %s", async action => {
  const fixture = await prepare();
  await act(async () => model.recovery?.retry());
  assert.equal(model.recovery, null);
  assert.equal(model.confirmation, "applied");
  assert.deepEqual(model.session, fixture.latest);
  if (action === "reload") await act(async () => model.reload());
  else await act(async () => model.setProblem({ kind: "not-sent", message: "Synthetic pre-send refusal" }));
  assert.deepEqual({ confirmation: model.confirmation, applied }, { confirmation: null, applied: ["validate-intake"] });
  assert.equal(fixture.posts(), 1);
});

it("keeps the retained revision when a checked read disagrees and recovers on a matching refresh", async () => {
  const fixture = await prepare();
  await act(async () => model.reload());
  assert.deepEqual(model.session, fixture.latest);
  const inconsistent = IntakeSessionWireSchema.parse({ ...fixture.latest,
    corrections: fixture.latest.corrections.map(row => ({ ...row, correctedValue: "10998801" })),
  });
  fixture.holdRefresh(Promise.resolve(Response.json(inconsistent)));
  await act(async () => model.recovery?.retry());
  assert.equal(model.recovery, null);
  assert.equal(model.resource.state, "failed");
  assert.equal(model.busy, true);
  assert.deepEqual(model.session, fixture.latest);
  await act(async () => model.reload());
  assert.equal(model.busy, false);
  assert.deepEqual(model.session, fixture.latest);
  assert.deepEqual(applied, []);
  assert.equal(fixture.posts(), 1);
});

it("keeps editing locked when Retry repeats a revision contradicting a receipt-verified correction", async () => {
  const before = FIXTURE_INTAKE_MAPPING;
  const correction = { sourceRow: 2, field: "emplId", correctedValue: "10456712" };
  const command = { type: "correct-intake-row", payload: correction } as const;
  const correctedAt = "2026-08-03T17:10:00.000Z";
  const checked = IntakeSessionWireSchema.parse({ ...before, expectedVersion: before.expectedVersion + 1,
    updatedAt: correctedAt, corrections: [{ ...correction, correctedAt }] });
  const contradictory = IntakeSessionWireSchema.parse({ ...checked, corrections: before.corrections });
  let served = before;
  const posts: ReturnType<typeof IntakeCommandRequestSchema.parse>[] = [];
  const reads: string[] = [];
  const sessionUrl = `http://intake.test/api/v1/intake/${before.intakeSessionId}`;
  const client = createDashboardClient({ baseUrl: "http://intake.test", fetchImpl: async (url, init) => {
    if (init?.method === "POST") {
      assert.ok(typeof init.body === "string");
      posts.push(IntakeCommandRequestSchema.parse(JSON.parse(init.body)));
      throw new Error("Synthetic lost correction reply");
    }
    reads.push(url);
    if (url === sessionUrl) return Response.json(served);
    const [request] = posts;
    assert.ok(request);
    assert.equal(url, `${sessionUrl}/commands/${request.commandId}`);
    return Response.json({ state: "recorded", request, appliedVersion: checked.expectedVersion,
      result: { state: "applied", commandId: request.commandId, affectedTargets: [{ family: "intake", intakeSessionId: before.intakeSessionId }] } });
  } });
  const host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  const render = (visible: boolean) => act(async () => root?.render(createElement(DashboardClientProvider, { client,
    children: createElement(FixtureCommandBinding, { actorId: "local-operator",
      children: visible ? createElement(Harness, { client, sessionId: before.intakeSessionId }) : null }) })));
  await render(true);
  const initial = model.session;
  assert.ok(initial);
  await act(async () => model.issue(initial, command, "fix"));
  assert.ok(model.recovery);
  const [request] = posts;
  assert.ok(request?.type === "correct-intake-row");
  assert.deepEqual(request.target, { intakeSessionId: before.intakeSessionId, expectedVersion: before.expectedVersion });
  assert.deepEqual(request.payload, correction);
  await render(false);
  served = contradictory;
  await render(true);
  assert.deepEqual(model.session, contradictory);
  assert.equal(model.busy, true);

  served = checked;
  const recovery = model.recovery;
  assert.ok(recovery);
  await act(async () => recovery.retry());
  assert.equal(model.recovery, null);
  assert.equal(model.resource.state, "failed");
  assert.equal(model.busy, true);

  served = contradictory;
  await act(async () => model.reload());
  assert.deepEqual(reads, [sessionUrl, sessionUrl, `${sessionUrl}/commands/${request.commandId}`, sessionUrl, sessionUrl]);
  assert.equal(model.resource.state, "failed");
  assert.equal(model.busy, true);
  assert.equal(model.canDraftCorrection, false);
  assert.deepEqual(model.session, checked);
  const retained = model.session;
  assert.ok(retained);
  await act(async () => model.issue(retained, { type: "validate-intake" }, "held"));
  assert.equal(posts.length, 1);

  served = checked;
  await act(async () => model.reload());
  assert.equal(model.resource.state, "loaded");
  assert.equal(model.busy, false);
  assert.deepEqual(model.session, checked);
  assert.deepEqual(reads, [sessionUrl, sessionUrl, `${sessionUrl}/commands/${request.commandId}`, sessionUrl, sessionUrl, sessionUrl]);
  assert.equal(posts.length, 1);
});
