import {
  ActivityPopulationSelectionSchema,
  ActivityPopulationSelectedReadSchema,
  ActivityPopulationExportSchema,
  ActivityReportSelectionSchema,
} from "../../../../../src/models/dashboard/activity.js";
import { DailyRecordsExportRowsSchema, DailyRecordsWireSchema } from "../../../../../src/models/dashboard/daily-records.js";
import { CalendarWireSchema } from "../../../../../src/models/dashboard/calendar.js";
import { CrossDateSearchPageSchema } from "../../../../../src/models/dashboard/search.js";
import {
  RunSearchIndexRecordSchema,
  RunSearchDeclarationSchema,
  RunSearchGramSchema,
  RunSearchActorLinkSchema,
} from "../../../../../src/models/dashboard/search-index.js";
import { OperatorXlsxExportEvidenceSchema } from "../../../../../src/models/dashboard/xlsx-export.js";
import type { RedactionSurface, SurfaceLeafOrigin } from "./surface-contract.js";

export const reportingCatalog: {
  readonly surfaces: {
    readonly activityCalendarAndSearch: readonly RedactionSurface[];
    readonly retainedIndexAndExport: readonly RedactionSurface[];
  };
  readonly origins: {
    readonly activityPopulation: readonly SurfaceLeafOrigin[];
    readonly activityVolume: readonly SurfaceLeafOrigin[];
    readonly activityDayAndSearch: readonly SurfaceLeafOrigin[];
    readonly retainedSearchAndExport: readonly SurfaceLeafOrigin[];
  };
} = {
  surfaces: {
    activityCalendarAndSearch: [
      { id: "wire/activity-report", egress: "operator-loopback", module: "src/models/dashboard/activity.ts", schema: ActivityReportSelectionSchema },
      { id: "wire/activity-population", egress: "operator-loopback", module: "src/models/dashboard/activity.ts", schema: ActivityPopulationSelectionSchema },
      { id: "wire/activity-population-selected", egress: "operator-loopback", module: "src/models/dashboard/activity.ts", schema: ActivityPopulationSelectedReadSchema },
      { id: "wire/activity-population-export", egress: "operator-loopback", module: "src/models/dashboard/activity.ts", schema: ActivityPopulationExportSchema },
      { id: "wire/daily-records", egress: "operator-loopback", module: "src/models/dashboard/daily-records.ts", schema: DailyRecordsWireSchema },
      { id: "wire/daily-records-export", egress: "operator-loopback", module: "src/models/dashboard/daily-records.ts", schema: DailyRecordsExportRowsSchema },
      { id: "wire/calendar", egress: "operator-loopback", module: "src/models/dashboard/calendar.ts", schema: CalendarWireSchema },
      { id: "wire/cross-date-search", egress: "operator-loopback", module: "src/models/dashboard/search.ts", schema: CrossDateSearchPageSchema },
    ],
    retainedIndexAndExport: [
      { id: "durable/run-search-index", egress: "durable-authority", module: "src/models/dashboard/search-index.ts", schema: RunSearchIndexRecordSchema },
      { id: "durable/run-search-declaration", egress: "durable-authority", module: "src/models/dashboard/search-index.ts", schema: RunSearchDeclarationSchema },
      { id: "durable/run-search-gram", egress: "durable-authority", module: "src/models/dashboard/search-index.ts", schema: RunSearchGramSchema },
      { id: "durable/run-search-actor-link", egress: "durable-authority", module: "src/models/dashboard/search-index.ts", schema: RunSearchActorLinkSchema },
      { id: "durable/operator-xlsx-export", egress: "durable-authority", module: "src/models/dashboard/xlsx-export.ts", schema: OperatorXlsxExportEvidenceSchema },
    ],
  },
  origins: {
    activityPopulation: [
      { surface: "wire/activity-population", path: "population[].title", origin: "captured-hr-value" },
      { surface: "wire/activity-population", path: "population[].workflowId", origin: "repository-authored" },
      { surface: "wire/activity-population", path: "report.categories[].category.reason", origin: "repository-authored" },
      { surface: "wire/activity-population", path: "report.durations.longestMs.reason", origin: "repository-authored" },
      { surface: "wire/activity-population", path: "report.durations.medianMs.reason", origin: "repository-authored" },
      { surface: "wire/activity-population", path: "report.people.reason", origin: "repository-authored" },
      { surface: "wire/activity-population", path: "report.volume.buckets[].endExclusive", origin: "repository-authored" },
      { surface: "wire/activity-population", path: "report.volume.buckets[].start", origin: "repository-authored" },
      { surface: "wire/activity-population", path: "report.volume.interval.endExclusive", origin: "repository-authored" },
      { surface: "wire/activity-population", path: "report.volume.interval.start", origin: "repository-authored" },
      { surface: "wire/activity-population", path: "report.volume.timeZone", origin: "external-text" },
      { surface: "wire/activity-population", path: "report.workflows[].registration.label", origin: "repository-authored" },
      { surface: "wire/activity-population", path: "report.workflows[].registration.reason", origin: "repository-authored" },
      ...['wire/activity-population', 'wire/activity-population-selected', 'wire/activity-population-export', 'wire/activity-report'].flatMap(surface => {
        const prefix = surface === 'wire/activity-report' ? '' : surface === 'wire/activity-population' ? 'report.' : 'selection.report.';
        return [
          'days[].typicalTime.medianMs.reason',
          'failures[].registration.label', 'failures[].registration.reason', 'failures[].sentence',
          'typicalMedian.medianMs.reason',
          'workflows[].days[].typicalTime.medianMs.reason',
          'workflows[].failedAt[].reason', 'workflows[].failedAt[].title',
          'workflows[].typicalMedian.medianMs.reason',
          'workflows[].typicalTime.meanMs.reason',
        ].map(path => ({ surface, path: `${prefix}${path}`, origin: 'repository-authored' as const }));
      }),
      { surface: "wire/activity-population", path: "successfulTiming[].workflowId", origin: "repository-authored" },
      { surface: "wire/activity-population-selected", path: "browse.identity.browse.query", origin: "operator-authored" },
      { surface: "wire/activity-population-selected", path: "browse.identity.browse.workflow", origin: "repository-authored" },
      { surface: "wire/activity-population-selected", path: "browse.rows[].title", origin: "captured-hr-value" },
      { surface: "wire/activity-population-selected", path: "browse.rows[].workflowId", origin: "repository-authored" },
      { surface: "wire/activity-population-selected", path: "browse.run.title", origin: "captured-hr-value" },
      { surface: "wire/activity-population-selected", path: "browse.run.workflowId", origin: "repository-authored" },
      { surface: "wire/activity-population-selected", path: "selection.population[].title", origin: "captured-hr-value" },
      { surface: "wire/activity-population-selected", path: "selection.population[].workflowId", origin: "repository-authored" },
      { surface: "wire/activity-population-selected", path: "selection.report.categories[].category.reason", origin: "repository-authored" },
      { surface: "wire/activity-population-selected", path: "selection.report.durations.longestMs.reason", origin: "repository-authored" },
      { surface: "wire/activity-population-selected", path: "selection.report.durations.medianMs.reason", origin: "repository-authored" },
      { surface: "wire/activity-population-selected", path: "selection.report.people.reason", origin: "repository-authored" },
      { surface: "wire/activity-population-selected", path: "selection.report.volume.buckets[].endExclusive", origin: "repository-authored" },
      { surface: "wire/activity-population-selected", path: "selection.report.volume.buckets[].start", origin: "repository-authored" },
      { surface: "wire/activity-population-selected", path: "selection.report.volume.interval.endExclusive", origin: "repository-authored" },
      { surface: "wire/activity-population-selected", path: "selection.report.volume.interval.start", origin: "repository-authored" },
      { surface: "wire/activity-population-selected", path: "selection.report.volume.timeZone", origin: "external-text" },
      { surface: "wire/activity-population-selected", path: "selection.report.workflows[].registration.label", origin: "repository-authored" },
      { surface: "wire/activity-population-selected", path: "selection.report.workflows[].registration.reason", origin: "repository-authored" },
      { surface: "wire/activity-population-selected", path: "selection.successfulTiming[].workflowId", origin: "repository-authored" },
      { surface: "wire/activity-population-export", path: "csv", origin: "captured-hr-value" },
      { surface: "wire/activity-population-export", path: "filename", origin: "repository-authored" },
      { surface: "wire/activity-population-export", path: "selection.population[].title", origin: "captured-hr-value" },
      { surface: "wire/activity-population-export", path: "selection.population[].workflowId", origin: "repository-authored" },
      { surface: "wire/activity-population-export", path: "selection.report.categories[].category.reason", origin: "repository-authored" },
      { surface: "wire/activity-population-export", path: "selection.report.durations.longestMs.reason", origin: "repository-authored" },
      { surface: "wire/activity-population-export", path: "selection.report.durations.medianMs.reason", origin: "repository-authored" },
      { surface: "wire/activity-population-export", path: "selection.report.people.reason", origin: "repository-authored" },
      { surface: "wire/activity-population-export", path: "selection.report.volume.buckets[].endExclusive", origin: "repository-authored" },
      { surface: "wire/activity-population-export", path: "selection.report.volume.buckets[].start", origin: "repository-authored" },
      { surface: "wire/activity-population-export", path: "selection.report.volume.interval.endExclusive", origin: "repository-authored" },
      { surface: "wire/activity-population-export", path: "selection.report.volume.interval.start", origin: "repository-authored" },
      { surface: "wire/activity-population-export", path: "selection.report.volume.timeZone", origin: "external-text" },
      { surface: "wire/activity-population-export", path: "selection.report.workflows[].registration.label", origin: "repository-authored" },
      { surface: "wire/activity-population-export", path: "selection.report.workflows[].registration.reason", origin: "repository-authored" },
      { surface: "wire/activity-population-export", path: "selection.successfulTiming[].workflowId", origin: "repository-authored" },
    ],
    activityVolume: [
      { surface: "wire/activity-report", path: "volume.timeZone", origin: "external-text" },
      { surface: "wire/activity-report", path: "volume.interval.start", origin: "repository-authored" },
      { surface: "wire/activity-report", path: "volume.interval.endExclusive", origin: "repository-authored" },
      { surface: "wire/activity-report", path: "volume.buckets[].start", origin: "repository-authored" },
      { surface: "wire/activity-report", path: "volume.buckets[].endExclusive", origin: "repository-authored" },
    ],
    activityDayAndSearch: [
      { surface: "wire/daily-records", path: "workflows[].label", origin: "repository-authored" },
      { surface: "wire/daily-records", path: "rows[].id", origin: "declared-redacted" },
      { surface: "wire/daily-records", path: "rows[].person.label", origin: "captured-hr-value" },
      { surface: "wire/daily-records", path: "rows[].job", origin: "captured-hr-value" },
      { surface: "wire/daily-records", path: "rows[].document", origin: "captured-hr-value" },
      { surface: "wire/daily-records-export", path: "[].employee", origin: "captured-hr-value" },
      { surface: "wire/daily-records-export", path: "[].job", origin: "captured-hr-value" },
      { surface: "wire/daily-records-export", path: "[].document", origin: "captured-hr-value" },
      { surface: "wire/activity-report", path: "categories[].category.reason", origin: "repository-authored" },
      { surface: "wire/activity-report", path: "durations.longestMs.reason", origin: "repository-authored" },
      { surface: "wire/activity-report", path: "durations.medianMs.reason", origin: "repository-authored" },
      { surface: "wire/activity-report", path: "people.reason", origin: "repository-authored" },
      { surface: "wire/activity-report", path: "workflows[].registration.label", origin: "repository-authored" },
      { surface: "wire/activity-report", path: "workflows[].registration.reason", origin: "repository-authored" },


      { surface: "wire/cross-date-search", path: "nextCursor.reason", origin: "repository-authored" },
      { surface: "wire/cross-date-search", path: "nextCursor.value", origin: "repository-authored" },
      { surface: "wire/cross-date-search", path: "snapshot.token", origin: "repository-authored" },
      { surface: "wire/cross-date-search", path: "results[].metadata.actor.value", origin: "captured-hr-value" },
      { surface: "wire/cross-date-search", path: "results[].metadata.subject.value", origin: "captured-hr-value" },
      { surface: "wire/cross-date-search", path: "results[].displayTitle", origin: "captured-hr-value" },
      { surface: "wire/cross-date-search", path: "results[].registration.categoryId", origin: "repository-authored" },
      { surface: "wire/cross-date-search", path: "results[].registration.code", origin: "repository-authored" },
      { surface: "wire/cross-date-search", path: "results[].registration.label", origin: "repository-authored" },
      { surface: "wire/cross-date-search", path: "results[].registration.reason", origin: "repository-authored" },
      { surface: "wire/cross-date-search", path: "results[].endedAt.reason", origin: "repository-authored" },
      { surface: "wire/cross-date-search", path: "results[].retryOf.reason", origin: "repository-authored" },
      { surface: "wire/cross-date-search", path: "results[].runNumber.reason", origin: "repository-authored" },
    ],
    retainedSearchAndExport: [
      { surface: "durable/run-search-index", path: "metadata.actor.value", origin: "captured-hr-value" },
      { surface: "durable/run-search-index", path: "metadata.subject.value", origin: "captured-hr-value" },
      { surface: "durable/run-search-gram", path: "token", origin: "captured-hr-value" },
      { surface: "durable/run-search-actor-link", path: "sourceId", origin: "repository-authored" },
      { surface: "durable/operator-xlsx-export", path: "download.contentDisposition", origin: "repository-authored" },
      { surface: "durable/operator-xlsx-export", path: "selection.query.q", origin: "captured-hr-value" },
      { surface: "durable/operator-xlsx-export", path: "selection.query.facets.subject", origin: "captured-hr-value" },
      { surface: "durable/operator-xlsx-export", path: "workbook.sheetNames[]", origin: "repository-authored" },
    ],
  },
};
