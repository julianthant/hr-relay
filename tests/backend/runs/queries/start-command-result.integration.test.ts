import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { rmSync } from "node:fs";
import { afterAll, afterEach, describe, it } from "vitest";
import { createStartCommandResultQuery } from "../../../../src/backend/runs/queries/start-command-result.js";
import { CommandRequestSchema, StartCommandRequestSchema } from "../../../../src/rules/commands/commands.js";
import { singleAppliedRunId } from "../../../support/fixtures/operator-command-fixtures.js";
import { NOW } from "../../../support/fixtures/phase1c-contract-fixtures.js";
import { createProfileFixtureSet } from "../../../support/helpers/admission-fixture.js";
import { createCommandKernelTestWorld } from "../../../support/helpers/backend/command-kernel-harness.js";

const profileFixtures = createProfileFixtureSet();
afterAll(() => profileFixtures.close());
const world = createCommandKernelTestWorld(profileFixtures.create);
const { createHarness, createPlan, startCommand, rejectActiveDescriptor } = world;
const REGISTERED = { resolve: () => true };
const NOT_HELD = () => undefined;

afterEach(async () => {
  for (const database of world.openDatabases.splice(0)) database.close();
  for (const profile of world.profiles.splice(0)) await profile.close();
  for (const root of world.roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("the recorded answer of a Start", () => {
  it("serves an applied start with its run and a refused start with its refusal, and writes nothing", async () => {
    const harness = await createHarness();
    const query = createStartCommandResultQuery(harness.database, REGISTERED, NOT_HELD);
    const accepted = StartCommandRequestSchema.parse(startCommand(createPlan(harness, rejectActiveDescriptor, ["10800000"])));
    const applied = harness.kernel.execute(accepted);
    assert.equal(applied.state, "applied");
    const late = StartCommandRequestSchema.parse(startCommand(createPlan(harness, rejectActiveDescriptor, ["10800001"])));
    harness.clock.advanceWall(3_600_000);
    const refused = harness.kernel.execute(late);
    assert.equal(refused.state, "rejected");

    const before = harness.database.getMeta().authorityGeneration;
    const recorded = query(accepted.commandId);
    assert.deepEqual(recorded, { state: "recorded", request: accepted, result: applied });
    assert.ok(recorded.state === "recorded");
    assert.ok(harness.database.authority.runs.get(singleAppliedRunId(recorded.result)));
    assert.deepEqual(query(late.commandId), { state: "recorded", request: late, result: refused });
    assert.equal(harness.database.getMeta().authorityGeneration, before);
  });

  it("tells a start that never arrived from one that is still being decided", async () => {
    const harness = await createHarness();
    const query = createStartCommandResultQuery(harness.database, REGISTERED, NOT_HELD);
    const journaled = StartCommandRequestSchema.parse(startCommand(createPlan(harness, rejectActiveDescriptor, ["10800000"])));
    assert.deepEqual(query(journaled.commandId), { state: "unavailable" });
    harness.database.authority.commands.insert(journaled);
    assert.deepEqual(query(journaled.commandId), { state: "pending" });
  });

  it("serves no command of another family, another operator or a workflow this build does not have", async () => {
    const harness = await createHarness();
    const query = createStartCommandResultQuery(harness.database, REGISTERED, NOT_HELD);
    const accepted = StartCommandRequestSchema.parse(startCommand(createPlan(harness, rejectActiveDescriptor, ["10800000"])));
    assert.equal(harness.kernel.execute(accepted).state, "applied");
    assert.deepEqual(createStartCommandResultQuery(harness.database, { resolve: () => undefined }, NOT_HELD)(accepted.commandId), { state: "unavailable" });

    const foreign = StartCommandRequestSchema.parse({ ...accepted, commandId: randomUUID(), requestedBy: "other-actor" });
    harness.database.authority.commands.insert(foreign);
    assert.deepEqual(query(foreign.commandId), { state: "unavailable" });

    const other = CommandRequestSchema.parse({ commandId: randomUUID(), requestedAt: NOW, requestedBy: "local-operator", source: "dashboard",
      family: "intake", type: "validate-intake", target: { intakeSessionId: randomUUID(), expectedVersion: 1 } });
    harness.database.authority.commands.insert(other);
    assert.deepEqual(query(other.commandId), { state: "unavailable" });
  });
});
