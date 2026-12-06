import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import type { AuthorityConnection } from "../authority-repositories/connection.js";
import { createAssistantAppliedEditRepository } from "../assistant-applied-edits.js";
import { createAssistantAuthorizationRepository } from "../assistant-authorization.js";
import { createAssistantModelPreferenceRepository } from "../assistant-model-preference.js";
import { createAssistantM1HistoryRepository, type AssistantM1HistoryRepository } from "../assistant-history.js";
import { createAssistantProposalRepository, type AssistantProposalRepository } from "../assistant-proposals.js";
import { createAssistantChainRepository } from "../assistant-chains.js";
import { createAssistantRunWatchRepository } from "../assistant-run-watches.js";

type AssistantBinding = Readonly<{
  database: DatabaseSync;
  epoch: () => number;
  withReadSnapshot: AuthorityConnection["withReadSnapshot"];
  authorityWrite: AuthorityConnection["authorityWrite"];
  afterAuthorityCommit: AuthorityConnection["afterAuthorityCommit"];
}>;

export function bindAssistantRepositories({ database, epoch, withReadSnapshot, authorityWrite, afterAuthorityCommit }: AssistantBinding) {
  const ports = { database, read: withReadSnapshot, mutate: authorityWrite,
    profileId: () => z.object({ profile_id: z.uuid() }).parse(database.prepare("SELECT profile_id FROM database_states WHERE id=1").get()).profile_id };
  let history: AssistantM1HistoryRepository | undefined;
  let proposals: AssistantProposalRepository | undefined;
  const assistantAppliedEdits = createAssistantAppliedEditRepository(ports);
  const assistantHistory = () => history ??= createAssistantM1HistoryRepository({ ...ports, epoch, afterCommit: afterAuthorityCommit });
  return {
    assistantAppliedEdits, assistantHistory,
    assistantProposals: () => proposals ??= createAssistantProposalRepository({ ...ports, accepted: assistantHistory() }),
    modelPreference: () => createAssistantModelPreferenceRepository(ports),
    authorization: () => createAssistantAuthorizationRepository(ports),
    chains: () => createAssistantChainRepository(ports),
    runWatches: () => createAssistantRunWatchRepository(ports),
  };
}
