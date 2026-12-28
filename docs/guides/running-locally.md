# Running Relay locally

How to start the dashboard and which commands the repository offers.

Relay is built around one HR team's systems and needs UC San Diego accounts to do anything real, so
most people read the code instead of running it. It needs Node.js 26.14.0 or later.

## Start the dashboard

Run these production commands from the clean, detached
[production worktree](../../scripts/release/README.md#move-production-to-its-own-checkout)
at a release tag on `origin/main`.

```bash
npm install
npm run web:build
npm run dashboard:prod
```

Open `http://127.0.0.1:3938` after the server starts. `dashboard:prod` runs under plain Node. It
takes the profile's launcher lock, rebuilds the backend bundle under it in a short-lived child and
serves the production bundle. A second start prints the same address instead of rebuilding.

In a staging, development or [branch checkout](../../scripts/profiles/README.md#branch-profiles),
run `npm run app` to open that copy in its own window. Close the window or press Ctrl+C to stop
both. To use a browser instead, run `npm run dashboard` and open the printed Vite address. To
start the services separately,
run `npm run backend` and `npm run web` in separate terminals in that checkout.
To rehearse Person Lookup with synthetic workers, follow [Interactive sample](#interactive-sample).
For sample data on any non-production branch, run `npm run app -- --seeded` or
`npm run dashboard -- --seeded`. The window always shows this checkout, so it does not take
`--ref`. The first `npm run app` in a checkout downloads Electron.
On Windows, follow the [Windows guide](windows.md).

## Interactive sample

Run `npm run dashboard -- --seeded --interactive` on any non-production branch and open the printed
Vite address. Person Lookup runs in real local workers over synthetic people. It opens no UCPath or
CRM page and keeps its data in temporary storage.

Start Person Lookup with one of these names. The first and last name match in either order.

| Search | Result |
| --- | --- |
| `Synthetic Sam` | Found in UCPath and CRM |
| `Synthetic Dana` | Found after 45 seconds in each system, which leaves time to pause or cancel |
| `Synthetic Ivy` | Fails the first UCPath lookup and succeeds on the next one |
| `Synthetic Nobody` | Found in neither system |
| Any other name or employee ID | Found as `Synthetic Guest` unless it belongs to another sample person |

You can queue, pause, resume, cancel, bump, retry, rename and delete the runs you start. You can
follow their logs and add, pause, resume, stop, retry or remove Person Lookup workers. The runs
already in the history are samples and never execute.

The sample refuses other workflows, workbooks, test subjects, uploads, settings changes, accounts,
Duo and the Assistant. It has no simulated preview for them. The sample is not verified on Windows.

## CLI profile

The CLI defaults to production even in a task worktree. In a dedicated shell, select the copy
before running any CLI command.

- For an installed copy, unset `RELAY_BRANCH_BINDING` and export `RELAY_RUNTIME_PROFILE=staging`
  or `RELAY_RUNTIME_PROFILE=development` to match the copy.
- For a branch, find the entry in the [registry](../reference/clock-config-secrets.md#branch-profiles)
  under `profiles` whose `binding.branch` matches the full checkout branch. Stop if it is missing
  or marked for removal. Export `RELAY_RUNTIME_PROFILE=branch:<branch>` with that branch name.
  Export `RELAY_BRANCH_BINDING` as the JSON object containing that entry's `id` and `binding`.

Run `npm run cli -- phase` and confirm the ports and browser session namespace match the copy.
Stop on a mismatch. Keep that shell for the copy's CLI commands.

## Commands

| Command | What it does |
| --- | --- |
| `npm run dashboard` | Start both services in a staging, development or branch checkout |
| `npm run backend` / `npm run web` | Start either service in a staging, development or branch checkout |
| `npm run dashboard:prod` | Build and serve the production bundle |
| `npm run web:build` | Build the dashboard bundle into `dist/` |
| `npm run build:backend` | Bundle the backend into `dist/backend/` |
| `npm run app` | Start both services and open them in the Electron window in a staging, development or branch checkout |
| `npm run app:package:mac` | Build ad-hoc-signed arm64 and x64 DMGs and ZIPs in `dist/mac-package/` |
| `npm run app:package:mac:update-pair` | Build two arm64 packages that trust a one-run key, with build 2 signed as build 1's update, in `dist/mac-update-pair/` |
| `npm run cli` | The command-line entry, [`src/cli.ts`](../../src/cli.ts) |
| `npm run typecheck` / `npm run lint` | Type and lint the whole repository |
| `npm run test:unit` | Unit tests |
| `npm run test:integration` | Integration tests |
| `npm run test:architecture` | The [architecture guards](../engineering/code-quality.md) |
| `npm run test:perf` | Performance checks |
| `npm run test:smoke` | Playwright smoke tests of the dashboard |
| `npm run docs:check` | Markdown lint and link check for `README.md` and `docs/` |
| `npm run privacy:check` | The privacy scan |
| `npm run names:check` | The branch and title check |
| `npm run release` | The production release command; it defaults to a dry run |

## Where the tests live

Tests mirror the source tree under [`tests/`](../../tests): the tests for a file under
`src/backend/` live at the same path under `tests/backend/`, as `<module>.test.ts` and
`<module>.integration.test.ts`. Day to day the suites run in GitHub Actions rather than on a
laptop. The [guards and tests reference](../reference/guards-and-tests.md) explains how they are
selected.
