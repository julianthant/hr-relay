import { useContext, useMemo, useRef } from 'react';
import { DashboardAccessContext, useDashboardCommandBinding } from '../../../state/client-context-model.js';

const NOTICES = {
  sample: { title: 'Sample dashboard is read-only.',
    description: 'You can search, filter and open spreadsheets. Import, pins, tags, SharePoint links and column changes are unavailable in a sample.' },
  unavailable: { title: 'Dashboard environment is unavailable.',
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
    notice: access === 'installed' ? undefined : NOTICES[access],
    canEdit,
    canChange: () => canEdit() && catalogFresh(),
  };
}
