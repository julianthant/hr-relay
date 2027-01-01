import { PREREQUISITE_READ_RETRY } from "../../../../rules/workflow/read-replay.js";
import { defineTask, type ReadTaskImpl } from "../../../../workflow-kit/task.js";
import type { UcpathStoreDriver } from "../../../../models/ui/ucpath-driver.js";
import { selectPreferredUcpathCandidate } from "../../../../rules/matching/ucpath-person.js";
import {
  SearchPersonOrg,
  SearchPersonOrgAssignments,
  SearchPersonOrgOutputSchema,
} from "../../../../models/systems/ucpath/search-person-org.js";
import { PersonLookupUcpathSearchError } from "../../../../models/systems/ucpath/search-person-match.js";
import { ucpathDriver } from "../driver-declaration.js";


function personOrgRead(retainAssignments?: true) {
  return {
    screenshots: "task",
    sessions: [{ system: "ucpath", access: "read", session: "reuse-worker" }],
    retry: PREREQUISITE_READ_RETRY,
    async run({ input, ctx }) {
      let output;
      try { output = SearchPersonOrgOutputSchema.parse(await ctx.driver.searchPersonOrg(input, retainAssignments)); }
      catch (error) {
        if (ctx.signal.aborted) throw error;
        const failure = new PersonLookupUcpathSearchError(error);
        return ctx.fail(failure.code, failure.message, { cause: failure });
      }
      await ctx.captureScreenshot();
      const preferred = output.selection.status === "resolved" ? selectPreferredUcpathCandidate(output.results) : null;
      const selectedIndex = preferred === null ? -1 : output.results.indexOf(preferred);
      if (output.selection.status === "resolved" && selectedIndex < 0) throw new Error("observation alias selected source unavailable");
      ctx.recordData([
        { direction: "read", field: "results", value: output.results },
        { direction: "read", field: "selection", value: output.selection,
          ...(selectedIndex < 0 ? {} : { aliases: [{ path: ["selected"], source: { kind: "local", field: "results", path: [selectedIndex] } }] }) },
      ]);
      return output;
    },
  } satisfies ReadTaskImpl<typeof SearchPersonOrg, UcpathStoreDriver>;
}

export const searchPersonOrgTask = defineTask(ucpathDriver, SearchPersonOrg, personOrgRead());
export const searchPersonOrgAssignmentsTask = defineTask(ucpathDriver, SearchPersonOrgAssignments, personOrgRead(true));
