import { useContext, useMemo, useRef } from 'react';
import { DashboardAccessContext, useDashboardCommandBinding } from '../../../state/client-context-model.js';

export type SheetAccess = ReturnType<typeof useSheetAccess>;

export function useSheetAccess(adapter: object, openId: string | null, mounted: () => boolean, catalogFresh: () => boolean) {
  const access = useContext(DashboardAccessContext);
  const authority = useDashboardCommandBinding()?.authority.epoch;
  const scope = useMemo(() => ({ adapter, access, authority }), [adapter, access, authority]);
  const current = useRef(scope);
  current.current = scope;
  const visit = useMemo(() => ({ openId }), [openId]);
  const selected = useRef(visit);
  selected.current = visit;
  const canEdit = () => current.current === scope && scope.access === 'installed' && mounted();
  return {
    readOnly: access !== 'installed',
    canEdit,
    canMap: () => canEdit() && openId !== null && selected.current === visit,
    canChange: () => canEdit() && catalogFresh(),
  };
}
