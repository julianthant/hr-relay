# The agent loop

How a ticket becomes merged code without me writing or merging it.

I build Relay with a team of coding agents. I decide what gets built and I sign off on anything
that touches a real record. The agents write, review and merge the code. Between late October and
early December 2026 this loop merged more than 1,100 pull requests into `development`.

![The operator writes a ticket. The sweep, a script that runs every few minutes, starts a coder agent on it and later a reviewer agent. The coder works in its own worktree and pushes. Task CI runs on every push, and a red run goes back to the coder. The reviewer, a different model, judges the green commit and answers FIX or PUSH. A PUSH opens a pull request that merges itself into development. When development is pushed to staging, a full run covers every suite. If it is red, the orchestrator files a fix ticket for each failure. If it is green, the operator previews staging and releases to main.](../images/agent-loop.svg)

## The roles

| Role | What it does |
| --- | --- |
| Operator (me) | Decides what gets built, approves designs and live dry runs, and starts every production release. |
| Orchestrator | An agent that works the questions, stuck tickets and rulings that need judgment, files a fix ticket for each full-run failure and brings me the decisions that are mine. It writes no code. |
| Sweep | A script that runs every few minutes. It reads the project board, starts a coder on each ready ticket, starts a reviewer when a coder asks for one, relays the verdict and cleans up after a merge. |
| Coder | Owns one ticket in one worktree, stays inside the paths the ticket names and pushes only its own `task/**` branch. |
| Reviewer | Always a different model from the coder. It judges one exact commit against the ticket and answers PUSH or FIX. It edits nothing. |

The coders and reviewers are Claude Code, Codex and Gemini sessions. Which tool takes which ticket
changes with the work; the pairing rule does not.

## One ticket, start to merge

1. **Ticket.** A GitHub issue on the project board names the outcome, the paths the coder owns,
   the checks, the stop condition and the coder and reviewer for it. Any open ticket with no open
   blocker is ready.
2. **Claim and worktree.** The sweep claims the ticket, so two coders can never hold it, and starts
   a coder in a fresh worktree on `task/<feature>/<lane>`, branched from `development`.
3. **Code.** The coder stays inside the owned paths and asks before it touches anything else. New
   behavior starts with a failing test.
4. **Task CI.** Every push runs the fast plan on that commit: lint, typecheck and build, the
   privacy scan, unit and architecture shards, and only the integration shards the change affects.
   A red run goes back to the coder.
5. **Review.** On a green commit the coder posts `Review request: <sha>` on the ticket. The
   reviewer reads that commit against the ticket and the repository's rules and answers
   `REVIEW VERDICT: PUSH <sha>` or `REVIEW VERDICT: FIX <sha>` with findings.
6. **FIX rounds.** The coder fixes every blocking finding, pushes, waits for green and asks again.
   A verdict covers one commit, so a new commit needs a new verdict. A third FIX goes to the
   orchestrator for a ruling instead of a fourth round.
7. **Merge.** The coder opens a pull request whose body says `Closes #<issue>` and turns on
   auto-merge. GitHub merges it when the required checks pass. Nobody merges by hand, and nothing
   is pushed straight to `development`, `staging` or `main`.
8. **Clean up.** The worktree and the branch are removed after the merge.

## After the merge

- **Full run.** When `development` is pushed to staging, a full run covers every unit,
  architecture and integration shard, perf, smoke, native macOS proofs, CodeQL and `npm audit`.
  The pull request into `staging` passes only with a green full run of the same content.
- **Fix tickets.** If the full run is red, the orchestrator files a ticket for each failure, linked
  to the run. Each fix goes through the same loop.
- **Staging.** I preview staging myself.
- **Release.** On my go, the [release command](../../scripts/release/README.md) merges, tags `main`
  and restarts production.

## Why it is fast

- Tickets run in parallel, each in its own worktree, and merge directly into `development`.
- A ticket declares its owned paths, so two coders rarely edit the same file.
- Task CI runs only the integration shards a change affects, and the pull request reuses the
  result from the push at the same commit.
- A verdict is bound to a commit hash, so "reviewed" and "green" always describe the same code.
- An agent near its context limit writes a handoff, and a fresh session continues from it.

## What stays with me

- What gets built, and in what order.
- Designs and wording, which I preview before they merge.
- Any workflow that changes real records. It waits for a live dry run and my sign-off.
- Every production release.

The rules the agents follow are in [`AGENTS.md`](../../AGENTS.md). The checks behind each step are
in [branches and checks](branches-and-checks.md), and the guards that keep the code clean are in
[code quality](code-quality.md).
