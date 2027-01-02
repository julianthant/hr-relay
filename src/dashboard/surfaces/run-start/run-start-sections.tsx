import type { ComponentProps } from "react";
import { FailureNotice } from "../../ds/primitives/failure-notice.js";
import { RunList, RunListRow } from "../../ds/primitives/run-list.js";
import { Banner, DialogBody, KeyValueList, Skeleton, Table, TBody, TD, TH, THead, TR } from "../../ds/ui.js";
import { SYSTEM_NAME } from "../../../models/dashboard/status-vocabulary.js";
import { LoadingRegion } from "../shared/loading/loading.js";
import type { RunCheckRow } from "./run-checks-model.js";
import { RunChecksStage } from "./run-checks.js";
import type { RunDialogView } from "./run-dialog-view.js";
import * as launchDraft from "./run-launch-draft-model.js";
import * as launchOptions from "./run-launch-draft-options.js";
import { RunChoice, RunOptionsLayout, RunSwitchRow } from "./run-launch-layout.js";
import { RunStartInput } from "./run-start-input.js";
import { workbookRowLookupText, workbookRowsRunCount } from "./run-workbook-rows-model.js";
import { typedDateControls, typedInputMode, usDateText } from "./run-start-typed-draft.js";
import { pdfRunSelectValue, pdfRunSwitchValue } from "./run-start-pdfs.js";
import { RunStartSteps } from "./run-start-steps.js";

type SectionActions = {
  update: ComponentProps<typeof RunStartInput>["update"];
  setCustomizeSteps: (next: boolean) => void;
  fixCheck: (item: RunCheckRow) => void;
  recheck: ((check?: string) => void) | null;
  retrySource: (() => void) | null;
};
type Fact = { key: string; value: string };

function typedDateFacts({ input: { draft, typedValues }, typedDeclaration }: RunDialogView): Fact[] {
  if (draft.interruptedRerun || typedDeclaration === undefined) return [];
  return typedDateControls(typedDeclaration, typedInputMode(typedDeclaration, typedValues)?.value ?? "").flatMap(control => {
    const date = typeof typedValues[control.field] === "string" ? usDateText(String(typedValues[control.field]).trim()) : undefined;
    return date === undefined ? [] : [{ key: control.label, value: date }];
  });
}

function referenceFacts({ input: { pdfSurface, inputRun, draft: { referenceSelections }, spreadsheets: { library, requiredTypes, worksheetSources } } }: RunDialogView): Fact[] {
  const worksheetInput = inputRun.state === "present" && inputRun.surface.worksheetInput !== undefined;
  return (pdfSurface === undefined && !worksheetInput ? [] : requiredTypes).flatMap(typeId => {
    const selection = referenceSelections[typeId];
    const chosen = library.catalog.find(entry => entry.libraryId === selection?.libraryId);
    if (selection === undefined || chosen === undefined) return [];
    const names = worksheetSources.filter(source => selection.sheetIds.includes(source.sheetId)).map(source => source.sheetName);
    return [{ key: "Reference spreadsheet", value: chosen.name }, ...(worksheetInput ? [{ key: "Worksheets", value: names.join(", ") }] : [])];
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

function SourceNotices({ view, actions }: { view: RunDialogView; actions: SectionActions }) {
  const { isRerun, stepsView: { snapshot }, sourceError } = view;
  const { retrySource } = actions;
  return <>
    {isRerun && snapshot === null && sourceError === null && <LoadingRegion label="Loading the earlier run" className="flex flex-col gap-3">
      {[0, 1, 2, 3].map(row => <Skeleton key={row} className="h-10" />)}
    </LoadingRegion>}
    {sourceError !== null && <FailureNotice empty sentence={sourceError} {...(retrySource === null ? {} : { action: { label: "Retry", onClick: retrySource } })} />}
  </>;
}

function LaunchHoldNotice({ view }: { view: RunDialogView }) {
  const { currentStage, isRerun, supportsDryRun, stepsView: { snapshot }, launchHold: hold } = view;
  const besideDryRun = currentStage === "Start" && !isRerun && supportsDryRun;
  if (currentStage === "Start" && !isRerun && !supportsDryRun && hold === undefined && view.input.workflow !== undefined) {
    return <Banner form="row" title="This workflow does not support dry runs." />;
  }
  if (hold === undefined || besideDryRun || (isRerun && snapshot === null)) return null;
  return <Banner form="row" title={hold.reason}>{hold.state === "preview-only" && hold.stopPoint}</Banner>;
}

function RepeatWarning({ view, stepLabel }: { view: RunDialogView; stepLabel: (key: string) => string }) {
  const { warning, stepsView: { snapshot } } = view;
  if (warning === null) return null;
  return <section aria-label="Repeat transaction warning" className="launch-section">
    <Banner form="row" tone="warning" title="Running these already submitted transactions again may create duplicates" />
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
    <RunList title="Already submitted" label="Already submitted by this run">{filedBySource.map((entry) => (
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
  const { isRerun, customizeSteps, defaultStepKeys, priority, browserMode, supportsDryRun, dryRun, launchFields, launchHold: hold, input: { workflow, workflowId, pdfSurface, sending } } = view;
  const dryRunNote = pdfSurface ? "No submission or saving" : "No submission";
  const { update, setCustomizeSteps } = actions;
  const changeCustomizeSteps = (next: boolean) => {
    setCustomizeSteps(next);
    update(current => ({ ...(next ? current : launchDraft.leaveCustomization(current, workflow)),
      stepSelection: { workflowId, keys: defaultStepKeys } }));
  };
  return <RunOptionsLayout locked={sending} priority={priority} onPriorityChange={next => update(current => launchOptions.changePriority(current, next))}
    browserMode={browserMode} onBrowserModeChange={next => update(current => launchOptions.changeBrowserMode(current, next))}
    flags={<>
      {!isRerun && <RunSwitchRow label="Customize steps" locked={sending} checked={customizeSteps} onChange={changeCustomizeSteps} />}
      {!isRerun && supportsDryRun && <RunSwitchRow label="Dry run" note={hold?.state === "preview-only" ? `${hold.reason}. ${hold.stopPoint}` : dryRunNote}
        locked={sending} checked={dryRun}
        onChange={next => update(current => launchOptions.changeDryRun(current, next))} />}
      {launchFields.map(field => <LaunchFieldRow key={field.field} field={field} view={view} />)}
    </>} />;
}

function SkippedWorkbookRows({ view }: { view: RunDialogView }) {
  const { savedRows: { workbookRows }, preview } = view.input;
  if (workbookRows.state !== "ready") return null;
  const rows = workbookRows.choices;
  const skipped = rows.length - workbookRowsRunCount(rows, preview);
  if (skipped === 0) return null;
  const skippedRows = rows.filter(choice => workbookRowLookupText(choice, preview).startsWith("Skipped:"));
  return <section aria-label="Skipped spreadsheet rows" className="launch-section">
    <p role="status">{`${skipped} skipped`}</p>
    <Table label="Skipped spreadsheet rows" on="panel" density="tight"><THead><TR><TH>Source row</TH><TH>Lookup key</TH></TR></THead><TBody>{skippedRows.map(choice => <TR key={JSON.stringify([choice.sheetId, choice.rowId])}>
      <TD>{choice.sourceLabel}</TD>
      <TD className="break-all">{workbookRowLookupText(choice, preview)}</TD></TR>)}</TBody></Table>
  </section>;
}

export function RunStartSections({ view, actions, reportRef }: { view: RunDialogView; actions: SectionActions; reportRef?: ComponentProps<typeof DialogBody>["ref"] }) {
  const { input, stepsView, currentStage, isRerun, steps, checks, onLastStage, warning, plan, showInput, showSteps, showChecks } = view;
  const { update, fixCheck, recheck } = actions;
  const { workflow, sending } = input;
  const stepLabel = stepLabelOf(steps);
  const lastStageFacts = [...typedDateFacts(view), ...referenceFacts(view), ...launchFieldFacts(view)];
  return (
    <DialogBody key={currentStage} ref={reportRef} className="launch-content @container">
      <SourceNotices view={view} actions={actions} />
      <LaunchHoldNotice view={view} />
      <section className="launch-sections" {...(onLastStage && plan !== null ? { id: "run-start-plan", "aria-label": "Plan" } : {})}>
        {showInput && <RunStartInput view={input} referencesOnly={isRerun} update={update} />}
        {onLastStage && <RepeatWarning view={view} stepLabel={stepLabel} />}
        {onLastStage && isRerun && warning === null && <FiledBySource view={view} stepLabel={stepLabel} />}
        {currentStage === "Start" && <StartOptions view={view} actions={actions} />}
        {showSteps && workflow !== undefined && <RunStartSteps view={stepsView} workflow={workflow} isRerun={isRerun} sending={sending} stepLabel={stepLabel} update={update} />}
        {showChecks && <RunChecksStage checks={checks} onFix={fixCheck} onRecheck={recheck} />}
        {onLastStage && lastStageFacts.length > 0 && <KeyValueList items={lastStageFacts} />}
        {onLastStage && <SkippedWorkbookRows view={view} />}
      </section>
    </DialogBody>
  );
}
