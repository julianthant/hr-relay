# Runtime composition

Use `runtime-composition.ts` for process lifetime, `dashboard/compose.ts` for the dashboard,
`worker-compose.ts` for workers and `storage-compose.ts` for profile storage.

Keep dashboard and worker runtimes on the same registered identity. Preserve startup and
shutdown order. Wire services here and keep transactions in the services or repositories
that own them.

For profile startup, follow the first state read from `dashboard/profile-session-routes.ts`
to `startupOpening` in `dashboard/profile-activation.ts`. Check request admission in
`dashboard/profile-context.ts` before changing which requests can use the mounted runtime.

See the [application guide](../AGENTS.md#checks) for lifecycle and admission checks.
