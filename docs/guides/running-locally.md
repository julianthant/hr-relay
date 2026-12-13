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

In a staging or development checkout, run `npm run dashboard` and open the Vite address it
serves. Use `npm run backend` and `npm run web` to start the two services in separate terminals
in that checkout. In a task worktree, run `npm run preview -- --scenario everyday` for sample data.
On Windows, follow the [Windows guide](windows.md).

## Commands

| Command | What it does |
| --- | --- |
| `npm run dashboard` | Start both services in a staging or development checkout |
| `npm run backend` / `npm run web` | Start either service in a staging or development checkout |
| `npm run dashboard:prod` | Build and serve the production bundle |
| `npm run web:build` | Build the dashboard bundle into `dist/` |
| `npm run build:backend` | Bundle the backend into `dist/backend/` |
| `npm run app` | Open the dashboard in the Electron shell |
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
