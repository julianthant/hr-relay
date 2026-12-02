import assert from "node:assert/strict";
import { it } from "vitest";
import { SearchPersonOrgOutputSchema, UcpathCandidateSchema } from "../../../../src/models/systems/ucpath/search-person-org.js";
import { DataPointSchema, type DataPoint } from "../../../../src/rules/workflow/task-provenance.js";
import { readUcpathCheckJobRowTask } from "../../../../src/workflows/ucpath-check/tasks/read-job-row.js";

const candidate = UcpathCandidateSchema.parse({
  emplId: "10000001", name: "Example, Person", department: "Engineering", jobTitle: "Assistant",
  employeeStatus: "terminated", hdh: false, hrStatus: "Terminated",
  startDate: "", effectiveDate: "", terminationDate: "09/01/2026", terminationReason: "",
});
const selection = { status: "resolved", selected: candidate, candidateEids: [candidate.emplId] };

function readJobRow(search: unknown, observations: DataPoint[] = []) {
  return readUcpathCheckJobRowTask.impl.run({
    input: { emplId: candidate.emplId, search: SearchPersonOrgOutputSchema.parse(search) },
    ctx: {
      signal: new AbortController().signal,
      log: { debug() {}, info() {}, warn() {} },
      fail(_code, message): never { throw new Error(message); },
      recordData(points) {
        observations.push(...DataPointSchema.array().parse(Array.isArray(points) ? points : [points]));
      },
    },
  });
}

it("retains only the job status and date for one exact employee result", async () => {
  const observations: DataPoint[] = [];
  const result = await readJobRow({ results: [candidate], selection }, observations);
  assert.deepEqual(result, { state: "found", jobStatus: "terminated", terminationDate: "09/01/2026" });
  assert.deepEqual(observations.map(({ field, value }) => [field, value]),
    [["state", "found"], ["jobStatus", "terminated"], ["terminationDate", "09/01/2026"]]);
});

it("reports person not found and multiple matches without returning a job row", async () => {
  const notFound = { status: "not-found", selected: null, candidateEids: [], searchName: candidate.emplId };
  assert.deepEqual(await readJobRow({ results: [], selection: notFound }), { state: "not-found" });
  const another = { ...candidate, jobTitle: "Analyst" };
  assert.deepEqual(await readJobRow({ results: [candidate, another], selection }), { state: "multiple-matches" });
  await assert.rejects(readJobRow({ results: [candidate, { ...another, emplId: "10800003" }], selection }),
    /did not establish one row for the requested employee ID/u);
});

it("preserves an explicitly blank termination date and refuses unexpected field content", async () => {
  const active = { ...candidate, employeeStatus: "active", hrStatus: "Active", terminationDate: "" };
  assert.deepEqual(await readJobRow({ results: [active], selection: { ...selection, selected: active } }),
    { state: "found", jobStatus: "active", terminationDate: "None" });
  const invalid = { ...active, terminationDate: "123456789" };
  const observations: DataPoint[] = [];
  await assert.rejects(readJobRow({ results: [invalid], selection: { ...selection, selected: invalid } }, observations),
    { message: "UCPath returned an invalid termination date." });
  assert.deepEqual(observations, []);
});
