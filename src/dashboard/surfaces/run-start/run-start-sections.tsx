import type { ComponentProps } from "react";
import { TriangleAlert } from "lucide-react";
import { FailureNotice, NoticeLine } from "../../ds/primitives/failure-notice.js";
import { RunList, RunListRow } from "../../ds/primitives/run-list.js";
import { Banner, Button, Tooltip, DialogBody, KeyValueList, Skeleton, Table, TBody, TD, TH, THead, TR } from "../../ds/ui.js";
import { SYSTEM_NAME } from "../../../models/dashboard/status-vocabulary.js";
import { LoadingRegion } from "../shared/loading/loading.js";
import type { RunCheckRow } from "./run-checks-model.js";
import { RunChecksStage } from "./run-checks.js";
import type { RunStartNoticeText } from "./run-start-launch-view.js";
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

function referenceFacts({ input: { pdfSurface, draft: { referenceSelections }, spreadsheets: { library, requiredTypes, rosterChoice } } }: RunDialogView): Fact[] {
  return (pdfSurface === undefined ? [] : requiredTypes).flatMap(typeId => {
    const selection = referenceSelections[typeId];
    const chosen = library.catalog.find(entry => entry.libraryId === selection?.libraryId);
    if (selection === undefined || chosen === undefined) return [];
    const names = rosterChoice ? chosen.worksheets.filter(sheet => selection.sheetIds.includes(sheet.id)).map(sheet => sheet.name) : [];
    return [{ key: "Reference spreadsheet", value: [chosen.name, ...names].join(" · ") }];
  });
}

function launchFieldFacts({ launchFields, input: { pdfInput } }: RunDialogView): Fact[] {
  return launchFields.flatMap(field => {
    if (field.kind === "boolean") return [];
    const option = field.options.find(candidate => candidate.value === pdfRunSelectValue(field, pdfInput.picks));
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

function LaunchFields({ view }: { view: RunDialogView }) {
  return view.launchFields.map(field => <LaunchFieldRow key={field.field} field={field} view={view} />);
}

function InputSection({ view, update }: { view: RunDialogView; update: SectionActions["update"] }) {
  return <>
    {!view.isRerun && view.input.spreadsheets.rosterChoice && <RunList label="Document options"><LaunchFields view={view} /></RunList>}
    <RunStartInput view={view.input} referencesOnly={view.isRerun} update={update} />
  </>;
}

function StartOptions({ view, actions }: { view: RunDialogView; actions: SectionActions }) {
  const { isRerun, customizeSteps, defaultStepKeys, priority, browserMode, supportsDryRun, dryRun, input: { workflow, workflowId, sending } } = view;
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
      {!isRerun && supportsDryRun && <RunSwitchRow label="Dry run" note={view.input.pdfSurface ? "No submission or saving" : "No submission"}
        locked={sending} checked={dryRun}
        onChange={next => update(current => launchOptions.changeDryRun(current, next))} />}
      {!view.input.spreadsheets.rosterChoice && <LaunchFields view={view} />}
    </>} />;
}

function omittedText(steps: readonly string[]): string {
  return steps.length === 0 ? "no steps" : steps.join(", ");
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

function PlanSection({ view }: { view: RunDialogView }) {
  const { expiredPlan, omissionMismatch, sentOmittedSteps, planOmittedSteps } = view;
  return <section id="run-start-plan" aria-label="Plan" className="flex flex-col gap-[var(--ds-space-cozy)]">
    {expiredPlan && <p className="text-body text-ui-secondary">The plan expired and was rebuilt. Review it again.</p>}
    {omissionMismatch && <FailureNotice form="row" sentence={`You omitted ${omittedText(sentOmittedSteps)}, but the plan omits ${omittedText(planOmittedSteps)}.`} />}
  </section>;
}

export function RunStartNotice({ view, notice, onGoToQueue }: {
  view: RunDialogView; notice: RunStartNoticeText | null; onGoToQueue: () => void;
}) {
  const { unanswered, error, planRefusal } = view;
  const { name, sentence, prefix, queue } = planRefusal ?? {};
  return <div className="flex min-h-[60px] shrink-0 flex-col gap-2 px-5 pt-3">
    {unanswered && <Banner form="row" title="The run may have started, check the Queue first" />}
    {error !== null && <FailureNotice form="row" sentence={error} />}
    {name !== undefined ? <NoticeLine live="alert" form="row" icon={<TriangleAlert className="text-ui-muted" />}
      title={<span className="flex gap-1 whitespace-nowrap">{prefix && `${sentence} `}<Tooltip content={name} variant="wrap" whenCut>
        <span role="group" aria-label={name} tabIndex={0} className="ds-focus truncate">{name}</span>
      </Tooltip>{!prefix && ` ${sentence}`}</span>}
      action={queue && <Button size="sm" variant="link" onClick={onGoToQueue}>Go to queue</Button>} />
      : planRefusal && <FailureNotice form="row" sentence={planRefusal.sentence} />}
    {notice !== null && <FailureNotice form="row" {...notice} />}
  </div>;
}

function confirmationFacts(view: RunDialogView) {
  if (!view.onLastStage) return null;
  const items = [...typedDateFacts(view), ...referenceFacts(view), ...launchFieldFacts(view)];
  return items.length > 0 && <KeyValueList items={items} />;
}

export function RunStartSections({ view, actions, reportRef }: { view: RunDialogView; actions: SectionActions; reportRef?: ComponentProps<typeof DialogBody>["ref"] }) {
  const { input, stepsView, currentStage, isRerun, steps, checks, onLastStage, warning, plan, showInput, showSteps, showChecks } = view;
  const { update, fixCheck, recheck } = actions;
  const { workflow, sending } = input;
  const stepLabel = stepLabelOf(steps);
  const facts = confirmationFacts(view);
  return (
    <DialogBody key={currentStage} ref={reportRef} className="launch-content @container">
      <SourceNotices view={view} actions={actions} />
      <div className="launch-sections">
        {showInput && <InputSection view={view} update={update} />}
        {onLastStage && <RepeatWarning view={view} stepLabel={stepLabel} />}
        {onLastStage && isRerun && warning === null && <FiledBySource view={view} stepLabel={stepLabel} />}
        {input.spreadsheets.rosterChoice && facts}
        {currentStage === "Start" && <StartOptions view={view} actions={actions} />}
        {showSteps && workflow !== undefined && <RunStartSteps view={stepsView} workflow={workflow} isRerun={isRerun} sending={sending} stepLabel={stepLabel} update={update} />}
        {showChecks && <RunChecksStage checks={checks} onFix={fixCheck} onRecheck={recheck} />}
        {!input.spreadsheets.rosterChoice && facts}
        {onLastStage && plan !== null && <PlanSection view={view} />}
        {onLastStage && <SkippedWorkbookRows view={view} />}
      </div>
    </DialogBody>
  );
}
