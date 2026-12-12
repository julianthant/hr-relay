const SQLITE = "src/backend/storage/sqlite/";

export const ASSISTANT_SQL = {
  [`${SQLITE}assistant-attachments.ts`]: { reason: "Checks conversation ownership and links retained attachment rows to their messages.",
    tables: { assistant_conversations: 3, assistant_messages: 1 } },
  [`${SQLITE}assistant-authorization.ts`]: {
    reason: "Validates action and chat authority against the bound profile and transactional command audit.",
    tables: { assistant_actions: 4, assistant_chats: 2, command_audits: 1, database_states: 2 },
    dynamic: "4042ecafccb91a7d5af78bf77f46e47539d248003ea0715554cc13513b097718" },
  [`${SQLITE}assistant-chains.ts`]: { reason: "Resolves the active conversation, proposal, and claim before advancing a chain step.",
    tables: { assistant_conversations: 5, assistant_proposals: 2, assistant_session_claims: 2 } },
  [`${SQLITE}assistant-effort-migration.ts`]: {
    reason: "Rewrites retained assistant model-effort settings and command evidence in a forward conversion.",
    tables: { assistant_model_preference: 1, command_audits: 1, commands: 1 },
    dynamic: "8682568506e8c4d1554276da3f035e110053b2482378d287fbaf6145e0625e96",
  },
  [`${SQLITE}assistant-grant-retirement.ts`]: {
    reason: "Proves retired assistant grants and their command evidence are safe to remove on upgrade.",
    tables: {
      assistant_actions: 2, assistant_chats: 1, assistant_grants: 2, command_audits: 2, commands: 2,
      database_states: 1,
    },
  },
  [`${SQLITE}assistant-history.ts`]: {
    reason: "Releases a conversation's attachment rows when expiring its history.",
    tables: { assistant_attachments: 1 },
  },
  [`${SQLITE}assistant-model-preference.ts`]: {
    reason: "Authenticates model preference changes against command and action settlement.",
    tables: { assistant_actions: 1, assistant_model_preference: 2, command_audits: 2, commands: 2, database_states: 1 },
  },
  [`${SQLITE}assistant-proposals.ts`]: {
    reason: "Binds proposal and claim state to committed conversation messages and run rows.",
    tables: { assistant_conversations: 6, assistant_messages: 4, runs: 1 },
  },
  [`${SQLITE}assistant-run-watches.ts`]: {
    reason: "Matches observations to their run, retained conversation message, and command evidence.",
    tables: {
      assistant_conversations: 5, assistant_messages: 1, assistant_proposal_rows: 1, assistant_proposals: 1,
      assistant_session_claims: 1, commands: 1, runs: 4,
    },
  },
} as const;
