import { createContext, useContext, useRef, useState } from "react";
import type { DashboardClient } from "../client/index.js";
import { CommandExecutor, type CommandExecutionScope } from "../app/commands/command-executor.js";
import type { DashboardCommandBinding } from "../app/dashboard-app-model.js";
import { READ_ONLY_REASONS, type DashboardAccess } from "./dashboard-access-model.js";
import { followReviewBinding } from "./review-wiring-adapter.js";

interface CommandOwner {
  readonly executor: CommandExecutor;
  readonly installed: () => object | undefined;
  readonly activate: (client: DashboardClient, binding: DashboardCommandBinding, installed: object | undefined) => () => void;
}

export const DashboardAccessContext = createContext<DashboardAccess>("installed");

export function useDashboardReadOnlyReason(): string | undefined {
  const access = useContext(DashboardAccessContext);
  return access === "installed" ? undefined : READ_ONLY_REASONS[access];
}

export const DashboardClientContext = createContext<DashboardClient | undefined>(undefined);
export const CommandOwnerContext = createContext<CommandOwner | undefined>(undefined);
export const CommandBindingContext = createContext<DashboardCommandBinding | undefined>(undefined);

export function useCommandOwner(client: DashboardClient): CommandOwner {
  const clientRef = useRef(client);
  clientRef.current = client;
  const scopeRef = useRef<CommandExecutionScope | undefined>(undefined);
  const installed = useRef<object | undefined>(undefined);
  const [owner] = useState<CommandOwner>(() => Object.freeze({
    installed: () => installed.current,
    executor: new CommandExecutor(() => scopeRef.current?.client === clientRef.current ? scopeRef.current : undefined),
    activate: (boundClient: DashboardClient, binding: DashboardCommandBinding, access: object | undefined) => {
      followReviewBinding(boundClient, binding);
      const { scope } = binding;
      scopeRef.current = scope;
      installed.current = access;
      return () => {
        if (scopeRef.current !== scope) return;
        scopeRef.current = undefined;
        installed.current = undefined;
      };
    },
  }));
  return owner;
}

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
