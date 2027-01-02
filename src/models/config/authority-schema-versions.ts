import { z } from "zod";

export const AuthorityUpgradePhaseSchema = z.enum(["baseline", "settled"]);
export const AUTHORITY_APPLICATION_ID = 1_217_249_861;
export const LOG_DATABASE_CUTOVER_AUTHORITY_SCHEMA_VERSION = 57;
export const WORKBOOK_NO_VERSIONS_SCHEMA_VERSION = 59;
export const RUN_PAUSE_ORIGIN_SCHEMA_VERSION = 60;
export const WORKBOOK_RUN_VERSIONS_SCHEMA_VERSION = 61;
export const INTEGRITY_CHECK_NOTICE_SCHEMA_VERSION = 62;
export const ASSISTANT_SHORTCUT_SCHEMA_VERSION = 63;
export const QUEUE_FACTS_SCHEMA_VERSION = 64;
export const SAVE_DECISION_INDEX_SCHEMA_VERSION = 66;
export const CURRENT_AUTHORITY_SCHEMA_VERSION = SAVE_DECISION_INDEX_SCHEMA_VERSION;

export const UPGRADEABLE_AUTHORITY_SCHEMA_VERSIONS = [
  8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30, 31, 32, 33, 34, 35, 36, 37, 38, 39, 40, 41, 42, 43,
  44, 45, 46, 47, 48, 49, 50, 51, 52, 53, 54, 55, 56, 57, 58, WORKBOOK_NO_VERSIONS_SCHEMA_VERSION, RUN_PAUSE_ORIGIN_SCHEMA_VERSION,
  WORKBOOK_RUN_VERSIONS_SCHEMA_VERSION, INTEGRITY_CHECK_NOTICE_SCHEMA_VERSION, ASSISTANT_SHORTCUT_SCHEMA_VERSION, QUEUE_FACTS_SCHEMA_VERSION, 65,
] as const;
export const SUPPORTED_STOPPED_AUTHORITY_SCHEMA_VERSIONS = [1, 2, 3, 4, 5, 6, 7, ...UPGRADEABLE_AUTHORITY_SCHEMA_VERSIONS] as const;
export const OPENABLE_AUTHORITY_SCHEMA_VERSIONS = [...UPGRADEABLE_AUTHORITY_SCHEMA_VERSIONS, CURRENT_AUTHORITY_SCHEMA_VERSION] as const;

const [
  unbound1, unbound2, unbound3, unbound4, unbound5, unbound6,
  ...boundStoppedAuthoritySchemaVersions
] = SUPPORTED_STOPPED_AUTHORITY_SCHEMA_VERSIONS;
export const UNBOUND_PREDECESSOR_AUTHORITY_SCHEMA_VERSIONS = [unbound1, unbound2, unbound3, unbound4, unbound5, unbound6] as const;
export const BOUND_AUTHORITY_SCHEMA_VERSIONS = [...boundStoppedAuthoritySchemaVersions, CURRENT_AUTHORITY_SCHEMA_VERSION] as const;
const [
  , , , ,
  , , , ,
  , , , ,
  ...evidenceStoppedAuthoritySchemaVersions
] = UPGRADEABLE_AUTHORITY_SCHEMA_VERSIONS;
export const EVIDENCE_SCHEMA_UPGRADE_VERSIONS = [...evidenceStoppedAuthoritySchemaVersions, CURRENT_AUTHORITY_SCHEMA_VERSION] as const;
export const RECOGNIZED_AUTHORITY_SCHEMA_VERSIONS = [...SUPPORTED_STOPPED_AUTHORITY_SCHEMA_VERSIONS, CURRENT_AUTHORITY_SCHEMA_VERSION] as const;
export const BASELINE_FROM_AUTHORITY_SCHEMA_VERSIONS = [0, ...RECOGNIZED_AUTHORITY_SCHEMA_VERSIONS] as const;
const flatBackupSchemaVersion = UNBOUND_PREDECESSOR_AUTHORITY_SCHEMA_VERSIONS[5];
export const MAINTENANCE_AUTHORITY_SCHEMA_VERSIONS = [flatBackupSchemaVersion, ...OPENABLE_AUTHORITY_SCHEMA_VERSIONS] as const;

export type SupportedStoppedAuthoritySchemaVersion = (typeof SUPPORTED_STOPPED_AUTHORITY_SCHEMA_VERSIONS)[number];
export type UpgradeableAuthoritySchemaVersion = (typeof UPGRADEABLE_AUTHORITY_SCHEMA_VERSIONS)[number];
export type OpenableAuthoritySchemaVersion = (typeof OPENABLE_AUTHORITY_SCHEMA_VERSIONS)[number];
export type UnboundPredecessorAuthoritySchemaVersion = (typeof UNBOUND_PREDECESSOR_AUTHORITY_SCHEMA_VERSIONS)[number];
export type BoundAuthoritySchemaVersion = (typeof BOUND_AUTHORITY_SCHEMA_VERSIONS)[number];
export type EvidenceSchemaAuthorityVersion = (typeof EVIDENCE_SCHEMA_UPGRADE_VERSIONS)[number];
export type RecognizedAuthoritySchemaVersion = (typeof RECOGNIZED_AUTHORITY_SCHEMA_VERSIONS)[number];
export type BaselineFromAuthoritySchemaVersion = (typeof BASELINE_FROM_AUTHORITY_SCHEMA_VERSIONS)[number];
export type MaintenanceAuthoritySchemaVersion = (typeof MAINTENANCE_AUTHORITY_SCHEMA_VERSIONS)[number];

export function isSupportedStoppedAuthoritySchemaVersion(version: number): version is SupportedStoppedAuthoritySchemaVersion {
  return SUPPORTED_STOPPED_AUTHORITY_SCHEMA_VERSIONS.some(supported => supported === version);
}

export function isUpgradeableAuthoritySchemaVersion(version: number): version is UpgradeableAuthoritySchemaVersion {
  return UPGRADEABLE_AUTHORITY_SCHEMA_VERSIONS.some(supported => supported === version);
}

export function isOpenableAuthoritySchemaVersion(version: number): version is OpenableAuthoritySchemaVersion {
  return OPENABLE_AUTHORITY_SCHEMA_VERSIONS.some(supported => supported === version);
}

export function isCurrentAuthoritySchemaVersion(version: number): version is typeof CURRENT_AUTHORITY_SCHEMA_VERSION {
  return version === CURRENT_AUTHORITY_SCHEMA_VERSION;
}
