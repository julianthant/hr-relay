import assert from "node:assert/strict";
import { it } from "vitest";
import { assistantViewOf } from "../../../src/dashboard/app/workspace-assistant-view-model.js";
import { originFor, originLabel } from "../../../src/dashboard/surfaces/assistant/assistant-origin-model.js";

const closed = { active: false, drawn: false, checks: false };
const queue = { takeover: "none", route: {}, dayValid: true, logShown: false, aside: closed } as const;
const logs = { ...queue, route: { run: "alpha" }, logShown: true } as const;

it.each([
  { move: "Records to Logs of the same run", from: { ...logs, route: { run: "alpha", section: "review" } }, to: logs, subjectRef: "run_alpha_1", label: "Asked from Records" },
  { move: "Intake to Queue", from: { ...queue, takeover: "intake" }, to: queue, subjectRef: undefined, label: "Asked from Intake" },
  { move: "an Input-stage dialog set aside to Queue", from: { ...queue, aside: { ...closed, active: true } }, to: queue, subjectRef: "run_alpha_1", label: "Asked from the Run dialog" },
  { move: "an invalid day to Queue", from: { ...queue, dayValid: false }, to: queue, subjectRef: undefined, label: "Asked from another view" },
  { move: "an unavailable run to Queue", from: { ...logs, logShown: false }, to: queue, subjectRef: undefined, label: "Asked from another view" },
  { move: "Checks set aside to Queue", from: { ...queue, aside: { ...closed, active: true, checks: true } }, to: queue, subjectRef: undefined, label: "Asked from Run checks" },
] as const)("labels a question carried from $move", ({ from, to, subjectRef, label }) => {
  const origin = originFor(assistantViewOf(from), subjectRef);
  assert.equal(originLabel(origin, originFor(assistantViewOf(to), subjectRef)), label);
  assert.equal(originLabel(origin, originFor(assistantViewOf(from), subjectRef)), undefined);
});
