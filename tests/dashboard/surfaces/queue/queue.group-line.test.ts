// @vitest-environment jsdom
import assert from "node:assert/strict";
import { it } from "vitest";
import { QueueSurfaceWireSchema } from "../../../../src/models/dashboard/projection.js";
import { group, queueSectionsHost } from "../../../support/helpers/dashboard/queue-sections-fixtures.js";

const { host, render } = queueSectionsHost();

const SENTENCE = "UCPath has no employee with this ID.";

it.each([
  { status: "awaiting-approval", people: ["awaiting-approval", "awaiting-approval"], cardLine: "Approve the records",
    line: "Approve the records · 0 of 2 done", full: "Approve the records · 2 people to check · 0 of 2 done" },
  { status: "blocked", people: ["awaiting-approval", "done"], cardLine: "Confirm the save",
    line: "Confirm the save · 1 of 2 done", full: "Confirm the save · 1 person to check · 1 of 2 done" },
  { status: "failed", people: ["running", "failed"], cardLine: "Employee not found", message: SENTENCE,
    line: "Employee not found · 0 of 2 done · 1 failed", full: `${SENTENCE} · 0 of 2 done · 1 failed` },
])("shows what a $status group says itself first, and the people to check in the full text", async ({ status, people, cardLine, message, line, full }) => {
  const [parent, ...members] = group(10, "August", status, people.map((state, index) => [`Person ${String(index)}`, state] as const));
  const said = message === undefined ? {} : { liveMessage: { state: "present", value: message } };
  await render([QueueSurfaceWireSchema.parse({ ...parent, cardLine, ...said }), ...members]);
  const drawn = host.querySelector("[data-queue-line]");
  assert.equal(drawn?.textContent, line);
  assert.equal(drawn?.getAttribute("data-hover-label"), full);
  assert.equal(host.querySelector("[data-queue-open]")?.getAttribute("aria-description"), full);
});
