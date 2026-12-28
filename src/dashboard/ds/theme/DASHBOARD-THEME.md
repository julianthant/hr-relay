# Dashboard theme tokens

This guide records the dashboard's palette and type scale. `dashboard-theme.css` holds every colour value
once per theme. `tokens.css` gives those values their `--ds-*` and shadcn names, each defined once, and holds
no colour of its own beyond the two sheet inks. Change a colour in `dashboard-theme.css` only.

## Palette

`data-demo-theme="light"` (also the root default) and `data-demo-theme="dark"` select the values. Each
name is also a Tailwind utility, such as `bg-ui-panel`, `text-ui-secondary` or `border-ui-stroke`.

| Token | Use it for | Light | Dark |
| --- | --- | --- | --- |
| `ui-canvas` | The page behind everything | `#f5f5f7` | `#0f0f11` |
| `ui-panel` | Panels, cards and lists | `#ffffff` | `#18181b` |
| `ui-raised` | Dialogs, menus, popovers, hover labels and toasts | `#ffffff` | `#212125` |
| `ui-fill` | Fields, soft buttons, wells and row hover | `#efeff2` | `#212125` |
| `ui-selected` | The chosen row or segment, and hover on a filled control | `#e6e6ea` | `#2a2a2f` |
| `ui-stroke` | Every hairline | `#e1e1e5` | `#2a2a2f` |
| `ui-stroke-control` | Unchecked boxes, radio buttons and switches that are off | `#86868c` | `#74747d` |
| `ui-primary` | Main text | `#1b1b1b` | `#e3e4e6` |
| `ui-secondary` | Supporting text | `#4d4d52` | `#bcbcc2` |
| `ui-muted` | Labels, times, metadata and placeholders | `#66666b` | `#9c9ca3` |
| `ui-info` | Buttons, links, focus and switches that are on | `#245d9e` | `#9dc4ff` |
| `ui-positive` | Done | `#16764a` | `#63d9a2` |
| `ui-warning` | Warnings and waits | `#865609` | `#f0bd61` |
| `ui-danger` | Errors | `#ab3232` | `#f18d8d` |

A dialog, menu, popover, hover label or toast stands on `ui-raised`. In the dark theme the names inside it
move one step up: `ui-panel` is `#212125`, `ui-fill` is `#2a2a2f`, `ui-selected` and `ui-stroke` are
`#333339`. A part therefore uses the same names on a page and in a dialog.

Bordered buttons and fields use `ui-stroke` on every side at rest, on hover and while open.
The fill, label, value, placeholder or icon identifies the control. Keep invalid and selected states
distinct. Keyboard focus adds a separate 2px `ui-info` outline with a 1px offset.

Using the palette test’s relative luminance formula, the hairline against panel / fill measures
1.30:1 / 1.14:1 in Paper Ink, 1.24:1 / 1.12:1 in Graphite and 1.28:1 / 1.14:1 in raised Graphite.
These decorative edges fall below 3:1. Never rely on the hairline alone to identify a control.
The focus outline reaches at least 5.38:1 across the tested surfaces. Keep `ui-stroke-control`
for semantic boundaries, where the palette test requires 3:1 against canvas, panel and fill.

A tag or a status mark takes its hue as text and the matching `--ui-tint-*` as fill: 10% of the
hue in the light theme and 14% in the dark theme, mixed into the panel. A control that rests on `ui-fill`
hovers to `ui-selected`. In a date field, only the hovered calendar button takes `ui-selected`.
The surrounding field stays on `ui-fill`.

Three older names remain. `ui-table` is `ui-panel` and exists only as a utility, such as `bg-ui-table`.
`ui-field` and `ui-hover` are `ui-fill`. Do not use them in new code.

Contrast of each text colour (WCAG ratio, at least 4.5). The page columns read canvas / panel / fill /
selected; the dialog column reads panel / fill / selected.

| Text | Light | Dark | Dark dialog or menu |
| --- | --- | --- | --- |
| `ui-primary` | 15.8 / 17.2 / 15.0 / 13.8 | 15.1 / 13.9 / 12.6 / 11.2 | 12.6 / 11.2 / 9.9 |
| `ui-secondary` | 7.7 / 8.4 / 7.3 / 6.8 | 10.1 / 9.4 / 8.5 / 7.6 | 8.5 / 7.6 / 6.6 |
| `ui-muted` | 5.2 / 5.7 / 5.0 / 4.6 | 7.0 / 6.5 / 5.9 / 5.2 | 5.9 / 5.2 / 4.6 |
| `ui-info` | 6.2 / 6.7 / 5.8 / 5.4 | 10.7 / 9.9 / 9.0 / 8.0 | 9.0 / 8.0 / 7.0 |
| `ui-positive` | 5.2 / 5.6 / 4.9 / 4.5 | 10.9 / 10.1 / 9.2 / 8.1 | 9.2 / 8.1 / 7.2 |
| `ui-warning` | 5.8 / 6.3 / 5.5 / 5.0 | 11.1 / 10.3 / 9.3 / 8.3 | 9.3 / 8.3 / 7.3 |
| `ui-danger` | 6.0 / 6.5 / 5.7 / 5.2 | 8.1 / 7.5 / 6.8 / 6.1 | 6.8 / 6.1 / 5.3 |

Use `font-ui` for interface text. It follows the platform UI sans family (San Francisco on macOS,
then the system fallbacks). It is the only font: numbers, timestamps, ids and paths use it too, and
numbers that line up add `tabular-nums` or `dsText.nums`. The named text utilities are:

| Utility | Size / line height | Weight | Usage |
|---|---:|---|---|
| `text-caption` | 11px / 16px | inherited | Metadata and timestamps |
| `text-body` | 12px / 18px | inherited | Log rows and supporting copy |
| `text-control` | 13px / 18px | inherited | Buttons and form controls |
| `text-heading` | 14px / 20px | semibold | Step and panel titles |
| `text-section` | 16px / 22px | semibold | Settings and content groups |
| `text-page` | 20px / 28px | semibold | Page titles |
| `text-workflow` | 27px / 32px | 650 | Explorer title |

`w-log-time` and `w-log-label` use the named spacing tokens; `max-w-log-capture` uses the named
capture container token. `lib/class-names.ts` extends `cn()`'s Tailwind merge groups with all seven text
utilities, so conditional size classes resolve by precedence instead of leaving both classes.

## Queue options

Use the menu row size of 14px/20px for actions, current values, Attention first, Reset to defaults,
submenu choices, tabular counts and the Today shortcut. Values use `ui-secondary` and counts use
`ui-muted`. Filters and Arrangement use `dsText.groupLabel` at 11px/16px, medium and muted.

Date keeps HeroUI’s original calendar with Relay colours. At a 16px root, the grid is 252px wide
with 36px circular days, 14px/20px medium days and heading, and 12px/16px medium short weekdays.
The 270px surface includes 8px padding and a 1px border on each side. Keep the compact 224px
calendar for other date and range inputs.

## Current presentation seams

The dashboard stylesheet imports this theme. Activity, Explorer, Logs, Sessions, the navbar and
notifications use the `ui-*`, typography and `font-*` utilities. Presentation seams are `ActivityViewState`,
`ExplorerTimeline`, `LogPanel`/`LogFeed`, `SessionsViewState`, `NavbarData` into `RailSearch` through `WorkspaceRail`, and
`NotificationsState` into `NotificationsView`. Current producers use local fixtures; approved backend
wiring must feed the same renderers and interactions.

Analytics uses an open canvas. Each 16px medium section heading sits above a 13px secondary
date menu with a small chevron. The short periods and any workflow filter sit at the right
above the same hairline. Opaque bars and slim legend strokes share the Done, Failed and Needs attention marks.
Each 4px by 40px stroke sits 10px before a `text-control` label and a tabular `dsText.section`
value. Shares use `text-control`. The three outcomes sit above Runs and Typical time, with 12px
between rows and neutral marks for the second row. Sections have a single 36px gap.
The opening `Table` uses its standard 36px header and 40px rows. The open row and details share
`ui-panel`. Long labels wrap and statistics align at the right of the detail group. Assistant uses
the same label and value sizes above two neutral line charts.

Queue and Explorer share `ActionBar`/`ActionBarRow`. Explorer uses `text-workflow` for
its title and `text-section` for major groups. Logs uses `text-heading` for step and panel titles,
`text-body` for rows and supporting copy, and `text-caption` for timestamps, timeline labels and
metadata. Its restored compact timeline uses equal-width 10px bars above the logs. Sessions uses
`text-control` for workflow titles and `text-caption` for state, subject, browser chips, elapsed time
and operation messages. The two browser rows and the footer divider line up across cards.
Messages share the footer with the timer and controls. Idle cards show Available and Remove.
The Add workers dialog is 320px wide, with a 12px gap between fields and no fixed worker-count cap.

For Logs, hover/focus reveals named substeps and measured durations; unfinished steps disclose state
without a duration. Hover leaves the background unchanged; green bars darken to 90% brightness. Keep Completed
out of the header while retaining unfinished and failure states. The header, timeline and content use
`ui-panel`. Tables use the shared `Table` with no frame and no head fill; keep 16px between a
heading and its table, and put timestamps before action icons. Balance displayed values while keeping
identifiers unsplit. Filled values use plain blue text without an input-like border. Logs shows reads,
fills, and clicks; internal computations are omitted. Screenshots appear at the end of their associated
step. Sessions uses canvas for its expanded well, panel fill for worker cards and `ui-fill` for system
tiles. The full bar toggles independently of Add workers; commands use accessible icons, and idle removal
returns focus to the bar without a worker-stopped strip.
