import type { OcrApprovedSnapshot, OcrReviewRevision } from "../../../models/ocr/review.js";
import type { RunRecord } from "../../../models/run/record.js";
import { onbaseImportKeyPrefix } from "../../../models/systems/onbase/import-document.js";
import { OnbaseCommitImport } from "../../../models/systems/onbase/upload-import.js";
import { OnbaseWorkflowCanonicalInputSchema } from "../../../models/workflows/onbase/input.js";
import { approvedOnbasePage } from "../../../models/workflows/onbase-import/approved-page.js";
import { ONBASE_IMPORT_WORKFLOW_ID, OnbaseImportInputSchema } from "../../../models/workflows/onbase-import/input.js";
import { deriveItemId } from "../../../rules/identity/logical-item.js";
import { OcrReviewRefusedError } from "../../processing/ocr/review-authority.js";
import type { AuthorityRepositories } from "../../storage/sqlite/authority-repositories.js";

const importWorkflows = [ONBASE_IMPORT_WORKFLOW_ID, "onbase-import-members"];

function assertRecordedClaims(repositories: AuthorityRepositories, sha256: string, selected: ReadonlyMap<number, string>) {
  for (const intent of repositories.writeIntents.listBySystem("onbase", "recorded", OnbaseCommitImport.id)) {
    if (intent.status === "retryable") continue;
    const [, , digest, page] = intent.idempotencyKey.split("|");
    if (digest !== sha256) continue;
    const sourcePage = Number(page);
    if (!Number.isSafeInteger(sourcePage) || sourcePage < 1) throw new OcrReviewRefusedError();
    const ucpathId = selected.get(sourcePage);
    if (ucpathId !== undefined && !intent.idempotencyKey.startsWith(onbaseImportKeyPrefix(ucpathId))) throw new OcrReviewRefusedError();
  }
}

function holdsPage(repositories: AuthorityRepositories, child: RunRecord) {
  if (child.lifecycle.state !== "terminal" || child.lifecycle.outcome === "done") return true;
  return repositories.writeIntents.listByRun(child.envelope.runId).some(intent => intent.status !== "retryable");
}

function assertPriorClaims(repositories: AuthorityRepositories, prior: RunRecord, selected: ReadonlyMap<number, string>) {
  for (const child of repositories.runs.listChildren(prior.envelope.runId)) {
    if (child.envelope.workflow === "onbase") {
      const { sourcePage, ucpathId } = OnbaseWorkflowCanonicalInputSchema.parse(child.input.parsed.value);
      const employee = selected.get(sourcePage);
      if (employee !== undefined && employee !== ucpathId && holdsPage(repositories, child)) throw new OcrReviewRefusedError();
    }
    if (child.envelope.workflow === "ocr" && prior.lifecycle.state !== "terminal") {
      assertPendingClaims(repositories, child, selected);
    }
  }
}

function assertPendingClaims(repositories: AuthorityRepositories, child: RunRecord, selected: ReadonlyMap<number, string>) {
  for (const snapshot of repositories.ocrReviews.snapshots(child.envelope.runId)) {
    const revision = repositories.ocrReviews.revision(snapshot.sourceRunId, snapshot.revision);
    if (revision === undefined) throw new OcrReviewRefusedError();
    const { review } = revision.seed;
    for (const record of snapshot.records) {
      const page = approvedOnbasePage(review.accounting.manifest.document, record, review, snapshot.records);
      if (page === undefined) throw new OcrReviewRefusedError();
      const employee = selected.get(page.sourcePage);
      if (employee !== undefined && employee !== page.ucpathId) throw new OcrReviewRefusedError();
    }
  }
}

export function assertOnbaseApproval(repositories: AuthorityRepositories, host: RunRecord, revision: OcrReviewRevision, snapshot: OcrApprovedSnapshot) {
  if (!importWorkflows.includes(host.envelope.workflow)) return;
  const { document, readingId } = OnbaseImportInputSchema.parse(host.input.parsed.value);
  const { review } = revision.seed;
  if (review.accounting.readingId !== readingId) throw new OcrReviewRefusedError();
  const active = revision.records.filter(record => !record.discarded);
  const selected = new Map<number, string>();
  for (const record of snapshot.records) {
    const page = approvedOnbasePage(document, record, review, active);
    if (page === undefined) throw new OcrReviewRefusedError();
    selected.set(page.sourcePage, page.ucpathId);
  }
  assertRecordedClaims(repositories, document.sha256, selected);
  for (const workflow of importWorkflows) {
    for (const prior of repositories.runs.listByItem({ workflow, itemId: deriveItemId(workflow, document.sha256) })) {
      if (prior.envelope.runId !== host.envelope.runId && !prior.envelope.dryRun) assertPriorClaims(repositories, prior, selected);
    }
  }
}
