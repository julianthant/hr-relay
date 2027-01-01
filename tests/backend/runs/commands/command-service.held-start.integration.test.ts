import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { afterAll, afterEach, it } from "vitest";
import { createStartCommandResultQuery } from "../../../../src/backend/runs/queries/start-command-result.js";
import { StartCommandRequestSchema } from "../../../../src/rules/commands/commands.js";
import { createRuntimeAdmissionFixture } from "../../../support/helpers/backend/runtime-admission-fixture.js";

const { harness, dispose, close } = createRuntimeAdmissionFixture();
afterEach(dispose);
afterAll(close);
type Harness = Awaited<ReturnType<typeof harness>>;

const REGISTERED = { resolve: () => true };

async function reviewed(h: Harness, emplId: string) {
  const ingress = { ...h.ingress, submissions: [{ emplId }] };
  await h.plans.prepare?.(ingress, new AbortController().signal);
  return StartCommandRequestSchema.parse({ ...h.command(h.plans.plan(ingress)), commandId: randomUUID() });
}

it("answers pending for a Start that waits behind another Start of its workflow", async () => {
  const reached = Promise.withResolvers<void>();
  const checks = Promise.withResolvers<void>();
  let holding = false;
  const h = await harness(runners => runners.map(runner => runner.check !== "endpoint.ucpath.prod" ? runner : { ...runner, async run(context) {
    if (holding) {
      reached.resolve();
      await checks.promise;
    }
    return runner.run(context);
  } }));
  const first = await reviewed(h, "10873698");
  const second = await reviewed(h, "10812346");
  const answer = createStartCommandResultQuery(h.database, REGISTERED, h.service.heldStart);
  holding = true;
  const running = h.service.submit(first);
  await reached.promise;
  assert.deepEqual(answer(second.commandId), { state: "unavailable" });

  const waiting = h.service.submit(second);
  assert.equal(h.database.authority.commands.get(second.commandId), undefined);
  assert.deepEqual(answer(second.commandId), { state: "pending" });
  assert.deepEqual(createStartCommandResultQuery(h.database, { resolve: () => undefined }, h.service.heldStart)(second.commandId), { state: "unavailable" });

  checks.resolve();
  assert.deepEqual((await Promise.all([running, waiting])).map(result => result.state), ["applied", "applied"]);
  assert.equal(answer(second.commandId).state, "recorded");
  assert.equal(h.service.heldStart(second.commandId), undefined);
});

it("answers unavailable again for a Start that failed before it was recorded", async () => {
  const failure = new Error("controlled failure before the journal");
  const h = await harness();
  const service = h.serviceWithKernel(h.kernelWithDependencies({ assistantRevalidate: () => { throw failure; } }));
  const command = await reviewed(h, "10873698");
  const answer = createStartCommandResultQuery(h.database, REGISTERED, service.heldStart);
  const failing = assert.rejects(service.submit(command), failure);
  assert.deepEqual(answer(command.commandId), { state: "pending" });
  await failing;
  assert.equal(h.database.authority.commands.get(command.commandId), undefined);
  assert.deepEqual(answer(command.commandId), { state: "unavailable" });
});
