import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { describe, it } from "vitest";
import { RunRecordService } from "../../../../src/backend/runs/lifecycle/run-record-service.js";
import { createReceiptService } from "../../../../src/backend/runs/trust/receipt-service.js";
import { detachBoundFixtureWorkers } from "../../../support/helpers/synthetic-database-admission.js";
import { RunRecordSchema } from "../../../../src/models/run/record.js";
import { RunResultRecordSchema, deriveRunResultDigest, terminalEvidenceResult } from "../../../../src/models/run/result.js";
import { deriveSchemaHash } from "../../../../src/models/validation/schema-bound-value.js";
import { canonicalJsonStringify } from "../../../../src/rules/validation/canonical-json.js";
import { QUEUED_RUN, sequentialIdFactory } from "../../../support/fixtures/phase1f-run-fixtures.js";
import { sqliteRunReader } from "../../../support/helpers/canonical-run-reader.js";
import { NOW as NOW_m2, foundationFixture as baseFoundationFixture_m2, failure as failure_m2, id as id_m2, terminalizeFixtureFailure } from "../../../support/helpers/database-foundation/fixtures.js";
import { personLookupDescriptor } from "../../../support/helpers/registered-workflows.js";
import { AuthorityDatabase as AuthorityDatabase_m2 } from "../../../support/helpers/synthetic-storage-admission.js";
import { PersonLookupCanonicalInput } from "../../../../src/workflows/person-lookup/workflow.js";

async function foundationFixture(){return await baseFoundationFixture_m2({input:RunRecordSchema.shape.input.parse({...QUEUED_RUN.input,parsed:{
  schemaHash:deriveSchemaHash(PersonLookupCanonicalInput,"output"),value:{emplId:"10873698",keepNonHdh:false,includeCrmDates:false},
  protectedBindings:[{kind:"test-data-local",inputPath:"emplId",name:"personLookupCanaryEid",sourceId:id_m2(89)}],
}})});}

function cancellation(f: Awaited<ReturnType<typeof foundationFixture>>) {
  const service = new RunRecordService({ database: f.db, clock: f.clock, ids: sequentialIdFactory(), publishQueued: () => {} });
  assert.equal(service.transition({commandId:id_m2(180),runId:f.run.envelope.runId,expectedVersion:f.run.version,
    lifecycle:{state:"terminal",outcome:"cancelled",endedAt:NOW_m2}}).state,"applied");
  const run=f.db.authority.runs.get(f.run.envelope.runId);assert.ok(run);assert.ok(run.cancelRequested);
  if(run.lifecycle.state!=="running")throw new Error("cancellation did not retain the held claim");
  const request={kind:"cancelled",commandId:id_m2(181),runId:run.envelope.runId,expectedVersion:run.version,
    claim:{workerId:run.lifecycle.workerId,claimGeneration:run.claimGeneration},endedAt:NOW_m2};
  return {service,request};
}
function rawState(path:string) {
  const db=new DatabaseSync(path,{readOnly:true});try{return canonicalJsonStringify(["runs","run_failures","run_results","run_receipts","commands","command_audits","run_evidence"].map(table=>db.prepare(`SELECT * FROM ${table} ORDER BY 1`).all()));}finally{db.close();}
}
function trust(db:AuthorityDatabase_m2,f:Awaited<ReturnType<typeof foundationFixture>>){return createReceiptService({database:db,
  runReader:sqliteRunReader(db,f.clock),descriptors:[personLookupDescriptor]});}

describe("same-attempt native recovery",()=>{
  it("releases the genuine primitive owner atomically without changing its immutable attempt",async ()=>{
    const f=await foundationFixture();try{
      assert.ok(f.run.lifecycle.state==="running");
      const claim={workerId:f.run.lifecycle.workerId,claimGeneration:f.run.claimGeneration};
      const request={runId:f.run.envelope.runId,expectedVersion:f.run.version,claim,cause:"recovery",now:NOW_m2};
      const before=rawState(f.path);
      assert.throws(()=>f.db.withAuthorityTransaction(()=>{assert.equal(f.db.authority.runs.requeue(request).state,"applied");throw new Error("primitive-release-fault");}),/primitive-release-fault/u);
      assert.equal(rawState(f.path),before);
      const release=f.db.authority.runs.requeue(request);assert.equal(release.state,"applied");
      if(release.state!=="applied")throw new Error("primitive release refused");
      assert.deepEqual(release.run.envelope,f.run.envelope);assert.deepEqual(release.run.input,f.run.input);
      assert.equal(release.run.version,f.run.version+1);assert.equal(release.run.claimGeneration,f.run.claimGeneration);
      assert.equal(release.run.lifecycle.state,"queued");
      const next=f.db.authority.runs.claimNext({workflow:f.run.envelope.workflow,workerId:claim.workerId, now:NOW_m2});assert.equal(next.state,"claimed");
      if(next.state!=="claimed")throw new Error("primitive release not claimable");
      assert.deepEqual(next.run.envelope,f.run.envelope);assert.equal(next.run.claimGeneration,claim.claimGeneration+1);
      const claimedBytes=rawState(f.path);
      assert.deepEqual(f.db.authority.runs.requeue({...request,expectedVersion:next.run.version}),{state:"conflict",currentVersion:next.run.version,currentState:next.run.lifecycle.state,message:`run ${request.runId} is no longer claimed by ${claim.workerId} at generation ${String(claim.claimGeneration)}`});
      assert.equal(rawState(f.path),claimedBytes);
    }finally{await f.dispose();}
  });

  it("rolls release back, preserves immutable identity, reopens exact replay and fences the prior claim",async ()=>{
    const f=await foundationFixture();
    try{
      assert.ok(f.run.lifecycle.state==="running");
      const claim={workerId:f.run.lifecycle.workerId,claimGeneration:f.run.claimGeneration};
      const request={commandId:id_m2(190),runId:f.run.envelope.runId,expectedVersion:f.run.version,claim,cause:"recovery"};
      const service=new RunRecordService({database:f.db,clock:f.clock,ids:sequentialIdFactory(),publishQueued:()=>{}});
      const before=rawState(f.path);
      assert.throws(()=>f.db.withAuthorityTransaction(()=>{assert.equal(service.requeue(request).state,"applied");throw new Error("release-fault");}),/release-fault/u);
      assert.equal(rawState(f.path),before);
      assert.equal(service.requeue(request).state,"applied");
      const released=f.db.authority.runs.get(request.runId);assert.ok(released);
      assert.deepEqual(released.envelope,f.run.envelope);assert.deepEqual(released.input,f.run.input);
      assert.equal(released.claimGeneration,f.run.claimGeneration);assert.equal(released.lifecycle.state,"queued");
      const settled=rawState(f.path);assert.equal(service.requeue(request).state,"applied-already");assert.equal(rawState(f.path),settled);
      detachBoundFixtureWorkers(f.db);
      f.db.close();
        const reopened=AuthorityDatabase_m2.open({path:f.path,busyTimeoutMs:250,migrationOwner:"same-attempt-reopen"},{ clock: f.clock });
      try{
        const replay=new RunRecordService({database:reopened,clock:f.clock,ids:sequentialIdFactory(),publishQueued:()=>{throw new Error("replayed queue publication");}});
        assert.equal(replay.requeue(request).state,"applied-already");assert.equal(rawState(f.path),settled);
        const claimed=reopened.authority.runs.claimNext({workflow:f.run.envelope.workflow,workerId:claim.workerId, now:NOW_m2});assert.equal(claimed.state,"claimed");
        if(claimed.state!=="claimed")throw new Error("not reclaimed");
        assert.deepEqual(claimed.run.envelope,f.run.envelope);assert.equal(claimed.run.claimGeneration,claim.claimGeneration+1);
        const fenced=reopened.authority.runs.requeue({runId:request.runId,expectedVersion:claimed.run.version,claim,cause:"recovery",now:NOW_m2});assert.deepEqual(fenced,{state:"conflict",currentVersion:claimed.run.version,currentState:claimed.run.lifecycle.state,message:`run ${request.runId} is no longer claimed by ${claim.workerId} at generation ${String(claim.claimGeneration)}`});
        assert.deepEqual(reopened.authority.runs.get(request.runId),claimed.run);
      }finally{reopened.close();}
    }finally{await f.dispose();}
  });
});

describe("truthful immutable final evidence",()=>{
  it("rolls failure, evidence and run back together after result creation",async ()=>{
    const f=await foundationFixture();try{const before=rawState(f.path);
      assert.throws(()=>f.db.withAuthorityTransaction(()=>{terminalizeFixtureFailure(f,f.run,failure_m2());assert.ok(f.db.authority.runResults.get(f.run.envelope.runId));throw new Error("after-terminal-result");}),/after-terminal-result/u);
      assert.equal(rawState(f.path),before);assert.equal(f.db.authority.runResults.get(f.run.envelope.runId),undefined);
    }finally{await f.dispose();}
  });
  it("owns genuine cancellation evidence with its command/audit, rollback and exact reopen replay",async ()=>{
    const f=await foundationFixture();
    try{const {service,request}=cancellation(f);const before=rawState(f.path);
      assert.throws(()=>f.db.withAuthorityTransaction(()=>{assert.equal(service.terminalize(request,personLookupDescriptor).state,"applied");throw new Error("cancel-result-fault");}),/cancel-result-fault/u);assert.equal(rawState(f.path),before);
      assert.equal(service.terminalize(request,personLookupDescriptor).state,"applied");
      const result=f.db.authority.runResults.get(f.run.envelope.runId);assert.ok(result);
      const evidence=terminalEvidenceResult(result);assert.equal(evidence?.kind,"lifecycle-evidence");
      if(evidence?.kind!=="lifecycle-evidence")throw new Error("wrong cancellation owner");assert.equal(evidence.commandId,request.commandId);assert.equal(evidence.auditId,request.commandId);
      const receipt=trust(f.db,f).ensureReceipt(result.runId);assert.deepEqual(receipt.output,[]);
      const settled=rawState(f.path);assert.equal(service.terminalize(request,personLookupDescriptor).state,"applied-already");assert.equal(rawState(f.path),settled);
      detachBoundFixtureWorkers(f.db);
      f.db.close();
        const reopened=AuthorityDatabase_m2.open({path:f.path,busyTimeoutMs:250,migrationOwner:"terminal-reopen"},{ clock: f.clock });
      try{const replay=new RunRecordService({database:reopened,clock:f.clock,ids:sequentialIdFactory(),publishQueued:()=>{throw new Error("unexpected publication");}});
        assert.equal(replay.terminalize(request,personLookupDescriptor).state,"applied-already");assert.deepEqual(trust(reopened,f).ensureReceipt(result.runId),receipt);assert.equal(rawState(f.path),settled);
      }finally{reopened.close();}
    }finally{await f.dispose();}
  });
  it.each(["cancelled","discarded","superseded"] as const)("owns final unclaimed %s evidence without worker success authorization",async outcome=>{
    const f=await foundationFixture();try{
      const queued={...QUEUED_RUN,input:f.run.input,envelope:{...QUEUED_RUN.envelope,
        configSnapshotId:f.run.envelope.configSnapshotId,configFingerprint:f.run.envelope.configFingerprint,
        descriptorVersion:f.run.envelope.descriptorVersion,contractFingerprint:f.run.envelope.contractFingerprint,runId:id_m2(220),itemId:id_m2(220)}};
      f.db.authority.runs.enqueue(queued);
      const service=new RunRecordService({database:f.db,clock:f.clock,ids:sequentialIdFactory(),publishQueued:()=>{}});
      const request={commandId:id_m2(221),runId:queued.envelope.runId,expectedVersion:queued.version,lifecycle:{state:"terminal",outcome,endedAt:NOW_m2}};
      assert.equal(service.transition(request).state,"applied");
      const result=f.db.authority.runResults.get(queued.envelope.runId);assert.ok(result);
      assert.equal(terminalEvidenceResult(result)?.kind,"lifecycle-evidence");
      assert.equal(f.db.authority.runs.get(result.runId)?.completion,undefined);
      const receipt=trust(f.db,f).ensureReceipt(result.runId);assert.deepEqual(receipt.output,[]);
      const before=rawState(f.path);assert.equal(service.transition(request).state,"applied-already");assert.equal(rawState(f.path),before);
    }finally{await f.dispose();}
  });
  it("settles admitted cancellation through recovery with the genuine requeue audit",async ()=>{
    const f=await foundationFixture();try{const {service,request}=cancellation(f);
      const recovery={commandId:id_m2(182),runId:request.runId,expectedVersion:request.expectedVersion,claim:request.claim,cause:"recovery"};
      assert.equal(service.requeue(recovery).state,"applied");
      const result=f.db.authority.runResults.get(request.runId);assert.ok(result);assert.equal(terminalEvidenceResult(result)?.kind,"lifecycle-evidence");
      assert.deepEqual(trust(f.db,f).ensureReceipt(request.runId).output,[]);
      const before=rawState(f.path);assert.equal(service.requeue(recovery).state,"applied-already");assert.equal(rawState(f.path),before);
    }finally{await f.dispose();}
  });
  it("journals each actual cascade member and root with immutable cancellation evidence",async ()=>{
    const f=await foundationFixture();try{
      const parent=RunRecordSchema.parse({...QUEUED_RUN,input:f.run.input,envelope:{...QUEUED_RUN.envelope,
        configSnapshotId:f.run.envelope.configSnapshotId,configFingerprint:f.run.envelope.configFingerprint,
        descriptorVersion:f.run.envelope.descriptorVersion,contractFingerprint:f.run.envelope.contractFingerprint,runId:id_m2(230),itemId:id_m2(230),shape:"operation"}});
      const child=RunRecordSchema.parse({...parent,envelope:{...parent.envelope,runId:id_m2(231),itemId:id_m2(231),shape:"operation-member",
        parent:{runId:parent.envelope.runId,tracePrefix:parent.envelope.traceId,edgeId:"synthetic-child"}}});
      f.db.authority.runs.enqueue(parent);f.db.authority.runs.enqueue(child);
      const service=new RunRecordService({database:f.db,clock:f.clock,ids:sequentialIdFactory(),publishQueued:()=>{}});
      const request={commandId:id_m2(232),runId:parent.envelope.runId,expectedVersion:parent.version,lifecycle:{state:"terminal",outcome:"cancelled",endedAt:NOW_m2}};
      assert.equal(service.transition(request).state,"applied");
      const owners=[parent,child].map(run=>{const record=f.db.authority.runResults.get(run.envelope.runId);assert.ok(record);
        const evidence=terminalEvidenceResult(record);assert.equal(evidence?.kind,"lifecycle-evidence");
        if(evidence?.kind!=="lifecycle-evidence")throw new Error("missing member owner");
        assert.ok(f.db.authority.lifecycleJournal.getCommand(evidence.commandId));assert.ok(f.db.authority.lifecycleJournal.findAuditByCommand(evidence.commandId));
        return evidence.commandId;});
      assert.notEqual(owners[0],owners[1]);
      const before=rawState(f.path);assert.equal(service.transition(request).state,"applied-already");assert.equal(rawState(f.path),before);
    }finally{await f.dispose();}
  });
  it("refuses a partial audited failed settlement without repairing or repeating it",async ()=>{
    const f=await foundationFixture();
    try{
      if(f.run.lifecycle.state!=="running")throw new Error("missing admitted claim");
      const service=new RunRecordService({database:f.db,clock:f.clock,ids:sequentialIdFactory(),publishQueued:()=>{}});
      const request={kind:"failure",commandId:id_m2(240),terminal:{failure:failure_m2(),authorization:{kind:"failed",runId:f.run.envelope.runId,
        workflowId:f.run.envelope.workflow,attempt:f.run.envelope.attempt,descriptorVersion:f.run.envelope.descriptorVersion,
        contractFingerprint:f.run.envelope.contractFingerprint,expectedVersion:f.run.version,
        claim:{workerId:f.run.lifecycle.workerId,claimGeneration:f.run.claimGeneration},authorizedAt:NOW_m2,failureId:failure_m2().failureId}}};
      assert.equal(service.terminalize(request,personLookupDescriptor).state,"applied");
      const settled=rawState(f.path);assert.equal(service.terminalize(request,personLookupDescriptor).state,"applied-already");assert.equal(rawState(f.path),settled);
      assert.equal(service.terminalize({...request,terminal:{...request.terminal,failure:{...failure_m2(),summary:"divergent synthetic failure"}}},personLookupDescriptor).state,"refused");assert.equal(rawState(f.path),settled);
      const db=new DatabaseSync(f.path);try{const triggers=db.prepare("SELECT name,sql FROM sqlite_schema WHERE type='trigger' AND tbl_name='run_results'").all();
        for(const row of triggers)db.exec(`DROP TRIGGER "${String(row.name).replaceAll('"','""')}"`);
        db.prepare("DELETE FROM run_results WHERE run_id=?").run(f.run.envelope.runId);for(const row of triggers)db.exec(String(row.sql));
      }finally{db.close();}
      const partial=rawState(f.path);assert.throws(()=>service.terminalize(request,personLookupDescriptor),/composite authority/u);assert.equal(rawState(f.path),partial);
      detachBoundFixtureWorkers(f.db);
      f.db.close();
        assert.throws(()=>AuthorityDatabase_m2.open({path:f.path,busyTimeoutMs:250,migrationOwner:"partial-terminal"},{ clock: f.clock }),/run-completion-consequences|final-runs-bind-result-owner/u);
    }finally{await f.dispose();}
  });
  it("keeps interrupted recovery without immutable final evidence or receipt",async ()=>{
    const f=await foundationFixture();try{
      if(f.run.lifecycle.state!=="running")throw new Error("missing held claim");
      assert.equal(f.db.authority.runs.transition({runId:f.run.envelope.runId,expectedVersion:f.run.version,
        claim:{workerId:f.run.lifecycle.workerId,claimGeneration:f.run.claimGeneration},
        lifecycle:{state:"terminal",outcome:"interrupted",endedAt:NOW_m2},now:NOW_m2}).state,"applied");
      assert.equal(f.db.authority.runResults.get(f.run.envelope.runId),undefined);
      assert.throws(()=>trust(f.db,f).ensureReceipt(f.run.envelope.runId),/ended interrupted/u);
      assert.equal(f.db.authority.evidenceReceipts.findByRun(f.run.envelope.runId),undefined);
    }finally{await f.dispose();}
  });
  it("refuses corrupt result payload without exposing the stored private bytes",async ()=>{
    const f=await foundationFixture();
    try{terminalizeFixtureFailure(f,f.run,failure_m2());
      const db=new DatabaseSync(f.path);try{const triggers=db.prepare("SELECT name,sql FROM sqlite_schema WHERE type='trigger' AND tbl_name='run_results'").all();
        for(const row of triggers)db.exec(`DROP TRIGGER "${String(row.name).replaceAll('"','""')}"`);
        db.prepare("UPDATE run_results SET payload_json=? WHERE run_id=?").run(canonicalJsonStringify({privateNote:"SYNTHETIC_PRIVATE_RESULT_INVALID_PAYLOAD"}),f.run.envelope.runId);
        for(const row of triggers)db.exec(String(row.sql));
      }finally{db.close();}
      assert.throws(()=>f.db.authority.runResults.get(f.run.envelope.runId),error=>error instanceof Error && error.message==="run-result-payload-invalid");
      detachBoundFixtureWorkers(f.db);
      f.db.close();
        assert.throws(()=>AuthorityDatabase_m2.open({path:f.path,busyTimeoutMs:250,migrationOwner:"private-result-refusal"},{ clock: f.clock }),error=>
        error instanceof Error && error.message.includes("run-result-payload-invalid") && !error.message.includes("SYNTHETIC_PRIVATE_RESULT"));
    }finally{await f.dispose();}
  });
  it.each(["failure-digest","failure-identity","cancel-command"] as const)("refuses altered %s proof on read and reopen",async kind=>{
    const f=await foundationFixture();
    try{
      if(kind==="cancel-command"){const {service,request}=cancellation(f);service.terminalize(request,personLookupDescriptor);}else terminalizeFixtureFailure(f,f.run,failure_m2());
      const result=f.db.authority.runResults.get(f.run.envelope.runId);assert.ok(result);const evidence=terminalEvidenceResult(result);assert.ok(evidence);
      const altered=kind==="cancel-command"?{...evidence,commandId:id_m2(999)}:kind==="failure-digest"?{...evidence,failureDigest:"f".repeat(64)}:{...evidence,authorization:{...("authorization" in evidence?evidence.authorization:{}),failureId:id_m2(999)}};
      const changed=RunResultRecordSchema.parse({...result,result:{...result.result,value:altered},resultDigest:deriveRunResultDigest({...result.result,value:altered})});
      const db=new DatabaseSync(f.path);try{const triggers=db.prepare("SELECT name,sql FROM sqlite_schema WHERE type='trigger' AND tbl_name='run_results'").all();
        for(const row of triggers)db.exec(`DROP TRIGGER "${String(row.name).replaceAll('"','""')}"`);
        db.prepare("UPDATE run_results SET payload_json=?,result_digest=? WHERE run_id=?").run(canonicalJsonStringify(changed),changed.resultDigest,changed.runId);
        for(const row of triggers)db.exec(String(row.sql));
      }finally{db.close();}
      assert.throws(()=>f.db.authority.runResults.get(result.runId),/terminal-(?:failure-result|evidence-command-audit)/u);
      detachBoundFixtureWorkers(f.db);
      f.db.close();
        assert.throws(()=>AuthorityDatabase_m2.open({path:f.path,busyTimeoutMs:250,migrationOwner:"terminal-refusal"},{ clock: f.clock }),/terminal-(?:failure-result|evidence-command-audit)/u);
    }finally{await f.dispose();}
  });
});
