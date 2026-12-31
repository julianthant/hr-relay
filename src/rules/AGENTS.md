# Shared rules

Use the [codebase map](../../docs/reference/codebase-structure.md) to find the owner of a
decision. Keep each decision in its owning rule and reuse the canonical schemas from
`src/models/`. Keep rules used by workflow definitions or the dashboard safe to load in the
browser. Read time through `time/clock.ts` and keep `manualClock` in tests.
The [dashboard build](../models/AGENTS.md) drops an unread named top-level `const`, so write a load-time check or registration
that must always run as its own statement.

Mirror affected rule tests under `tests/rules/`. Run tests, typecheck, and lint in GitHub
Actions.
