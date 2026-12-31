# Verify feature map

One file per feature. Each gives the entry point, how to drive it and what a passing dry run shows. Source status is `config/dashboard-workflow-sources.json`: a workflow absent from it does not appear in the served app and has nothing to prove there.

| Feature | Source | File |
| --- | --- | --- |
| Person Lookup | served | [person-lookup.md](person-lookup.md) |
| Search Smart HR Transactions | served | [ucpath-transaction-lookup.md](ucpath-transaction-lookup.md) |
| Separations | served | [separations.md](separations.md) |
| Onboarding | served | [onboarding.md](onboarding.md) |
| I-9 Check and child Lookup | served parent; live acceptance blocked | [i9-check.md](i9-check.md) |
| Emergency Contact (OCR) | served | [emergency-contact-ocr.md](emergency-contact-ocr.md) |
| Assistant | served | [assistant.md](assistant.md) |
| Workspace and Duo | served | [sign-up.md](sign-up.md) |
| Work Study | served | [work-study.md](work-study.md) |

## Choose the checkout

Follow [Launch](../SKILL.md#launch) in the ticket worktree. Create its branch profile if needed
and use the copy launcher's printed session for live checks. Use `npm run dashboard -- --seeded`
only for screens that need no real system.

## Staging pass

Run this pass from the isolated staging checkout before the `staging`-to-`main` pull request.
Use [the copy launcher](../SKILL.md#open-the-workspace) there and follow the
feature guides to verify each outcome and record the run IDs on the copy.

| Feature | Run mode |
| --- | --- |
| [Person Lookup](person-lookup.md) | Ordinary read-only mode with `person-lookup-canary` |
| [Search Smart HR Transactions](ucpath-transaction-lookup.md) | Ordinary read-only mode |
| [Separations](separations.md) | `dryRun=true` |
| [Onboarding](onboarding.md) | `dryRun=true` |
| [Emergency Contact (OCR)](emergency-contact-ocr.md) | `dryRun=true` |
| [Work Study](work-study.md) | `dryRun=true` |
| [I-9 Check](i9-check.md) | `dryRun=true` when live acceptance is cleared. Record it as blocked until then. |
