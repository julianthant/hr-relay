import { createContext, useContext } from "react";
import type { DashboardClient } from "../client/index.js";
import type { CommandExecutor, CommandExecutionScope } from "../app/commands/command-executor.js";
import type { DashboardCommandBinding } from "../app/dashboard-app-model.js";

export interface CommandOwner {
  readonly executor: CommandExecutor;
  readonly activate: (scope: CommandExecutionScope) => () => void;
}

export const DashboardClientContext = createContext<DashboardClient | undefined>(undefined);
export const CommandOwnerContext = createContext<CommandOwner | undefined>(undefined);
export const CommandBindingContext = createContext<DashboardCommandBinding | undefined>(undefined);

export function useDashboardCommandExecutor(): CommandExecutor {
  const owner = useContext(CommandOwnerContext);
  if (owner === undefined) throw new Error("command executor requires a DashboardClientProvider above it");
  return owner.executor;
}

export function useDashboardCommandBinding(): DashboardCommandBinding | undefined {
  return useContext(CommandBindingContext);
}

export function useDashboardClient(): DashboardClient {
  const client = useContext(DashboardClientContext);
  if (client === undefined) {
    throw new Error("useDashboardClient requires a DashboardClientProvider above it");
  }
  return client;
}

export function useOptionalDashboardClient(): DashboardClient | undefined {
  return useContext(DashboardClientContext);
}
