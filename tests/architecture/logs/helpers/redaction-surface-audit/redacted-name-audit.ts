import { readFileSync } from "node:fs";
import { z } from "zod";
import { repoRelative, walkFiles } from "../../../support/helpers/guard-files.js";

export const RedactedNameWaiverSchema = z.strictObject({
  field: z.string().regex(/Redacted$/),
  reason: z.string().min(60),
});
export type RedactedNameWaiver = z.infer<typeof RedactedNameWaiverSchema>;

export const REDACTED_NAME_WAIVERS: readonly RedactedNameWaiver[] = Object.freeze(
  RedactedNameWaiverSchema.array().parse([
    {
      field: "valueRedacted",
      reason:
        "D183 finding: `ContextSectionSchema`/`ContextDataSectionSchema` name their scalar "
        + "`valueRedacted`, and src/backend/runs/queries/run-detail.ts serves the RAW recorded "
        + "value — the descriptor-declared detail patch, the stored checkpoint scalar, or a count. "
        + "That is ref dashboard-surfaces's Data rail working as designed: the operator's own loopback "
        + "surface is entitled to the values their run touched, and a digest there would answer "
        + "nothing. The NAME is the defect, not the value, and renaming a served wire field is a "
        + "ref dashboard-surfaces contract change with its own decision — recorded here so the next reader does "
        + "not mistake the suffix for a guarantee.",
    },
  ]),
);

const WAIVED_REDACTED_FIELDS: ReadonlySet<string> = new Set(
  REDACTED_NAME_WAIVERS.map(({ field }) => field),
);

export function isWaivedRedactedName(field: string): boolean {
  return WAIVED_REDACTED_FIELDS.has(field);
}

export const RedactedProducerSiteSchema = z.strictObject({
  file: z.string().min(1),
  line: z.number().int().positive(),
  field: z.string().min(1),
  text: z.string().min(1),
});
export type RedactedProducerSite = z.infer<typeof RedactedProducerSiteSchema>;

const REDACTED_ASSIGNMENT = /(?:^|[\s{,(])([A-Za-z][A-Za-z0-9]*Redacted)\s*:/;
/** A zod declaration, a TypeScript member signature, or a type-only reference. */
const DECLARATION_HINT = /\bz\.|Schema\b|:\s*(?:string|number|boolean)\b/;

export function redactedProducerSites(root: string): readonly RedactedProducerSite[] {
  const sites: RedactedProducerSite[] = [];
  for (const file of walkFiles(root)) {
    const relativePath = repoRelative(file);
    const lines = readFileSync(file, "utf8").split("\n");
    for (const [index, text] of lines.entries()) {
      const match = REDACTED_ASSIGNMENT.exec(text);
      const field = match?.[1];
      if (field === undefined) continue;
      if (DECLARATION_HINT.test(text)) continue;
      sites.push(RedactedProducerSiteSchema.parse({
        file: relativePath,
        line: index + 1,
        field,
        text: text.trim(),
      }));
    }
  }
  return Object.freeze(sites);
}

export function auditRedactedProducers(sites: readonly RedactedProducerSite[]): readonly string[] {
  return sites
    .filter(({ field }) => !WAIVED_REDACTED_FIELDS.has(field))
    .map(({ file, line, field, text }) => (
      `${file}:${String(line)} writes ${field} without a declared redaction; route the value through `
      + `redactValue under a declared classification, or waive the name in REDACTED_NAME_WAIVERS — ${text}`
    ));
}
