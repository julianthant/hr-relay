export const CHAIN_STATES = "'running','waiting-for-yes','stopped','failed','done'";
export const REORDERED_CHAIN_STATES = "'running','stopped','waiting-for-yes','failed','done'";
export const PREMATURE_WORKBOOK_TABLE = "CREATE TABLE workbook_run_versions (id TEXT PRIMARY KEY, payload_json TEXT NOT NULL CHECK(json_valid(payload_json))) STRICT";

export const FROZEN_ENTRY = `[61,{"table workbook_run_versions":"${"1".repeat(64)}"}]\n`;
export const EDITED_ENTRY = `[61,{"table workbook_run_versions":"${"2".repeat(64)}"}]\n`;
export const APPENDED_ENTRY = '[62,{}]\n';
export const INSERTED_ENTRY = '[60,{}]\n';
