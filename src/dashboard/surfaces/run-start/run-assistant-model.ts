import { createContext } from "react";

export type RunAssistant = Readonly<{
  ask: () => void;
  focus: (() => void) | undefined;
  returning: () => boolean;
  reportChecks: (visible: boolean) => void;
}>;

export const RunAssistantContext = createContext<RunAssistant | undefined>(undefined);
