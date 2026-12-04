import { DiagnosticBundleWireSchema } from "../../../../../src/models/dashboard/diagnostic-bundle.js";
import { ArtifactResourceWireSchema, CapturePointerWireSchema } from "../../../../../src/models/dashboard/artifacts.js";
import { FailureRecordSchema } from "../../../../../src/models/trust/failure.js";
import { RunEvidenceReceiptSchema } from "../../../../../src/models/trust/evidence.js";
import { DiagnosticBundleSchema } from "../../../../../src/models/trust/diagnostic.js";
import { LedgerEntrySchema } from "../../../../../src/rules/runs/ledger.js";
import type { RedactionSurface, SurfaceLeafOrigin } from "./surface-contract.js";

export const runEvidenceCatalog: {
  readonly surfaces: {
    readonly diagnosticAttachmentRead: readonly RedactionSurface[];
    readonly artifactsAndCaptures: readonly RedactionSurface[];
    readonly failureAndReceipt: readonly RedactionSurface[];
    readonly durableDiagnosticBundle: readonly RedactionSurface[];
    readonly ledger: readonly RedactionSurface[];
  };
  readonly origins: {
    readonly artifactsAndCaptures: readonly SurfaceLeafOrigin[];
    readonly failureAndReceipt: readonly SurfaceLeafOrigin[];
    readonly durableDiagnosticWarnings: readonly SurfaceLeafOrigin[];
    readonly ledger: readonly SurfaceLeafOrigin[];
  };
} = {
  surfaces: {
    diagnosticAttachmentRead: [
      { id: "wire/diagnostic-bundle", egress: "operator-loopback", module: "src/models/dashboard/diagnostic-bundle.ts", schema: DiagnosticBundleWireSchema },
    ],
    artifactsAndCaptures: [
      { id: "wire/artifact-resource", egress: "operator-loopback", module: "src/models/dashboard/artifacts.ts", schema: ArtifactResourceWireSchema },

      { id: "wire/capture-pointer", egress: "operator-loopback", module: "src/models/dashboard/artifacts.ts", schema: CapturePointerWireSchema },
    ],
    failureAndReceipt: [
      { id: "durable/failure-record", egress: "durable-authority", module: "src/models/trust/failure.ts", schema: FailureRecordSchema },
      { id: "durable/evidence-receipt", egress: "durable-authority", module: "src/models/trust/evidence.ts", schema: RunEvidenceReceiptSchema },
    ],
    durableDiagnosticBundle: [
      { id: "durable/diagnostic-bundle", egress: "durable-authority", module: "src/models/trust/diagnostic.ts", schema: DiagnosticBundleSchema },
    ],
    ledger: [
      { id: "file/ledger-entry", egress: "durable-file", module: "src/rules/runs/ledger.ts", schema: LedgerEntrySchema },
    ],
  },
  origins: {
    artifactsAndCaptures: [
      { surface: "wire/artifact-resource", path: "message", origin: "repository-authored" },
      { surface: "wire/artifact-resource", path: "reason", origin: "repository-authored" },



      { surface: "wire/capture-pointer", path: "dimensions.reason", origin: "repository-authored" },
    ],
    failureAndReceipt: [
      { surface: "wire/diagnostic-bundle", path: "contents[].key", origin: "repository-authored" },
      { surface: "wire/diagnostic-bundle", path: "contents[].detail", origin: "repository-authored" },
      { surface: "wire/diagnostic-bundle", path: "contents[].mediaType", origin: "repository-authored" },
      { surface: "wire/diagnostic-bundle", path: "redaction.warnings[]", origin: "repository-authored" },

      { surface: "durable/failure-record", path: "debug.stack", origin: "external-text",
        exception: "Thrown Error stack is processed by failureDebugDetails in src/backend/runtime/execution/run-failure.ts using sanitizeDebugText before failure terminalization writes durable authority; credentials and regulated identifiers are removed." },
      { surface: "durable/failure-record", path: "debug.causes[]", origin: "external-text",
        exception: "Thrown cause messages are processed by failureDebugDetails in src/backend/runtime/execution/run-failure.ts using sanitizeDebugText before failure terminalization writes durable authority; credentials and regulated identifiers are removed." },
      { surface: "durable/failure-record", path: "causeChain[].summary", origin: "external-text",
        exception: "each cause's own thrown message, same reason as `summary` and dropped by the same advisory declaration." },
      { surface: "durable/failure-record", path: "page.titleRedacted", origin: "declared-redacted" },
      { surface: "durable/failure-record", path: "page.urlRedacted", origin: "declared-redacted" },
      { surface: "durable/failure-record", path: "remediation[].message", origin: "external-text",
        exception: "composed beside a closed `kind`, but it may quote the thrown message, so it is held to the untrusted class rather than assumed authored." },
      { surface: "durable/failure-record", path: "subject.expected.displayRedacted", origin: "declared-redacted" },
      { surface: "durable/failure-record", path: "subject.observed.displayRedacted", origin: "declared-redacted" },
      { surface: "durable/failure-record", path: "summary", origin: "external-text",
        exception: "ref operator-trust SS2.1 / D142: `error.message` verbatim is what tells the operator WHY, and the charter requires a thrown message to name the offending value. It is durable and operator-visible on purpose; the advisory drops it because that surface leaves the machine." },

      { surface: "durable/evidence-receipt", path: "decisions[].reason", origin: "repository-authored" },
      { surface: "durable/evidence-receipt", path: "input[].source.eventId", origin: "captured-hr-value" },
      { surface: "durable/evidence-receipt", path: "input[].source.sourceId", origin: "captured-hr-value" },
      { surface: "durable/evidence-receipt", path: "observations[].source.eventId", origin: "captured-hr-value" },
      { surface: "durable/evidence-receipt", path: "observations[].source.sourceId", origin: "captured-hr-value" },
      { surface: "durable/evidence-receipt", path: "output[].source.eventId", origin: "captured-hr-value" },
      { surface: "durable/evidence-receipt", path: "output[].source.sourceId", origin: "captured-hr-value" },
      { surface: "durable/evidence-receipt", path: "input[].reason", origin: "repository-authored" },
      { surface: "durable/evidence-receipt", path: "observations[].reason", origin: "repository-authored" },
      { surface: "durable/evidence-receipt", path: "output[].reason", origin: "repository-authored" },
      { surface: "durable/evidence-receipt", path: "warnings[].summary", origin: "external-text",
        exception: "src/backend/runs/provenance/evidence-receipt.ts copies `failure.summary` into the uncertainty warning; the receipt inherits the failure record's exception, not a second one." },
    ],
    durableDiagnosticWarnings: [
      { surface: "durable/diagnostic-bundle", path: "redaction.warnings[]", origin: "repository-authored" },
    ],
    ledger: [
      { surface: "file/ledger-entry", path: "payload.idempotencyKey", origin: "captured-hr-value",
        exception: "the permanent key IS the external transaction's natural identity (ref write-safety SS3); a redacted key names no transaction and the dedupe fence could not be re-derived from it." },
      { surface: "file/ledger-entry", path: "payload.proof.value", origin: "captured-hr-value",
        exception: "the schema-bound proof the external system returned is the whole content of a filed-transaction record (ref write-safety SS6). A ledger of digests proves nothing was filed. It never leaves `.tracker/ledger/`." },
    ],
  },
};
