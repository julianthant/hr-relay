import { readFileSync } from "node:fs";
import { z } from "zod";
import { isUpgradeableAuthoritySchemaVersion } from "../../../models/config/authority-schema-versions.js";
import type { ProfileDatabaseBinding } from "../../../models/profiles/profile.js";
import { type SavedWorkbook, type WorkbookType } from "../../../models/dashboard/workbooks.js";
import { canonicalJsonStringify } from "../../../rules/validation/canonical-json.js";
import type { Clock } from "../../../rules/time/clock.js";
import type { withStagedHistory } from "./isolated-history-import.js";
import type { RuntimeAdmission } from "../admission/admission.js";
import { isolatedBackupScratchRoot, withUpgradedBackupCopy } from "../sqlite/backup-inspection.js";
import { publishedBackup } from "../sqlite/backup-manifests.js";
import { readVerifiedBackupManifestAtPath } from "../sqlite/backup-service.js";
import { authoritySourceDatabaseIdentity } from "../sqlite/database-identity.js";
import { CURRENT_AUTHORITY_SCHEMA_VERSION } from "../sqlite/migrations.js";
import { AuthorityBackupManifestSchema } from "../sqlite/recovery-contracts.js";
import { createWorkbookLibraryRepository } from "../sqlite/workbook-library-repository.js";
import { INITIAL_WORKBOOK_TYPE } from "../sqlite/workbook-migrations.js";

const newerVersion = z.int().gt(CURRENT_AUTHORITY_SCHEMA_VERSION);
const NewerBackupManifestSchema = z.strictObject({ ...AuthorityBackupManifestSchema.shape, schemaVersion: newerVersion,
  verification: AuthorityBackupManifestSchema.shape.verification.extend({ schemaVersion: newerVersion }),
}).refine(manifest => manifest.schemaVersion === manifest.verification.schemaVersion);
const ImportBackupManifestSchema = AuthorityBackupManifestSchema.or(NewerBackupManifestSchema);

export function parseIsolatedImportBackupManifest(manifestPath: string) {
  const manifest = ImportBackupManifestSchema.parse(JSON.parse(readFileSync(manifestPath, "utf8")));
  return publishedBackup(manifestPath, manifest);
}

export class IsolatedLibraryImportRefusedError extends Error {
  readonly code = "ISOLATED_LIBRARY_IMPORT_REFUSED";
  constructor(readonly reason: string, options?: ErrorOptions) {
    super(`isolated-library-import-refused: ${reason}`, options);
    this.name = "IsolatedLibraryImportRefusedError";
  }
}

type SourceLibrary = Readonly<{
  types: readonly WorkbookType[];
  workbooks: readonly Readonly<{ record: SavedWorkbook; typeId: string }>[];
  skippedWorkflowOutputs: number;
}>;
type StageHistory = Parameters<Parameters<typeof withStagedHistory>[1]>[0];

export function readVerifiedSourceLibrary(admission: RuntimeAdmission, manifestPath: string, expected: ProfileDatabaseBinding, { clock, stage }: { clock: Clock; stage: StageHistory | undefined }) {
  const manifest = parseIsolatedImportBackupManifest(manifestPath);
  if (manifest.installationId !== expected.installationId || manifest.profileId !== expected.profileId
    || manifest.sourceDatabaseIdentity !== authoritySourceDatabaseIdentity({ kind: "profile", binding: expected })) {
    throw new IsolatedLibraryImportRefusedError("source-binding-mismatch");
  }
  const version = manifest.schemaVersion;
  if (version > CURRENT_AUTHORITY_SCHEMA_VERSION) throw new IsolatedLibraryImportRefusedError("source-schema-newer");
  if (version !== CURRENT_AUTHORITY_SCHEMA_VERSION && !isUpgradeableAuthoritySchemaVersion(version)) {
    throw new IsolatedLibraryImportRefusedError("source-schema-upgrade-unsupported");
  }
  isolatedBackupScratchRoot(admission, manifestPath);
  const verified = readVerifiedBackupManifestAtPath(admission, manifestPath, { kind: "profile", binding: expected }, (database, observed, verifiedTimeline): SourceLibrary => {
    if (canonicalJsonStringify(observed) !== canonicalJsonStringify(manifest) || database.prepare("PRAGMA user_version").get()?.user_version !== version) {
      throw new IsolatedLibraryImportRefusedError("source-backup-changed");
    }
    const read = (source: typeof database, adoptedTimelineLog?: string): SourceLibrary => {
      if (stage !== undefined) {
        const timelineLog = verifiedTimeline ?? adoptedTimelineLog;
        if (timelineLog === undefined) throw new IsolatedLibraryImportRefusedError("source-timeline-unavailable");
        stage(source, observed.createdAt, timelineLog);
      }
      const repository = createWorkbookLibraryRepository({ database: source, read: work => work(),
        mutate: () => { throw new Error("isolated-library-import-source-read-only"); } });
      const entries = repository.catalog();
      const local = entries.filter(entry => entry.state.origin.kind === "local");
      return {
        types: repository.types().filter(type => type.id !== INITIAL_WORKBOOK_TYPE.id),
        workbooks: local.map(entry => {
          const record = repository.read(entry.libraryId);
          if (record === undefined) throw new IsolatedLibraryImportRefusedError("source-library-entry-missing");
          return { record, typeId: entry.metadata.typeId };
        }),
        skippedWorkflowOutputs: entries.length - local.length,
      };
    };
    return version === CURRENT_AUTHORITY_SCHEMA_VERSION ? read(database)
      : withUpgradedBackupCopy(admission, database, version, expected, clock.now().toISOString(), read);
  });
  return { manifest: verified.manifest, library: verified.value };
}
