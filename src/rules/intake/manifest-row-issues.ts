import type { z } from "zod";
import type {
  IntakeManifestTotalsSchema,
  SourceRowDispositionSchema,
  ValidRowSchema,
} from "../../models/intake/manifest.js";

interface IntakeManifestRowFacts {
  readonly totals: z.infer<typeof IntakeManifestTotalsSchema>;
  readonly sourceRowDispositions: readonly z.infer<typeof SourceRowDispositionSchema>[];
  readonly validRows: readonly z.infer<typeof ValidRowSchema>[];
}

interface IntakeManifestRowIssue {
  readonly message: string;
  readonly path: readonly (string | number)[];
}

function checkDisposition(row: IntakeManifestRowFacts["sourceRowDispositions"][number], issue: (message: string) => void) {
  if (row.disposition === "valid") {
    if (row.itemId === undefined) issue(`source row ${String(row.sourceRow)} is valid but names no item`);
    if (row.currentRejectIds.length > 0) {
      issue(`source row ${String(row.sourceRow)} is valid but still carries a current rejection`);
    }
  }
  if (row.disposition === "rejected") {
    if (row.currentRejectIds.length === 0) {
      issue(`source row ${String(row.sourceRow)} is rejected but names no current rejection`);
    }
    if (row.itemId !== undefined) issue(`source row ${String(row.sourceRow)} is rejected but names an item`);
  }
  if (row.disposition === "excluded") {
    if (row.itemId !== undefined) issue(`source row ${String(row.sourceRow)} is excluded but names an item`);
    if (row.currentRejectIds.length > 0) {
      issue(`source row ${String(row.sourceRow)} is excluded but still carries a current rejection`);
    }
  }
}

function checkParsedRows(manifest: IntakeManifestRowFacts, issue: (message: string) => void) {
  const rows = manifest.sourceRowDispositions;
  const validRowNumbers = new Set(manifest.validRows.map((row) => row.sourceRow));
  if (validRowNumbers.size !== manifest.validRows.length) issue("validRows repeats a source row");
  const validItemIds = new Set(manifest.validRows.map((row) => row.itemId));
  if (validItemIds.size !== manifest.validRows.length) issue("validRows repeats a stable item identity");
  for (const row of rows) {
    if (row.disposition === "valid" && !validRowNumbers.has(row.sourceRow)) {
      issue(`source row ${String(row.sourceRow)} is valid but has no parsed input`);
    }
  }
  for (const valid of manifest.validRows) {
    const disposition = rows.find((row) => row.sourceRow === valid.sourceRow);
    if (disposition?.disposition !== "valid") {
      issue(`validRows carries source row ${String(valid.sourceRow)}, which is not currently valid`);
    } else if (disposition.itemId !== valid.itemId) {
      issue(`source row ${String(valid.sourceRow)} names a different item than its parsed input does`);
    }
  }
}

export function intakeManifestRowIssues(manifest: IntakeManifestRowFacts): readonly IntakeManifestRowIssue[] {
  const issues: IntakeManifestRowIssue[] = [];
  const issue = (message: string, path: readonly (string | number)[] = []): void => {
    issues.push({ message, path });
  };

  const rows = manifest.sourceRowDispositions;
  const seen = new Set<number>();
  for (const row of rows) {
    if (seen.has(row.sourceRow)) issue(`source row ${String(row.sourceRow)} has more than one disposition`);
    seen.add(row.sourceRow);
    if (row.sourceRow > manifest.totals.sourceRows) {
      issue(`source row ${String(row.sourceRow)} is beyond the file's ${String(manifest.totals.sourceRows)} rows`);
    }
    checkDisposition(row, issue);
  }
  if (rows.length !== manifest.totals.sourceRows) {
    issue(`${String(rows.length)} dispositions cover a file of ${String(manifest.totals.sourceRows)} rows`);
  }
  for (let row = 1; row <= manifest.totals.sourceRows; row += 1) {
    if (!seen.has(row)) issue(`source row ${String(row)} has no disposition`);
  }

  const derived = {
    valid: rows.filter((row) => row.disposition === "valid").length,
    rejected: rows.filter((row) => row.disposition === "rejected").length,
    excluded: rows.filter((row) => row.disposition === "excluded").length,
  };
  if (manifest.totals.valid !== derived.valid) {
    issue(`totals.valid ${String(manifest.totals.valid)} disagrees with ${String(derived.valid)} valid dispositions`, ["totals", "valid"]);
  }
  if (manifest.totals.rejected !== derived.rejected) {
    issue(`totals.rejected ${String(manifest.totals.rejected)} disagrees with ${String(derived.rejected)} rejected dispositions`, ["totals", "rejected"]);
  }
  if (manifest.totals.excluded !== derived.excluded) {
    issue(`totals.excluded ${String(manifest.totals.excluded)} disagrees with ${String(derived.excluded)} excluded dispositions`, ["totals", "excluded"]);
  }

  checkParsedRows(manifest, issue);
  return issues;
}
