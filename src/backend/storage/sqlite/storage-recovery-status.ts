import { fileStatus, descriptorStatus, fileIdentityObservation, privateFileNumber } from "../file-identity.js";
import { readPrivateFile } from "../configuration/credential-safe-file.js";
import { privatePathRejects } from "../private-path.js";
import { PROFILE_LOG_FILES } from "../events/log-mutations.js";
import { createHash } from "node:crypto";
import { closeSync, constants, openSync, readdirSync, type BigIntStats, type Stats } from "node:fs";
import { join } from "node:path";
import { canonicalJsonStringify } from "../../../rules/validation/canonical-json.js";
import { AuthorityRestoreJournalSchema,RUNTIME_ROOT_AUTHORITY_ENTRY_NAMES } from "../admission/installation.js";
import { requireDatabaseSourcePath } from "./recovery-admission.js";
import { AuthorityDatabase } from "./authority-database.js";
import type { RuntimeAdmission } from "../admission/admission.js";
import { StorageRecoveryInspectionSchema } from "../../../models/storage/storage-status.js";
import type { z } from "zod";

function fileIdentity(stat: Stats | BigIntStats) {
  const identity = fileIdentityObservation({ device: stat.dev, inode: stat.ino });
  return canonicalJsonStringify({dev:identity.device,ino:identity.inode,size:privateFileNumber(stat.size),mode:privateFileNumber(stat.mode),uid:privateFileNumber(stat.uid),nlink:privateFileNumber(stat.nlink),mtimeMs:"mtimeNs" in stat ? stat.mtimeNs.toString() : stat.mtimeMs,ctimeMs:"ctimeNs" in stat ? stat.ctimeNs.toString() : stat.ctimeMs});
}

export type StorageRecoveryInspection = z.infer<typeof StorageRecoveryInspectionSchema>;
type RecoveryFinding = Readonly<{ marker: "authority-restore" | "unowned-recovery-entry"; state: "interrupted" | "unavailable" }>;

/**
 * The doctor's recovery view. Any unavailable finding, a failed inspection, or evidence that changed between the doctor's two
 * inspections leaves recovery unavailable; any other finding is an interrupted operation.
 */
export function recoveryInspectionOf(facts: Readonly<{ inspection: "inspected" | "failed" | "changed"; findings: readonly RecoveryFinding[] }>): StorageRecoveryInspection {
  const unavailable = (summary: string) => StorageRecoveryInspectionSchema.parse({ state: "unavailable", findings: facts.findings, cause: { code: "authority-unavailable", summary } });
  if (facts.inspection === "failed") return unavailable("Recovery evidence could not be inspected safely. Preserve it before recovery.");
  if (facts.inspection === "changed") return unavailable("Recovery evidence changed during inspection. Run the doctor again before deciding recovery.");
  if (facts.findings.some(row => row.state === "unavailable")) return unavailable("Recovery evidence is unsafe or has no current owner. Preserve it before recovery.");
  return StorageRecoveryInspectionSchema.parse(facts.findings.length > 0 ? { state: "interrupted", findings: facts.findings } : { state: "clear" });
}

/** Stable evidence identity fences the doctor's awaited backup inspection. */
export function inspectStorageRecovery(admission: Readonly<Pick<RuntimeAdmission, "stateRoot" | "assertLive"> & { upgrade: Pick<RuntimeAdmission["upgrade"], "authorityBackupExpectedSource"> } & Partial<Pick<RuntimeAdmission, "readInstallationContext">>>, sourceIdentity: string) {
  admission.assertLive();
  const stateRoot=admission.stateRoot;
  const findings: RecoveryFinding[]=[];
  const identities:string[]=[sourceIdentity];
  try {
    requireDatabaseSourcePath(join(stateRoot,"state.db"));
    if(sourceIdentity !== AuthorityDatabase.sourceDatabaseIdentity(admission.upgrade.authorityBackupExpectedSource()))throw new Error("recovery-source-identity-mismatch");
    const context = admission.readInstallationContext?.(), journalPath = context === undefined ? undefined : join(context.workspace, ".tracker", "control", "journal.json");
    const journalFile = journalPath === undefined ? undefined : readPrivateFile(journalPath, { label: "lock", maxBytes: 16 * 1024 * 1024 });
    const pending = journalFile === undefined ? undefined : AuthorityRestoreJournalSchema.parse(JSON.parse(new TextDecoder("utf8", { fatal: true }).decode(journalFile.bytes)));
    const owned = new Set<string>();
    if (pending !== undefined) {
      const expected = admission.upgrade.authorityBackupExpectedSource();
      if (expected.kind !== "profile" || context === undefined || pending.installationId !== expected.binding.installationId
        || canonicalJsonStringify(pending.source) !== canonicalJsonStringify(context.locator)
        || canonicalJsonStringify(pending.restore.profile.binding) !== canonicalJsonStringify(expected.binding)
        || pending.restore.sourceDatabaseIdentity !== sourceIdentity || pending.restore.authorityPath !== join(stateRoot, "state.db")
        || pending.restore.stagedPath !== join(stateRoot, `.restore-${pending.restore.operationId}.sqlite.tmp`)) throw new Error("recovery-operation-binding-mismatch");
      owned.add(`.restore-${pending.restore.operationId}.sqlite.tmp`);
      for (const row of pending.restore.companions) owned.add(`.restore-${pending.restore.operationId}.sqlite.tmp${row.suffix}.live-companion`);
      findings.push({ marker: "authority-restore", state: "interrupted" });
      identities.push(createHash("sha256").update(canonicalJsonStringify(pending)).digest("hex"));
    }
    const root=fileStatus(stateRoot);
    if(!root.isDirectory())throw new Error("recovery-root-unavailable");
    const entries=readdirSync(stateRoot).sort();
    for(const name of entries.filter(name=>(name.startsWith(".") && !RUNTIME_ROOT_AUTHORITY_ENTRY_NAMES.includes(name))
      || (/\.(?:sqlite|db)(?:-(?:wal|shm))?$/u.test(name) && !["state.db","state.db-wal","state.db-shm", ...PROFILE_LOG_FILES].includes(name)))) {
      const marker=owned.has(name) ? "authority-restore" as const : "unowned-recovery-entry" as const;
      if(marker === "unowned-recovery-entry") {
        findings.push({marker,state:"unavailable"});identities.push(`${name}:unowned`);continue;
      }
      const path=join(stateRoot,name);
      let descriptor:number | undefined;
      try {
        const before=fileStatus(path);
        if(!before.isFile() || before.isSymbolicLink() || privateFileNumber(before.nlink) !== 1
          || privatePathRejects(path, before, "group-write"))throw new Error("recovery-evidence-unavailable");
        descriptor=openSync(path,constants.O_RDONLY | constants.O_NOFOLLOW);
        if(fileIdentity(descriptorStatus(descriptor)) !== fileIdentity(before)
          || fileIdentity(fileStatus(path)) !== fileIdentity(before))throw new Error("recovery-evidence-changed");
        identities.push(`${name}:${fileIdentity(before)}`);findings.push({marker,state:"interrupted"});
      } catch {
        identities.push(`${name}:unavailable`);findings.push({marker,state:"unavailable"});
      } finally {if(descriptor !== undefined)closeSync(descriptor);}
    }
    const afterJournal = journalPath === undefined ? undefined : readPrivateFile(journalPath, { label: "lock", maxBytes: 16 * 1024 * 1024 });
    if ((journalFile === undefined) !== (afterJournal === undefined) || journalFile !== undefined && afterJournal !== undefined
      && !journalFile.bytes.equals(afterJournal.bytes)) throw new Error("recovery-operation-changed");
    if(fileIdentity(fileStatus(stateRoot)) !== fileIdentity(root)
      || canonicalJsonStringify(readdirSync(stateRoot).sort()) !== canonicalJsonStringify(entries))throw new Error("recovery-inventory-changed");
  } catch {
    return {identity:"recovery-inventory-unavailable",report:recoveryInspectionOf({inspection:"failed",findings})};
  }
  return {identity:createHash("sha256").update(canonicalJsonStringify(identities)).digest("hex"),report:recoveryInspectionOf({inspection:"inspected",findings})};
}
