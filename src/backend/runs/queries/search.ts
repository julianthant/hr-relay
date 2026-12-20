import type { Clock } from "../../../rules/time/clock.js";
import { FingerprintSchema, NonNegativeIntSchema } from "../../../rules/identity/ids.js";
import type { AnyWorkflowDescriptor } from "../../../workflow-kit/workflow.js";
import { retainedRunProtectedBindings } from "../../../models/write-safety/protected-input.js";
import type { AuthorityDatabase } from "../../storage/sqlite/authority-database.js";
import { readConfinedRun } from "../../storage/sqlite/authority-errors.js";
import { runResultCurrent } from "../../storage/sqlite/delegation-refresh.js";
import { resolveResultTitle, resolveSubjectTitle } from "../projections/run-subject-title.js";
import { CROSS_DATE_SEARCH_ORDER, CrossDateSearchPageSchema, CrossDateSearchQuerySchema, CrossDateSearchSnapshotTokenSchema, type CrossDateSearchPage, type CrossDateSearchQuery } from "../../../models/dashboard/search.js";

import { readSearchPage, servedDigest, type CrossDateSearchAuthoritySnapshot } from "./search-pages.js";
import {
  CrossDateSearchSelectionQuerySchema, CursorSigningKeySchema, snapshotTokenRefusal, queryHashOf,
  CURSOR_ENVELOPE, SNAPSHOT_TOKEN_ENVELOPE, encodeSearchToken, verifySearchToken,
  type CrossDateSearchCursorPayload, type CrossDateSearchSnapshotTokenPayload,
} from "./search-tokens.js";
export { withSearchSelectionRefusals, rethrowSearchLaneError } from "./search-tokens.js";

interface CrossDateSearchDescriptorView {
  readonly id: string;
  readonly label: string;
  readonly code: string;
  readonly category: string;
}

export interface CrossDateSearchQueryDeps {
  readonly clock: Pick<Clock, "now">;
  readonly sourceIdentity: string;
  readonly cursorSigningKey: Uint8Array;
  readonly descriptors: {
    resolve(workflowId: string): CrossDateSearchDescriptorView | undefined;
  };
  readonly registeredWorkflows?: readonly string[];
  readonly authority: {
    readSnapshot<Result>(read: (snapshot: CrossDateSearchAuthoritySnapshot) => Result): Result;
  };
}

export interface CrossDateSearchQueryService {
  search(input: unknown): CrossDateSearchPage;
  searchSelected(input: unknown, snapshotToken: unknown): CrossDateSearchPage;
}

export function createCrossDateSearchService(deps: CrossDateSearchQueryDeps, exportPageSize?: number): CrossDateSearchQueryService {
  const sourceIdentity = FingerprintSchema.parse(deps.sourceIdentity);
  const cursorSigningKey = Buffer.from(CursorSigningKeySchema.parse(deps.cursorSigningKey));
  const search = (
    query: CrossDateSearchQuery,
    selectedSnapshot?: CrossDateSearchSnapshotTokenPayload,
  ): CrossDateSearchPage => {
    const queryHash = queryHashOf(query);
    const limit = Math.min(query.limit, exportPageSize ?? query.limit);
    const cursor = query.cursor === undefined
      ? undefined
      : verifySearchToken(query.cursor, CURSOR_ENVELOPE, cursorSigningKey, { sourceIdentity, queryHash });
    const expiresAt = selectedSnapshot?.expiresAt ?? cursor?.expiresAt ?? new Date(deps.clock.now().getTime() + 15 * 60 * 1000).toISOString();
    if (Date.parse(expiresAt) <= deps.clock.now().getTime()) return snapshotTokenRefusal("search snapshot expired; run a fresh query");
    const generatedAt = selectedSnapshot?.generatedAt ?? cursor?.generatedAt ?? deps.clock.now().toISOString();
    return deps.authority.readSnapshot((snapshot) => {
      const authorityGeneration = NonNegativeIntSchema.parse(snapshot.authorityGeneration);
      if (selectedSnapshot !== undefined && selectedSnapshot.authorityGeneration !== authorityGeneration) {
        return snapshotTokenRefusal(
          `search snapshot token names authority generation ${String(selectedSnapshot.authorityGeneration)}, `
          + `but the current snapshot is generation ${String(authorityGeneration)}`,
        );
      }
      const page = readSearchPage(deps, snapshot, query, { limit, cursor, authorityGeneration });
      return servePage(page, { selectedSnapshot, cursor, authorityGeneration, queryHash, sourceIdentity, expiresAt, generatedAt, cursorSigningKey });
    });
  };
  return Object.freeze({
    search(input: unknown): CrossDateSearchPage {
      return search(CrossDateSearchQuerySchema.parse(input));
    },
    searchSelected(input: unknown, snapshotToken: unknown): CrossDateSearchPage {
      const query = CrossDateSearchSelectionQuerySchema.parse(input);
      const queryHash = queryHashOf(query);
      const selectedSnapshot = verifySearchToken(
        CrossDateSearchSnapshotTokenSchema.parse(snapshotToken),
        SNAPSHOT_TOKEN_ENVELOPE,
        cursorSigningKey,
        { sourceIdentity, queryHash },
      );
      return search(query, selectedSnapshot);
    },
  });
}

function servePage(page: ReturnType<typeof readSearchPage>, selection: {
  selectedSnapshot: CrossDateSearchSnapshotTokenPayload | undefined; cursor: CrossDateSearchCursorPayload | undefined;
  authorityGeneration: number; queryHash: string; sourceIdentity: string; expiresAt: string; generatedAt: string; cursorSigningKey: Uint8Array;
}) {
  const { selectedSnapshot, cursor, authorityGeneration, queryHash, sourceIdentity, expiresAt, generatedAt, cursorSigningKey } = selection;
  const snapshotGeneration = selectedSnapshot?.authorityGeneration ?? cursor?.authorityGeneration ?? authorityGeneration;
  const nextCursor = page.next === undefined
    ? { state: "absent" as const, reason: "the snapshot has no later matching run" }
    : {
      state: "present" as const,
      value: encodeSearchToken(CURSOR_ENVELOPE, CURSOR_ENVELOPE.payloadSchema.parse({
        version: 1,
        queryHash,
        sourceIdentity,
        authorityGeneration: snapshotGeneration,
        expiresAt,
        generatedAt,
        order: CROSS_DATE_SEARCH_ORDER,
        after: page.next,
        served: {
          generation: authorityGeneration,
          pages: (cursor?.served.pages ?? 0) + 1,
          digest: servedDigest(cursor?.served.digest ?? null, page),
        },
      }), cursorSigningKey),
    };
  return CrossDateSearchPageSchema.parse({
    wireVersion: 1,
    generatedAt,
    snapshot: {
      authorityGeneration: snapshotGeneration,
      order: CROSS_DATE_SEARCH_ORDER,
      token: CrossDateSearchSnapshotTokenSchema.parse(encodeSearchToken(SNAPSHOT_TOKEN_ENVELOPE, SNAPSHOT_TOKEN_ENVELOPE.payloadSchema.parse({
        version: 1,
        queryHash,
        sourceIdentity,
        authorityGeneration: snapshotGeneration,
        expiresAt,
        generatedAt,
        order: CROSS_DATE_SEARCH_ORDER,
      }), cursorSigningKey)),
    },
    totalMatches: page.totalMatches,
    coverage: page.coverage,
    results: page.results,
    nextCursor,
  });
}

export function storedSearchQueuedTitle(database: Pick<AuthorityDatabase, "authority">, runId: string): string | undefined {
  return database.authority.runStateFacts.admission(runId)?.title ?? undefined;
}

export function createAuthorityCrossDateSearchService(input: {
  database: AuthorityDatabase;
  sourceIdentity: string;
  clock: Pick<Clock, "now">;
  cursorSigningKey: Uint8Array;
  descriptors: { resolve(id: string): AnyWorkflowDescriptor | undefined };
  registeredWorkflows?: readonly string[];
  queuedTitle: (runId: string) => string | undefined;
  exportPageSize?: number;
}): CrossDateSearchQueryService {
  const { database, sourceIdentity, clock, cursorSigningKey, descriptors, registeredWorkflows, queuedTitle, exportPageSize } = input;
  let exportGeneration: number | undefined;
  return createCrossDateSearchService({ clock, cursorSigningKey, descriptors, sourceIdentity, ...(registeredWorkflows === undefined ? {} : { registeredWorkflows }),
    authority: { readSnapshot: read => database.withAuthorityReadSnapshot(() => read({
      authorityGeneration: exportPageSize === undefined ? database.getMeta().authorityGeneration
        : exportGeneration ??= database.getMeta().authorityGeneration,
      searchRuns: searchInput => database.authority.runs.search(searchInput),
      getRun: id => database.authority.runs.get(id),
      displayTitle: run => readConfinedRun({
        runId: run.envelope.runId,
        keyed: () => database.authority.runs.get(run.envelope.runId),
        identity: ({ envelope }) => queuedTitle(envelope.runId) ?? envelope.runId,
        read: () => {
          const { runId, workflow, itemId, shape } = run.envelope;
          const descriptor = descriptors.resolve(workflow);
          return run.displayName !== undefined && retainedRunProtectedBindings(run).length === 0 ? run.displayName : (() => {
            const receipt = descriptor?.titleProjection !== undefined && shape !== "operation"
              && runResultCurrent(run) && run.lifecycle.outcome === "done" ? database.authority.evidenceReceipts.findByRun(runId) : undefined;
            return (descriptor === undefined ? undefined : resolveResultTitle(descriptor, run, receipt))
              ?? resolveSubjectTitle(descriptor?.subjectProjection, { workflowId: workflow, itemId, runId },
                { latestCheckpoint: (workflowId, item, node, owner) => database.authority.runCheckpoints.latest(workflowId, item, node, owner) })
              ?? queuedTitle(runId) ?? runId;
          })();
        },
      }),
    })) },
  }, exportPageSize);
}
