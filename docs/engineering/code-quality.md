# Code quality

How the codebase stays clean when agents write most of it.

Agents write a lot of code quickly, so the rules that matter are tests, not advice. A change that
breaks one fails CI and cannot merge. The repository has more than 2,000 test files and about 100
registered architecture guards.

## The gates a change passes

![A coder pushes. Task CI runs lint, static checks, the privacy scan, tests, the architecture guards and the docs check on every push. A reviewer on a different model then judges that exact commit. The pull request merges itself on its required checks, and the full-suite runner runs every test file after each merge into development.](../images/quality-gates.svg)

| Gate | What it checks |
| --- | --- |
| Lint | Oxlint with type-aware rules and zero warnings allowed. |
| Static | Typecheck and build. |
| Privacy | No personal data, local paths, account names or secrets in anything published. |
| Unit and integration tests | Behavior. Task CI runs the integration shards the change affects; the full-suite runner runs all of them. |
| Architecture guards | The structure rules below. |
| Docs | Markdown lint and a link check over `README.md` and `docs/`. |
| Review | A reviewer on a different model judges the exact commit. See [the agent loop](agent-loop.md). |
| Full suite | Every test file after each merge into `development`, on the full-suite runner. |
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
line count. The budgets are in [`AGENTS.md`](../../AGENTS.md#code-shape).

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

- The reviewer is never the coder's model, and its verdict names one commit.
- Stale documentation is a finding. A change updates the pages that describe it in the same pull
  request.
- After a merge from `development`, Fleet carries the verdict forward only as the
  range-diff rule in [`AGENTS.md`](../../AGENTS.md) allows: the ticket's own diff is unchanged, apart
  from conflict resolution in the three files that rule names.

The [guards and tests reference](../reference/guards-and-tests.md) has the full rules, and
[`AGENTS.md`](../../AGENTS.md) is what the agents read.
