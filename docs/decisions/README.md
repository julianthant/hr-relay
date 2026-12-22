# Product and engineering decisions

Read the decision for the area you are planning or reviewing. Current implementation contracts
live in the [reference docs](../README.md#reference). Dashboard presentation lives in
[DESIGN.md](../../DESIGN.md).

| Decision | Scope |
| --- | --- |
| [One-window dashboard performance](dashboard-one-window-performance.md) | Performance acceptance and stress tests. |
| [Dashboard startup speed](dashboard-startup-speed.md) | Startup proofs, the exact-image receipt and the ready target. |
| [Desktop release signing](desktop-release-signing.md) | Packaging and update trust. |
| [Fresh workspace testing](profiles-fresh-account-testing.md) | Workspace creation and OS credential storage. |
| [One person per installation](profiles-one-person-per-installation.md) | Who Relay opens at start and what guards their data. |
| [Onboarding in operator requests](profiles-onboarding-terminology.md) | Profile setup and the HR hire workflow. |
| [Workflow spreadsheet output](spreadsheets-workflow-output.md) | Library publication and exports. |
| [Operation-scoped storage proofs](storage-operation-scoped-proofs.md) | Storage locks, proof reuse and publication. |
| [Stopped-store witness](storage-stopped-store-witness.md) | How startup proves what a lost database held. |
| [Restore only when unusable](storage-restore-only-when-unusable.md) | Startup repair, profile holds and restore proof. |
| [Windows local launcher](windows-local-launcher.md) | Distribution on managed Windows devices. |
| [Worker sign-in hold](workers-sign-in-hold.md) | Worker replacement and queued members after a sign-in failure. |
