import { ExternalLink, Table2 } from 'lucide-react';
import type { ReactNode } from 'react';
import { BodySection, EmptyState, FailureNotice, Tooltip } from '../../../ds/ui.js';
import { dsIcon } from '../../../ds/theme/tokens.js';
import { LoadingRegion, SkeletonText } from '../../shared/loading/loading.js';
import type { SheetFold } from './sheets-v2-filter-model.js';
import { type Sheet, stamp } from './sheets-v2-model.js';
import { PinButton, SheetMenu, SyncStatus, TagMenu, TagsFit, V2Button, type MenuAction } from './sheets-v2-ui.js';

export interface RowActions {
  pending?: (sheet: Sheet) => ReactNode;
  open: (id: string) => void; menu: (id: string, action: MenuAction) => void; logs: (sheet: Sheet) => void;
  tags: (id: string, tags: readonly string[]) => void; bank: readonly string[]; readOnly?: boolean;
}

const COLS = 'grid items-center gap-x-4 grid-cols-[minmax(0,1.3fr)_minmax(0,1fr)_184px_64px]';
const LINK = 'inline-flex max-w-full items-center gap-1 hover:text-ui-primary hover:underline';
function SourceCell({ sheet, readOnly }: { sheet: Sheet; readOnly?: boolean }) {
  if (sheet.sharePoint) return <>
    {readOnly ? <span>SharePoint</span>
      : <a href={sheet.sharePoint} target="_blank" rel="noreferrer" className={`${LINK} sv2-row-title`} onClick={event => event.stopPropagation()}>
        <span className="truncate">SharePoint</span><ExternalLink aria-hidden className={`${dsIcon.sm} shrink-0`} />
      </a>}
    {sheet.sync && <div className="sv2-row-desc"><SyncStatus sheet={sheet} /></div>}
  </>;
  return <span>{sheet.run ? 'Run output' : 'Imported'}</span>;
}

export function SheetRow({ sheet, actions }: { sheet: Sheet; actions: RowActions }) {
  const stop = (event: { stopPropagation: () => void }) => event.stopPropagation();
  const pending = actions.pending?.(sheet);
  return <li data-sheet={sheet.id} tabIndex={0} aria-label={sheet.name} onClick={() => actions.open(sheet.id)}
    onKeyDown={event => {
      if (event.key === 'Enter' && event.target === event.currentTarget) {
        event.preventDefault();
        if (!event.repeat) actions.open(sheet.id);
      }
    }}
    className={`${COLS} sv2-row cursor-pointer ds-text-ui`}>
    <div className="min-w-0">
      <Tooltip content={sheet.name} whenCut variant="wrap"><div className="sv2-row-title truncate font-medium">{sheet.run
        ? <button type="button" className="max-w-full truncate bg-transparent p-0 text-left hover:underline" aria-label={`${sheet.name}, open run logs`}
          onClick={event => { stop(event); actions.logs(sheet); }}>{sheet.name}</button> : sheet.name}</div></Tooltip>
      <div className="sv2-row-desc truncate tabular-nums text-ui-muted"><span>Updated {stamp(sheet.updatedAt)}</span></div>
    </div>
    {pending ? <div onClick={stop}>{pending}</div>
      : <TagsFit sheet={sheet} after={!actions.readOnly && <TagMenu name={sheet.name} tags={sheet.tags} bank={actions.bank} onChange={tags => actions.tags(sheet.id, tags)} />} />}
    <div className="min-w-0 text-ui-muted"><SourceCell sheet={sheet} readOnly={actions.readOnly} /></div>
    {!actions.readOnly && <div className="flex justify-end" onClick={stop}>
      <PinButton sheet={sheet} onClick={() => actions.menu(sheet.id, 'pin')} />
      <SheetMenu sheet={sheet} label={sheet.name} onAction={action => actions.menu(sheet.id, action)} />
    </div>}
  </li>;
}

function SheetHeads() {
  return <div className={`${COLS} sv2-head text-ui-muted`}>{['Spreadsheet', 'Tags', 'Source'].map(head => <div key={head}>{head}</div>)}<div /></div>;
}

export function SheetTableSkeleton() {
  return <LoadingRegion label="Loading spreadsheets"><BodySection title={<SkeletonText className="w-36" />}>
    <div aria-hidden className="sv2-list"><SheetHeads />{Array.from({ length: 6 }, (_, row) => <div key={row} className={`${COLS} sv2-row`}>
      <div><div className="sv2-row-title"><SkeletonText className="w-44" /></div><div className="sv2-row-desc"><SkeletonText className="w-32" /></div></div>
      <SkeletonText className="w-20" /><SkeletonText className="w-16" /><div />
    </div>)}</div>
  </BodySection></LoadingRegion>;
}

export function SheetTable({ title, heading = title, sheets, actions, fold }: { title: string; heading?: string; sheets: readonly Sheet[]; actions: RowActions; fold?: SheetFold }) {
  const shown = fold && !fold.expanded ? sheets.slice(0, fold.limit) : sheets;
  const body = <>
    <div className="sv2-list">
      <SheetHeads />
      <ul aria-label={title}>{shown.map(sheet => <SheetRow key={sheet.id} sheet={sheet} actions={actions} />)}</ul>
    </div>
    {fold && sheets.length > fold.limit && <V2Button look="plain" className="mt-1" onClick={fold.onToggle}>{fold.expanded ? 'Show fewer' : `Show ${sheets.length - fold.limit} more`}</V2Button>}
  </>;
  return <BodySection title={heading}>{body}</BodySection>;
}

export function SheetCatalogStatus({ error, loading, empty, retry, importMenu }: {
  error: string; loading: boolean; empty: boolean; retry: () => void; importMenu?: ReactNode;
}) {
  if (error) return <FailureNotice empty className="min-h-[60vh]" sentence="Could not load spreadsheets" action={{ label: 'Retry', onClick: retry }} />;
  return empty && !loading ? <EmptyState className="min-h-[60vh]" icon={<Table2 aria-hidden />} title="No spreadsheets yet" action={importMenu} /> : null;
}
