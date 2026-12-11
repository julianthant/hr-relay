import { STOPPED_AUTHORITY_SQL } from "./stopped-authority-exceptions.js";

const SQLITE = "src/backend/storage/sqlite/";
export const SQLITE_BOUNDARY_PATHS = Object.freeze([
  "assistant-applied-edits.ts", "assistant-chains.ts", "assistant-attachments.ts", "assistant-authorization.ts",
  "assistant-effort-migration.ts", "assistant-grant-retirement.ts", "assistant-history.ts", "assistant-model-preference.ts",
  "assistant-proposals.ts", "assistant-run-watches.ts", "authority-change-admission.ts", "authority-connection.ts",
  "authority-dashboard-snapshot.ts", "authority-database/activity-reads.ts", "authority-database/change-position.ts", "authority-database/crash-recovery.ts", "authority-database/diagnostic-retention.ts", "authority-database/flat-archive-inventory.ts",
  "authority-database/flat-queued-run-cancellation.ts", "authority-database/flat-queued-run-settlement.ts",
  "authority-database/evidence-schema-conversion.ts", "authority-database/fixed-layout-activation.ts", "authority-database/history-lanes.ts", "authority-database/assistant-repository-binding.ts",
  "authority-database/native-closure.ts", "authority-database/native-open.ts", "authority-database/native-rows.ts", "authority-database/native-schema.ts",
  "authority-database/startup-checkpoints.ts", "authority-database/native-repository-binding.ts", "authority-database/repository-binding.ts", "authority-database/profile-custody.ts", "authority-database/queue-day-reads.ts", "authority-database/registered-person-startup.ts",
  "authority-database/read-only-inspections.ts", "authority-database/read-snapshots.ts", "authority-database/run-deletion-files.ts", "authority-database/stopped-profile-open.ts", "authority-database/stopped-upgrades.ts", "authority-database/stored-terminal-dependencies.ts", "authority-database/terminal-evidence-checks.ts", "authority-database/terminal-result-rows.ts", "authority-database/transaction-scope.ts", "authority-database/stopped-inventories.ts", "authority-doctor-reads.ts", "authority-inspection.ts", "authority-startup-image-proof.ts", "authority-repositories/native-operations.ts",
  "authority-assistant-chain-rows.ts", "authority-run-damage.ts", "authority-run-evidence.ts", "authority-stopped-reads.ts", "authority-stored-rows.ts", "authority-upgrades.ts", "backup-inspection.ts",
  "command-record-row.ts", "dashboard-read-lane-worker.ts", "exclusive-session-leases.ts", "failure-note-removal-migration.ts",
  "failure-resolution.ts", "generated-artifacts.ts", "history-archive-admission.ts", "imported-artifacts.ts", "isolated-history-identities.ts",
  "isolated-history-store.ts", "log-database-maintenance.ts", "log-database-reconcile.ts", "native-run-deletion.ts",
  "notification-publications.ts", "pre-build-run-deletion.ts", "worker-custody-migration.ts", "ocr-review.ts",
  "profile-local-databases.ts", "readonly-authority-snapshot.ts", "run-checkpoint-reads.ts", "run-record-row.ts", "run-search-index.ts",
  "run-settlement-row.ts", "run-state-facts.ts", "run-summaries.ts", "settings-activation.ts", "settings-storage.ts", "terminal-reopen-authority.ts",
  "timeline-repository.ts", "transaction-selection.ts", "workbook-library-repository.ts", "workbook-library-upgrade.ts",
  "workbook-migrations.ts", "workbook-storage-shared.ts", "worker-slots.ts",
].map(file => SQLITE + file));
export const EXTRA_SQL = {
  "src/backend/app/composition/profile-credential-inventory.ts": {
    reason: "Reads every registered predecessor or native table to assess protected credential retirement.",
    dynamic: "71aa30d99ebbd385545cac5e7a26ad5f836bfa4447a36ee036ca1a67405e394c" },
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
  [`${SQLITE}authority-change-admission.ts`]: {
    reason: "Re-admits peer changes by checking the affected dependency rows and commit cursor.",
    tables: { authority_changes: 3, database_states: 3, run_references: 2, runs: 2 },
    dynamic: "ddc2208c368e168b1b63bdc744d3ee5fe881785990e6ed7553c9c53426527730",
  },
  [`${SQLITE}authority-change-log.ts`]: {
    reason: "Builds capture and reference triggers from the registered authority table definitions.",
    dynamic: "aaf307a8b9e9ec410dab21280c0249e0112656f4372737b3dcbe2ccd7f2f7b46",
  },
  [`${SQLITE}authority-connection.ts`]: {
    reason: "Reads the native metadata singleton to identify opened authority schemas.",
    tables: { database_states: 2 },
  },
  [`${SQLITE}authority-dashboard-snapshot.ts`]: {
    reason: "Pins dashboard worker and parked-write facts to an admitted read snapshot.",
    tables: { write_intents: 1 },
    dynamic: "641afb7a84076ed43a68a9135890abe9bc134d092ad9e3f81cb39574dd8a42ee",
  },
  ...STOPPED_AUTHORITY_SQL,
  [`${SQLITE}authority-doctor-reads.ts`]: { reason: "Reads current and preserved authority evidence for read-only storage diagnosis.", tables: { deleted_runs: 1, run_evidence: 3, runs: 1, write_attempts: 2 }, dynamic: "8cf373ecda349fd23e6c4ced9e18ca7a195b07f0316cf9c2f1a0bb884fb07294" },
  [`${SQLITE}authority-assistant-chain-rows.ts`]: {
    reason: "Checks an assistant chain's owner conversation and step order, and a step's owner chain, during stored-row validation.",
    tables: { assistant_chain_steps: 1, assistant_chains: 1, assistant_conversations: 1 },
  },
  [`${SQLITE}authority-run-damage.ts`]: {
    reason: "Proves SQLite damage is confined to checkpoints of an independent terminal run with no write evidence, then reads only undamaged checkpoint rows.",
    tables: { run_checkpoints: 4, runs: 2, write_attempts: 1, write_intents: 1 },
  },
  [`${SQLITE}authority-inspection.ts`]: {
    reason: "Attests native storage shape, indexed projections, and row fingerprints during inspection.",
    tables: {
      artifacts: 1, command_audits: 1, commands: 1, run_search: 1, run_search_fts: 1, run_search_fts_config: 1,
      timeline_events: 1, write_intents: 1,
    },
    dynamic: "32b33a293ef785ec4b21c8279083679a414e093267425cbdc849644ac5f58fa6",
  },
  [`${SQLITE}authority-repositories/command-journal.ts`]: { reason: "Journals commands and their audits and admits command identities.", tables: { command_audits: 4, commands: 7 } },
  [`${SQLITE}authority-repositories/delegation-dependencies.ts`]: { reason: "Stores delegation manifests and dependencies and settles their retries.", tables: { delegation_dependencies: 3, run_delegations: 1 } },
  [`${SQLITE}authority-repositories/diagnostic-bundles.ts`]: {
    reason: "Stores diagnostic bundles and manages their file membership and retention.",
    tables: { diagnostic_files: 5, diagnostic_snapshots: 5 },
  },
  [`${SQLITE}authority-repositories/duo-ceremony-leases.ts`]: {
    reason: "Reads and persists Duo ceremony leases and their settlement state.",
    tables: { auth_leases: 2 },
  },
  [`${SQLITE}authority-repositories/evidence-receipts.ts`]: { reason: "Stores evidence receipts and run checkpoints and reads them back by run or source.", tables: { artifacts: 2, run_checkpoints: 1, run_receipts: 4, run_results: 2, runs: 2 } },
  [`${SQLITE}authority-repositories/lifecycle-command-lookups.ts`]: { reason: "Batches a read snapshot's lifecycle commands for the journal's lookups.", tables: { commands: 1, history_command_order: 1, run_references: 1 } },
  [`${SQLITE}authority-repositories/lifecycle-journal.ts`]: { reason: "Journals run lifecycle commands and audits and answers their indexed lookups.", tables: { command_audits: 2, commands: 10 } },
  [`${SQLITE}authority-repositories/notifications.ts`]: {
    reason: "Enqueues and reads notifications within the actor and deduplication boundaries.",
    tables: { notifications: 5 },
  },
  [`${SQLITE}authority-repositories/run-sessions.ts`]: {
    reason: "Persists and reads run-session batches for their workflow.",
    tables: { run_batches: 4 },
  },
  [`${SQLITE}authority-repositories/run-outcome-records.ts`]: {
    reason: "Stores run outcomes: failures, results, settlements, dry-run and gate results, evidence and deleted runs.", tables: { deleted_runs: 1, dryrun_results: 2, gate_results: 1, run_evidence: 1, run_failures: 4, run_results: 2, runs: 1 } },
  [`${SQLITE}authority-repositories/run-admission.ts`]: { reason: "Reads application admission holds for the enqueue that honours them.", tables: { commands: 2 } },
  [`${SQLITE}authority-repositories/run-claims.ts`]: { reason: "Selects queued runs for a worker claim and patches its temp claim routes from the change log.", tables: { authority_changes: 2, runs: 6 } },
  [`${SQLITE}authority-repositories/run-queries.ts`]: { reason: "Reads and lists runs, builds the canonical run page, and deletes a run.", tables: { run_failures: 1, run_receipts: 1, runs: 17, write_intents: 1 } },
  [`${SQLITE}authority-repositories/run-rows.ts`]: { reason: "Writes run rows and reads the next item attempt and workflow run number.", tables: { deleted_runs: 2, runs: 3 } },
  [`${SQLITE}authority-repositories/start-plans.ts`]: { reason: "Persists start plans and reads them back for request replay.", tables: { run_requests: 2 } },
  [`${SQLITE}authority-repositories/worker-pools.ts`]: { reason: "Persists and lists worker pool configuration by workflow.", tables: { worker_pools: 3 } },
  [`${SQLITE}authority-repositories/write-intent-rows.ts`]: { reason: "Reads and writes write intent and attempt rows under the fence and business-key admission.", tables: { write_attempts: 2, write_intents: 5 } },
  [`${SQLITE}authority-repositories/write-intents.ts`]: { reason: "Lists write intents and attempts and counts a dry run's write evidence.", tables: { run_evidence: 1, write_attempts: 2, write_intents: 4 } },
  [`${SQLITE}authority-run-evidence.ts`]: {
    reason: "Authenticates retained run evidence against commands, checkpoints, and durable write receipts.",
    tables: {
      command_audits: 6, commands: 8, deleted_runs: 2, run_checkpoints: 1, run_delegations: 1, run_failures: 1,
      run_results: 1, runs: 4, write_attempts: 3, write_intents: 3,
    },
    dynamic: "0f92fa8f8566a93bbe93514d68010a2e5ffc128da6fe697748fdfa72b79c028b",
  },
  [`${SQLITE}authority-stopped-reads.ts`]: {
    reason: "Reads custody, settlement, and diagnostic evidence from isolated stopped snapshots.",
    tables: {
      auth_leases: 1, deleted_runs: 2, diagnostic_snapshots: 1, exclusive_session_leases: 1, run_checkpoints: 1,
      run_delegations: 1, runs: 1, settings_snapshots: 1, worker_leases: 1, worker_slots: 1, write_intents: 2,
    },
    dynamic: "9b2538a92a644db5d4662c1ef7a04ac432efdf493c79f78e7d7d51263c55c994",
  },
  [`${SQLITE}authority-stored-rows.ts`]: {
    reason: "Validates stored row schemas and relational closure during native authority admission.",
    tables: {
      assistant_chats: 1, assistant_conversations: 1,
      assistant_messages: 1, assistant_run_watches: 1, commands: 9, database_states: 2, deleted_runs: 1,
      diagnostic_files: 2, diagnostic_snapshots: 2, dryrun_results: 1, run_failures: 4, run_references: 2,
      run_results: 5, runs: 11, write_attempts: 1, write_intents: 1,
    },
    dynamic: "3d177485d2de72db55c4dfb7a3932dd5a02c6b8ead6f8a582e721ec4d571e095",
  },
  [`${SQLITE}authority-upgrades.ts`]: {
    reason: "Applies stopped schema upgrades and verifies predecessor evidence and fixed-layout publications.",
    tables: {
      assistant_actions: 1, database_states: 4, database_states_bound: 1, database_upgrades: 2, run_results: 1,
      settings: 1, settings_snapshots: 1,
    },
    dynamic: "6d0f0e08d01c169b573ce1d437e083682870785d7d9d4085cc6214f1dc2fd558",
  },
  [`${SQLITE}backup-inspection.ts`]: {
    reason: "Reads and updates schema metadata while attesting an isolated backup copy.", tables: { database_states: 3 },
  },
  [`${SQLITE}backup-service.ts`]: {
    reason: "Reads upgrade records when resolving the compatible backup generation.", tables: { database_upgrades: 1 },
  },
  [`${SQLITE}command-record-row.ts`]: { reason: "Keeps command lifecycle row reads and settlement together.", tables: { commands: 4 } },
  [`${SQLITE}terminal-reopen-authority.ts`]: { reason: "Reads a run's settlements, refresh audits and claim facts for the doctor's post-terminal checks.", tables: { command_audits: 1, commands: 1, run_results: 1 } },
  [`${SQLITE}exclusive-session-leases.ts`]: {
    reason: "Verifies the acquiring worker and its run before changing exclusive lease custody.",
    tables: { runs: 1, worker_slots: 3 },
  },
  [`${SQLITE}failure-note-removal-migration.ts`]: {
    reason: "Removes a retired note from command requests, outcomes, and audits together.",
    tables: { command_audits: 2, commands: 1 },
    dynamic: "93b67934d57911a671a266a9229b1f8992f93b4e2480cf920115ca6be5cf0fdf",
  },
  [`${SQLITE}failure-resolution.ts`]: {
    reason: "Saves resolution proof against the retained run and its deletion state.",
    tables: { deleted_runs: 1, run_failures: 2, runs: 1 },
  },
  [`${SQLITE}generated-artifacts.ts`]: {
    reason: "Fences generated artifact effects to their committed outbox rows.",
    tables: { artifacts: 5 },
  },
  [`${SQLITE}imported-artifacts.ts`]: {
    reason: "Verifies intake identity when persisting imported artifact rows.",
    tables: { artifacts: 5 },
  },
  [`${SQLITE}history-archive-admission.ts`]: {
    reason: "Admits the preview archive and reads its timeline and cursor.", tables: { history_header: 1, run_evidence: 1, timeline_events: 1 },
  },
  [`${SQLITE}isolated-history-identities.ts`]: {
    reason: "Checks attached history ids against the copy's own rows and admits only source-local checkpoint owners.",
    tables: { deleted_runs: 4, run_checkpoints: 3, runs: 2 },
    dynamic: "1f47a4da3d8fa86070d054d7f43d15f3404d15d11cebdda8052cdd4446a00691",
  },
  [`${SQLITE}isolated-history-store.ts`]: {
    reason: "Materializes and upgrades the isolated historical projection of retained authority rows.",
    tables: { commands: 3, delegation_dependencies: 2, notifications: 2, run_batches: 4, run_evidence: 5, run_results: 1,
      run_search: 1, run_state_facts: 4, runs: 9, settings_snapshots: 2, timeline_events: 9 },
    dynamic: "597242274b32e33caa4d383ede9663d903ff847b3f11c0bbcfd656f4d4d49898",
  },
  [`${SQLITE}log-database-maintenance.ts`]: {
    reason: "Adopts and verifies predecessor log rows across the original and destination databases.",
    tables: { database_states: 1, debug_events: 1, log_position: 1, timeline_events: 1 },
  },
  [`${SQLITE}log-database-reconcile.ts`]: {
    reason: "Replays owned state evidence, reconciles the archive, and prunes the two log sidecars.",
    tables: { debug_events: 2, deleted_runs: 2, expired_run_evidence: 4, log_position: 3, run_evidence: 1, runs: 1, timeline_events: 5 },
    dynamic: "59b66cad875e34f77e580a754af58de7db76f9f1db573a11873b4c608c2f5889",
  },
  [`${SQLITE}migrations.ts`]: {
    reason: "Defines migration indexes from the reviewed index specifications.",
    dynamic: "f14f41d3e8e3565ec7d10d434ab64aed00e46c35deb506798e3cc31f1c280459",
  },
  [`${SQLITE}native-run-deletion.ts`]: {
    reason: "Removes owned native evidence and authenticates the remaining deletion closure.",
    tables: {
      command_audits: 1, commands: 2, deleted_runs: 2, diagnostic_snapshots: 1, run_checkpoints: 1, runs: 4,
    },
    dynamic: "3e5b5485646813fb810e95dada086a5bc249e097af56541cd8e5cc95fd47bb1b",
  },
  [`${SQLITE}notification-publications.ts`]: {
    reason: "Checks and settles retained notification publication state.",
    tables: { notification_states: 3, notifications: 4 },
  },
  [`${SQLITE}ocr-review.ts`]: {
    reason: "Binds versioned OCR rows to native command and run ownership.",
    tables: { commands: 2, runs: 2 },
    dynamic: "7016e73e997069b5319cf3724a0e24181f447d5a8af560a956ff3bd06d672935",
  },
  [`${SQLITE}pre-build-run-deletion.ts`]: {
    reason: "Settles predecessor runs and their write evidence before removal.",
    tables: { command_audits: 1, runs: 4, write_intents: 1 },
  },
  [`${SQLITE}profile-local-databases.ts`]: {
    reason: "Reconciles log sidecars with authority and inspects login counts in the external Chromium database.",
    tables: { database_states: 4, logins: 1, runs: 1 },
    dynamic: "858a002db145f363a2586cbefc0b67c13aec5e0ef88a4a971d411ecd087c5210",
  },
  [`${SQLITE}restore-write-fences.ts`]: {
    reason: "Verifies that offline restore preserves required run, artifact, and write evidence.",
    tables: {
      artifacts: 1, deleted_runs: 1, exclusive_session_leases: 1, runs: 1, write_attempts: 1,
      write_intents: 1,
    },
    dynamic: "ed3ea8514f24b2ceac112cb394e3fe7a06a53a936c8be5716808bd57e8cc78bc",
  },
  [`${SQLITE}run-record-row.ts`]: {
    reason: "Updates run rows with the existing optimistic version check.",
    tables: { runs: 1 },
  },
  [`${SQLITE}run-search-fts.ts`]: {
    reason: "Projects retained search rows into the FTS index and verifies its backfill.",
    tables: { run_search: 6 },
  },
  [`${SQLITE}run-search-index.ts`]: {
    reason: "Maintains and queries the search projection from the admitted run and evidence rows.",
    tables: {
      command_audits: 3, database_states: 3, ocr_review_revisions: 4, run_checkpoints: 1, run_failures: 2,
      run_receipts: 1, run_references: 1, run_results: 1, run_search: 26, run_search_fts: 1, run_state_facts: 1,
      runs: 21,
    },
    dynamic: "654712477263f59f9b98951a7dc6c9cf99471e2c3d4da2d39e954c6fa2861310",
  },
  [`${SQLITE}run-settlement-row.ts`]: {
    reason: "Reads a terminal run with its result at the applied version.",
    tables: { run_results: 2, runs: 1 },
  },
  [`${SQLITE}run-state-facts.ts`]: {
    reason: "Appends and reads validated facts in the table declared by its migration.",
    tables: { run_state_facts: 4 },
  },
  [`${SQLITE}run-checkpoint-reads.ts`]: {
    reason: "Reads checkpoints by key, owner run, and the owner's history source.",
    tables: { run_checkpoints: 3 },
    dynamic: "c636ca6c71994be94acbb986f554bd6db0c0225f2a9c3b5697c2de8131994992",
  },
  [`${SQLITE}run-summaries.ts`]: {
    reason: "Builds paged summaries from native run, delegation, fact, and result rows.",
    tables: { delegation_dependencies: 2, run_results: 1, run_state_facts: 2, runs: 12 },
    dynamic: "bf09079af53bc9a09bcce6c41455c4de0eb084138ad07a7c81c88d408c70a6a6",
  },
  [`${SQLITE}settings-activation.ts`]: {
    reason: "Records settings activation together with its command and audit.",
    tables: { command_audits: 2, commands: 1, settings_snapshots: 4 },
  },
  [`${SQLITE}settings-storage.ts`]: {
    reason: "Reads and publishes the settings mirror and converts predecessor command rows.",
    tables: { command_audits: 2, commands: 4, settings: 3, settings_snapshots: 2 },
    dynamic: "33a9b1ce10f8dcfb6fbd51faba97017b9c284486743abc95cbaf46f32889a1a4",
  },
  [`${SQLITE}timeline-repository.ts`]: {
    reason: "Reads committed timeline rows and verifies run and deletion custody.",
    tables: { authority_changes: 1, deleted_runs: 1, run_evidence: 3, timeline_events: 5 },
    dynamic: "6459fc7ce3227376e938a93e09de8201379d02b1b4ef5c00f2a36d61cf5c2ebd",
  },
  [`${SQLITE}transaction-selection.ts`]: {
    reason: "Combines retained timeline and write-intent evidence for the selected transaction.",
    tables: { run_evidence: 2, write_intents: 2 },
  },
  [`${SQLITE}upgrade-status.ts`]: {
    reason: "Reads the committed upgrade journal for stopped upgrade status.",
    tables: { database_upgrades: 1 },
  },
  [`${SQLITE}workbook-library-repository.ts`]: {
    reason: "Persists current workbook content and Sync evidence, and verifies retained workbook and run references during the stopped upgrade.",
    tables: {
      run_requests: 1, runs: 1, workbook_creations: 4, workbook_library: 12, workbook_library_actions: 3,
      workbook_library_history: 3, workbook_library_snapshots: 2, workbook_library_state: 7, workbook_operations: 18,
      workbook_payloads: 6, workbook_types: 6, workflow_workbook_selections: 2,
    },
  },
  [`${SQLITE}workbook-library-upgrade.ts`]: { reason: "Carries and verifies workbook content bound to nonterminal runs.",
    tables: { runs: 1, workbook_library: 1, workbook_library_snapshots: 1, workbook_library_state: 1, workbook_payloads: 3, workbook_run_versions: 3 } },
  [`${SQLITE}workbook-migrations.ts`]: {
    reason: "Backfills workbook payload references and deletes derived change entries for the retired workbook tables.",
    tables: { authority_changes: 1 }, dynamic: "ff6ab1edb6327729594693c5cf55f829bbccd72a1cabe3c63ff6c7cd1ce3509d",
  },
  [`${SQLITE}workbook-storage-shared.ts`]: {
    reason: "Stores deduplicated workbook payloads by digest when encoding library rows.",
    tables: { workbook_payloads: 1 },
  },
  [`${SQLITE}worker-custody-migration.ts`]: {
    reason: "Converts retired worker custody and verifies the remaining evidence closure.",
    tables: {
      assistant_actions: 2, command_audits: 4, commands: 7, delegation_dependencies: 1, notification_states: 1,
      run_batches: 1, run_delegations: 1, run_requests: 2, runs: 5, timeline_events: 1, worker_controls: 2,
      worker_leases: 1, write_attempts: 2, write_intents: 3,
    },
    dynamic: "e53a7f900557a39a3db1ed0e39a290e1837aa0c142428636e30445467bdce2cb",
  },
  [`${SQLITE}worker-slots.ts`]: {
    reason: "Reads and updates worker slot reservations against their pools and runs.",
    tables: { runs: 1, worker_pools: 1, worker_slots: 7 },
  },
};
