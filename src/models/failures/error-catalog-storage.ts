import { catalogEntry, EmptyParametersSchema } from "./error-catalog-entry.js";

export const STORAGE_ERRORS = Object.freeze({
  STORAGE_STOPPED_STORE_WITNESS_REFUSED: catalogEntry("Relay cannot verify the last saved writes and deleted runs. This person stays signed out.", EmptyParametersSchema),
  STORAGE_AUTOMATIC_BACKUP_FAILED: catalogEntry("The shutdown backup could not be verified, so shutdown was not clean.", EmptyParametersSchema),
  STORAGE_AUTOMATIC_REPAIR_REFUSED: catalogEntry("Saved data could not be repaired. It is kept; they stay signed out.", EmptyParametersSchema),
  STORAGE_PROFILE_UPGRADE_UNRESOLVED_WRITES: catalogEntry("Saved data was not updated; an earlier write is unsettled. They stay signed out.", EmptyParametersSchema),
  STORAGE_PROFILE_UPGRADE_REFUSED: catalogEntry("Saved data could not be upgraded. It is kept; they stay out.", EmptyParametersSchema),
  STORAGE_SNAPSHOT_CHANGED: catalogEntry("Saved data changed while loading. Loading again.", EmptyParametersSchema),
  STORAGE_PROFILE_NEWER_VERSION: catalogEntry("A newer Relay saved this profile. Open it with that version.", EmptyParametersSchema),
  STORAGE_PROFILE_PROJECTION_REPAIR_FAILED: catalogEntry("This person’s run search could not be rebuilt. Restart Relay first.", EmptyParametersSchema),
  STORAGE_PROFILE_FORMAT_UNSUPPORTED: catalogEntry("This profile’s format cannot be read. Use a matching or newer Relay.", EmptyParametersSchema),
  STORAGE_DOCTOR_OBSERVATION_CHANGED: catalogEntry("Storage changed during the check, so it could not be verified.", EmptyParametersSchema),
  STORAGE_FIXED_LAYOUT_REFUSED: catalogEntry("The app data location could not be verified. Startup stopped; data is kept.", EmptyParametersSchema),
  STORAGE_AUTHORITY_UNAVAILABLE: catalogEntry(
    "Nothing can be read or saved right now.",
    EmptyParametersSchema,
  ),
  STORAGE_DATA_UNAVAILABLE: catalogEntry(
    "Saved run data is unavailable. Review the storage checks below.",
    EmptyParametersSchema,
  ),
  STORAGE_DOCTOR_FAILED: catalogEntry(
    "Run the checks again.",
    EmptyParametersSchema,
  ),
  STORAGE_AUTHORITY_READ_FAILED: catalogEntry(
    "Saved data could not be read. Review the details.",
    EmptyParametersSchema,
  ),
  STORAGE_RECOVERY_UNAVAILABLE: catalogEntry(
    "Recovery status could not be checked.",
    EmptyParametersSchema,
  ),
  STORAGE_RECOVERY_INTERRUPTED: catalogEntry(
    "An interrupted operation needs review before work starts.",
    EmptyParametersSchema,
  ),
  STORAGE_RECOVERY_STARTUP_INTERRUPTED: catalogEntry(
    "An interrupted operation needs review before startup.",
    EmptyParametersSchema,
  ),
  STORAGE_UPDATE_HISTORY_UNAVAILABLE: catalogEntry(
    "Storage update history could not be checked.",
    EmptyParametersSchema,
  ),
  STORAGE_CREDENTIAL_CHECK_INCOMPLETE: catalogEntry(
    "This setting wasn't included in the last check.",
    EmptyParametersSchema,
  ),
  STORAGE_RELOCATION_OUTCOME_UNCERTAIN: catalogEntry(
    "The plan may be saved already. Retry the same attempt; your draft is kept.",
    EmptyParametersSchema,
  ),
  STORAGE_RELOCATION_DRAFT_INVALID: catalogEntry(
    "Check the folder paths. Nothing was sent.",
    EmptyParametersSchema,
  ),
  STORAGE_RELOCATION_DRAFT_UNCHANGED: catalogEntry(
    "The draft matches the current plan. Undo the edit or pick another folder.",
    EmptyParametersSchema,
  ),
  STORAGE_RELOCATION_CANCEL_REQUIRED: catalogEntry(
    "Cancel the current plan to keep the current folders, or pick another.",
    EmptyParametersSchema,
  ),
  STORAGE_MAINTENANCE_CUSTODY_UNAVAILABLE: catalogEntry(
    "Backups, restore, upgrades and account deletion are unavailable right now.",
    EmptyParametersSchema,
  ),
  STORAGE_BACKUP_SOURCE_CHANGED: catalogEntry(
    "The source no longer matches the saved backup. Keep this installation.",
    EmptyParametersSchema,
  ),
  STORAGE_BACKUP_CLOSURE_UNPROVED: catalogEntry(
    "The browser may not have closed, so the backup was refused. Keep this installation.",
    EmptyParametersSchema,
  ),
  WORKBOOK_INTAKE_SOURCE_CONFLICT: catalogEntry(
    "The file came from a different source than the one recorded for this import.",
    EmptyParametersSchema,
  ),
  WORKBOOK_OPERATION_CONFLICT: catalogEntry("This workbook operation was already used with different input.", EmptyParametersSchema),
  WORKBOOK_NAME_EXISTS: catalogEntry("A spreadsheet with this name already exists. Choose a different name.", EmptyParametersSchema),
  WORKBOOK_VERSION_NAME_EXISTS: catalogEntry("A version with this name exists.", EmptyParametersSchema),
  WORKBOOK_TYPE_IN_USE: catalogEntry("History uses this type. Rename columns, or make a new type.", EmptyParametersSchema),
  WORKBOOK_VERSION_IN_USE: catalogEntry("This version is in use and cannot be deleted.", EmptyParametersSchema),
  WORKBOOK_LIBRARY_IN_USE: catalogEntry("A run or pending change uses this spreadsheet. Finish that first.", EmptyParametersSchema),
  WORKBOOK_MERGE_INVALID: catalogEntry("These spreadsheets cannot merge that way. Check their types, layouts and keys.", EmptyParametersSchema),
  WORKBOOK_ACTION_RETIRED: catalogEntry("This spreadsheet action was retired.", EmptyParametersSchema),
  WORKBOOK_ROW_CHOICE_UNAVAILABLE: catalogEntry("No matching row is in this run’s worksheets. Review the workbook first.", EmptyParametersSchema),
  WORKBOOK_ROSTER_CHANGED: catalogEntry(
    "A roster changed after this run started, so its row choice cannot be reused. Check the rosters. If Cancel run is offered, cancel only this hire and start a new run to review it again.",
    EmptyParametersSchema,
  ),
  WORKBOOK_RUN_OUTDATED: catalogEntry("This run was started under an earlier version. Cancel it and start it again.", EmptyParametersSchema),
  WORKBOOK_REVISION_UNAVAILABLE: catalogEntry("This saved workbook version cannot be rebuilt.", EmptyParametersSchema),
  WORKBOOK_SYNC_LINK_REQUIRED: catalogEntry("Link a SharePoint workbook before syncing.", EmptyParametersSchema),
  WORKBOOK_SYNC_CONTEXT_CHANGED: catalogEntry("The profile, settings or credentials changed during Sync. Start Sync again.", EmptyParametersSchema),
  WORKBOOK_SYNC_IMPORT_FAILED: catalogEntry("The downloaded file is not a supported workbook.", EmptyParametersSchema),
  WORKBOOK_SYNC_FAILED: catalogEntry("Sync did not finish. Start Sync again.", EmptyParametersSchema),
  WORKBOOK_SYNC_NOT_APPLIED: catalogEntry("Sync downloaded the workbook but could not apply its rows. Sync again.", EmptyParametersSchema),
  WORKBOOK_TYPE_UNAVAILABLE: catalogEntry("This workflow’s spreadsheet type is unavailable. Restore it before importing a file.", EmptyParametersSchema),
  WORKBOOK_LIBRARY_EMPTY: catalogEntry("Import a Library spreadsheet before choosing a source.", EmptyParametersSchema),
  WORKBOOK_FIELDS_MISSING: catalogEntry("A Library worksheet lacks fields this workflow needs. Review its column mappings.", EmptyParametersSchema),
  WORKBOOK_FIELDS_DUPLICATE: catalogEntry("A Library worksheet maps a required field twice. Review its column mappings.", EmptyParametersSchema),
  WORKBOOK_REFERENCE_MISSING: catalogEntry("Add the reference spreadsheet this run looks people up in. One picked only as a check does not count.", EmptyParametersSchema),
  WORKBOOK_BINDING_UNAVAILABLE: catalogEntry("This workflow’s spreadsheet is unavailable or the wrong type. Import a replacement.", EmptyParametersSchema),
  WORKBOOK_OUTPUT_SOURCE_UNAVAILABLE: catalogEntry("The workbook’s source workflow was not kept. Its run cannot be confirmed.", EmptyParametersSchema),
  WORKBOOK_SYNC_LAYOUT_CHANGED: catalogEntry("The SharePoint worksheets or columns no longer match this spreadsheet type.", EmptyParametersSchema),
  WORKBOOK_METADATA_UNSUPPORTED: catalogEntry("This workbook has formulas, error cells or metadata Relay cannot keep.", EmptyParametersSchema),
  WORKBOOK_CAPTURE_LIMIT_EXCEEDED: catalogEntry("The worksheets exceed 32 sources or 250,000 cells. Select fewer.", EmptyParametersSchema),
  WORKBOOK_INVALID: catalogEntry(
    "The workbook is malformed and cannot be saved.",
    EmptyParametersSchema,
  ),
  WORKBOOK_MAPPING_SAVE_REFUSED: catalogEntry(
    "The column mapping was not saved. Reload saved columns by discarding the unsaved changes and reopening the spreadsheet. Keep fields with saved edits or captured keys on their original columns. If you cannot verify a cleared field’s original column, keep this spreadsheet and import a verified source separately.",
    EmptyParametersSchema,
  ),
  WORKBOOK_PROVIDER_UNAVAILABLE: catalogEntry(
    "The workbook result is unconfirmed. Resume the same run to check it.",
    EmptyParametersSchema,
  ),
  WORKBOOK_NOT_FOUND: catalogEntry(
    "The saved workbook was not found.",
    EmptyParametersSchema,
  ),
  WORKBOOK_VERSION_CONFLICT: catalogEntry(
    "The saved workbook changed. Load its current version before saving.",
    EmptyParametersSchema,
  ),
  WORKBOOK_STORAGE_CORRUPT: catalogEntry(
    "The saved workbook or its history is corrupt.",
    EmptyParametersSchema,
  ),
  WORKBOOK_STORAGE_FAILED: catalogEntry(
    "The workbook library could not save.",
    EmptyParametersSchema,
  ),
});
