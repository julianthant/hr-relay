import assert from "node:assert/strict";
import { it } from "vitest";
import { withoutRepeatedFacts, type LogField, type LogStep } from "../../../../../src/dashboard/surfaces/run-detail/logs/log-feed-model.js";

const read = (id: string, label: string, value: string): LogField => ({ id, time: "09:00:00", kind: "read", label, value });
const note = (id: string, message: string) => ({ kind: "note" as const, id, time: "09:00:00", message });
const fields = (id: string, list: readonly LogField[]) => ({ kind: "fields" as const, id, fields: list });

it("prints a repeated note line once", () => {
  const steps: readonly LogStep[] = [{ id: "s", title: "Step", time: "09:00:00", entries: [note("a", "Search · Done"), note("b", "Search · Done"), note("c", "Verify · Done")] }];
  assert.deepEqual(withoutRepeatedFacts(steps)[0]?.entries.map(entry => entry.id), ["a", "c"]);
});

it("prints a read fact once across steps and drops a card left empty", () => {
  const steps: readonly LogStep[] = [
    { id: "one", title: "One", time: "09:00:00", entries: [fields("f1", [read("r1", "Name", "Pat"), read("r2", "Title", "Analyst")])] },
    { id: "two", title: "Two", time: "09:01:00", entries: [fields("f2", [read("r3", "Name", "Pat")]), fields("f3", [read("r4", "Name", "Casey")])] },
  ];
  const shown = withoutRepeatedFacts(steps);
  assert.deepEqual(shown[0]?.entries.flatMap(entry => entry.kind === "fields" ? entry.fields.map(field => field.id) : []), ["r1", "r2"]);
  assert.deepEqual(shown[1]?.entries.map(entry => entry.id), ["f3"]);
});

it("keeps an unread field every time", () => {
  const unread: LogField = { ...read("u", "Name", "Pat"), unread: true };
  const steps: readonly LogStep[] = [{ id: "s", title: "Step", time: "09:00:00", entries: [fields("f1", [unread]), fields("f2", [{ ...unread, id: "u2" }])] }];
  assert.equal(withoutRepeatedFacts(steps)[0]?.entries.length, 2);
});
