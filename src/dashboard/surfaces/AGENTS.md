# Dashboard surfaces

Surface components render the operator's served state and dispatch actions through the app's
composition. Import the feature entry from the app or the sibling model for its presentation state.

| Surface | Entry |
| --- | --- |
| Shell and assistant | `shell/hub-shell.tsx` renders the loaded shell, `shell/assistant-launcher.tsx` owns its entry control, `shell/assistant-launcher-place.ts` owns where that control sits, and `notifications/notification-rail-model.ts` supplies the notification rail model. |
| Queue and Logs | `queue/queue.tsx` and `run-detail/log-panel.tsx`. Read `queue/queue-model.ts` and its private `queue/queue-*-model.ts` parts or `run-detail/log-panel-model.ts` for presented states. |
| Confirm and intake | `run-start/run-start.tsx` and `run-start/run-launch.tsx` drive Confirm and launch presentation. `intake/intake.tsx` renders roster review and `intake/intake-command-model.ts` owns command verification. |
| Settings | `settings/settings.tsx` renders Settings routes with the state and draft models under `settings/`. |
| Explorer and Analytics | `explorer/explorer.tsx` and `activity/activity.tsx` supply pages to `../app/dashboard-takeovers.tsx`. |
| Sessions and Spreadsheets | `sessions/session-panel.tsx` renders the session panel, and `spreadsheets/spreadsheet-editor-model.ts` owns shared editor state and save result matching. |

Use the app's served projection and resource identity for all surface joins. Keep loading, empty,
stale, refusal, and uncertain states explicit in the sibling model. Use exact run and resource
keys when handing navigation back to the app.

## Checks

Select the affected files in GitHub Actions.

- Shell and queue: `tests/dashboard/surfaces/shell/hub-shell.test.ts` and
  `tests/dashboard/surfaces/queue/queue.test.ts`.
- Run Detail and Confirm: `tests/dashboard/surfaces/run-detail/log-panel.test.ts` and
  `tests/dashboard/surfaces/run-start/run-start.integration.test.ts`.
- Intake and Settings: `tests/dashboard/surfaces/intake/intake-command-model.integration.test.ts`
  and `tests/dashboard/surfaces/settings/settings-model.test.ts`.
