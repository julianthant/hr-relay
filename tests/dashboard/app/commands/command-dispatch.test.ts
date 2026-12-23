import { composeCommandRequest, type CommandAction } from "../../../../src/dashboard/app/commands/command-dispatch.js";
import { type IdentityGateDetail } from "../../../../src/dashboard/surfaces/run-detail/identity/identity-ceremony.js";
import { RunDetailWireSchema } from "../../../../src/models/dashboard/run-detail.js";
import { CommandRequestSchema, DashboardCommandRequestSchema } from "../../../../src/rules/commands/commands.js";
import { createIdentityCeremonyFixtures, identityApprovalAction } from "../../../support/helpers/dashboard/identity-ceremony-fixtures.js";
import assert from "node:assert/strict";
import { describe, it } from "vitest";

const NOW = "2026-08-14T17:00:00.000Z";
const CHECKED = "10833507";
const NAME_SEARCH = "10203262";

const runId = (n: number): string =>
  `${String(n).repeat(8)}-${String(n).repeat(4)}-4${String(n).repeat(3)}-8${String(n).repeat(3)}-${String(n).repeat(12)}`;

const { ONE_CLICK, CHOOSE, NAME_MISMATCH, gateDetail } =
  createIdentityCeremonyFixtures(NOW, CHECKED, NAME_SEARCH, runId);

function commandAction(input: Record<string, unknown>): CommandAction {
  return {
    key: "k",
    label: "A command",
    intent: "neutral",
    placement: ["footer"],
    kind: "command",
    expectedVersion: 3,
    ...input,
  } as CommandAction;
}

const CONTEXT = { actorId: "local-operator", source: "run-detail" } as const;

it("composes only the exact served child retry at its current revision", () => {
  const action = RunDetailWireSchema.shape.childRetry.unwrap().parse({ key: "retry-child", label: "Retry", kind: "command", command: "retry",
    expectedVersion: 3, intent: "neutral", icon: "retry", placement: ["banner"] });
  assert.ok(action.kind === "command");
  const target = { runId: runId(1), expectedVersion: 3 };
  const composed = composeCommandRequest(action, target, { ...CONTEXT, childRetry: action });
  assert.ok(composed.state === "ready");
  const request = CommandRequestSchema.parse(composed.request);
  assert.equal(request.type, "retry"); assert.equal(request.family, "run");
  assert.deepEqual(request.target, target);
  assert.equal(composeCommandRequest(action, target, CONTEXT).state, "refused");
  assert.equal(composeCommandRequest(action, { ...target, expectedVersion: 4 }, { ...CONTEXT, childRetry: action }).state, "refused");
  assert.equal(composeCommandRequest(action, target, { ...CONTEXT, source: "queue", childRetry: action }).state, "refused");
  assert.equal(composeCommandRequest({ ...action, key: "other" }, target, { ...CONTEXT, childRetry: action }).state, "refused");
});

describe("composeCommandRequest — the run family", () => {
  for (const verb of ["retry", "pause", "resume", "cancel", "bump"] as const) {
    it(`composes a legal envelope for ${verb}`, () => {
      const composed = composeCommandRequest(
        commandAction({ command: verb }),
        { runId: runId(1), expectedVersion: 3 },
        CONTEXT,
      );
      if (verb === "retry") {
        assert.equal(composed.state, "refused");
        if (composed.state !== "refused") assert.fail("retry must require the source-bound Rerun review");
        assert.match(composed.reason, /Open Rerun to review steps and values/u);
        assert.equal("request" in composed, false);
        return;
      }
      assert.equal(composed.state, "ready");
      if (composed.state !== "ready") return;

      const parsed = CommandRequestSchema.parse(composed.request);
      assert.equal(parsed.family, "run");
      assert.equal(parsed.type, verb);
    });
  }

  it("REFUSES both park resolutions rather than double-routing them", () => {

    const composed = composeCommandRequest(
      commandAction({
        command: "resolve-write-absent",
        writeTarget: { writeIntentId: runId(7), intentGeneration: 1 },
      }),
      { runId: runId(1), expectedVersion: 3 },
      CONTEXT,
    );
    assert.equal(composed.state, "refused");
  });
});

function available(detail: IdentityGateDetail) {
  return { state: "available" as const, value: detail };
}

function gateSection() {
  return available(gateDetail(ONE_CLICK, { actions: [identityApprovalAction("Approve this person")] }));
}

const APPROVE = commandAction({ command: "resolve-gate", resolution: "approved" });
const REJECT = commandAction({ command: "resolve-gate", resolution: "rejected" });

describe("composeCommandRequest — the identity gate (ref write-safety §14.4)", () => {
  const GATE_CONTEXT = { ...CONTEXT, gateId: "identity-approval" } as const;

  it("composes an approval from the served refs only, and the dashboard union accepts it", () => {
    const section = gateSection();
    assert.equal(section.value.approvalShape, "one-click");
    const composed = composeCommandRequest(
      APPROVE,
      { runId: runId(1), expectedVersion: 3 },
      { ...GATE_CONTEXT, gate: section },
    );
    assert.equal(composed.state, "ready");
    if (composed.state !== "ready") return;
    const parsed = DashboardCommandRequestSchema.parse(composed.request);
    assert.equal(parsed.family, "gate");
    if (parsed.family !== "gate" || parsed.type !== "answer-identity-gate") return assert.fail("expected answer-identity-gate");
    assert.deepEqual(parsed.target, { runId: section.value.runId, gateId: "identity-approval", expectedVersion: 3 });
    assert.deepEqual(parsed.payload, { decision: "approved", gateRef: section.value.gateRef, optionRef: section.value.options[0]?.ref });
  });

  it("composes a served rejection as the decision and the gateRef alone", () => {
    const rejectAction = { ...REJECT, key: "resolve-gate-rejected" };
    const section = gateSection();
    const composed = composeCommandRequest(rejectAction, { runId: runId(1), expectedVersion: 3 }, { ...GATE_CONTEXT, gate: section });
    assert.equal(composed.state, "ready");
    if (composed.state !== "ready") return;
    const parsed = DashboardCommandRequestSchema.parse(composed.request);
    if (parsed.family !== "gate" || parsed.type !== "answer-identity-gate") throw new Error("a rejection is an identity-gate answer");
    assert.deepEqual(parsed.payload, { decision: "rejected", gateRef: section.value.gateRef });
  });

  it("REFUSES an answer when the run detail names no open gate", () => {
    const composed = composeCommandRequest(APPROVE, { runId: runId(1), expectedVersion: 3 }, { ...CONTEXT, gate: gateSection() });
    assert.equal(composed.state, "refused");
    assert.match(composed.state === "refused" ? composed.reason : "", /no open gate/);
  });

  it("REFUSES a served gate action with an unknown resolution", () => {
    const composed = composeCommandRequest(commandAction({ command: "resolve-gate" }), { runId: runId(1), expectedVersion: 3 }, { ...GATE_CONTEXT, gate: gateSection() });
    assert.equal(composed.state, "refused");
    assert.match(composed.state === "refused" ? composed.reason : "", /not an approval/);
  });

  it("REFUSES when the section is absent or unavailable, naming which", () => {
    const absent = composeCommandRequest(APPROVE, { runId: runId(1), expectedVersion: 3 }, GATE_CONTEXT);
    assert.equal(absent.state, "refused");
    assert.match(absent.state === "refused" ? absent.reason : "", /no identity-gate section/);

    const missing = composeCommandRequest(
      APPROVE,
      { runId: runId(1), expectedVersion: 3 },
      { ...GATE_CONTEXT, gate: { state: "missing", reason: "this build cannot describe the gate" } },
    );
    assert.equal(missing.state, "refused");
    assert.match(missing.state === "refused" ? missing.reason : "", /cannot describe the gate/);
  });
});

const CEREMONY_APPROVE: CommandAction = identityApprovalAction("Approve");

describe("composeCommandRequest — the ceremonies reach the identity-answer endpoint", () => {
  const GATE_CONTEXT = { ...CONTEXT, gateId: "identity-approval" } as const;

  it("composes a PICKED candidate from a name-mismatch review by the picked option's ref", () => {
    const detail = gateDetail(NAME_MISMATCH);
    const picked = detail.options[0];
    const composed = composeCommandRequest(
      CEREMONY_APPROVE,
      { runId: runId(1), expectedVersion: 3 },
      { ...GATE_CONTEXT, gate: available(detail), gateAnswer: { decision: "approved", optionRef: picked.ref } },
    );
    assert.equal(composed.state, "ready");
    if (composed.state !== "ready") return;
    const parsed = DashboardCommandRequestSchema.parse(composed.request);
    if (parsed.family !== "gate" || parsed.type !== "answer-identity-gate") return assert.fail("expected answer-identity-gate");
    assert.deepEqual(parsed.payload, { decision: "approved", gateRef: detail.gateRef, optionRef: picked.ref });
  });

  it("still composes the ONE ceremony whose answer is a served fact", () => {
    const composed = composeCommandRequest(
      CEREMONY_APPROVE,
      { runId: runId(1), expectedVersion: 3 },
      { ...GATE_CONTEXT, gate: available(gateDetail(ONE_CLICK)) },
    );
    assert.equal(composed.state, "ready");
  });

  it("REFUSES a pick when no operator answer was supplied", () => {
    const composed = composeCommandRequest(
      CEREMONY_APPROVE,
      { runId: runId(1), expectedVersion: 3 },
      { ...GATE_CONTEXT, gate: available(gateDetail(NAME_MISMATCH)) },
    );

    assert.equal(composed.state, "refused");
    assert.match(composed.state === "refused" ? composed.reason : "", /no operator answer was supplied/u);
  });

  it("REFUSES a ref the review never served, even with an answer supplied", () => {
    const composed = composeCommandRequest(
      CEREMONY_APPROVE,
      { runId: runId(1), expectedVersion: 3 },
      {
        ...GATE_CONTEXT,
        gate: available(gateDetail(NAME_MISMATCH)),
        gateAnswer: { decision: "approved", optionRef: "00000000-0000-4000-8000-0000000000ff" },
      },
    );
    assert.equal(composed.state, "refused");
  });

  it("REFUSES an unsupported ceremony outright — no payload, no send", () => {
    const forged = {
      ...gateDetail(CHOOSE),
      approvalShape: "biometric-scan",
    } as unknown as IdentityGateDetail;
    const composed = composeCommandRequest(
      CEREMONY_APPROVE,
      { runId: runId(1), expectedVersion: 3 },
      { ...GATE_CONTEXT, gate: available(forged), gateAnswer: { decision: "approved", optionRef: forged.options[0].ref } },
    );
    assert.equal(composed.state, "refused");
    assert.match(composed.state === "refused" ? composed.reason : "", /^This decision cannot be approved here\. Update Relay, then try again\.$/u);
  });
});
