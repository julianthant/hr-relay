import type { ActionConfirmWireSchema } from "../../../models/dashboard/actions.js";
import { RunDecisionWireSchema, type DecisionAnswerWire, type DecisionInputWire, type DecisionSend, type RunDecisionType, type RunDecisionWire } from "../../../models/dashboard/run-decision.js";
import { DECISION_CATALOG } from "./decision-catalog.js";
import type { z } from "zod";

export type ServedOption = Readonly<{
  id: string;
  send: DecisionSend;
  label?: string;
  hint?: string;
  input?: DecisionInputWire;
  confirm?: z.infer<typeof ActionConfirmWireSchema>;
}>;

type DecisionExtra = Readonly<{ title?: string; context?: string; answer?: DecisionAnswerWire; recommend?: string | null }
  & Pick<RunDecisionWire, "spreadsheetDifferences" | "earlierRun">>;

function decisionDetail({ context, earlierRun, spreadsheetDifferences }: DecisionExtra) {
  return {
    ...(context === undefined ? {} : { context }),
    ...(earlierRun === undefined ? {} : { earlierRun }),
    ...(spreadsheetDifferences === undefined ? {} : { spreadsheetDifferences }),
  };
}

export function projectDecision(type: RunDecisionType, served: readonly ServedOption[],
  extra: DecisionExtra = {}): RunDecisionWire {
  const declaration = DECISION_CATALOG[type];
  if (declaration.projected === false) throw new Error(`decision ${type} is catalog-only`);
  const ordered = declaration.gateArms ? served : declaration.options.flatMap(option => {
    const match = served.find(candidate => candidate.id === option.id);
    return match === undefined ? [] : [{ ...match, label: match.label ?? option.label, hint: match.hint ?? option.hint }];
  });
  if (!declaration.gateArms && ordered.length !== served.length) throw new Error(`decision ${type} served an undeclared option`);
  const candidates = extra.recommend === undefined ? declaration.recommended : extra.recommend === null ? [] : [extra.recommend, ...declaration.recommended];
  const recommended = declaration.gateArms ? ordered[0]?.id : candidates.find(id => ordered.some(option => option.id === id));
  return RunDecisionWireSchema.parse({
    type,
    title: extra.title ?? declaration.title,
    ...decisionDetail(extra),
    ...(declaration.choiceLabel === undefined ? {} : { choiceLabel: declaration.choiceLabel }),
    options: ordered.map(option => {
      if (option.label === undefined) throw new Error(`decision ${type} option ${option.id} has no label`);
      return {
        id: option.id, label: option.label, ...(option.hint === undefined ? {} : { hint: option.hint }), send: option.send,
        ...(option.id === recommended ? { recommended: true } : {}),
        ...(option.input === undefined ? {} : { input: option.input }),
        ...(option.confirm === undefined ? {} : { confirm: option.confirm }),
      };
    }),
    ...(extra.answer === undefined ? {} : { answer: extra.answer }),
  });
}

export function rowActionOption(id: string, command: string, actions: readonly Readonly<{ kind: string; key: string; label: string; command?: string; confirm?: z.infer<typeof ActionConfirmWireSchema> }>[] | undefined): ServedOption[] {
  const action = actions?.find(candidate => candidate.kind === "command" && candidate.command === command);
  return action === undefined ? [] : [{ id, send: { via: "row-action", actionKey: action.key }, label: action.label, ...(action.confirm === undefined ? {} : { confirm: action.confirm }) }];
}
