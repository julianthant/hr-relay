# Architecture checks

Architecture tests enforce repository invariants over the checkout through the Vitest architecture
project. GitHub Actions discovers `*.test.ts` below this directory. The inventory in
[`docs/guard-inventory.json`](../../docs/guard-inventory.json) records each guard and its rule owner.

| Check | Entry |
| --- | --- |
| Test discovery and inventory | `tooling/guard-manifest.test.ts` reconciles the configured project, guard files, and inventory. |
| Source layout | `tooling/module-interface-lock.test.ts`, `tooling/source-size-ceilings.test.ts`, and `tooling/folder-guides.test.ts` check module interfaces, size ceilings, and folder documentation. |
| Browser and workflow contracts | `dashboard/dashboard-wire-boundary.test.ts`, `workflow-kit/descriptor-coverage.test.ts`, and `workflow-kit/strict-boundary-schemas.test.ts`. |
| Run, runtime, and storage boundaries | `runs/operator-mutation-admission.test.ts`, `runtime/driver-lease-boundary.test.ts`, and `storage/sqlite-authority-boundary.test.ts` cover their corresponding entry points. |
| Source enumeration | Import `support/helpers/guard-files.ts` to scan repository-visible paths without generated or ignored scratch files. |

Put the check in its rule owner's directory and register it in the same change. Exercise the same
audit against the repository, a planted violation, and a compliant control. Read the
[guard policy](../../docs/reference/guards-and-tests.md) for existing guard boundaries and CI
selection.

For changes here, confirm the new or affected `*.test.ts` and `tooling/guard-manifest.test.ts` in the
architecture shards of the task's GitHub Actions run.

## Baselines

Use the matching guard and baseline for the finding.

| Guard | Baseline |
| --- | --- |
| [Source size](tooling/source-size-ceilings.test.ts) | [Physical lines and class methods](tooling/helpers/source-size-ceilings.json) |
| [Shape lint](tooling/shape-lint.test.ts) | [Oxlint and shape-arm counts by rule and path](tooling/helpers/shape-baseline.json) |
| [Dead code](tooling/dead-code.test.ts) | [Knip findings by issue kind and path](tooling/helpers/dead-code-baseline.json) |
| [Duplication](tooling/duplication.test.ts) | [jscpd duplicated lines by path](tooling/helpers/duplication-baseline.json) |
| [Touched-file comments](tooling/touched-file-comments.test.ts) | [Kept comments by path and exact text](tooling/helpers/kept-comments.json) |
| [Loosened assertions](tooling/loosened-assertions.test.ts) | [Operator rulings by file, title and source line](tooling/helpers/loosened-assertion-rulings.json) |
| [Catalogued errors](models/cataloged-errors.test.ts) | [Classes assignable to `Error` with their own `code` by path](tooling/helpers/cataloged-errors-baseline.json) |

- Keep every recorded value equal to the checkout's measurement. On checks targeting `development`,
  keep each entry and each rule or size-kind total at or below its value at the merge base with
  `origin/development`. Checks on the `development` branch use the first parent.
- A ticket may lower or remove entries in all four baselines above without asking, including
  `duplication-baseline.json`, for findings its own changes resolve. Set each entry to the lower
  number reported by the guard. Remove an entry when the finding reaches zero, the source-size
  item meets its budget or the item is gone. Ask the operator before adding any entry.
- Follow the [root baseline rules](../../AGENTS.md#code-shape) for ownership and the PR body. Validate
  the lowered entries in the architecture shards of task CI.
- Adding a kept comment requires an operator ruling. Record the verified source for the fact in
  the PR body.
- Remove a consumed loosened-assertion ruling in the PR that uses it or in a follow-up PR after
  it lands.
