import { z } from "zod";
import { decodeWorkbookReference } from "../../models/processing/workbooks/read-reference.js";
import { ELECTION_ROSTER_ID, EmployeeElectionSchema } from "../../models/workflows/kronos-pay-rule/election.js";
import type { ElectionReadInput } from "../../models/workflows/kronos-pay-rule/read-election.js";
import { EidSchema } from "../identity/ids.js";

const textCell = z.string().nullable().transform(value => value?.trim() ?? "");
const cells = z.strictObject({
  eid: z.union([z.string(), z.number().int()]).transform(value => String(value).trim()).pipe(EidSchema),
  fullName: z.string().trim().min(1),
  "roster.unionCode": textCell,
  "roster.ukgPayRule": textCell,
  "roster.currentElection": textCell,
  "roster.july2026Election": textCell,
  "roster.july2026Updated": textCell,
});

export function readElectionRow({ emplId, sources }: ElectionReadInput) {
  const candidates = sources.flatMap(source => {
    const { snapshot } = decodeWorkbookReference(source.reference);
    if (snapshot.type.id !== ELECTION_ROSTER_ID || snapshot.type.keyFieldId !== "eid") throw new Error("Wrong overtime election roster");
    const row = snapshot.rows.find(entry => entry.key === emplId);
    if (row === undefined) throw new Error("Roster does not include the requested key");
    return row.matches.map(match => match.values);
  });
  const [values] = z.tuple([cells]).parse(candidates);
  if (values.eid !== emplId) throw new Error("Roster row and requested employee disagree");
  return EmployeeElectionSchema.parse({
    emplId, name: values.fullName, unionCode: values["roster.unionCode"], currentPayRule: values["roster.ukgPayRule"],
    election: values["roster.july2026Election"], alreadyUpdated: values["roster.july2026Updated"],
  });
}
