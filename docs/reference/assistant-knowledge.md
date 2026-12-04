assistant: Relay reads admitted run evidence, looks up workflow definitions, and uses the current profile's tools to prepare or carry out supported requests. The selected run is passed as an opaque reference. Account sign-in and protected values stay in Settings.

permissions: Run proposals that require approval bind a typed answer to the current rendered plan. A transaction-free read can start as a session. Full access lets a turn directly start a supported dry run when the profile's General setting allows it. The model cannot supply operator confirmation.

notifications: The assistant can read the canonical inbox. Notification text and linked person data stay under the local projection and reference rules.

dry-run: The start planner checks the proposed input, workflow, profile, and current authority. A dry run stops before the external commit. Review the plan's stop point before confirming a proposed start.

settings: The allowlist comes from the [settings plugin](../../src/backend/assistant/plugins/settings/index.ts) and the canonical settings catalog. Reads expose booleans, numbers, and set or unset status. The assistant can apply a supported ordinary setting edit when the operator explicitly names the setting and its intended change. Protected settings, authentication, and the Full access setting require the operator interface.

workflow emergency-contact: Use the dashboard's PDF input for a fresh start. The assistant can prepare a proposal from an eligible attached PDF.
workflow i9-check-start: Use the dashboard's PDF input for a fresh start.
workflow onboarding: Use the dashboard's saved workbook input for a fresh start.
workflow person-lookup: The assistant can start an eligible read session. A chat rerun must pass the retained run's eligibility checks.
workflow separations: The assistant can prepare a supported dry run. A chat rerun must pass the retained run's eligibility checks.
workflow ucpath-check: The assistant can start an eligible read session. UCPath Check has no public launcher entry.
workflow work-study: Use the dashboard's workflow input for a fresh start.

The [generated workflow facts](../../src/backend/assistant/plugins/workflows/facts.json) supply the live `describe_workflow` tool with input, start, step, and rerun information.
