import assert from "node:assert/strict";
import { describe, it } from "vitest";
import { createTaskProvenanceCollector } from "../../../../src/backend/runs/provenance/task-provenance.js";
import { createDeterministicCrmOnboardingDriver } from "../../../../src/backend/systems/crm/driver/fake.js";
import { createDeterministicUcpathPersonOrgDriver } from "../../../../src/backend/systems/ucpath/driver/fake.js";
import { searchPersonOrgTask } from "../../../../src/backend/systems/ucpath/tasks/search-person-org.js";
import { searchOnboardingRecordsTask } from "../../../../src/backend/systems/crm/tasks/search-onboarding-records.js";
import { verifyOnboardingRecordTask } from "../../../../src/backend/systems/crm/tasks/verify-onboarding-record.js";
import { readOnboardingDatesTask } from "../../../../src/backend/systems/crm/tasks/read-onboarding-dates.js";
import { readResolvedIdentityTask } from "../../../../src/workflows/person-lookup/tasks/read-resolved-identity.js";
import { readActiveStatusTask } from "../../../../src/workflows/person-lookup/tasks/read-active-status.js";
import { SearchPersonOrg, SearchPersonOrgOutputSchema, UcpathCandidateSchema } from "../../../../src/models/systems/ucpath/search-person-org.js";
import { CrmVerifyOnboardingRecord } from "../../../../src/models/systems/crm/verify-onboarding-record.js";
import { CrmSearchOnboardingRecords } from "../../../../src/models/systems/crm/search-onboarding-records.js";
import { ReadOnboardingRecordOutputSchema } from "../../../../src/models/systems/crm/read-onboarding-record.js";
import { CrmReadOnboardingDates, ReadOnboardingDatesOutputSchema } from "../../../../src/models/systems/crm/read-onboarding-dates.js";
import { ReadResolvedIdentity } from "../../../../src/models/workflows/person-lookup/read-resolved-identity.js";
import { ReadActiveStatus } from "../../../../src/models/workflows/person-lookup/read-active-status.js";
import { PersonLookupInput } from "../../../../src/models/workflows/person-lookup/input.js";
import { RunCheckpointRecordSchema, type RunCheckpointRecord } from "../../../../src/models/workflow/checkpoint.js";
import { deriveSchemaHash } from "../../../../src/models/validation/schema-bound-value.js";
import { EidSchema } from "../../../../src/rules/identity/ids.js";
import { manualClock } from "../../../../src/rules/time/clock.js";
import { personLookupDescriptor } from "../../../support/helpers/registered-workflows.js";
import type { z } from "zod";
import type { DataPoint } from "../../../../src/rules/workflow/task-provenance.js";
import { observationLeafPaths, resolveObservationOrigin } from "../../../../src/models/events/data-observation-origin.js";

const NOW = "2026-08-02T18:00:00.000Z";
const RUN_ID = "aaaaaaaa-0001-4000-8000-000100000000";
const input = PersonLookupInput.parse({ emplId: "10873698", includeCrmDates: true });
const candidate = UcpathCandidateSchema.parse({ emplId: "10873698", name: "Sampleworker, Casefixture", department: "Housing Dining Hospitality", jobTitle: "Dining Assistant", employeeStatus: "active", hrStatus: "Active", startDate: "", effectiveDate: "", terminationDate: "", terminationReason: "", hdh: true });
const person = SearchPersonOrgOutputSchema.parse({ results: [candidate], selection: { status: "resolved", selected: candidate, candidateEids: [candidate.emplId] } });
const crmRecord = ReadOnboardingRecordOutputSchema.parse({ state: "found", record: { recordId: "ONB-40213", emplId: candidate.emplId, fullName: candidate.name, rawStage: "Completed" } });
const crmDates = ReadOnboardingDatesOutputSchema.parse({ emplId: candidate.emplId, state: "read", employmentDate: "2026-07-15", oathDate: "2026-06-25", reason: "" });
const crm = createDeterministicCrmOnboardingDriver({ record: crmRecord, dates: crmDates, discovery: [{ recordId: "ONB-40213", recordUrl: "https://example.invalid/record", emplId: candidate.emplId, name: candidate.name, department: candidate.department, firstDayOfService: "07/15/2026", dateSigned: "06/25/2026" }] });
const commonCtx = { captureScreenshot: async () => {}, signal: new AbortController().signal, log: { debug: () => undefined, info: () => undefined, warn: () => undefined }, fail: (_code: string, message: string): never => { throw new Error(message); } };

function collector(nodeId: string, taskId: string, checkpoints: readonly RunCheckpointRecord[],
  { skippedTasks = [], conditionSkips = [], runId = RUN_ID }: { skippedTasks?: readonly string[]; conditionSkips?: readonly string[]; runId?: string } = {},
) {
  return createTaskProvenanceCollector({ descriptor: personLookupDescriptor, canonicalInput: input,
    observationSpanPath: `pl-180000-aaaa/${nodeId}#2.3`,
    execution: { runId, traceId: "pl-180000-aaaa", attempt: 1, workflowId: personLookupDescriptor.id, nodeId, taskId },
    upstreamEvidence: { checkpoints: [...checkpoints], skippedTasks: [...skippedTasks],
      conditionEvidence: { checkpoints: [], gateResults: [], skippedTasks: [...conditionSkips], skippedGates: [] },
    }, clock: manualClock(new Date(NOW)), onRecord: () => undefined });
}
function checkpoint(nodeId: string, schema: z.ZodType, output: unknown, evidence: ReturnType<ReturnType<typeof collector>["finalizeRead"]>) {
  return RunCheckpointRecordSchema.parse({ workflowId: personLookupDescriptor.id, itemId: "33333333-3333-4333-8333-333333333333", runId: RUN_ID, nodeId, attempt: 1, claimGeneration: 1,
    output: { schemaHash: deriveSchemaHash(schema, "output"), value: output }, descriptorVersion: personLookupDescriptor.version, contractFingerprint: personLookupDescriptor.contractFingerprint,
    implFingerprint: "b".repeat(64), provenance: evidence.provenance, observationOrigins: evidence.points.flatMap(point => observationLeafPaths(point.value).map(path => ({
      path: [...point.field.split("."), ...path], origin: resolveObservationOrigin({ ...point.execution, spanPath: `pl-180000-aaaa/${nodeId}#2.3` }, point, path),
    }))), writtenAt: NOW });
}
async function readChain() {
  const searchCollector = collector("searching", SearchPersonOrg.id, []);
  const searched = await searchPersonOrgTask.impl.run({ input: { kind: "by-eid", emplId: candidate.emplId }, ctx: { ...commonCtx, recordData: searchCollector.recordData, driver: createDeterministicUcpathPersonOrgDriver(person) } });
  const searchEvidence = searchCollector.finalizeRead(searched);
  const searchCheckpoint = checkpoint("searching", SearchPersonOrg.output, searched, searchEvidence);
  const initialCollector = collector("search-identity", ReadResolvedIdentity.id, [searchCheckpoint], { skippedTasks: ["matching"] });
  const initial = await readResolvedIdentityTask.impl.run({ input: { input, person: SearchPersonOrg.output.parse(searched) }, ctx: { ...commonCtx, recordData: initialCollector.recordData } });
  const initialCheckpoint = checkpoint("search-identity", ReadResolvedIdentity.output, initial, initialCollector.finalizeRead(initial));
  const discoveryCollector = collector("cross-verify", CrmSearchOnboardingRecords.id, [initialCheckpoint, searchCheckpoint], { skippedTasks: ["matching"] });
  const discovery = await searchOnboardingRecordsTask.impl.run({ input: { eid: candidate.emplId, name: candidate.name }, ctx: { ...commonCtx, recordData: discoveryCollector.recordData, driver: crm } });
  const discoveryCheckpoint = checkpoint("cross-verify", CrmSearchOnboardingRecords.output, discovery, discoveryCollector.finalizeRead(discovery));
  const identityCollector = collector("crm-identity", ReadResolvedIdentity.id, [initialCheckpoint, discoveryCheckpoint, searchCheckpoint], { skippedTasks: ["matching"] });
  const identity = await readResolvedIdentityTask.impl.run({ input: { input, person: SearchPersonOrg.output.parse(searched), crm: CrmSearchOnboardingRecords.output.parse(discovery) }, ctx: { ...commonCtx, recordData: identityCollector.recordData } });
  const identityCheckpoint = checkpoint("crm-identity", ReadResolvedIdentity.output, identity, identityCollector.finalizeRead(identity));
  const recordCollector = collector("crm-selected-record", CrmVerifyOnboardingRecord.id, [identityCheckpoint]);
  const record = await verifyOnboardingRecordTask.impl.run({ input: CrmVerifyOnboardingRecord.input.parse(identity.crmRecord), ctx: { ...commonCtx, recordData: recordCollector.recordData, driver: crm } });
  const recordEvidence = recordCollector.finalizeRead(record);
  const recordCheckpoint = checkpoint("crm-selected-record", CrmVerifyOnboardingRecord.output, record, recordEvidence);
  const activeCollector = collector("active-status", ReadActiveStatus.id, [initialCheckpoint, identityCheckpoint, recordCheckpoint], {
    skippedTasks: ["crm-only-recovery", "crm-results"], conditionSkips: ["verify-crm-recovery"],
  });
  const active = await readActiveStatusTask.impl.run({ input: { input, identity: ReadResolvedIdentity.output.parse(identity) }, ctx: { ...commonCtx, recordData: activeCollector.recordData } });
  const activeEvidence = activeCollector.finalizeRead(active);
  const activeCheckpoint = checkpoint("active-status", ReadActiveStatus.output, active, activeEvidence);
  const datesCollector = collector("crm-dates", CrmReadOnboardingDates.id, [activeCheckpoint]);
  const dates = await readOnboardingDatesTask.impl.run({ input: { eid: candidate.emplId, name: candidate.name }, ctx: { ...commonCtx, recordData: datesCollector.recordData, driver: crm } });
  const datesEvidence = datesCollector.finalizeRead(dates);
  return { searched, searchEvidence, record, recordEvidence, active, activeEvidence, dates, datesEvidence, identity: ReadResolvedIdentity.output.parse(identity) };
}

describe("Person Lookup task implementations", () => {
  it("executes UCPath and CRM reads only through their typed semantic drivers", async () => {
    const result = await readChain();
    assert.deepEqual(result.searched, person);
    assert.deepEqual(result.searchEvidence.points.map(({ direction, field, value }) => ({ direction, field, value })), [{ direction: "read", field: "results", value: person.results }, { direction: "read", field: "selection", value: person.selection }]);
    assert.equal(result.searchEvidence.provenance.some(({ path }) => path === "results"), true);
    assert.equal(result.searchEvidence.provenance.some(({ path }) => path === "selection.candidateEids"), true);
    assert.ok(result.record.state === "checked");
    assert.equal(result.record.records[0]?.emplId, candidate.emplId);
    assert.ok(crmRecord.state === "found");
    assert.deepEqual(result.recordEvidence.points.map(({ direction, field, value }) => ({ direction, field, value })), Object.entries(result.record).map(([field, value]) => ({ direction: "read", field, value })));
    assert.deepEqual(result.dates, crmDates);
    assert.deepEqual(result.datesEvidence.points.map(({ direction, field, value }) => ({ direction, field, value })), Object.entries(crmDates).map(([field, value]) => ({ direction: "read", field, value })));
  });
  it("derives active status and fails loud when UCPath and CRM identities disagree", async () => {
    const result = await readChain();
    assert.equal(result.active.state, "active");
    assert.deepEqual(result.activeEvidence.points.map(({ direction, field, value }) => ({ direction, field, value })), Object.entries(result.active).map(([field, value]) => ({ direction: "read", field, value })));
    assert.equal(result.activeEvidence.provenance.every(({ source }) => source === "derived"), true);
    assert.ok(result.identity.crmRecord);
    const recorded: unknown[] = [];
    await assert.rejects(readActiveStatusTask.impl.run({ input: { input, identity: { ...result.identity, crmRecord: { ...result.identity.crmRecord, emplId: EidSchema.parse("10101010") } } },
      ctx: { ...commonCtx, recordData: (point) => { recorded.push(point); } } }), /The UCPath and CRM records are for different people/);
    assert.deepEqual(recorded, []);
  });
});

it("refuses forged skipped task evidence before deriving facts", () => {
  for (const skippedTasks of [["searching", "matching"], ["matching", "matching"], ["unknown"], []]) {
    assert.throws(() => collector("search-identity", ReadResolvedIdentity.id, [], { skippedTasks }));
  }
  assert.throws(() => createTaskProvenanceCollector({ descriptor: personLookupDescriptor, canonicalInput: input,
    execution: { runId: RUN_ID, traceId: "pl-180000-aaaa", attempt: 1, workflowId: personLookupDescriptor.id, nodeId: "search-identity", taskId: ReadResolvedIdentity.id },
    upstreamEvidence: { checkpoints: [], skippedTasks: ["searching", "matching"] }, clock: manualClock(new Date(NOW)), onRecord() {} }), /cannot skip required task searching/);
});


it.each([
  { title: "stable first tie", results: [candidate, { ...candidate, name: "Second, Equal" }], index: 0 },
  { title: "nonfirst preferred", results: [{ ...candidate, employeeStatus: "inactive" as const }, candidate], index: 1 },
])("binds SearchPersonOrg $title to the algorithm-selected original member", async ({results,index}) => {
  const output = SearchPersonOrgOutputSchema.parse({results,selection:{status:"resolved",selected:results[index],candidateEids:[candidate.emplId]}});
  const c=collector("searching",SearchPersonOrg.id,[]);
  const result=await searchPersonOrgTask.impl.run({input:{kind:"by-eid",emplId:candidate.emplId},ctx:{...commonCtx,recordData:c.recordData,driver:createDeterministicUcpathPersonOrgDriver(output)}});
  const evidence=c.finalizeRead(result);
  assert.deepEqual(evidence.points.find(point=>point.field==="selection")?.origins?.find(entry=>JSON.stringify(entry.path)==='["selected","name"]')?.origin.path,[index,"name"]);
});

it("refuses divergent selected driver output instead of inventing an alias",async()=>{
  const output=SearchPersonOrgOutputSchema.parse({...person,selection:{...person.selection,selected:{...candidate,name:"Divergent"}}});
  const c=collector("searching",SearchPersonOrg.id,[]);
  await assert.rejects(searchPersonOrgTask.impl.run({input:{kind:"by-eid",emplId:candidate.emplId},ctx:{...commonCtx,recordData:c.recordData,driver:createDeterministicUcpathPersonOrgDriver(output)}}),/observation alias contradicts/u);
});

it.each(["ambiguous","not-found"] as const)("does not alias a %s selection",async status=>{
  const output=SearchPersonOrgOutputSchema.parse({results:status==="ambiguous"?[candidate,{...candidate,emplId:"10101010"}]:[],selection:{status,selected:null,candidateEids:status==="ambiguous"?[candidate.emplId,"10101010"]:[],searchName:"Synthetic Person"}});
  const c=collector("searching",SearchPersonOrg.id,[]);
  const result=await searchPersonOrgTask.impl.run({input:{kind:"by-eid",emplId:candidate.emplId},ctx:{...commonCtx,recordData:c.recordData,driver:createDeterministicUcpathPersonOrgDriver(output)}});
  const selection=c.finalizeRead(result).points.find(point=>point.field==="selection");
  assert.equal(selection?.aliases,undefined);
  assert.equal(selection?.origins,undefined);
});

it.each([true,false])("preserves retained original-run replay origins and refuses unavailable source origins (lineage=%s)",async retained=>{
  const search=collector("searching",SearchPersonOrg.id,[]);
  search.recordData([{direction:"read",field:"results",value:person.results},{direction:"read",field:"selection",value:person.selection,aliases:[{path:["selected"],source:{kind:"local",field:"results",path:[0]}}]}]);
  const cp=checkpoint("searching",SearchPersonOrg.output,person,search.finalizeRead(person));
  const replay=RunCheckpointRecordSchema.parse({...cp,runId:"bbbbbbbb-0001-4000-8000-000100000000",observationOrigins:retained?cp.observationOrigins:undefined});
  const c=collector("search-identity",ReadResolvedIdentity.id,[replay], { skippedTasks: ["matching"], runId: String(replay.runId) });
  if (!retained) {
    await assert.rejects(readResolvedIdentityTask.impl.run({input:{input,person},ctx:{...commonCtx,recordData:c.recordData}}),/observation alias source checkpoint searching origin unavailable/u);
    return;
  }
  const output=await readResolvedIdentityTask.impl.run({input:{input,person},ctx:{...commonCtx,recordData:c.recordData}});
  const origin=c.finalizeRead(output).points.find(point=>point.field==="selected")?.origins?.find(entry=>JSON.stringify(entry.path)==='["name"]')?.origin;
  assert.equal(origin?.nodeId,"searching");
  assert.equal(origin?.runId,RUN_ID);
  assert.deepEqual(origin?.path,[0,"name"]);
});

it("annotates preferred and filtered candidate branches, unique CRM forwarding, and leaves multi-record unanimity derived",async()=>{
 const other={...candidate,emplId:EidSchema.parse("10101010")};
 const record={recordId:"ONB-1",recordUrl:"https://example.invalid/record",emplId:candidate.emplId,name:candidate.name,department:candidate.department,firstDayOfService:"2026-07-15",dateSigned:""};
 for(const preferred of [true,false]) {
  const points: DataPoint[]=[];
 const recordData = (point: DataPoint | readonly DataPoint[]) => { if ("field" in point) points.push(point); else points.push(...point); };
  const person=SearchPersonOrgOutputSchema.parse({results:[other,candidate],selection:preferred?{status:"resolved",selected:candidate,candidateEids:[candidate.emplId]}:{status:"ambiguous",selected:null,candidateEids:[other.emplId,candidate.emplId],searchName:candidate.name}});
  const output=await readResolvedIdentityTask.impl.run({input:{input:PersonLookupInput.parse({name:candidate.name}),person,crm:{state:"checked",records:[record]}},ctx:{...commonCtx,recordData}});
  assert.ok(output.selected);
  assert.deepEqual(points.find(point=>point.field==="selected")?.aliases?.[0].source,{kind:"dependency",nodeId:"searching",path:preferred?["selection","selected"]:["results",1]});
  assert.deepEqual(points.find(point=>point.field==="crmRecord")?.aliases?.[0].source,{kind:"dependency",nodeId:"cross-verify",path:["records",0]});
  assert.deepEqual(points.find(point=>point.field==="crmIdentity")?.aliases?.map(alias=>alias.source.kind==="dependency"?alias.source.path:null),Object.keys(output.crmIdentity??{}).map(field=>["records",0,field]));
 }
 const points: DataPoint[]=[];
 const recordData = (point: DataPoint | readonly DataPoint[]) => { if ("field" in point) points.push(point); else points.push(...point); };
 const output=await readResolvedIdentityTask.impl.run({input:{input,person,crm:{state:"checked",records:[record,{...record,recordId:"ONB-2"}]}},ctx:{...commonCtx,recordData}});
 assert.ok(output.crmIdentity);assert.equal(output.crmRecord,null);
 assert.equal(points.find(point=>point.field==="crmIdentity")?.aliases,undefined);
 assert.deepEqual(points.find(point=>point.field==="unselectedCrmRecords")?.aliases?.[0].source,{kind:"dependency",nodeId:"cross-verify",path:["records"]});
});
