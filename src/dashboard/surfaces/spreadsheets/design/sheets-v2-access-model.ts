import { useContext, useMemo, useRef } from 'react';
import { CommandOwnerContext, DashboardAccessContext, useDashboardCommandBinding } from '../../../state/client-context-model.js';

export type SheetAccess = ReturnType<typeof useSheetAccess>;

export function useSheetAccess(adapter: object, openId: string | null, mounted: () => boolean, catalogFresh: () => boolean) {
  const access = useContext(DashboardAccessContext);
  const owner = useContext(CommandOwnerContext);
  const binding = useDashboardCommandBinding();
  const authority = binding?.authority.epoch;
  const scope = useMemo(() => ({ adapter, access, authority }), [adapter, access, authority]);
  const current = useRef(scope);
  current.current = scope;
  const visit = useMemo(() => ({ openId }), [openId]);
  const selected = useRef(visit);
  selected.current = visit;
  const canEdit = () => current.current === scope && scope.access === 'installed' && mounted();
  const reportScope = () => {
    if (binding === undefined) return canEdit;
    const installed = owner?.installed();
    return () => current.current === scope && scope.access === 'installed' && installed !== undefined &&
      owner?.installed() === installed && binding.executor.isCurrentAuthority(binding.scope);
  };
  return {
    readOnly: access !== 'installed',
    canEdit,
    reportScope,
    canMap: () => canEdit() && openId !== null && selected.current === visit,
    canChange: () => canEdit() && catalogFresh(),
  };
}
