import { CrossDateSearchPageSchema } from "../../../../src/models/dashboard/search.js";

export const RUN_ID = "00010001-0001-4001-8001-000100010001";
export const SECOND_RUN_ID = "00010001-0001-4001-8001-000100010002";

export function searchPage() {
  return CrossDateSearchPageSchema.parse({
    wireVersion: 1,
    generatedAt: "2026-08-28T16:00:00.000Z",
    snapshot: {
      authorityGeneration: 19,
      order: "match-strength/enqueued-desc/run-id-asc:v2",
      token: "test-snapshot-token",
    },
    totalMatches: 1,
    coverage:{matched:1,subjectUnavailable:1,actorUnavailable:1,candidateLimit:10000},
    results: [{
      runId: RUN_ID,
      traceId: "sp-160000-0001",
      workflowId: "separations",
      registration: {
        state: "registered",
        label: "Separations",
        code: "sp",
        categoryId: "separation",
      },
      partitionDay: "2026-08-28",
      state: "failed",
      shape: "single",
      dryRun: true,
      priority: "interactive",
      systems: ["kuali", "new-kronos", "ucpath"],
      runNumber: { state: "present", value: 7 },
      retryOf: { state: "absent", reason: "this run is not a retry" },
      enqueuedAt: "2026-08-28T15:00:00.000Z",
      endedAt: { state: "present", value: "2026-08-28T15:05:00.000Z" },
      match: { field: "workflow", strength: "exact" },
      metadata: { subject:{state:"unavailable",reason:"declaration-unavailable"}, actor:{state:"unavailable",reason:"not-recorded"},version:1,failureCode:null,evidence:{receipt:false,failure:false,diagnostic:false} },
    }],
    nextCursor: { state: "absent", reason: "the snapshot has no later matching run" },
  });
}

export function searchResult(runId: string, enqueuedAt: string) {
  const page = searchPage();
  const result = page.results[0];
  if (result === undefined) throw new Error("search fixture omitted its one result");
  return {
    ...result,
    runId,
    traceId: `sp-${enqueuedAt.slice(11, 19).replaceAll(":", "")}-${runId.slice(-4)}`,
    enqueuedAt,
  };
}

export function selectedSearchRequest(token = "test-snapshot-token") {
  return {
    requestVersion:3 as const,
    selection: {
      kind: "search" as const,
      query: {
        q: "separations",
        scope: "workflow" as const,
        facets: { day: "2026-08-28", dryRun: true as const },
        limit: 20,
      },
      snapshot: {
        generatedAt: "2026-08-28T16:00:00.000Z",
        authorityGeneration: 19,
        order: "match-strength/enqueued-desc/run-id-asc:v2" as const,
        token,
      },
    },
  };
}

export function pageWith(input: Readonly<{
  totalMatches: number;
  results: readonly ReturnType<typeof searchResult>[];
  nextCursor: { readonly state: "present"; readonly value: string }
    | { readonly state: "absent"; readonly reason: string };
  authorityGeneration?: number;
}>) {
  const base = searchPage();
  return CrossDateSearchPageSchema.parse({
    ...base,
    snapshot: {
      ...base.snapshot,
      authorityGeneration: input.authorityGeneration ?? base.snapshot.authorityGeneration,
    },
    totalMatches: input.totalMatches,
    coverage:{matched:input.totalMatches,subjectUnavailable:input.totalMatches,actorUnavailable:input.totalMatches,candidateLimit:10000},
    results: input.results,
    nextCursor: input.nextCursor,
  });
}
