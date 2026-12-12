# Branches and checks

The [pull request instructions](../../AGENTS.md#pr-instructions) own branch naming and release policy.

## Branch protection

`development` requires `development` and `PR metadata` and accepts Task, fix, chore and Dependabot
pull requests. Task, fix and chore branches start from `origin/development` and open one pull
request into `development`; Fleet opens a Task pull request after the reviewer's PUSH. Auto-merge uses merge commits, with no up-to-date rule.
`staging` receives one pull request from `development` per coherent batch, with the `staging`
check and no up-to-date rule. A red full check is repaired through a pull request into `development`.
`main` receives `staging` or `hotfix/*` and requires the operator's release go. Branches block
force pushes and deletion; squash and rebase merging are disabled. Drafts cannot merge.

| Branch | Required CI check names |
| --- | --- |
| `development` | `development`, `PR metadata` |
| `staging` | `staging` |
| `main` | `production` |

The [release instructions](../../AGENTS.md#pr-instructions) own production promotion and synchronization.
Cursor Bugbot reviews pushes and only comments. The [PR flow](../../AGENTS.md#pr-instructions)
owns reviewer/coder responsibility, repairs and escalation. `needs-human` identifies work requiring
the operator; red required checks prevent merging.

## Workflows and checks

`Development` (`development.yml`) runs the `fast` plan in `checks.yml` on `task/**` pushes and the
`feasibility` plan on `feasibility/**` pushes. Feasibility runs typecheck and the two architecture
shards. A push to `development` runs every eligible affected integration test of the first-parent
merge delta (`affected-tests.ts HEAD^1 HEAD --merge-delta`, with the merged tree's native and serial
exclusions). A push to the scratch branch `feasibility/past-cap-demo` runs every test its diff affects
through the same jobs.

As the operator, I can temporarily skip task CI by setting the repository variable
`SKIP_TASK_CI` to exactly `true`. On `task/**` pushes, the required `development` job then
passes with a warning and skips the fast plan, docs and macOS package checks. A green gate
during this period gives no evidence that those checks passed. Other branches are unaffected.
I restore checks for subsequent pushes with `gh variable set SKIP_TASK_CI --body false`.
Checks run by default when the variable is unset or has any other value.

A red past-cap run reports its run ID, commit SHA, and each failed file with its shard job link. It
comments on the lowest-numbered open `ci / past-cap-red-files` Bug or creates one when no match is
open. The orchestrator adds the Bug to the Roadmap and closes duplicates if two runs file at once.
If GitHub rejects a request with a cooldown that fits the job budget, the job retries once. If it
cannot post the report, it fails with the red files in its log.
`Pull request` (`pr.yml`) runs on pull requests into `development` and calls the same plan for
fix, chore and Dependabot heads. `Full` (`full.yml`) calls the `full` plan on each push to `staging`. `Staging`
(`staging.yml`) runs the `portable` plan on pull requests into `staging`. `Production`
(`production.yml`) runs on pull requests into `main` and operator manual starts, with `portable`
for staging releases and `release` for hotfix and manual releases. Production also runs CodeQL
on pushes to `main`. Pull request runs are titled with their pull request title.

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

The fast plan selects lint, static (typecheck and build), privacy, three unit shards, two
architecture shards and the integration shards `scripts/test/affected-tests.ts` selects (at most
eight five-minute shards). Task pushes run all four smoke lanes when changes match the dashboard,
selected BFF routes and stream handling, or smoke tests, fixtures, helpers and build configuration.
Full runs always select all four lanes. Non-Task drafts keep plan, static, privacy and selected unit
shards. On task pushes, changes to `AGENTS.md` or `CLAUDE.md` select both architecture shards.
Other Markdown-only changes skip the test suites. The `development` result verifies successful
selected shards, exactly skipped omitted work and all mandatory checks. On task pushes, the
`development` result also requires the Ubuntu [red-on-base proof](../reference/guards-and-tests.md#ci-scheduling).
A failed, cancelled or missing proof blocks the task gate.

Task pushes and non-Task development pull requests also run the `docs` job: `npm run docs:check`
lints `README.md` and `docs/**/*.md` and checks their relative links. The `development` result
requires it. The [docs style guide](../style-guide.md) lists what it rejects.

On each development pull request, the independent `PR metadata` job checks the head name, title
and workflow allowlist. A Task body must also include `Closes #<issue>` on its own line. Metadata runs on open,
edit, synchronization, reopen, ready for review and label changes. Only the metadata job uses a
runner on Task PR events. Their `development` result comes from the push at the PR head SHA.
Non-Task PRs get the `development` result from fast checks on open, synchronization, reopen and
ready for review. Edits and label changes rerun metadata alone.

The Full workflow runs on every push to `staging` and on an operator dispatch from `staging`.
Development has no full run. The orchestrator files one fix ticket for each failure in a red full run.

A full run uses the `full` plan (every unit, architecture and integration shard, lint, static,
privacy, perf, smoke and five macOS native shards), CodeQL and `npm audit --omit=dev --audit-level=high`.
Its `full` job folds those results with the coverage result and writes the SHA and verdict to the run summary. A green full
run is that job's success in a staging push or dispatched `full.yml` run at exactly that commit.

Staging and staging-to-main releases run the full portable check: three unit shards, two architecture shards, thirty
integration shards, lint, static, privacy, perf and smoke. Ready Staging and Production pull
requests include perf and smoke even for Markdown-only changes. Both jobs install Chromium,
build the dashboard and use tmpfs; smoke runs `npm run test:smoke`, perf runs `npm run test:perf`.
Draft Staging and Production pull requests run lint, static, privacy and affected unit shards.
Manual releases omit perf and smoke and select all routine and native suites.
Full CI merges Ubuntu and macOS coverage artifacts and enforces the configured floors through `scripts/ci/full-coverage.ts`.

For a `development`-to-`staging` pull request, GitHub runs the portable plan and `full-proof`.
`full-proof` passes without a full run because the push to `staging` runs it.

Task pull requests merge into `development`. Unfinished features gain their navigation entry and route in their last task. A full run never gates a ticket merge: a ticket lands with green task CI and any required PUSH verdict for its head. Each staging full-run failure gets a fix-forward ticket linked to the run. A staging-to-main release passes `full-proof` only when the staging head, or one of its
parents, has a green full run and carries exactly the staging head's tree. The main-to-staging
sync passes without a full run because main moves only through the production gate.

Production retains its five macOS native shards on hotfix and manual releases, selected native unit and
integration proofs, and isolated single-worker serial and storage groups. Native integration
first verifies full Chromium through `scripts/test/chromium-preflight.ts`; setup has no retries.
CI takes Node from `.node-version`, caches npm and preserves test timeouts, RAM and time-scale
budgets. The [check rules](../../AGENTS.md#testing-instructions) own placement and release authorization.
CodeQL runs in the full run, on hotfix pull requests and on pushes to main; `npm audit
--omit=dev --audit-level=high` runs in the full run and on main pull requests. CodeQL default
setup must be off.

The `staging` gate needs `names`, `checks` and `full-proof`; `production` needs `checks`,
`codeql`, `dependencies` and `full-proof`, requires `full-proof` for `staging` heads and `codeql`
for `hotfix/*` heads, and refuses any other head.
Gates fail for any failed or cancelled dependency. Shared proof verification rejects missing
outcomes and requires exactly skipped results for legitimate omissions. The fast callers verify
the shared plan and job results in their `development` gate. The fast kind skips the shared
`unit` job and suite summaries. Other kinds retain both.

Development PRs use separate per-PR concurrency groups for metadata and fast checks. Staging
and Production use per-workflow, per-PR concurrency keys. New Task pushes supersede older pushes
on the same branch.
Development has no shared runner lane. Staging admits its complete reusable call through the `ci-runners` FIFO; Production uses
`release-runners`. Each queues with `queue: max` and `cancel-in-progress: false`, holding proofs,
perf, smoke and timing publication until the call finishes. Callees never reacquire admission.
GitHub admits at most 100 pending calls and cancels extra arrivals on overflow.

`scripts/test/ci-plan.ts` owns selection, proof, publication and timing-history policy. Timing
discovery enumerates registered IDs for `staging.yml` and `production.yml`,
orders successful histories newest first and excludes the current run. Unregistered workflows
are not queried. A valid absence of retained reports selects the committed seed; unexpected API
failures and failed downloads fail CI. All shards use the same immutable `ci-balancing` input.
Portable and release plans publish timings; fast plans reuse those timings without a publication job.
After proofs pass, the shared final job merges portable/native duration reports into inherited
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

Refresh the copy with `npm run profile:staging`. To repeat the workbook library import, use
`npm run profile:staging -- --source-person <production profile UUID>`. See the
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

`scripts/verify/privacy-synthetic.json` pins the paths and content digests of the two existing
synthetic document fixtures, and names source paths containing schema examples or
placeholder guidance. Its token digests identify existing synthetic IDs and redaction canaries from
those examples and tests. Both a known
token and a test or named source location are required; fixture directories are never exempt from
content checks. Two redaction-test credential canaries are pinned by exact token and file. Other credentials still fail in those files.
New values fail even in test text; changing an approved binary fixture also fails. Changes to this
list require independent review of synthetic provenance; do not generate allowances from unreviewed findings.

The [security rules](../../AGENTS.md#security-considerations) also require inspecting staged prose and images.
