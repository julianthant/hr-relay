# Branches and checks

The [pull request instructions](../../AGENTS.md#pr-instructions) own ticket branch naming and release policy.

## Branch names

| Thing | Name |
| --- | --- |
| Standalone feature or fix | `feat/<area>-<deliverable>` or `fix/<area>-<symptom>`: from `origin/development`, push runs Development CI, one issue, one PR into `development` |
| Typed change | `chore/`, `ci/`, `docs/`, `refactor/`, `perf/`, `test/`, `deps/` or `revert/` with `<area>-<change>`: from `origin/development`, push runs Development CI as for `dependabot/**`, one PR into `development`; `chore/` is maintenance no other prefix covers and `PR metadata` enforces each prefix's [scope](../reference/guards-and-tests.md#branch-prefix-scope). A `spike/<area>-<question>` branch is a throwaway proof that never opens a PR |
| Hotfix | `hotfix/<area>-<symptom>`: from `main`, one PR into `main` titled `Hotfix: <what it fixes>`; the same commits reach `development` through a `fix/*` PR |
| Design | `design/<area>`: mock with real components for operator approval, never merged |

## Branch protection

`development` requires `development` and `PR metadata` and accepts Task, Dependabot and
[prefixed](#branch-names) pull requests. Task and prefixed branches start from `origin/development` and open one pull
request into `development`. The coordinator opens the PR and requires a PUSH for its exact head. Auto-merge uses merge commits, with no up-to-date rule.
`staging` receives one pull request from `development` per coherent batch, with the `staging`
check and no up-to-date rule. A red check is repaired through a pull request into `development`.
`main` receives `staging` or `hotfix/*` and requires the operator's release go. Branches block
force pushes and deletion; squash and rebase merging are disabled. Drafts cannot merge.

| Branch | Required CI check names |
| --- | --- |
| `development` | `development`, `PR metadata` |
| `staging` | `staging` |
| `main` | `production`, `codeql` |

The [release instructions](../../AGENTS.md#pr-instructions) own production promotion and synchronization.

Deploy releases to a separate production worktree. The
[release command](../../scripts/release/README.md) fetches the tag and updates `origin/main`
before detaching HEAD at the verified commit. The operator performs the
[one-time move](../../scripts/release/README.md#move-production-to-its-own-checkout).
Cursor Bugbot reviews pushes and only comments. The [PR flow](../../AGENTS.md#pr-instructions)
owns reviewer/coder responsibility, repairs and escalation. `needs-human` identifies work requiring
the operator; red required checks prevent merging.

## Workflows and checks

`Development` (`development.yml`) runs the fast plan on pushes to `task/`, `feat/`, `fix/`, `chore/`,
`ci/`, `docs/`, `refactor/`, `perf/`, `test/`, `deps/`, `revert/` and `dependabot/` branches.
The plan job pins `origin/development` and merges it into the pushed head. The path filters compare
the pinned commit with that merge. Each proof and the gate fetch complete history and merge
the same revision. Each merge summary records the development SHA.
If Git reports a conflict, merge development into the working branch, resolve the conflicts and
push again. For a missing commit or other Git failure, check the checkout and Git diagnostics.

`Pull request` (`pr.yml`) runs only `PR metadata` on pull requests into `development`. `Staging`
(`staging.yml`) defines its own jobs for the `portable` plan on pull requests into `staging`. `Production`
(`production.yml`) runs the `release` plan on pull requests into `main` and operator manual starts.
`CodeQL` ([`codeql.yml`](../../.github/workflows/codeql.yml)) runs independently on pull requests into `main` and is the only workflow on branch pushes to `main`.

Three push workflows add checks for their branch prefix and call no shared plan.
`Dependency audit` (`dependency-audit.yml`) runs `npm audit --omit=dev --audit-level=high` in its
`dependencies` job on `deps/**` pushes. `Perf` (`perf.yml`) runs `npm run test:perf` in its `perf`
job on `perf/**` pushes. `Spike` (`spike.yml`) runs lint, typecheck and the privacy check in its
`checks` job on `spike/**` pushes. Spike has no `development` job and no gate, because a spike
branch never opens a pull request. A `docs/` push uses Development. Ordinary Markdown changes
select no test shards.

`Mac Release` ([`release.yml`](../../.github/workflows/release.yml)) builds Mac packages on `v*` tag
pushes. Its publish job waits for approval in the `production` environment before signing the
release manifest and uploading the release assets. The environment requires the operator as its
sole reviewer, allows self-review, and admits tags matching `v*` with no branch rules.
`RELEASE_SIGNING_KEY` is stored only as an environment secret there and is available only after
approval. Dry-run tags use an ephemeral signing key and upload verification artifacts to the
workflow run without requiring production approval.

`Development` builds the Mac packages on `task/**` pushes that change packaging paths. Its
`macOS update pair (arm64)` job uploads `mac-update-pair-arm64` for 14 days: two arm64 builds that
trust a key generated in that run and carry the loopback feed marker, and build 2's manifest signed
with it. The key's private half
never leaves the run, and the release trust key is untouched.

The fast plan runs lint, typecheck, [source guards](../reference/guards-and-tests.md#ci-scheduling),
Fast Duo tests, the backend build and privacy in one `checks` job. The Ubuntu test shards start
after planning and run alongside it. Only after it passes can the smoke lanes, red-on-base,
Windows and macOS package proofs start.
A coder push selects five unit shards, three architecture shards and up to two affected integration
shards. The integration shards keep all mandatory tests even above the five-minute packing target.
Other affected tests run only if they fit within that target. The job deadline stays at 20 minutes.
I get a landing run when the pushed commit is a merge whose second parent is on
`development`, even if that branch has since advanced. The merge CI makes in its checkout
does not count. A landing run selects two unit shards, two architecture shards and up to six
affected integration shards. I get every mandatory test and the nearest affected tests that fit
the [landing budget](../reference/guards-and-tests.md#2-vitest-selection-and-commands). Both summaries list files
past the cap and native or serial exclusions. The Staging to Production pull request runs the full suite.
Only landing runs add the four smoke lanes when changes match the dashboard, selected BFF routes
and stream handling, or smoke tests, fixtures, helpers and build configuration.
Ready Staging and Production pull requests always select all four lanes. On working branches,
changes to `AGENTS.md` or `CLAUDE.md` select the architecture suite.
Other Markdown-only changes skip the test suites. The `development` result verifies successful
selected shards, exactly skipped omitted work and all mandatory checks. On task pushes, the
`development` result also requires the Ubuntu [red-on-base proof](../reference/guards-and-tests.md#ci-scheduling).
A failed, cancelled or missing proof blocks the gate.

Every working branch push runs the `docs` job. `npm run docs:check`
lints `README.md` and `docs/**/*.md` and checks their relative links. The `development` result
requires it. The [docs style guide](../style-guide.md) lists what it rejects.

On each development pull request, the independent `PR metadata` job checks the head name, title,
workflow allowlist and [branch prefix scope](../reference/guards-and-tests.md#branch-prefix-scope). A Task body must also include `Closes #<issue>` on its own line. Metadata runs on open,
edit, synchronization, reopen, ready for review and label changes. Every development PR uses the `development` result
from its head push. Push again if the head predates push checks for its prefix. Fork PRs are
not admitted.

No GitHub workflow runs on a push to `development` or `staging`.

Staging pull requests run the portable check: three unit shards, two architecture shards, thirty
integration shards, lint, static, privacy, perf and smoke. Ready Staging and Production pull
requests include perf and smoke even for Markdown-only changes. Both jobs install Chromium,
build the dashboard and use tmpfs; smoke runs `npm run test:smoke`, perf runs `npm run test:perf`.
Draft Staging and Production pull requests run lint, static, privacy and affected unit shards.
A draft Production pull request also runs one macOS native shard when it selects unit tests.
Manual releases omit perf and smoke and select all routine and native suites.

A ready staging-to-main pull request uses the `release` plan with every unit, architecture and
integration shard and five macOS native shards, whatever the path filters select. Its Ubuntu and
macOS shards collect coverage. The `coverage` job merges the artifacts and enforces the configured
floors through `scripts/ci/full-coverage.ts`, and the final unit proof requires that job's success.

Task pull requests merge into `development`. Unfinished features gain their navigation entry and route in their last task. A ticket lands with green task CI and any required PUSH verdict for its head. The release command requires both `production` and `codeql` to pass by name. The main-to-staging
sync runs the portable plan.

Production runs its five macOS native shards on staging, hotfix and manual releases, selected native unit and
integration proofs, and isolated single-worker serial and storage groups. Native integration
first verifies full Chromium through `scripts/test/chromium-preflight.ts`; setup has no retries.
The [local actions](../../.github/actions/) install Node from `.node-version` and run
`npm ci --prefer-offline --no-audit --fund=false` with the npm cache (`setup-node`),
prepare Chromium, dashboard assets and test storage (`browser-environment`),
and run the selected Ubuntu and macOS groups (`test-shard`). The workflows own the matrices,
timeouts, RAM and time-scale budgets. The [check rules](../../AGENTS.md#testing-instructions) own placement and release authorization.
CodeQL runs on pull requests into `main` and on pushes to `main`; `npm audit
--omit=dev --audit-level=high` runs on pull requests into `main`. CodeQL default
setup must be off.

The `staging` gate requires success from `names` and the final `unit` proof.
After `names` passes, Staging plans the Ubuntu matrix. The final proof checks the plan, lint,
static, privacy, the matrix, both suite summaries, perf and smoke.
The `production` gate requires the final `unit` proof.
On pull requests it also requires the `dependencies` audit and accepts only `staging` and `hotfix/*` heads.
Gates fail for any failed or cancelled dependency. Shared proof verification rejects missing
outcomes and requires exactly skipped results for legitimate omissions. The `development` gate verifies the fast plan directly.
Staging and Production retain the suite summaries and final `unit` proof.

Metadata runs in its own per-PR concurrency group. CodeQL cancels superseded runs for the same PR.
New working branch pushes supersede older pushes on the same branch. Development has no shared runner lane.
Staging queues the whole workflow in the `ci-runners` FIFO, from `names` through the gate.
Updates to the same PR queue behind earlier runs. Production queues its whole workflow in
`release-runners`. Both queues use `queue: max` and `cancel-in-progress: false`.
GitHub admits at most 100 pending calls and cancels extra arrivals on overflow.

`scripts/test/ci-plan.ts` owns selection, proof, publication and timing-history policy. Timing
discovery enumerates registered IDs for `staging.yml` and `production.yml`,
orders successful histories newest first and excludes the current run. Unregistered workflows
are not queried. A valid absence of retained reports selects the committed seed. Development can
skip discovery when its repository artifact search confirms an empty `ci-timings` archive. It
uses the same committed seed fallback as Staging and Production when a discovery API request
fails. Failed downloads fail CI. All shards use the same immutable `ci-balancing` input.
Coder selection uses portable and release timings. Newer timings from successful Development
runs can [balance selected dashboard tests](../reference/guards-and-tests.md#2-vitest-selection-and-commands)
and guide landing selection. The Development gate publishes updated times only when
affected integration shards ran and all proofs passed.
After proofs pass, each final proof job merges the selected duration reports into inherited
timings and publishes `ci-timings`. Failed or cancelled proofs and empty plans never publish.
Report names include OS and selection group; the slower measurement wins for a file seen on
both platforms. Omitted suites retain their prior measurements. Unmeasured files use the positive
measured median, or one second without measurements. The [test reference](../reference/guards-and-tests.md#2-vitest-selection-and-commands)
owns membership, timing seeds and selection details.

Playwright caches are keyed by runner OS, architecture, browser set and lockfile digest, plus the
image on macOS. Exact macOS hits skip installation; misses install browsers without partial-key
restores. CI never uploads HR evidence.

## Live staging verification

After the `development`-to-`staging` pull request merges, the operator runs the live end-to-end
pass on the isolated staging copy before opening the `staging`-to-`main` pull request. This is a
manual release step outside GitHub Actions and required status checks.

Refresh the copy with `npm run profile -- staging`. To repeat the workbook library import, use
`npm run profile -- staging --source-person <production profile UUID>`. See the
[staging copy setup](../../scripts/profiles/README.md).

Follow the run and evidence instructions in the
[staging pass in the verify feature map](../../.agents/skills/verify/features/README.md#staging-pass).
Repair failures through pull requests into `development`. Keep production data unchanged.

## Privacy check

`npm run privacy:check` scans Git's index, including staged new files; unstaged edits and untracked
files are outside its input. The [security rules](../../AGENTS.md#security-considerations) own pre-publication validation.
CI checks the checked-out commit through its index. Findings contain only paths and rule names.

Private documents belong in ignored `.local-private/`. The scanner rejects roster formats, PDFs,
environment files, credential paths and recognizable credential/employee ID/SSN patterns. Text checks cover
UTF-8 (including NUL bytes) and UTF-16 in either byte order; unsupported text fails closed. PNG and
WebP assets are recognized by extension and format signature; their bytes are still checked for
recognizable embedded text. The check does not inspect image pixels. Document exceptions remain
digest-pinned.

`scripts/verify/privacy-synthetic.json` pins the paths and content digests of the reviewed
binary files, and names source paths containing schema examples or
placeholder guidance. Its token digests identify existing synthetic IDs and redaction canaries from
those examples and tests. Both a known
token and a test or named source location are required; fixture directories are never exempt from
content checks. Two redaction-test credential canaries are pinned by exact token and file. Other credentials still fail in those files.
New values fail even in test text; changing an approved binary fixture also fails. Changes to this
list require independent review of synthetic provenance; do not generate allowances from unreviewed findings.

The [security rules](../../AGENTS.md#security-considerations) also require inspecting staged prose and images.
