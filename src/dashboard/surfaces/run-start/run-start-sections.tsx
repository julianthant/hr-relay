import type { ComponentProps } from "react";
import { FailureNotice } from "../../ds/primitives/failure-notice.js";
import { RunList, RunListRow } from "../../ds/primitives/run-list.js";
import { Banner, Button, DialogBody, KeyValueList, MetaLine } from "../../ds/ui.js";
import { SYSTEM_NAME } from "../shared/status/system-chip-model.js";
import type { RunCheckRow } from "./run-checks-model.js";
import { RunChecksStage } from "./run-checks.js";
import type { RunDialogView } from "./run-dialog-view.js";
import * as launchDraft from "./run-launch-draft-model.js";
import * as launchOptions from "./run-launch-draft-options.js";
import { RetryNotice, RunChoice, RunOptionsLayout, RunSwitchRow } from "./run-launch-layout.js";
import { RunStartInput } from "./run-start-input.js";
import { workflowById } from "./run-start-model.js";
import { typedDateControls, typedInputMode, usDateText } from "./run-start-typed-draft.js";
import { pdfRunSelectValue, pdfRunSwitchValue } from "./run-start-pdfs.js";
import { RunStartSteps } from "./run-start-steps.js";

type SectionActions = {
  update: ComponentProps<typeof RunStartInput>["update"];
  setCustomizeSteps: (next: boolean) => void;
  fixCheck: (item: RunCheckRow) => void;
  recheck: (() => void) | null;
  retrySource: (() => void) | null;
  replay: (() => void) | null;
  checkStart?: (() => void) | null;
  checkBlockedReason?: string | undefined;
};
type Fact = { key: string; value: string };

function typedDateFacts({ input: { draft, typedValues }, typedDeclaration }: RunDialogView): Fact[] {
  if (draft.interruptedRerun || typedDeclaration === undefined) return [];
  return typedDateControls(typedDeclaration, typedInputMode(typedDeclaration, typedValues)?.value ?? "").flatMap(control => {
    const date = typeof typedValues[control.field] === "string" ? usDateText(String(typedValues[control.field]).trim()) : undefined;
    return date === undefined ? [] : [{ key: control.label, value: date }];
  });
}

function referenceFacts({ input: { pdfSurface, draft: { referenceSelections }, spreadsheets: { library, requiredTypes } } }: RunDialogView): Fact[] {
  return (pdfSurface === undefined ? [] : requiredTypes).flatMap(typeId => {
    const selection = referenceSelections[typeId];
    const chosen = library.catalog.find(entry => entry.libraryId === selection?.libraryId);
    if (selection === undefined || chosen === undefined) return [];
    return [{ key: "Reference spreadsheet", value: chosen.name }];
  });
}

function launchFieldFacts({ launchFields, input: { pdfInput } }: RunDialogView): Fact[] {
  return launchFields.flatMap(field => {
    if (field.kind === "boolean") return [];
    const option = field.options.find(candidate => candidate.value === pdfInput.picks[field.field]);
    return option === undefined ? [] : [{ key: field.label, value: option.label }];
  });
}

function stepLabelOf(steps: RunDialogView["steps"]) {
  return (key: string): string => {
    const step = steps.find((candidate) => candidate.key === key);
    if (step === undefined) throw new Error(`the Steps screen named step "${key}", which this workflow does not declare`);
    return step.label;
  };
}

function RecoveryNotice({ view, actions }: { view: RunDialogView; actions: SectionActions }) {
  const { readback, workflows, checkOnly, checkingStart, input: { busy, recovery } } = view;
  if (recovery === null || readback || (busy && !checkingStart)) return null;
  const action = checkOnly ? actions.checkStart : actions.replay;
  const checkMessage = actions.checkBlockedReason ?? (checkingStart
    ? "Checking the original Rehire start…" : "Check for the original Rehire run. Starting again is locked.");
  return <Banner tone="warning" title="A previous submission needs readback">
    <MetaLine items={[workflowById(workflows, recovery.target.workflowId)?.label ?? "An earlier start"]} />
    {checkOnly
      ? <p className="text-body" role="status">{checkMessage}</p>
      : action === null && <p className="text-body">The saved submission cannot be sent with current launch access or support.</p>}
    <Button disabled={busy || action == null} onClick={action ?? undefined}>{checkOnly ? "Check result" : "Replay exact submission"}</Button>
  </Banner>;
}

function SourceNotices({ view, actions }: { view: RunDialogView; actions: SectionActions }) {
  const { isRerun, stepsView: { snapshot }, sourceError, recoveryError, error } = view;
  const { retrySource } = actions;
  return <>
    {isRerun && snapshot === null && sourceError === null && <p role="status">Loading source…</p>}
    {sourceError !== null && <RetryNotice sentence={sourceError} onRetry={retrySource ?? undefined} />}
    {recoveryError !== null && <FailureNotice sentence={recoveryError} />}
    <RecoveryNotice view={view} actions={actions} />
    {error !== null && <FailureNotice sentence={error} />}
  </>;
}

function RepeatWarning({ view, stepLabel }: { view: RunDialogView; stepLabel: (key: string) => string }) {
  const { warning, dryRun, stepsView: { snapshot } } = view;
  if (warning === null) return null;
  return <section aria-label="Repeat transaction warning" className="launch-section">
    <Banner tone="warning" title="These transactions were already submitted">
      {dryRun ? "This dry run previews transactions without submitting them." : "Running them again may create duplicates."}
    </Banner>
    <RunList label="Already submitted">{warning.rerun.warnings.map((entry) => {
      const step = snapshot?.steps.find((candidate) => candidate.nodes.some((node) => node.nodeId === entry.nodeId));
      if (step === undefined) throw new Error("RERUN_WARNING_STEP_UNAVAILABLE");
      return <RunListRow key={`${entry.nodeId}:${entry.writeIntentId}`} title={stepLabel(step.key)}><span className="text-[13px] text-ui-secondary">{SYSTEM_NAME[entry.system]}</span></RunListRow>;
    })}</RunList>
  </section>;
}

function FiledBySource({ view, stepLabel }: { view: RunDialogView; stepLabel: (key: string) => string }) {
  const { stepsView: { snapshot, selectedStepKeys } } = view;
  const filedBySource = snapshot?.transactions.filter(entry => entry.filedBySource) ?? [];
  if (filedBySource.length === 0) return null;
  return <section aria-label="Already submitted by this run" className="launch-section">
    <RunList title="Already submitted" description="The earlier run filed these." label="Already submitted by this run">{filedBySource.map((entry) => (
      <RunListRow key={`${entry.nodeId}:${entry.writeIntentId}`} title={stepLabel(entry.stepKey)}>
        <span className="text-[13px] text-ui-secondary">{selectedStepKeys.includes(entry.stepKey) ? "Runs again" : "Not run again"}</span>
      </RunListRow>))}</RunList>
  </section>;
}

function LaunchFieldRow({ field, view }: { field: RunDialogView["launchFields"][number]; view: RunDialogView }) {
  const { input: { pdfInput, sending } } = view;
  if (field.kind === "boolean") {
    return <RunSwitchRow label={field.label} description={field.description} locked={sending} checked={pdfRunSwitchValue(field, pdfInput.picks)} onChange={next => pdfInput.pick(field.field, next)} />;
  }
  return <RunListRow title={field.label}>
    <RunChoice locked={sending} label={field.label} value={pdfRunSelectValue(field, pdfInput.picks)} onChange={value => pdfInput.pick(field.field, value)} options={field.options} />
  </RunListRow>;
}

function StartOptions({ view, actions }: { view: RunDialogView; actions: SectionActions }) {
  const { isRerun, customizeSteps, defaultStepKeys, priority, browserMode, supportsDryRun, dryRunDescription, dryRun, launchFields, input: { workflow, workflowId, sending } } = view;
  const dryRunLocked = view.stepsView.snapshot?.source.dryRun === true;
  const { update, setCustomizeSteps } = actions;
  const changeCustomizeSteps = (next: boolean) => {
    setCustomizeSteps(next);
    update(current => ({ ...(next ? current : launchDraft.leaveCustomization(current, workflow)),
      stepSelection: { workflowId, keys: defaultStepKeys } }));
  };
  return <RunOptionsLayout locked={sending} priority={priority} onPriorityChange={next => update(current => launchOptions.changePriority(current, next))}
    browserMode={browserMode} onBrowserModeChange={next => update(current => launchOptions.changeBrowserMode(current, next))}
    flags={<>
      {!isRerun && <RunSwitchRow label="Customize steps" description="Choose optional steps." locked={sending} checked={customizeSteps} onChange={changeCustomizeSteps} />}
      {(supportsDryRun || dryRun) && view.launchModes.state !== "unverified"
        && (!isRerun || workflow?.launchModes?.state === "preview-only" && !view.input.draft.interruptedRerun) && <RunSwitchRow label="Dry run"
          description={dryRunLocked ? "The earlier run was a dry run." : supportsDryRun ? dryRunDescription : "Dry run is no longer available. Turn it off to choose a live run."}
          locked={sending || dryRunLocked} checked={dryRun}
          onChange={next => update(current => launchOptions.changeDryRun(current, next))} />}
      {launchFields.map(field => <LaunchFieldRow key={field.field} field={field} view={view} />)}
    </>} />;
}

function omittedText(steps: readonly string[]): string {
  return steps.length === 0 ? "no steps" : steps.join(", ");
}

function PlanSection({ view }: { view: RunDialogView }) {
  const { expiredPlan, omissionMismatch, sentOmittedSteps, planOmittedSteps } = view;
  return <section id="run-start-plan" aria-label="Plan" className="flex flex-col gap-[var(--ds-space-cozy)]">
    {expiredPlan && <p className="text-body text-ui-secondary">The plan expired and was rebuilt. Review it again.</p>}
    {omissionMismatch && <FailureNotice sentence={`You omitted ${omittedText(sentOmittedSteps)}, but the plan omits ${omittedText(planOmittedSteps)}.`} />}
  </section>;
}

export function RunStartSections({ view, actions }: { view: RunDialogView; actions: SectionActions }) {
  const { input, stepsView, currentStage, isRerun, steps, checks, onLastStage, warning, plan, showInput, showSteps, showChecks } = view;
  const { update, fixCheck, recheck } = actions;
  const { workflow, sending } = input;
  const stepLabel = stepLabelOf(steps);
  const lastStageFacts = [...typedDateFacts(view), ...referenceFacts(view), ...launchFieldFacts(view)];
  return (
    <DialogBody key={currentStage} className="launch-content @container">
      <SourceNotices view={view} actions={actions} />
      <div className="launch-sections">
        {showInput && <RunStartInput view={input} referencesOnly={isRerun} update={update} />}
        {onLastStage && <RepeatWarning view={view} stepLabel={stepLabel} />}
        {onLastStage && isRerun && warning === null && <FiledBySource view={view} stepLabel={stepLabel} />}
        {currentStage === "Start" && <StartOptions view={view} actions={actions} />}
        {showSteps && workflow !== undefined && <RunStartSteps view={stepsView} workflow={workflow} isRerun={isRerun} sending={sending} stepLabel={stepLabel} update={update} />}
        {showChecks && <RunChecksStage checks={checks} preflightOnly={view.preflightOnly} onFix={fixCheck} onRecheck={recheck} />}
        {onLastStage && lastStageFacts.length > 0 && <KeyValueList items={lastStageFacts} />}
        {onLastStage && plan !== null && <PlanSection view={view} />}
      </div>
    </DialogBody>
  );
}
