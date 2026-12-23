# AGENTS.md

## Project overview

Relay runs HR workflows for internal staff from one local dashboard. Follow the [architecture](docs/architecture.md),
the [codebase map](docs/reference/codebase-structure.md) and every rule in this file and the nearest folder `AGENTS.md`.
Read the [README](README.md) and the [terminology reference](docs/reference/terminology.md) for the product and its words.

- Work only on the "HR Relay Roadmap" issue named in your spec. Own that ticket from the first read to merge. Decide each open question yourself, record the decision and its reason in `progress.md` and the PR body, and continue. Ask only for sign-in or Duo, a live run on real data or a production release. When fixes keep failing on the same problem, run `fleet escalate <n> --reason "<one line>"`; Fleet assigns a stronger model to diagnose or take over. Report progress, commits, check results and unrun obligations to the coordinator for the project item.
- Keep task material in the main checkout's ignored `.work/`. Use absolute paths from worktrees. Never commit scratch files. Read `.work/operations.md` for machine roles, slots and ports.
  - `.work/` holds only `operations.md` (kept current), `specs/<feature>.md` (removed when the feature's last ticket merges), `evidence/<feature>/<lane>/` (removed when the ticket merges or closes), `benchmark-seeds/<feature>/<lane>/` (private reusable benchmark seeds), `handoffs/` (orchestrator; keep the latest), `research/<topic>.md` (removed when its decision lands in docs or a ticket) and `verify/` (removed when its run's ticket closes). Nothing sits loose at the top of `.work/`.
  - Keep progress and coder handoffs in `roadmap/tickets/<n>/`. Keep PR drafts, review scratch and transient copies in the session temp folder.
  - Keep reusable benchmark seeds under `.work/benchmark-seeds/<feature>/<lane>/`. Delete a temporary copy or seed only when its ticket is closed or its owner confirms release.
  - Evidence holds masked captures only. Delete an evidence folder on sight when its issue is closed.
- Write agent instructions and briefs as present-tense directives. Keep history and dates out. Put instructions in `AGENTS.md` and keep `CLAUDE.md` as its import.

## Setup commands

- Install with `npm ci`. Let the checkout branch select the dashboard profile. For a live dry run, reuse the ticket branch's copy or create it with `npm run profile -- <branch>` while the development dashboard is stopped. Start the matching dashboard with `npm run dashboard` or start services separately with `npm run backend` and `npm run web`. Bare `npm run cli` defaults to production. [Select the copy](docs/guides/running-locally.md#cli-profile) before running CLI commands.
- Use `npm run dashboard -- --seeded` for read-only sample data on any non-production branch. Start production with `npm run dashboard:prod` only in the dedicated production checkout at a release tag on `main`.
- Before every push, run `node --import tsx scripts/test/red-on-base.ts --trailers "$(git merge-base origin/development HEAD)" HEAD`. Add a [Red-On-Base-Exception trailer](docs/reference/guards-and-tests.md#ci-scheduling) for each listed case you did not write to fail first, including moves, splits, renames and harness-only changes. Rerun the planner after committing trailers.
- Run `npm run names:check` before the first push and before opening a PR. Before every `fleet done --pushed` or `fleet done --prepare-metadata`, check the exact head you hand off. Set `draft` to the ticket's `pr-body.md` path and run `npm run names:check -- --draft "$draft" --branch "$(git branch --show-current)" --base development --title "$(sed -n '1s/^Title: //p' "$draft")"`. Resolve every flagged passage and rerun the check until it passes on that head. Confirm that `Closes #<n>` appears on its own line in the body. Draft mode skips that check. Run `npm run privacy:check` before publication.

## Code style

- Keep one home per concept. Update the codebase map in the same commit as a move.
- Keep only current code and current documentation. Delete replaced code and obsolete tests.
  Stored-data changes use forward migrations that remove the readers they replace. Add no
  compatibility readers, shims, old-code backups, history comments or change ledgers.
- Add a layer only for a second real use. Prefer one cohesive module to many tiny files.
- Add a guard only for a real recurring mistake, with its reason in `docs/guard-inventory.json`.
- Use `.js` relative imports and keep product `.tsx` in the dashboard. Use recursively strict Zod at durable, wire and config boundaries. Avoid unchecked casts and `any`. Read time through `src/rules/time/clock.ts` and keep `manualClock` test-only.
- Keep workflow definitions browser-safe: value imports only from Zod, `src/models/**`, `src/rules/**` and audited `src/workflow-kit/**`. Read the authoring guide for source layout.
- Freeze registry exports recursively at module load. Use structured errors rather than
  `console.*` in `src/`. Add failure codes and display text together in
  `src/models/failures/error-catalog.ts`.
- Generate derived files through their source, never by hand.
- Write no comments. When you touch a file, delete the comments in it. Keep a one-line comment only for a verified fact the code cannot show (an external system's contract, a vendor or platform quirk, or a required ordering), and name where you verified it in the PR body. Before deleting a comment that states required behaviour, enforce that behaviour with a test, type or lint rule in the same PR. Tool directives (lint and type suppressions with their reason, shebangs) are not comments. Reviewers flag every added or kept comment that is not one of these exceptions. [The touched-file comments test](tests/architecture/tooling/touched-file-comments.test.ts) enforces the rule in task CI.

### Code shape

Give each file one job. For size, split an owned file by responsibility into a new private file in the same directory without asking.
Keep validation, error handling, all ceilings and the module boundary. [Register](#pr-instructions) and list the new file in the PR body.
Split into another directory or add a public interface only when acceptance needs it, and name it with the reason in the PR body.
Keep new factories thin. Define their inner functions at module level and pass dependencies as a parameter.
Use `it.each` for repeated cases. Keep test payloads in `tests/support/fixtures/`. Keep one route group per transport file.

Apply the first matching file budget to each TypeScript file in `src/`, `scripts/`, `tests/` and `electron/`. Count physical lines. Limit each
class in those trees to 15 methods, including constructors, accessors, private methods and callable fields. Keep physical function spans in
`src/` and `scripts/` within the [size guard](tests/architecture/tooling/source-size-ceilings.test.ts)'s separate ceiling.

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

Follow [shape lint](.oxlintrc.shape.json) in `src/`, `scripts/`, `tests/` and `electron/`. Use at most 50 lines per function or 100 in `.tsx`.
Skip blank and comment lines and count nested functions inside the enclosing span. Limit callback nesting to 3. Both limits exempt `*.test.ts`
and `*.test.tsx`. Limit block nesting to 3, cyclomatic complexity to 15 and positional parameters to 4. Use an options object when more inputs
are needed. Limit imports in `src/` to 20 distinct modules per file, excluding type-only imports and exempting `src/backend/app/composition/`.
Use named exports except in the configured `tests/perf/frontend/vite.config.ts` and `tests/support/helpers/dashboard/smoke/gallery-teardown.ts`.
Use kebab-case filenames. In tests, remove focused cases (`.only`) and give cases unique titles.

Follow the [shape arms](tests/architecture/tooling/helpers/shape-arms.ts). Limit each JS or TS module in `src/` to
15 value exports. Exempt declaration files, `src/models/`, `src/rules/` and `src/dashboard/ds/ui.tsx`. In repository-visible
files, choose a basename before the first dot other than `utils`, `helpers`, `common`, `misc`, `shared`, `types` or `constants`.
Follow the [dashboard component limits](src/dashboard/AGENTS.md#component-shape).

Delete unused files, exports, types and dependencies checked by Knip, and remove duplication checked by jscpd.
Keep entries in the size, shape, dead-code and duplication baselines at the exact measured count.
Lower or remove an entry in the PR that reduces it. Never raise an entry.
Any ticket may lower or remove entries for its fixes without asking in `dead-code-baseline.json`,
`duplication-baseline.json`, `shape-baseline.json` and `source-size-ceilings.json` under
`tests/architecture/tooling/helpers/`. Ask before adding entries. List each edit in the PR body.
Use the [architecture baseline instructions](tests/architecture/AGENTS.md#baselines).

## Testing instructions

- Run tests, typecheck and lint in GitHub Actions only. Never run timing measurements. The operator runs the [speed profile](scripts/bench/README.md#operator-speed-profile) when they choose, and `timing-window` custody is for those runs. Accept a speed ticket on a test that pins the cause of the cost, such as an import graph, a call count or a flush count, never on a measured time.
- Prove dashboard behaviour with an integration test that starts at the operator's screen. Use the real dashboard client, the real backend and a real temporary SQLite store, and fake only outside systems such as UCPath, Kuali and their browsers. Assert what the screen shows, what was stored and which writes were attempted. Build it on [`run-journey-world.ts`](tests/support/helpers/dashboard/run-journey-world.ts).
- Write a unit test only for a dense input table or a safety rule that is hard to trigger from the screen. When an integration test proves what a unit case proves, delete the unit case in the same PR. Delete a unit case only after the integration test asserts the same behaviour.
- Diagnose timeouts and regressions with profiles, timings or call counts from the authorized runner before changing the measured hot path.
- Fix the cost of timed-out tests. Preserve deadlines, time scales and total budgets across test splits unless the operator grants a named exception.
- Push the task branch and end the round with `fleet done --pushed <sha>`. Fleet watches task CI on the pushed `task/**` SHA and starts the reviewer on green.
- Resolve change-caused failures before committing and report unrun tests. Never rerun or widen a red test proven to fail on the branch base. Post the proof, wait for its fix ticket to merge, then merge `origin/development` once.
- Mirror each source path once under `tests/`, dropping `src/` and retaining `scripts/`, `fast-duo/` and root paths.
  Put `<module>.test.ts` beside `<module>.integration.test.ts`. Keep architecture, mocks, perf and types in their own
  trees and shared fixtures and helpers in `tests/support/`. Follow the [test-layout guard](tests/architecture/test-layout.test.ts).
  Give each `src/` file over 400 lines a mirrored test or a coverage exception recorded by that guard.
- Follow the [CI plans](docs/reference/guards-and-tests.md#ci-scheduling) and [required gates](docs/engineering/branches-and-checks.md). Only the operator starts manual release CI. Never dispatch or rerun CI, except one optional retry per SHA: when a required task job fails before running any check (a runner or checkout failure, such as a git fetch exit in paths-filter), the coder may run `fleet ci rerun <full-sha> --reason <failed-job-url>`. Report a second identical failure; do not rerun it.
- Land on green task CI and any required PUSH verdict valid for the head. Every suite, the macOS native proofs and the coverage floors run on the `staging` to `main` PR. File and link a fix-forward ticket for each failure there.
- Keep `NATIVE_FILES`, `SERIAL_FILES` and `SERIAL_STORAGE_FILES` out of Ubuntu shards. Retain release coverage and add native proofs to `scripts/test/ci-files.ts`.
- Refresh `scripts/test/ci-durations.json` when job end times spread more than a minute.
- Docs changes follow the [docs style guide](docs/style-guide.md) and pass `npm run docs:check`. They also need affected generated-output checks and any tests that parse the edited documents; prose alone needs no runtime suite.

## PR instructions

- Name each feature `<area>-<deliverable>` using a screen, workflow ID or area such as `storage`, `workers` or `ci`. Name each ticket `<feature> / <lane>` with a one-to-three-word lane unique within the feature. Use each name consistently. Any open Task with no open blocker is ready regardless of dates.

| Thing | Name |
| --- | --- |
| Ticket branch | `task/<feature>/<lane>`: push runs Development CI, one PR from `origin/development` straight into `development`; unfinished work merges unwired (no nav entry or route until the feature's last task) |
| Standalone feature or fix | `feat/<area>-<deliverable>` or `fix/<area>-<symptom>`: from `origin/development`, push runs Development CI, one issue, one PR into `development` |
| Typed change | `chore/`, `ci/`, `docs/`, `refactor/`, `perf/`, `test/`, `deps/` or `revert/` with `<area>-<change>`: from `origin/development`, push runs Development CI as for `dependabot/**`, one PR into `development`; `chore/` is maintenance no other prefix covers and `PR metadata` enforces each prefix's [scope](docs/reference/guards-and-tests.md#branch-prefix-scope). A `spike/<area>-<question>` branch is a throwaway proof that never opens a PR |
| Hotfix | `hotfix/<area>-<symptom>`: from `main`, one PR into `main` titled `Hotfix: <what it fixes>`; the same commits reach `development` through a `fix/*` PR |
| Design | `design/<area>`: mock with real components for operator approval, never merged |
| Worktree | `~/orca/workspaces/hr-relay/<area>.<slug>` (Orca) |
| PR title | `<Area>: <what the operator gets>` |
| Spec | `.work/specs/<feature>.md` |
| Evidence | `.work/evidence/<feature>/<lane>/`, masked captures only, deleted when the ticket merges or closes |

- Use only the branch prefixes above. Reserve [`landing/<kebab>`](docs/engineering/branches-and-checks.md#branch-protection) for Fleet batches into `development`. Only Fleet may create them once routing is enabled. Keep the main checkout clean for verified release tags. Work in task worktrees. Keep a ticket on one machine and transfer it only by pushing its branch. Commit before handoff.
- Push your own `task/**` branches without asking. Verify their history contains only the published base and authorized topic commits.
- Fleet merges `origin/development`, carries a PUSH forward under the range-diff rule, opens the Task PR with `Closes #<n>` from `roadmap/tickets/<n>/pr-body.md` and removes the worktree and branch after merge. A coder resolves conflicts in a landing round.
- After Fleet merges `development`, Fleet runs `git range-diff` on the reviewed and new ranges against their development bases and checks the merge resolution.
  Fleet carries the PUSH verdict forward only if the diff is identical except for conflict resolution in
  `source-size-ceilings.json`, `module-interfaces.json` or `codebase-structure.md`. Fleet posts the summary on the issue and lands on green CI at the new head. A coder never evaluates or carries a verdict; it resolves conflicts only in a landing round.
- Update affected `docs/reference/` pages, folder `AGENTS.md`, `README.md` and `DESIGN.md` in the same PR.
  Treat those paths as implicitly owned. Use Read by task for references and flag stale documentation as FIX.
- Separate backend and UI lanes for one area; merge the backend first.
- Keep `main` for released production, `staging` for operator preview and `development` for Task integration. Use PRs for all changes, including docs and roadmap changes. Target `development` for tasks, fixes and chores.
  Put `Closes #<issue>` in the body and auto-merge on required checks. Never push directly to `development`, `staging` or `main`.
  Never rebase, force-push or merge a PR by hand. Start each PR body from its target's template: [the default](.github/pull_request_template.md) for `development`, [`staging.md`](.github/PULL_REQUEST_TEMPLATE/staging.md) for `staging` and [`production.md`](.github/PULL_REQUEST_TEMPLATE/production.md) for `main`; in the browser, add `?template=staging.md` or `?template=production.md` to the compare URL.
- Wait for a live dry run and operator sign-off on workflow behavior PRs. Before requesting live or mock sign-off, verify each ticket acceptance item on the exact surface the operator will judge and report the evidence. Find check names in [branches and checks](docs/engineering/branches-and-checks.md).
- Decide scope yourself and name each path outside the ticket, with its reason, in the PR body. Refer only workflow or CI configuration edits, HR write-path changes and weakened guards to the operator.
- File an out-of-scope audit addition separately with the original as its blocker. Land the original as reviewed.
- Deepening and move tickets may make these edits without asking. List each implied path used in the PR body.
  - Register new files in guard enumerations, including `docs/guard-inventory.json`, the redaction audit and scan, sealing census and presentation inventory.
  - Update paths in guard entries for moved files or symbols, preserving their fingerprints.
  - Remove exception entries made stale by the change, such as entries in `untwinned-sources.json`.
  - Add a folder guide if a guard requires it. Restate existing rules only.
  - Size ceilings are absolute. If a move puts its destination or an importer over budget, split it as in [Code shape](#code-shape).
  - Fix move cycles by moving an unchanged dependency with its callers or extracting one shared function. Both count as move-only.
  - After needed splits and cycle fixes, close as not planned only if a weaker guard or higher ceiling is still needed.
- Every ticket may also do the following without asking, inside or outside its owned paths. List each use in the PR body.
  - Make registration-only edits for a new authority table: `AuthorityTableNameSchema`, the storage record registry, the change-log coverage, `migrationTableNames`, the docs table lists and the table-count tests.
  - Add one test-only case that pins behaviour a deleted comment stated.
  - Make import-only or argument-only edits in files outside the owned paths when an owned change forces them.
  - Export an existing bench helper instead of duplicating it.
  - Carry a gate result (copy proof, live dry run) to a later head that changes no migration, upgrade path or stored bytes. Name the head the gate ran on in the PR body.
- When changing a catch you may re-pin its fingerprint and explanation in `reviewed-catch-defaults.ts`. Preserve its guard, reason and count.
- Open the milestone's `development` to `staging` PR once its Features merge. The `staging` to `main` PR runs every suite, the native proofs and the coverage floors. Release only on the operator's go. Use the [release command](scripts/release/README.md) to merge `staging` into `main`, publish the release tag and open the `main` to `staging` sync PR.
- At the operator's request, run `npm run profile -- staging` or `npm run profile -- development` from another checkout to update the detached copy and record its branch.

## Security considerations

- Before publication, stage the exact candidate, run `npm run privacy:check` and inspect its prose and images.
  Keep local paths, machine and account identities, terminal handles, secrets and employee identifiers out of public content.
- The main checkout owns runtime state, credentials and ports.
- Fail loud on missing or corrupt data and failed checks: throw a named error naming the offending
  field or value, or propagate a distinct unknown that the caller checks. A fallback needs a valid
  expected case and recorded verification (live evidence for selectors or page state, tests for
  pure logic); unless both are clearly met, throw. Never turn a failed check into a default,
  cached result, alternate selector or swallowed success. Retry the same transient operation only
  where its write policy permits it. Swallow an optional failure only when no caller depends on it.
- Preserve dry runs, write intents, parked writes, receipts, evidence and UNKNOWN/no-retry behavior.
  Transaction verification uses `dryRun=true`: no UCPath submit or Kuali finalization.
  A transaction-free live read creates no transactions and no durable effects.
- Port workflow behavior by copying production reference code and recording its commit and path
  in task evidence, then verify live. Prefix cross-repo paths `legacy:`. Never import, invoke,
  proxy or read production state, delete production files, or make committed gates depend on legacy.
- Before changing authority or path resolution, read [Clock, configuration, and secrets](docs/reference/clock-config-secrets.md) and
  `config/runtime-isolation.json`. Preserve database/settings coupling, terminal tombstones,
  verified backups and boot/upgrade authority. Never discard one authority half to hide a mismatch.
- Before configuration or live work, read [Environment and private test inputs](docs/reference/clock-config-secrets.md#environment-and-private-test-inputs).
  Preserve existing `.env` files. Never print credentials or log secret or canary values; reject unavailable subjects before secret reads or
  browser launch; never substitute canaries or use settings/credentials as test-input fallbacks. Before asking the operator what to run,
  read the main checkout's `tests/data/<workflow-id>/` by absolute path and keep its filenames and contents out of public output.
- Read-only selectors, login checks, collectors and live dry runs are pre-authorized. Default to headless and snapshot before
  choosing locators. Use full Chromium for Fast Duo and read `ref fast-duo`. Close only owned sessions and skip unavailable systems.

## Read by task

`ref <slug>` means `docs/reference/<slug>.md`. Read relevant sections, not whole catalogs.

| Task | Read first |
| --- | --- |
| Planning or review | [Product and engineering decisions](docs/decisions/README.md) for the affected area |
| Workflow | `ref task-contract`, `ref workflow-model`, `ref stores`, [authoring guide](docs/guides/workflow-authoring.md) |
| Backend, CLI composition | [Backend instructions](src/backend/AGENTS.md) |
| Dashboard, client, CLI | [Dashboard instructions](src/dashboard/AGENTS.md) or the backend's, `ref frontend-backend-integration`, `ref dashboard-surfaces` |
| Settings, config, secrets | `ref clock-config-secrets` |
| Worker, browser, external write | `ref execution-and-sessions`, `ref write-safety`, the system's `AGENTS.md` before its driver |
| Intake, OCR, Edit Data | `ref data-intake-and-edit-data` |
| Tests and guards | `ref guards-and-tests` |
| Operator workflow help or run troubleshooting | [Dashboard Assistant](docs/product/assistant.md) |
| Live dry run | [`/verify`](.agents/skills/verify/SKILL.md) and its [feature map](.agents/skills/verify/features/README.md) |
