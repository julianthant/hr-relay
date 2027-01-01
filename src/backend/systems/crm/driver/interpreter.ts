import { isAuthenticatedCrmUrl } from "../session.js";
import { readOathWitnessOnRecord } from "./oath-operation.js";
import { CrmDiscoveredRecordSchema, CrmRecordIdentityDriftError, type CrmDiscoveredRecord } from "../../../../models/systems/crm/search-onboarding-records.js";
import type { Page } from "playwright";
import { recordBrowserAction } from "../../browser-shared/action-notes.js";
import { z } from "zod";
import { matchesExactPersonName } from "../../../../rules/matching/name-match.js";
import { CrmReadOnboardingDates, PersonLookupCrmDatesCheckError } from "../../../../models/systems/crm/read-onboarding-dates.js";
import { CrmReadOnboardingRecord, ReadOnboardingRecordOutputSchema } from "../../../../models/systems/crm/read-onboarding-record.js";
import { EidSchema } from "../../../../rules/identity/ids.js";
import type { Eid } from "../../../../rules/identity/ids.js";
import { directIdentifierDisplay } from "../../../../rules/redaction/redaction.js";
import { CRM_ONBOARDING_DISPLAYED_EID, CrmOnboardingDatesReadSchema, CrmOnboardingDriverSchema, CrmOnboardingRecordReadSchema, CrmSubjectBindingSchema } from "../../../../models/ui/crm-onboarding.js";
import type { CrmOnboardingDatesRead, CrmOnboardingDriver, CrmOnboardingRecordRead } from "../../../../models/ui/crm-onboarding.js";
import { readCrmHireDataOnPage } from "./hire-operation.js";
import { findCrmDocumentRecordOnPage, readCrmIdocsOnPage } from "./idocs-operation.js";
import { CrmSessionLost, type CrmDocumentSubject, type CrmIdocsReadInput } from "../../../../models/systems/crm/documents.js";

import { ExactRecordSchema, openAndReadCrmRecord, parseCrmDateOnly, searchCrmOnboardingRows,
  type CrmOnboardingSearchRow, type ExactCrmOnboardingRecord } from "./onboarding-page.js";
export { parseCrmDateOnly, type ExactCrmOnboardingRecord } from "./onboarding-page.js";

const ExactRecordResolutionSchema = z.discriminatedUnion("state", [
  z.strictObject({ state: z.literal("found"), record: ExactRecordSchema }),
  z.strictObject({ state: z.literal("absent") }),
]);
export type ExactCrmRecordResolution = z.infer<typeof ExactRecordResolutionSchema>;

export function chooseExactCrmRecord(
  recordsInput: readonly ExactCrmOnboardingRecord[],
  expectedEidInput: string,
): ExactCrmRecordResolution {
  const expectedEid = EidSchema.parse(expectedEidInput);
  const records = recordsInput.map((record) => ExactRecordSchema.parse(record));
  const exact = records.filter(({ observedEid }) => observedEid === expectedEid);
  if (exact.length > 1) {
    throw new Error(`CRM lookup for EID ${directIdentifierDisplay(expectedEid)} resolved ${String(exact.length)} exact displayed-EID records`);
  }
  return ExactRecordResolutionSchema.parse(
    exact[0] === undefined ? { state: "absent" } : { state: "found", record: exact[0] },
  );
}

async function exactRecordsFromRows(
  assertCurrent: () => void,
  page: Page,
  rows: readonly CrmOnboardingSearchRow[],
  expectedEid: string,
): Promise<readonly ExactCrmOnboardingRecord[]> {
  const exact: ExactCrmOnboardingRecord[] = [];
  for (const row of rows) {
    assertCurrent();
    const record = await openAndReadCrmRecord(assertCurrent, page, row);
    if (record.observedEid === expectedEid) exact.push(record);
  }
  assertCurrent();
  return Object.freeze(exact);
}

function nameSearchQueries(name: string): readonly string[] {
  const queries: string[] = [];
  const seen = new Set<string>();
  const add = (value: string): void => {
    const normalized = value.trim().replace(/\s+/gu, " ");
    if (normalized.length < 2) return;
    const key = normalized.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    queries.push(normalized);
  };
  for (const part of name.split(",")) add(part);
  for (const token of name.split(/[^\p{L}]+/u)) add(token);
  return Object.freeze(queries);
}

function nameTokens(name: string): readonly string[] {
  return Object.freeze(name
    .toLocaleLowerCase("en-US")
    .split(/[^\p{L}]+/u)
    .filter((token) => token.length >= 2));
}

function plausibleNameRows(
  rows: readonly CrmOnboardingSearchRow[],
  name: string,
): readonly CrmOnboardingSearchRow[] {
  const tokens = nameTokens(name);
  if (tokens.length === 0) return Object.freeze([]);
  return Object.freeze(rows.filter((row) => {
    const candidate = row.fullName.toLocaleLowerCase("en-US");
    return tokens.every((token) => candidate.includes(token));
  }));
}

async function resolveExactCrmOnboardingRecord(
  assertCurrent: () => void,
  page: Page,
  input: Readonly<{ eid: string; name?: string }>,
): Promise<ExactCrmRecordResolution> {
  const expectedEid = EidSchema.parse(input.eid);
  assertCurrent();
  const eidRows = await searchCrmOnboardingRows(assertCurrent, page, expectedEid);
  assertCurrent();
  const byEid = chooseExactCrmRecord(
    await exactRecordsFromRows(assertCurrent, page, eidRows, expectedEid),
    expectedEid,
  );
  if (byEid.state === "found" || input.name === undefined) {
    assertCurrent();
    return byEid;
  }

  const fallbackRows = new Map<string, CrmOnboardingSearchRow>();
  for (const query of nameSearchQueries(input.name)) {
    assertCurrent();
    const rows = plausibleNameRows(await searchCrmOnboardingRows(assertCurrent, page, query), input.name);
    for (const row of rows) {
      const prior = fallbackRows.get(row.recordId);
      if (prior !== undefined &&
          (prior.recordUrl !== row.recordUrl || prior.fullName !== row.fullName || prior.rawStage !== row.rawStage)) {
        throw new Error(`CRM name fallback returned conflicting rows for record ${row.recordId}`);
      }
      fallbackRows.set(row.recordId, row);
    }
  }
  assertCurrent();
  const result = chooseExactCrmRecord(
    await exactRecordsFromRows(assertCurrent, page, [...fallbackRows.values()], expectedEid),
    expectedEid,
  );
  assertCurrent();
  return result;
}

function bindingForFound(expectedEid: string, record: ExactCrmOnboardingRecord) {
  return CrmSubjectBindingSchema.parse({
    state: "displayed-record",
    observationId: CRM_ONBOARDING_DISPLAYED_EID,
    expectedEid,
    observedEid: record.observedEid,
  });
}

function bindingForAbsent(expectedEid: string) {
  return CrmSubjectBindingSchema.parse({
    state: "absent-query",
    expectedEid,
    queriedEid: expectedEid,
  });
}

async function readOnboardingRecord(
  assertCurrent: () => void,
  page: Page,
  input: z.output<typeof CrmReadOnboardingRecord.input>,
): Promise<CrmOnboardingRecordRead> {
  assertCurrent();
  const resolution = await resolveExactCrmOnboardingRecord(assertCurrent, page, input);
  if (resolution.state === "absent") {
    assertCurrent();
    return CrmOnboardingRecordReadSchema.parse({
      binding: bindingForAbsent(input.eid),
      output: ReadOnboardingRecordOutputSchema.parse({
        state: "absent",
        queriedEid: input.eid,
        reason: `CRM has no onboarding record with exact displayed EID ${directIdentifierDisplay(input.eid)}`,
      }),
    });
  }
  const record = resolution.record;
  assertCurrent();
  recordBrowserAction("read", "crm.onboarding.record", JSON.stringify(record));
  assertCurrent();
  return CrmOnboardingRecordReadSchema.parse({
    binding: bindingForFound(input.eid, record),
    output: ReadOnboardingRecordOutputSchema.parse({
      state: "found",
      record: {
        recordId: record.recordId,
        emplId: record.observedEid,
        fullName: `${record.lastName}, ${record.firstName}`,
        rawStage: record.rawStage,
      },
    }),
  });
}

async function dateRecords(assertCurrent: () => void, page: Page, name: string, eid: string) {
  const records = new Map<string, ExactCrmOnboardingRecord>();
  for (const query of nameSearchQueries(name)) {
    assertCurrent();
    recordBrowserAction("typed", "crm.onboarding.date-search", query);
    assertCurrent();
    recordBrowserAction("clicked", "crm.onboarding.date-search");
    assertCurrent();
    const queryRows = await searchCrmOnboardingRows(assertCurrent, page, query);
    const rows = plausibleNameRows(queryRows, name);
    for (const row of rows) {
      assertCurrent();
      const record = await openAndReadCrmRecord(assertCurrent, page, row);
      if (record.observedEid === eid) records.set(record.recordId, record);
    }
    assertCurrent();
    const restoredRows = await searchCrmOnboardingRows(assertCurrent, page, query);
    if (JSON.stringify(restoredRows) !== JSON.stringify(queryRows)) throw new Error("CRM date results changed before capture");
    assertCurrent();
    recordBrowserAction("read", "crm.onboarding.restored-results", JSON.stringify(restoredRows));
    if (records.size > 1) break;
  }
  return records;
}

async function readOnboardingDates(
  assertCurrent: () => void,
  page: Page,
  input: z.output<typeof CrmReadOnboardingDates.input>,
): Promise<CrmOnboardingDatesRead> {
  if (input.name === undefined) {
    assertCurrent();
    return CrmOnboardingDatesReadSchema.parse({ binding: { state: "not-read", expectedEid: input.eid }, output: { emplId: input.eid, state: "no-confident-record", employmentDate: null, oathDate: null, reason: "No confident CRM record" } });
  }
  try {
    const records = await dateRecords(assertCurrent, page, input.name, input.eid);
    if (records.size !== 1) {
      assertCurrent();
      return CrmOnboardingDatesReadSchema.parse({
      binding: bindingForAbsent(input.eid), output: { emplId: input.eid, state: "no-confident-record", employmentDate: null, oathDate: null, reason: "No confident CRM record" },
    });
    }
    const selected = [...records.values()][0];
    if (selected === undefined) throw new Error("CRM date record disappeared");
    assertCurrent();
    const record = await openAndReadCrmRecord(assertCurrent, page, selected);
    if (record.observedEid !== input.eid || record.firstName !== selected.firstName || record.lastName !== selected.lastName) {
      throw new CrmRecordIdentityDriftError();
    }
    assertCurrent();
    recordBrowserAction("read", "crm.onboarding.dates", JSON.stringify({ employmentDate: record.firstDayOfService, oathDate: record.dateSigned }));
    assertCurrent();
    return CrmOnboardingDatesReadSchema.parse({ binding: bindingForFound(input.eid, record), output: {
      emplId: input.eid, state: "read",
      employmentDate: record.firstDayOfService === "" ? null : parseCrmDateOnly(record.firstDayOfService, "First Day of Service"),
      oathDate: record.dateSigned === "" ? null : parseCrmDateOnly(record.dateSigned, "Date Signed"), reason: "",
    } });
  } catch (error) {
    assertCurrent();
    if (error instanceof Error && error.name === "AbortError") throw error;
    const failure = new PersonLookupCrmDatesCheckError(error);
    assertCurrent();
    return CrmOnboardingDatesReadSchema.parse({ binding: bindingForAbsent(input.eid), output: {
      emplId: input.eid, state: "check-failed", code: failure.code, employmentDate: null, oathDate: null, reason: failure.message,
    } });
  }
}

async function discoverRecords(assertCurrent: () => void, page: Page, input: Readonly<{ name?: string; eid?: string }>) {
  const discovered = new Map<string, ExactCrmOnboardingRecord>();
  const names = input.name === undefined ? [] : nameSearchQueries(input.name);
  const queries = input.eid === undefined ? names : [input.eid, ...names];
  for (const query of queries) {
    assertCurrent();
    recordBrowserAction("typed", "crm.onboarding.search-criteria", query);
    assertCurrent();
    recordBrowserAction("clicked", "crm.onboarding.search");
    assertCurrent();
    const rows = await searchCrmOnboardingRows(assertCurrent, page, query);
    assertCurrent();
    recordBrowserAction("read", "crm.onboarding.record-count", String(rows.length));
    const plausible = query === input.eid ? rows : plausibleNameRows(rows, input.name === undefined ? "" : input.name);
    const candidates = input.eid !== undefined ? plausible
      : plausible.filter(row => input.name !== undefined && matchesExactPersonName(row.fullName, input.name));
    for (const row of candidates) {
      assertCurrent();
      const record = await openAndReadCrmRecord(assertCurrent, page, row);
      if (input.eid === undefined
        ? input.name !== undefined && matchesExactPersonName(`${record.lastName}, ${record.firstName}`, input.name)
        : record.observedEid === input.eid) discovered.set(record.recordId, record);
    }
    assertCurrent();
    const restoredRows = await searchCrmOnboardingRows(assertCurrent, page, query);
    if (JSON.stringify(restoredRows) !== JSON.stringify(rows)) throw new Error("CRM discovery results changed before capture");
    assertCurrent();
    recordBrowserAction("read", "crm.onboarding.restored-results", JSON.stringify(restoredRows));
    if (discovered.size > 0) break;
  }
  assertCurrent();
  return [...discovered.values()].map((record) => CrmDiscoveredRecordSchema.parse({
    recordId: record.recordId, recordUrl: record.recordUrl, emplId: record.observedEid,
    name: `${record.lastName}, ${record.firstName}`, department: record.department,
    firstDayOfService: record.firstDayOfService, dateSigned: record.dateSigned,
  }));
}

async function readDocuments<T>(assertCurrent: () => void, page: Page, read: () => Promise<T>) {
  let crashed = false;
  const onCrash = () => { crashed = true; };
  page.once("crash", onCrash);
  try {
    return await read();
  } catch (error) {
    if (error instanceof CrmSessionLost) throw error;
    try { assertCurrent(); }
    catch { throw new CrmSessionLost("CRM session lost", { cause: error }); }
    if (crashed || page.isClosed() || page.context().browser()?.isConnected() === false || !isAuthenticatedCrmUrl(page.url())) {
      throw new CrmSessionLost("CRM session lost", { cause: error });
    }
    throw error;
  } finally {
    page.off("crash", onCrash);
  }
}

export function createCrmOnboardingDriver(assertCurrent: () => void, page: Page): CrmOnboardingDriver {
  return Object.freeze(CrmOnboardingDriverSchema.parse({
    system: "crm",
    async readOathWitness(input: { emplId: Eid; expectedName?: string }) {
      const resolution = await resolveExactCrmOnboardingRecord(assertCurrent, page, { eid: input.emplId, ...(input.expectedName === undefined ? {} : { name: input.expectedName }) });
      if (resolution.state === "absent") return {
        binding: CrmSubjectBindingSchema.parse({ state: "absent-query", expectedEid: input.emplId, queriedEid: input.emplId }),
        output: { state: "no-record" as const, emplId: input.emplId },
      };
      const output = await readOathWitnessOnRecord(assertCurrent, page, resolution.record, input.expectedName);
      return { binding: CrmSubjectBindingSchema.parse({ state: "displayed-record", observationId: CRM_ONBOARDING_DISPLAYED_EID,
        expectedEid: input.emplId, observedEid: resolution.record.observedEid }), output };
    },
    findDocumentRecord: (input: CrmDocumentSubject) => readDocuments(assertCurrent, page, () => findCrmDocumentRecordOnPage(assertCurrent, page, input)),
    readIdocs: (input: CrmIdocsReadInput) => readDocuments(assertCurrent, page, () => readCrmIdocsOnPage(assertCurrent, page, input)),
    readHireData: (input: Readonly<{ email: string }>) => readCrmHireDataOnPage(assertCurrent, page, input.email),
    searchOnboardingRecords: (input: Readonly<{ name?: string; eid?: string }>) => discoverRecords(assertCurrent, page, input),
    async verifyOnboardingRecord(input: CrmDiscoveredRecord) {
      assertCurrent();
      const record = await openAndReadCrmRecord(assertCurrent, page, { fullName: input.name, rawStage: "Verification", recordId: input.recordId, recordUrl: input.recordUrl });
      if (record.observedEid !== input.emplId || `${record.lastName}, ${record.firstName}` !== input.name) throw new CrmRecordIdentityDriftError();
      const current = CrmDiscoveredRecordSchema.parse({ ...input, department: record.department, firstDayOfService: record.firstDayOfService, dateSigned: record.dateSigned });
      assertCurrent();
      recordBrowserAction("read", "crm.onboarding.record", JSON.stringify(current));
      assertCurrent();
      return current;
    },
    async readOnboardingRecord(input: z.output<typeof CrmReadOnboardingRecord.input>) {
      const result = await readOnboardingRecord(assertCurrent, page, input);
      assertCurrent();
      return result;
    },
    async readOnboardingDates(input: z.output<typeof CrmReadOnboardingDates.input>) {
      const result = await readOnboardingDates(assertCurrent, page, input);
      assertCurrent();
      return result;
    },
  }));
}
