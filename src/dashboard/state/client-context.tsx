import { useContext, useLayoutEffect, useMemo, type ReactNode } from "react";
import type { DashboardClient } from "../client/index.js";
import type { DashboardCommandBinding } from "../app/dashboard-app-model.js";
import { CommandBindingContext, CommandOwnerContext, DashboardAccessContext, DashboardClientContext, useCommandOwner } from "./client-context-model.js";

export function DashboardClientProvider({
  client,
  children,
}: {
  client: DashboardClient;
  children: ReactNode;
}) {
  const owner = useCommandOwner(client);
  return <DashboardClientContext.Provider value={client}><CommandOwnerContext.Provider value={owner}>{children}</CommandOwnerContext.Provider></DashboardClientContext.Provider>;
}

export function DashboardCommandBindingProvider({ binding, children }: { binding: DashboardCommandBinding; children: ReactNode }) {
  const owner = useContext(CommandOwnerContext), client = useContext(DashboardClientContext);
  const access = useContext(DashboardAccessContext);
  const { authority, actorId, readOnlyReason } = binding.scope;
  if (owner === undefined || client === undefined) throw new Error("command binding requires a DashboardClientProvider above it");
  const installed = useMemo(() => access === "installed" && readOnlyReason === undefined ? { client, authority, actorId } : undefined,
    [client, authority, actorId, access, readOnlyReason]);
  useLayoutEffect(() => owner.activate(client, binding, installed), [owner, client, binding, installed]);
  return <CommandBindingContext.Provider value={binding}>{children}</CommandBindingContext.Provider>;
}
