import { useContext, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import type { DashboardClient } from "../client/index.js";
import { CommandExecutor, type CommandExecutionScope } from "../app/commands/command-executor.js";
import type { DashboardCommandBinding } from "../app/dashboard-app-model.js";
import { followReviewBinding } from "./review-wiring-adapter.js";
import { CommandBindingContext, CommandOwnerContext, DashboardClientContext, type CommandOwner } from "./client-context-model.js";

export function DashboardClientProvider({
  client,
  children,
}: {
  client: DashboardClient;
  children: ReactNode;
}) {
  const clientRef = useRef(client);
  clientRef.current = client;
  const scopeRef = useRef<CommandExecutionScope | undefined>(undefined);
  const [owner] = useState<CommandOwner>(() => Object.freeze({
    executor: new CommandExecutor(() => scopeRef.current?.client === clientRef.current ? scopeRef.current : undefined),
    activate: (scope: CommandExecutionScope) => {
      scopeRef.current = scope;
      return () => { if (scopeRef.current === scope) scopeRef.current = undefined; };
    },
  }));
  return <DashboardClientContext.Provider value={client}><CommandOwnerContext.Provider value={owner}>{children}</CommandOwnerContext.Provider></DashboardClientContext.Provider>;
}

export function DashboardCommandBindingProvider({ binding, children }: { binding: DashboardCommandBinding; children: ReactNode }) {
  const owner = useContext(CommandOwnerContext), client = useContext(DashboardClientContext);
  if (owner === undefined || client === undefined) throw new Error("command binding requires a DashboardClientProvider above it");
  useLayoutEffect(() => { followReviewBinding(client, binding); return owner.activate(binding.scope); }, [owner, client, binding]);
  return <CommandBindingContext.Provider value={binding}>{children}</CommandBindingContext.Provider>;
}
