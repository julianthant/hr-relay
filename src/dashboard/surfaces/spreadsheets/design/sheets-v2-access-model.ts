import { useContext, useMemo, useRef } from 'react';
import { DashboardAccessContext, useDashboardCommandBinding } from '../../../state/client-context-model.js';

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
    unavailable: access === 'unavailable',
    canEdit,
    canChange: () => canEdit() && catalogFresh(),
  };
}
