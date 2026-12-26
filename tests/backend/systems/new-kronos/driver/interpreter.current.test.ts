import assert from "node:assert/strict";
import type { Page } from "playwright";
import { describe, it } from "vitest";
import { NewKronosDriverError } from "../../../../../src/backend/systems/new-kronos/driver/driver-controls.js";
import { createNewKronosTimecardDriver } from "../../../../../src/backend/systems/new-kronos/driver/interpreter.js";
import { systemClock } from "../../../../../src/rules/time/clock.js";

function searchVisit(onFill: (value: string, stop: AbortController) => void) {
  const stop = new AbortController();
  const events: string[] = [];
  const getByRole = (_role: string, options: { name: string }) => ({
    count: async () => options.name === "Employee Search Close" ? 0 : 1,
    click: async () => { events.push(`click:${options.name}`); },
    fill: async (value: string) => { events.push("fill"); onFill(value, stop); },
  });
  const page = { getByRole, frameLocator: () => ({ getByRole }) } as unknown as Page;
  const driver = createNewKronosTimecardDriver(() => stop.signal.throwIfAborted(), page, systemClock);
  return { events, search: () => driver.searchEmployee({ employeeId: "10800000", searchTimeoutMs: 1000 }) };
}

describe("New Kronos current session effects", () => {
  it("does not submit through a retained frame after the query fill revokes the session", async () => {
    const revoked = new Error("session revoked");
    for (const rejects of [false, true]) {
      const { events, search } = searchVisit((_, stop) => {
        stop.abort(revoked);
        if (rejects) throw new Error("locator.fill: Timeout");
      });
      await assert.rejects(search(), error => error === revoked);
      assert.deepEqual(events, ["click:Employee Search", "fill"]);
    }
  });

  it("keeps employee search fill diagnostics out of the driver failure and stack", async () => {
    const { events, search } = searchVisit(value => {
      const error = new Error(`locator.fill: Timeout. Call log: fill("${value}") NAME_SENTINEL`);
      error.stack += "\nSTACK_SENTINEL";
      throw error;
    });
    await assert.rejects(search(), error => {
      assert.ok(error instanceof NewKronosDriverError);
      assert.equal(error.cause, undefined);
      assert.doesNotMatch(error.message, /10800000|NAME_SENTINEL|STACK_SENTINEL/u);
      assert.ok(error.stack);
      assert.doesNotMatch(error.stack, /10800000|NAME_SENTINEL|STACK_SENTINEL/u);
      return true;
    });
    assert.deepEqual(events, ["click:Employee Search", "fill"]);
  });
});
