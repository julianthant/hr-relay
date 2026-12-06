import { RECEIPT_QUERIES, withoutCommandAuditReads } from "./command-audit-read-rules.js";
import { KERNEL_PATH, REPLAY_PATH, SETTINGS_COMMAND_PATH, WORKER_COMMANDS_PATH, type readCommandScopeSources } from "./control-command-single-path-scope.js";

const allowed = new Set([KERNEL_PATH, "src/backend/storage/sqlite/authority-database.ts"]);
const tokens = [".commands.insert(", "startPlans.consume("];
const storageAuthorityReads = new Map<string, Readonly<Record<string, number>>>([
  ["src/backend/storage/sqlite/authority-repositories.ts", { "commandAudits: CommandAuditRepository;": 1 }], ["src/backend/storage/sqlite/authority-repositories/command-journal.ts", { '"commandAudits" | "commands">': 1, "commandAudits: Object.freeze({": 1 }], ["src/backend/storage/sqlite/authority-repositories/connection.ts", { 'AuthorityRepositories["commandAudits"]["get"]': 1 }], ["src/backend/storage/sqlite/authority-database/fixed-layout-activation.ts", { 'commandAudits: Pick<AuthorityRepositories["commandAudits"], "insert">;': 1, "repositories.commandAudits.insert(update.audit)": 1, "repositories.commands.insert(update.request)": 1 }],
  ["src/backend/storage/sqlite/authority-database/session-repositories.ts", { "session().repositories().commandAudits.get(auditId)": 1 }],
  ["src/backend/storage/sqlite/authority-database/execution-binding.ts", { "repositories.commandAudits.get(id)": 1 }],
  ["src/backend/storage/sqlite/authority-database/write-confirmations.ts", { "session().repositories().commandAudits.get(id)": 1 }],
  ["src/backend/storage/sqlite/authority-run-evidence.ts", { '"commandAudits">': 1,
    "commandAudits.get(recheck.auditId)": 1, "commandAudits: {get(id:string)": 1 }],
  ["src/backend/assistant/save-decision-evidence.ts", { '"commandAudits" | "runCheckpoints"': 1,
    "repositories.commandAudits.parkedWriteSelections(intent.runId, intent.currentAttemptId)": 1 }],
  ["src/backend/runs/decisions/decision-answer.ts", {
    "commands, commandAudits }: Readonly<{": 1, 'commandAudits: Pick<AuthorityRepositories["commandAudits"], "get">;': 1,
    "commandAudits.get(resolution.auditId)": 1 }],
]);
export const movedAuthorityCalls = new Map<string, Readonly<Record<string, number>>>([
  [REPLAY_PATH, { "commandAudits.findByCommand(": 2, "startPlans.consume(": 1 }],
  [SETTINGS_COMMAND_PATH, { ".commands.insert(": 1, "commandAudits.insert(": 1 }],
  ["src/backend/runs/commands/start-command.ts", { "startPlans.consume(": 1 }],
  [WORKER_COMMANDS_PATH, { ".commands.insert(": 2, "commandAudits.insert(": 2, "commandAudits.findByCommand(": 1 }],
]);
const settingsAuditReaders = new Map([
  ["src/backend/runtime/settings/settings-runtime.ts", 1],
  ["src/backend/storage/sqlite/backup-service.ts", 0],
  ["src/backend/runs/lifecycle/run-record-service.ts", 1],
  ["src/backend/runs/recovery/span-root-repair.ts", 1],
  ["src/models/events/confirmed-operation.ts", 1],
]);

function settingsReadName(path: string): string {
  if (path === "src/backend/runtime/settings/settings-runtime.ts") return "commandAudits.findSettingsHistory";
  if (path === "src/backend/runs/lifecycle/run-record-service.ts" || path === "src/models/events/confirmed-operation.ts") return "commandAudits.get";
  return "commandAudits.findByCommand";
}

function auditReadViolation(path: string, content: string, commandSources: ReturnType<typeof readCommandScopeSources>): string | undefined {
  if (RECEIPT_QUERIES.includes(path)) {
    return withoutCommandAuditReads(content, path, commandSources).includes("commandAudits")
      ? `${path} may only read its actual command receipt in an authority snapshot` : undefined;
  }
  if (path === "src/backend/runs/queries/run-detail/gate-park.ts") {
    const uses = content.match(/\bcommandAudits\b/gu) ?? [];
    return uses.length !== 1 || !content.includes("readStoredParkedWriteChecks(deps, authority, repositories?.commandAudits)")
      ? `${path} may only hand its command audits to the stored parked-write check read` : undefined;
  }
  const expected = settingsAuditReaders.get(path);
  if (expected === undefined) {
    return content.includes("commandAudits") ? `${path} reaches commandAudits outside the command kernel` : undefined;
  }
  const auditUses = content.match(/\bcommandAudits\.[A-Za-z]+/gu) ?? [];
  return auditUses.length !== expected || auditUses.some(use => use !== settingsReadName(path))
    ? `${path} may only authenticate settings through exactly ${String(expected)} commandAudits.findByCommand reads` : undefined;
}

export function commandAuthorityViolations(path: string, raw: string, commandSources: ReturnType<typeof readCommandScopeSources>): string[] {
  const violations: string[] = [];
  if (path !== KERNEL_PATH && path !== WORKER_COMMANDS_PATH && path !== "src/backend/storage/sqlite/command-record-row.ts"
    && /\bwithCanonicalRunCommandScope\b/u.test(raw)) violations.push(`${path} references private synchronous run command custody outside the kernel`);
  if (allowed.has(path)) return violations;
  let content = RECEIPT_QUERIES.includes(path) ? raw : withoutCommandAuditReads(raw, path, commandSources);
  for (const [call, count] of Object.entries(storageAuthorityReads.get(path) ?? movedAuthorityCalls.get(path) ?? {})) {
    if (content.split(call).length - 1 !== count) violations.push(`${path} changed its command authority calls to ${call}`);
    content = content.replaceAll(call, "");
  }
  const auditViolation = auditReadViolation(path, content, commandSources);
  if (auditViolation !== undefined) violations.push(auditViolation);
  for (const token of tokens) {
    if (content.includes(token)) violations.push(`${path} reaches ${token} outside the command kernel`);
  }
  return violations;
}
