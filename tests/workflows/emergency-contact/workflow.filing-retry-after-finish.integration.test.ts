import assert from "node:assert/strict";
import { afterAll, afterEach, beforeAll, beforeEach, it } from "vitest";
import { aggregateMemberRetryAvailable } from "../../../src/backend/runs/queries/run-retry.js";
import type { RunRecord } from "../../../src/models/run/record.js";
import { canonicalJsonStringify } from "../../../src/rules/validation/canonical-json.js";
import { createEmergencyContactRetryWorld } from "../../support/helpers/backend/emergency-contact-retry-world.js";

const world = createEmergencyContactRetryWorld();
const options = { failures: 0, filingFailures: 1 };
type Fixture = Awaited<ReturnType<typeof world.reopenTemplate>>;
let template: Awaited<ReturnType<typeof world.prepareTemplate>>;
let f: Fixture;
beforeAll(async () => {
  template = await world.prepareTemplate(options);
  await world.cleanup();
});
beforeEach(async () => { f = await world.reopenTemplate(template, options); });
afterEach(world.cleanup);
afterAll(world.releaseSources);

const signal = () => new AbortController().signal;
const command = (run: RunRecord) => f.runCommand("retry", f.current(run.envelope.runId));
const available = (run: RunRecord) => aggregateMemberRetryAvailable(f.database.authority, f.canonical.lifecycle,
  f.current(run.envelope.runId), f.resolve);

function stoppedAncestors() {
  const root = f.current();
  const [member] = f.children();
  assert.ok(member);
  const id = member.envelope.runId;
  const [filing] = f.database.authority.runs.listChildren(id);
  assert.ok(filing);
  assert.equal(f.canonical.kernel.execute({ ...command(root), type: "cancel" }).state, "applied");
  return { member: f.current(id), root: f.current(), filing: f.current(filing.envelope.runId) };
}

function ancestorEvidence(runs: readonly RunRecord[]) {
  const authority = f.database.authority;
  return canonicalJsonStringify(runs.map(({ envelope: { runId } }) => [
    authority.runs.get(runId) ?? null, authority.runResults.getInitialSettlement(runId) ?? null,
    authority.evidenceReceipts.findByRun(runId) ?? null,
  ]));
}

it("retries an authentic pre-Import failure after Stop without changing either ancestor", async () => {
  const { root, member, filing } = stoppedAncestors();
  for (const run of [root, member]) assert.ok(run.lifecycle.state === "terminal" && run.lifecycle.outcome === "cancelled");
  const before = ancestorEvidence([root, member]);
  assert.equal(available(filing), true);
  const retry = command(filing);
  assert.equal(f.canonical.kernel.execute(retry).state, "applied");
  assert.equal(f.canonical.kernel.execute(retry).state, "already-applied");
  assert.equal(f.canonical.kernel.execute(command(filing)).state, "rejected");
  assert.equal(available(filing), false);

  const stepped = await f.raw.step(f.parentRun, signal());
  assert.equal(stepped.run.envelope.retryOf, filing.envelope.runId);
  assert.equal(stepped.outcome.state, "done");
  assert.equal(f.filing.imports(), 1);
  assert.deepEqual([...f.persistence.values()].map(value => value.submissions.length), [1, 1]);
  assert.equal(ancestorEvidence([root, member]), before);
});
