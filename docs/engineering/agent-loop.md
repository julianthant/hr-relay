# The agent loop

How a ticket becomes merged code without me writing or merging it.

I build Relay with a team of coding agents. I decide what gets built and I sign off on anything
that touches a real record. The agents write, review and merge the code. Between late October and
early December 2026 this loop merged more than 1,100 pull requests into `development`.

![I tell the orchestrator what I want. The orchestrator opens a planner, and the planner writes the tickets on GitHub. A framework named fleet has three parts that stay in sync. Tracking is the only part that reads GitHub, about every three seconds, and it streams every project to the roadmap page. The ticket store holds tickets, stages and leases. The loop checks about once a minute, starts a coder on each ready ticket and restarts one whose lease has died. The coder writes the ticket's change and renews a 15-minute lease. It pushes and hands the round back to the loop. Task CI runs on every push, and a red run goes back to the coder. On a green commit the loop starts a reviewer agent, a different model, which judges that commit and answers FIX or PUSH. On a PUSH the loop merges development, opens a pull request that merges itself into development, and cleans up after the merge. After each merge into development, the full-suite runner runs every test file. A red run goes to the orchestrator, which files a fix ticket for each failure. A green one lets me preview staging and release to main. The release is tagged and signed, and the Electron app receives the update request.](../images/agent-loop.svg)

## The roles

| Role | What it does |
| --- | --- |
| Operator (me) | Says what to build, approves designs and live dry runs, and starts every production release. |
| Orchestrator | An agent I talk to. It opens a planner for new work, files a fix ticket for each full-suite failure and brings me the decisions that are mine. It hears only decisions, not progress, and writes no code. |
| Planner | An agent the orchestrator opens. It works out the design with me and writes the tickets. It writes no code. |
| Tracking | The only part that reads GitHub, about every three seconds. Everything else reads from it, and it streams every project to the roadmap page. |
| Ticket store | Holds each ticket's stage and its lease. |
| Loop | Checks about once a minute. It starts a coder on each ready ticket and restarts a coder whose lease has died. When a coder ends its round with `fleet done`, it takes the coder's lease, parks the terminal and owns CI, review and landing from there. |
| Coder | Owns one ticket's code in one worktree from the first read until it pushes. It decides scope itself and names each path outside the ticket, with its reason, in the pull request body. It measures a timing number the ticket's acceptance names. It pushes only its own `task/**` branch and ends the round with `fleet done`. It renews a 15-minute lease while it works, and `fleet done` hands the lease to Fleet. Fleet watches CI, starts the reviewer, merges development, opens the pull request and cleans up. |
| Reviewer | Started by the loop on a green commit, and always a different model from it. It judges one exact commit against the ticket and answers PUSH or FIX. It edits nothing. |

The coders and reviewers are Claude Code, Codex and Gemini sessions. Which tool takes which ticket
changes with the work; the pairing rule does not.

## One ticket, start to merge

1. **Ticket.** I tell the orchestrator what I want. It opens a planner, and the planner writes
   the tickets. A ticket is a GitHub issue on the project board. It names the outcome, the paths
   the coder owns, the checks, the stop condition and the coder and reviewer for it. Any open
   ticket with no open blocker is ready.
2. **Loop, claim and worktree.** A ticket does not go straight to a coder. The loop sees it is
   ready, claims it so two coders can never hold it, and starts a coder in a fresh worktree on
   `task/<feature>/<lane>`, branched from `development`. The coder renews its lease as it works.
   If the lease runs out, the loop starts a fresh coder from the last one's notes.
3. **Code.** The coder decides scope itself, records each decision with its reason and names each
   path outside the owned paths in the pull request body. It asks only for sign-in or Duo, a live
   run on real data or a production release. New behavior starts with a failing test.
4. **Task CI.** Every push runs the fast plan on that commit: lint, typecheck and build, the
   privacy scan, unit and architecture shards, and only the integration shards the change affects.
   The loop watches the run. A red run goes back to the coder to fix.
5. **Review.** On a green commit the loop starts a reviewer for that exact commit. The reviewer reads the commit against the ticket and the repository's rules and
   answers `REVIEW VERDICT: PUSH <sha>` or `REVIEW VERDICT: FIX <sha>` with findings.
6. **FIX rounds.** The coder fixes every blocking finding and pushes. The loop watches CI and asks again.
   A verdict covers one commit, so a new commit needs a new verdict unless Fleet carries the PUSH forward under the range-diff rule in [`AGENTS.md`](../../AGENTS.md). A coder whose fixes keep failing
   on the same problem runs `fleet escalate`. An advisor on a stronger model diagnoses the failure and gives the coder a fix plan.
   If the fixes still fail, Fleet hands the worktree to a coder on that stronger model.
7. **Merge.** The loop merges `development`, carries a PUSH forward only as the range-diff rule in [`AGENTS.md`](../../AGENTS.md) allows and opens a pull request whose body says `Closes #<issue>` with auto-merge on. GitHub merges it when the required checks pass. Nobody merges by hand, and nothing
   is pushed straight to `development`, `staging` or `main`.
8. **Clean up.** The loop removes the worktree and the branch after the merge.

## After the merge

- **Full suite.** After each merge into `development`, the full-suite runner runs every test file.
- **Fix tickets.** If the full suite is red, the orchestrator files a ticket for each failure, linked
  to the run. Each fix goes through the same loop.
- **Release check.** The pull request into `main` runs every unit, architecture and integration
  shard, perf, smoke, native macOS proofs, the coverage floors, CodeQL and `npm audit`.
- **Staging.** I preview staging myself.
- **Release.** On my go, the [release command](../../scripts/release/README.md) merges, tags `main`
  and restarts production. The tagged release is signed, and the Electron app receives the update
  request.

## Why it is fast

- Tickets run in parallel, each in its own worktree, and merge directly into `development`.
- A ticket declares its owned paths, so two coders rarely edit the same file.
- Task CI runs only the integration shards a change affects, and the pull request reuses the
  result from the push at the same commit.
- A verdict is bound to a commit hash, so "reviewed" and "green" always describe the same code.
- An agent near its context limit writes a handoff, and a fresh session continues from it.

## What runs today

The loop, the ticket store and tracking are one framework named `fleet`, in
[`agentic-loop`](https://github.com/julianthant/agentic-loop). It works for any codebase, and one
roadmap page shows every project. This page describes it. It runs live: tracking reads GitHub, the loop starts coders, and after
`fleet done` it watches task CI, starts the reviewer and lands the ticket. The full suite and the
release work as described.

[`dot-agents`](https://github.com/julianthant/dot-agents) holds what the agents read: the skills,
hooks and instructions they load on every machine.

## What stays with me

- What gets built, and in what order.
- Designs and wording, which I preview before they merge.
- Any workflow that changes real records. It waits for a live dry run and my sign-off.
- Every production release.

The rules the agents follow are in [`AGENTS.md`](../../AGENTS.md). The checks behind each step are
in [branches and checks](branches-and-checks.md), and the guards that keep the code clean are in
[code quality](code-quality.md).
