import { Component, useMemo, useState, type MouseEvent, type ReactNode } from 'react';
import { ArrowLeft, ArrowRight, ExternalLink } from 'lucide-react';
import { Breadcrumb, BreadcrumbItem, BreadcrumbLink, BreadcrumbList, BreadcrumbPage, BreadcrumbSeparator } from '../../../ds/primitives/breadcrumb.js';
import { IconButton, PageHeading, Skeleton, Tooltip } from '../../../ds/ui.js';
import { dsIcon, dsRadius } from '../../../ds/theme/tokens.js';
import { LoadingRegion, SkeletonText } from '../../shared/loading/loading.js';
import type { EditableWorkbook } from '../../../../rules/spreadsheets/workbook-io.js';
import { useDashboardReadOnlyReason } from '../../../state/client-context-model.js';
import type { SpreadsheetDraft } from '../../../state/spreadsheet-draft.js';
import { MappingGrid } from './sheets-v2-grid.js';
import { sameHeaderWorksheets, spreadsheetHeaderDiagnostics } from '../../../../rules/spreadsheets/column-mapping.js';
import { cellText } from '../../../../rules/spreadsheets/cell-text.js';
import { stamp, type Field, type Sheet } from './sheets-v2-model.js';
import { datasetOf, mappingOf, matchedCount, type Mapping } from './sheets-v2-dataset-model.js';
import { TOOLBAR_ROW, TOOLBAR_SEARCH, TOOLBAR_TRACKS } from './sheets-v2-menu.js';
import { PinButton, SheetChips, SheetMenu, SyncStatus, type MenuAction } from './sheets-v2-ui.js';

type SheetDetailProps = {
  sheet: Sheet; onBack: () => void; onMenu?: (action: MenuAction) => void; children: ReactNode;
  focusRef: (element: HTMLElement | null) => void; mappingReadOnly: boolean; notice?: ReactNode;
};

type MappingFocus = { trigger: Element; active: Element };

function focusedMappingPicker(detail: HTMLElement): MappingFocus | null {
  const owner = detail.ownerDocument;
  const active = owner.activeElement;
  if (!active || !owner.hasFocus() || owner.documentElement.dataset.hubInput === 'pointer') return null;
  const popupId = active.closest<HTMLElement>('[data-mapping-popup]')?.dataset.mappingPopup;
  const trigger = [...detail.querySelectorAll<HTMLButtonElement>('button[data-mapping-field]')]
    .find(button => button === active || button.dataset.mappingField === popupId);
  return trigger ? { trigger, active } : null;
}

export function LibraryLink({ name, onClick, disabled }: {
  name: string; onClick: (event: MouseEvent<HTMLButtonElement>) => void; disabled?: boolean;
}) {
  return <Breadcrumb className="mb-3 flex min-w-0 items-center gap-2" onKeyDown={event => {
    if (event.key === 'Enter' && event.repeat) event.preventDefault();
  }}>
    <div className="-ml-1.5 flex shrink-0 items-center">
      <IconButton size="sm" label="Back" icon={<ArrowLeft aria-hidden className={dsIcon.md} />} disabled={disabled} onClick={onClick} />
      <IconButton size="sm" label="Forward" icon={<ArrowRight aria-hidden className={dsIcon.md} />} disabled />
    </div>
    <BreadcrumbList className="flex-nowrap font-normal">
      <BreadcrumbItem className="shrink-0">
        <BreadcrumbLink asChild>
          <button type="button" className="bg-transparent p-0 disabled:pointer-events-none disabled:opacity-45" disabled={disabled} onClick={onClick}>Spreadsheets</button>
        </BreadcrumbLink>
      </BreadcrumbItem>
      <BreadcrumbSeparator className="shrink-0" />
      <BreadcrumbItem>
        <Tooltip content={name} whenCut>
          <BreadcrumbPage role="group" aria-label={name} className="truncate">{name}</BreadcrumbPage>
        </Tooltip>
      </BreadcrumbItem>
    </BreadcrumbList>
  </Breadcrumb>;
}

export class SheetDetail extends Component<SheetDetailProps, object> {
  private detail: HTMLDivElement | null = null;

  private bindDetail = (element: HTMLDivElement | null) => {
    this.detail = element;
    this.props.focusRef(element);
  };

  override getSnapshotBeforeUpdate(previous: SheetDetailProps) {
    if (previous.mappingReadOnly || !this.props.mappingReadOnly || !this.detail) return null;
    return focusedMappingPicker(this.detail);
  }

  override componentDidUpdate(_previous: SheetDetailProps, _state: object, picker: MappingFocus | null) {
    if (!picker || picker.trigger.isConnected || picker.active.isConnected || !this.detail) return;
    const { activeElement, body } = this.detail.ownerDocument;
    if (activeElement && activeElement !== body) return;
    const reload = this.detail.querySelector<HTMLElement>('[data-column-save] button:enabled:not([aria-disabled="true"])');
    const preview = this.detail.querySelector<HTMLElement>('[aria-label="Worksheet cells"][tabindex="0"]');
    (reload ?? preview)?.focus({ preventScroll: true });
  }

  override render() {
    const { sheet, onBack, onMenu, children, notice } = this.props;
    const metadata = notice ?? <>
      {(sheet.workflow || sheet.tags.length > 0) && <><SheetChips sheet={sheet} /><span aria-hidden>·</span></>}
      {sheet.sharePoint && onMenu
        ? <a href={sheet.sharePoint} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 hover:underline">SharePoint<ExternalLink aria-hidden className={dsIcon.sm} /></a>
        : <span>{sheet.sharePoint ? 'SharePoint' : sheet.run ? 'Run output' : 'Imported'}</span>}
      <span aria-hidden>·</span><span className="truncate">Updated {stamp(sheet.updatedAt)}</span>
    </>;
    return <div ref={this.bindDetail} role="group" aria-label={sheet.name} data-sheet={sheet.id} className="min-w-0">
      <LibraryLink name={sheet.name} onClick={onBack} />
      <PageHeading className="mb-[var(--ds-space-page-heading-content)]" title={sheet.name} description={
        <span className="flex min-h-6 min-w-0 items-center gap-1.5 whitespace-nowrap">
          {sheet.sync && <>
            <span className="inline-flex shrink-0 has-[[data-sync=failed]]:ps-[var(--ds-space-tight)] has-[[data-sync=failed]]:leading-[var(--ds-lh-body-caption)]">
              <SyncStatus sheet={sheet} />
            </span>
            <span aria-hidden>·</span>
          </>}
          {metadata}
        </span>}
        actions={onMenu && <><PinButton sheet={sheet} onClick={() => onMenu('pin')} /><SheetMenu sheet={sheet} label={sheet.name} onAction={onMenu} /></>} />
      {children}
    </div>;
  }
}

function copyControl(document: EditableWorkbook, worksheetId: string, onCopy: (worksheet: string) => void, draft: SpreadsheetDraft | undefined) {
  return { count: sameHeaderWorksheets(document, worksheetId).length, busy: draft !== undefined && draft.phase !== 'saved', onCopy: () => onCopy(worksheetId) };
}

const uneditableReason = ({ hasFormulas, unsupportedMetadata }: EditableWorkbook) =>
  hasFormulas || unsupportedMetadata ? 'This spreadsheet contains formulas or formatting Relay cannot edit.' : undefined;

export function WorkbookGrid({ document, fields, onMap, onCopy, readOnly, repair, previewOnly, mappingUnavailable, draft }: {
  document: EditableWorkbook; fields: readonly Field[]; onMap: (worksheet: string, patch: Mapping) => void; onCopy: (worksheet: string) => void;
  readOnly?: boolean; repair?: { missing: ReadonlySet<string>; onRepair: (worksheet: string) => void }; previewOnly?: boolean;
  mappingUnavailable?: { reason: string; catalogReadFailed?: boolean }; draft?: SpreadsheetDraft;
}) {
  const [tab, setTab] = useState(document.sheets[0].id);
  const worksheet = document.sheets.find(item => item.id === tab) ?? document.sheets[0];
  const { opened, intent } = draft ?? {};
  const preview = useMemo(() => datasetOf(worksheet), [worksheet]);
  const dataset = useMemo(() => ({ ...preview, layout: { sheet: worksheet, authority: { opened, intent } } }), [preview, worksheet, opened, intent]);
  const headerReview = useMemo(() => {
    const diagnostics = spreadsheetHeaderDiagnostics(worksheet);
    const original = worksheet.rows[(worksheet.headerRow ?? 1) - 1].cells.map(cellText);
    if (diagnostics.kind === 'invalid-header') return {
      original, invalid: diagnostics.reason === 'blank-header' ? 'Invalid header row. All header cells are blank.' : 'Invalid header row.',
    };
    const competing = new Map(diagnostics.ambiguities
      .filter(({ column }) => (worksheet.columnBindings?.[column]?.fieldId ?? null) === null)
      .map(({ column }) => [column, 'Several matches'] as const));
    return { original, competing };
  }, [worksheet]);
  const mapping = mappingOf(worksheet, fields);
  const canMap = !readOnly && intent?.worksheetId === undefined;
  const needsRepair = canMap && repair?.missing.has(worksheet.id);
  const catalogReadFailed = mappingUnavailable?.catalogReadFailed;
  const notice = previewOnly ? { readOnly: true, reason: uneditableReason(document) } : needsRepair && !catalogReadFailed
    ? { repair: () => repair?.onRepair(worksheet.id) }
    : mappingUnavailable && { reason: mappingUnavailable.reason, keepFields: true };
  return <MappingGrid draft={draft} notice={notice} headerReview={headerReview} key={worksheet.id}
    fields={fields} dataset={dataset} mapping={mapping}
    onMap={canMap ? patch => onMap(worksheet.id, patch) : undefined}
    copy={readOnly || catalogReadFailed ? undefined : copyControl(document, worksheet.id, onCopy, draft)}
    worksheets={{ items: document.sheets.map(item => ({ name: item.name, matched: matchedCount(fields, item === worksheet ? mapping : mappingOf(item, fields)) })), current: worksheet.name,
      onSelect: name => setTab(document.sheets.find(item => item.name === name)!.id) }} />;
}

export function SheetDetailGrid({ draft, ...grid }: { draft: SpreadsheetDraft } & Omit<Parameters<typeof WorkbookGrid>[0], 'document' | 'draft'>) {
  const readOnlyDashboard = useDashboardReadOnlyReason() !== undefined;
  return <WorkbookGrid {...grid} document={draft.document} draft={draft} previewOnly={readOnlyDashboard || uneditableReason(draft.document) !== undefined} />;
}

export function SheetDetailGridSkeleton({ name }: { name: string }) {
  const readOnly = useDashboardReadOnlyReason() !== undefined;
  return <LoadingRegion label={`Opening ${name}`}><div aria-hidden>
    <div className="@container mb-3"><div className={`${TOOLBAR_ROW} ${TOOLBAR_TRACKS[readOnly ? 'readOnly' : 'panel'][1]}`}>
      <Skeleton className={`h-8 rounded-full ${TOOLBAR_SEARCH}`} /><Skeleton className={`h-8 ${dsRadius.lg}`} />{readOnly && <Skeleton className={`h-8 w-32 ${dsRadius.lg}`} />}
    </div></div>
    <div className={readOnly ? undefined : 'grid grid-cols-[minmax(0,1fr)_304px] items-start gap-3'}>
      <div className="h-[min(70vh,640px)] overflow-hidden sv2-card border border-ui-stroke">
        <div className="px-2.5 py-1.5 ds-text-meta"><SkeletonText className="w-2/5" /></div>
        {Array.from({ length: 16 }, (_, row) => <div key={row} className="border-t border-ui-stroke px-2.5 py-1 ds-text-body"><SkeletonText className={row % 2 ? "w-3/5" : "w-4/5"} /></div>)}
      </div>
      {!readOnly && <div className="grid gap-2 sv2-card border border-ui-stroke p-2">
        {Array.from({ length: 8 }, (_, row) => <div key={row} className="flex min-h-6 items-center justify-between px-2 ds-text-ui"><SkeletonText className="w-24" /><SkeletonText className="w-16" /></div>)}</div>}
    </div>
  </div></LoadingRegion>;
}
