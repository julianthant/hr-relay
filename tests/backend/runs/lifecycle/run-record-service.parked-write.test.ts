import { writeFenceFixtureInput } from "../../../support/helpers/write-fence-fixture.js";
import assert from "node:assert/strict";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { RunRecordService } from "../../../../src/backend/runs/lifecycle/run-record-service.js";
import { reconstructConfirmedOperation } from "../../../../src/models/events/confirmed-operation.js";
import { deriveSchemaHash } from "../../../../src/models/validation/schema-bound-value.js";
import { RunCheckpointRecordSchema } from "../../../../src/models/workflow/checkpoint.js";
import { CommandRequestSchema } from "../../../../src/rules/commands/commands.js";
import { capturedInstantClock } from "../../../../src/rules/time/clock.js";
import { canonicalJsonStringify } from "../../../../src/rules/validation/canonical-json.js";
import { authenticateAuditedParkedWriteResolution } from "../../../../src/rules/write-safety/parked-resolution.js";
import { TransactionOutcomeSchema, WriteIntentRecordSchema, deriveIdempotencyKeyDigest, deriveWriteBindingProofDigest } from "../../../../src/rules/write-safety/write-safety.js";
import { COMMITTED_OUTCOME, LATER, LATEST, LEDGER_PAYLOAD, SPAN_OUTBOX_PAYLOAD, UUID_5, UUID_6, UUID_7, UUID_8, WRITE_ATTEMPT, WRITE_INTENT_ATTEMPTING } from "../../../support/fixtures/phase1c-contract-fixtures.js";
import { sequentialIdFactory } from "../../../support/fixtures/phase1f-run-fixtures.js";
import { testAdmittedWorker } from "../../../support/fixtures/run-lifecycle-fixtures.js";
import { closeParkedWriteFixtures, closeParkedWriteProfiles, fixture, kernel, positive, withCorruptedAuthority } from "./run-record-service.parked-write-fixture.js";

afterAll(closeParkedWriteProfiles);

describe("native parked command audit ordering",()=>{
  afterEach(closeParkedWriteFixtures);

  it.each(["audit","mismatch"] as const)("rolls back the genuine audit and acknowledged effects after %s",async fault=>{
    const f=await fixture();const k=kernel(f,fault);const generation=f.db.getMeta().authorityGeneration;
    expect(()=>k.instance.execute(f.command)).toThrow(fault === "audit" ? "kernel-after-audit-fault" : "acknowledged-effects-mismatch");
    expect(f.db.authority.commands.get(UUID_5)).toEqual(f.command);expect(f.db.authority.commandAudits.findByCommand(UUID_5)).toBeUndefined();
    expect(f.db.authority.writeIntents.get(f.parked.writeIntentId)).toEqual(f.parked);
    expect(f.db.authority.writeAttempts.get(f.original.writeAttemptId)).toEqual(f.original);
    expect(f.db.authority.runs.get(f.run.envelope.runId)).toEqual(f.run);expect(f.db.getMeta().authorityGeneration).toBe(generation + 1);
  });
  it("replays the immutable complete command outcome after restart without repeating settlement",async ()=>{
    const f=await fixture();let k=kernel(f);
    expect(k.instance.execute(f.command).state).toBe("applied");expect(k.preparations()).toBe(1);
    f.db.authority.runs.advanceRevision({runId:f.run.envelope.runId,expectedVersion:5,now:LATEST});f.restart();k=kernel(f);
    const generation=f.db.getMeta().authorityGeneration;
    expect(k.instance.execute(f.command).state).toBe("already-applied");expect(k.preparations()).toBe(0);
    expect(f.db.authority.runs.get(f.run.envelope.runId)?.version).toBe(6);
    expect(f.db.authority.writeAttempts.get(f.original.writeAttemptId)).toEqual(f.original);expect(f.db.getMeta().authorityGeneration).toBe(generation);
  });
  it("refuses a forged original attempt before preparing and stores the rejected audit",async ()=>{
    const f=await fixture();const k=kernel(f);const request=CommandRequestSchema.parse({...f.command,target:{...f.command.target,writeAttemptId:UUID_8}});
    expect(k.instance.execute(request).state).toBe("rejected");expect(k.preparations()).toBe(0);
    expect(f.db.authority.commands.get(UUID_5)).toEqual(request);expect(f.db.authority.commandAudits.findByCommand(UUID_5)?.result.state).toBe("rejected");
  });
});
describe("native immutable parked positive settlement",()=>{
  afterEach(closeParkedWriteFixtures);

  it.each(["intent-state","transaction-checkpoint","timeline-event"])("rolls back genuine audit and all proof effects after %s",async step=>{
    const f=await fixture(step);const p=positive(f);const generation=f.db.getMeta().authorityGeneration;
    expect(()=>p.apply()).toThrow("resolution-storage-fault");
    expect(f.db.authority.commands.get(UUID_5)).toBeUndefined();expect(f.db.authority.commandAudits.get(UUID_6)).toBeUndefined();
    expect(f.db.authority.writeIntents.get(f.parked.writeIntentId)).toEqual(f.parked);
    expect(f.db.authority.writeAttempts.get(f.original.writeAttemptId)).toEqual(f.original);
    expect(f.db.authority.runCheckpoints.get({ workflowId: p.checkpoint.workflowId,itemId: p.checkpoint.itemId,
      nodeId: p.checkpoint.nodeId,attempt: p.checkpoint.attempt,claimGeneration: p.checkpoint.claimGeneration })).toBeUndefined();
    expect(f.db.authority.timelineEvents.page({runId:f.run.envelope.runId,limit:100})).toHaveLength(0);
    expect(f.db.authority.runs.get(f.run.envelope.runId)).toEqual(f.run);expect(f.db.getMeta().authorityGeneration).toBe(generation);
  });
  it("publishes exact proof and history while retaining the parked attempt after restart and later run advancement",async ()=>{
    const f=await fixture();const p=positive(f);expect(p.apply().attempt).toEqual(f.original);
    f.db.authority.runs.advanceRevision({runId:f.run.envelope.runId,expectedVersion:f.db.authority.runs.get(f.run.envelope.runId)!.version,now:LATEST});f.restart();
    const events=f.db.authority.timelineEvents.page({runId:f.run.envelope.runId,limit:100}).filter(event=>event.payload.kind === "operation-confirmed");
    expect(events).toHaveLength(1);
    expect(reconstructConfirmedOperation(f.db.authority,events[0])).toEqual({ledger:p.transaction,span:p.committedSpan});
    expect(f.db.authority.writeAttempts.get(f.original.writeAttemptId)).toEqual(f.original);
    const generation=f.db.getMeta().authorityGeneration;
    f.db.withAuthorityTransaction(repositories=>{expect(repositories.commands.insert(p.command).state).toBe("existing");repositories.commandAudits.insert(p.audit);});
    expect(f.db.getMeta().authorityGeneration).toBe(generation);
  });
});
describe("native immutable parked absence settlement",()=>{
  afterEach(closeParkedWriteFixtures);

  it("refuses a new absence settlement with only a historical operator audit",async ()=>{
    const f=await fixture();
    expect(()=>f.db.withAuthorityTransaction(repositories=>{
      repositories.commands.insert(f.command);repositories.commandAudits.insert(f.historicalAudit);
      f.db.writes.settleResolvedParkedAbsence({writeIntentId:f.parked.writeIntentId,generation:1,expectedIntentVersion:2,
        settlement:f.historicalSettlement,resolution:f.resolution});
    })).toThrow();
    expect(f.db.authority.writeIntents.get(f.parked.writeIntentId)).toEqual(f.parked);
    expect(f.db.authority.writeAttempts.get(f.original.writeAttemptId)).toEqual(f.original);
  });

  it("decodes a historical operator-only audit after restart",async ()=>{
    const f=await fixture();
    f.db.withAuthorityTransaction(repositories=>{
      repositories.commands.insert(f.command);repositories.commandAudits.insert(f.historicalAudit);
    });
    f.restart();
    const audit=f.db.authority.commandAudits.get(UUID_6);
    expect(authenticateAuditedParkedWriteResolution(f.original,f.db.authority.commands.get(UUID_5),audit).intent)
      .toEqual(f.historicalAudit.writeResolution);
  });

  it.each(["audit","intent","run"] as const)("rolls back the complete command and run after %s",async fault=>{
    const f=await fixture();const generation=f.db.getMeta().authorityGeneration;
    expect(()=>f.apply(fault)).toThrow("resolution-fault");
    expect(f.db.authority.commands.get(UUID_5)).toBeUndefined();expect(f.db.authority.commandAudits.get(UUID_6)).toBeUndefined();
    expect(f.db.authority.writeIntents.get(f.parked.writeIntentId)).toEqual(f.parked);
    expect(f.db.authority.writeAttempts.get(f.original.writeAttemptId)).toEqual(f.original);
    expect(f.db.authority.runs.get(f.run.envelope.runId)).toEqual(f.run);expect(f.db.getMeta().authorityGeneration).toBe(generation);
  });
  it("requires the audited read, its current claim and fresh evidence before settling",async ()=>{
    const f=await fixture();
    f.db.withAuthorityTransaction(repositories=>{
      repositories.commands.insert(f.command);
      expect(()=>f.requestRead()).toThrow();
      repositories.commandAudits.insert(f.audit);
      f.requestRead();
    });
    const {claim,run}=f.claimRead(LATEST);
    const request={writeIntentId:f.parked.writeIntentId,generation:1,expectedIntentVersion:3,observedRunVersion:run.version,claim,
      settlement:{...f.settlement,confirmedAt:LATEST,evidence:{...f.settlement.evidence,observedAt:LATEST}},
      resolution:{...f.resolution,resolvedAt:LATEST}};
    expect(()=>f.db.writes.settleResolvedParkedAbsence({...request,observedRunVersion:run.version-1})).toThrow(/run-cas-mismatch/u);
    expect(()=>f.db.writes.settleResolvedParkedAbsence({...request,claim:undefined})).toThrow(/claim/u);
    expect(()=>f.db.writes.settleResolvedParkedAbsence({...request,settlement:f.historicalSettlement})).toThrow(/evidence/u);
    expect(()=>f.db.writes.settleResolvedParkedAbsence({...request,claim:{...claim,claimGeneration:claim.claimGeneration - 1}}))
      .toThrow(/worker-execution-lost/u);
    expect(()=>f.db.writes.settleResolvedParkedAbsence({...request,settlement:{...request.settlement,evidence:f.settlement.evidence}}))
      .toThrow(/absence-proof-mismatch/u);
    expect(()=>f.db.writes.settleResolvedParkedAbsence({...request,resolution:{...request.resolution,expectedRunVersion:3}}))
      .toThrow(/recheck-settlement-mismatch/u);
    expect(f.db.authority.writeIntents.get(f.parked.writeIntentId)).toEqual(f.audit.writeResolution);
    expect(f.db.authority.writeAttempts.get(f.original.writeAttemptId)).toEqual(f.original);
  });
  it("retains and authenticates the original resolution after later run advancement and a real fresh N+1 fence",async ()=>{
    const f=await fixture();const resumed=f.apply();
    const advanced=f.db.authority.runs.advanceRevision({runId:resumed.envelope.runId,expectedVersion:resumed.version,now:LATEST});
    expect(advanced.state).toBe("applied");
    const proof={...WRITE_INTENT_ATTEMPTING.bindingProof,proofId:UUID_7,observedAt:LATEST};const digest=deriveWriteBindingProofDigest(proof);
    const intent={...WRITE_INTENT_ATTEMPTING,currentAttemptId:UUID_8,generation:2,bindingProof:proof,bindingProofDigest:digest,
      fencedAt:LATEST,version:5,updatedAt:LATEST};
    const attempt={...WRITE_ATTEMPT,writeAttemptId:UUID_8,generation:2,bindingProof:proof,bindingProofDigest:digest,fencedAt:LATEST,recordedAt:LATEST};
    f.db.authority.writeIntents.refenceRetryable({...writeFenceFixtureInput(f.db,{intent,attempt}),expectedVersion:4});
    f.restart();
    expect(f.db.authority.runs.get(f.run.envelope.runId)?.version).toBe(resumed.version + 1);
    expect(f.db.authority.writeIntents.get(f.parked.writeIntentId)?.generation).toBe(2);
    expect(canonicalJsonStringify(f.db.authority.writeAttempts.get(f.original.writeAttemptId))).toBe(canonicalJsonStringify(f.original));
    const audit=f.db.authority.commandAudits.get(UUID_6);
    expect(authenticateAuditedParkedWriteResolution(f.original,f.db.authority.commands.get(UUID_5),audit).intent).toEqual(f.audit.writeResolution);
    const generation=f.db.getMeta().authorityGeneration;
    f.db.withAuthorityTransaction(repositories=>{expect(repositories.commands.insert(f.command).state).toBe("existing");repositories.commandAudits.insert(f.audit);});
    expect(f.db.getMeta().authorityGeneration).toBe(generation);
  });
});

describe("native permanent confirmation publication",()=>{
  afterEach(closeParkedWriteFixtures);

  it.each(["audit","mismatch"] as const)("rolls back recheck request and complete audited result after %s",async fault=>{
    const f=await fixture();const command=positive(f).command;const k=kernel(f,fault,true);const generation=f.db.getMeta().authorityGeneration;
    expect(()=>k.instance.execute(command)).toThrow(fault === "audit" ? "kernel-after-audit-fault" : "acknowledged-effects-mismatch");
    expect(f.db.authority.writeIntents.get(f.parked.writeIntentId)).toEqual(f.parked);expect(f.db.authority.writeIntents.getPublication(f.parked.writeIntentId)).toBeUndefined();
    expect(f.db.authority.commandAudits.findByCommand(command.commandId)).toBeUndefined();expect(f.db.authority.timelineEvents.page({limit:100})).toEqual([]);
    expect(f.db.authority.writeAttempts.get(f.original.writeAttemptId)).toEqual(f.original);expect(f.db.authority.runs.get(f.run.envelope.runId)).toEqual(f.run);
    expect(f.db.authority.commands.get(command.commandId)).toEqual(command);expect(f.db.getMeta().authorityGeneration).toBe(generation + 1);
  });
  it("replays the exact recheck request after restart and run advancement without repeating publication or continuation",async ()=>{
    const f=await fixture();const command=positive(f).command;let k=kernel(f,undefined,true);
    const result=k.instance.execute(command);expect(result.state).toBe("applied");expect(k.preparations()).toBe(1);
    const publication=f.db.authority.writeIntents.getPublication(f.parked.writeIntentId);
    const audit=f.db.authority.commandAudits.findByCommand(command.commandId);
    f.db.authority.runs.advanceRevision({runId:f.run.envelope.runId,expectedVersion:5,now:LATEST});f.restart();k=kernel(f,undefined,true);
    const generation=f.db.getMeta().authorityGeneration;
    expect(k.instance.execute(command)).toEqual({...result,state:"already-applied"});expect(k.preparations()).toBe(0);
    expect(f.db.authority.commandAudits.findByCommand(command.commandId)).toEqual(audit);
    expect(f.db.authority.writeIntents.getPublication(f.parked.writeIntentId)).toEqual(publication);
    expect(f.db.authority.timelineEvents.page({limit:100}).filter(row=>row.payload.kind === "operation-confirmed")).toHaveLength(0);
    expect(f.db.authority.runs.get(f.run.envelope.runId)?.version).toBe(6);expect(f.db.authority.writeAttempts.get(f.original.writeAttemptId)).toEqual(f.original);
    expect(f.db.getMeta().authorityGeneration).toBe(generation);
  });

  it("keeps genuine observed-present probe authority without inventing an attempt or confirmation publication",async ()=>{
    const f=await fixture();const source=f.parked;const idempotencyKey="offline-observed-record";
    const observed=WriteIntentRecordSchema.parse({writeIntentId:UUID_8,workflowId:source.workflowId,itemId:source.itemId,taskId:source.taskId,
      system:source.system,idempotencyKey,idempotencyKeyDigest:deriveIdempotencyKeyDigest(source.system,idempotencyKey),generation:1,
      status:"observed-present",observedProof:LEDGER_PAYLOAD.proof,observedAt:LATER,version:1,createdAt:LATER,updatedAt:LATER});
    expect(f.db.authority.writeIntents.recordObservedPresent(observed).state).toBe("recorded-observed-present");f.restart();
    expect(f.db.authority.writeIntents.get(UUID_8)).toEqual(observed);expect(f.db.authority.writeIntents.getPublication(UUID_8)).toBeUndefined();
    expect(f.db.authority.writeAttempts.listByIntent(UUID_8)).toEqual([]);expect(f.db.authority.timelineEvents.page({limit:100})).toEqual([]);
    expect(f.inspect().invariants.state).toBe("valid");
  });

  it.each(["missing","extra","timeline-time","checkpoint-output","checkpoint-run","checkpoint-workflow","checkpoint-item","checkpoint-attempt"])("refuses an altered whole publication on read and maintenance: %s",async fault=>{
    const f=await fixture();const p=positive(f);p.apply();
    withCorruptedAuthority(f.path, "write_intents", raw=>{
      if(fault === "missing") {raw.prepare("UPDATE write_intents SET publication_json=NULL").run();return;}
      const row=raw.prepare("SELECT publication_json FROM write_intents").get()!;
      const publication=JSON.parse(String(row.publication_json)) as Record<string,unknown>;
      if(fault === "extra") publication.extra=true;
      else if(fault === "timeline-time") {
        const timeline=publication.timeline as Record<string,unknown>;timeline.recordedAt=LATEST;
      } else {
        const checkpoint=publication.checkpoint as Record<string,unknown>;
        if(fault === "checkpoint-run") checkpoint.runId=UUID_8;
        else if(fault === "checkpoint-workflow") checkpoint.workflowId="different-workflow";
        else if(fault === "checkpoint-item") checkpoint.itemId=UUID_8;
        else if(fault === "checkpoint-attempt") checkpoint.attempt=2;
        else checkpoint.provenance=[{unexpected:true}];
      }
      raw.prepare("UPDATE write_intents SET publication_json=?").run(canonicalJsonStringify(publication));
    }, () => {
      expect(()=>f.db.authority.writeIntents.get(f.parked.writeIntentId)).toThrow();
      expect(()=>f.inspect()).toThrow();
      expect(()=>f.restart()).toThrow();
    });
    expect(f.inspect().invariants.state).toBe("valid");
  });
  it.each(["checkpoint","timeline","attempt","audit"])("refuses altered acknowledged authority: %s",async fault=>{
    const f=await fixture();positive(f).apply();
    const table=fault === "checkpoint" ? "run_checkpoints" : fault === "timeline" ? "run_evidence" : fault === "attempt" ? "write_attempts" : "command_audits";
    const publication = f.db.authority.writeIntents.getPublication(f.parked.writeIntentId);
    const readTriggers = () => f.rawMutation(raw =>
      raw.prepare("SELECT name, sql FROM sqlite_schema WHERE type='trigger' AND tbl_name=? ORDER BY name").all(table));
    const triggers = readTriggers();
    withCorruptedAuthority(f.path, table, raw=>{
      raw.prepare(`UPDATE ${table} SET payload_json=json_set(payload_json,?,?)`).run(
        fault === "checkpoint" ? "$.implFingerprint" : fault === "timeline" ? "$.payload.facts.traceId" : fault === "attempt" ? "$.bindingProofDigest" : "$.writeResolution.recheck.commandId",
        fault === "checkpoint" || fault === "attempt" ? "b".repeat(64) : fault === "timeline" ? "term-000000-abcd" : UUID_8);
    }, () => {
      expect(()=>f.db.authority.writeIntents.getPublication(f.parked.writeIntentId)).toThrow();
    });
    expect(f.db.authority.writeIntents.getPublication(f.parked.writeIntentId)).toEqual(publication);
    expect(readTriggers()).toEqual(triggers);
  });
  it("retains exact immutable publication and proof after authenticated terminal deletion, with no hidden run",async ()=>{
    const f=await fixture();const p=positive(f);p.apply();
    const publication=f.db.authority.writeIntents.getPublication(f.parked.writeIntentId)!;
    const service=new RunRecordService({database:f.db,clock:capturedInstantClock(LATEST),ids:sequentialIdFactory("c"),publishQueued:()=>{throw new Error("deletion cannot queue");}});
    const terminal=service.transition({commandId:UUID_8,runId:f.run.envelope.runId,expectedVersion:f.db.authority.runs.get(f.run.envelope.runId)!.version,
      lifecycle:{state:"terminal",outcome:"discarded",endedAt:LATEST}});
    expect(terminal.state).toBe("applied");
    const request={commandId:"90000000-0000-4000-8000-000000000001",runId:f.run.envelope.runId,expectedVersion:f.db.authority.runs.get(f.run.envelope.runId)!.version};
    expect(service.delete(request).state).toBe("deleted");f.restart();
    expect(f.db.authority.runs.get(f.run.envelope.runId)).toBeUndefined();
    expect(f.db.authority.timelineEvents.get(publication.timeline.eventId)).toBeUndefined();
    expect(f.db.authority.runCheckpoints.get({ workflowId: p.checkpoint.workflowId,itemId: p.checkpoint.itemId,
      nodeId: p.checkpoint.nodeId,attempt: p.checkpoint.attempt,claimGeneration: p.checkpoint.claimGeneration })).toBeUndefined();
    expect(f.db.authority.writeIntents.getPublication(f.parked.writeIntentId)).toEqual(publication);
    expect(reconstructConfirmedOperation(f.db.authority,publication.timeline)).toEqual({ledger:p.transaction,span:p.committedSpan});
    expect(f.db.authority.writeAttempts.get(f.original.writeAttemptId)).toEqual(f.original);
    expect(f.inspect().invariants.state).toBe("valid");
    const generation=f.db.getMeta().authorityGeneration;
    expect(new RunRecordService({database:f.db,clock:capturedInstantClock(LATEST),ids:sequentialIdFactory("c"),publishQueued:()=>{}}).delete(request).state).toBe("applied-already");
    expect(f.db.getMeta().authorityGeneration).toBe(generation);
    let deleted: { trace_id: string; receipt_json: string } | undefined;
    f.rawMutation(raw=>{
      deleted=raw.prepare("SELECT trace_id, receipt_json FROM deleted_runs").get() as { trace_id: string; receipt_json: string } | undefined;
      raw.exec("DROP TRIGGER deleted_runs_identity");
      raw.prepare("UPDATE deleted_runs SET trace_id=?,receipt_json=json_set(receipt_json,'$.traceId',?)").run("term-000000-abcd","term-000000-abcd");
    });
    expect(()=>f.db.authority.writeIntents.getPublication(f.parked.writeIntentId)).toThrow(/deletion-settlement-mismatch/u);
    f.rawMutation(raw=>{
      assert.ok(deleted);
      raw.prepare("UPDATE deleted_runs SET trace_id=?, receipt_json=?").run(deleted.trace_id, deleted.receipt_json);
    });
  });
  it.each(["run","workflow","item","attempt","execution-generation","descriptor","contract"])("refuses ordinary confirmation checkpoint substitution before any mutation: %s",async fault=>{
    const f=await fixture();f.apply();
    const proof={...WRITE_INTENT_ATTEMPTING.bindingProof,proofId:UUID_7,observedAt:LATER};const digest=deriveWriteBindingProofDigest(proof);
    const intent={...WRITE_INTENT_ATTEMPTING,currentAttemptId:UUID_8,generation:2,bindingProof:proof,bindingProofDigest:digest,
      fencedAt:LATER,version:5,updatedAt:LATER};
    const attempt={...WRITE_ATTEMPT,writeAttemptId:UUID_8,generation:2,bindingProof:proof,bindingProofDigest:digest,fencedAt:LATER,recordedAt:LATER};
    f.db.authority.writeIntents.refenceRetryable({...writeFenceFixtureInput(f.db,{intent,attempt}),expectedVersion:4});
    const outcome={...COMMITTED_OUTCOME,confirmedAt:LATEST};
    const transaction={...LEDGER_PAYLOAD,traceId:f.run.envelope.traceId,intentGeneration:2,bindingProofDigest:digest,fencedAt:LATER,confirmedAt:LATEST};
    const committedSpan={...SPAN_OUTBOX_PAYLOAD,traceId:f.run.envelope.traceId,intentGeneration:2,bindingProofDigest:digest,occurredAt:LATEST,outcome};
    const patch=fault === "run" ? {runId:UUID_8}:fault === "workflow" ? {workflowId:"other-workflow"}:fault === "item" ? {itemId:UUID_8}
      :fault === "attempt" ? {attempt:2}:fault === "execution-generation" ? {claimGeneration:3}:fault === "descriptor" ? {descriptorVersion:2}:{contractFingerprint:"b".repeat(64)};
    const checkpoint=RunCheckpointRecordSchema.parse({...positive(f).checkpoint,claimGeneration:2,...patch,output:{schemaHash:deriveSchemaHash(TransactionOutcomeSchema,"output"),value:outcome},writtenAt:LATEST});
    const commit={writeIntentId:intent.writeIntentId,generation:2,completionProof:LEDGER_PAYLOAD.proof,confirmedAt:LATEST,outcome,transaction,committedSpan};
    const generation=f.db.getMeta().authorityGeneration;
    expect(()=>f.db.writes.commitWriteAttempt(commit,checkpoint)).toThrow();
    expect(f.db.authority.writeIntents.get(intent.writeIntentId)).toEqual(intent);
    expect(f.db.authority.writeAttempts.get(UUID_8)).toEqual(attempt);
    expect(f.db.authority.writeIntents.getPublication(intent.writeIntentId)).toBeUndefined();
    expect(f.db.authority.runCheckpoints.get({ workflowId: checkpoint.workflowId,itemId: checkpoint.itemId,
      nodeId: checkpoint.nodeId,attempt: checkpoint.attempt,claimGeneration: checkpoint.claimGeneration })).toBeUndefined();
    expect(f.db.getMeta().authorityGeneration).toBe(generation);
  });
  it.each([undefined,"intent-state","attempt-state","transaction-checkpoint","timeline-event"])("binds ordinary N+1 confirmation and rolls back before acknowledgment after %s",async fault=>{
    const f=await fixture();f.apply();
    const proof={...WRITE_INTENT_ATTEMPTING.bindingProof,proofId:UUID_7,observedAt:LATER};const digest=deriveWriteBindingProofDigest(proof);
    const intent={...WRITE_INTENT_ATTEMPTING,currentAttemptId:UUID_8,generation:2,bindingProof:proof,bindingProofDigest:digest,
      fencedAt:LATER,version:5,updatedAt:LATER};
    const attempt={...WRITE_ATTEMPT,writeAttemptId:UUID_8,generation:2,bindingProof:proof,bindingProofDigest:digest,fencedAt:LATER,recordedAt:LATER};
    f.db.authority.writeIntents.refenceRetryable({...writeFenceFixtureInput(f.db,{intent,attempt}),expectedVersion:4});
    const outcome={...COMMITTED_OUTCOME,confirmedAt:LATEST};
    const transaction={...LEDGER_PAYLOAD,traceId:f.run.envelope.traceId,intentGeneration:2,bindingProofDigest:digest,fencedAt:LATER,confirmedAt:LATEST};
    const committedSpan={...SPAN_OUTBOX_PAYLOAD,traceId:f.run.envelope.traceId,intentGeneration:2,bindingProofDigest:digest,occurredAt:LATEST,outcome};
    const checkpoint=RunCheckpointRecordSchema.parse({...positive(f).checkpoint,claimGeneration:2,output:{schemaHash:deriveSchemaHash(TransactionOutcomeSchema,"output"),value:outcome},writtenAt:LATEST});
    const commit={writeIntentId:intent.writeIntentId,generation:2,completionProof:LEDGER_PAYLOAD.proof,confirmedAt:LATEST,outcome,transaction,committedSpan};
    if(fault !== undefined)f.setFault(fault);
    const generation=f.db.getMeta().authorityGeneration;
    if(fault !== undefined) {
      expect(()=>f.db.writes.commitWriteAttempt(commit,checkpoint)).toThrow("resolution-storage-fault");
      expect(f.db.authority.writeIntents.get(intent.writeIntentId)).toEqual(intent);expect(f.db.authority.writeAttempts.get(UUID_8)).toEqual(attempt);
      expect(f.db.authority.writeIntents.getPublication(intent.writeIntentId)).toBeUndefined();expect(f.db.getMeta().authorityGeneration).toBe(generation);
    } else {
      expect(f.db.writes.commitWriteAttempt(commit,checkpoint).state).toBe("committed");f.restart();
      const publication=f.db.authority.writeIntents.getPublication(intent.writeIntentId)!;
      expect(publication.ledger).toEqual(transaction);expect(publication.span).toEqual(committedSpan);
      expect(f.db.authority.timelineEvents.get(publication.timeline.eventId)?.payload).toEqual(publication.timeline.payload);
      const worker=testAdmittedWorker(f.db,capturedInstantClock(LATEST),{path:f.path,workflow:f.run.envelope.workflow,poolIndex:2,browserSystems:[]}).workerId;
      const current=f.db.authority.runs.get(f.run.envelope.runId)!;
      expect(f.db.authority.runs.requeue({runId:current.envelope.runId,expectedVersion:current.version,
        cause:"recovery",now:LATEST}).state).toBe("applied");
      const claim=f.db.authority.runs.claimNext({workflow:f.run.envelope.workflow,workerId:worker,now:LATEST});
      expect(claim.state).toBe("claimed");
      if(claim.state !== "claimed")throw new Error("later current claim failed");
      expect(claim.run.claimGeneration).toBe(3);f.restart();
      expect(f.db.authority.writeIntents.getPublication(intent.writeIntentId)).toEqual(publication);
      expect(reconstructConfirmedOperation(f.db.authority,publication.timeline)).toEqual({ledger:transaction,span:committedSpan});
      expect(f.db.authority.writeAttempts.get(f.original.writeAttemptId)).toEqual(f.original);
      expect(authenticateAuditedParkedWriteResolution(f.original,f.db.authority.commands.get(UUID_5),f.db.authority.commandAudits.get(UUID_6)).intent).toEqual(f.audit.writeResolution);
      expect(f.inspect().invariants.state).toBe("valid");
    }
  });
});
