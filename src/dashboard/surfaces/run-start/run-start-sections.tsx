import type { ComponentProps, Dispatch, SetStateAction } from "react";
import type { TypedInputSurface } from "../../../models/workflow/ingress.js";
import type { StartPlanResponse } from "../../client/commands/start-commands.js";
import { FailureNotice } from "../../ds/primitives/failure-notice.js";
import { RunList, RunListRow } from "../../ds/primitives/run-list.js";
import { Banner, Button, DialogBody, KeyValueList, MetaLine, Switch } from "../../ds/ui.js";
import { SYSTEM_NAME } from "../shared/status/system-chip-model.js";
import type { RunCheckRow, useRunChecks } from "./run-checks-model.js";
import { RunChecksStage } from "./run-checks.js";
import type { shownRepeatWarning, RunStartStage } from "./run-dialog-model.js";
import * as launchDraft from "./run-launch-draft-model.js";
import { RunChoice, RunOptionsLayout } from "./run-launch-layout.js";
import { RunStartInput } from "./run-start-input.js";
import { typedDateControls, typedInputMode, usDateText } from "./run-start-model.js";
import { pdfRunSelectValue, pdfRunSwitchValue } from "./run-start-pdfs.js";
import type { runStartGates } from "./run-start-request-model.js";
import { RunStartSteps } from "./run-start-steps.js";
import type { RunStartWorkflow } from "./run-start.js";

export function RunStartSections({
  input, stepsView, currentStage, isRerun, workflows, steps, customizeSteps, setCustomizeSteps, defaultStepKeys,
  priority, browserMode, supportsDryRun, dryRunDescription, dryRun, launchFields, checks, fixCheck, typedDeclaration,
  sourceError, recoveryError, readback, error, replay, onLastStage, warning, plan, expiredPlan, omissionMismatch,
  sentOmittedSteps, planOmittedSteps,
}: {
  input: Omit<ComponentProps<typeof RunStartInput>, "referencesOnly">;
  stepsView: Omit<ComponentProps<typeof RunStartSteps>, "workflow" | "isRerun" | "sending" | "stepLabel" | "update">;
  currentStage: RunStartStage;
  isRerun: boolean;
  workflows: readonly RunStartWorkflow[];
  steps: RunStartWorkflow["steps"];
  customizeSteps: boolean;
  setCustomizeSteps: Dispatch<SetStateAction<boolean>>;
  defaultStepKeys: readonly string[];
  priority: ComponentProps<typeof RunOptionsLayout>["priority"];
  browserMode: ComponentProps<typeof RunOptionsLayout>["browserMode"];
  supportsDryRun: boolean;
  dryRunDescription: string;
  dryRun: boolean;
  launchFields: ReturnType<typeof runStartGates>["launchFields"];
  checks: ReturnType<typeof useRunChecks>;
  fixCheck: (item: RunCheckRow) => void;
  typedDeclaration: TypedInputSurface | undefined;
  sourceError: string | null;
  recoveryError: string | null;
  readback: boolean;
  error: string | null;
  replay: () => void;
  onLastStage: boolean;
  warning: NonNullable<ReturnType<typeof shownRepeatWarning>> | null;
  plan: StartPlanResponse | null;
  expiredPlan: boolean;
  omissionMismatch: boolean;
  sentOmittedSteps: readonly string[];
  planOmittedSteps: readonly string[];
}) {
  const { workflow, workflowId, pdfSurface, pdfInput, draft, typedValues, busy, sending, recovery, update, spreadsheets } = input;
  const { snapshot, selectedStepKeys } = stepsView;
  const { referenceSelections } = draft;
  const { library, requiredTypes } = spreadsheets;
  const filedBySource = snapshot?.transactions.filter(entry => entry.filedBySource) ?? [];
  const stepLabel = (key: string): string => {
    const step = steps.find((candidate) => candidate.key === key);
    if (step === undefined) throw new Error(`the Steps screen named step "${key}", which this workflow does not declare`);
    return step.label;
  };
  const stepsShown = currentStage === "Steps" && (isRerun ? snapshot !== null : customizeSteps);

  const changeCustomizeSteps = (next: boolean) => {
    setCustomizeSteps(next);
    update(current => ({ ...(next ? current : launchDraft.leaveCustomization(current, workflow)),
      stepSelection: { workflowId, keys: defaultStepKeys } }));
  };

  /** What a workflow's last stage still shows before Start: its chosen references and typed dates. */
  const lastStageFacts = [
    ...(draft.interruptedRerun || typedDeclaration === undefined ? [] : typedDateControls(typedDeclaration, typedInputMode(typedDeclaration, typedValues)?.value ?? "").flatMap(control => {
      const date = typeof typedValues[control.field] === "string" ? usDateText(String(typedValues[control.field]).trim()) : undefined;
      return date === undefined ? [] : [{ key: control.label, value: date }];
    })),
    ...(pdfSurface === undefined ? [] : requiredTypes).flatMap(typeId => {
      const selection = referenceSelections[typeId];
      const chosen = library.catalog.find(entry => entry.libraryId === selection?.libraryId);
      if (selection === undefined || chosen === undefined) return [];
      const version = chosen.state.versions.find(entry => entry.id === selection.versionId)?.name;
      return [{ key: "Reference spreadsheet", value: version ? `${chosen.name} \u00b7 ${version}` : chosen.name }];
    }),
    ...launchFields.flatMap(field => { if (field.kind === "boolean") return []; const option = field.options.find(candidate => candidate.value === pdfInput.picks[field.field]); return option === undefined ? [] : [{ key: field.label, value: option.label }]; }),
  ];
  return (
    <DialogBody key={currentStage} className="launch-content @container">
      {isRerun && snapshot === null && sourceError === null && <p role="status">Loading source…</p>}
      {sourceError !== null && <FailureNotice sentence={sourceError} />}
      {recoveryError !== null && <FailureNotice sentence={recoveryError} />}
      {/* While the Start is in flight its outcome is not unknown yet; only a settled, unresolved command needs readback. */}
      {recovery !== null && !readback && !busy && (
        <Banner tone="warning" title="A previous submission needs readback">
          <MetaLine items={[workflows.find(candidate => candidate.workflowId === recovery.target.workflowId)?.label ?? "An earlier start"]} />
          <Button disabled={busy} onClick={replay}>Replay exact submission</Button>
        </Banner>
      )}
      {error !== null && (
        <FailureNotice sentence={error} />
      )}

      <div className="launch-sections">
        {(!isRerun && currentStage === "Input" || isRerun && stepsShown && Object.keys(referenceSelections).length > 0) && (
          <RunStartInput {...input} referencesOnly={isRerun} />
        )}

        {onLastStage && warning !== null && (
          <section aria-label="Repeat transaction warning" className="launch-section">
            <Banner tone="warning" title="These transactions were already submitted">
              Running them again may create duplicates.
            </Banner>
            <RunList label="Already submitted">{warning.rerun.warnings.map((entry) => {
              const step = snapshot?.steps.find((candidate) => candidate.nodes.some((node) => node.nodeId === entry.nodeId));
              if (step === undefined) throw new Error("RERUN_WARNING_STEP_UNAVAILABLE");
              return <RunListRow key={`${entry.nodeId}:${entry.writeIntentId}`} title={stepLabel(step.key)}><span className="text-[13px] text-ui-secondary">{SYSTEM_NAME[entry.system]}</span></RunListRow>;
            })}</RunList>
          </section>
        )}

        {/* The source's own receipts show before Start, whether or not their step runs again; the repeat warning replaces them once Start asks for consent. */}
        {onLastStage && isRerun && warning === null && filedBySource.length > 0 && (
          <section aria-label="Already submitted by this run" className="launch-section">
            <RunList title="Already submitted" description="The earlier run filed these." label="Already submitted by this run">{filedBySource.map((entry) => (
              <RunListRow key={`${entry.nodeId}:${entry.writeIntentId}`} title={stepLabel(entry.stepKey)}>
                <span className="text-[13px] text-ui-secondary">{selectedStepKeys.includes(entry.stepKey) ? "Runs again" : "Not run again"}</span>
              </RunListRow>))}</RunList>
          </section>
        )}

        {currentStage === "Start" && (
          <RunOptionsLayout locked={sending} priority={priority} onPriorityChange={next => update(current => launchDraft.changePriority(current, next))} browserMode={browserMode} onBrowserModeChange={next => update(current => launchDraft.changeBrowserMode(current, next))}
            flags={<>
              {!isRerun && <RunListRow title="Customize steps" description="Choose optional steps."><Switch hideLabel disabled={sending} label="Customize steps" checked={customizeSteps} onCheckedChange={next => changeCustomizeSteps(next === true)} className="!min-h-0 !w-auto !py-0" /></RunListRow>}
              {!isRerun && supportsDryRun && <RunListRow title="Dry run" description={dryRunDescription}><Switch hideLabel disabled={sending} label="Dry run" checked={dryRun} onCheckedChange={next => update(current => launchDraft.changeDryRun(current, next === true))} className="!min-h-0 !w-auto !py-0" /></RunListRow>}
              {launchFields.map(field => field.kind === "boolean"
                ? <RunListRow key={field.field} title={field.label} {...(field.description === undefined ? {} : { description: field.description })}><Switch hideLabel disabled={sending} label={field.label} checked={pdfRunSwitchValue(field, pdfInput.picks)} onCheckedChange={next => pdfInput.pick(field.field, next === true)} className="!min-h-0 !w-auto !py-0" /></RunListRow>
                : <RunListRow key={field.field} title={field.label}><RunChoice locked={sending} label={field.label} value={pdfRunSelectValue(field, pdfInput.picks)} onChange={value => pdfInput.pick(field.field, value)} options={field.options} /></RunListRow>)}
            </>} />
        )}

        {stepsShown && workflow !== undefined && (
          <RunStartSteps {...stepsView} workflow={workflow} isRerun={isRerun} sending={sending} stepLabel={stepLabel} update={update} />
        )}

        {currentStage === "Start" && <RunChecksStage checks={checks.state} onFix={fixCheck} onRecheck={checks.recheck} />}

        {onLastStage && lastStageFacts.length > 0 && <KeyValueList items={lastStageFacts} />}

        {onLastStage && plan !== null && (
          <section id="run-start-plan" aria-label="Plan" className="flex flex-col gap-[var(--ds-space-cozy)]">
            {expiredPlan && <p className="text-body text-ui-secondary">The plan expired and was rebuilt. Review it again.</p>}
            {omissionMismatch && (
              <FailureNotice sentence={`You omitted ${sentOmittedSteps.length === 0 ? "no steps" : sentOmittedSteps.join(", ")}, but the plan omits ${planOmittedSteps.length === 0 ? "no steps" : planOmittedSteps.join(", ")}.`} />
            )}
          </section>
        )}
      </div>
    </DialogBody>
  );
}
