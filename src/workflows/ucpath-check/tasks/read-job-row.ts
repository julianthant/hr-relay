import { ReadUcpathCheckJobRow, UcpathCheckTerminationDate } from "../../../models/workflows/ucpath-check/read-job-row.js";
import { defineTask } from "../../../workflow-kit/task.js";

export const readUcpathCheckJobRowTask = defineTask(ReadUcpathCheckJobRow, {
  sessions: [],
  async run({ input, ctx }) {
    const { search, emplId } = input;
    const [candidate] = search.results;
    if (search.selection.status === "not-found" && candidate === undefined) {
      ctx.recordData({ direction: "read", field: "state", value: "not-found" });
      return { state: "not-found" } as const;
    }
    if (search.results.length > 1 && search.results.every(row => row.emplId === emplId)) {
      ctx.recordData({ direction: "read", field: "state", value: "multiple-matches" });
      return { state: "multiple-matches" } as const;
    }
    if (search.results.length !== 1 || search.selection.status !== "resolved" || candidate?.emplId !== emplId || search.selection.selected.emplId !== emplId) {
      return ctx.fail("INCONSISTENT_INPUTS", "The UCPath result did not establish one row for the requested employee ID.");
    }
    const date = UcpathCheckTerminationDate.safeParse(candidate.terminationDate === "" ? "None" : candidate.terminationDate);
    if (!date.success) return ctx.fail("INCONSISTENT_INPUTS", "UCPath returned an invalid termination date.");
    const output = { state: "found", jobStatus: candidate.employeeStatus, terminationDate: date.data } as const;
    ctx.recordData([
      { direction: "read", field: "state", value: output.state },
      { direction: "read", field: "jobStatus", value: output.jobStatus,
        aliases: [{ path: [], source: { kind: "dependency", nodeId: "search-person", path: ["results", 0, "employeeStatus"] } }] },
      { direction: "read", field: "terminationDate", value: output.terminationDate,
        ...(candidate.terminationDate === "" ? {} : {
          aliases: [{ path: [], source: { kind: "dependency", nodeId: "search-person", path: ["results", 0, "terminationDate"] } }],
        }),
      },
    ]);
    return output;
  },
});
