import type { IntakeManifestWire, IntakeSessionWire } from "../../../models/intake/wire.js";
import type { IntakeStageFact } from "./intake-stage-model.js";

export type RerunMembershipRow = IntakeManifestWire["validRows"][number];
export type RerunChangedInput = Readonly<{
  itemId: string;
  beforeInputHash: string;
  afterInputHash: string;
}>;

export type RerunStage =
  | Readonly<{ kind: "none" }>
  | Readonly<{ kind: "same-plan"; manifestId: string; createdAt: string }>
  | Readonly<{
    kind: "changed";
    manifestId: string;
    createdAt: string;
    axes: readonly Readonly<{ label: string; was: string; now: string }>[];
    unchanged: number | undefined;
    mapping: "changed" | "identical";
    contract: "changed" | "identical";
    added: readonly RerunMembershipRow[];
    removed: readonly RerunMembershipRow[];
    changedInputs: readonly RerunChangedInput[];
  }>;

export function rerunStage(session: IntakeSessionWire): RerunStage {
  if (session.rerun === undefined) return { kind: "none" };
  const { rerun } = session;
  if (rerun.diff.kind === "same-plan") {
    return { kind: "same-plan", manifestId: rerun.intakeManifestId, createdAt: rerun.createdAt };
  }
  return {
    kind: "changed",
    manifestId: rerun.intakeManifestId,
    createdAt: rerun.createdAt,
    axes: rerun.diff.changes.map((change) => ({ label: RERUN_AXIS_LABEL[change.what], was: change.was, now: change.now })),
    unchanged: session.validation.state === "validated"
      ? session.validation.validRows - rerun.diff.added.length - rerun.diff.changedInputs.length
      : undefined,
    mapping: rerun.diff.changes.some((change) => change.what === "mapping") ? "changed" : "identical",
    contract: rerun.diff.changes.some((change) => change.what === "workflow-contract") ? "changed" : "identical",
    added: rerun.diff.added,
    removed: rerun.diff.removed,
    changedInputs: rerun.diff.changedInputs,
  };
}

export function rerunIdentifierFacts(stage: Exclude<RerunStage, Readonly<{ kind: "none" }>>): IntakeStageFact[] {
  const facts: IntakeStageFact[] = [{ key: "prior manifest id", value: stage.manifestId }];
  if (stage.kind === "changed") {
    for (const axis of stage.axes) {
      facts.push(
        { key: `${axis.label} — previous`, value: axis.was },
        { key: `${axis.label} — current`, value: axis.now },
      );
    }
  }
  return facts;
}

export function rerunMembershipDetailFacts(row: RerunMembershipRow): IntakeStageFact[] {
  return [
    { key: "item id", value: row.itemId },
    { key: "input hash", value: row.inputHash },
  ];
}

const RERUN_AXIS_LABEL: Record<"source-artifact" | "mapping" | "intake-projection" | "workflow-contract" | "canonical-input-schema", string> = {
  "source-artifact": "the file",
  mapping: "the mapping",
  "intake-projection": "the workflow's mappable fields",
  "workflow-contract": "the workflow contract",
  "canonical-input-schema": "the input schema",
};
