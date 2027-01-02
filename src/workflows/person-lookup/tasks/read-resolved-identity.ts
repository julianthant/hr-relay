import { defineTask } from "../../../workflow-kit/task.js";
import { ReadResolvedIdentity } from "../../../models/workflows/person-lookup/read-resolved-identity.js";

import { resolvePersonLookupIdentity } from "../../../rules/matching/person-lookup.js";
import type { DataPoint } from "../../../rules/workflow/task-provenance.js";

function selectedSource(
  input: Parameters<typeof resolvePersonLookupIdentity>[0],
  selected: NonNullable<ReturnType<typeof resolvePersonLookupIdentity>["selected"]>,
) {
  const index = input.person?.results.indexOf(selected) ?? -1;
  const isSelection = selected === input.person?.selection.selected;
  if (input.input.mode === "match") {
    if (!isSelection) throw new Error("observation alias selected dependency unavailable");
    return { nodeId: "search-identity", path: ["selected"] };
  }
  if (isSelection) return { nodeId: "searching", path: ["selection", "selected"] };
  if (index < 0) throw new Error("observation alias selected dependency unavailable");
  return { nodeId: "searching", path: ["results", index] };
}

export const readResolvedIdentityTask = defineTask(ReadResolvedIdentity, {
  sessions: [],
  async run({ input, ctx }) {
    const output = resolvePersonLookupIdentity(input);
    const candidates = output.candidateEids.length;
    if (output.method === "no-match" && output.crmErrorCode !== null) {
      ctx.log.info("Identity cross-check", { code: output.crmErrorCode, candidates });
    } else {
      ctx.log.info("Identity cross-check", { method: output.method, candidates });
    }
    const aliases = new Map<string, NonNullable<DataPoint["aliases"]>>();
    if (output.selected !== null) {
      const source = selectedSource(input, output.selected);
      aliases.set("selected", [{ path: [], source: { kind: "dependency", nodeId: source.nodeId, path: source.path } }]);
    }
    if (input.crm?.state === "checked") {
      if (output.crmRecord !== null) {
        const index = input.crm.records.indexOf(output.crmRecord);
        if (index < 0) throw new Error("observation alias CRM dependency unavailable");
        aliases.set("crmRecord", [{ path: [], source: { kind: "dependency", nodeId: "cross-verify", path: ["records", index] } }]);
        if (output.crmIdentity !== null) aliases.set("crmIdentity", Object.keys(output.crmIdentity).map(field => ({ path: [field], source: { kind: "dependency" as const, nodeId: "cross-verify", path: ["records", index, field] } })));
      }
      if (output.unselectedCrmRecords === input.crm.records) aliases.set("unselectedCrmRecords", [{ path: [], source: { kind: "dependency", nodeId: "cross-verify", path: ["records"] } }]);
    }
    ctx.recordData(Object.entries(output).map(([field, value]) => ({ direction: "read" as const, field, value,
      ...(aliases.has(field) ? { aliases: aliases.get(field) } : {}) })));
    return output;
  },
});
