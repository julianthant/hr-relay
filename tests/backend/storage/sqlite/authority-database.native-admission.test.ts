import { PREFERENCES_SNAPSHOT } from "../../../support/fixtures/phase1c-contract-fixtures.js";
import { boundProfileCredentials, createBoundProfileFixture } from "../../../support/helpers/admission-fixture.js";
import { replaceProfileBinding, restoreProfileBinding } from "../admission/profile-storage-fixture.js";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import { composeWorkerRuntime } from "../../../../src/backend/app/composition/worker-compose.js";
import { runCredentialSourceRetentionCase } from "../../../support/helpers/credential-source-retention.js";
import { resolveConfigWithProvenance } from "../../../../src/backend/app/config/resolve.js";
import { rebuildRuntimeIsolation } from "../../../../src/backend/app/config/runtime-isolation.js";
import { AuthoritySourceClosureUnprovedError, createBrowserSourceRecovery } from "../../../../src/backend/storage/source-closure.js";
import { AuthorityDatabase } from "../../../../src/backend/storage/sqlite/authority-database.js";
import { WorkerControlRefusal } from "../../../../src/models/run/worker-control.js";
import { CURRENT_AUTHORITY_SCHEMA_VERSION } from "../../../../src/backend/storage/sqlite/migrations.js";
import { AUTHORITY_DERIVED_TABLES, AUTHORITY_TABLE_REGISTRY } from "../../../../src/models/config/authority.js";
import { readAppSettings } from "../../../../src/backend/storage/sqlite/settings-storage.js";
import { hostConfigFacts } from "../../../../src/models/config/host-display.js";
import { SettingsCurrentRecordSchema } from "../../../../src/models/config/settings-current.js";
import { SETTINGS_SCHEMA_HASH, derivePersistedSettingsFingerprint, deriveSettingsPatchFingerprint, initialSettingsFileRecord } from "../../../../src/models/config/settings.js";
import { CommandAuditRecordSchema, CommandRequestSchema, deriveSettingsCommandFingerprint } from "../../../../src/rules/commands/commands.js";
import { capturedInstantClock } from "../../../../src/rules/time/clock.js";
import { canonicalJsonStringify } from "../../../../src/rules/validation/canonical-json.js";
import { sha256Hex } from "../../../../src/rules/validation/sha256.js";
import { CONFIG_SNAPSHOT, LATER, NOW, UUID_1, UUID_2, UUID_3 } from "../../../support/fixtures/phase1c-contract-fixtures.js";
const effects={credentials:0,browsers:0};

{

const cleanups:(()=>Promise<void>)[]=[];
const _afterEachFixture0 = async()=>{vi.restoreAllMocks();for(const cleanup of cleanups.splice(0))await cleanup();};
async function fixture() {
  const profile=await createBoundProfileFixture();
  cleanups.push(()=>profile.close());
  const path=profile.path,admission=profile.admission;
  const open=()=>AuthorityDatabase.open(admission,{path,busyTimeoutMs:250,migrationOwner:"native-test"});
  return {path,open,admission};
}
describe("native authority admission",()=>{
afterEach(_afterEachFixture0);

  it.each(["change key", "profile runtime"])("checks profile custody once per %s call and rejects replacement", async kind => {
    const { admission, open } = await fixture();
    using database = open();
    const root = admission.stateRoot;
    const check = kind === "change key" ? () => database.changeKey() : () => admission.assertProfileRuntime();
    const lstat = fs.lstatSync;
    let visits = 0, replaced = false;
    const probe = vi.spyOn(fs, "lstatSync").mockImplementation((file, options) => {
      if (file === root && options?.throwIfNoEntry === false) {
        visits++;
        if (replaced) return lstat(join(root, ".."), options);
      }
      return lstat(file, options);
    });
    syncBuiltinESMExports();
    try {
      check();
      expect(visits).toBe(1);
      check();
      expect(visits).toBe(2);
      await new Promise<void>(resolve => setImmediate(resolve));
      check();
      expect(visits).toBe(3);
      replaced = true;
      if (process.platform === "win32") expect(check).toThrow(expect.objectContaining({ reason: "native-path-identity-changed" }));
      else expect(check).toThrow(/credential ancestor identity changed/u);
    } finally {
      probe.mockRestore();
      syncBuiltinESMExports();
    }
  });

  it("checks the stored binding again on the next change key", async () => {
    const { admission, open, path } = await fixture();
    using database = open();
    const { profileId } = admission.profileBinding;
    database.changeKey();
    replaceProfileBinding(path);
    try { expect(() => database.changeKey()).toThrow(/profile-database-binding-mismatch/u); }
    finally { restoreProfileBinding(path, profileId); }
  });

  it("refuses a released admission inside a snapshot and checks closure before admission", async () => {
    const { admission, open } = await fixture();
    using database = open();
    const read = vi.fn<() => void>();
    const released = /missing or released admission/u;
    expect(() => database.withAuthorityReadSnapshot(() => {
      admission.release();
      database.withAuthorityReadSnapshot(read);
    })).toThrow(released);
    expect(read).not.toHaveBeenCalled();
    expect(() => admission.assertProfileRuntime()).toThrow(released);
    expect(() => database.changeKey()).toThrow(released);
    expect(() => database.withAuthorityReadSnapshot(read)).toThrow(released);
    expect(read).not.toHaveBeenCalled();
    database.close();
    expect(() => database.changeKey()).toThrow(/authority database is closed/u);
    expect(() => database.withAuthorityReadSnapshot(read)).toThrow(/authority database is closed/u);
  });

  it("creates the current native schema and reopens with genuine baseline evidence",async()=>{
    const f=await fixture();const authority=f.open();
    expect(authority.getMeta()).toMatchObject({schemaVersion:CURRENT_AUTHORITY_SCHEMA_VERSION,authorityGeneration:0});
    expect(authority.backup.readUpgradePhases()).toMatchObject({state:"available",phases:[{phase:"baseline",fromSchemaVersion:0,toSchemaVersion:CURRENT_AUTHORITY_SCHEMA_VERSION}]});
    authority.close();
    const reopened=f.open();expect(reopened.getMeta().schemaVersion).toBe(CURRENT_AUTHORITY_SCHEMA_VERSION);reopened.close();
    const db=new DatabaseSync(f.path,{readOnly:true});
    try { expect(db.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%'").all()).toHaveLength(AUTHORITY_TABLE_REGISTRY.length + AUTHORITY_DERIVED_TABLES.length); }
    finally {db.close();}
  });
  it("keeps initialization, nested rollback, publication generation and after-commit callbacks atomic",async()=>{
    const f=await fixture();const authority=f.open();const callbacks:string[]=[];
    authority.withAuthorityTransaction(repositories=>{
      expect(()=>authority.withAuthorityTransaction(nested=>{
        nested.runtimeConfig.initialize(CONFIG_SNAPSHOT);
        authority.afterAuthorityCommit(()=>callbacks.push("rolled-back"));
        throw new Error("injected-nested-rollback");
      })).toThrow("injected-nested-rollback");
      expect(repositories.runtimeConfig.get()).toBeUndefined();
      expect(repositories.configSnapshots.get(CONFIG_SNAPSHOT.configSnapshotId)).toBeUndefined();
      repositories.runtimeConfig.initialize(CONFIG_SNAPSHOT);
      authority.afterAuthorityCommit(()=>callbacks.push("committed"));
      expect(callbacks).toEqual([]);
    });
    expect(callbacks).toEqual(["committed"]);
    expect(authority.getMeta().authorityGeneration).toBe(1);
    expect(authority.authority.settingsCurrent.get()).toBeUndefined();
    expect(authority.authority.runtimeConfig.get()?.configSnapshotId).toBe(CONFIG_SNAPSHOT.configSnapshotId);
    authority.close();
    const reopened=f.open();expect(reopened.authority.runtimeConfig.get()?.configSnapshotId).toBe(CONFIG_SNAPSHOT.configSnapshotId);reopened.close();
    const db=new DatabaseSync(f.path,{readOnly:true});
    try {expect(db.prepare("SELECT * FROM commands").all()).toHaveLength(1);
      expect(db.prepare("SELECT * FROM command_audits").all()).toHaveLength(1);
      expect(db.prepare("SELECT authority_generation,search_generation,search_state FROM database_states").get())
        .toEqual({authority_generation:1,search_generation:1,search_state:"ready"});}
    finally {db.close();}
  });
  it.each(["transaction","savepoint"] as const)("keeps a lost owner's refusal and the failed closure in custody when the %s rollback faults",async scope=>{
    const f=await fixture();const authority=f.open();
    const rollbackFault=new Error("injected-rollback-fault");
    const exec:unknown=Reflect.get(DatabaseSync.prototype,"exec");if(typeof exec!=="function")throw new Error("missing native exec");
    vi.spyOn(DatabaseSync.prototype,"exec").mockImplementation(function(this:DatabaseSync,sql:string){
      Reflect.apply(exec,this,[sql]);
      if(scope==="transaction"?sql==="ROLLBACK":sql.startsWith("ROLLBACK TO SAVEPOINT"))throw rollbackFault;
    });
    const unwind=(failure:Error):unknown=>{
      const work=()=>{throw failure;};
      try{authority.withAuthorityTransaction(()=>scope==="transaction"?work():authority.withAuthorityTransaction(work));}
      catch(error){return error;}
      throw new Error("transaction did not unwind");
    };
    const recovery=createBrowserSourceRecovery();
    const takeCustody=async(primary:Error):Promise<void>=>{
      let held:unknown;
      try{f.admission.browserRegistry.assertBrowserRegistryCustody();}catch(error){held=error;}
      if(!(held instanceof AuthoritySourceClosureUnprovedError))throw new Error("rollback fault was not held in custody");
      expect(held.errors[0]).toBe(primary);expect(held.errors[1]).toBe(rollbackFault);
      recovery.retain(held);await recovery.prove(async()=>{});
    };
    try{
      const ownerLost=new WorkerControlRefusal("worker-execution-lost");
      expect(unwind(ownerLost)).toBe(ownerLost);
      await takeCustody(ownerLost);
      const unrelated=new Error("unrelated failure");
      expect(unwind(unrelated)).toBeInstanceOf(AuthoritySourceClosureUnprovedError);
      await takeCustody(unrelated);
    }finally{vi.restoreAllMocks();authority.close();}
  });
  it("refuses a current header whose index or immutable-evidence trigger is missing",async()=>{
    for(const object of ["DROP INDEX run_search_workflow_idx","DROP TRIGGER write_attempts_immutable"]) {
      const f=await fixture();f.open().close();const db=new DatabaseSync(f.path);db.exec(object);db.close();
      expect(f.open).toThrow(/authority-native-schema-shape-mismatch/u);
    }
  });
});
}

{
const cleanups:(()=>Promise<void>)[]=[];
const _afterEachFixture0 = async()=>{vi.restoreAllMocks();syncBuiltinESMExports();effects.credentials=0;effects.browsers=0;for(const cleanup of cleanups.splice(0))await cleanup();};
async function fixture() {
  const profile=await createBoundProfileFixture(),root=profile.workspace,stateRoot=profile.stateRoot;
  cleanups.push(()=>profile.close());
  fs.copyFileSync("package.json",join(root,"package.json"));
  const path=profile.path;
  const admission=profile.admission,credentials=boundProfileCredentials(admission),clock=capturedInstantClock(NOW);
  const resolved=resolveConfigWithProvenance(initialSettingsFileRecord().settings,hostConfigFacts({}),clock,
    {stateRoot,artifactRoot:profile.admission.artifactRoot});
  const snapshot={ ...PREFERENCES_SNAPSHOT,configSnapshotId:UUID_1,revision:1,fingerprint:resolved.fingerprint,capturedAt:NOW,capturedBy:"local-operator",config:resolved.config,provenance:resolved.provenance};
  const options={path,busyTimeoutMs:5000,migrationOwner:"native-snapshot-proof"};
  const database=AuthorityDatabase.open(admission,options,{ clock, credentials });
  try{database.authority.runtimeConfig.initialize(snapshot);}finally{database.close();}
  const open=fs.openSync,protectedPath=join(stateRoot,"credentials","protected.json");
  vi.spyOn(fs,"openSync").mockImplementation((...args)=>{
    if(String(args[0])===protectedPath)effects.credentials+=1;
    return open(...args);
  });
  syncBuiltinESMExports();
  effects.credentials=0;
  return {root,admission,credentials,machine:profile.machine,lifetime:profile.lifetime,clock,snapshot,options,path};
}
function applySettings(f:Awaited<ReturnType<typeof fixture>>){
  const database=AuthorityDatabase.open(f.admission,f.options,{ clock: f.clock, credentials: f.credentials });
  try{return database.withAuthorityTransaction(repositories=>{
    const patch={"browser.headless":{set:false}};
    const command=CommandRequestSchema.parse({commandId:UUID_2,requestedAt:NOW,requestedBy:"local-operator",source:"dashboard",family:"settings",type:"apply-settings",
      target:{expectedRevision:1},payload:{settingsSchemaHash:SETTINGS_SCHEMA_HASH,patchFingerprint:deriveSettingsPatchFingerprint(patch),patch}});
    const settings={browser:{headless:false}},settingsFingerprint=derivePersistedSettingsFingerprint(settings),target={family:"settings",revision:2};
    const audit=CommandAuditRecordSchema.parse({auditId:UUID_3,request:command,result:{state:"applied",commandId:UUID_2,affectedTargets:[target],restartRequired:true,settingsRevision:2,settingsFingerprint},
      completedAt:LATER,versionChanges:[{target,before:1,after:2}],affectedDependencyIds:[]});
    repositories.commands.insert(command);repositories.commandAudits.insert(audit);
    const saved=SettingsCurrentRecordSchema.parse({revision:2,settings,settingsFingerprint,commandId:UUID_2,commandFingerprint:deriveSettingsCommandFingerprint(command),auditId:UUID_3,committedAt:LATER});
    expect(repositories.settingsCurrent.advance(saved)).toEqual(saved);return saved;
  });}finally{database.close();}
}
describe("native selected configuration proof",()=>{
afterEach(_afterEachFixture0);

  it("reads and reopens exact unchanged config bytes through genuine initialized command/audit/snapshot links",async()=>{
    const f=await fixture();
    const database=AuthorityDatabase.open(f.admission,f.options,{ clock: f.clock, credentials: f.credentials });
    try {
      expect(database.authority.configSnapshots.get(UUID_1)).toEqual(f.snapshot);
      expect(database.authority.runtimeConfig.get()?.configFingerprint).toBe(sha256Hex(canonicalJsonStringify(f.snapshot.config)));
      expect(database.authority.settingsCurrent.get()).toBeUndefined();
    } finally {database.close();}
  });
  it("refuses an otherwise-valid changed selected body with untouched saved fingerprint/links before credentials, browser or worker admission",async()=>{
    const f=await fixture();effects.credentials=0;const raw=new DatabaseSync(f.path);
    try {
      const trigger=raw.prepare("SELECT sql FROM sqlite_schema WHERE type='trigger' AND name='settings_snapshots_immutable'").get();
      expect(typeof trigger?.sql).toBe("string");
      raw.exec("DROP TRIGGER settings_snapshots_immutable");
      raw.prepare("UPDATE settings_snapshots SET payload_json=json_set(payload_json,'$.config.browser.headless',json(?))").run(JSON.stringify(!f.snapshot.config.browser.headless));
      if(typeof trigger?.sql!=="string")throw new Error("missing immutable snapshot trigger");
      raw.exec(trigger.sql);
    } finally {raw.close();}
    expect(effects.credentials).toBe(0);
    await expect(composeWorkerRuntime({ lifetimeLock:f.lifetime,admission:f.machine,isolation:rebuildRuntimeIsolation,args:["person-lookup","--pool-index","1","--drain"],
      repoRoot:f.root,clock:f.clock,env:{},sessionFactory:{ probeProfile: async () => undefined,open:async()=>{effects.browsers+=1;throw new Error("unrequested browser effect");}}})).rejects.toThrow(/config-snapshot-fingerprint-mismatch/u);
    expect(effects).toEqual({credentials:0,browsers:0});
    const read=new DatabaseSync(f.path,{readOnly:true});try {
      expect(read.prepare("SELECT * FROM worker_slots").all()).toEqual([]);
    }finally{read.close();}
  });
  it("retains the issued admission and native owner when opening validation and close fail before credentials or a browser",async()=>{
    await runCredentialSourceRetentionCase("worker-native-open");
  });
  it("admits an unchanged genuine saved revision with its exact ordinary command and audit",async()=>{
    const f=await fixture(),saved=applySettings(f);
    const database=AuthorityDatabase.open(f.admission,f.options,{ clock: f.clock, credentials: f.credentials });
    try{expect(database.authority.settingsCurrent.get()).toEqual(saved);}finally{database.close();}
  });
  it.each(["wrong-links","missing-current"])("refuses contradictory saved settings at inspection and open before credential effects: %s",async fault=>{
    const f=await fixture();applySettings(f);const raw=new DatabaseSync(f.path);
    try{
      const app=readAppSettings(raw);expect(app?.saved).toBeDefined();if(app===undefined)throw new Error("fixture settings missing");
      if(fault==="missing-current")raw.exec("DELETE FROM settings");
      else raw.prepare("UPDATE settings SET command_id=?,audit_id=?,payload_json=json_set(payload_json,'$.saved.commandId',?,'$.saved.auditId',?) WHERE id='current'")
        .run(app.initialization.commandId,app.initialization.auditId,app.initialization.commandId,app.initialization.auditId);
    }finally{raw.close();}
    effects.credentials=0;
    expect(()=>AuthorityDatabase.stopped.inspectExistingReadOnly(f.admission,f.path,250)).toThrow(/settings.*failed native record validation/u);
    expect(()=>AuthorityDatabase.open(f.admission,f.options,{ clock: f.clock, credentials: f.credentials })).toThrow(/settings.*failed native record validation/u);
    expect(effects.credentials).toBe(0);
  });

});
}
