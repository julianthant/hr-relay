import { z } from "zod";
import { RunLifecycleCommandRecordSchema, type RunLifecycleCommandAuditRecordSchema } from "../../../rules/commands/commands.js";
import { CommandIdSchema } from "../../../rules/identity/ids.js";
import { canonicalJsonStringify } from "../../../rules/validation/canonical-json.js";
import { commandFromRow } from "./command-record-row.js";

const OutcomeRowSchema = z.object({ outcome_json: z.string().nullable() });

export function lifecycleCommandFromRow(row: unknown) {
  return RunLifecycleCommandRecordSchema.parse(commandFromRow(row));
}

export function onlyLifecycleCommand(rows: readonly unknown[], ambiguity: string) {
  if (rows.length > 1) throw new Error(ambiguity);
  return rows[0] === undefined ? undefined : lifecycleCommandFromRow(rows[0]);
}

export function pauseAcknowledgment(commandId: string, audit: LifecycleReceipt | undefined, row: unknown) {
  if (!audit || String(audit.auditId) !== commandId || audit.result.kind !== "run" || audit.result.terminal
    || z.object({ outcome_json: z.string() }).parse(row).outcome_json !== canonicalJsonStringify(audit)) return undefined;
  return canonicalJsonStringify(audit.result);
}
type LifecycleReceipt = z.output<typeof RunLifecycleCommandAuditRecordSchema>;
type ReceiptRows = Readonly<{
  commands(selection: "ids" | "source", value: string): readonly unknown[];
  audits(ids: readonly string[]): readonly LifecycleReceipt[];
}>;

function matchedRunReceipts(lookups: ReceiptRows, rows: readonly unknown[]) {
  const commands = new Map<string, string>(), receipts = new Map<string, LifecycleReceipt>();
  for (const raw of rows) {
    const { commandId } = lifecycleCommandFromRow(raw), row = OutcomeRowSchema.parse(raw);
    if (row.outcome_json === null || commands.has(commandId)) throw new Error("start-command-result-lifecycle-receipt-mismatch");
    commands.set(commandId, row.outcome_json);
  }
  for (const audit of lookups.audits([...commands.keys()])) {
    const id = audit.request.commandId;
    if (String(audit.auditId) !== id || receipts.has(id) || commands.get(id) !== canonicalJsonStringify(audit)) {
      throw new Error("start-command-result-lifecycle-receipt-mismatch");
    }
    receipts.set(id, audit);
  }
  if (receipts.size !== commands.size) throw new Error("start-command-result-lifecycle-receipt-mismatch");
  return receipts;
}

export function bindRunReceipts(lookups: ReceiptRows) {
  return (ids: readonly string[], sourceCommandId?: string) => {
    const commands = lookups.commands("ids", JSON.stringify(z.array(CommandIdSchema).parse(ids)));
    const selected = sourceCommandId === undefined ? commands : [...commands, ...lookups.commands("source", CommandIdSchema.parse(sourceCommandId))];
    return matchedRunReceipts(lookups, selected);
  };
}
