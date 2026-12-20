# Backend composition

Follow the [application assembly guide](../AGENTS.md). Keep composition focused on wiring ports.
Put transactions and domain rules in the services or repositories that own them.

Use `dashboard/compose.ts` for the dashboard, `worker-compose.ts` for workers and
`storage-compose.ts` for selected profile storage. Preserve startup and shutdown order.
Keep dashboard and worker composers bound to the same registered runtime identity.
