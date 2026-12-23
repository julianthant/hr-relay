import assert from "node:assert/strict";
import { afterEach, describe, it } from "vitest";
import type { DashboardCommandBinding } from "../../../../src/dashboard/app/dashboard-app-model.js";
import type { DashboardClient } from "../../../../src/dashboard/client/index.js";
import { lookUpStart } from "../../../../src/dashboard/surfaces/run-start/run-launch-lookup.js";
import type { StartCommandResultWire } from "../../../../src/models/dashboard/start-command-result.js";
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
  return { h, command, sent, reading };
}

describe("looking up a lost start", () => {
  it("confirms a start that arrives while it looks, through the binding of that moment", async () => {
    const { h, command, sent, reading } = await lostStart();
    let reads = 0;
    const binding = () => {
      reads += 1;
      if (reads === 1) return undefined;
      return reading(async id => {
        if (reads === 3) await h.client.executeCommand(command);
        return h.client.startCommandResult(id);
      });
    };
    const found = await lookUpStart({ command, sent, binding });
    assert.ok(found.kind === "confirmed");
    assert.equal(found.commandId, command.commandId);
    assert.equal(reads, 3);
    assert.equal(h.queueRoots.length, 1);
  });

  it.each(["unavailable", "pending"] as const)("gives the unclear outcome back when the record stays %s, and sends nothing", async state => {
    const { h, command, sent, reading } = await lostStart();
    const answer: StartCommandResultWire = { state };
    assert.equal(await lookUpStart({ command, sent, binding: () => reading(async () => answer) }), sent);
    assert.equal(h.finalCommands.length, 1);
    assert.equal(h.queueRoots.length, 0);
  });

  it("reads nothing for another operator", async () => {
    const { command, sent, reading } = await lostStart();
    let reads = 0;
    const binding = reading(async () => {
      reads += 1;
      return { state: "unavailable" };
    }, "other-operator");
    assert.equal(await lookUpStart({ command, sent, binding: () => binding }), sent);
    assert.equal(reads, 0);
  });

  it("refuses a record of another plan", async () => {
    const { h, command, sent } = await lostStart();
    await h.client.executeCommand(command);
    const other = StartCommandRequestSchema.parse({ ...command, target: { ...command.target, startPlanId: h.ids.uuid() } });
    await assert.rejects(lookUpStart({ command: other, sent, binding: () => h.binding }), /RUN_LAUNCH_RECORD_MISMATCH/u);
  });
});
