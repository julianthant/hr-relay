import { unusedWorkerPool } from "../../../support/helpers/backend/unused-worker-pool.js";
import { lifecycleCommandId, RunRecordService, runContinuationPort } from "../../../../src/backend/runs/lifecycle/run-record-service.js";
import { fenceWriteFixture, writeFenceFixtureInput } from "../../../support/helpers/write-fence-fixture.js";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect } from "vitest";
import { createCommandKernel } from "../../../../src/backend/runs/commands/command-kernel.js";
import type { WriteResolutionContext } from "../../../../src/backend/runs/commands/write-resolution-command.js";
import { inspectNormalAuthority } from "../../../../src/backend/storage/sqlite/authority-inspection.js";
import { createProfileFixtureSet } from "../../../support/helpers/admission-fixture.js";
import { AuthorityDatabase, detachBoundFixtureWorkers, registerBoundFixtureWorker } from "../../../support/helpers/synthetic-database-admission.js";
import { type RunRecord, RunRecordSchema } from "../../../../src/models/run/record.js";
import { deriveSchemaHash } from "../../../../src/models/validation/schema-bound-value.js";
import { RunCheckpointRecordSchema } from "../../../../src/models/workflow/checkpoint.js";
import { capturedInstantClock } from "../../../../src/rules/time/clock.js";
import { TransactionOutcomeSchema, WriteIntentRecordSchema, deriveWriteAuthorityReason } from "../../../../src/rules/write-safety/write-safety.js";
import { NO_INTAKE_PROJECTIONS, UNWIRED_INTAKE_PARSER } from "../../../support/fixtures/intake-kernel-seams.js";
import { COMMITTED_OUTCOME, CONFIG_SNAPSHOT, LATER, LATEST, LEDGER_PAYLOAD, NOW, SPAN_OUTBOX_PAYLOAD, UUID_5, UUID_6, WRITE_ATTEMPT, WRITE_INTENT_ATTEMPTING } from "../../../support/fixtures/phase1c-contract-fixtures.js";
import { QUEUED_RUN, sequentialIdFactory } from "../../../support/fixtures/phase1f-run-fixtures.js";
import { testAdmittedWorker } from "../../../support/fixtures/run-lifecycle-fixtures.js";
import { absentProbeEvidence } from "../../../support/fixtures/write-sequencer-contracts.js";
import { oneTimeWriteDescriptor } from "../../../support/fixtures/write-sequencer-descriptors.js";
import { releaseSeededWriteOwners } from "../../../support/helpers/timeline-write-fixture.js";

const profiles = createProfileFixtureSet();
export const closeParkedWriteProfiles = () => profiles.close();

type CorruptionTable = "write_intents" | "run_checkpoints" | "run_evidence" | "write_attempts" | "command_audits";

export function withCorruptedAuthority(
  path: string,
  table: CorruptionTable,
  corrupt: (raw: DatabaseSync) => void,
  check: () => void,
): void {
  using raw = new DatabaseSync(path);
  const column = table === "write_intents" ? "publication_json" : "payload_json";
  const triggers = table === "write_intents" ? [] : raw
    .prepare("SELECT name, sql FROM sqlite_schema WHERE type='trigger' AND tbl_name=? ORDER BY rowid").all(table);
  const original = raw.prepare(`SELECT rowid AS row_key, ${column} AS bytes FROM ${table}`).all();
  raw.exec("BEGIN");
  for (const trigger of triggers) raw.exec(`DROP TRIGGER "${String(trigger.name).replaceAll('"', '""')}"`);
  corrupt(raw);
  raw.exec("COMMIT");
  const restore = () => {
    raw.exec("BEGIN");
    const update = raw.prepare(`UPDATE ${table} SET ${column}=? WHERE rowid=?`);
    for (const row of original) update.run(row.bytes, row.row_key);
    for (const trigger of triggers) raw.exec(String(trigger.sql));
    raw.exec("COMMIT");
  };
  let checked = false;
  try {
    check();
    checked = true;
  } finally {
    restoreAfterCheck(restore, checked);
  }
}

function restoreAfterCheck(restore: () => void, checked: boolean): void {
  try {
    restore();
  } catch (error) {
    if (checked) throw error;
  }
}

const cleanups:(()=>void | Promise<void>)[]=[];
export async function closeParkedWriteFixtures() {
  for (const cleanup of cleanups.splice(0)) await cleanup();
}
function seedParkedRun(db: AuthorityDatabase, path: string) {
  db.authority.runtimeConfig.initialize(CONFIG_SNAPSHOT);
  const run=RunRecordSchema.parse({...QUEUED_RUN,envelope:{...QUEUED_RUN.envelope,workflow:WRITE_INTENT_ATTEMPTING.workflowId,
    configSnapshotId:CONFIG_SNAPSHOT.configSnapshotId,configFingerprint:CONFIG_SNAPSHOT.fingerprint},version:5,claimGeneration:1,
    lifecycle:{state:"parked-write",writeIntentId:WRITE_INTENT_ATTEMPTING.writeIntentId,intentGeneration:1,
      parkedAt:NOW,code:"unknown",message:"offline indeterminate probe"}});
  const admitted=testAdmittedWorker(db,capturedInstantClock(NOW),{path,workflow:run.envelope.workflow,poolIndex:1,browserSystems:[]});
  return db.withAuthorityTransaction(() => parkFixtureAttempt(db, run, admitted.workerId));
}

function parkFixtureAttempt(db: AuthorityDatabase, run: RunRecord, worker: string) {
  db.authority.runs.enqueue({...run,version:1,claimGeneration:0,lifecycle:{state:"queued"}});
  const claim=db.authority.runs.claimNext({workflow:run.envelope.workflow,workerId:worker,now:NOW});
  expect(claim.state).toBe("claimed");
  if(claim.state !== "claimed")throw new Error("fixture claim failed");
  const validating=db.authority.runs.transition({runId:run.envelope.runId,expectedVersion:claim.run.version,
    claim:{workerId:worker,claimGeneration:1},lifecycle:{state:"validating",workerId:worker,claimedAt:NOW,heartbeatAt:NOW},now:NOW});
  expect(validating.state).toBe("applied");
  if(validating.state !== "applied")throw new Error("fixture validation failed");
  const running=db.authority.runs.transition({runId:run.envelope.runId,expectedVersion:validating.run.version,
    claim:{workerId:worker,claimGeneration:1},lifecycle:{state:"running",workerId:worker,claimedAt:NOW,heartbeatAt:NOW,currentNodeId:"termination"},now:NOW});
  expect(running.state).toBe("applied");
  if(running.state !== "applied")throw new Error("fixture run failed");
  fenceWriteFixture(db, {intent:WRITE_INTENT_ATTEMPTING,attempt:WRITE_ATTEMPT});
  const parkedRun=db.authority.runs.transition({runId:run.envelope.runId,expectedVersion:running.run.version,
    claim:{workerId:worker,claimGeneration:1},lifecycle:run.lifecycle,now:NOW});
  expect(parkedRun.state).toBe("applied");
  if(parkedRun.state !== "applied")throw new Error("fixture park admission failed");
  expect(parkedRun.run).toEqual(run);
  const reason=deriveWriteAuthorityReason("recovery-probe-unknown","probe","offline indeterminate probe");
  db.authority.writeIntents.parkAttempt({writeIntentId:WRITE_INTENT_ATTEMPTING.writeIntentId,generation:1,expectedVersion:1,
    code:"unknown",message:"offline indeterminate probe",authorityReason:reason,now:NOW});
  const original=db.authority.writeAttempts.get(WRITE_ATTEMPT.writeAttemptId)!;
  const parked=db.authority.writeIntents.get(WRITE_INTENT_ATTEMPTING.writeIntentId)!;
  if(parked.status !== "parked")throw new Error("fixture park failed");
  return { run, parked, original };
}

type SeededParkedRun = ReturnType<typeof seedParkedRun>;

function absenceRecords({ run, parked }: SeededParkedRun) {
  const resolution={commandId:UUID_5,auditId:UUID_6,writeIntentId:parked.writeIntentId,writeAttemptId:parked.currentAttemptId,
    generation:1,bindingProofDigest:parked.bindingProofDigest,idempotencyKeyDigest:parked.idempotencyKeyDigest,
    runId:run.envelope.runId,runAttempt:1,expectedRunVersion:5,decision:"absent" as const,resolvedAt:LATER};
  const command={commandId:UUID_5,family:"run",type:"resolve-write-absent",requestedAt:NOW,requestedBy:"local-operator",source:"dashboard",
    target:{runId:run.envelope.runId,expectedVersion:5,writeIntentId:parked.writeIntentId,intentGeneration:1,
      writeAttemptId:parked.currentAttemptId,bindingProofDigest:parked.bindingProofDigest},
    payload:{occurrenceKeyDigest:parked.idempotencyKeyDigest}};
  const historicalSettlement={state:"operator-confirmed-absent" as const,writeIntentId:parked.writeIntentId,generation:1,
    operator:"local-operator",confirmedAt:LATER};
  const {parkedCode:_code,message:_message,authorityReason:_reason,status:_status,...base}=parked;
  const historical=WriteIntentRecordSchema.parse({...base,status:"retryable",settlement:historicalSettlement,resolvedAt:LATER,updatedAt:LATER,version:3,resolution});
  const recheck={commandId:command.commandId,auditId:resolution.auditId,expectedRunVersion:5,requestedAt:LATER,nodeId:"termination"};
  const requested=WriteIntentRecordSchema.parse({...parked,recheck,version:3,updatedAt:LATER});
  const audit={auditId:UUID_6,request:command,result:{state:"applied",commandId:UUID_5,affectedTargets:[{family:"run",runId:run.envelope.runId}]},
    completedAt:LATER,versionChanges:[{target:{family:"run",runId:run.envelope.runId},before:5,after:6}],affectedDependencyIds:[],writeResolution:requested};
  const historicalAudit={...audit,writeResolution:historical};
  const settlement={...historicalSettlement,evidence:{...absentProbeEvidence(LATER).evidence,idempotencyKeyDigest:parked.idempotencyKeyDigest}};
  return { base, command, audit, historicalAudit, historicalSettlement, settlement, resolution, recheck };
}

function parkedAbsence(getDatabase: () => AuthorityDatabase, seeded: SeededParkedRun) {
  const { run, parked, original } = seeded;
  const { base, ...records } = absenceRecords(seeded);
  const { command, audit, settlement, resolution, recheck } = records;
  const requestRead=(request=recheck)=>{
    const db = getDatabase();
    const intent=db.authority.writeIntents.requestRecheck({writeIntentId:parked.writeIntentId,generation:1,expectedVersion:2,recheck:request});
    const service=new RunRecordService({database:db,clock:capturedInstantClock(LATER),ids:sequentialIdFactory("b"),publishQueued:()=>{}});
    const resumed=runContinuationPort(service).transition({commandId:lifecycleCommandId("write-recheck",request.commandId),
      runId:run.envelope.runId,expectedVersion:5,lifecycle:{state:"queued"},startAt:"termination",
      writeResolution:{kind:"recheck",commandId:request.commandId,writeIntentId:parked.writeIntentId,generation:1,
        writeAttemptId:original.writeAttemptId,bindingProofDigest:parked.bindingProofDigest}});
    if(resumed.state !== "applied")throw new Error("fixture continuation failed");
    return {run:resumed.run,intent};
  };
  const claimRead=(now=LATER)=>{
    const db = getDatabase();
    const {claim}=writeFenceFixtureInput(db,{intent:{...WRITE_INTENT_ATTEMPTING,fencedAt:now},attempt:{...WRITE_ATTEMPT,fencedAt:now}});
    const running=db.authority.runs.get(run.envelope.runId);
    if(running?.lifecycle.state !== "running")throw new Error("fixture read claim failed");
    const active=db.authority.runs.transition({runId:run.envelope.runId,expectedVersion:running.version,claim,now,
      lifecycle:{...running.lifecycle,currentNodeId:"termination"}});
    if(active.state !== "applied")throw new Error("fixture node transition failed");
    return {run:active.run,claim};
  };
  const apply=(fault?:"audit"|"intent"|"run")=>getDatabase().withAuthorityTransaction(repositories=>{
    repositories.commands.insert(command);repositories.commandAudits.insert(audit);
    if(fault === "audit")throw new Error("resolution-fault");
    requestRead();
    if(fault === "run")throw new Error("resolution-fault");
    const active=claimRead();
    const result=getDatabase().writes.settleResolvedParkedAbsence({writeIntentId:parked.writeIntentId,generation:1,expectedIntentVersion:3,settlement,resolution,claim:active.claim});
    if(fault === "intent")throw new Error("resolution-fault");
    expect(result).toEqual({...base,status:"retryable",settlement,resolvedAt:LATER,updatedAt:LATER,version:4,resolution});
    return active.run;
  });
  return { ...records, requestRead, claimRead, apply };
}

export async function fixture(faultStep?:string) {
  let activeFault=faultStep;
  const profile=await profiles.create();
  const path=profile.path;
  mkdirSync(join(profile.stateRoot,"locks"),{recursive:true,mode:0o700});
  const open=()=>AuthorityDatabase.open({path,busyTimeoutMs:250,migrationOwner:"native-test"},
    { writeCommitHooks: {afterStorageStep:step=>{if(step === activeFault)throw new Error("resolution-storage-fault");}} });
  let db=open();
  let closed=false;
  let bindWorkers=()=>{};
  cleanups.push(async ()=>{
    if (closed) { db=open(); closed=false; bindWorkers(); }
    releaseSeededWriteOwners(db,LATEST);db.close();closed=true;await profile.close();
  });
  const seeded = seedParkedRun(db, path);
  const { run } = seeded;
  bindWorkers=()=>{
    for (const slot of db.authority.workerSlots.list(run.envelope.workflow)) {
      if (slot.retiredAt !== null) continue;
      registerBoundFixtureWorker({ database: db, path, workerId: slot.workerId, clock: capturedInstantClock(LATEST) });
    }
  };
  const absence = parkedAbsence(() => db, seeded);
  const rawMutation=<T>(work:(raw:DatabaseSync)=>T):T=>{const raw=new DatabaseSync(path);try{return work(raw);}finally{raw.close();}};
  const inspect=()=>{const raw=new DatabaseSync(path,{readOnly:true});try{return inspectNormalAuthority(raw);}finally{raw.close();}};
  const restart=()=>{
    detachBoundFixtureWorkers(db);db.close();closed=true;db=open();closed=false;bindWorkers();
  };
  return {path,get db(){return db;},...seeded,...absence,rawMutation,inspect,setFault:(step:string)=>{activeFault=step;},restart};
}
export function positive(f:Awaited<ReturnType<typeof fixture>>) {
  const resolution={...f.resolution,decision:"present" as const};
  const proof=LEDGER_PAYLOAD.proof;
  const command={...f.command,type:"recheck-write",payload:{occurrenceKeyDigest:f.parked.idempotencyKeyDigest}};
  const audit={...f.audit,request:command};
  const outcome={...COMMITTED_OUTCOME,proofSource:"recovery-probe"};
  const transaction={...LEDGER_PAYLOAD,traceId:f.run.envelope.traceId,proofSource:"recovery-probe"};
  const committedSpan={...SPAN_OUTBOX_PAYLOAD,traceId:f.run.envelope.traceId,outcome};
  const checkpoint=RunCheckpointRecordSchema.parse({workflowId:f.run.envelope.workflow,itemId:f.run.envelope.itemId,nodeId:"termination",
    runId:f.run.envelope.runId,attempt:1,claimGeneration:2,descriptorVersion:1,contractFingerprint:f.run.envelope.contractFingerprint,
    implFingerprint:f.run.envelope.contractFingerprint,output:{schemaHash:deriveSchemaHash(TransactionOutcomeSchema,"output"),value:outcome},
    provenance:[],writtenAt:LATER});
  const commit={writeIntentId:f.parked.writeIntentId,generation:1,completionProof:proof,confirmedAt:LATER,outcome,transaction,committedSpan};
  const apply=()=>f.db.withAuthorityTransaction(repositories=>{
    repositories.commands.insert(command);repositories.commandAudits.insert(audit);
    f.requestRead();
    const {claim}=writeFenceFixtureInput(f.db,{intent:WRITE_INTENT_ATTEMPTING,attempt:WRITE_ATTEMPT});
    const report=f.db.writes.commitRecheckedParkedWrite({commit,checkpoint,expectedIntentVersion:3,resolution,claim});
    const running=repositories.runs.get(f.run.envelope.runId)!;
    repositories.runs.transition({runId:f.run.envelope.runId,expectedVersion:running.version,claim,lifecycle:{state:"queued"},now:LATER});
    return report;
  });
  return {apply,command,audit,checkpoint,transaction,committedSpan,commit};
}
export function kernel(f:Awaited<ReturnType<typeof fixture>>,fault?:"audit"|"mismatch",present=false) {
  let preparations=0;
  const unused=():never=>{throw new Error("unused offline port");};
  const prepare=(repositories:typeof f.db.authority,context:WriteResolutionContext)=>{
    preparations+=1;
    const recheck={...f.recheck,auditId:context.auditId};
    const intent=WriteIntentRecordSchema.parse({...f.audit.writeResolution,recheck});
    const run=RunRecordSchema.parse({...f.run,envelope:{...f.run.envelope,startAt:"termination"},lifecycle:{state:"queued"},version:6,updatedAt:LATER});
    expect(repositories.commandAudits.get(context.auditId)).toBeUndefined();
    return {outcome:{run,intent},applyAfterAudit:()=>{
      expect(repositories.commandAudits.get(context.auditId)).toBeDefined();
      if(fault === "audit")throw new Error("kernel-after-audit-fault");
      const actual=f.requestRead(recheck);
      return {run:fault === "mismatch" ? RunRecordSchema.parse({...actual.run,displayName:"mismatched actual result"}) : actual.run,intent:actual.intent};
    }};
  };
  const lifecycle=new RunRecordService({database:f.db,clock:capturedInstantClock(LATER),ids:sequentialIdFactory("b"),publishQueued:()=>{}});
  const descriptor=oneTimeWriteDescriptor(undefined, {id:f.run.envelope.workflow,version:f.run.envelope.descriptorVersion,
    contractFingerprint:f.run.envelope.contractFingerprint});
  const instance=createCommandKernel({authority:f.db,lifecycle,clock:capturedInstantClock(LATER),ids:sequentialIdFactory(),appVersion:"1.0.0",
    descriptors:{resolve:id=>id === descriptor.id ? descriptor : undefined},
    configIdentity:{configSnapshotId:CONFIG_SNAPSHOT.configSnapshotId,configFingerprint:CONFIG_SNAPSHOT.fingerprint},
    intakeParser:UNWIRED_INTAKE_PARSER,intakeProjections:NO_INTAKE_PROJECTIONS,
    workerRuntime:{pool:unusedWorkerPool(unused)},
    writeResolution:{recheck:present ? prepare : unused,resolveAbsent:present ? unused : prepare}});
  return {instance,preparations:()=>preparations};
}
