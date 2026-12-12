import { ContractFieldPathSchema } from "../../../models/task/task-contract.js";
import { contractSchemaLeaves } from "../../../models/validation/contract-boundary.js";
import type { AnyTaskContract } from "../../../models/task/task-contract.js";
import {
  ExplorerFreshnessWireSchema,
  ExplorerProvenanceWireSchema,
  type ExplorerContractFieldWire,
  type ExplorerFieldRecordedWire,
  type ExplorerFreshnessWire,
  type ExplorerProvenanceWire,
  type ExplorerSubjectWire,
  type ExplorerWriteSafetyWire,
} from "../../../models/dashboard/explorer.js";

export function freshnessWire(policy: unknown): ExplorerFreshnessWire | undefined {
  if (policy === undefined) return undefined;
  const value = policy as {
    defaultMaxAgeMs: number;
    defaultOverride?: "forbidden" | "audited";
    byField?: readonly { path: string; maxAgeMs: number; override?: "forbidden" | "audited" }[];
  };
  const limit = (ms: number): number | "unbounded" => (Number.isFinite(ms) ? ms : "unbounded");
  return ExplorerFreshnessWireSchema.parse({
    defaultMaxAge: limit(value.defaultMaxAgeMs),
    ...(value.defaultOverride === undefined ? {} : { defaultOverride: value.defaultOverride }),
    byField: (value.byField ?? []).map((rule) => ({
      path: rule.path,
      maxAge: limit(rule.maxAgeMs),
      ...(rule.override === undefined ? {} : { override: rule.override }),
    })),
  });
}

export function provenanceWire(policy: unknown): ExplorerProvenanceWire | undefined {
  if (policy === undefined) return undefined;
  const value = policy as {
    default: "live" | "derived";
    byField?: readonly { path: string; source: "live" | "derived" }[];
  };
  return ExplorerProvenanceWireSchema.parse({
    default: value.default,
    byField: [...(value.byField ?? [])],
  });
}

export function subjectWire(contract: AnyTaskContract): ExplorerSubjectWire {
  const subject = contract.subject;
  if (subject.kind === "none") {
    return {
      kind: "none",
      ...(subject.reason === undefined ? {} : { reason: subject.reason }),
      ...(subject.reviewedReasonId === undefined
        ? {}
        : { reviewedReasonId: String(subject.reviewedReasonId) }),
    };
  }
  return {
    kind: subject.kind,
    fromInput: subject.expected.fromInput,
    identity: subject.expected.identity,
    observe: subject.observe,
    match: subject.match,
    requiredAt: subject.requiredAt,
  };
}

export function writeSafetyWire(contract: AnyTaskContract): ExplorerWriteSafetyWire | undefined {
  if (contract.effect !== "commit") return undefined;
  const safety = contract.writeSafety;
  const completion = safety.completion;
  const absence = safety.idempotency.recoveryAbsence;
  return {
    completionKind: completion.kind,
    ...(completion.kind === "receipt" ? {} : { verifyTaskId: completion.verify.taskId }),
    probeTaskId: safety.idempotency.probe.taskId,
    recoveryAbsence: {
      kind: "operator-only",
      reason: absence.kind === "operator-only"
        ? absence.reason
        : "The operator must resolve an unconfirmed write before another attempt.",
    },
    ...(completion.kind === "upload-verify" && completion.unverifiableByPage !== undefined
      ? {
        unverifiableByPage: {
          policy: completion.unverifiableByPage.policy,
          reason: completion.unverifiableByPage.reason,
        },
      }
      : {}),
  };
}

function fieldFreshness(
  freshness: ExplorerFreshnessWire | undefined,
  path: string,
): Readonly<{ maxAge: ExplorerFreshnessWire["defaultMaxAge"]; override?: "forbidden" | "audited" }> | undefined {
  if (freshness === undefined) return undefined;
  const rule = freshness.byField.find((entry) => String(entry.path) === path);
  const override = rule?.override ?? freshness.defaultOverride;
  return {
    maxAge: rule?.maxAge ?? freshness.defaultMaxAge,
    ...(override === undefined ? {} : { override }),
  };
}

function fieldProvenance(
  provenance: ExplorerProvenanceWire | undefined,
  path: string,
): "live" | "derived" | undefined {
  if (provenance === undefined) return undefined;
  const matching = [...provenance.byField]
    .filter((entry) => path === String(entry.path) || path.startsWith(`${String(entry.path)}.`))
    .sort((left, right) => String(right.path).length - String(left.path).length)[0];
  return matching?.source ?? provenance.default;
}

const INPUT_BINDING_REASON: Record<"read" | "prepare" | "commit", string> = {
  read: "the graph binds this value from the run's input and its upstream outputs — it is the query, not an observation",
  prepare: "the graph binds this value and the prepare arm stages it onto the page — it is not an observation",
  commit: "the graph binds this value and the commit arm writes it — it is not an observation",
};

function recordedOutput(
  contract: AnyTaskContract,
  freshness: ExplorerFreshnessWire | undefined,
  provenance: ExplorerProvenanceWire | undefined,
  path: string,
): ExplorerFieldRecordedWire {
  const effect = contract.effect;
  if (effect === "prepare") {
    return {
      state: "not-recorded",
      reason: "the prepare arm's checkpoint is in-memory-only, so nothing durable holds this field",
    };
  }
  if (effect === "commit") {
    return {
      state: "checkpointed",
      reason: "the transaction outcome checkpoint stores this arm's whole output envelope",
    };
  }
  const source = fieldProvenance(provenance, path);
  const bound = fieldFreshness(freshness, path);
  if (source === undefined || bound === undefined) {
    return {
      state: "unknown",
      reason: source === undefined
        ? "this read contract declares no provenance policy, so nothing states how the field is observed"
        : "this read contract declares no freshness policy, so nothing states how old the observation may be",
    };
  }
  return {
    state: "observed",
    source,
    maxAge: bound.maxAge,
    ...(bound.override === undefined ? {} : { override: bound.override }),
  };
}

export function contractFieldWires(
  contract: AnyTaskContract,
  freshness: ExplorerFreshnessWire | undefined,
  provenance: ExplorerProvenanceWire | undefined,
): readonly ExplorerContractFieldWire[] {
  const effect = contract.effect;
  return [
    ...contractSchemaLeaves(contract.input).map((leaf) => ({
      ...leaf,
      side: "input" as const,
      recorded: { state: "bound" as const, reason: INPUT_BINDING_REASON[effect] },
    })),
    ...contractSchemaLeaves(contract.output).map((leaf) => ({
      ...leaf,
      side: "output" as const,
      recorded: recordedOutput(contract, freshness, provenance, leaf.path),
    })),
  ].map((leaf) => ({
    path: ContractFieldPathSchema.parse(leaf.path),
    side: leaf.side,
    kind: leaf.kind,
    presence: leaf.presence,
    ...(leaf.options === undefined ? {} : { options: [...leaf.options] }),
    recorded: leaf.recorded,
  }));
}
