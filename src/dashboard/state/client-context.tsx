import { useContext, useLayoutEffect, type ReactNode } from "react";
import type { DashboardClient } from "../client/index.js";
import type { DashboardCommandBinding } from "../app/dashboard-app-model.js";
import { CommandBindingContext, CommandOwnerContext, DashboardClientContext, useCommandOwner } from "./client-context-model.js";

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
  if (owner === undefined || client === undefined) throw new Error("command binding requires a DashboardClientProvider above it");
  useLayoutEffect(() => owner.activate(client, binding), [owner, client, binding]);
  return <CommandBindingContext.Provider value={binding}>{children}</CommandBindingContext.Provider>;
}
