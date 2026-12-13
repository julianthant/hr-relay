import assert from "node:assert/strict";
import { type AssistantScenario } from "../../../support/helpers/assistant-scenario.js";

type Observation = Parameters<AssistantScenario["turns"][number]["check"]>[0];
export const lookup = (query: string) => ({ kind: "lookup", query });
export const session = (entry: string) => ({ kind: "session", workflow: "person-lookup", entry });
export const separation = (entry: string, dryRun = true) => ({ kind: "start", workflow: "separations", entries: [entry], dryRun });
export const pdfBatch = { kind: "start", workflow: "emergency-contact", entries: ["[[A1.g1]]", "[[A2.g1]]"], dryRun: false };
export const plan = (...steps: (ReturnType<typeof lookup> | ReturnType<typeof session> | ReturnType<typeof separation> | typeof pdfBatch |
  { kind: "start"; workflow: "person-lookup"; entries: { peopleFrom: number }; dryRun: false })[]) => ({
  tool: "propose_chain", args: { steps },
});
export function reply({ envelope }: Observation) {
  assert.ok(envelope.kind === "result" && envelope.result.state === "answered");
  return envelope.result.reply.parts;
}
export function states(observation: Observation) {
  const part = reply(observation).find(part => part.kind === "plan");
  assert.ok(part);
  return part.steps.map(step => step.state);
}
export const first = "First synthetic lookup";
