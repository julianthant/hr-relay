# The agent loop

How the coordinator takes a ticket from an Orca worktree to a reviewed pull request.

1. **Assign the ticket.** Start one Orca worker per worktree from `origin/development` on
   `task/<feature>/<lane>`. Give the worker the outcome, owned paths, checks and stop condition.
2. **Prepare the change.** As the worker, record decisions and reasons, update tests and docs,
   and run the [publication checks](../../AGENTS.md#setup-commands). Run tests, lint and
   typecheck only in GitHub Actions. Push the branch and send the coordinator the full SHA,
   PR draft and any unrun checks. Escalate blockers and repeated failures to the coordinator.
3. **Open a draft PR.** As the coordinator, target `development`. Put `Closes #<n>` on its own line
   when the PR closes an issue. Read CI once with `gh pr checks <number>`. Read failed logs
   with `gh run view <run-id> --log-failed`. Do not poll.
4. **Review the head.** Start one independent reviewer, on a different model where possible.
   For UI changes, wait for green CI before starting the reviewer. Have the reviewer judge
   the rendered interface. The reviewer checks the exact commit against the ticket and
   [repository rules](../../AGENTS.md) without editing it and answers
   `REVIEW VERDICT: PUSH <sha>` or `REVIEW VERDICT: FIX <sha>` with findings.
5. **Resolve and merge.** Return failures to the worker. Every new commit needs fresh checks
   and review. The coordinator marks the PR ready and enables auto-merge only after a PUSH
   for the current head. Merge requires green [checks](branches-and-checks.md) on that head.
   Clean up the branch and worktree after merge.

Wait for operator approval of designs and wording. Workflow behavior changes need a live dry run
and operator sign-off. Keep submissions and finalization disabled during verification.
The operator previews staging and alone starts a [production release](../../scripts/release/README.md).
