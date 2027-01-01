import { initialOcrReviewRecords, ocrRecordName } from "../../../models/ocr/review.js";
import { ocrRecordSourcePages, type OcrReviewRecord } from "../../../models/ocr/review-record.js";
import type { RunRecord } from "../../../models/run/record.js";
import { OcrApprovalReferenceSchema } from "../../../models/workflows/ocr/result.js";
import type { OcrReviewSeed } from "../../../models/workflows/ocr/review-seed.js";
import type { AuthorityRepositories } from "../../storage/sqlite/authority-repositories.js";
import { readOcrSnapshotsAuthority, type readOcrReviewAuthority } from "../lifecycle/ocr-review-authority.js";
import type { WorkflowRecords } from "../../../workflow-kit/records-declaration.js";
import { dailyRecordIdentityRestricted } from "./daily-records-subject.js";

export type DailyOcrRecordFact = {
  readonly discarded: boolean;
  readonly assertedEid: string | null;
  readonly lookupEid: string | null;
  readonly sourcePage: number | null;
  readonly label: string | null;
};

export type DailyOcrFacts = {
  readonly records: ReadonlyMap<string, DailyOcrRecordFact>;
  readonly selectedRecordIds: ReadonlySet<string> | undefined;
  readonly protectedSubject: boolean;
};

type Review = ReturnType<typeof readOcrReviewAuthority>;
type SeedRecord = Pick<OcrReviewRecord, "recordId" | "fields" | "assertedEid" | "discarded" | "provenance">;

function approvedSelection(repositories: AuthorityRepositories, ocrRun: RunRecord, review: NonNullable<Review>) {
  const snapshots = readOcrSnapshotsAuthority(repositories, review);
  if (snapshots.length === 0) return undefined;
  const terminal = ocrRun.lifecycle.state === "terminal" ? repositories.runResults.get(ocrRun.envelope.runId) : undefined;
  const value = terminal?.result.value;
  const reference = typeof value === "object" && value !== null
    ? OcrApprovalReferenceSchema.safeParse(Reflect.get(value, "approvedSnapshot")) : undefined;
  const matched = reference?.success ? snapshots.find(snapshot => snapshot.snapshotId === reference.data.snapshotId) : snapshots.at(-1);
  return matched === undefined ? undefined : new Set(matched.selectedRecordIds);
}

function recordPage(seed: OcrReviewSeed, record: SeedRecord) {
  if (record.provenance !== undefined || seed.records.some(source => source.recordId === record.recordId)) {
    return ocrRecordSourcePages(seed.records, record)[0] ?? null;
  }
  return null;
}

export function dailyOcrFacts({ repositories, owner, seed, review, completed, publishedLookupRunIds, records }: {
  repositories: AuthorityRepositories; owner: RunRecord; seed: OcrReviewSeed | undefined;
  review: Review; records?: WorkflowRecords; publishedLookupRunIds?: ReadonlySet<string>; completed: Parameters<typeof initialOcrReviewRecords>[0]["identities"];
}): DailyOcrFacts {
  const lookupSeed = review === undefined
    ? seed === undefined ? undefined : { review: seed, identities: completed }
    : review.revision.seed;
  const lookup = new Map((lookupSeed === undefined ? [] : initialOcrReviewRecords(lookupSeed))
    .map(record => [record.recordId, record.assertedEid]));
  const unverified = new Set(lookupSeed?.identities.flatMap(identity => {
    if (publishedLookupRunIds?.has(identity.outcome.runId) !== true) return identity.recordIds;
    const child = repositories.runs.get(identity.outcome.runId);
    return child === undefined || dailyRecordIdentityRestricted(child)
      || records?.of(child.envelope.workflow)?.lookupIdentityVerified?.(child) === false
      ? identity.recordIds : [];
  }) ?? []);
  const current: readonly SeedRecord[] = review === undefined
    ? (seed?.records ?? []).map(record => ({ recordId: record.recordId, fields: record.fields, assertedEid: lookup.get(record.recordId) ?? null,
      discarded: false }))
    : review.revision.records;
  const pageSeed = seed ?? review?.revision.seed.review;
  return {
    records: new Map(current.map(record => [record.recordId, {
      discarded: record.discarded,
      assertedEid: record.assertedEid,
      lookupEid: unverified.has(record.recordId) ? null : lookup.get(record.recordId) ?? null,
      sourcePage: pageSeed === undefined ? null : recordPage(pageSeed, record),
      label: ocrRecordName(record.fields),
    }])),
    selectedRecordIds: review === undefined ? undefined : approvedSelection(repositories, owner, review),
    protectedSubject: dailyRecordIdentityRestricted(owner),
  };
}
