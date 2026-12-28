import { expect, it } from "vitest";
import { demoPeople } from "../../../scripts/seeds/everyday-runs.js";
import { crmRecords, previewPerson, ucpathCandidate } from "../../../scripts/seeds/interactive-people.js";
import { EidSchema } from "../../../src/rules/identity/ids.js";

const historyNames = demoPeople.map(([name]) => name);
const names = [...historyNames, "Synthetic Guest", "Synthetic Nobody"];

it("gives every sample person an Employee ID of their own that finds them again", () => {
  const ids = names.map(name => previewPerson({ name }).emplId);
  expect(ids.map(eid => EidSchema.safeParse(eid).success)).toEqual(names.map(() => true));
  expect(new Set(ids).size).toBe(names.length);
  expect(ids.map(eid => previewPerson({ eid }).name)).toEqual(names);
});

it("looks up the people in the seeded history under the same Employee IDs", () => {
  expect(historyNames.map(name => previewPerson({ name }).emplId)).toEqual(demoPeople.map(([, eid]) => eid));
});

it("shows a looked-up person with the department and job title of their history", () => {
  const person = previewPerson({ name: "Synthetic Sam" });
  const identity = { emplId: "10000001", name: "Synthetic Sam" };
  expect(ucpathCandidate(person)).toMatchObject({ ...identity, department: "Housing/Dining/Hospitality", jobTitle: "STDT 2" });
  expect(crmRecords(person)).toMatchObject([{ ...identity, department: "Housing/Dining/Hospitality (000412)" }]);
});

it("scripts only the people the guide names", () => {
  const scripted = names.map(name => previewPerson({ name })).filter(({ script }) => script !== "found");
  expect(scripted.map(({ name, script }) => [name, script])).toEqual([
    ["Synthetic Dana", "slow"], ["Synthetic Ivy", "fails-first"], ["Synthetic Nobody", "absent"],
  ]);
});
