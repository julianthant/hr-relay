import { OPERATOR_JSON_HEADERS } from "../../../../support/helpers/backend/http-route-harness.js";
import { failureStatus } from "../../../../../src/backend/transports/http/routes/failure-status.js";
import { parse as parseCsvSync } from "csv-parse/sync";
import { Hono } from "hono";
import assert from "node:assert/strict";
import { createHash,randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import readXlsxFile from "read-excel-file/node";
import { afterEach,it,vi } from "vitest";
import { createComposedDashboardReadHost } from "../../../../../src/backend/app/composition/dashboard/runtime-resources.js";
import { composeActivity } from "../../../../../src/backend/app/composition/dashboard/activity.js";
import { collectSearchDocument,createOperatorXlsxExportService } from "../../../../../src/backend/runs/exports/operator-xlsx-export-service.js";
import { composeOperatorXlsxWorkbook } from "../../../../../src/backend/runs/exports/operator-xlsx-workbook.js";
import { exportSearchMetadata } from "../../../../../src/backend/runs/exports/search-metadata-export.js";
import { createActivitySelectionService } from "../../../../../src/backend/runs/queries/activity-selection.js";
import { queryActivitySummaries } from "../../../../../src/backend/runs/queries/activity-summaries.js";
import { createCrossDateSearchService } from "../../../../../src/backend/runs/queries/search.js";
import { RuntimeAdmission } from "../../../../../src/backend/storage/admission/admission.js";
import { createContentAddressedArtifactWriter } from "../../../../../src/backend/storage/artifacts/content-addressed-artifact-writer.js";
import { createTransactionHistory } from "../../../../../src/backend/storage/sqlite/transaction-history.js";
import { registerActivityRoutes } from "../../../../../src/backend/transports/http/routes/activity.js";
import type { DashboardApp } from "../../../../../src/backend/transports/http/routes/api-types.js";
import type { ShellRouteDeps } from "../../../../../src/backend/transports/http/routes/shell-types.js";
import { registerShellRoutes } from "../../../../../src/backend/transports/http/routes/shell.js";
import { createActivityQueries } from "../../../../../src/dashboard/client/queries/activity-queries.js";
import { createDashboardTransport } from "../../../../../src/dashboard/client/transport.js";
import { ActivityPopulationError } from "../../../../../src/backend/runs/queries/activity-population.js";
import { ERROR_CATALOG } from "../../../../../src/models/failures/error-catalog.js";
import {
  ActivityPopulationSelectionSchema, ActivityPopulationSelectedReadSchema, ActivityReportSelectionSchema,
  type ActivityReportWire,
} from "../../../../../src/models/dashboard/activity.js";
import { WireErrorSchema } from "../../../../../src/models/dashboard/primitives.js";
import { CrossDateSearchResultSchema } from "../../../../../src/models/dashboard/search.js";
import { ActorIdSchema } from "../../../../../src/rules/identity/ids.js";
import { manualClock } from "../../../../../src/rules/time/clock.js";
import { sha256Hex } from "../../../../../src/rules/validation/sha256.js";
import { CONFIG_SNAPSHOT } from "../../../../support/fixtures/phase1c-contract-fixtures.js";
import { runRecordOf } from "../../../../support/helpers/backend/dashboard-harness.js";
import { createBoundProfileFixture } from "../../../../support/helpers/admission-fixture.js";
import { AuthorityDatabase } from "../../../../support/helpers/synthetic-storage-admission.js";

const cleanup:(()=>void | Promise<void>)[]=[];
afterEach(async ()=>{for(const dispose of cleanup.splice(0))await dispose();});
const PRIVATE_ACTIVITY_LABEL = "Private Ingress Subject 10000000";
const RANGE_AWARE_TODAY = "2026-09-26";
const RANGE_AWARE_ACTIVITY_DAYS = [
  "2025-09-27",
  "2026-03-27",
  "2026-06-27",
  "2026-08-27",
  "2026-09-20",
  "2026-09-22",
  "2026-09-23",
  "2026-09-24",
  "2026-09-26",
] as const;
const RANGE_AWARE_SELECTIONS = Object.freeze([
  { name: "this-week", from: "2026-09-20", to: RANGE_AWARE_TODAY },
  { name: "today", from: RANGE_AWARE_TODAY, to: RANGE_AWARE_TODAY },
  { name: "last-month", from: "2026-08-27", to: RANGE_AWARE_TODAY },
  { name: "last-3-months", from: "2026-06-27", to: RANGE_AWARE_TODAY },
  { name: "last-6-months", from: "2026-03-27", to: RANGE_AWARE_TODAY },
  { name: "last-year", from: "2025-09-27", to: RANGE_AWARE_TODAY },
  { name: "custom", from: "2026-09-22", to: "2026-09-24" },
]);

function parseActivityCsv(bytes: string): readonly (readonly string[])[] {
  const parsed: unknown = parseCsvSync(bytes, {
    bom: true,
    columns: false,
    relax_column_count: true,
    relax_quotes: false,
    skip_empty_lines: false,
  });
  if (!Array.isArray(parsed)) throw new Error("activity-export-csv-did-not-parse-to-rows");
  const rows: string[][] = [];
  for (const row of parsed) {
    if (!Array.isArray(row)) throw new Error("activity-export-csv-row-is-not-an-array");
    const cells: string[] = [];
    for (const cell of row) {
      if (typeof cell !== "string") throw new Error("activity-export-csv-cell-is-not-text");
      cells.push(cell);
    }
    rows.push(cells);
  }
  return rows;
}

it("parses ragged Activity CSV rows but refuses malformed quotes", () => {
  assert.deepEqual(parseActivityCsv("Activity report\nWindow from,2026-09-20\n"), [
    ["Activity report"],
    ["Window from", "2026-09-20"],
  ]);
  assert.throws(() => parseActivityCsv("Activity report\n\"Window from,2026-09-20\n"));
});

function shiftActivityVolumeSeries(report:ActivityReportWire):ActivityReportWire {
  const volume=report.volume;
  if(volume===undefined)throw new Error("activity-selection-proof-volume-unavailable");
  const source=volume.buckets.findIndex(bucket=>bucket.runs>0),destination=volume.buckets.findIndex((_bucket,index)=>index!==source);
  if(source<0||destination<0)throw new Error("activity-selection-proof-volume-series-not-shiftable");
  return {...report,volume:{...volume,buckets:volume.buckets.map((bucket,index)=>({...bucket,
    runs:bucket.runs+(index===source?-1:index===destination?1:0)}))}};
}
async function fixture(options:{dynamicVolumeSeries?:boolean;rangeAware?:boolean;lanes?:boolean}={}) {
  const profile=await createBoundProfileFixture();
  const scratch=mkdtempSync(join(tmpdir(),"activity-selection-proof-"));
  const clock=manualClock(new Date("2026-09-21T17:00:00Z"));
  const database=AuthorityDatabase.open({path:profile.path,busyTimeoutMs:500,migrationOwner:"activity-selection-proof"},{ clock });
  database.authority.runtimeConfig.initialize(CONFIG_SNAPSHOT);
  cleanup.push(async ()=>{database.close();await profile.close();rmSync(scratch,{recursive:true,force:true});});
  const activityDays: readonly string[] = options.rangeAware ? RANGE_AWARE_ACTIVITY_DAYS : ["2026-09-20", "2026-09-20", "2026-09-20"];
  for (const [index, day] of activityDays.entries()) {
    const seed = 3701 + index;
    database.authority.runs.enqueue(runRecordOf({
      seed,
      runNumber: index + 1,
      workflow:"historical-workflow",
      dryRun:true,
      enqueuedAt:`${day}T17:00:00Z`,
      displayName:PRIVATE_ACTIVITY_LABEL,
    }));
  }
  const descriptors={resolve:()=>undefined},ledger=createTransactionHistory(database.authority),sourceIdentity=database.backup.getSourceDatabaseIdentity();
  let shiftVolumeSeries=false;
  const readSummary=(from:string,to:string,generatedAt:string)=>{
    const report=queryActivitySummaries(database,{from,to,generatedAt},{descriptors,ledger});
    return shiftVolumeSeries?shiftActivityVolumeSeries(report):report;
  };
  const lanes=options.lanes?createComposedDashboardReadHost({admission:profile.admission,database,clock}):undefined;
  if(lanes!==undefined)cleanup.unshift(()=>lanes.close());
  const { activityPopulation, activity: composedActivity } = composeActivity({database,clock,descriptors,ledger});
  const activity=options.dynamicVolumeSeries
    ?createActivitySelectionService({database,clock,read:readSummary})
    :composedActivity;
  const laneServed=lanes===undefined?undefined:composeActivity({database,clock,descriptors,ledger,readLanes:lanes});
  const served=laneServed??{activity,activityPopulation};
  const search=createCrossDateSearchService({clock,descriptors,sourceIdentity,cursorSigningKey:new Uint8Array(32).fill(42),
    authority:{readSnapshot:read=>database.withAuthorityReadSnapshot(()=>read({authorityGeneration:database.getMeta().authorityGeneration,searchRuns:input=>database.authority.runs.search(input)}))}});
  const artifacts=createContentAddressedArtifactWriter({admission: RuntimeAdmission.issue.syntheticRoots(join(scratch, ".tracker"), join(scratch, ".tracker/data/artifacts"))});
  const withSearchSnapshot = <Result>(read: () => Result) => database.withAuthorityReadSnapshot(read);
  const xlsx=createOperatorXlsxExportService({clock,ids:{uuid:randomUUID},sourceIdentity,artifacts,authority:database.authority.operatorXlsxExports,
    search,withSearchSnapshot,
    ...(laneServed===undefined?{activityReport:(from:string,to:string,token:string)=>activity.readSelected(from,to,token)}:{readActivityDocument:laneServed.readActivityDocument})});
  const app:DashboardApp=new Hono();app.onError((_error,c)=>c.json({error:"selection refused"},409));
  app.use("*",(c,next)=>{c.set("requestActorId",ActorIdSchema.parse("synthetic-operator"));return next();});
  registerActivityRoutes(app,served);
  registerShellRoutes(app,{bootstrap:{} as ShellRouteDeps["bootstrap"],search,xlsxExports:xlsx,hub:{} as ShellRouteDeps["hub"]});
  return {database,clock,activity,activityPopulation,search,withSearchSnapshot,xlsx,artifacts,sourceIdentity,app,activityDays,setShiftVolumeSeries:(value:boolean)=>{shiftVolumeSeries=value;}};
}

it("serves Analytics on Pacific days when the machine zone is not Pacific",async()=>{
  const prior=process.env.TZ;
  try{
    process.env.TZ="UTC";
    const f=await fixture();
    const report=ActivityReportSelectionSchema.parse(await (await f.app.request("http://localhost/api/v1/reports/activity?from=2026-09-20&to=2026-09-20")).json());
    assert.equal(report.totalRuns,3);
    assert.equal(report.volume?.timeZone,"America/Los_Angeles");
    assert.equal(report.volume?.interval.start,"2026-09-20T00:00:00.000-07:00");
  }finally{if(prior===undefined)delete process.env.TZ;else process.env.TZ=prior;}
});

it("serves and exports the same reviewed Activity summary snapshot and refuses substitution after mutation",async()=>{
  const f=await fixture();await f.artifacts.ready;
  const report=ActivityReportSelectionSchema.parse(await (await f.app.request("http://localhost/api/v1/reports/activity?from=2026-09-20&to=2026-09-20")).json());
  assert.equal(report.totalRuns,3);assert.equal(report.inFlightRuns,3);
  const file=await f.xlsx.export(ActorIdSchema.parse("synthetic-operator"),{requestVersion:3,selection:{kind:"activity",from:report.from,to:report.to,snapshotToken:report.snapshot.token}});
  const sheets=await readXlsxFile(file.bytes),summary=sheets.find(sheet=>sheet.sheet==="Summary");assert.ok(summary);
  assert.deepEqual(summary.data.find(row=>row[0]==="Total runs")?.slice(0,2),["Total runs",3]);
  assert.deepEqual(summary.data.find(row=>row[0]==="Distinct people")?.slice(0,2),["Distinct people",0]);
  assert.equal(file.evidence.workbookVersion,3);assert.equal("requestedBy" in file.evidence&&file.evidence.requestedBy,"synthetic-operator");
  assert.deepEqual(f.database.authority.operatorXlsxExports.get(file.evidence.exportId),file.evidence);

  assert.throws(()=>f.activity.readSelected(report.from,report.to,report.snapshot.token),{ code: "ACTIVITY_SNAPSHOT_STALE_OR_SELECTION_MISMATCH" });
});

it("binds every preset and Custom range to one selected report in decoded CSV and XLSX bytes", async () => {
  const f = await fixture({ rangeAware: true });
  await f.artifacts.ready;
  for (const selection of RANGE_AWARE_SELECTIONS) {
    const expectedRuns = f.activityDays.filter((day) => day >= selection.from && day <= selection.to).length;
    const response = await f.app.request(`http://localhost/api/v1/reports/activity?${new URLSearchParams({ from: selection.from, to: selection.to })}`);
    assert.equal(response.status, 200, `${selection.name} report request`);
    const report = ActivityReportSelectionSchema.parse(await response.json());
    assert.equal(report.from, selection.from);
    assert.equal(report.to, selection.to);
    assert.equal(report.snapshot.from, selection.from);
    assert.equal(report.snapshot.to, selection.to);
    assert.equal(report.totalRuns, expectedRuns);
    assert.equal(report.workflows.reduce((total, workflow) => total + workflow.runs, 0), expectedRuns);
    assert.equal(report.days.reduce((total, day) => total + day.runs, 0), expectedRuns);
    assert.equal(report.volume.coveredRuns, expectedRuns);
    assert.equal(report.volume.buckets.reduce((total, bucket) => total + bucket.runs, 0), expectedRuns);

    const selected = f.activity.readSelected(report.from, report.to, report.snapshot.token);
    assert.equal(selected.snapshot.token, report.snapshot.token);
    assert.equal(selected.snapshot.reportDigest, report.snapshot.reportDigest);
    assert.deepEqual(selected.volume, report.volume);

    const populationResponse = await f.app.request(`http://localhost/api/v1/reports/activity/population?${new URLSearchParams({ from: report.from, to: report.to })}`);
    assert.equal(populationResponse.status, 200);
    const population = ActivityPopulationSelectionSchema.parse(await populationResponse.json());
    const csvResponse = await f.app.request(`http://localhost/api/v1/reports/activity/population.csv?${new URLSearchParams({
      from: report.from,
      to: report.to,
      snapshot: population.snapshot.token,
    })}`);
    assert.equal(csvResponse.status, 200, `${selection.name} CSV request`);
    assert.equal(csvResponse.headers.get("x-selection-digest"), sha256Hex(population.snapshot.token));
    const csvRows = parseActivityCsv(await csvResponse.text());
    const csvRow = (label: string): readonly string[] => {
      const row = csvRows.find((candidate) => candidate[0] === label);
      assert.ok(row, `${selection.name} CSV omitted ${label}`);
      return row;
    };
    assert.deepEqual(csvRow("Window from"), ["Window from", report.from]);
    assert.deepEqual(csvRow("Window to"), ["Window to", report.to]);
    assert.deepEqual(csvRow("Runs in range"), ["Runs in range", String(expectedRuns)]);
    const populationHeading = csvRows.findIndex(row => row[0] === "Complete selected run population");
    assert.ok(populationHeading > 0, `${selection.name} CSV omitted the population section`);
    const summaryCsvRows = csvRows.slice(0, populationHeading);

    const xlsxRequest = {
      requestVersion: 3,
      selection: { kind: "activity", from: report.from, to: report.to, snapshotToken: report.snapshot.token },
    } as const;
    const xlsxResponse = await f.app.request("http://localhost/api/v1/exports/xlsx", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(xlsxRequest),
    });
    assert.equal(xlsxResponse.status, 200, `${selection.name} XLSX request`);
    assert.equal(xlsxResponse.headers.get("x-selection-digest"), sha256Hex(report.snapshot.token));
    const exportId = xlsxResponse.headers.get("x-operator-export-id");
    assert.ok(exportId, `${selection.name} XLSX export id`);
    const evidence = f.database.authority.operatorXlsxExports.get(exportId);
    assert.ok(evidence, `${selection.name} XLSX evidence`);
    assert.equal(evidence.workbookVersion, 3);
    if (evidence.workbookVersion !== 3 || evidence.selection.kind !== "activity") {
      throw new Error("activity-xlsx-selection-evidence-missing");
    }
    assert.equal(evidence.selection.snapshot.from, report.from);
    assert.equal(evidence.selection.snapshot.to, report.to);
    assert.equal(evidence.selection.snapshot.authorityGeneration, report.snapshot.authorityGeneration);
    assert.equal(evidence.selection.snapshot.reportDigest, report.snapshot.reportDigest);
    const xlsxBytes = Buffer.from(await xlsxResponse.arrayBuffer());
    assert.equal(xlsxBytes.byteLength, evidence.download.byteLength);
    assert.equal(createHash("sha256").update(xlsxBytes).digest("hex"), evidence.download.sha256);

    const sheets = await readXlsxFile(xlsxBytes);
    const readMe = sheets.find((sheet) => sheet.sheet === "Read Me");
    const summary = sheets.find((sheet) => sheet.sheet === "Summary");
    const byDay = sheets.find((sheet) => sheet.sheet === "By Day");
    assert.ok(readMe);
    assert.ok(summary);
    assert.ok(byDay);
    assert.deepEqual(readMe.data.find((row) => row[0] === "Selection")?.slice(0, 2), [
      "Selection",
      `${report.from} through ${report.to}, inclusive`,
    ]);
    assert.deepEqual(readMe.data.find((row) => row[0] === "Runs")?.slice(0, 2), ["Runs", expectedRuns]);
    assert.deepEqual(summary.data.find((row) => row[0] === "Total runs")?.slice(0, 2), ["Total runs", expectedRuns]);
    assert.equal(byDay.data.slice(1).reduce((total, row) => total + Number(row[1]), 0), expectedRuns);
    assert.equal(JSON.stringify({ report, summaryCsvRows, sheets }).includes(PRIVATE_ACTIVITY_LABEL), false);
  }
});

it("binds Activity volume series into the snapshot digest for CSV and XLSX downloads",async()=>{
  const f=await fixture({dynamicVolumeSeries:true});await f.artifacts.ready;
  const report=ActivityReportSelectionSchema.parse(await (await f.app.request("http://localhost/api/v1/reports/activity?from=2026-09-20&to=2026-09-20")).json());
  const generation=f.database.getMeta().authorityGeneration;
  assert.equal(report.volume.coveredRuns,report.totalRuns);

  f.setShiftVolumeSeries(true);
  const changed=ActivityReportSelectionSchema.parse(await (await f.app.request("http://localhost/api/v1/reports/activity?from=2026-09-20&to=2026-09-20")).json());
  assert.equal(f.database.getMeta().authorityGeneration,generation);
  assert.equal(changed.snapshot.authorityGeneration,report.snapshot.authorityGeneration);
  const {volume:originalVolume,snapshot:originalSnapshot,...originalCore}=report;
  const {volume:changedVolume,snapshot:changedSnapshot,...changedCore}=changed;
  assert.deepEqual(changedCore,originalCore);
  assert.deepEqual(changedVolume,shiftActivityVolumeSeries({...originalCore,volume:originalVolume}).volume);
  assert.notEqual(changedSnapshot.reportDigest,originalSnapshot.reportDigest);
  assert.notEqual(changedSnapshot.token,originalSnapshot.token);
  const {reportDigest:changedDigest,token:changedToken,...changedIdentity}=changedSnapshot;
  const {reportDigest:originalDigest,token:originalToken,...originalIdentity}=originalSnapshot;
  assert.notEqual(changedDigest,originalDigest);assert.notEqual(changedToken,originalToken);
  assert.deepEqual(changedIdentity,originalIdentity);
  assert.throws(()=>f.activity.readSelected(report.from,report.to,report.snapshot.token),{ code: "ACTIVITY_SNAPSHOT_CONTENT_MISMATCH" });

  const xlsxRequest={requestVersion:3,selection:{kind:"activity" as const,from:report.from,to:report.to,snapshotToken:report.snapshot.token}};
  await assert.rejects(f.xlsx.export(ActorIdSchema.parse("synthetic-operator"),xlsxRequest),{ code: "ACTIVITY_SNAPSHOT_CONTENT_MISMATCH" });
  const xlsx=await f.app.request("http://localhost/api/v1/exports/xlsx",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify(xlsxRequest)});
  assert.equal(xlsx.status,409);
  assert.equal(f.database.getMeta().authorityGeneration,generation);
});

it("exports the complete ordered collected search values with coverage and exact snapshot ownership",async()=>{
  const f=await fixture();await f.artifacts.ready;
  const query={q:"",scope:"all" as const,facets:{from:"2026-09-20",to:"2026-09-20"},limit:1};
  const page=f.search.search(query),selection={kind:"search" as const,query,snapshot:{...page.snapshot,generatedAt:page.generatedAt}};
  assert.equal(page.results.length,1);assert.equal(page.totalMatches,3);
  const response=exportSearchMetadata(f,{format:"diagnostic",selection}),text=await response.text();
  const diagnostic=JSON.parse(text) as {format:number;selection:{kind:string;query:unknown;snapshot:{generatedAt:string;authorityGeneration:number;order:string;totalMatches:number;coverage:unknown;sourceIdentity:string}};totalMatches:number;coverage:unknown;rows:{runId:string;traceId:string;runNumber:{state:string;value?:number;reason?:string}}[]};
  assert.equal(diagnostic.totalMatches,3);assert.deepEqual(diagnostic.coverage,page.coverage);assert.equal(diagnostic.rows.length,3);
  assert.equal(diagnostic.format,2);
  assert.equal(diagnostic.selection.kind,"search");
  assert.deepEqual(diagnostic.selection.query,query);
  const {sourceIdentity,...snapshotValues}=diagnostic.selection.snapshot;
  assert.match(sourceIdentity,/^[a-f0-9]{64}$/u);
  assert.deepEqual(snapshotValues,{generatedAt:page.generatedAt,authorityGeneration:page.snapshot.authorityGeneration,order:page.snapshot.order,totalMatches:page.totalMatches,coverage:page.coverage});
  assert.equal(diagnostic.rows[0]?.runId,page.results[0]?.runId);
  assert.equal(diagnostic.rows[0]?.traceId,page.results[0]?.traceId);
  assert.ok(text.includes("complete-search-diagnostic-metadata"));
  assert.ok(!text.includes("queryText\":\"omitted"));
  const csv=await exportSearchMetadata(f,{format:"csv",selection}).text();assert.match(csv,/Matches,3/u);assert.match(csv,/Run id,Trace id,Retry of,Subject,Actor/u);
  const xlsx=await f.xlsx.export(ActorIdSchema.parse("synthetic-operator"),{requestVersion:3,selection});
  const sheets=await readXlsxFile(xlsx.bytes),runs=sheets.find(sheet=>sheet.sheet==="Runs");assert.ok(runs);
  assert.equal(runs.data.length,4);assert.deepEqual(runs.data.slice(1).map(row=>row[0]),diagnostic.rows.map(row=>row.runNumber.value));
  assert.doesNotMatch(JSON.stringify(sheets),/Private Ingress Subject|10000000/u);
  assert.throws(()=>exportSearchMetadata(f,{format:"csv",selection}),/snapshot/u);
});

it("issues the Activity token on a read lane and accepts it for the XLSX, refusing a forged or expired one",async()=>{
  const f=await fixture({lanes:true});await f.artifacts.ready;
  const snapshot=vi.spyOn(f.database,"withAuthorityReadSnapshot").mockImplementation(()=>{throw new Error("main-connection read");});
  try{
    const served=await f.app.request("http://localhost/api/v1/reports/activity?from=2026-09-20&to=2026-09-20");
    assert.equal(served.status,200);
    const report=ActivityReportSelectionSchema.parse(await served.json());
    assert.equal(report.totalRuns,3);
    const exportOf=(snapshotToken:string)=>f.app.request("http://localhost/api/v1/exports/xlsx",{method:"POST",headers:{"content-type":"application/json"},
      body:JSON.stringify({requestVersion:3,selection:{kind:"activity",from:report.from,to:report.to,snapshotToken}})});
    const workbook=await exportOf(report.snapshot.token);
    assert.equal(workbook.status,200);
    const summary=(await readXlsxFile(Buffer.from(await workbook.arrayBuffer()))).find(sheet=>sheet.sheet==="Summary");assert.ok(summary);
    assert.deepEqual(summary.data.find(row=>row[0]==="Total runs")?.slice(0,2),["Total runs",3]);
    const exportRequest=(snapshotToken:string)=>({requestVersion:3 as const,selection:{kind:"activity" as const,from:report.from,to:report.to,snapshotToken}});
    const operator=ActorIdSchema.parse("synthetic-operator");
    await assert.rejects(f.xlsx.export(operator,exportRequest(`${report.snapshot.token}x`)),{ code: "ACTIVITY_SNAPSHOT_INVALID_OR_EXPIRED" });
    const population=await f.app.request("http://localhost/api/v1/reports/activity/population?from=2026-09-20&to=2026-09-20");
    assert.equal(population.status,200);
    assert.equal(ActivityPopulationSelectionSchema.parse(await population.json()).report.totalRuns,3);
    f.clock.advanceWall(15*60_000);
    await assert.rejects(f.xlsx.export(operator,exportRequest(report.snapshot.token)),{ code: "ACTIVITY_SNAPSHOT_INVALID_OR_EXPIRED" });
    assert.equal(snapshot.mock.calls.length,0);
  }finally{snapshot.mockRestore();}
});

it("rejects report token tampering, mismatched range, foreign signer and expiry without returning a replacement report",async()=>{
  const f=await fixture();await f.artifacts.ready;const report=f.activity.read("2026-09-20","2026-09-20");
  assert.throws(()=>f.activity.readSelected(report.from,"2026-09-21",report.snapshot.token),{ code: "ACTIVITY_SNAPSHOT_STALE_OR_SELECTION_MISMATCH" });
  assert.throws(()=>f.activity.readSelected(report.from,report.to,`${report.snapshot.token}x`),{ code: "ACTIVITY_SNAPSHOT_INVALID_OR_EXPIRED" });
  const { activity: restarted }=composeActivity({database:f.database,clock:f.clock,descriptors:{resolve:()=>undefined},ledger:createTransactionHistory(f.database.authority)});
  assert.throws(()=>restarted.readSelected(report.from,report.to,report.snapshot.token),{ code: "ACTIVITY_SNAPSHOT_INVALID_OR_EXPIRED" });
  f.clock.advanceWall(15*60_000);
  assert.throws(()=>f.activity.readSelected(report.from,report.to,report.snapshot.token),{ code: "ACTIVITY_SNAPSHOT_INVALID_OR_EXPIRED" });
  const expiredRequest={requestVersion:3 as const,selection:{kind:"activity" as const,from:report.from,to:report.to,snapshotToken:report.snapshot.token}};
  await assert.rejects(f.xlsx.export(ActorIdSchema.parse("synthetic-operator"),expiredRequest),{ code: "ACTIVITY_SNAPSHOT_INVALID_OR_EXPIRED" });
  const expiredXlsx=await f.app.request("http://localhost/api/v1/exports/xlsx",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify(expiredRequest)});
  assert.equal(expiredXlsx.status,409);
});

it("the client checks report range identity and forwards cancellation",async()=>{
  const f=await fixture();await f.artifacts.ready;const report=f.activity.read("2026-09-20","2026-09-20"),controller=new AbortController();
  let observedSignal:AbortSignal|undefined;
  const client=createActivityQueries(createDashboardTransport({baseUrl:"http://localhost",fetchImpl:(url,init)=>{
    observedSignal=init?.signal??undefined;return Promise.resolve(f.app.request(url,init));
  }}));
  const read=await client.activityReport(report.from,report.to,controller.signal);assert.ok(observedSignal);assert.equal(observedSignal.aborted,false);
  const cancelled = new AbortController();
  const reason = new Error("caller cancelled");
  let transportSignal: AbortSignal | undefined;
  const pendingClient = createActivityQueries(createDashboardTransport({ baseUrl: "http://localhost", fetchImpl: (_url, init) => new Promise((_resolve, reject) => {
    transportSignal = init?.signal ?? undefined;
    assert.ok(transportSignal);
    transportSignal.addEventListener("abort", () => reject(reason), { once: true });
  }) }));
  const pending = pendingClient.activityReport(report.from, report.to, cancelled.signal);
  assert.ok(transportSignal);
  assert.equal(transportSignal.aborted, false);
  const rejected = assert.rejects(pending, /caller cancelled/u);
  cancelled.abort(reason);
  assert.equal(transportSignal.aborted, true);
  assert.equal(transportSignal.reason, cancelled.signal.reason);
  await rejected;
  const wrong=createActivityQueries(createDashboardTransport({baseUrl:"http://localhost",fetchImpl:()=>Promise.resolve(Response.json(read))}));
  await assert.rejects(wrong.activityReport("2026-09-19","2026-09-19"),/identity-mismatch/u);
});


it("retains complete unregistered open results and distinctive absence reasons in decoded JSON, CSV and XLSX", async () => {
  const f = await fixture();
  const query = { q: "", scope: "all" as const, facets: { from: "2026-09-20", to: "2026-09-20" }, limit: 50 };
  const page = f.search.search(query);
  const results = page.results.map(result => CrossDateSearchResultSchema.parse({
    ...result,
    workflowId: "synthetic-unregistered-workflow",
    registration: { state: "unregistered", reason: "=distinct registration refusal 10800001" },
    priority: "bulk",
    runNumber: { state: "absent", reason: "distinct missing ordinal 10800002" },
    endedAt: { state: "absent", reason: "distinct open-run ending 10800003" },
    retryOf: { state: "absent", reason: "distinct retry absence 10800004" },
    metadata: { ...result.metadata, version: 23 },
  }));
  const collectedPage = { ...page, results };
  const deps = { sourceIdentity: f.sourceIdentity, withSearchSnapshot: f.withSearchSnapshot, search: { ...f.search, searchSelected: () => collectedPage } };
  const selection = { kind: "search" as const, query, snapshot: { ...page.snapshot, generatedAt: page.generatedAt } };
  const diagnostic: unknown = await exportSearchMetadata(deps, { format: "diagnostic", selection }).json();
  assert.ok(typeof diagnostic === "object" && diagnostic !== null && "rows" in diagnostic);
  assert.deepEqual(CrossDateSearchResultSchema.array().parse(diagnostic.rows), results);
  const csv = parseActivityCsv(await exportSearchMetadata(deps, { format: "csv", selection }).text());
  const headerIndex = csv.findIndex(row => row[0] === "Run number");
  const headers = csv[headerIndex];
  assert.ok(headers);
  const row = csv[headerIndex + 1];
  assert.ok(row);
  const csvValue = (column: string) => { const index = headers.indexOf(column); assert.ok(index >= 0, column); return row[index]; };
  assert.equal(csvValue("Workflow id"), "synthetic-unregistered-workflow");
  assert.equal(csvValue("Registration reason"), "'=distinct registration refusal 10800001");
  assert.equal(csvValue("Run number reason"), "distinct missing ordinal 10800002");
  assert.equal(csvValue("Ended at reason"), "distinct open-run ending 10800003");
  assert.equal(csvValue("Retry reason"), "distinct retry absence 10800004");
  assert.equal(csvValue("Priority"), "bulk");
  assert.equal(csvValue("Match field"), results[0]?.match.field);
  assert.equal(csvValue("Match strength"), results[0]?.match.strength);
  assert.equal(csvValue("Version"), "23");
  const bytes = await composeOperatorXlsxWorkbook(collectSearchDocument(deps, selection));
  const sheets = await readXlsxFile(bytes.bytes);
  const runs = sheets.find(sheet => sheet.sheet === "Runs");
  assert.ok(runs);
  const xlsxHeaders = runs.data[0];
  const xlsxRow = runs.data[1];
  assert.ok(xlsxHeaders && xlsxRow);
  const xlsxValue = (column: string) => { const index = xlsxHeaders.indexOf(column); assert.ok(index >= 0, column); return xlsxRow[index]; };
  assert.equal(xlsxValue("Workflow id"), "synthetic-unregistered-workflow");
  assert.equal(xlsxValue("Registration reason"), "=distinct registration refusal 10800001");
  assert.equal(xlsxValue("Registration state"), "unregistered");
  assert.equal(xlsxValue("Run number state"), "absent");
  assert.equal(xlsxValue("Run number"), "distinct missing ordinal 10800002");
  assert.equal(xlsxValue("End note"), "distinct open-run ending 10800003");
  assert.equal(xlsxValue("Retry"), "distinct retry absence 10800004");
  assert.equal(xlsxValue("Priority"), "bulk");
  assert.equal(xlsxValue("Version"), 23);
});

for (const lanes of [false, true]) it(`retains the Analytics population across ${lanes ? "lane" : "local"} requests until authority or expiry changes`, async () => {
  const f = await fixture({ lanes });
  const range = "from=2026-08-22&to=2026-09-20";
  const path = "/api/v1/reports/activity/population";
  const read = async (query = range) => {
    const response = await f.app.request(`${path}?${query}`);
    assert.equal(response.status, 200);
    return ActivityPopulationSelectionSchema.parse(await response.json());
  };
  const selected = await read();
  assert.equal(selected.report.totalRuns, 3);
  f.clock.advanceWall(1_000);
  assert.equal((await read("from=2026-08-22&to=2026-09-19")).report.totalRuns, 0);
  assert.deepEqual(await read(), selected);
  const selectedRequest = (snapshot = selected.snapshot.token) => f.app.request(`${path}/selected`, {
    method: "POST", headers: OPERATOR_JSON_HEADERS, body: JSON.stringify({ from: selected.report.from, to: selected.report.to, snapshot }),
  });
  const retained = await selectedRequest();
  assert.equal(retained.status, 200);
  assert.deepEqual(ActivityPopulationSelectedReadSchema.parse(await retained.json()).selection, selected);

  f.clock.advanceWall(7.5 * 60_000 - 1_000);
  const refreshed = await read();
  assert.equal(refreshed.snapshot.authorityGeneration, selected.snapshot.authorityGeneration);
  assert.equal(Date.parse(refreshed.snapshot.expiresAt), f.clock.nowMs() + 15 * 60_000);
  assert.notEqual(refreshed.snapshot.token, selected.snapshot.token);
  const stillValid = await selectedRequest();
  assert.equal(stillValid.status, 200);
  assert.deepEqual(ActivityPopulationSelectedReadSchema.parse(await stillValid.json()).selection, selected);

  f.database.authority.runs.enqueue(runRecordOf({ seed: 3715, workflow: "historical-workflow", enqueuedAt: "2026-09-20T17:00:00Z" }));
  const changed = await read();
  assert.equal(changed.report.totalRuns, 4);
  assert.ok(changed.snapshot.authorityGeneration > selected.snapshot.authorityGeneration);
  assert.equal((await selectedRequest()).status, 409);
  f.clock.advanceWall(15 * 60_000);
  const renewed = await read();
  assert.equal(renewed.snapshot.authorityGeneration, changed.snapshot.authorityGeneration);
  assert.equal(renewed.report.totalRuns, changed.report.totalRuns);
  assert.notEqual(renewed.snapshot.token, changed.snapshot.token);
  assert.equal((await selectedRequest(changed.snapshot.token)).status, 409);
});

it("serves the complete AP1 population and reuses its nested AS1 report for XLSX", async () => {
  const f = await fixture(); await f.artifacts.ready;
  const range = { from: "2026-09-20", to: "2026-09-20" };
  const selected = ActivityPopulationSelectionSchema.parse(await (await f.app.request(`http://localhost/api/v1/reports/activity/population?${new URLSearchParams(range)}`)).json());
  assert.equal(selected.population.length, 3);
  assert.equal(selected.population.length, selected.report.totalRuns);
  assert.deepEqual(f.activity.readSelected(range.from, range.to, selected.report.snapshot.token), selected.report);
  const browse = { metric: "outstanding", page: 0, sort: { column: "name", direction: "descending" } };
  const response = await f.app.request("/api/v1/reports/activity/population/selected", {
    method: "POST", headers: OPERATOR_JSON_HEADERS, body: JSON.stringify({ ...range, snapshot: selected.snapshot.token, browse }),
  });
  assert.equal(response.status, 200);
  const read = ActivityPopulationSelectedReadSchema.parse(await response.json());
  assert.deepEqual(read.selection, selected);
  assert.deepEqual(read.browse?.identity.browse, browse);
  assert.equal(read.browse?.totalMatches, 3);
  const csv = await f.app.request(`http://localhost/api/v1/reports/activity/population.csv?${new URLSearchParams({ ...range, snapshot: selected.snapshot.token })}`);
  assert.equal(csv.status, 200);
  assert.equal(csv.headers.get("x-selection-digest"), sha256Hex(selected.snapshot.token));
  const rows = parseActivityCsv(await csv.text());
  assert.deepEqual(rows.filter(row => selected.population.some(run => run.runId === row[0])).map(row => row[0]), selected.population.map(run => run.runId));
  const xlsx = await f.xlsx.export(ActorIdSchema.parse("synthetic-operator"), { requestVersion: 3, selection: { kind: "activity", ...range, snapshotToken: selected.report.snapshot.token } });
  const sheets = await readXlsxFile(xlsx.bytes);
  assert.deepEqual(sheets.find(sheet => sheet.sheet === "Summary")?.data.find(row => row[0] === "Total runs")?.slice(0, 2), ["Total runs", 3]);
});

it("keeps population failures named and unexpected read diagnostics out of the response", async () => {
  const f = await fixture();
  for (const [error, status, code] of [
    [new ActivityPopulationError("ACTIVITY_POPULATION_SOURCE_MISMATCH"), 500, "ACTIVITY_POPULATION_SOURCE_MISMATCH"],
    [new Error("private-read-diagnostic"), 500, "DASHBOARD_READ_FAILED"],
  ] as const) {
    const app: DashboardApp = new Hono();
    app.onError((error, context) => { const failure = failureStatus(error); return context.json(failure.body, failure.status); });
    registerActivityRoutes(app, { activity: f.activity, activityPopulation: { ...f.activityPopulation, read: () => { throw error; } } });
    const response = await app.request("http://localhost/api/v1/reports/activity/population?from=2026-09-20&to=2026-09-20");
    assert.equal(response.status, status);
    assert.deepEqual(await response.json(), { state: "error", code, message: ERROR_CATALOG[code].text, retryable: false });
  }
});

it("admits only bounded same-origin Analytics selection bodies and preserves named refusals", async () => {
  const { activity, activityPopulation } = await fixture();
  const app: DashboardApp = new Hono();
  app.onError((error, context) => {
    const failure = failureStatus(error);
    return context.json(failure.body, failure.status);
  });
  registerActivityRoutes(app, { activity, activityPopulation });
  const path = "/api/v1/reports/activity/population/selected";
  const range = { from: "2026-09-20", to: "2026-09-20" };
  const post = (input: unknown, headers: HeadersInit = OPERATOR_JSON_HEADERS) =>
    app.request(path, { method: "POST", headers, body: JSON.stringify(input) });
  assert.equal((await app.request(path)).status, 404);
  assert.equal((await post({}, {})).status, 403);
  assert.equal((await post({}, { ...OPERATOR_JSON_HEADERS, "content-type": "text/plain" })).status, 415);
  for (const [input, code] of [
    [{}, "ACTIVITY_POPULATION_RANGE_INVALID"],
    [range, "ACTIVITY_SNAPSHOT_INVALID_OR_EXPIRED"],
    [{ ...range, snapshot: "ap1.a.b", extra: "private" }, "ACTIVITY_POPULATION_BROWSE_INVALID"],
    [{ ...range, snapshot: "ap1.a.b", browse: { metric: "failed", page: 0, query: "private".repeat(3000) } }, "ACTIVITY_POPULATION_BROWSE_INVALID"],
  ] as const) {
    const reply = await post(input);
    const body = await reply.text();
    assert.equal(WireErrorSchema.parse(JSON.parse(body)).code, code);
    assert.doesNotMatch(body, /private/u);
  }
});
