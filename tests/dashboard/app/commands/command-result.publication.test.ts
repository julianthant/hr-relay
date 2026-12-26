// @vitest-environment jsdom
import assert from "node:assert/strict";
import { describe, it } from "vitest";
import { CommandExecutor, type CommandExecutionOptions, type CommandOutcome } from "../../../../src/dashboard/app/commands/command-executor.js";
import { settleCommandResult } from "../../../../src/dashboard/app/commands/command-result.js";
import { createSharedCommands } from "../../../../src/dashboard/client/commands/shared-commands.js";
import { createDashboardTransport } from "../../../../src/dashboard/client/transport.js";
import { commandResultFeedEntry } from "../../../../src/dashboard/surfaces/shared/actions/actions-model.js";
import { CommandRequestSchema, CommandResultSchema } from "../../../../src/rules/commands/commands.js";

const COMMAND_ID = "1a000000-0000-4000-8000-000000000001";
const RUN_ID = "1a000000-0000-4000-8000-000000000002";

function cancelCommand(n: number, runId = RUN_ID, expectedVersion = 7) {
  return CommandRequestSchema.parse({
    commandId: `1a000000-0000-4000-8000-${String(n).padStart(12, "0")}`,
    requestedAt: "2026-08-03T12:00:00.000Z",
    requestedBy: "local-operator",
    source: "dashboard",
    family: "run",
    type: "cancel",
    target: { runId, expectedVersion },
  });
}

function executionHarness({ loseReply = false } = {}) {
  const sent: string[] = [];
  const persisted = new Map<string, { runId: string; version: number; cancelled: boolean }>();
  const client = createSharedCommands(createDashboardTransport({
    baseUrl: "http://fixture.test",
    fetchImpl: async (_url, init) => {
      if (typeof init?.body !== "string") assert.fail("JSON command body missing");
      const body = init.body;
      sent.push(body);
      const request = CommandRequestSchema.parse(JSON.parse(body));
      if (request.family !== "run") assert.fail("expected a run command");
      persisted.set(request.target.runId, {
        runId: request.target.runId,
        version: request.target.expectedVersion + 1,
        cancelled: true,
      });
      if (loseReply) throw new TypeError("Failed to fetch");
      return Response.json({
        state: "applied",
        commandId: request.commandId,
        affectedTargets: [{ family: "run", runId: request.target.runId }],
      });
    },
  }));
  const scope = { actorId: "local-operator", client, authority: {}, dayRequest: {} };
  const executor = new CommandExecutor(() => scope);
  const options = (): CommandExecutionOptions => ({
    scope,
    readback: async (request) => {
      if (request.family !== "run") return { state: "mismatch", evidence: undefined };
      const observed = persisted.get(request.target.runId);
      return observed?.runId === request.target.runId
        && observed.version === request.target.expectedVersion + 1
        && observed.cancelled
        ? { state: "matched", evidence: observed }
        : { state: "mismatch", evidence: observed };
    },
  });
  return { executor, options, persisted, sent };
}

describe("CommandExecutor settlement and publication guards", () => {
  it("keeps an applied command uncertain and locked when authoritative readback throws", async () => {
    const h = executionHarness();
    const request = cancelCommand(1);
    const cause = new Error("the authoritative readback failed");
    const published: CommandOutcome[] = [];
    const defaults = h.options();
    const outcome = await h.executor.execute(request, {
      ...defaults,
      publish: result => published.push(result),
      readback: async command => {
        if (command.family !== "run") assert.fail("expected a run command");
        const observed = h.persisted.get(command.target.runId);
        assert.equal(observed?.runId, command.target.runId);
        assert.equal(observed?.version, command.target.expectedVersion + 1);
        assert.equal(observed?.cancelled, true);
        throw cause;
      },
    });

    if (outcome.kind !== "uncertain") assert.fail("expected an uncertain outcome");
    assert.equal(outcome.cause, cause);
    assert.equal(outcome.feedback.text, "Not confirmed yet.");
    const [retained] = h.executor.retainedAttempts();
    assert.ok(retained);
    assert.deepEqual(retained.request, request);
    assert.equal(retained.state, "settled");
    assert.equal(retained.outcome, outcome);
    assert.equal(published.length, 1);
    const blocked = await h.executor.execute(cancelCommand(2, RUN_ID, 8), h.options());
    assert.deepEqual({ kind: blocked.kind, reason: blocked.kind === "refused" ? blocked.reason : undefined }, { kind: "refused", reason: "locked" });
    assert.equal(h.sent.length, 1, "the uncertain target cannot dispatch a fresh command");
  });

  it("keeps a command uncertain when its reply is lost, and never says that nothing was sent", async () => {
    const h = executionHarness({ loseReply: true });
    const outcome = await h.executor.execute(cancelCommand(4), h.options());
    if (outcome.kind !== "uncertain") assert.fail("expected an uncertain outcome");
    assert.equal(outcome.feedback.text, "Not confirmed yet.");
    assert.equal(h.sent.length, 1);
    assert.equal(h.executor.retainedAttempts()[0]?.outcome, outcome);
  });

  it("resolves a matched applied result with the publication error attached", async () => {
    const h = executionHarness();
    const request = cancelCommand(3);
    const published: CommandOutcome[] = [];
    let guardCause: unknown;
    const outcome = await h.executor.execute(request, {
      ...h.options(),
      publish: result => {
        published.push(result);
        try {
          throw new Error("the feed could not take this result");
        } catch (caught) {
          guardCause = caught;
          throw caught;
        }
      },
    });

    if (outcome.kind !== "confirmed") assert.fail("expected the authoritative readback to confirm the command");
    if (request.family !== "run") assert.fail("expected a run command");
    assert.equal(h.persisted.get(RUN_ID)?.version, request.target.expectedVersion + 1);
    assert.equal(h.persisted.get(RUN_ID)?.cancelled, true);
    assert.equal(published.length, 1);
    assert.equal(published[0]?.kind, "confirmed");
    assert.equal(outcome.cause, guardCause);
    assert.ok(outcome.cause instanceof Error);
    assert.equal(outcome.cause.message, "the feed could not take this result");
    const [retained] = h.executor.retainedAttempts();
    assert.ok(retained);
    assert.equal(retained.request.commandId, request.commandId);
    assert.equal(retained.state, "settled");
    assert.equal(retained.outcome, outcome);
    assert.equal(h.sent.length, 1);
  });
});

const context = {
  targetRunId: RUN_ID,
  partitionDay: "2026-08-03",
  expectedVersion: 3,
  commandId: COMMAND_ID,
  subject: "Jordan Reyes",
  workflowLabel: "Person lookup",
  actionLabel: "Retry",
  clock: "3:07 PM",
  actorId: "local-operator",
} as const;

describe("command result feed settlement", () => {
  it("refuses to create persistent failure context for an applied command", () => {
    const settlement = settleCommandResult(CommandResultSchema.parse({
      state: "applied",
      commandId: COMMAND_ID,
      affectedTargets: [{ family: "run", runId: RUN_ID }],
    }));
    assert.equal(commandResultFeedEntry({ settlement, ...context }), undefined);
  });

  it("preserves both refusal arms and their distinct server facts", () => {
    const conflict = commandResultFeedEntry({
      settlement: settleCommandResult(CommandResultSchema.parse({
        state: "conflict", commandId: COMMAND_ID, currentVersion: 4, message: "the row moved",
      })),
      ...context,
    });
    const rejected = commandResultFeedEntry({
      settlement: settleCommandResult(CommandResultSchema.parse({
        state: "rejected", commandId: COMMAND_ID, code: "policy-refused", message: "policy blocks this retry",
      })),
      ...context,
    });

    assert.equal(conflict?.settlement.kind, "refused");
    assert.equal(conflict?.settlement.reason, "conflict");
    assert.equal(rejected?.settlement.reason, "rejected");
    assert.equal(rejected?.settlement.message, "policy blocks this retry");
  });
});
