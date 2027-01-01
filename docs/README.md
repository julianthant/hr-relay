# Documentation

Every page in `docs/` and the one job each has. Start with the [repository README](../README.md) for
the short version. To write or edit a page, follow the [style guide](style-guide.md).

## Product

What Relay does, in the operator's words.

| Page | Its job |
| --- | --- |
| [Workflows](product/workflows.md) | What a workflow is, which ones exist and how parents delegate to children. |
| [How a run works](product/how-a-run-works.md) | One run from Start to result, the run states and the write sequence. |
| [Scanned forms and review](product/scanned-forms.md) | How PDFs are read and approved before any workflow uses them. |
| [The Assistant](product/assistant.md) | What the assistant panel can do and what it needs from the operator before it acts. |
| [Spreadsheets](product/spreadsheets.md) | Import a spreadsheet, map columns and start runs from saved rows. |
| [Storage and backups](product/storage.md) | Where data lives, per-person stores, backups and upgrades. |
| [Sign-in and Duo](product/sign-in-and-duo.md) | The two sign-ins and how Fast Duo answers Duo prompts without a phone. |
| [The desktop app](product/desktop-app.md) | The Electron shell and Mac updates. |

## Design

| Page | Its job |
| --- | --- |
| [Architecture](architecture.md) | Why Relay is designed this way, with links into the source. |

## Decisions

| Page | Its job |
| --- | --- |
| [Product and engineering decisions](decisions/README.md) | Which decision to read for the area you are planning or reviewing. |
| [One-window dashboard performance](decisions/dashboard-one-window-performance.md) | The window count for performance acceptance and stress tests. |
| [Desktop release signing](decisions/desktop-release-signing.md) | How Relay signs and verifies Mac releases. |
| [Fresh-account testing](decisions/profiles-fresh-account-testing.md) | How to test a fresh Relay profile with the existing OS account. |
| [One person per installation](decisions/profiles-one-person-per-installation.md) | Who Relay opens at start and what guards their data. |
| [Onboarding in operator requests](decisions/profiles-onboarding-terminology.md) | When onboarding means profile setup or the HR workflow. |
| [Workflow spreadsheet output](decisions/spreadsheets-workflow-output.md) | Where workflows publish spreadsheets and how operators export them. |
| [Operation-scoped storage proofs](decisions/storage-operation-scoped-proofs.md) | When storage verification can be shared within an operation. |
| [Stopped-store witness](decisions/storage-stopped-store-witness.md) | How startup proves what a lost database held. |
| [Windows local launcher](decisions/windows-local-launcher.md) | How Relay runs on managed Windows devices. |

## Engineering

How the code gets written, checked and merged.

| Page | Its job |
| --- | --- |
| [The agent loop](engineering/agent-loop.md) | How a ticket becomes merged code through coder and reviewer agents. |
| [Code quality](engineering/code-quality.md) | The gates, ceilings, guards and coverage floors that keep the code clean. |
| [Branches and checks](engineering/branches-and-checks.md) | Branch protection, the CI workflows, required checks and the privacy check. |

## Guides

Steps for one task.

| Page | Its job |
| --- | --- |
| [Running Relay locally](guides/running-locally.md) | How to start the dashboard, with the command list. |
| [Running Relay on Windows](guides/windows.md) | The Windows launcher. |
| [Workflow authoring](guides/workflow-authoring.md) | Write or change a workflow, with a worked example and the coding agents' skill. |

## Reference

Current contracts, read by the agents before they change the matching code. Each page is the one
owner of its rules.

| Page | Its job |
| --- | --- |
| [Terminology](reference/terminology.md) | What the project's words mean. |
| [Codebase map](reference/codebase-structure.md) | Which folder owns what, for source, tests and docs. |
| [Workflow model](reference/workflow-model.md) | How workflows are declared and compiled. |
| [Task contract](reference/task-contract.md) | What a task declares and returns. |
| [Execution and sessions](reference/execution-and-sessions.md) | Workers, browser sessions and Duo. |
| [Fast Duo](reference/fast-duo.md) | The Duo extension's entry points, credentials and enrollment contract. |
| [Write safety](reference/write-safety.md) | The contract for every external write. |
| [Operator trust](reference/operator-trust.md) | Receipts and the evidence behind them. |
| [Clock, configuration and secrets](reference/clock-config-secrets.md) | Time, settings, environment and credentials. |
| [Stores](reference/stores.md) | The catalog of every store and its bindings. |
| [Data intake and Edit Data](reference/data-intake-and-edit-data.md) | Rosters, scanned forms and review. |
| [Frontend and backend integration](reference/frontend-backend-integration.md) | How the dashboard talks to the backend. |
| [Dashboard surfaces](reference/dashboard-surfaces.md) | The contract for each dashboard screen. |
| [Guards and tests](reference/guards-and-tests.md) | Test layers, selection, guards and coverage policy. |

## Other files

| Path | Contents |
| --- | --- |
| [`guard-inventory.json`](guard-inventory.json) | Every registered guard with its owner and reason. A test reads it. |
| `images/` | The dashboard screenshots from `npm run dashboard -- --seeded`, and SVG diagrams. |
