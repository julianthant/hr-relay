// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act } from "react";
import { afterEach, it } from "vitest";
import { createDashboardClient } from "../../../../src/dashboard/client/index.js";
import { verifyIntakeCommand, type IntakeCommand, type IntakeRequest, type useIntakeCommands } from "../../../../src/dashboard/surfaces/intake/intake-command-model.js";
import { IntakeCommandResultWireSchema, type IntakeCommandResultWire } from "../../../../src/models/dashboard/workbooks.js";
import type { IntakeSessionWire } from "../../../../src/models/intake/wire.js";
import { CommandResultSchema, IntakeCommandRequestSchema } from "../../../../src/rules/commands/commands.js";
import { CommandIdSchema } from "../../../../src/rules/identity/ids.js";
import { createIntakeAuthority } from "../../../support/fixtures/dashboard/fixture-intake-authority.js";
import { capturedExecutor, FIXTURE_ZONE, mount, unmountRoot } from "../../../support/helpers/dashboard/intake-command-harness.js";
import { id } from "./command-executor.harness.js";

type Authority = Awaited<ReturnType<typeof createIntakeAuthority>>;
type IntakeReceipt = Extract<IntakeCommandResultWire, { state: "recorded" }>;

afterEach(unmountRoot);

async function advance(authority: Authority, request: unknown, before: IntakeSessionWire) {
  const response = await authority.post(request);
  assert.equal(CommandResultSchema.parse(await response.json()).state, "applied");
  return authority.intake.read(before.intakeSessionId);
}

function bind(authority: Authority, before: IntakeSessionWire, targetFieldId: string, column: number) {
  const request = authority.request(before, "confirm-intake-mapping", {
    targetFieldId, sourceColumnId: before.columns[column].sourceColumnId, headerFingerprint: before.headerFingerprint,
  });
  return advance(authority, request, before);
}

async function clientAttempt(authority: Authority, before: IntakeSessionWire) {
  const calls: string[] = [];
  const sessionPath = `/api/v1/intake/${before.intakeSessionId}`;
  let failReadback = true, loseReply = false, substitutedReads = 0;
  let submitted: IntakeRequest | undefined;
  let substitute: ((record: IntakeReceipt) => unknown) | undefined;
  const client = createDashboardClient({ baseUrl: "http://intake.test", fetchImpl: async (url, init) => {
    const path = new URL(url).pathname;
    calls.push(path);
    if (path === "/api/v1/commands") {
      assert.ok(init?.method === "POST" && typeof init.body === "string");
      const body: unknown = JSON.parse(init.body);
      submitted = IntakeCommandRequestSchema.parse(body);
      const response = await authority.post(body);
      if (loseReply) throw new Error("synthetic lost reply");
      return response;
    }
    assert.ok(init?.method === undefined || init.method === "GET");
    if (path === sessionPath && failReadback) throw new Error("synthetic readback failure");
    const response = await authority.app.request(url);
    if (!path.startsWith(`${sessionPath}/commands/`) || substitute === undefined) return response;
    const record = IntakeCommandResultWireSchema.parse(await response.json());
    assert.ok(record.state === "recorded");
    assert.ok(submitted);
    assert.deepEqual(record.request, { ...submitted, requestedAt: record.request.requestedAt });
    const substituted = IntakeCommandResultWireSchema.parse(substitute(record));
    substitutedReads++;
    return Response.json(substituted);
  } });
  let model!: ReturnType<typeof useIntakeCommands>;
  await mount(client, value => { model = value; }, () => undefined, { sessionId: before.intakeSessionId });
  const executor = capturedExecutor();
  assert.ok(executor);
  const currentAttempt = () => {
    const attempt = executor.retainedAttempts().find(entry => entry.scope.client === client);
    assert.ok(attempt);
    return attempt;
  };
  const settle = async (action: () => void) => {
    await act(async () => {
      action();
      const attempt = currentAttempt();
      assert.equal(attempt.state, "pending");
      await executor.whenSettled(attempt.request.commandId);
    });
    const outcome = currentAttempt().outcome;
    assert.ok(outcome);
    return outcome;
  };
  return { executor, calls, sessionPath,
    get receiptPath() { return `${sessionPath}/commands/${currentAttempt().request.commandId}`; },
    async issue(input: IntakeCommand) {
      const outcome = await settle(() => model.issue(before, input, input.type));
      const command = IntakeCommandRequestSchema.parse(currentAttempt().request);
      assert.deepEqual(submitted, command);
      return { command, outcome };
    },
    substitutedReads: () => substitutedReads,
    check: () => settle(() => {
      assert.ok(model.recovery && !model.recovery.waiting);
      model.recovery.retry();
    }),
    executeAgain: (command: IntakeRequest) => executor.execute(command, {
      scope: currentAttempt().scope,
      readback: (sent, reply) => {
        assert.ok(sent.family === "intake" && !("outcome" in reply));
        return verifyIntakeCommand(client, { before, zone: FIXTURE_ZONE }, sent, reply);
      },
    }),
    serve(transform?: typeof substitute) { substitute = transform; },
    allowReadback() { failReadback = false; },
    loseReply() { loseReply = true; } };
}

it("keeps an applied correction through inconclusive Checks and a contradictory refusal", async () => {
  const authority = await createIntakeAuthority();
  try {
    const before = await bind(authority, (await authority.upload()).session, "emplId", 0);
    const h = await clientAttempt(authority, before);
    const { command, outcome: applied } = await h.issue({ type: "correct-intake-row", payload: {
      sourceRow: 2, field: "emplId", correctedValue: "10456712",
    } });
    assert.ok(command.type === "correct-intake-row");
    assert.equal(applied.kind, "uncertain");
    assert.equal(applied.reply && "state" in applied.reply && applied.reply.state, "applied");
    const generation = authority.database.getMeta().authorityGeneration;
    const refuse = (record: IntakeReceipt) => ({ ...record, appliedVersion: null, result: {
      state: "rejected", commandId: command.commandId, code: "invalid-state", message: "Synthetic refusal",
    } });
    h.serve(refuse);
    assert.equal((await h.check()).kind, "uncertain");
    assert.equal(h.substitutedReads(), 1);
    h.serve(() => ({ state: "unavailable" }));
    assert.equal((await h.check()).kind, "uncertain");
    assert.equal(h.executor.retainedAttempts()[0].outcome?.reply, applied.reply);
    h.allowReadback();
    h.serve(record => ({ ...record, appliedVersion: before.expectedVersion + 2 }));
    assert.equal((await h.check()).kind, "uncertain");
    assert.equal(h.executor.retainedAttempts()[0].outcome?.reply, applied.reply);
    h.serve(refuse);
    assert.equal((await h.check()).kind, "uncertain");
    assert.equal(h.substitutedReads(), 4);
    assert.equal(h.executor.retainedAttempts()[0].outcome?.reply, applied.reply);
    const blocked = await h.executeAgain({ ...command, commandId: CommandIdSchema.parse(id(100)) });
    assert.equal(blocked.kind === "refused" && blocked.reason, "locked");
    h.serve();
    assert.equal((await h.check()).kind, "confirmed");
    assert.deepEqual(h.calls, ["/api/v1/commands", h.sessionPath, h.receiptPath, h.receiptPath, h.receiptPath, h.sessionPath,
      h.receiptPath, h.receiptPath, h.sessionPath]);
    assert.equal(authority.database.getMeta().authorityGeneration, generation);

    const saved = await authority.intake.read(before.intakeSessionId);
    const lost = await clientAttempt(authority, saved);
    lost.loseReply();
    const { command: invalid, outcome: lostReply } = await lost.issue({ type: "correct-intake-row", payload: { ...command.payload, sourceRow: 999 } });
    assert.equal(lostReply.kind, "uncertain");
    lost.allowReadback();
    lost.serve(record => ({ ...record, appliedVersion: saved.expectedVersion + 2, result: {
      state: "applied", commandId: invalid.commandId, affectedTargets: [{ family: "intake", intakeSessionId: saved.intakeSessionId }],
    } }));
    assert.equal((await lost.check()).kind, "uncertain");
    assert.equal(lost.substitutedReads(), 1);
    lost.serve();
    assert.equal((await lost.check()).kind, "refused");
    assert.deepEqual(lost.calls, ["/api/v1/commands", lost.receiptPath, lost.sessionPath, lost.receiptPath]);
  } finally {
    await authority.close();
  }
});

it("rejects substituted enqueue targets before readback and accepts the original targets in any order", async () => {
  const authority = await createIntakeAuthority();
  try {
    let before = await bind(authority, (await authority.upload()).session, "emplId", 0);
    before = await bind(authority, before, "effectiveDate", 1);
    before = await advance(authority, authority.request(before, "exclude-intake-row", { sourceRow: 2, reason: "Synthetic invalid row" }), before);
    before = await advance(authority, authority.request(before, "validate-intake"), before);
    const h = await clientAttempt(authority, before);
    const { outcome: applied } = await h.issue({ type: "enqueue-intake-manifest", payload: {
      dryRun: false, reviewBinding: before.reviewBinding,
    } });
    assert.equal(applied.kind, "uncertain");
    assert.ok(applied.reply && "affectedTargets" in applied.reply);
    const generation = authority.database.getMeta().authorityGeneration;
    h.allowReadback();
    h.serve(record => {
      assert.ok("affectedTargets" in record.result);
      const run = record.result.affectedTargets.find(target => target.family === "run");
      assert.ok(run);
      const affectedTargets = record.result.affectedTargets.map(target => target === run ? { ...run, runId: id(200) } : target);
      return { ...record, result: { ...record.result, affectedTargets } };
    });
    assert.equal((await h.check()).kind, "uncertain");
    assert.equal(h.substitutedReads(), 1);
    assert.deepEqual(h.calls, ["/api/v1/commands", h.sessionPath, h.receiptPath]);
    assert.equal(h.executor.retainedAttempts()[0].outcome?.reply, applied.reply);
    h.serve(record => {
      assert.ok("affectedTargets" in record.result);
      return { ...record, result: { ...record.result, state: "already-applied", affectedTargets: [...record.result.affectedTargets].reverse() } };
    });
    assert.equal((await h.check()).kind, "confirmed");
    assert.equal(h.calls.filter(path => path === "/api/v1/commands").length, 1);
    assert.deepEqual(h.calls, ["/api/v1/commands", h.sessionPath, h.receiptPath, h.receiptPath, h.sessionPath, "/api/v1/dashboard"]);
    assert.equal(authority.database.getMeta().authorityGeneration, generation);
  } finally {
    await authority.close();
  }
});
