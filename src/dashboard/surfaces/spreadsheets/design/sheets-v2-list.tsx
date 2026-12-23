import { ExternalLink } from 'lucide-react';
import type { ReactNode } from 'react';
import { BodySection, EmptyState, FailureNotice, Tooltip } from '../../../ds/ui.js';
import { dsIcon } from '../../../ds/theme/tokens.js';
import { LoadingRegion } from '../../shared/loading/loading.js';
import type { SheetFold } from './sheets-v2-filter-model.js';
import { type Sheet, stamp } from './sheets-v2-model.js';
import { PinButton, SheetMenu, SyncStatus, TagMenu, TagsFit, V2Button, type MenuAction } from './sheets-v2-ui.js';

export interface RowActions {
  open: (id: string) => void; menu: (id: string, action: MenuAction) => void; logs: (sheet: Sheet) => void;
  tags: (id: string, tags: readonly string[]) => void; bank: readonly string[]; readOnly?: boolean;
}

const COLS = 'grid items-center gap-x-4 grid-cols-[minmax(0,1.3fr)_minmax(0,1fr)_150px_64px]';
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
  return <li data-sheet={sheet.id} tabIndex={0} aria-label={sheet.name} onClick={() => actions.open(sheet.id)}
    onKeyDown={event => {
      if (event.key === 'Enter' && event.target === event.currentTarget) {
        event.preventDefault();
        if (!event.repeat) actions.open(sheet.id);
      }
    }}
    className={`${COLS} sv2-row cursor-pointer border-t border-ui-stroke ds-text-ui hover:bg-ui-hover`}>
    <div className="min-w-0">
      <Tooltip content={sheet.name} whenCut variant="wrap"><div className="sv2-row-title truncate">{sheet.run
        ? <button type="button" className="max-w-full truncate bg-transparent p-0 text-left hover:underline" aria-label={`${sheet.name}, open run logs`}
          onClick={event => { stop(event); actions.logs(sheet); }}>{sheet.name}</button> : sheet.name}</div></Tooltip>
      <div className="sv2-row-desc truncate tabular-nums text-ui-muted"><span>Updated {stamp(sheet.updatedAt)}</span></div>
    </div>
    <TagsFit sheet={sheet} after={!actions.readOnly && <TagMenu name={sheet.name} tags={sheet.tags} bank={actions.bank} onChange={tags => actions.tags(sheet.id, tags)} />} />
    <div className="min-w-0 text-ui-muted"><SourceCell sheet={sheet} readOnly={actions.readOnly} /></div>
    {!actions.readOnly && <div className="flex justify-end" onClick={stop}>
      <PinButton sheet={sheet} onClick={() => actions.menu(sheet.id, 'pin')} />
      <SheetMenu sheet={sheet} label={sheet.name} onAction={action => actions.menu(sheet.id, action)} />
    </div>}
  </li>;
}

export function SheetTable({ title, heading = title, sheets, actions, fold }: { title: string; heading?: string; sheets: readonly Sheet[]; actions: RowActions; fold?: SheetFold }) {
  const shown = fold && !fold.expanded ? sheets.slice(0, fold.limit) : sheets;
  const heads = ['Spreadsheet', 'Tags', 'Source'];
  const body = <>
    <div className="overflow-hidden sv2-card border border-ui-stroke bg-[var(--ds-card-bg)]">
      <div className={`${COLS} sv2-head bg-ui-table text-ui-muted`}>{heads.map(head => <div key={head}>{head}</div>)}<div /></div>
      <ul aria-label={title}>{shown.map(sheet => <SheetRow key={sheet.id} sheet={sheet} actions={actions} />)}</ul>
    </div>
    {fold && sheets.length > fold.limit && <V2Button look="plain" className="mt-1" onClick={fold.onToggle}>{fold.expanded ? 'Show fewer' : `Show ${sheets.length - fold.limit} more`}</V2Button>}
  </>;
  return <BodySection title={heading}>{body}</BodySection>;
}

export function SheetCatalogStatus({ error, loading, empty, retry, importMenu }: {
  error: string; loading: boolean; empty: boolean; retry: () => void; importMenu?: ReactNode;
}) {
  if (error) return <FailureNotice className={empty ? 'grid min-h-[60vh] place-content-center' : 'mb-5'} sentence="Couldn't load spreadsheets." action={{ label: 'Retry', onClick: retry }} />;
  if (loading) return <LoadingRegion label="Loading spreadsheets">{null}</LoadingRegion>;
  return empty ? <EmptyState title="No spreadsheets yet" description="Import a workbook or add a SharePoint link." action={importMenu} /> : null;
}
