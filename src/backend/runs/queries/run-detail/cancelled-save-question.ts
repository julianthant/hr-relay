import type { RunDecisionWire } from "../../../../models/dashboard/run-decision.js";
import type { RunRecord } from "../../../../models/run/record.js";
import type { WriteIntentRecord } from "../../../../rules/write-safety/write-safety.js";
import { systemClock } from "../../../../rules/time/clock.js";
import { cancelledSave, pendingCancelledAnswer } from "../../../storage/sqlite/cancelled-save.js";
import { decisionAnswerer } from "../../decisions/decision-answer.js";
import type { RunDetailQueryDeps } from "../run-detail-types.js";

export function cancelledSaveQuestion(deps: RunDetailQueryDeps, run: RunRecord, intent: WriteIntentRecord, decision: RunDecisionWire): RunDecisionWire {
  const repositories = deps.canonical?.database?.authority;
  const auditFor = deps.cancelledAnswerAudit;
  if (repositories === undefined || auditFor === undefined || cancelledSave(repositories, run) === undefined) return decision;
  const now = (deps.clock ?? systemClock).now().toISOString();
  const pending = pendingCancelledAnswer({ repositories, auditFor }, run, intent, now);
  if (pending === undefined) return decision;
  const optionId = pending.command.type === "resolve-write-absent" ? "not-saved" : "saved";
  const option = decision.options.find(candidate => candidate.id === optionId);
  if (option === undefined) return decision;
  const answer = decisionAnswerer(repositories.commands, deps.operatorName ?? (() => undefined))(pending.command.commandId, option, pending.audit.completedAt);
  return { ...decision, answer };
}
