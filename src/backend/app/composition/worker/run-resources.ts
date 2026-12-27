import type { DuoSigningSource } from "../../../storage/configuration/duo-signing.js";
import { preflightSessionFactory } from "../../preflight/worker-admission.js";
import type { RuntimePreflight } from "../../preflight/runtime-admission.js";
import type { ContentAddressedArtifactWriter } from "../../../../workflow-kit/artifacts.js";
import type { Clock } from "../../../../rules/time/clock.js";
import type { IdFactory } from "../../../../rules/identity/identifiers.js";
import type { RuntimeIsolation } from "../../../../models/config/define-runtime-isolation.js";
import type { CredentialStore } from "../../../../models/config/credential-store.js";
import type { Config } from "../../../../models/config/schema.js";
import { StoredConfigSchema } from "../../../../models/config/snapshot.js";
import { ConfigSnapshotRecordSchema } from "../../../../models/config/snapshot.js";
import { runClaim, type RunRecord } from "../../../../models/run/record.js";
import { canonicalJsonStringify } from "../../../../rules/validation/canonical-json.js";
import { sha256Hex } from "../../../../rules/validation/sha256.js";
import { type BrowserSessionFactoryOptions, BrowserProfileAdmissionSchema, PlaywrightWorkerSessionFactory, ProfileCustodyUnavailableError } from "../../../runtime/browser/browser-session-factory.js";
import type { WorkflowBrowserClient } from "../../../runtime/browser/workflow-browser-client.js";
import { lstatSync } from "node:fs";
import { join } from "node:path";
import type { WorkerId } from "../../../../rules/identity/ids.js";
import type { DebugEvent } from "../../../../models/events/timeline.js";
import { createCensusGeocodeAdapter } from "../../../processing/providers/geocode-adapters.js";
import type { AuthorityDatabase } from "../../../storage/sqlite/authority-database.js";
import type { AuthorityRepositories } from "../../../storage/sqlite/authority-repositories.js";
import type { RuntimeAdmission } from "../../../storage/admission/admission.js";
import { createBrowserRoots } from "../../../storage/browser-roots.js";
import { composeDuoCeremonyGateFactory, type DuoCeremonyGateFactory } from "../../../runtime/gates/duo-ceremony-gate.js";
import type { MonotonicDeadlineScheduler } from "../../../runtime/scheduling/deadline-scheduler.js";
import type { WorkerBrowserSessionFactory } from "../../../runtime/workers/worker-sessions.js";
import type { WorkerRunResources } from "../../../runtime/workers/worker-loop.js";
import { selectRunSettings } from "../../../runs/settings/run-settings.js";
import { createWorkbookLibraryAdapter } from "../../../processing/providers/workbook-library-adapter.js";
import { createOcrCheckpointPublication, admitOcrRunResources, OcrPublicationRefusedError } from "../../../runs/lifecycle/ocr-checkpoint-publication.js";
import type { RunRecordService } from "../../../runs/lifecycle/run-record-service.js";
import { createRunWorkbookService } from "../../../runs/workbooks.js";
import { createOcrReviewAdapter } from "../../../processing/providers/ocr-review-adapter.js";
import { createApprovedOcrRecordReader } from "../../../runs/lifecycle/approved-ocr-records.js";
import { registeredWorkerDescriptor } from "./execution-registry.js";
import { searchPartitionDay } from "../../../../models/dashboard/search-calendar.js";
import { WorkbookLibraryError } from "../../../workbooks/workbook-library-error.js";
import { createOcrApprovedSnapshotAdapter } from "../../../processing/providers/ocr-approved-snapshot-adapter.js";
import type { AnyWorkflowDescriptor } from "../../../../workflow-kit/workflow.js";
import { WORKFLOW_REGISTRATIONS } from "../../registries/workflow-registrations.js";

export type WorkerOcrAdapter = NonNullable<NonNullable<WorkerRunResources["providers"]>["adapters"]["ocr.extract"]>;

const duoLoadDiagnosticWorkflows = Object.freeze(WORKFLOW_REGISTRATIONS
  .filter(registration => "duoLoadDiagnostics" in registration && registration.duoLoadDiagnostics === true)
  .map(({ definition }) => definition.id));

type ResourcesInput = Readonly<{
 preflight?:RuntimePreflight;
 duo?:DuoSigningSource;
 nominatim:NonNullable<NonNullable<WorkerRunResources["providers"]>["adapters"]["geocode.nominatim"]> & { stop():Promise<void> };
 ocr:WorkerOcrAdapter;
 authority:AuthorityRepositories;artifacts:ContentAddressedArtifactWriter;clock:Clock;ids:IdFactory;
 admission:RuntimeAdmission;database:AuthorityDatabase;
 runReader?:Pick<RunRecordService,"read">;
 resolveDescriptor?:(workflowId:string)=>AnyWorkflowDescriptor|undefined;
 isolation:RuntimeIsolation;protectedSecrets:Pick<CredentialStore,"read">;scheduler:MonotonicDeadlineScheduler;
 environment:Readonly<Record<string,string|undefined>>;sessionFactory?:WorkerBrowserSessionFactory;duoCeremony?:DuoCeremonyGateFactory;
 browserHost?:WorkflowBrowserClient;
 browserSessionsRequired?:boolean;
 assertProfileOwner:(workerId:WorkerId)=>void;
 assertBrowserRoot:(root:string)=>void;
 createSessionFactory?:(profileAuthority:BrowserProfileAuthority)=>WorkerBrowserSessionFactory;
 onDebug?:(category:"session"|"duo",workerId:WorkerId,event:Pick<DebugEvent,"phase"|"correlationId">&Partial<Pick<DebugEvent,"code"|"durationMs"|"pinned"|"message"|"stack"|"reason">>)=>void;
}>;

function baselineComposer(input: ResourcesInput, profiles: BrowserProfileAuthority) {
 return (config:Config)=>{
  input.assertBrowserRoot(config.paths.browserProfileRoot);
  const composeCeremony=()=>composeDuoCeremonyGateFactory({config,...(input.duo===undefined?{}:{duo:input.duo}),leases:input.authority.duoCeremonyLeases,clock:input.clock,scheduler:input.scheduler,
   ...(input.onDebug===undefined?{}:{onDebug:(workerId,event)=>input.onDebug?.("duo",workerId,event)})});
  const duoCeremony=input.duoCeremony??(input.browserSessionsRequired===false
   ? {openGate:request=>composeCeremony().openGate(request)} satisfies DuoCeremonyGateFactory : composeCeremony());
  return Object.freeze({
   sessionFactory:input.sessionFactory??input.createSessionFactory?.(profiles)??new PlaywrightWorkerSessionFactory({config,protectedSecrets:input.protectedSecrets,isolation:input.isolation,clock:input.clock,scheduler:input.scheduler,newSessionId:()=>input.ids.uuid(),
    ...profiles,duoLoadDiagnosticWorkflows,...(input.browserHost===undefined?{}:{host:input.browserHost}),...(input.onDebug===undefined?{}:{onDebug:(workerId,event)=>input.onDebug?.("session",workerId,event)})}),
   duoCeremony,
   taskDeadlineMs:config.timeouts.taskMs,sessionAcquireMs:config.timeouts.sessionAcquireMs,
   defaultBrowserMode:config.browser.headless?"headless":"headed",
   providers:{adapters:Object.freeze({"ocr.extract":input.ocr,"geocode.census":createCensusGeocodeAdapter({clock:input.clock}),"geocode.nominatim":input.nominatim}),
    configSnapshots:input.authority.configSnapshots,idFactory:{next:()=>input.ids.uuid()}},
  });
 };
}

export function createRunResourcesFactory(input: ResourcesInput) {
 if(input.sessionFactory!==undefined&&input.createSessionFactory!==undefined)throw new Error("browser-session-factory-owner-conflict");
 const profiles=createBrowserProfileAuthority(input);
 const resolveDescriptor=input.resolveDescriptor??registeredWorkerDescriptor;
 const runWorkbooks=createRunWorkbookService({database:input.database,clock:input.clock,resolveDescriptor});
 const nominatim=input.nominatim;
 const compose=baselineComposer(input, profiles);
 let cachedBaseline:{fingerprint:string;resources:ReturnType<typeof compose>}|undefined;
 return Object.freeze({
  baseline:compose,
  stop:()=>nominatim.stop(),
  forRun(run:RunRecord):WorkerRunResources {
   if(["ocr","ocr-page"].includes(run.envelope.workflow)) {
    if(input.runReader===undefined)throw new OcrPublicationRefusedError();
    input.database.withAuthorityReadSnapshot(()=>admitOcrRunResources(input.authority,input.runReader!,run));
   }
   if (Object.values(run.envelope.resolvedInstance ?? {}).some(instance => instance === "test")) throw new Error("run-resources-retired-test-instance");
   const snapshot=ConfigSnapshotRecordSchema.parse(selectRunSettings(input.authority,run.envelope));
   input.assertBrowserRoot(snapshot.config.paths.browserProfileRoot);
   if(sha256Hex(canonicalJsonStringify(snapshot.config))!==snapshot.fingerprint)throw new Error("run-resources-retained-snapshot-unavailable");
   if(cachedBaseline?.fingerprint!==snapshot.fingerprint){
    cachedBaseline={fingerprint:snapshot.fingerprint,resources:compose(StoredConfigSchema.parse(snapshot.config))};
   }
   const baseline=cachedBaseline.resources;
   const approvedOcr=input.runReader===undefined?undefined:createApprovedOcrRecordReader({database:input.database,reader:input.runReader,run,resolveDescriptor,assertCurrent:()=>{
    input.admission.assertProfileRuntime();const claim=runClaim(run);if(claim===undefined)throw new OcrPublicationRefusedError();
    input.assertProfileOwner(claim.workerId);
   }});
   const resources=Object.freeze({...baseline,providers:{...baseline.providers,adapters:Object.freeze({...baseline.providers.adapters,
    ...(approvedOcr===undefined?{}:{"ocr.review":createOcrReviewAdapter({reader:approvedOcr,clock:input.clock})}),
    "workbooks.library":createWorkbookLibraryAdapter({runId:run.envelope.runId,repository:input.authority.workbooks,clock:input.clock,
     publicationSource:()=>{
      const descriptor=registeredWorkerDescriptor(run.envelope.workflow);
      if(descriptor===undefined)throw new WorkbookLibraryError("WORKBOOK_OUTPUT_SOURCE_UNAVAILABLE");
      return {workflowId:descriptor.id,workflowLabel:descriptor.label,partitionDay:searchPartitionDay(new Date(run.envelope.enqueuedAt))};
     },
      references:{runId:run.envelope.runId,read:command=>runWorkbooks.read(run,command),readFields:command=>runWorkbooks.readReferenceFields(run,command),
        write:command=>runWorkbooks.write(run,command),writeCopies:command=>runWorkbooks.writeCopies(run,command)}}),
    "ocr.approved-snapshot":createOcrApprovedSnapshotAdapter({clock:input.clock,...(approvedOcr===undefined?{}:{reader:approvedOcr})}),
   })},...(input.runReader===undefined?{}:{publishCheckpoint:createOcrCheckpointPublication(input.runReader,run,resolveDescriptor)})});
   if(["ocr","ocr-page"].includes(run.envelope.workflow)&&resources.publishCheckpoint===undefined)throw new OcrPublicationRefusedError();
   return input.preflight === undefined
    ? resources
    : Object.freeze({
      ...resources,
      sessionFactory: preflightSessionFactory(resources.sessionFactory, input.preflight, input.preflight.runScope(run.envelope, run.input.parsed.value))
     });
  },
 });
}

export type BrowserProfileAuthority = Pick<BrowserSessionFactoryOptions, "slotOrdinal" | "admitProfile" | "duo" | "assertCurrent" | "browserRoots" | "browserOwner">;
export function createBrowserProfileAuthority(input: Readonly<{duo?:DuoSigningSource;authority:AuthorityRepositories;admission:RuntimeAdmission;database:AuthorityDatabase;assertProfileOwner:(workerId:WorkerId)=>void}>): BrowserProfileAuthority {
 const browserRoots=createBrowserRoots(input.admission),profileId=input.admission.profileBinding.profileId;
 const revisions=new Map<string,number>();
 return {
    browserRoots,browserOwner:{database:input.database,profileId},
    ...(input.duo===undefined?{}:{duo:input.duo}),assertCurrent:workerId=>input.assertProfileOwner(workerId),
    slotOrdinal:workerId=>{
     input.assertProfileOwner(workerId);
     const slot=input.authority.workerSlots.get(workerId);
     if(slot===undefined||slot.retiredAt!==null)throw new ProfileCustodyUnavailableError();
     return slot.ordinal;
    },
    admitProfile:profile=>{
     input.assertProfileOwner(profile.workerId);
     const slot=input.authority.workerSlots.get(profile.workerId);
     if(slot===undefined||slot.retiredAt!==null)throw new ProfileCustodyUnavailableError();
     const machineRoot=input.admission.browserRegistry.captureBrowserRegistryContext().machineRoot;
     const row=browserRoots.inventory().roots.find(value=>value.profileId===profileId&&join(machineRoot,value.directory)===profile.profileDirectory);
     const resetRequired=row===undefined?lstatSync(profile.profileDirectory,{throwIfNoEntry:false})!==undefined
      :row.credentialFingerprint!==profile.signInFingerprint;
     const profileRevision=(revisions.get(profile.profileDirectory)??1)+(resetRequired?1:0);
     revisions.set(profile.profileDirectory,profileRevision);
     return Promise.resolve(BrowserProfileAdmissionSchema.parse({...profile,profileRevision,resetRequired}));
    },
 };
}
