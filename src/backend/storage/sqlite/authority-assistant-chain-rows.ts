import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { assertAssistantChainStepOwners } from "./assistant-chains.js";
import { readMetaRow } from "./authority-connection.js";
import { authorityIntegrityError } from "./authority-errors.js";
import { AUTHORITY_RECORD_SCHEMA_REGISTRY } from "./storage-records.js";

export function validateAssistantChainRow(database: DatabaseSync, table: "assistant_chains" | "assistant_chain_steps", raw: unknown): void {
  if (table === "assistant_chains") {
    const row = AUTHORITY_RECORD_SCHEMA_REGISTRY[table].parse(raw);
    const profileId = readMetaRow(database).profile_id;
    if (profileId === undefined) throw authorityIntegrityError("assistant-chain-profile-mismatch");
    const owned = database.prepare("SELECT 1 FROM assistant_conversations WHERE id=? AND profile_id=?")
      .get(row.conversation_id, profileId);
    if (owned === undefined) throw authorityIntegrityError("assistant-chain-profile-mismatch");
    const ordered = database.prepare("SELECT count(*) FROM assistant_chain_steps WHERE chain_id=? HAVING count(*)=max(ordinal)")
      .get(row.id);
    if (ordered === undefined) throw authorityIntegrityError("assistant-chain-step-order-invalid");
    return;
  }
  const row = AUTHORITY_RECORD_SCHEMA_REGISTRY[table].parse(raw);
  const owner = z.strictObject({ conversation_id: z.uuid() }).parse(
    database.prepare("SELECT conversation_id FROM assistant_chains WHERE id=?").get(row.chain_id));
  assertAssistantChainStepOwners(database, owner.conversation_id, row);
}
