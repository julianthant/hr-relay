import { canonicalJsonStringify, type JsonObject, type JsonValue } from "../../../rules/validation/canonical-json.js";
import type { IntakeSessionWire } from "../../../models/intake/wire.js";
import { shortHash } from "../shared/status/format.js";
import { formatTime } from "../../lib/date-format.js";
import { sourceLabel } from "./intake-model.js";

export type IntakeStageFact = { key: string; value: string };

export type ManifestStageRow = Readonly<{
  sourceRow: number;
  disposition: "valid" | "rejected" | "excluded";
  tone: "success" | "danger" | "neutral";
  itemId: string | undefined;
  inputHash: string | undefined;
  rejectIds: readonly string[];
  parsedInput: string;
}>;

export type ManifestStage =
  | Readonly<{ kind: "unavailable" }>
  | Readonly<{ kind: "reserved"; manifestId: string }>
  | Readonly<{
    kind: "terminal";
    manifestId: string;
    facts: IntakeStageFact[];
    rows: ManifestStageRow[];
  }>;

export function manifestFacts(session: IntakeSessionWire): IntakeStageFact[] {
  const stage = manifestStage(session);
  return stage.kind === "terminal" ? stage.facts : [];
}

export function manifestIdentifierFacts(session: IntakeSessionWire): IntakeStageFact[] {
  const stage = manifestStage(session);
  if (stage.kind === "reserved") return [{ key: "reserved manifest id", value: stage.manifestId }];
  if (stage.kind === "unavailable") return [];
  const manifest = terminalManifest(session);
  return [
    { key: "plan id", value: stage.manifestId },
    { key: "source sha256", value: session.artifact.sha256 },
    { key: "artifact id", value: session.artifact.id },
    { key: "mapping version", value: manifest.mappingFingerprint },
    { key: "mapping snapshot", value: manifest.mappingSnapshotHash },
    { key: "mappable fields", value: manifest.intakeProjectionFingerprint },
    { key: "workflow contract", value: manifest.workflowContractFingerprint },
    { key: "input schema", value: manifest.canonicalInputSchemaHash },
  ];
}

export function manifestRowDetailFacts(row: ManifestStageRow): IntakeStageFact[] {
  const facts: IntakeStageFact[] = [];
  if (row.itemId !== undefined) facts.push({ key: "item id", value: row.itemId });
  if (row.inputHash !== undefined) facts.push({ key: "input hash", value: row.inputHash });
  if (row.rejectIds.length > 0) facts.push({ key: "rejects", value: row.rejectIds.join(", ") });
  else facts.push({ key: "parsed input", value: row.parsedInput });
  return facts;
}

export function manifestStage(session: IntakeSessionWire): ManifestStage {
  if (session.state !== "enqueued") {
    return session.reservedManifestId === undefined
      ? { kind: "unavailable" }
      : { kind: "reserved", manifestId: session.reservedManifestId };
  }

  const manifest = terminalManifest(session);
  const validBySourceRow = new Map(manifest.validRows.map((row) => [row.sourceRow, row]));
  return {
    kind: "terminal",
    manifestId: manifest.manifestId,
    facts: [
      { key: "plan id", value: abbreviated(manifest.manifestId) },
      { key: "source", value: `${sourceLabel(session)} · sha ${session.artifact.sha256.slice(0, 12)}` },
      { key: "artifact", value: abbreviated(session.artifact.id) },
      { key: "mapping version", value: abbreviated(manifest.mappingFingerprint) },
      { key: "mapping snapshot", value: abbreviated(manifest.mappingSnapshotHash) },
      { key: "mappable fields", value: abbreviated(manifest.intakeProjectionFingerprint) },
      { key: "workflow contract", value: abbreviated(manifest.workflowContractFingerprint) },
      { key: "input schema", value: abbreviated(manifest.canonicalInputSchemaHash) },
      { key: "created", value: formatTime(manifest.createdAt) },
      { key: "totals", value: manifestTotalsText(manifest.totals) },
    ],
    rows: manifest.sourceRowDispositions.map((disposition) => {
      const valid = validBySourceRow.get(disposition.sourceRow);
      return {
        sourceRow: disposition.sourceRow,
        disposition: disposition.disposition,
        tone: disposition.disposition === "valid" ? "success" : disposition.disposition === "rejected" ? "danger" : "neutral",
        itemId: disposition.itemId,
        inputHash: valid?.inputHash,
        rejectIds: disposition.currentRejectIds,
        parsedInput: valid === undefined
          ? disposition.currentRejectIds.length === 0 ? "—" : `rejects: ${disposition.currentRejectIds.map(abbreviated).join(", ")}`
          : parsedInputText(valid.parsedInput),
      };
    }),
  };
}

function terminalManifest(session: IntakeSessionWire): NonNullable<IntakeSessionWire["manifest"]> {
  if (session.manifest === undefined) {
    throw new Error(`enqueued intake session ${session.intakeSessionId} carries no terminal manifest`);
  }
  if (session.intakeManifestId === undefined) {
    throw new Error(`enqueued intake session ${session.intakeSessionId} carries no committed manifest id`);
  }
  if (session.manifest.manifestId !== session.intakeManifestId) {
    throw new Error(`enqueued intake session ${session.intakeSessionId} disagrees with its terminal manifest id`);
  }
  return session.manifest;
}

export function abbreviated(value: string): string {
  return `${shortHash(value)}…`;
}

function manifestTotalsText(totals: NonNullable<IntakeSessionWire["manifest"]>["totals"]): string {
  return `${String(totals.sourceRows)} rows · ${String(totals.valid)} valid · ${String(totals.rejected)} rejected · ${String(totals.excluded)} excluded · ${String(totals.corrected)} corrected`;
}

function parsedInputText(input: JsonValue): string {
  if (isJsonObject(input)) {
    return Object.entries(input)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, value]) => `${key}=${jsonValueText(value)}`)
      .join(" · ");
  }
  return canonicalJsonStringify(input);
}

function jsonValueText(value: JsonValue): string {
  return typeof value === "string" ? value : canonicalJsonStringify(value);
}

function isJsonObject(value: JsonValue): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
