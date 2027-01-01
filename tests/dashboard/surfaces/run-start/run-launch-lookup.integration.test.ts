import assert from "node:assert/strict";
import { afterEach, describe, it, vi } from "vitest";
import { READBACK_WAITS_MS } from "../../../../src/dashboard/app/commands/command-readback.js";
import type { DashboardCommandBinding } from "../../../../src/dashboard/app/dashboard-app-model.js";
import type { DashboardClient } from "../../../../src/dashboard/client/index.js";
import { lookUpStart, startedEarlier } from "../../../../src/dashboard/surfaces/run-start/run-launch-lookup.js";
import { StartCommandRequestSchema } from "../../../../src/rules/commands/commands.js";
import { launchHarness } from "../../../support/fixtures/run-launch-fixtures.js";

const disposers: (() => void | Promise<void>)[] = [];
afterEach(async () => { for (const dispose of disposers.splice(0)) await dispose(); });

async function lostStart() {
  const h = await launchHarness("reject-active");
  disposers.push(h.dispose);
  const plan = h.proposal();
  const command = h.launch.prepareFinal(plan);
  h.loseRequest();
  const sent = await h.launch.submit(command, h.binding, plan);
  assert.equal(sent.kind, "uncertain");
  const reading = (startCommandResult: DashboardClient["startCommandResult"], actorId = h.binding.scope.actorId): DashboardCommandBinding => ({ ...h.binding,
    scope: { ...h.binding.scope, actorId },
    authority: { ...h.binding.authority, epoch: { ...h.binding.authority.epoch, client: { ...h.client, startCommandResult } } } });
  return { h, command, reading };
}

const wanted = () => true;
const unanswered = () => undefined;

describe("looking up a lost start", () => {
  it("shows the recorded Start failure after losing the reply", async () => {
    const { command, reading } = await lostStart();
    const binding = reading(async () => ({ state: "recorded", request: StartCommandRequestSchema.parse(command),
      result: { state: "rejected", commandId: command.commandId, code: "RUN_START_FAILED", message: "Synthetic failure" } }));
    const outcome = await lookUpStart(command, { binding: () => binding, wanted, unanswered });
    assert.ok(outcome?.kind === "refused");
    assert.equal(outcome.feedback?.text, "Relay could not start this work. No run was created.");
  });

  it("confirms a start that arrives while it looks, through the binding of that moment", async () => {
    const { h, command, reading } = await lostStart();
    let reads = 0;
    const binding = () => {
      reads += 1;
      if (reads === 1) return undefined;
      return reading(async id => {
        if (reads === 3) await h.client.executeCommand(command);
        return h.client.startCommandResult(id);
      });
    };
    const found = await lookUpStart(command, { binding, wanted, unanswered });
    assert.ok(found?.kind === "confirmed");
    assert.equal(found.commandId, command.commandId);
    assert.equal(reads, 3);
    assert.equal(h.queueRoots.length, 1);
  });

  it("finds nothing once Relay still does not know the command after every wait, and sends nothing", async () => {
    const { h, command, reading } = await lostStart();
    let reads = 0;
    const binding = reading(async () => {
      reads += 1;
      return { state: "unavailable" };
    });
    assert.equal(await lookUpStart(command, { binding: () => binding, wanted, unanswered }), undefined);
    assert.equal(reads, READBACK_WAITS_MS.length);
    assert.equal(h.finalCommands.length, 1);
    assert.equal(h.queueRoots.length, 0);
  });

  it.each(["pending", "unreadable"] as const)("keeps looking past the last wait while the record is %s, until the start is recorded", async answer => {
    const { h, command, reading } = await lostStart();
    let reads = 0;
    const binding = reading(async id => {
      reads += 1;
      if (reads === 1) return { state: "unavailable" };
      if (reads > READBACK_WAITS_MS.length) {
        await h.client.executeCommand(command);
        return h.client.startCommandResult(id);
      }
      if (answer === "unreadable") throw new Error("connection lost");
      return { state: "pending" };
    });
    const found = await lookUpStart(command, { binding: () => binding, wanted, unanswered });
    assert.equal(found?.kind, "confirmed");
    assert.equal(reads, READBACK_WAITS_MS.length + 1);
    assert.equal(h.queueRoots.length, 1);
  });

  it("stops looking when nobody waits for the answer any more", async () => {
    const { command, reading } = await lostStart();
    let reads = 0;
    const binding = reading(async () => {
      reads += 1;
      return { state: "pending" };
    });
    assert.equal(await lookUpStart(command, { binding: () => binding, wanted: () => reads < 2, unanswered }), undefined);
    assert.equal(reads, 2);
  });

  it("reads the original Start while owned and skips the next read when ownership ends during backoff", async () => {
    const { h, command, reading } = await lostStart();
    const reads: string[] = [];
    const binding = reading(async id => {
      reads.push(id);
      return { state: "pending" };
    });
    let owned = true;
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const result = lookUpStart(command, { binding: () => binding, wanted: () => owned, unanswered });
      await vi.advanceTimersByTimeAsync(249);
      assert.deepEqual(reads, [command.commandId]);
      await vi.advanceTimersByTimeAsync(1);
      assert.deepEqual(reads, [command.commandId, command.commandId]);
      await vi.advanceTimersByTimeAsync(749);
      owned = false;
      await vi.advanceTimersByTimeAsync(1);
      assert.equal(await result, undefined);
      assert.deepEqual(reads, [command.commandId, command.commandId]);
      assert.equal(h.finalCommands.length, 1);
      assert.equal(h.queueRoots.length, 0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("reads nothing for another operator", async () => {
    const { command, reading } = await lostStart();
    let reads = 0;
    let looks = 0;
    const binding = reading(async () => {
      reads += 1;
      return { state: "unavailable" };
    }, "other-operator");
    const lookup = { unanswered, wanted: () => looks < 2, binding: () => {
      looks += 1;
      return binding;
    } };
    assert.equal(await lookUpStart(command, lookup), undefined);
    assert.equal(looks, 2);
    assert.equal(reads, 0);
  });

  it("refuses a record of another plan", async () => {
    const { h, command } = await lostStart();
    await h.client.executeCommand(command);
    const other = StartCommandRequestSchema.parse({ ...command, target: { ...command.target, startPlanId: h.ids.uuid() } });
    await assert.rejects(lookUpStart(other, { binding: () => h.binding, wanted, unanswered }), /RUN_LAUNCH_RECORD_MISMATCH/u);
  });
});

describe("looking for a start that ran before an edited plan", () => {
  it("finds the started one, and only after Relay has decided it", async () => {
    const { h, command, reading } = await lostStart();
    let reads = 0;
    const binding = reading(async id => {
      reads += 1;
      if (reads < 3) return { state: "pending" };
      if (reads === 3) await h.client.executeCommand(command);
      return h.client.startCommandResult(id);
    });
    const found = await startedEarlier([command], { binding: () => binding, wanted, unanswered });
    assert.equal(found?.commandId, command.commandId);
    assert.equal(reads, 3);
  });

  it("finds none when Relay refused one and does not know the other, with one read each", async () => {
    const { h, command, reading } = await lostStart();
    const refused = h.launch.prepareFinal(h.proposal());
    h.clock.advanceWall(601_000);
    assert.equal((await h.client.executeCommand(refused)).state, "rejected");
    const read: string[] = [];
    const binding = reading(async id => {
      read.push(id);
      return h.client.startCommandResult(id);
    });
    assert.equal(await startedEarlier([refused, command], { binding: () => binding, wanted, unanswered }), undefined);
    assert.deepEqual(read, [refused.commandId, command.commandId]);
  });
});
