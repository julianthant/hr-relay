import { START_PLAN } from "../../../support/fixtures/phase1f-run-fixtures.js";
import { PROFILE_LOG_FILES } from "../../../../src/backend/storage/events/log-mutations.js";
import { restorePrePreferencesSettingsRows, prePreferencesSettingsRow } from "../../../support/fixtures/storage/person-preferences-predecessor.js";
import { profileBrowserClosure } from "../../../../src/backend/runtime/browser/profile-browser-closure.js";
import { withOfflineMaintenanceSync, withOfflineMaintenance, createBoundProfileFixture } from "../../../support/helpers/admission-fixture.js";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { upgradeStorage } from "../../../../src/backend/storage/maintenance/upgrade.js";
import { SQLITE_MIGRATIONS } from "../../../../src/backend/storage/sqlite/migrations.js";
import { createSettingsActivationRepositories } from "../../../../src/backend/storage/sqlite/settings-activation.js";
import { debugTimelineFixture } from "../../../support/helpers/backend/debug-timeline-fixture.js";
import { createDebugEventWriter } from "../../../../src/backend/logs/debug-events.js";
import { resolveConfigWithProvenance } from "../../../../src/backend/app/config/resolve.js";
import { CONFIG_SNAPSHOT } from "../../../support/fixtures/phase1c-contract-fixtures.js";
import { AuthorityDatabase } from "../../../../src/backend/storage/sqlite/authority-database.js";
import { inspectNativeAuthority } from "../../../../src/backend/storage/sqlite/authority-inspection.js";
import { canonicalJsonStringify } from "../../../../src/rules/validation/canonical-json.js";
import { manualClock } from "../../../../src/rules/time/clock.js";
import { rebuildRuntimeIsolation } from "../../../../src/backend/app/config/runtime-isolation.js";

export const clock = manualClock(new Date("2026-10-01T12:00:00Z"));
export const closers: Array<() => void | Promise<void>> = [];

export async function fixture(){
 const profile=await createBoundProfileFixture({ pending: "onboarding" }); closers.push(async () => await profile.close());
 rmSync(profile.path);
 for (const file of PROFILE_LOG_FILES) rmSync(join(profile.stateRoot, file), { force: true });
 const root=profile.stateRoot,path=profile.path,input={stateRoot:root,processLockRoot:join(profile.workspace,rebuildRuntimeIsolation.processLockRoot),plan:false};
 return {get admission(){return profile.admission;},profileId:profile.admission.profileBinding.profileId,machine:profile.machine,finish:async ()=>
   await profile.finish(),root,path,input,run:(plan=false)=>withOfflineMaintenance(profile.admission, operation =>
   upgradeStorage(profileBrowserClosure, profile.admission, {...input,plan}, { clock, restore: operation }))};
}
export function onStoppedSource<T>(f: Awaited<ReturnType<typeof liveFixture>>, work: (source: Parameters<typeof AuthorityDatabase.stopped.inspectStoppedUpgrade>[0]) => T) {
  return withOfflineMaintenanceSync(f.admission, operation => { const stopped = f.admission.stopped.forStoppedMaintenance(operation);
    try { return work({ admission: stopped, path: f.path, processLockRoot: f.input.processLockRoot, clock }); }
    finally { if (stopped !== f.admission) stopped.release(); }
  });
}
export async function liveFixture(){
 const profile=await createBoundProfileFixture();closers.push(async ()=>await profile.close());
 const root=profile.stateRoot,path=profile.path,input={stateRoot:root,processLockRoot:join(profile.workspace,rebuildRuntimeIsolation.processLockRoot),plan:false};
 return {get admission(){return profile.admission;},root,path,input,run:(plan=false)=>withOfflineMaintenance(profile.admission,
   operation => upgradeStorage(profileBrowserClosure, profile.admission, {...input,plan}, { clock, restore: operation }))};
}
export function initialize(f: Awaited<ReturnType<typeof liveFixture>>) {
  const database = AuthorityDatabase.open(f.admission, { path: f.path, busyTimeoutMs: 250, migrationOwner: "admission-fixture" }, { clock });
  database.close();
}
export async function baselineFixture(version=1){
  const f=await fixture();rmSync(f.path,{force:true});
  const raw=new DatabaseSync(f.path,{enableForeignKeyConstraints:true});
  try {
   for(const migration of SQLITE_MIGRATIONS.filter(migration=>migration.version<=version))for(const statement of migration.statements)raw.exec(statement);
   raw.exec(`PRAGMA application_id=1217249861; PRAGMA user_version=${version}`);
   raw.prepare("INSERT INTO database_states VALUES(1,?,0,?,0,'ready')").run(version,clock.now().toISOString());
   const baseline={recordKey:randomUUID(),upgradeId:"fresh",phase:"baseline",fromSchemaVersion:0,toSchemaVersion:version,by:"local-operator",recordedAt:clock.now().toISOString()};
   raw.prepare("INSERT INTO database_upgrades VALUES(?,'fresh','baseline',NULL,?,?)").run(baseline.recordKey,JSON.stringify(baseline),baseline.recordedAt);
   const mutate=<T,>(work:()=>Readonly<{result:T;changes:number}>)=>work().result;
   const settings=createSettingsActivationRepositories({database:raw,mutate, readRecord:()=>undefined});
   const resolved=resolveConfigWithProvenance({}, {primaryDisplay:null}, clock, {stateRoot:f.root,artifactRoot:f.admission.artifactRoot});
   settings.runtimeConfig.initialize({...CONFIG_SNAPSHOT,...resolved});
   restorePrePreferencesSettingsRows(raw);
   const emitted=createDebugEventWriter({repository:debugTimelineFixture().repository,clock,build:"test"})
    .emit({category:"http",phase:"failed",correlationId:"retained-history"});
   assert.ok(emitted.state!=="queued");
   const {cursor:_cursor,...debug}=emitted.record;
   raw.prepare(`INSERT INTO timeline_events(id,workflow,run_id,worker_id,kind,occurred_at,recorded_at,retention_date,retention_class,payload_json)
    VALUES(?,NULL,NULL,NULL,'debug',?,?,?,'ordinary',json_set(?,'$.cursor',COALESCE((SELECT seq FROM sqlite_sequence WHERE name='timeline_events'),0)+1))`)
    .run(debug.eventId,debug.occurredAt,debug.recordedAt,debug.retentionDate,canonicalJsonStringify({...debug,cursor:0}));
   assert.equal(inspectNativeAuthority(raw,version).schemaVersion,version);
  } finally {raw.close();}
  return f;
 }
export function assertRetained(database:DatabaseSync,table:string,rows:Record<string,unknown>[],{stateRoot,where=""}:{stateRoot:string;where?:string}){
 if(table!=="timeline_events"){assert.deepEqual(database.prepare(`SELECT * FROM ${table}${where} ORDER BY rowid`).all().map(row=>prePreferencesSettingsRow(table,row)),rows.map(row=>({...row})));return;}
 assert.deepEqual(database.prepare("SELECT * FROM run_evidence ORDER BY rowid").all().map(row=>({...row})),rows.filter(row=>row.kind!=="debug").map(row=>({...row})));
 using dashboard=new DatabaseSync(join(stateRoot,"dashboard.db"),{readOnly:true});
 assert.deepEqual(dashboard.prepare("SELECT cursor,id,payload_json FROM debug_events ORDER BY cursor").all().map(row=>({...row})),
  rows.filter(row=>row.kind==="debug").map(row=>({cursor:row.cursor,id:row.id,payload_json:row.payload_json})));
}

export async function retainedPlan(version: 3 | 4, patch: Record<string, unknown> = {}) {
  const f=await baselineFixture(version), raw=new DatabaseSync(f.path);
  const prior=START_PLAN;
  const plan={...prior,...patch};
  let workbookRows: Record<string, unknown[]> = {};
  try {raw.prepare("INSERT INTO run_requests VALUES(?,?,?,NULL,?,?,?,?)").run(plan.startPlanId,plan.workflowId,plan.plannedBy,
   plan.expiresAt,plan.version,canonicalJsonStringify(plan),plan.createdAt);
   if(version===4){ const at = clock.now().toISOString(), id = randomUUID();
    const first = { libraryId: id, version: 1, createdAt: at, savedAt: at, workbook: { libraryId: id, name: 'Retained.xlsx', themes: [], hasFormulas: false, sheets: [{ id: 'sheet', name: 'People', width: 1, hidden: [], rows: [{ id: 'row', cells: [{ value: 'retained' }] }] }] } };
    const second = { ...first, version: 2, workbook: { ...first.workbook, name: 'Saved.xlsx' } };
    raw.prepare('INSERT INTO workbook_library(id,version,created_at,saved_at,payload_json) VALUES(?,?,?,?,?)').run(id, 2, at, at, JSON.stringify(second));
    for (const record of [first, second]) raw.prepare('INSERT INTO workbook_library_history(workbook_id,version,created_at,saved_at,payload_json) VALUES(?,?,?,?,?)').run(id, record.version, at, at, JSON.stringify(record));
    workbookRows=Object.fromEntries(["workbook_library","workbook_library_history"].map(table=>[table,raw.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all()]));
   }
  }finally{raw.close();}
  return {...f,plan,workbookRows};
}
