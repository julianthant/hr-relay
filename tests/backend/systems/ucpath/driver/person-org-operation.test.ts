import { withBrowserActionNotes, recordBrowserAction } from "../../../../../src/backend/systems/browser-shared/action-notes.js";
import { manualClock } from "../../../../../src/rules/time/clock.js";
import assert from "node:assert/strict";
import { describe, it } from "vitest";
import type { PersonOrgDetail } from "../../../../../src/backend/systems/ucpath/driver/person-org-detail.js";
import {
  type PersonOrgPagePort,
  type PersonOrgSearchPageOutcome,
  buildLastFirstSearchNames,
  buildPersonOrgNameSearchAttempts,
  deriveAssignmentDetailsFromCells,
  parsePersonOrgGridRows,
  searchPersonOrgWithPagePort,
  selectPreferredAssignmentDetails,
} from "../../../../../src/backend/systems/ucpath/driver/person-org-operation.js";
import { directIdentifierDisplay } from "../../../../../src/rules/redaction/redaction.js";
import { EID_A, EID_B, assignment, detail, pageHarness } from "./person-org-harness.js";
import * as pageState from "./person-org-page-state.js";

describe("strict UCPath Person Org operation", () => {
  it("does not publish search results or drill after the awaited search revokes the session", async () => {
    let current = true;
    const rows = parsePersonOrgGridRows([
      [EID_A, "0", "Active", "SDCMP", "004921", "Dining Assistant", "Smith", "John Smith"],
    ]);
    const harness = pageHarness({ outcomes: [{ kind: "grid", rows }], details: { 0: detail(EID_A, "John Smith") } });
    const captured: string[] = [];
    const stalePublications: string[] = [];
    await assert.rejects(withBrowserActionNotes(manualClock(new Date("2026-10-12T00:00:00Z")), () => searchPersonOrgWithPagePort(() => {
      if (!current) throw new Error("session revoked");
    }, {
      ...harness.port,
      search: async query => {
        const outcome = await harness.port.search(query);
        current = false;
        return outcome;
      },
    }, { kind: "by-name", name: "Smith, John", keepNonHdh: false }),
    notes => { captured.push(...notes.map(note => note.targetId)); },
    note => { if (!current) stalePublications.push(note.targetId); }), /session revoked/u);
    assert.equal(harness.calls.some(call => call.startsWith("drill:")), false);
    assert.deepEqual(captured, ["ucpath.person-org.search-attempt"]);
    assert.deepEqual(stalePublications, []);
  });

  it("expands enabled View All and accepts only verified complete toggle states", pageState.expandViewAll);

  it("fails loud when pagination is absent, ambiguous, stuck, malformed, or unclickable", pageState.rejectInvalidPagination);

  it("cannot choose a visible assignment until hidden Employment Instances are expanded", pageState.expandEmploymentInstances);

  it("cannot falsely resolve a visible result while View All hides another candidate", pageState.expandSearchResults);

  it("ports the legacy outer normalization and inner name-attempt ordering", () => {
    assert.deepEqual(buildLastFirstSearchNames("John M Smith"), [
      "Smith, John M",
      "John, M Smith",
    ]);
    assert.deepEqual(buildPersonOrgNameSearchAttempts({
      lastName: "De La Cruz",
      first: "Ana",
      middle: "Maria",
    }), [
      { lastName: "De La Cruz", name: "Ana Maria" },
      { lastName: "De La Cruz", name: "Ana" },
      { lastName: "De La Cruz", name: "Maria" },
      { lastName: "De", name: "Ana" },
      { lastName: "La", name: "Ana" },
      { lastName: "Cruz", name: "Ana" },
    ]);
  });

  it("rejects a prefix-only single grid result before drilling or reading its record", async () => {
    const rows = parsePersonOrgGridRows([
      [EID_A, "0", "Active", "SDCMP", "004921", "Fictional analyst", "Quillandale", "Petrana Quillandale"],
    ]);
    const harness = pageHarness({ outcomes: [{ kind: "grid", rows }] });
    const output = await searchPersonOrgWithPagePort(() => undefined, harness.port, {
      kind: "by-name", name: "Quillan, Petra", keepNonHdh: true,
    });
    assert.deepEqual(output.results, []);
    assert.equal(output.selection.status, "not-found");
    assert.deepEqual(harness.calls, ["name:Quillan,Petra"]);
  });

  it("rejects a prefix-only auto-drilled detail", async () => {
    const harness = pageHarness({ outcomes: [{ kind: "detail", detail: detail(EID_A, "Quillandale, Petrana") }] });
    const output = await searchPersonOrgWithPagePort(() => undefined, harness.port, {
      kind: "by-name", name: "Quillan, Petra", keepNonHdh: true,
    });
    assert.equal(output.selection.status, "not-found");
    assert.deepEqual(output.results, []);
  });

  it("rejects several prefix-only grid results without drilling any record", async () => {
    const rows = parsePersonOrgGridRows([
      [EID_A, "0", "Active", "SDCMP", "004921", "Fictional analyst", "Quillandale", "Petrana Quillandale"],
      [EID_B, "0", "Active", "SDCMP", "004921", "Fictional analyst", "Quillanfar", "Petram Quillanfar"],
    ]);
    const harness = pageHarness({ outcomes: [{ kind: "grid", rows }] });
    const output = await searchPersonOrgWithPagePort(() => undefined, harness.port, {
      kind: "by-name", name: "Quillan, Petra", keepNonHdh: true,
    });
    assert.equal(output.selection.status, "not-found");
    assert.deepEqual(output.results, []);
    assert.deepEqual(harness.calls, ["name:Quillan,Petra"]);
  });

  it("selects only the exact name among several prefix results and reopens its actual row", async () => {
    const rows = parsePersonOrgGridRows([
      [EID_B, "0", "Active", "SDCMP", "004921", "Fictional analyst", "Quillandale", "Petrana Quillandale"],
      [EID_A, "0", "Active", "SDCMP", "004921", "Fictional analyst", "Quillan", "Petra Quillan"],
    ]);
    const harness = pageHarness({ outcomes: [{ kind: "grid", rows }], details: { 1: detail(EID_A, "Petra Quillan") } });
    const output = await searchPersonOrgWithPagePort(() => undefined, harness.port, {
      kind: "by-name", name: "QUILLAN,  PETRA", keepNonHdh: true,
    });
    assert.equal(output.selection.selected?.emplId, EID_A);
    assert.deepEqual(output.selection.candidateEids, [EID_A]);
    assert.deepEqual(harness.calls, ["name:Quillan,Petra", "drill:1", "return", "drill:1"]);
  });

  it("keeps name-variant attempts bound to the original full name", async () => {
    const harness = pageHarness({ outcomes: [
      { kind: "detail", detail: detail(EID_B, "Quillan, Petra Mirabel") },
      { kind: "detail", detail: detail(EID_B, "Quillan, Petra") },
      { kind: "detail", detail: detail(EID_A, "Petra Mira Quillan") },
    ] });
    const output = await searchPersonOrgWithPagePort(() => undefined, harness.port, {
      kind: "by-name", name: "Quillan, Petra Mira", keepNonHdh: true,
    });
    assert.equal(output.selection.selected?.emplId, EID_A);
    assert.deepEqual(harness.calls, ["name:Quillan,Petra Mira", "name:Quillan,Petra", "name:Quillan,Mira"]);
    const miss = pageHarness({ outcomes: [
      { kind: "detail", detail: detail(EID_B, "Quillan, Petra Mirabel") },
      { kind: "detail", detail: detail(EID_B, "Quillan, Petra") },
      { kind: "detail", detail: detail(EID_B, "Quillan, Mira") },
    ] });
    const absent = await searchPersonOrgWithPagePort(() => undefined, miss.port, {
      kind: "by-name", name: "Quillan, Petra Mira", keepNonHdh: true,
    });
    assert.equal(absent.selection.status, "not-found");
    assert.deepEqual(absent.results, []);
  });

  for (const kind of ["grid", "detail"] as const) for (const initiallyAbsent of [false, true]) for (const reversed of [false, true]) {
    it(`${kind} ${reversed ? "rejects the reversed person" : "accepts the original person"} for a comma-free name ${initiallyAbsent ? "after initial absence" : "on the first query"}`, async () => {
      const emplId = reversed ? EID_B : EID_A;
      const name = reversed ? "Quillan Petra" : "Petra Quillan";
      const rows = parsePersonOrgGridRows([
        [emplId, "0", "Active", "SDCMP", "004921", "Fictional analyst", reversed ? "Petra" : "Quillan", name],
      ]);
      const outcome: PersonOrgSearchPageOutcome = kind === "grid" ? { kind, rows } : { kind, detail: detail(emplId, name) };
      const absent: PersonOrgSearchPageOutcome = { kind: "not-found", marker: "No matching values were found" };
      const harness = pageHarness({
        outcomes: initiallyAbsent ? [absent, outcome] : reversed ? [outcome, absent] : [outcome],
        details: { 0: detail(emplId, name) },
      });
      const output = await searchPersonOrgWithPagePort(() => undefined, harness.port, {
        kind: "by-name", name: "Petra Quillan", keepNonHdh: true,
      });
      assert.equal(output.selection.status, reversed ? "not-found" : "resolved");
      assert.deepEqual(output.selection.candidateEids, reversed ? [] : [EID_A]);
      if (reversed) assert.deepEqual(output.results, []);
      else assert.equal(output.selection.selected?.name, "Quillan, Petra");
      assert.deepEqual(harness.calls.filter(call => call.startsWith("name:")), initiallyAbsent || reversed
        ? ["name:Quillan,Petra", "name:Petra,Quillan"] : ["name:Quillan,Petra"]);
      assert.deepEqual(harness.calls.filter(call => call.startsWith("drill:")), !reversed && kind === "grid" ? ["drill:0", "drill:0"] : []);
    });
  }

  it("selects active, then HDH, then highest employment record", () => {
    const selected = selectPreferredAssignmentDetails([
      assignment({ emplRecord: "9", hrStatus: "Inactive" }),
      assignment({ emplRecord: "1", department: "CHEMISTRY" }),
      assignment({ emplRecord: "2" }),
      assignment({ emplRecord: "4" }),
    ]);
    assert.equal(selected.emplRecord, "4");
  });

  it("resolves an EID only from the observed detail subject", async () => {
    const harness = pageHarness({ outcomes: [{ kind: "detail", detail: detail(EID_A, "Casefixture Sampleworker") }] });
    const output = await searchPersonOrgWithPagePort(() => undefined, harness.port, { kind: "by-eid", emplId: EID_A });
    assert.equal(output.selection.status, "resolved");
    assert.equal(output.selection.selected?.emplId, EID_A);
    assert.equal(output.selection.selected?.name, "Sampleworker, Casefixture");
    assert.deepEqual(harness.calls, [`eid:${EID_A}`]);
  });

  it.each(["detail", "grid"] as const)("retains both SDCMP assignments for the same EID in %s mode only when requested", async kind => {
    const first = detail(EID_A, "John Smith");
    const second = detail(EID_A, "John Smith", { emplRecord: "1", hrStatus: "Inactive", jobCodeDescription: "Second assignment" });
    const other = detail(EID_A, "John Smith", { emplRecord: "2", hrStatus: "Inactive", businessUnit: "LACMP", jobCodeDescription: "Other campus assignment" });
    const observed: PersonOrgDetail = { ...first, instances: [first.instances[0], second.instances[0], other.instances[0]] };
    const rows = parsePersonOrgGridRows([
      [EID_A, "0", "Active", "SDCMP", "004921", "Dining Assistant", "Smith", "John Smith", ""],
      [EID_A, "2", "Inactive", "LACMP", "004921", "Other campus assignment", "Smith", "John Smith", ""],
    ]);
    const outcome: PersonOrgSearchPageOutcome = kind === "detail" ? { kind, detail: observed } : { kind, rows };
    const makePage = () => pageHarness({ outcomes: [outcome], details: { 0: observed } });
    const input = { kind: "by-eid", emplId: EID_A } as const;
    const preferred = await searchPersonOrgWithPagePort(() => undefined, makePage().port, input);
    const assignments = await searchPersonOrgWithPagePort(() => undefined, makePage().port, input, true);
    assert.deepEqual(preferred.results.map(row => row.jobTitle), ["Dining Assistant"]);
    assert.deepEqual(assignments.results.map(row => [row.emplId, row.jobTitle, row.employeeStatus]),
      [[EID_A, "Dining Assistant", "active"], [EID_A, "Second assignment", "inactive"]]);
  });

  it.each(["detail", "grid"] as const)("finds no SDCMP assignments when %s shows only another business unit", async kind => {
    const observed = detail(EID_A, "John Smith", { businessUnit: "LACMP" });
    const rows = parsePersonOrgGridRows([[EID_A, "0", "Active", "LACMP", "004921", "Dining Assistant", "Smith", "John Smith", ""]]);
    const outcome: PersonOrgSearchPageOutcome = kind === "detail" ? { kind, detail: observed } : { kind, rows };
    const harness = pageHarness({ outcomes: [outcome] });
    const input = { kind: "by-eid", emplId: EID_A } as const;
    const result = await searchPersonOrgWithPagePort(() => undefined, harness.port, input, true);
    assert.deepEqual(result.results, []);
    assert.equal(result.selection.status, "not-found");
    assert.deepEqual(harness.calls, [`eid:${EID_A}`]);

    const preferred = await searchPersonOrgWithPagePort(() => undefined, pageHarness({ outcomes: [outcome] }).port, input);
    assert.equal(preferred.selection.status, kind === "detail" ? "resolved" : "not-found");
  });

  it("refuses a matching SDCMP grid row whose detail has no SDCMP assignment", async () => {
    const rows = parsePersonOrgGridRows([[EID_A, "0", "Active", "SDCMP", "004921", "Dining Assistant", "Smith", "John Smith", ""]]);
    const harness = pageHarness({ outcomes: [{ kind: "grid", rows }], details: { 0: detail(EID_A, "John Smith", { businessUnit: "LACMP" }) } });
    await assert.rejects(searchPersonOrgWithPagePort(() => undefined, harness.port, { kind: "by-eid", emplId: EID_A }, true),
      /SDCMP results row has no matching assignment in detail/);
  });

  it.each([undefined, true] as const)("refuses a mismatched observed EID with retainAssignments=%s", async retainAssignments => {
    const harness = pageHarness({ outcomes: [{ kind: "detail", detail: detail(EID_B, "Wrong Person", { businessUnit: "LACMP" }) }] });
    await assert.rejects(
      searchPersonOrgWithPagePort(() => undefined, harness.port, { kind: "by-eid", emplId: EID_A }, retainAssignments),
      new RegExp(`expected ${directIdentifierDisplay(EID_A)} but observed ${directIdentifierDisplay(EID_B)}`),
    );
  });

  it("drills every exact SDCMP result, proves row-to-detail subjects, and preserves ambiguity", async () => {
    const rows = parsePersonOrgGridRows([
      [EID_A, "0", "Active", "SDCMP", "004921", "Dining Assistant", "Smith", "John Smith", ""],
      [EID_B, "0", "Active", "SDCMP", "004921", "Dining Assistant", "Smith", "John Smith", ""],
    ]);
    const harness = pageHarness({
      outcomes: [{ kind: "grid", rows }],
      details: {
        0: detail(EID_A, "John Smith"),
        1: detail(EID_B, "John Smith"),
      },
    });
    const output = await searchPersonOrgWithPagePort(() => undefined, harness.port, {
      kind: "by-name",
      name: "Smith, John",
      keepNonHdh: false,
    });
    assert.equal(output.selection.status, "ambiguous");
    assert.deepEqual(output.selection.candidateEids, [EID_A, EID_B]);
    assert.deepEqual(harness.calls, ["name:Smith,John", "drill:0", "return", "drill:1", "return"]);
  });

  it("restores the verified grid and reopens only the selected person before capture", async () => {
    const rows = parsePersonOrgGridRows([
      [EID_A, "0", "Active", "SDCMP", "004921", "Dining Assistant", "Smith", "John Smith"],
      [EID_B, "0", "Active", "SDCMP", "004921", "Dining Assistant", "Smith", "John Smith"],
    ]);
    for (const departments of [["HOUSING/DINING/HOSPITALITY", "CHEMISTRY"], ["CHEMISTRY", "CHEMISTRY"], ["HOUSING/DINING/HOSPITALITY", "HOUSING/DINING/HOSPITALITY"]]) {
      let surface = "results";
      const actions: string[] = [];
      const port: PersonOrgPagePort = {
        search: async () => { surface = "results"; return { kind: "grid", rows }; },
        drill: async index => { surface = `detail:${index}`; recordBrowserAction("clicked", "fixture.drill");
          return detail(index === 0 ? EID_A : EID_B, index === 0 ? "John Smith" : "John Smith", { department: departments[index] }); },
        returnToResults: async () => { surface = "results"; return rows; },
      };
      const output = await withBrowserActionNotes(manualClock(new Date("2026-10-12T00:00:00Z")), () => searchPersonOrgWithPagePort(() => undefined, port, { kind: "by-name", name: "Smith, John", keepNonHdh: false }), notes => { actions.push(...notes.map(note => note.targetId)); });
      assert.equal(surface, output.selection.selected === null ? "results" : "detail:0");
      assert.equal(output.selection.status, departments[0] === "CHEMISTRY" ? "not-found" : departments[1] === "CHEMISTRY" ? "resolved" : "ambiguous");
      assert.ok(actions.indexOf("ucpath.person-org.search-results") < actions.indexOf("fixture.drill"));
    }
    const base: PersonOrgPagePort = { search: async () => ({ kind: "grid", rows }), drill: async index => detail(index === 0 ? EID_A : EID_B, index === 0 ? "John Smith" : "John Smith", { department: index === 0 ? "HOUSING/DINING/HOSPITALITY" : "CHEMISTRY" }), returnToResults: async () => rows };
    await assert.rejects(searchPersonOrgWithPagePort(() => undefined, { ...base, returnToResults: async () => [rows[0]] }, { kind: "by-name", name: "Smith, John", keepNonHdh: false }), /results changed/);
    let drills = 0;
    await assert.rejects(searchPersonOrgWithPagePort(() => undefined, { ...base, drill: async index => {
      const observed = await base.drill(index);
      if (++drills !== 3) return observed;
      const [first, ...rest] = observed.instances;
      return { ...observed, instances: [{ ...first, dates: { ...first.dates, startDate: "10/01/2026" } }, ...rest] };
    } }, { kind: "by-name", name: "Smith, John", keepNonHdh: false }), /selected detail changed/);
  });

  it("keeps the reviewed non-HDH option explicit", async () => {
    const nonHdh = detail(EID_A, "Bea Morrow", { department: "CHEMISTRY" });
    const filtered = pageHarness({ outcomes: [{ kind: "detail", detail: nonHdh }] });
    const absent = await searchPersonOrgWithPagePort(() => undefined, filtered.port, {
      kind: "by-name",
      name: "Morrow, Bea",
      keepNonHdh: false,
    });
    assert.equal(absent.selection.status, "not-found");

    const retained = pageHarness({ outcomes: [{ kind: "detail", detail: nonHdh }] });
    const found = await searchPersonOrgWithPagePort(() => undefined, retained.port, {
      kind: "by-name",
      name: "Morrow, Bea",
      keepNonHdh: true,
    });
    assert.equal(found.selection.status, "resolved");
    assert.equal(found.selection.selected?.hdh, false);
  });

  it("turns missing/malformed grids and assignment rows into errors, never not-found", () => {
    assert.throws(() => parsePersonOrgGridRows([]), /refusing to report not-found/);
    assert.throws(() => parsePersonOrgGridRows([[EID_A, "0"]]), /expected at least 8/);
    assert.throws(() => deriveAssignmentDetailsFromCells(["0", "date"]), /expected at least 12/);
    assert.throws(() => deriveAssignmentDetailsFromCells([
      "0", "date", "Active", "SDCMP", "position", "dept", "Department Description",
      "job", "title", "", "", "",
    ]), /header row/);
  });

  it("propagates search, drill, and subject failures instead of converting them to empty results", async () => {
    const searchFailure: PersonOrgPagePort = {
      search: () => Promise.reject(new Error("results extraction failed")),
      drill: () => Promise.reject(new Error("unused")),
      returnToResults: () => Promise.reject(new Error("unused")),
    };
    await assert.rejects(
      searchPersonOrgWithPagePort(() => undefined, searchFailure, { kind: "by-eid", emplId: EID_A }),
      /results extraction failed/,
    );

    const rows = parsePersonOrgGridRows([
      [EID_A, "0", "Active", "SDCMP", "004921", "Dining Assistant", "Smith", "John Smith", ""],
    ]);
    const drillFailure = pageHarness({ outcomes: [{ kind: "grid", rows }] });
    await assert.rejects(
      searchPersonOrgWithPagePort(() => undefined, drillFailure.port, {
        kind: "by-name",
        name: "Smith, John",
        keepNonHdh: true,
      }),
      /fixture drill 0 failed/,
    );

    const wrongDetail = pageHarness({
      outcomes: [{ kind: "grid", rows }],
      details: { 0: detail(EID_B, "John Smith") },
    });
    await assert.rejects(
      searchPersonOrgWithPagePort(() => undefined, wrongDetail.port, {
        kind: "by-name",
        name: "Smith, John",
        keepNonHdh: true,
      }),
      new RegExp(`expected EID ${directIdentifierDisplay(EID_A)} but displayed ${directIdentifierDisplay(EID_B)}`),
    );
  });


  it("reads the criteria banner as a list marker, never as a verdict", pageState.classifyCriteriaBanner);

  it("refuses every page shape it cannot name, and never calls a count 'nobody matched'", pageState.rejectUnknownPageShapes);
});
