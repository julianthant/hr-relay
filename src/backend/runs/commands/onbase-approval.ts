import type { OcrApprovedSnapshot, OcrReviewRevision } from "../../../models/ocr/review.js";
import { ocrRecordSourcePages } from "../../../models/ocr/review-record.js";
import type { RunRecord } from "../../../models/run/record.js";
import { onbaseImportKeyPrefix } from "../../../models/systems/onbase/import-document.js";
import { OnbaseCommitImport } from "../../../models/systems/onbase/upload-import.js";
import { EmergencyContactInputSchema } from "../../../models/workflows/emergency-contact/input.js";
import { OnbaseWorkflowCanonicalInputSchema } from "../../../models/workflows/onbase/input.js";
import { approvedOnbasePage } from "../../../models/workflows/onbase-import/approved-page.js";
import { ONBASE_IMPORT_WORKFLOW_ID, OnbaseImportInputSchema } from "../../../models/workflows/onbase-import/input.js";
import { EidSchema, FingerprintSchema } from "../../../rules/identity/ids.js";
import { sha256Hex } from "../../../rules/validation/sha256.js";
import type { WriteIntentRecord } from "../../../rules/write-safety/write-safety.js";
import { deriveItemId } from "../../../rules/identity/logical-item.js";
import { OcrReviewRefusedError } from "../../processing/ocr/review-authority.js";
import { UnreadableWrite } from "../../storage/sqlite/subject-writes.js";
import type { AuthorityRepositories } from "../../storage/sqlite/authority-repositories.js";

const importWorkflows = [ONBASE_IMPORT_WORKFLOW_ID, "onbase-import-members"];

type Claims = Map<number, Set<string>>;

function conflicts(selected: Claims, sourcePage: number, ucpathId: string) {
  const owners = selected.get(sourcePage);
  return owners !== undefined && (owners.size !== 1 || !owners.has(ucpathId));
}

function recordedPage(intent: WriteIntentRecord) {
  const [owner, , digest, page] = intent.idempotencyKey.split("|");
  const employee = EidSchema.safeParse(owner?.slice("onbase:".length));
  const document = FingerprintSchema.safeParse(digest);
  const sourcePage = Number(page);
  if (!employee.success || !document.success || !Number.isSafeInteger(sourcePage) || sourcePage < 1
    || intent.idempotencyKey !== `${onbaseImportKeyPrefix(employee.data)}${document.data}|${sourcePage}`) throw new OcrReviewRefusedError();
  const matchKey = `onbase:${sha256Hex(JSON.stringify([employee.data, document.data, sourcePage]))}`;
  if (deriveItemId(intent.workflowId, matchKey) !== intent.itemId) throw new OcrReviewRefusedError();
  return { sourcePage, ucpathId: employee.data, digest: document.data };
}

function recordedImports(repositories: AuthorityRepositories) {
  try {
    return repositories.writeIntents.listBySystem("onbase", "recorded", OnbaseCommitImport.id);
  } catch (error) {
    if (error instanceof UnreadableWrite) throw new OcrReviewRefusedError();
    throw error;
  }
}

function assertRecordedClaims(repositories: AuthorityRepositories, sha256: string, selected: Claims) {
  const intents = recordedImports(repositories);
  for (const intent of intents) {
    if (intent.status === "retryable") continue;
    const occurrence = intent.status === "observed-present" ? undefined : intent.occurrence;
    const original = occurrence === undefined ? intent : intents.find(other => other.idempotencyKeyDigest === occurrence.businessKeyDigest);
    if (original === undefined || original.itemId !== intent.itemId) throw new OcrReviewRefusedError();
    const { sourcePage, ucpathId, digest } = recordedPage(original);
    if (digest === sha256 && conflicts(selected, sourcePage, ucpathId)) throw new OcrReviewRefusedError();
  }
}

function holdsPage(repositories: AuthorityRepositories, child: RunRecord) {
  if (child.lifecycle.state !== "terminal" || child.lifecycle.outcome === "done") return true;
  return repositories.writeIntents.listByRun(child.envelope.runId).some(intent => intent.status !== "retryable");
}

function assertPriorClaims(repositories: AuthorityRepositories, prior: RunRecord, selected: Claims) {
  for (const child of repositories.runs.listChildren(prior.envelope.runId)) {
    if (child.envelope.workflow === "onbase") {
      const { sourcePage, ucpathId } = OnbaseWorkflowCanonicalInputSchema.parse(child.input.parsed.value);
      if (conflicts(selected, sourcePage, ucpathId) && holdsPage(repositories, child)) throw new OcrReviewRefusedError();
    }
    if (child.envelope.workflow === "ocr" && prior.lifecycle.state !== "terminal") {
      assertPendingClaims(repositories, child, selected, prior);
    }
  }
}

function contactInput(run: RunRecord) {
  if (run.envelope.dryRun || !["emergency-contact", "emergency-contact-members"].includes(run.envelope.workflow)) return;
  if (run.envelope.stepOmissions?.some(entry => entry.workflow === "emergency-contact-member" && entry.step === "onbase-filing"
    || entry.workflow === undefined && entry.step === "members")) return;
  const input = EmergencyContactInputSchema.safeParse(run.input.parsed.value);
  if (!input.success) throw new OcrReviewRefusedError();
  return input.data.onbaseFiling === "file" ? input.data : undefined;
}

function approvalClaims(host: RunRecord, revision: OcrReviewRevision, snapshot: OcrApprovedSnapshot) {
  const contact = contactInput(host);
  if (contact === undefined && !importWorkflows.includes(host.envelope.workflow)) return;
  const { document, readingId } = contact ?? OnbaseImportInputSchema.parse(host.input.parsed.value);
  const { review } = revision.seed;
  if (review.accounting.readingId !== readingId || review.accounting.manifest.document.sha256 !== document.sha256) throw new OcrReviewRefusedError();
  const active = revision.records.filter(record => !record.discarded);
  const selected: Claims = new Map();
  for (const record of snapshot.records) {
    const page = contact === undefined ? approvedOnbasePage(document, record, review, active)
      : { sourcePage: ocrRecordSourcePages(review.records, record)[0], ucpathId: record.assertedEid };
    if (page?.sourcePage === undefined || page.ucpathId === null) throw new OcrReviewRefusedError();
    const owners = selected.get(page.sourcePage) ?? new Set<string>();
    owners.add(page.ucpathId);
    selected.set(page.sourcePage, owners);
  }
  return { document, selected };
}

function assertPendingClaims(repositories: AuthorityRepositories, child: RunRecord, selected: Claims, prior: RunRecord) {
  for (const snapshot of repositories.ocrReviews.snapshots(child.envelope.runId)) {
    const revision = repositories.ocrReviews.revision(snapshot.sourceRunId, snapshot.revision);
    if (revision === undefined) throw new OcrReviewRefusedError();
    const claims = approvalClaims(prior, revision, snapshot);
    if (claims === undefined) throw new OcrReviewRefusedError();
    for (const [page, owners] of claims.selected) {
      if ([...owners].some(owner => conflicts(selected, page, owner))) throw new OcrReviewRefusedError();
    }
  }
}

export function assertOnbaseApproval(repositories: AuthorityRepositories, host: RunRecord, revision: OcrReviewRevision, snapshot: OcrApprovedSnapshot) {
  const claims = approvalClaims(host, revision, snapshot);
  if (claims === undefined || host.envelope.dryRun) return;
  const { document, selected } = claims;
  assertRecordedClaims(repositories, document.sha256, selected);
  for (const workflow of importWorkflows) {
    for (const prior of repositories.runs.listByItem({ workflow, itemId: deriveItemId(workflow, document.sha256) })) {
      if (prior.envelope.runId !== host.envelope.runId && !prior.envelope.dryRun) assertPriorClaims(repositories, prior, selected);
    }
  }
  for (const prior of repositories.runs.listNonTerminal()) {
    if (prior.envelope.runId === host.envelope.runId || prior.envelope.dryRun) continue;
    if (contactInput(prior)?.document.sha256 === document.sha256) assertPriorClaims(repositories, prior, selected);
    if (prior.envelope.workflow !== "onbase") continue;
    const input = OnbaseWorkflowCanonicalInputSchema.parse(prior.input.parsed.value);
    if (input.document.sha256 === document.sha256 && conflicts(selected, input.sourcePage, input.ucpathId)) throw new OcrReviewRefusedError();
  }
}
