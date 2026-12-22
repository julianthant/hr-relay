import { afterEach, expect, it } from "vitest";
import { createReferenceCheckWriteWorld } from "../../support/helpers/backend/reference-check-write-world.js";
import { oathCompiled, oathSessions } from "../../support/helpers/backend/oath-signature-world.js";
import { OATH_PROFILE, OATH_TARGET } from "../../support/fixtures/oath-signature.js";

const world = createReferenceCheckWriteWorld();
afterEach(world.cleanup);

async function fixture() {
  const events: string[] = [];
  const sessions = oathSessions(events, {}, { now: () => OATH_PROFILE.observedAt, beforeSave: () => {} });
  const f = await world.fixture(oathCompiled.descriptor, sessions);
  return { ...f, events };
}

it("oath-signature/reference-check — compares the independent profile name before saving", async () => {
  const f = await fixture();
  const reference = f.spreadsheet("Roster", "Hires", ["eid", "fullName"], [[OATH_TARGET.emplId, "Alex Example"]]);
  const run = await f.execute(f.start({ emplId: OATH_TARGET.emplId }, [reference]));
  expect(run.lifecycle).toMatchObject({ state: "terminal", outcome: "done" });
  expect(f.checkLines(run)).toEqual(["Hires, row 2: Employee ID matches", "Hires, row 2: Legal name matches"]);
  expect(f.events.filter(event => event === "save")).toHaveLength(1);
});

it("parks before staging on a mismatched reference and cancellation saves nothing", async () => {
  const f = await fixture();
  const reference = f.spreadsheet("Roster", "Hires", ["eid", "fullName"], [[OATH_TARGET.emplId, "Different, Person"]]);
  const run = await f.execute(f.start({ emplId: OATH_TARGET.emplId }, [reference]));
  expect(run.lifecycle).toMatchObject({ state: "parked-gate", gateId: "reference-field-review-signature-profile" });
  expect(f.events).not.toContain("prepare");
  expect(f.events).not.toContain("save");
  expect(f.database.authority.writeIntents.listByRun(run.envelope.runId)).toEqual([]);
  expect(f.cancel(run).state).toBe("applied");
  expect(f.current(run).lifecycle).toMatchObject({ state: "terminal", outcome: "cancelled" });
});
