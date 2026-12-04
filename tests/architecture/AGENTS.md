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
