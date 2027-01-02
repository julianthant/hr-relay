# Code quality

How the codebase stays clean when agents write most of it.

Agents write a lot of code quickly, so the rules that matter are tests, not advice. A change that
breaks one fails CI and cannot merge. The repository has more than 2,000 test files and about 100
registered architecture guards.

## The gates a change passes

![Task CI checks the pushed commit. An independent reviewer approves that commit before auto-merge. The full suite runs on the pull request into main.](../images/quality-gates.svg)

| Gate | What it checks |
| --- | --- |
| Lint | Oxlint with type-aware rules and zero warnings allowed. |
| Static | Typecheck and build. |
| Privacy | No personal data, local paths, account names or secrets in anything published. |
| Unit and integration tests | Behavior. Task CI runs the integration shards the change affects. |
| Architecture guards | The structure rules below. |
| Docs | Markdown lint and a link check over `README.md` and `docs/`. |
| Review | An independent reviewer judges the exact commit. See [the agent loop](agent-loop.md). |
| Release check | Every suite on the pull request into `main`, plus perf, smoke, native macOS proofs, coverage floors, CodeQL and `npm audit`. |

## Ceilings that only go down

New code has to meet each limit. Code that was already over when the limit arrived is frozen in a
baseline file at its exact count, and the guard compares that baseline with `development`. A change
may lower an entry or remove it. It may never raise one.

| Guard | Ceiling |
| --- | --- |
| [Size](../../tests/architecture/tooling/source-size-ceilings.test.ts) | Every file has a line budget by role, from 200 lines for a model or a rule to 600 for an integration test. A class has at most 15 methods. Anything already over is frozen at its exact size. |
| [Shape lint](../../tests/architecture/tooling/shape-lint.test.ts) | At most 50 lines per function (100 in `.tsx`), nesting 3 deep, cyclomatic complexity 15, 4 positional parameters and 20 imported modules per file. |
| [Shape arms](../../tests/architecture/tooling/shape-arms.test.ts) | At most 15 value exports per module, and no file named `utils`, `helpers`, `common`, `misc`, `shared`, `types` or `constants`. |
| [Duplication](../../tests/architecture/tooling/duplication.test.ts) | Lines covered by copied blocks in each file, measured with jscpd. |
| [Dead code](../../tests/architecture/tooling/dead-code.test.ts) | Unused files, exports, types and dependencies, measured with Knip. |
| [Module interfaces](../../tests/architecture/tooling/module-interface-lock.test.ts) | No import of a module's private files from outside it, and no file that only re-exports. |

Each file has one job. A file gets smaller by splitting on responsibility, never by cutting at a
line count. The budgets are in [code shape limits](#code-shape-limits).

## Code shape limits

Apply the first matching file budget to each TypeScript file in `src/`, `scripts/`, `tests/` and `electron/`. Count physical lines. Limit each
class in those trees to 15 methods, including constructors, accessors, private methods and callable fields. Keep physical function spans in
`src/` and `scripts/` within the [size guard](../../tests/architecture/tooling/source-size-ceilings.test.ts)'s separate ceiling.

| Role | Scope | Max lines |
| --- | --- | ---: |
| Flat catalogs | `src/models/failures/error-catalog.ts`, `src/backend/storage/sqlite/migrations.ts` | 1,500 |
| Integration tests | `*.integration.test.ts`, `*.integration.test.tsx` | 600 |
| Unit and architecture tests | Other `*.test.ts`, `*.test.tsx` | 400 |
| Test fixtures | `tests/**/fixtures/` | 300 |
| Test helpers and other test files | Rest of `tests/` | 300 |
| Transports | `src/backend/transports/` | 250 |
| Composition and CLI entry | `src/backend/app/composition/`, `src/cli.ts` | 250 |
| Storage and queries | `src/backend/storage/`, `src/backend/runs/queries/` | 300 |
| Backend services and drivers | Rest of `src/backend/` | 400 |
| Workflow kit | `src/workflow-kit/` | 400 |
| Workflows | `src/workflows/` | 300 |
| Models | `src/models/` | 200 |
| Rules | `src/rules/` | 200 |
| Dashboard pages | `.tsx` under `src/dashboard/app/` and `src/dashboard/surfaces/` | 250 |
| Dashboard components | Other `.tsx` under `src/dashboard/` | 200 |
| Dashboard models, state and client | `.ts` under `src/dashboard/` | 200 |
| Scripts and Electron | `scripts/`, `electron/` | 300 |

Follow [shape lint](../../.oxlintrc.shape.json) in `src/`, `scripts/`, `tests/` and `electron/`. Use at most 50 lines per function or 100 in `.tsx`.
Skip blank and comment lines and count nested functions inside the enclosing span. Limit callback nesting to 3. Both limits exempt `*.test.ts`
and `*.test.tsx`. Limit block nesting to 3, cyclomatic complexity to 15 and positional parameters to 4. Use an options object when more inputs
are needed. Limit imports in `src/` to 20 distinct modules per file, excluding type-only imports and exempting `src/backend/app/composition/`.
Use named exports except in the configured `tests/perf/frontend/vite.config.ts` and `tests/support/helpers/dashboard/smoke/gallery-teardown.ts`.
Use kebab-case filenames. In tests, remove focused cases (`.only`) and give cases unique titles.

Follow the [shape arms](../../tests/architecture/tooling/helpers/shape-arms.ts). Limit each JS or TS module in `src/` to
15 value exports. Exempt declaration files, `src/models/`, `src/rules/` and `src/dashboard/ds/ui.tsx`. In repository-visible
files, choose a basename before the first dot other than `utils`, `helpers`, `common`, `misc`, `shared`, `types` or `constants`.
Follow the [dashboard component limits](../../src/dashboard/AGENTS.md#component-shape).

## Edits allowed without asking

- Deepening and move tickets may make these edits without asking. List each implied path used in the PR body.
  - Register new files in guard enumerations, including `docs/guard-inventory.json`, the redaction audit and scan, sealing census and presentation inventory.
  - Update paths in guard entries for moved files or symbols, preserving their fingerprints.
  - Remove exception entries made stale by the change, such as entries in `untwinned-sources.json`.
  - Add a folder guide if a guard requires it. Restate existing rules only.
  - Size ceilings are absolute. If a move puts its destination or an importer over budget, split it as in [Code shape](../../AGENTS.md#code-shape).
  - Fix move cycles by moving an unchanged dependency with its callers or extracting one shared function. Both count as move-only.
  - After needed splits and cycle fixes, close as not planned only if a weaker guard or higher ceiling is still needed.
- Every ticket may also do the following without asking, inside or outside its owned paths. List each use in the PR body.
  - Make registration-only edits for a new authority table: `AuthorityTableNameSchema`, the storage record registry, the change-log coverage, `migrationTableNames`, the docs table lists and the table-count tests.
  - Add one test-only case that pins behaviour a deleted comment stated.
  - Make import-only or argument-only edits in files outside the owned paths when an owned change forces them.
  - Export an existing bench helper instead of duplicating it.
  - Carry a gate result (copy proof, live dry run) to a later head that changes no migration, upgrade path or stored bytes. Name the head the gate ran on in the PR body.

## Architecture guards

The guards live under [`tests/architecture/`](../../tests/architecture) and run in their own CI
shards. Some examples:

| Guard | What it stops |
| --- | --- |
| Dashboard wire boundary | Node built-ins or workflow implementations in the browser bundle. |
| Strict boundary schemas | Stored, sent or configured data that skips a strict Zod schema. |
| Operator mutation admission | A browser-reachable write route without admission and loopback Host and Origin checks. |
| No secret values in logs | Credentials interpolated into log text. |
| Clock single source | A wall-clock read that does not go through the clock adapter. |
| Atomic write outbox | A write settled in more than one transaction. |
| Failure code catalog | A failure code with no message for the operator. |
| Test layout | A test that does not mirror the source it covers. |

Every guard exists for a real, repeated mistake.
[`guard-inventory.json`](../guard-inventory.json) records each one with its file, owner and the
reason it exists, and a manifest test fails when a guard is unregistered or an entry points at a
missing file. A new guard lands with a fixture that violates it, so the guard is shown to reject
the mistake it names.

## Coverage floors

| Scope | Lines, statements and functions |
| --- | --- |
| All of `src/` | 60% |
| Named safety-critical files | 80% |

The safety-critical list is in [`vitest.config.ts`](../../vitest.config.ts): command handling, run
execution, write sequencing and recovery, checkpoints, evidence and storage authority. Branch
coverage is reported and not enforced. The exclusion list is empty, and its hash is pinned so it
cannot grow unnoticed.

## Review rules

- Use a different model for review where possible. The verdict names one commit.
- Stale documentation is a finding. A change updates the pages that describe it in the same pull
  request.
- Review every new head, including a merge from `development`.

The [guards and tests reference](../reference/guards-and-tests.md) has the full rules, and
[`AGENTS.md`](../../AGENTS.md) is what the agents read.
