import { useContext, useMemo, useRef } from 'react';
import { DashboardAccessContext, useDashboardCommandBinding } from '../../../state/client-context-model.js';
import { READ_ONLY_REASONS } from '../../../state/dashboard-access-model.js';

const NOTICES = {
  sample: { title: READ_ONLY_REASONS.sample,
    description: 'You can search, filter and open spreadsheets. Import, pins, tags, SharePoint links and column changes are unavailable in a sample.' },
  unavailable: { title: READ_ONLY_REASONS.unavailable,
    description: 'You can search, filter and open spreadsheets. Changes are available when the environment check succeeds. Retry the check if it fails.' },
} as const;

export type SheetAccess = ReturnType<typeof useSheetAccess>;

export function useSheetAccess(adapter: object, mounted: () => boolean, catalogFresh: () => boolean) {
  const access = useContext(DashboardAccessContext);
  const authority = useDashboardCommandBinding()?.authority.epoch;
  const scope = useMemo(() => ({ adapter, access, authority }), [adapter, access, authority]);
  const current = useRef(scope);
  current.current = scope;
  const canEdit = () => current.current === scope && scope.access === 'installed' && mounted();
  return {
    readOnly: access !== 'installed',
    notice: access === 'sample' || access === 'unavailable' ? NOTICES[access] : undefined,
    canEdit,
    canChange: () => canEdit() && catalogFresh(),
  };
}
