---
version: alpha
name: Relay dashboard
description: Design system of the Relay operator dashboard (src/dashboard). Light theme values; the Themes table holds dark.
colors:
  primary: "#1b1b1b"
  ui-canvas: "#f5f5f7"
  ui-panel: "#ffffff"
  ui-raised: "#ffffff"
  ui-fill: "#efeff2"
  ui-selected: "#e6e6ea"
  ui-stroke: "#e1e1e5"
  ui-stroke-control: "#86868c"
  ui-primary: "#1b1b1b"
  ui-secondary: "#4d4d52"
  ui-muted: "#66666b"
  ui-info: "#245d9e"
  ui-positive: "#16764a"
  ui-warning: "#865609"
  ui-danger: "#ab3232"
typography:
  micro:
    fontFamily: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif
    fontSize: 10px
    lineHeight: 13px
  meta:
    fontFamily: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif
    fontSize: 11px
    lineHeight: 15px
  body:
    fontFamily: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif
    fontSize: 12px
    lineHeight: 16px
  ui:
    fontFamily: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif
    fontSize: 13px
    lineHeight: 18px
  title:
    fontFamily: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif
    fontSize: 14px
    lineHeight: 20px
    letterSpacing: -0.006em
  section:
    fontFamily: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif
    fontSize: 16px
    lineHeight: 22px
    letterSpacing: -0.006em
  display:
    fontFamily: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif
    fontSize: 20px
    lineHeight: 26px
    letterSpacing: -0.006em
  page-title:
    fontFamily: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif
    fontSize: 20px
    lineHeight: 26px
    fontWeight: 400
    letterSpacing: -0.006em
  group-label:
    fontFamily: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif
    fontSize: 11px
    lineHeight: 16px
    fontWeight: 500
rounded:
  xs: 3px
  sm: 4px
  md: 6px
  lg: 8px
  xl: 12px
  dialog: 20px
  pill: 9999px
spacing:
  hair: 2px
  tight: 4px
  snug: 6px
  base: 8px
  cozy: 12px
  loose: 16px
  section: 24px
  page: 32px
---

# Relay dashboard design system

## Overview

Relay runs HR workflows for internal staff from one local dashboard: a workflow rail, a queue beside
the run's Logs, a Sessions console and an assistant (`AGENTS.md`, `src/dashboard/AGENTS.md`). The
interface is dense, neutral and desktop only. One blue accent and four status colours carry
meaning; depth comes from surface steps and hairline borders (`ds/theme/tokens.css`).

Paths below are relative to `src/dashboard/` unless they start with `tests/`, `src/` or `docs/`.
`ds/ui.tsx` is the one import for primitives and token names; `ds/theme/dashboard-theme.css` owns
the palette; `ds/theme/tokens.css` owns every other value; `ds/theme/tokens.ts` owns the names
builders type. `kit.html` renders the real primitives (`kit/kit-page.tsx`). In a staging or
development checkout, run `npm run web` and open `/kit.html` at the Vite address. The
[dashboard contract](docs/reference/dashboard-surfaces.md) describes what each surface shows.

## Colors

- The palette is the `--ui-*` values in `ds/theme/dashboard-theme.css`, once per theme. They are also
  Tailwind utilities (`bg-ui-panel`, `text-ui-secondary`, `border-ui-stroke`). The other theme files
  hold no colour of their own beyond the two sheet inks in `ds/theme/tokens.css`.
- There are five surfaces. The page is `ui-canvas`; a panel, card or list is `ui-panel`; a dialog,
  menu, popover, hover label or toast is `ui-raised`; a field, soft button, well or hovered
  row is `ui-fill`; the chosen row or segment, and a hovered filled control, is `ui-selected`.
- A table and its head have no surface of their own. They stand on the page, panel or card that holds them.
- A table whose rows open (`Table opens`, with `TableOpener` and `TableDetails`) has one look. The arrow is the first thing in the row and has no box. The open row and its details are one surface over the full table width, with square corners, between the same full-width hairlines as the other rows, and no column moves. By default, the open row and its details use `ui-selected` in the light theme and `ui-fill` in the dark theme, as in Records. In Analytics they use `ui-panel` in both themes. In both tables, a closed row under the pointer uses `ui-fill` in the light theme and `ui-panel` in the dark theme.
- Bordered buttons, searches, inputs, textareas and pickers use the card hairline (`ui-stroke`) on all
  four sides, including hover and open states. Use fill, labels, icons and chevrons to show what acts.
  Keep the edge flat, with no inset stroke, shadow or bottom accent. Preserve error and selection cues.
- `ui-info` is the one blue: the main button, a switch that is on, links, focus and Fill values.
- A tag or status mark is its hue on a light tint of that hue, never a solid fill, so a run's state
  is one colour on every screen.
- No text is paler than `ui-muted`.
- A main button that is off is flat grey (`--ds-button-off-bg`), not a faded blue.
- Do not mix, fade or tint a colour in a surface, except the glass of the search window (see [Shapes](#shapes)).
  The `--ds-*` names in `ds/theme/tokens.css` and the classes `dsSurface`, `dsFg` and `dsBorder` in `ds/theme/tokens.ts` resolve to the palette.

## Themes

`data-demo-theme` on `<html>` and `<body>` selects the theme; `useDemoTheme` in `ds/theme/theme.ts`
writes it from the signed-in person's saved preference. Light is the root default (`:root` in `ds/theme/dashboard-theme.css`). A theme change
is a cut: `data-demo-theme-switching` zeroes every duration for the swap (`ds/theme/tokens.css`).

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

Inside a dark dialog or menu the same names move one step up, so a field stays visible on it
(`ds/theme/DASHBOARD-THEME.md`).

## Typography

- Two parallel scales share the same sizes. Shell and ds primitives use `dsText` in
  `ds/theme/tokens.ts`: `micro`, `meta`, `body`, `ui`, `title`, `section`, `display`, `pageTitle`.
  Logs, Explorer, Sessions and Activity use the Tailwind utilities in
  `ds/theme/dashboard-theme.css`: `text-caption` 11px, `text-body` 12px, `text-control` 13px,
  `text-heading` 14px, `text-page` 20px, `text-workflow` 27px.
- `dsText.groupLabel` is the sentence-case group and column label: 11px, medium, muted, no tracking
  and no uppercase. Queue options uses it for Filters and Arrangement at 11px/16px. `dsText.caps` is its alias.
- `dsText.pageTitle` is a page title: the 20px display size at regular weight. The Settings pages draw their title
  at 28px (`--ds-settings-title`), the only text at that size.
- `dsText.brand` is the word Relay in the sidebar header, the loader and the setup title: the title face `--ds-font-title`,
  Instrument Sans SemiBold (SIL OFL 1.1) cut to the letters of that word in `ds/theme/relay-title.woff2`. Its licence
  ships as `public/licenses/instrument-sans.txt`. Page and panel titles keep the platform face.
- `dsText.nums` sets tabular figures and nothing else. `dsText.flush` collapses the line box of a
  one-line label beside an icon or taller control; compose it after the size class.
- Weights are 400, 500 and 600 only; px sizes are 10, 11, 12, 13, 14, 16, 20 and 27 only
  (`tests/architecture/dashboard/helpers/design-rules.ts`).
- The dashboard has one font, the platform UI sans (`font-ui`). Numbers, times, durations, ids, paths,
  keys and code use it too; numbers that line up add tabular figures with `dsText.nums` or `tabular-nums`.
  There is no fixed-width face (`tests/architecture/dashboard/dashboard-design-rules.test.ts`).
  Only the word Relay has its own title face.
- `DsBodyScope` (`ds/primitives/primitives-layout.tsx`) swaps type, row, control and radius values
  for product content pages through the `--ds-row-*` and body tokens such as `--ds-h-body-row`. Use the scoped
  primitives; do not copy shell measurements into a body page.
- Icons follow the text beside them (`dsIcon`): `sm` 12px with micro or meta text, `md` 14px with
  body or UI text, `lg` 16px with titles, empty states and banners.

### Type levels in Logs and Explorer

One level per role; the shared step components in `surfaces/shared/steps/` and
`surfaces/run-detail/logs/decision-card.tsx` set them.

| Role | Level |
| --- | --- |
| Step title, decision question | `text-heading` |
| Field label and value | `text-body`, the label medium |
| Step time, field mark, option hint | `text-caption` muted |

## Layout

- Desktop only, with a 1024×720 CSS-pixel minimum canvas (`--ds-w-desktop-min`,
  `--ds-h-desktop-min`). Below it the document scrolls; there is no phone layout or touch styling
  (`src/dashboard/AGENTS.md`).
- Spacing uses the named steps through `dsGap` and `dsPad`: `hair` inside a control, `tight`,
  `snug`, `base` between controls, `cozy` between groups in a panel, `loose`, `section` between
  sections of a page.
- Control heights use `dsSize`: `hXs` 20px chips and count badges, `hSm` 24px toolbar and row icon
  buttons, `hMd` 28px default control, `hLg` 32px dialog actions and search fields, `hRow` 32px,
  `hBar` 36px, `hTopbar` 44px.
- The workflow rail is `--ds-sidebar-width` (232px) wide (`surfaces/shell/permanent-shell.css`).
  Below 1200px window width the rail starts collapsed and its toggle still expands it
  (`surfaces/shell/workflow-rail-model.ts`).
- The Settings sidebar is `--ds-settings-sidebar-width` wide: 280px, and the rail's 232px below 1200px
  window width. It starts with a 52px row holding the 32px Back to app, 10px from the sidebar top and
  from the 32px outlined search pill under it. The pill has no fill and does not change under the
  pointer. The first group heading sits 16px under the search, groups are 21px apart and the first row
  is 9px under its heading: 34px from a heading's center to its first row's, 31px between rows and
  46px from the last row to the next heading. The sidebar scrolls when the window is short. Rows are
  30px high with 1px between them, 8px from the sidebar edge, with 8px padding, a 16px icon and an 8px
  gap. Headings and rows are regular 14px text. Row icons and headings start at 16px, the Back to app
  arrow is centered at 20px, and every label and the search text start at 40px
  (`surfaces/settings/hub-settings.css`).
- The queue column is `--ds-w-queue-column`: 360px, where a name, its tag and
  its time fit one line, and 336px below 1100px window width. Logs takes the rest
  (`surfaces/shell/permanent-shell.css`).
- Product body pages cap content at `--ds-w-body-content` (828px) through `DsBodyScope`.
- A full-page replacement wears `TakeoverFrame`; never wrap it in a `Panel` (`ds/ui.tsx`).
- The Sessions console docks under the queue and Logs, flush to the right and bottom edges, square,
  with a top border only. Its header is 42px. It sizes to its cards up to its height: 320px at
  first, resized by dragging the top border or with the arrow keys on it, 120px at least and
  leaving 160px above it (`surfaces/sessions/sessions.css`, `surfaces/sessions/sessions-view.tsx`).
- A Sessions card lives exactly as long as its worker's browser window: it appears with an open browser session and goes when the window closes, for any reason. The strip has no ended or failed cards and no Show ended control, the header counts only open windows, and a worker with no window has no card; Remove worker stays with Add workers and the pool size (operator, 2026-12-11).
- The assistant panel floats over Logs and moves nothing: 480px wide, 12px from the right edge,
  70% of the window height between 360px and 560px, 20px above the bottom
  (`surfaces/shell/hub-shell.css`), wherever its button is. The button is a 40px circle that rests 24px from the
  right edge and 24px above the end of the queue and Logs, so it stays clear of an open Sessions console
  (`surfaces/shell/assistant-launcher.css`).
- Duo and legacy setup recovery share one 440px column (`surfaces/shell/onboarding.css`).
- Stacking uses `dsLayer`, lowest first: `sticky`, `bar` (Sessions), `assistant`, `drawer`, `modal`,
  `menu`, `toast`, `tooltip`. The workflow rail (`--ds-layer-rail`) and above it the assistant button
  (`--ds-layer-launcher`) sit between `assistant` and `drawer`. Menus sit above dialogs so one opened inside a dialog is not hidden.

## Elevation & Depth

- Depth is a surface step plus a hairline. Elevation 0 is the default and only floating
  things take a shadow: `dsElev.low` for a card on a busy background, `dsElev.mid` for menus,
  popovers, tooltips and the floating Logs search, `dsElev.high` for dialogs and drawers (`ds/theme/tokens.ts`).
- `dsSurface.recess` is `ui-fill`, for a well on a panel.
- Border widths are `--ds-border-w` 1px for structure, `--ds-border-w-emphasis` 2px for selection
  and the active tab, and `--ds-border-w-rail` 3px for the left marker on attention rows.
- A status label has a fill and no frame.

## Shapes

- Radii come from `dsRadius`: `xs`, `sm` chips and badges, `md` buttons, inputs and rows, `lg` cards
  and panels, `xl`, `pill`. `sm` to `xl` derive from `--radius` (0.5rem, `app/index.css`).
- Every dialog card uses `--ds-radius-dialog`. Menus, selects and popovers share one surface,
  `ds-menu-surface`, with a 16px corner (`ds/theme/tokens.css`).
- A small menu keeps the base menu rows: 4px surface padding, 28px rows (`--ds-menu-item-h`) with 8px
  inline padding, an 8px gap and an 8px corner, 14px text and 14px row icons. A row's current value is
  13px secondary at the right, a count 12px muted with tabular figures. A choice list puts a 14px check
  at the left 8px and starts its text at 30px; a group label is 11px medium muted at the same inset;
  separators are the inset 1px hairline. A row is one line with no description. Queue options uses the 300px popover
  with full-width hairlines between Filters, Arrangement and the quiet reset action. Use 14px/20px
  for actions, current values, submenu choices and tabular counts. Keep values
  secondary and counts muted so their colour shows their role. Names start at the
  left inset. Values sit beside slim chevrons at the right. Attention first ends in one compact switch.
  Draw the focus ring inside each submenu trigger so it stays visible whichever side the submenu opens on.
  Status, Group by and Sort by fit their widest row, from 96px up to the smaller of 300px and the
  available width. Long fact names wrap at that limit. Short menus keep ordinary choices on one line.
  Group by and Sort by mark the current choice with a dot in the same leading gutter as the Status
  checks. Labels start 36px inside each row (`surfaces/shell/permanent-shell.css`).
  Status uses one checklist without group headings. Leave at least 16px between the labels and the right-aligned
  count column, with room for at least three digits. Checked rows keep the same right inset as other rows.
- The search window (`surfaces/shell/search/search-palette.css`) is the one glass surface: the `ds-menu-surface`
  edge, 16px corner and shadow over a 20px backdrop blur. The dark theme uses `ui-canvas` at 72% and the light theme
  `ui-raised` at 84%, over half the usual scrim, so the page stays softly visible. Without `backdrop-filter`, with
  reduced transparency and in forced colors the same colour is solid. The header is a flush transparent 50px row
  with 16px text, a 16px inset and no pill or magnifier. Keyboard focus turns the hairline under it `ui-info`. The first
  heading starts directly under that hairline, and a notice takes its own row between them only while it has text.
  Headings are 13px and rows 14px, both 36px high, with nine rows in view. The highlighted row, the chosen filter and the
  shortcut hint use translucent `ui-primary` fills. Quiet text sits between `ui-muted` and `ui-secondary` so it stays
  readable on the glass.
- The search field is a full pill, except in the search window; a body-page row group uses `--ds-row-radius`.

## Components

Compose the primitives exported by `ds/ui.tsx`. Change a shared variant at its owner in
`ds/primitives/`; do not fork a component in a surface.

| Family | Exports |
| --- | --- |
| Commands and short facts | `Button`, `BareButton`, `ButtonLink`, `IconButton`, `Badge`, `CountBadge`, `Chip`, `Kbd`, `Spinner`, `DelayedSpinner`, `Skeleton`, `Separator`, `VisuallyHidden`, `NavRow` |
| Status | `StatusPill`, `StatusDot`, `DS_STATUS`, `DS_STATUS_ORDER`, `DS_ATTENTION_STATUSES` |
| Frames | `Panel`, `PanelHeader`, `PanelToolbar`, `PanelBody`, `PanelBase`, `PanelFooter`, `CompareGrid`, `CompareCard`, `TakeoverFrame`, `FloatingSurface`. Use `variant="card"` on `Panel`, `PanelHeader`, `PanelBody` and `PanelFooter` for cards. |
| Product bodies | `DsBodyScope`, `PageHeading`, `PageHeader`, `PageBreadcrumbs`, `BodySection`, `FormGroup`, `ResultRow`, `SectionLabel`, `ActionBar`, `ActionBarRow` |
| State and disclosure | `FailureNotice`, `Banner`, `EmptyState`, `Disclosure`, `Well`, `MetaLine`, `ChipRow`, `BulletList`, `Collapsible`, `Tabs`, `TabList`, `Tab`, `TabPanel` |
| Forms | `Field`, `Input`, `PathControl`, `Textarea`, `Select`, `Checkbox`, `RadioGroup`, `Switch`, `SearchInput`, `UnitField`, `SecretField`, `ValueField`, `LockedValue`, `Dropzone`, `InputGroup` |
| Dates and choices | `Calendar`, `DateInput` (also exported as `DatePicker`), `DateRangeInput`, `RangeCalendar`, `ChoicePicker`, `SegmentedChoice`, `ToggleGroup` |
| Overlays | `Dialog`, `ConfirmDialog`, `Drawer`, `Popover`, `ContextMenu`, `DropdownMenu`, `Tooltip`, `ToastProvider`, `useToasts`, `Notice` |
| Data | `Table` (`list` or `compare`), `THead`, `TBody`, `TR`, `TH`, `TD`, `TableStatus`, `TableMark`, `TableOpener`, `TableDetails`, `TableDiffers`, `TableScroll`, `TableSkeleton`, `ProgressBar`, `TimelineSteps`, `KeyValueList`, `RankedList` |

### Which part goes where

One job has one part. Use it before drawing anything new.

| Job | Part | Stands on |
| --- | --- | --- |
| Page, panel and its header | `Panel`, `PanelHeader`, `PageHeading` | `ui-panel` on `ui-canvas`; the header has no band |
| Question or form over the page | `Dialog`, `ConfirmDialog` | `ui-raised`, header and footer included |
| Runs, people and records in a list | `ResultRow` | `ui-panel`; hover `ui-fill`, chosen `ui-selected` |
| Columns of values | `Table` | No frame or head fill; `ui-stroke` hairlines, hover `ui-fill`, chosen `ui-selected` |
| Search, filters and commands above a list | `SearchInput`, `Select`, `Button` in one row | The panel, no band |
| Typing or picking a value | `Field` with `Input`, `Select`, `DateInput` | `ui-fill` with the `ui-stroke` edge |
| Choices behind a button | `DropdownMenu` | `ui-raised` |
| Main command | `Button variant="primary"`, one per view | `ui-info` |
| Other command | `Button variant="secondary"`, `ghost` or `IconButton` | `ui-fill`, or no fill |
| Command that removes | `Button variant="danger"` | Red on its tint |
| Fact on a row | `Chip` | `ui-fill` |
| Run status | `StatusPill` | Its hue on its tint |
| Something failed or needs care | `FailureNotice`, `Banner` | No fill; `ui-primary` text, and only the icon of a `Banner` takes a hue |
| Nothing to show | `EmptyState` | The panel |
| Something just finished | `useToasts` | `ui-raised` |
| Name of an icon | `Tooltip` | `ui-raised` |
| Views of one thing | `Tabs` | No fill; the chosen one has a `ui-info` underline and semibold text |
| One of a few choices | `SegmentedChoice` | Chosen `ui-selected`. In forced colors, only the checked label is underlined. Keyboard focus keeps its separate outline. |

### Status

`DS_STATUS_ORDER` is the reading order. Status uses wording and shape as well as colour
(`ds/primitives/primitives-status.tsx`; labels in `src/models/dashboard/status-vocabulary.ts`).

Show a dot and a plain word, without a background or frame. A `solid` dot is filled and a `tinted` dot is a ring.

| Key | Label | Tier |
| --- | --- | --- |
| `waiting` | Review | solid |
| `failed` | Failed | solid |
| `interrupted` | Interrupted | tinted |
| `parked` | Write parked | tinted |
| `doneWarnings` | Done | tinted |
| `running` | Running | tinted |
| `cancelling` | Cancelling | tinted |
| `queued` | Queued | tinted |
| `cancelled` | Cancelled | tinted |
| `verifiedDone` | Done | solid |

- A recorded pause draws the Queued dot with the label Paused. A requested pause draws the Running dot
  with the label Pausing.
- `StatusPill`'s `label` override is for non-status records only; never rename the status words.
- `DS_ATTENTION_STATUSES` is `waiting` and `failed`. A displayed status confers no command
  permission; served actions decide which controls show (`src/dashboard/AGENTS.md`).
- Grouped by status, the queue sections are Needs you, Running, Waiting to run, Failed, Done and Cancelled, in that order.
  An empty section has no heading. Waiting runs, reviews and unclear saves sit under Needs you, and a
  group with such a person sits there even after it ended (`surfaces/queue/queue-bands-model.ts`). While Attention first is off,
  Needs you stands after Waiting to run.
- Group by offers None, Status, Run type (Dry run, Live) and Started by (You, Assistant), in that order, then each fact the server marks groupable, such as Department, by its label (`surfaces/queue/queue-grouping-model.ts`).
  Status is the default, and Reset to defaults sets it again. A fact shows only while a run on screen has it. A remembered fact that no run on screen has shows the Status grouping, and the remembered choice stays.
- Grouped by a value, the sections are its values in alphabetical order, then Mixed, then the runs without a value, such as "No department". Needs you stays on top while Attention first is on.
  A batch is one card: it stands under the value its people share, else under Mixed.
- Grouped by None, the list has no headings and follows Sort by; Attention first puts the runs that need the operator at the start.

### Pointer and hover labels

- One rule in `ds/theme/tokens.css` sets the pointer: the hand on every link, button, row, menu item, tab, summary, switch and
  label, the text cursor in text fields, the arrow everywhere else and on anything off. Do not add `cursor-*` classes to those elements.
- `Tooltip` is the only hover label; no native `title`. It opens after 500 ms, at once along neighbours and on keyboard focus,
  fades in over 140 ms, and goes at once on a click, a key or a scroll. Touch never opens it and reduced motion drops the fade.
- It never takes the pointer or a click: both reach what is under it, and it goes when the pointer leaves its control. In a
  dialog the first Escape closes only an open label.
- It sits below its control, above when there is no room. The sidebar and rows in a list to pick from use `side="right"`,
  so the label does not cover the next row. Clipped Analytics breadcrumbs prefer the space above the path and
  can use the viewport width with 8px clear on each side. They flip below when there is too little room above.
  The label uses the 12px size of the path, so three lines fit between the path and the Logs heading or the top of the window.
  A longer label still shows its whole text and can cover the Logs heading until the pointer leaves.
- Three things get a label: an icon without words (`IconButton` does it from `label`), a text that is cut off (`whenCut`, only
  while it is), and a reason that shows nowhere else (`variant="wrap"`). Dismiss, Clear search, previous and next
  arrows and Close get none: pass `title=""`; the accessible name stays. Close in the Assistant header does get a label.

### Dialogs

Action rows keep the title and any one-line description at the left and the action vertically
centered at the right. Keep help and decisions brief for staff who know the workflow. Add context
when it changes what the operator should do.

- Three widths only: `sm` 520px, `md` 560px, `lg` 880px. Pick one with `DialogContent size`; never
  override the width with a class (`ds/primitives/primitives-overlay.tsx`,
  `tests/architecture/dashboard/dashboard-consistency.test.ts`).
- Every dialog is one card on `--ds-dialog-bg` with a 20px/28px title and a 24px inset; footer
  buttons sit 12px apart. `sm` and `lg` use a 20px inset with the close X placed 14px from the top
  right corner (`[data-size]` rules in `ds/theme/tokens.css`).
- A small dialog's field has a 13px medium label over a 36px input with an 8px corner.
- Review records is a dialog over the dashboard, not a Logs view: the `lg` width by up to 800px
  tall, capped to the window with 24px margins (`surfaces/run-detail/review/review-dialog.tsx`).

### Failures, warnings and toasts

- Every message takes one of four forms. None has a tinted fill, a coloured icon, a bold title or a code.
  1. **Toast**: an action failed and is harmless to repeat (a failed export or download), or it finished.
  2. **Centered**: a page, list or panel has nothing to show. `FailureNotice empty` and `EmptyState` share
     one look: a 24px icon, one line, and at most one `secondary` button under it. A page, list, panel or
     chat that could not load shows only this, never old content under it. A chat also keeps the message the
     operator has just sent, until its reply is there.
  3. **Row** (`form="row"`): a neutral outline at the top of a dialog or form, or 8px under the one item it
     speaks about. Text stands at the left, actions at the far right. Retry in a row is only its icon, named
     "Retry" with the shared tooltip; any other action keeps its words as a `link` button. In the Assistant the
     row is one line directly above the composer (Assistant conversation).
  4. **Standing notice**. Unconfirmed commands and startup check failures stay in neutral
     rows below the workspace. Unavailable storage appears above the content. A missing or stopped worker
     or a setup refusal shows one warning `Banner` row per distinct title below the workspace. The row
     announces a status and stays until the last queued run affected by that warning clears or gets a worker.
- `NoticeLine` (`ds/primitives/failure-notice.tsx`) draws the centered line and the row: a 14px muted icon,
  normal text and at most one short muted detail. Facts that help only sometimes sit behind a Details link,
  closed (`more`).
- `FailureNotice` says what failed in one short sentence. A lone "Could not …" has no full stop. Without a button it adds one next step. The whole text shows and wraps, with no hover title. A
  button replaces the step it repeats: Retry drops "Try again." "Could not load logs" needs no step, because
  Relay retries by itself. "Could not load review" has Retry, which only repeats the read; a final refusal
  has none. A warning or neutral fact is a `Banner`.
- A settings save that fails is a row at the top of the page it was made on, until a later save works or
  the page changes. It stays in view while the page scrolls, and each failed try is a new row, so a screen
  reader hears it again. An account detail uses the same row. With Settings closed it is a toast.
  A preference edit that lost to a newer value leaves nothing to resolve, so it is one warning toast in either place.
- Logs that cannot be read show only "Could not load logs" under its icon, in the middle of the panel below the header, whether or not an earlier read worked: no log line,
  card, screenshot or timeline strip from that read. The run's header stays. The next good read brings the same place and every typed or chosen value back.
  After a good read, one failed read shows nothing yet; the message comes when the next read fails too, about 5 seconds later.
  Coming back to such a run shows the message at once, until a read works.
- Show one notice for one cause. When a part of a page shows its own failure, the page shows none.
- Nothing carries a read-only tag. A control that cannot be used is dimmed, and keeps its accessible
  reason where it has one.
- A dashboard whose environment cannot be read says "Dashboard environment is unavailable." once, with
  Retry, where the runtime label stands (`app/environment-label.tsx`). Settings names that line as the
  description of its locked page, and Start run repeats it inside its dialog. While the environment is
  still loading, controls are locked and no notice shows. Every reason comes from `READ_ONLY_REASONS` (`state/dashboard-access-model.ts`).
- Never give `Banner` or `Notice` a danger tone, and keep their tone a literal
  (`tests/architecture/dashboard/dashboard-consistency.test.ts`).
- One-off warnings and command results are toasts through `useToasts` or `Notice`. A toast is one line: an icon and
  one short sentence without a full stop, at most 45 characters without a file or person name. A reason that
  helps is the sentence ("Hiring tracker.xlsx is not a workbook, relink it"); without one it says what failed.
  A refused tag, sync or column save also says what to do next ("Could not sync Hiring tracker.xlsx, try again").
  A success takes two or three words. `name` marks the part that is shortened, at its end only and with one ellipsis;
  the words around it stay whole. Hover or keyboard focus on the toast opens the whole sentence, and a screen reader
  reads it. A dialog shows its own errors inline. Unrelated toasts stay visible and inert. Codes and ids
  stay in diagnostics. What the operator needs later (an unclear save, a possible second submission, a refused
  start) is a row on its page or in its dialog, never a second line.
  Toasts sit top centre, 12px from the top and 400px wide, never wider than the window; at most three show.
  A toast dismisses itself after 3s, a danger toast after 12s and a `Notice` after 6s; `sticky`
  keeps it until closed. A new toast with the same `key` (the title by default) replaces the
  earlier one (`ds/primitives/primitives-toast.tsx`, `ds/primitives/base-toast.tsx`).
  “Could not reach Relay, reconnecting” uses `sticky="pinned"`. If three newer toasts arrive, the warning
  keeps the third slot and the displaced toast stays in the stack. Hover or focus expands the stack.
  A dialog hides only the connection toasts without restarting them. The warning clears on dismissal, a failed day or
  recovery. “Reconnected” starts its brief display period on recovery, even behind a dialog.
- A refresh shows a spinner only; the word "Updating" never appears in the dashboard
  (`tests/architecture/dashboard/dashboard-design-rules.test.ts`).

### Loading

`Skeleton` and the surface loading regions mount at the settled content's size and stay invisible
for the first 300ms (`SKELETON_WAIT_MS`, `ds/primitives/skeleton-wait-model.ts`), so a fast read
shows its data with no placeholder frame. Opening General from the gear shows the heading immediately.
The Assistant space matches the connection and any warning. App, Runs and Notifications reserve four,
two and four rows respectively. The code and data waits share the same 300ms delay.

### Fields and choices

- A menu fits its longest option up to the available width. Wrap long names inside the menu and
  shorten the selected value with an ellipsis in the closed field.

- Every search field is `SearchInput`. Outside the search window it is a 32px full-radius pill with a thin
  border, a 14px magnifier and 13px text. A caller sets only its width; the look lives in the `ds-search-field`
  rules in `ds/theme/tokens.css`. The Settings sidebar's search has no fill at rest or under the pointer.
- Keyboard focus adds the separate blue outline around the field or its group, except in the search window.
  Pointer entry keeps the caret and the quiet edge. The Assistant message field uses the same keyboard outline.
- A `SegmentedChoice` has no track: the selected option is a soft pill (`--ds-segment-thumb`) and
  nothing slides.
- Date-only values display as MM/DD/YYYY (`formatCalendarDate`); wire values stay ISO dates. A control that
  picks a day names it "Dec 21" (`formatMonthDay`), as the queue's Date option does. Records uses a Dates menu (`DateRangePicker`) at the left of the toolbar. Analytics and Records share the date fields and draft model. Records offers Today, Yesterday, Last 7 days, Last 30 days, This month, Last month and Custom date, with the check on the choice the dates equal. A shortcut that ends before the first day with records is left out. Only Custom date shows two `DateInput` fields, Start and End, filled with the dates shown before; each takes typed MM/DD/YYYY segments or one day from its own calendar, which closes on the pick. A date is finished when its field loses focus, on Enter, or when a day is picked; Records reads once then, and never while a date is typed. Opening the field's own calendar or switching windows does not finish it. A day the month does not have empties the field and counts as missing. A finished date after today, a year that is not four digits, a missing date, an End before Start or more than 31 days leaves the last result in place under one 12px secondary line that says why and names the dates of the result on screen; no date is swapped or cut. A date left with an empty part is cleared and counts as missing. When the period changes in another way (Back, Forward, a link, the server's day), typed dates are dropped and the menu shows the period of the page. A range that was read gets the server's answer instead of that line. The line names the result's dates as dates, never as Today. Beside an alert with no result under it the line says only why, and is left out when it would repeat the alert: a date after today beside the alert for dates after today. The line is judged with the day the dates were finished on, so it stays over midnight until the date is finished again, which reads the dates if they can be read then. The date part being typed is `--ui-primary` on `--ds-accent-quiet`. In Analytics the fields follow the section controls, each with an 11px medium muted label above it. In Records they stand in a popover under the dates menu with their labels beside the fields, and the line that says why stands under them there. A label never breaks, each field is 136px wide, and End moves under Start when the window is too narrow for both. The toolbar and the table keep their places. Escape closes the popover, drops dates that were not read and returns the focus to the menu. A press outside closes it, reads typed dates that can be read and drops the others. Closed, the menu names the range on screen: "Dec 15 – Dec 21", one date for one day, and years when a date is outside this year. Custom date opens the popover again.
- Queue options uses the original HeroUI calendar with Relay colours. At the default root size the
  252px grid has seven 36px columns, circular day cells, 12px short weekday names and 14px days and
  month heading. Keep the year picker, month arrows and filled Today state. The surface fits the grid
  with 8px padding and a 1px border on each side (270px overall), with nothing below the days.
- Compact date and range inputs (`ds-calendar-compact`) keep a 224px calendar: seven 32px columns, two-letter weekdays at 11px muted, 13px day numbers with tabular figures and a 13px medium heading. A range month centres the heading between two 24px arrows; its range is one `--ds-accent-quiet` band 28px high with 8px caps at its start, its end and every row and month edge, and a solid accent start and end. Today is the accent colour, semibold, with a 3px dot under the number. Days of other months are not drawn. A day that cannot be chosen is muted at 45% opacity; nothing else uses that look. Hover is `ui-selected`. Transitions use `--ds-dur-1`, so reduced motion removes them.

In forced colors, Queue and compact calendars show selected days and range endpoints in
`HighlightText` on `Highlight`. Keyboard focus remains a separate outline.

### Time

Every date and time goes through `lib/date-format.ts`: `formatTime` "1:55 PM",
`formatTimeWithSeconds` "2:00:02 PM" (Logs), `formatDay` "Nov 18, 2026", `formatDayTime`
"Nov 18, 2:19 PM" with the year only when it is not the current year, and `formatDuration`
"6m 47s", "<1s", "1h 04m".

### Shared step components

- Logs and Explorer draw steps, page cards, field rows, click lines, pick tables and notes through
  the shared components in `surfaces/shared/steps/`. Change their look there once.
- A step has one time, in the left column, in `text-caption` with tabular figures
  (`surfaces/shared/steps/step-frame.tsx`).
- Every manual choice or input is one `DecisionCard`
  (`surfaces/run-detail/logs/decision-card.tsx`) in one frame, `QuestionCard`
  (`surfaces/shared/steps/page-card.tsx`): the title, one context line, the control, then
  Confirm (primary) and Cancel run (secondary). The title is plain `text-heading` with no icon,
  badge, side word or line under it. Enter submits; Escape is left to the open control.
  A failure keeps the normal card and turns only the title to the danger colour. Its explanation
  and actions precede the grouped screenshots so the submission state is readable on opening Logs.
- An answered decision keeps its content and replaces the action row with one outcome line:
  `Retried`, `Run cancelled`, `Match approved`, `Transaction confirmed`, or the answered label
  (`surfaces/run-detail/logs/log-decision-model.ts`).
- Picking one of several records puts a pick table in the question card. Its last row is
  the fill row for the operator's own value; typing selects it and picking a row clears it. The table
  scrolls sideways in a narrow panel with the choice and name columns held in view;
  names and values wrap between words there, so each value fits beside the name. A cell
  that needs attention takes the warning colour. A choice with its name inside is at least 24px high
  (`surfaces/run-detail/logs/pick-table.tsx`, `surfaces/shared/steps/pick-table-view.tsx`).
- A step whose condition is false keeps one note, "Not needed for this run"
  (`state/run-log-notes.ts`).

### Rename, rail count, Settings groups and Duo status

- Double-clicking a run title renames it in place: Enter or blur saves, Escape cancels, and an
  empty name restores the default (`surfaces/shared/rename/renameable-title.tsx`). Losing rename
  access discards the draft, including blur during field removal. Recovery requires a new double-click.
- A rail row's running count is its accessible description ("2 running"), not a visible pill
  (`surfaces/shell/workflow-rail.tsx`).
- Settings navigation is grouped Workspace (General, Account), Advanced (served sections), Data
  (Spreadsheets, Records, Explorer, Analytics) and Help (Keyboard) (`surfaces/settings/settings-model.ts`).
- Duo setup shows one status per method: Not started, Waiting for Duo, Added, Not confirmed or
  Unavailable (`surfaces/shell/onboarding-setup.tsx`).

### Assistant mark

The assistant mark has six states: idle, thinking, working, done, needs-you and error
(`surfaces/shell/assistant-mark-model.ts`, drawn by `surfaces/shell/assistant-mark.tsx`). Its motion
is CSS only and stops with reduced motion or Animations off.

### Run and Rerun dialog

Built in `surfaces/run-start/`; rows come only from what the backend serves.

The Start run subtitle is the workflow name alone, and browser choices read Visible and Hidden everywhere. A workflow that is not served yet stays in the rail and every list, and its Start run dialog opens for viewing; its final button is off with the line "This workflow is not available yet.", and nothing starts, toasts or joins the queue. The Steps stage is headed "Steps" with "N of M included" and no helper line; systems are spelled "UCPath". Run Options omit the policy/version footer, and the Run and Rerun dialog has two stages and no Confirm step (Run: Input, Start; Rerun: Steps, Start). The header is a 20 px title with the workflow and person as plain secondary text under it and the plain X of the small dialogs; the footer is the "workflow · N of M steps · priority" summary on the left and one 32 px button on the right (Next, then Start run), with no Back or Cancel and no key hint: the Input, Steps and Start tabs go back and the X cancels. While checks are read the button shows a spinner; with a failed check the summary reads "1 check failed". Start holds Options, Steps when customizing and Checks, and its button plans and, when the plan is clean, submits at once; a plan that stops shows its refusals, omission mismatch or expiry note and a second Start submits it. A write workflow that already wrote shows its repeat warning when Start is pressed, and the Steps tab or the X leaves it. The checks section reads the selected workflow's readiness when the dialog opens and lists problems first, then the basic checks that passed ("UCSD sign-in saved", "Browser tools", "Relay settings") on one 40 px line each with a green check, then one last row, "Other checks", for every other passed check. A mark comes only from a served result, so a row whose check did not run or did not pass never turns green. Every line runs the full width of the card, with its mark at the right edge. A problem has its title and description left; right, Warning and an amber triangle, Failed and a red !, a danger button named for the fix (Add password, Set location), or a red ! and Check again when Relay could not verify it. While checks are read the list holds UCSD sign-in, Browser tools, Relay settings and Other checks, each with a spinner, and one answer replaces all four; in a sample it holds one dimmed "Not checked" row. Check copy tells staff what is wrong and what to do, with no runtime, dependency or configuration wording and never a check id. A failed check keeps Start off; warnings do not. A fixable failure's button opens its Settings section over the dialog, which stays mounted and hidden so everything typed, every picked spreadsheet and the stage survive; Settings closes with the X, focus moves into Settings on open and, once the checks are read again on return, back to that check's row. Any other check with no Settings fix shows Failed and no button. Parsed identifier entries use two columns with a total count and named remove buttons. Leaving the textbox normalizes delimited entries; Match tuples retain raw identifiers in the editor and mask the preview.
Start run and Rerun Steps stage rows come only from the rows the backend serves (key, label, system, kind, lock reason, fields); no workflow, step or field name is written in the dashboard. Every row shows its label and system. A switch row turns off to open its typed fields under the row; turning it on closes them and the dialog keeps what was typed while it stays open. A locked row keeps a disabled switch, no lock icon, and its reason ("Form action · required", "Approval required", or the served reason); where the backend offers it, "Enter manually" opens the fields. The first failing field is the only alert, tied to its field for assistive technology, and keeps Start off; more than one person typed is refused with one plain sentence. The heading's "N of M included" right-aligns with the row switches and leaves off switch rows out; at least one step stays included. A form action a skipped step's output feeds stays on with "Needs <step>. Turn off if done by hand." and holds Start until the operator turns it off; it is never switched off for them. Dates read and type MM/DD/YYYY. Rerun takes the person and input from the original run, so it has no Input stage. Its Steps stage shows each row's source badge (Done, Skipped, Failed, Cancelled for a step the cancelled run began, Interrupted for the step the interrupted run stopped in, Not started) and starts from the first step that did not complete, with earlier completed rows and skipped rows off; switching off a step that completed fills its fields with that run's values marked "From the earlier run" until edited; an unedited copy is sent as copied, an edited one as typed. A finished run with nothing failed reruns in one click: Rerun queues it with a short toast, and opens Start with the warning instead when the repeat warning fires. A dry run reruns as a dry run, and a protected original input or an unsupported dry run points to Start run. The large dialog's 20 px padding is the `[data-size="lg"]` rule in `ds/theme/tokens.css`.

Each input section in Run and Rerun has a 14 px medium title on the left, with the quiet word Optional beside it when nothing is required and a description only for the needed columns, one action on the right and a card of selected items below. An input that also accepts a worksheet has "Or choose a spreadsheet" under it. PDF documents shows a dashed "Drop PDFs here" area with Choose PDFs while empty. References shows "None added" until the operator chooses a spreadsheet. A list of required fields wraps under the heading. Disabled menu items keep their explanations at full text contrast. A spreadsheet row shows its name and a worksheet chip whose menu searches that workbook's worksheets newest (last tab) first. Add spreadsheet lists spreadsheets only, and a new one lands on its newest worksheet. Every runnable workflow's Run and Rerun dialog shows the per-spreadsheet Reference rows below its input; the OnBase Document type row sits above the PDF documents section, and Report start and Report end sit under a `Report period` title.

`PathControl` shows the current path in small muted text, in the width beside its label and middle-truncated past 64 characters (`/Users/example…`, then the last 48), then a pencil icon named `Change <label>`; Settings title and description sit on the left. The full path is never added to a title or label, and nothing new leaves the machine.
The ContextMenu primitive remains available, but Queue rows do not mount row context menus.

### Queue

Built in `surfaces/queue/queue.tsx` and `surfaces/queue/queue-model.ts`.

The Logs header uses a plain DRY RUN badge before the status label, without an icon. One icon button between Search and the ⋯ menu shows the run's other view: View logs (scroll) on Data and View data (clipboard) on Logs. The ⋯ menu starts with the same action, icon and name. No row under the header repeats it. While a decision waits behind Data, that same action brings the waiting step into view, with no separate button. A click on Search opens the search pill inside the panel, floating 6px under the header over the right end of the timeline, in line with the ⋯ button, up to 352px wide and never wider than the panel. The magnifier stays in place and the header, the timeline and the log lines do not move. The run title keeps at least 96px, open or closed, while the header has room. In a panel about 420px wide a header that does not fit uses 24px buttons and 4px gaps, and the title shortens before a button leaves the panel. Single and grouped Queue cards show at most one tag beside the name. The tag displays “Dry run” as DRY RUN through CSS and leaves “Test” unchanged.

A run in the Queue is a card with a thin outline and no fill (`surfaces/queue/queue-row.tsx` sets both). Its first line is the state mark, the name, one tag and the start time at the right. A long name is cut at its end. Under the name stand up to three facts the workflow serves (such as the employee ID and the HR status); a fact that does not fit whole is left out and takes no space, so the next one moves up, no fact ends in an ellipsis and there is never an empty line. The label on hover and on keyboard focus has them all. Below the facts stands one line that says what happened, with the step count at its right. Progress is a thin bar on the lower edge. A card has no status label.
That line has at most 42 characters, no full stop and no advice. When the server sends a short line for the run, such as for a failed or waiting one, it is that line. The full sentence shows on hover and on keyboard focus, and a screen reader hears it with the facts (`surfaces/queue/queue-row-text.ts`, `queue-focus.tsx`). A running card always has this line: the active step, or "Running" between two steps. A queued or finished card with nothing to say stays one line high. A running card grows once, when its first fact arrives. A group's line carries its progress ("7 of 12 ended · 1 failed"). When the server sends a short line for the group itself, that line comes first ("Approve the records · 0 of 5 done"), and the number of people to check shows on hover and on keyboard focus. A batch with a
cancelled member and a successful one reads "2 of 2 ended · 1 cancelled".

A group with people who need review has a quiet count at the right of that line, in the waiting colour ("2 need review"). Hires started together have their own cards, so they share one count, on the first card shown that waits. The count is a 24px-high button (`dsSize.hSm`) that opens the next person who waits. Its label on hover and for a screen reader names that person ("2 need review, open Avery Stone"). When the only person who waits is already open, the count is muted and does nothing. It reads "1 shown needs review" under a status filter and "1 loaded needs review" while some people are not loaded. No count shows at zero or while the day is reloading. When the count covers everyone to check, the line leaves out "N people to check".

The Queue is one panel with the surface, border and corner of Logs, lined up with it. Its header is a title, the options and the plus directly on that surface, with no fill and no line. Sections have no box. A section heading has the type of a sidebar group heading, with its count in the same type; Done adds "N with warnings". Done shows five runs and "Show N more" while other work is open, and never folds the selected run away. The state mark is a shape with a text for screen readers. The hovered and the selected card take a stronger outline. While the pointer or keyboard focus is on a row, its buttons take the place of the time: quiet icons without a frame, centred on the line of the name, for the actions the backend serves for that run, such as Pause and Cancel run, Resume, or Rerun. A row without such an action keeps its time. Stylesheet rules alone show and hide them (`surfaces/shell/permanent-shell.css`), and the row keeps their width free, so the name keeps its width. A hidden button is transparent and lets a press through to the row, but it stays in the Tab order and can take the focus back from a dialog. On a touch screen only the selected row and the selected person show buttons, so the first tap opens a run. For 300 ms after they appear a tap presses none of them. A person in an open group, also in a document batch, has the buttons of their own run on their own line, and their word is Paused or Pausing when that run is. Before a cancel or a delete, the question names the run or the group as its card does. The state marks of a group start in one column, each with its word after it. When the buttons replace the word, the mark stays in place, with two exceptions. The check of a person who is done hides with the word, while the label of the name still gives the status to a screen reader. The Cancelled mark in an open Person Lookup batch hides too, so it cannot be mistaken for a Cancel run button. A batch row has none of its own. Every card shows who started the run, selected or not. A link to another run is one quiet arrow icon directly after the name, for a linked run, the parent run, and the run of a one-person group; its label says what it opens ("Open OCR run, running"). With more than one such run the icon opens a menu that names each. Hover, focus and selection never change the height of a row, and a row that only a selection kept in view stays until the pointer leaves the list. A group is one row with a chevron, folded by default. While it runs, the people who failed or need the operator still show under the folded row. An open group shows five people and "Show N more", as single lines beside a thin guide line. People who differ from the finished group come first. Each person has a mark and a word, and a finished person shows the served outcome, such as Active or Saved, or Done. Only a person who waits in a group that waits carries the name alone. Everyone who waits for the operator and the selected person are always shown. A group of one person is one row with that person's name. It opens the group's run, and the icon beside its name opens the person's own run. It stands under Failed when that person failed. Its line says "1 of 1 ended" when the person failed and "0 of 1 done" when the save is unclear. Each card has one heading and counts once in All and in each matching Status option. When a filter hides decisions, a quiet count beside Options opens Needs you or failed. A partial, failed, interrupted or cancelled result changes the total to "ended". A group stands where its people put it: under Needs you while one of them waits for the operator, then under Running, then Waiting to run, then Failed, and under Done only when none of that is left. A failed person moves a group that still works only when that person is its only one, and a cancelled group stays under Cancelled unless a person still runs or waits to run. The line counts failed, interrupted and cancelled people apart. A status filter also finds a group by the state of its people, such as a filing that waits. While the pointer is in the list, runs keep their section and place, also when a remembered fact appears or goes, and new runs join the end of their section. A run that changes state there is never folded away. The places are released when the pointer leaves, when the window loses focus, when the sort, Group by, filter, day or workflow changes, and when a list key moves the selection. Each person has one status that covers the Save and the OnBase filing, and order, count, mark and word all come from it. A filed page without Save proof on a person who was stopped, failed or interrupted says "Filed, then stopped", "Filed, then failed" or "Filed, then interrupted". The word never names OnBase. A filing still at work replaces the save word ("Waiting", "Running"), and so does a filing problem, in the warning or danger colour ("Failed", "Needs review", "Stopped"). "Unclear save" is only for a Save that Relay cannot prove. A person whose own run failed, was interrupted, is blocked or waits for the operator opens that run. Otherwise a person whose filing has a problem opens its current attempt in Logs, and every other person opens their own run. A click and the list keys open the same run. An unfinished OnBase filing counts as work of its person, also after the group ended. A paused run or batch stands under Waiting to run. The search palette's filters (All, Actions, Runs, Workflows, Spreadsheets) are one row at the bottom, after the results, under a top border. Every page title, Settings and Analytics alike, is the 20px `pageTitle` step with no per-page size. A day with no runs shows one title, "No runs on this day", and the Start run button.
The queue column is `--ds-w-queue-column` (360px, the smallest width where a name, its tag and its time fit one line; 336px below 1100px window width). A running row has Pause beside Cancel. The label of the state mark has the duration ("Done in 42s", "Running for 2m 05s"), and the start time has a label of its own; the run ID is in Logs. Context about
how a run was created belongs in its information disclosure. Clicking anywhere on a member line selects
that member. Its name remains a keyboard-accessible button without a hover underline. A cut title or member name shows in full on keyboard focus. Logs group ordered action entries
under steps; read/fill observations use aligned label/value rows with shared facts at the heading. Timeline segments are
categorical and equal width. Duration text carries elapsed time separately from segment width.

Pause and Resume are row buttons. A paused run sits under Waiting to run with the pause mark, and its line says only "Paused" unless something holds Resume back.
At compact action widths, Start a run uses its existing icon and accessible name so every toolbar control stays visible.

### Shell and rail

Built in `surfaces/shell/`.

`PageBreadcrumbs` precedes a child heading. Available parents call the existing route callback;
the last item is passive text. Wizard Back changes stages, while dismissal closes the layer.
`DsBodyScope` supplies a shared content width and body rhythm. Tables hold dense records, grids
hold aligned peer facts, and short chips carry facts that tolerate truncation.
The workflow rail groups workflows under category headings, each with its own icon, and keeps a heading even over a single workflow of the same name.
Workflow labels are plain text. The current workflow has a rounded neutral fill and no left marker. Keyboard focus keeps its outline.
A workflow with a start action reserves a 24 px square for the plus, with 8 px between it and the label.
The label stays on one line and ends in an ellipsis when space runs out. Hovering the row or moving keyboard
focus into it reveals the plus without shifting the label. For a truncated label, the full name appears 8 px to the right
of the entire row, beyond the plus when present. The button name and tooltip both read `Start run: <workflow>`.
When hidden in the browser, the sidebar takes no width. Its controls sit above Queue and Logs keeps its full height.
The Baton mark appears in the loader, the setup title and an empty chat. In the setup title it is the 24 px accent symbol, then "Relay" at 16 px in the title face. The sidebar header is the word Relay alone at 20 px in the title face and the list text colour (`--ds-fg-list`), at the left edge and not clickable, beside the sidebar toggle, the notifications bell and search: 16 px icons with a 1.5 stroke in 28 px buttons, 8 px apart, on one hover fill. `favicon.svg` and the desktop icon sources come from `surfaces/shell/app-logo.ts`.

### Mac window

The Mac app has no title bar (`surfaces/shell/mac-window.tsx` and `mac-window.css`). The Queue panel and Logs are the same panels as in a browser. With the sidebar open both start at the same line, 12 px from the top, and take the full height. The sidebar starts with a 56 px strip in its own colour: the window buttons, the sidebar toggle and, at its right end, Back and Forward. The notifications bell stands in the Relay row, directly left of the search icon with its size and gap. The centre of the window buttons is 34 px from the top, on one line with the Queue's title and the run's title. The main part has a quiet edge and a 10 px corner at its top left. In full screen the window buttons leave and the toggle moves to the edge.

A collapsed sidebar is gone, with no narrow version. A row then stands above the Queue panel only, on the same 34 px line: the window buttons, the toggle, the bell, which goes up there only while the sidebar is hidden, and, above Start run, Forward with Back before it. Tab follows that order. It holds nothing else. The Queue panel starts under it, 56 px from the top, and Logs keeps the full height. The pointer at the left window edge shows the full sidebar floating over the Queue with the `--ds-elev-3` shadow after 200 ms. Keyboard focus shows it immediately. Nothing moves under it, and it is the way to another workflow. It closes when the pointer or focus leaves and on Escape; the toggle keeps it open. The bell stands in its Relay row while it floats, and it stays while the pointer or focus is on the bell or the notifications are open. Focus that would return to a control in the hidden sidebar goes to the toggle. The sidebar and the Queue panel slide together for `--ds-dur-move`, which is 0 with reduced motion.

Settings has none of these controls. The window buttons stand alone above its section list, which keeps the sidebar's colour, and the main part starts at the top of the window with the same edge and corner. Each page keeps its own title and actions.

On the set-up screens the logo stands to the right of the window buttons, and so does a focused skip link everywhere. The window is never smaller than 1024 x 720.

The top 56 px drag the window wherever they hold no control or notice. A browser shows none of this.

### Page top

Start a data page with `PageHeading`: the title and the page's one main action, then any page notice. Add a one-line description only when the operator needs it to act. A page with several views wraps the heading and its view switch in `PageTop`, with the switch last. The heading row keeps one control height with or without an action. The toolbar and content follow. A page notice sits below the title, so titles start at the same height on every page. Do not repeat the page title as a section title. When the page is empty, its main action moves into the empty state.

### Settings and setup

Built in `surfaces/settings/` and `surfaces/shell/onboarding.tsx`.

Setup method chips stay on one line, and Cancel setup lives in the Duo step footer with confirmation. The setup screen uses the house Select for method choice, with the same Security key name as its card; Duo setup asks for the security key only.
Settings navigation uses the workflow rail's hover and selected fills. Back to app replaces a visible title and a close icon, does not change under the pointer and shows the focus ring for the keyboard; the Settings heading stays for screen readers and the control is named `Back to app, Close settings`. General's App group has the Downloads path, the job end date, a Light/Dark toggle and an Animations switch without row descriptions or person names; preference failures appear at the top of Settings and an unanswered save stays visible in the workspace until a fresh read. A read-only value beside a control is the secondary grey on every Settings page. On Keyboard each command row shows its keys and one pencil; the pencil opens a dialog with one field and one bin for each key. Before the first Duo setup the Account Duo row shows Not set up, then a Set up Duo button; while the UCSD username or password is missing, the row names the missing sign-in requirement. After it, the row shows Set up or Not set up, then its icon action (Set up again, Set up); a failed read shows Duo keys unavailable and Retry; a key rename or removal closes its dialog and shows at once, then toasts success or failure, a failed one reverting. Erasing Relay data is in Account; its bin icon and confirmation button are named `Erase`. The icon is disabled when erasure is unavailable. The dialog is titled `Erase Relay data` and belongs to the active profile/session epoch, checked atomically by the server before deletion effects; pending and uncertain deletion stay disabled with visible feedback. General opens with an Assistant group whose rows look like every other Settings row: 44px, one line, the label left and the state and control right. Connection (Subscription or API key, on copies only) is a `SegmentedChoice`; ChatGPT shows the email or a short state, then its actions; signed out it shows only Connect. While the Assistant uses an API key, the API key row takes its place: dots for a saved key with a pencil and a bin, or a password field with a check, and a cross when a key is already saved. Enter saves and Escape cancels; while Relay checks the key the field is off and the check spins. Full access is a switch. Row actions on General and Account are quiet 24px icons named in their tooltips; only Connect, Reconnect, Sign in and Set up Duo keep a word, without a fill. A row has no explaining line. Only a failure adds a second line, in a neutral outline under the label; every message about the API key uses a neutral line with a thin icon. A limit shows when it matters: choosing Subscription toasts "Until Relay restarts.", and the Disconnect question says when this copy cannot renew an expired session. That row shows Reconnect, then the Disconnect icon, and Reconnect asks first because it disconnects the expired session. App, Runs and Notifications follow.
The Run picker hides parent-only previews; Explorer keeps them available for inspection.
An interrupted first Duo setup has a separate screen with the heading focused and one action, Cancel setup. Unverified cancellation focuses a recovery notice with instructions to reload and check Account. Verified cancellation follows the [Duo return focus rule](docs/reference/dashboard-surfaces.md#workspace-startup-and-duo).

Account groups UCSD username, UCSD password and Duo under University access. Workflow-specific timekeeper fields are optional. Relay retains existing profile identity for attribution.

Relay opens straight to the workspace on a fresh installation and after confirmed erasure. The previous four-field first-run preview is superseded. The Duo setup and Duo portal use owned tabs in one regular Chromium window with native tab chrome. The Duo setup window is Relay's own (the Relay lockup and "Duo setup"), built from ds primitives, with one status per method (Not started, Waiting for Duo, Added) and one primary action per state. Its steps stand on the page between hairlines, with no filled card, and only an uncertain key adds a reminder to remove unfamiliar devices before retrying. Give one reachable next step below the Duo title. While setup reads retry, show the retry status instead. Enable Device added only after Duo observes the current attempt. Hold both actions after an uncertain key change and offer Reload. Keep refused starts and unconfirmed saves inline.

### Assistant panel, Sessions console and proposals

Built in `surfaces/shell/hub-shell.tsx`, `surfaces/shell/assistant-panel.tsx`,
`surfaces/assistant/` and `surfaces/sessions/`.

Assistant proposals use a card with a tinted title row: the workflow, one fact per served row in served order (a person as Person "Last, First  EID <eight digits>", or EID alone, or Name alone; a Document; a File for an attached PDF; or a Request), a Total when there is more than one row, the mode, then Cancel and Confirm. Plan ids, fingerprints and stop-point text stay in logs. Confirmed and cancelled proposals collapse to a resolved line naming the one row or the served count. When a run the assistant started cannot finish, the chat shows one plain line, "Could not finish this", with no card and no buttons; Relay never retries it. A Spreadsheets library card shows its fixed facts instead (workbook, file, name or version changes, counts) and resolves to "Done" or "Not done". Confirm applies to runs and Spreadsheets library changes: small local changes (notification read, unread, snooze) happen at once with no card, and the reply says what changed.
The assistant panel starts closed. The launcher toggles it. Outside Settings, the saved Open assistant shortcut (⌘J by default) also toggles it. Clearing the binding leaves the launcher available. On Spreadsheets the panel stays in place. The list and sheet scroll far enough to clear it, and menus open above it. Over Logs it keeps the same size at every width: 480px wide, 16px corners, a shadow, 12px from the window's right edge, 70% of the window height up to 560px and never under 360px, 20px above the window's bottom; its top stays below the Logs card's top edge while that leaves 360px, so it does not cover the top toolbar. Its header has no fill or divider of its own (the body's fill, the same in Chat, History and Activity); History is a search field with a 28px Chats / Activity toggle beside it. An empty chat shows the Baton mark at 72px, muted at half strength, with "How can I help?" at 20px regular under it, centred in the space above the composer and with no other text. Nothing else in the panel has a logo: no mark in the header and no avatar beside replies. Logs, the queue and the workflow rail never move or narrow for it. The panel is not draggable. The launcher is a floating button over the queue and Logs and over Spreadsheets, in one shared place, not part of the queue header. The rest of Settings and sign-in do not show it. It drags anywhere in the window by mouse, touch or pen, follows the pointer without a jump, lifts slightly while held and settles in 240 ms; a press of up to 4px of movement (10px for touch) opens the Assistant and a drag never does. Let go past an edge, it comes to rest 12px inside; let go within 48px of its corner, it returns to the corner. With focus, the arrow keys move it by 16px and Home returns it to the corner. The place is kept for each profile on this computer as a share of the window, so it stays inside at any window size. It fades out while the panel is open and takes focus back when the panel closes, by the shortcut too unless focus was outside the panel. It sits above the workflow rail and below drawers, dialogs, menus and toasts. Reduced motion removes the lift and the settling. Logs leaves 64px under its last entry and centres Jump to latest, so neither lies under the button. Its tooltip shows "Assistant" and the first saved shortcut, if bound. At rest it is a plain 20px target; any other state shows the Orbit mark, which carries it: amber needs-you (never an accent dot), thinking while a reply is pending, working while a decision confirms, then done or error for a moment; reduced motion shows it still. Sessions is a console docked under the queue and Logs, never under the workflow rail: flush to the window's right and bottom edges, square corners, a top border only; the queue and Logs shrink to make room. It opens and closes from the Sessions console icon at the right end of the rail footer (pressed while open; a green dot while workers only wait, blue while any runs), beside Add workers (dimmed with a tooltip that says why while it cannot act); Settings sits alone at the footer's left end; the footer shows no profile name, initials or email. Opening from the icon moves focus into the console, and closing it (the console's ×) returns focus to the icon. Its 42px header is a chevron that collapses the cards, the users icon, `Sessions`, a short vertical divider and `2 running · 1 starting · 1 idle` as muted text, with × at the right end. The console sizes to its cards up to its height (320px at first), resized by dragging the top border or with the Up and Down arrow keys on it (120px at least, leaving 160px above it). Settings hides the rail, console and floating assistant and disables the Open assistant shortcut; on Spreadsheets the assistant floats beside the page and its shortcut works. The Settings back arrow restores the previous layout. Icon controls are 28px with an 8px corner (24px with 6px on cards); hover is a soft tint on the hovered control only, press is a darker tint, and nothing but the dragged launcher moves, scales or glows; colour transitions last at most 120 ms (ease-out) and stop with reduced motion. The assistant's menus use the shared menu surface (16px corner, 8px rows, 14px text, 12px muted labels), and the composer buttons are 28px with 13px regular text. Its header holds the title and 28px history, new chat and close buttons. Replies are flat and operator messages are filled bubbles, with each attached file as its own small card above the bubble (file icon, name, type). The composer is a borderless filled box with 20px corners (text on top; below it `+` and the approval menu on the left, a hand icon named in its tooltip while Relay asks before every action, and on the right the model menu (the model, its effort in a quieter tone and a chevron), a Voice button that stays off until voice input exists, and a round Send, filled once there is text), with the chat notice above it when there is one. For the account it shows the served reason with its action (Sign in or Open Settings) and never blocks the dashboard or the composer. The assistant is usable as soon as ChatGPT sign-in works; there is no assistant test. Help replies cite the relevant dashboard location or help heading in the answer. The composer has no focus ring on the box. The model and effort are picked in the composer's model menu (Select model, then Thinking effort), from the signed-in account's models and the effort list (Light, Medium, High, xHigh, Max); a pick shows at once and saves the selected person's choice without a chat turn, and a refused or unknown save goes back and shows the normal command toast. Until the models are served, the model and effort are plain muted text. The approval menu offers `Ask before every action` and, only while Full access is on, `Full access` (shown in orange in the composer, always with its words). Served model and effort labels use the selected person's preference; with no served model only "Model unavailable" shows and the effort is hidden, and neither shows while the account line above the composer names the problem. Restored chat text keeps its source revision and cannot restore confirmation or verification authority.
An answer table wider than the panel shows a fade and a small chevron at its right edge until the end is in view (`surfaces/assistant/assistant-reply-parts.css`).
Browser captures stay inline as their own screenshot rows, with equal cards and captions below. In Data they sit under the fields of their step, inside its card, with one divider between them; a step with only screenshots has no divider. Before- and after-submit captures each keep their boundary caption.

### Card-level failures and toast rules

`FailureNotice` is for surface-level failures (a list, page or panel that did not load) and keeps 8px above the assistant chat bar. A failure that belongs to one card or control shows inside that card instead: a small triangle and a short status in the card's own description, and the card's own Retry button in its button spot (the Settings ChatGPT card); no separate notice above or below it. Settings changes are optimistic: the new value shows at once, nothing greys out and no "Saving" text shows; an acknowledged save toasts success, and a failure reverts the value and shows one row at the top of the page.

A one-off result toast dismisses itself. A `sticky` toast stays until closed and shows again when its surface mounts while the condition still holds. Queued-run worker warning rows have no timer or dismissal control. A toast only notifies: one sentence on one line, never a button or an X; clicking it (or Enter) dismisses it. The open Sessions panel's top always ends 8px below the stack (expanded or at rest), its cards scrolling in what is left; It names only a page or control that exists, in plain words ("Fix it under Checks in the Start run dialog."); the control lives on that surface. These stay inline: field validation beside its input, anything inside a dialog or drawer (toasts are inert while one is open; a refused Run/Rerun Start keeps the dialog open with its reason as a row and everything typed, and the next Start needs a new plan), confirmations that need two choices, empty states, and a failed step's decision in Logs.
A dialog's own surface is a script focus target (`tabindex="-1"`), not a Tab stop, and the focus rule does not count it as a control.
Required browser slots without an observed session read “Not opened”; observed health failures stay “Unavailable”.

### Dialog rules

Every dialog is one soft card: a 20px corner, no border, the `--ds-dialog-bg` fill, a 20px semibold title, a plain 16px close X with no box at rest, fields through `Field` in a `DialogBody`, and Cancel (secondary) then one primary confirm on the right; footer buttons are 32px tall with a 10px corner, sized to their label, 12px apart, and a confirm that is off is flat grey (`--ds-button-off-bg`), never a faded accent. A small dialog (single-field edits, renames, confirmations) has a 20px inset, the X centred 28px in from the top right corner, a 13px medium label over a 36px field with an 8px corner, and the field 20px above the footer. An edit's Save stays off (flat grey) until the value is valid and changed. The UCPath username and password are required, so no Settings row or dialog offers to remove them. A destructive confirmation is a question naming the thing ("Delete this run?"), one sentence saying what is lost, Cancel focused first and a red button naming the action ("Delete run"); it shows no ids or revisions. Add workers is one sm dialog with no description line and one row: the workflow select, each choice ending `· N now` (the workers that workflow already has), and one Workers stepper (a single bordered control: minus, count, plus, minimum 1); the confirm reads `Add N workers` (`Add 1 worker`).

### Run logs

Shared by every workflow's served Logs (`projectRunLogs`, `surfaces/run-detail/logs/`); display only,
so evidence and Run data keep every observation.

Shared by every workflow's served Logs (`projectRunLogs`); display only, so evidence and Run data keep every observation.

- Show one operator-readable sentence or labelled row per fact; never an internal control, selector, task, node or field name.
- Name a step's system as UCPath, CRM, Kuali and the like; local work shows no system.
- Show declared operator fields as aligned rows (label, eye or pencil icon, time, value). A value Relay failed to read reads "Could not read" in a muted danger tone.
- Hide browser gestures whose label comes only from the UI registry; a gesture appears only through a declared operator label or field.
- Hide task diagnostics: an info note with structured fields repeats the labelled rows. Warnings and errors still show.
- One row between the timeline strip and the content holds an unconfirmed answer, stays while the content scrolls and leaves its first line in place: "Answer not confirmed yet" in plain words at the left and, at the far right, a repeat icon named "Send the same answer again". While a replay is being sent the row stays and says "Pending" without a button. It also stays, under the header, while the logs cannot be read. Any other notice about the run ("Decision details unavailable", why the run cannot start) is words on one line under the title, at every width. The Refreshing spinner takes no width, so no notice moves or shrinks a header control. A screenshot Relay cannot read is said where it would stand: "Screenshot unavailable." on its log line, and in the card of a review that offers no answers because of it.
- The timeline strip sits under the header: one equal-width bar per planned step, with the step name above and its status or duration below. It shows the moment a worker claims the run, with the first step's heading, before any step logs; a queued run keeps Queued.
- Keep recorded actions and their status together on one line, such as “Check pending terminations · Done”. Leave stage state to the timeline strip.
  Skipped keeps one line, "Skipped · Not needed for this run". A wait or cancel keeps its line.
- Never write a "<step> completed" line for a step with no rows.
- Label a capture with its step's system and "Browser"; its caption is its label, else its capture time.
- A failed step follows the failure rule under Decisions: its failure title, the catalog sentence for its code, and the write outcome in operator words ("Nothing was written."). Never "Write state: …", a developer remark about the panel, or a failure code.
- Do not repeat a fact between the card, the row, and the timeline.

#### Steps

- One time per step, in the left column, on the baseline of the text beside it. Rows inside the step have no time.
- A step reads in order: page cards, clicks, captures, then its outcome line, then any decision.
- A page card shows the page name and its mode (Fill, Read) on the right. Its values sit in rows under it, or in one table when the page lists records.
- A click is a plain line with the pointer icon: "Clicked Search". Never draw it as a button.
- Every finished step ends with one outcome line in Explorer's words, with a check icon.
- Reference spreadsheet comparisons and their review belong under the step that uses them. Show
  each comparison once and keep reads without operator-facing results in the background.

#### Decisions

Every manual choice or input is one `DecisionCard` (`surfaces/run-detail/logs/decision-card.tsx`) in the step, under the evidence it reads.

- Anatomy, in order: title (what happened, `text-heading`, with no icon, badge, side word or line under it), one context line, the control, then Confirm (primary) and Cancel run (secondary, which cancels the run). Enter confirms; Escape only closes an open dropdown and never cancels.
- The control: a short choice list is a narrow dropdown (`w-80`, not full width) whose options each carry a one-line hint, with the recommended option preselected (read-back failed: Check again). A read-only card with no answer selected reads None selected and lists the served answers with their hints; it selects nothing and Confirm stays disabled. A typed value is a labelled input. The primary reads Confirm when the control holds the answer; a card without a control names its action (Retry step, Resume, Approve match).
- For an unclear termination save, the question holds the UCPath results above the answers. Show Attempt 2 and later attempts in the context line. Check again files nothing. A valid number changes Confirm to `Saved as T00000000`. If the number would not fit, keep the button at `Saved` and the full number in the field above. Keep both buttons in place while sending and after refusal. The answered card reads `Saved in UCPath · T00000000` when the server has the number, followed by time and person.
- Answered, the card stays in place with all its content (title, reason, While trying to, values). Only the action row (buttons, Next step select) becomes one line: glyph, outcome in primary, then "<time> · <person>" in grey, the time in the Time format (or "assistant on behalf of <person>"). Outcomes: `Retried` (retry glyph) for Retry and other retry actions, `Run cancelled` (muted ban glyph) for Cancel run, `Match approved` (green check) for the identity review, `Resolved` for Resolve, and for a typed answer the confirmed value, `Transaction confirmed · T00000000` (green check). The identity strip label becomes `Approved` (green) or `Rejected` (red). No `Answered:` prefix, no option name, and no focus ring on an answered entry. Held and parked cards follow the same rule.
- The card never carries assistant suggestions or "use for all" choices. The recommended option is preselected, the assistant talks in its own panel, and a batch of the same fix goes through the assistant's Proposal card, which names each person.
- When an assistant answer includes check evidence, a blue **Check in UCPath** link sits below the answered line and opens the check run's Logs on its recorded day.
- Picking one of several records uses the same card. Its title names the list ("Matching rows") and the question names the form for screen readers. The table and the buttons stand inside the card, and the table lines up with the title:
  - The first column is the selection mark (an empty circle; a checked circle in the info colour when chosen), and the chosen row takes the selected surface.
  - Columns wrap between words. Department takes the spare width. When the words still do not fit, only Department, heading and cells, breaks inside a word, so names and employee IDs stay whole and the HR status stays in view at 1024 px. No value is cut off (operator decision on #795). A table that still does not fit scrolls sideways.
  - A status that needs attention (On leave) takes the warning colour. The column that can warn (HR status, UCPath check) comes directly after the name.
  - Only the hire review keeps its own title ("Review before writing") and one quiet line under it, because its unconfirmed matches are shown nowhere else. Its title stays the same whichever next step is chosen. Confirm stays disabled until a row is chosen.
- The last row of every pick is a fill row for the operator's own value. There is no "None of these" row: typing a value selects the fill row and clears any picked row, and picking a row clears the typed value. Confirm stays disabled until a typed value is valid.
- A match to approve shows a Request and UCPath table: no filled header, quiet column names, muted labels that start under the title, and the two values side by side in equal columns, at most 640px wide with full-width hairlines. A different value has a ≠ sign before it, is semibold in the warning colour and has a "differs" name for screen readers. A narrow log stacks the two values under their label. Data compares saved roster rows in the same table inside its step's card, with no controls, between the step's fields and its screenshots, with a divider between each. When stacked, its values are labelled "Row 12" if every compared row has its own row number. Otherwise the full source name stays, wraps and keeps clear of the ≠ sign. Four or more rows stack there instead of scrolling sideways.
- Conflicting Onboarding roster rows are a list of choices in Logs, not a table. Each saved row is one full-width choice: the legal name, then every other value that differs with its label, then the full source name. A value that differs is in medium weight and has a "differs" name for screen readers, with no ≠ sign or warning colour. Details at the right of a choice opens the whole row under it, one row at a time, and keeps the pick. When every row has its own row number, the last choice is a row number field beside its label.
- A difference from a reference spreadsheet uses the same table with the columns Run and Spreadsheet and one row for each differing value. An empty spreadsheet value reads "Blank". The quiet line under the title names the workbook, worksheet and row. Values from another worksheet row stand in their own table under their own line. The buttons are the served answer ("Continue anyway", primary) and Cancel run.
- A value to correct is the card's input, prefilled with what Relay read or typed.
- A failure uses the same anatomy. The question is the failure title in the danger colour (the card keeps the normal border; only the title is red), and the note is the catalog sentence plus the write outcome. The action is Retry step when nothing was written. There is no Add note action. A recorded field stands in the tight table under the note with the columns Field, Value and Outcome. The last completed action stays in the step timeline and is not repeated on the card.
- When the site rejected a value Relay typed (phone, address, date, ID) and nothing was saved, the failure shows a labelled input prefilled with the rejected value and the primary "Retry with this <value>" ("Retry with this number"). It is never offered after a committed save.
- When a write saved but its read-back failed, the dropdown options are, in order: Check again (repeats only the read-back), "Checked by hand, continue", `Withdrawn in <system>, file again` and "Mark as failed" (ends this person's run as failed and files nothing). The file-again option names the written system (for example, "Withdrawn in UCPath, file again") and is available when Relay can read it again. "File again" first reads the system and proves the saved record is gone or withdrawn, then files once; if the record is still there, a toast refuses it. Relay never withdraws a submitted transaction itself.
- An unconfirmed write (parked, or uncertain after a restart) asks "Did the <record> save in <system>?". The note says what did not confirm and where to check. The dropdown offers "Saved in <system>" (preselected; with a number input when that system issues one) and "Not saved, <what Relay does next>".
- An Emergency Contact batch is one parent run for the PDF plus one member run per person, each with its own log. The queue row is titled with the PDF file name ("Scan_0412.pdf") and shows the standard member list with each person's status; there is no summary line. A failed member’s Logs body shows the failure and Retry. A rejected value adds the fix-and-retry input. The parent log reads the document, records the approval and lists the records handed to members.
- A cancel in progress is one line with a loading icon. It has no actions.
- An interrupted run opens at its last line unless a link or an unanswered decision takes priority.
  It ends with the plain line "Run interrupted" and its time. It has no card, colour or button. Rerun is in the run header's menu and on the Queue row. An unclear save still asks its question.
- A refused answer is one `FailureNotice` line under the buttons of its own card, brought into view once when it arrives, and always a toast with the same sentence. Pending stands beside the buttons, except for a replay. "Answer not confirmed yet" stands only in the row above the content, never at the card. A question that is still open never says its answer is confirmed: a sent answer reads "Answer sent.", and a finished check says what it found in the neutral tone, or "Checked. Still unclear." when it could not tell. The transcript does not change.
- Buttons are standard size: Confirm, then Cancel run. Cancel run is secondary, never ghost text.
- No left rails, tinted bands, status pills inside the step, icon plus bold title plus grey subtitle, or helper paragraphs.

#### Review records

Review records opens in a dialog over the dashboard. The queue card, notification and Records item in the Logs More menu open the same dialog. The Logs panel stays in place behind the scrim.

- Size: the shared lg width (880px) by up to 800px tall, capped to the window with 24px margins.
- Header: the Start run header, with `Review records` as the title and the workflow name small and muted below it; the standard 28px close. Escape and close keep the edits as a draft.
- Body: the page (3/5) and the form (2/5) fill the dialog edge to edge, with one hairline between them, between records and above the footer. There are no cards or frames inside, and everything sits on `--ds-dialog-bg`. Everything lines up on the 20px dialog inset.
- One scroll area holds the records. Each record's page stays in view while its form scrolls. The include box, name and status badge share one 44px row that stays on top of the form, level with the page's zoom out, zoom in and full screen buttons. `Record N` stands on its own line below, so the card keeps its height when that line also says `Selected`. A left-out record's name is muted.
- Full screen makes the page viewer fill the dialog body (record column and footer hidden), the icon becomes Minimize with the tooltip "Exit full screen", and the page opens fit to the viewer. Escape leaves full screen first; a second Escape closes the dialog and keeps the draft.
- Fields use the same edge as every other field, `ui-stroke`. Two short fields share a row, and a field without a partner takes the whole row. A field with a problem has an amber border and says `Needs review` or `Illegible` below it. Under the name, one line counts them (`3 fields to check`) and moves the focus to the first. A problem without a field keeps its own line there.
- Footer: `N selected for approval` left; `Discard` and `Approve records` (primary) right. Each blocked record is one link (`Record 2 needs review`) that opens the record. The focus goes to the name when the reason stands below it (identity or contact address), and otherwise to the first field that says `Needs review`. A long list scrolls inside the footer. There is no Add record: new records come from running another session.
- A contact selection blocker appears on its editable record card.
- Emergency Contact records show only what the workflow needs. Employee: Employee ID, Employee name, Date completed, Home address, Cell phone, Home phone. Emergency contact: Name, Relationship, Address, Cell phone, Home phone, Work phone.
- Built by `ReviewDialog` in `surfaces/run-detail/review/review-dialog.tsx` over the ds `Dialog`; no ds change.

#### Status signals

Running notes and active or cancelling substeps in live Logs use the Queue spinner. When a step restarts, earlier Running notes keep their rings still. Retained logs stay still while a refresh is pending or refused. Paused, waiting, stopped and historical runs keep their marks still, as do reduced motion and Animations off.

Each state has a Queue status icon and a timeline bar. The run header shows a status badge except while waiting for Duo. Waiting uses the warning colour of the queue's Needs you band for the hatched bar and wait label. Waiting and parked runs sit under Needs you, failed runs under Failed.

| State | Header and queue | Step details |
| --- | --- | --- |
| Waiting on Duo | See the [Queue status icon and labels](docs/reference/dashboard-surfaces.md#queue). | Follow the [Run Detail header, timer and phone instruction](docs/reference/dashboard-surfaces.md#logs-and-timeline). |
| Waiting for you | Review (`waiting`), hatched warning timeline bar | "Waiting" and the wait time, warning colour |
| Write parked or uncertain submit | Write parked (`parked`), dashed warning outline timeline bar | "Parked" and the wait time, warning colour |
| Failed | Failed (`failed`) | "Failed", danger colour |
| Paused | Queued with the label Paused | "Paused", muted |
| Cancelling | Cancelling (`cancelling`), muted timeline bar | "Cancelling", muted |

The waiting segment is a solid warning hatch (warning stripes on the table colour), never black stripes. Step labels use the secondary text colour and the bar carries the state colour. Segments are one row of equal width; each label stays on one line and ends in "…" when cut, with the full name on hover and keyboard focus, and the row never wraps. A step under one second reads "<1s". Skipped is a dashed outline and Upcoming a solid outline. Upcoming appears only while the run can still reach the step. In an ended run the same solid outline carries a label under the bar: "Not run", "Partly run", "Previewed", "Already present", "Not recorded", "Partly recorded" or "Not reached".

### Explorer

Built in `surfaces/explorer/`.

Explorer is a generated review spec of what a workflow does. It never shows simulated runs or action buttons.

- Run options sit above the step list in four equal columns, with no visible title. The group and its
  heading are named "Run options" for screen readers. Each label takes one line above its select.
  If the label ends in an ellipsis, show the full name on label hover or keyboard focus on the picker. Only the accessible name of a step choice starts with “Step:”.
- The workflow picker, Run options and step decisions use the panel fill at rest, the shared card
  hairline on all sides and a chevron. Hover changes the fill. Keyboard focus adds the blue outline.
- A same-authority refresh keeps the mounted definition, choices and focus. A passive recovery moves focus to the definition when it removes the focused Retry.
- Step 1 is "Open browser sessions", with a chip for each system the run signs in to. Logs never show this step.
- A step reads: title and system, page cards, clicks as plain lines ("Clicks Search"). Its description and checks are in the hover label of the info button beside the title, never on the page.
- A decision point is a select under the evidence it reads, including terminal reads such as employment status (Active, Inactive, Not found). It lists only the outcomes the workflow declares there; what happens next is its hover label and its screen reader description. There is no "Anything else" entry. Changing it changes the steps below.
- Explorer has no line for a failure the workflow does not list.
- The workflow picker in the heading lists child workflows indented under their parent.
- Explorer renders steps, page cards, field rows, click lines, pick tables and notes through the shared components in `surfaces/shared/steps/`, the same ones the Logs panel uses. It holds no copy of them; a change to their look is made there once.
- When an outcome stops the run, the steps after it are hidden and the run's end line states the stop in the danger colour, once.
- There is no "If" label. Fill values keep their source button. Sample values come from the definition's examples.

### Assistant conversation

Built in `surfaces/assistant/assistant-reply-parts.tsx` and `surfaces/shell/assistant-thread.tsx`.

The panel never shows a run live. A chain draws no plan: the runs it started stand in one table of links, a failed step says "Stopped at" with its name, and the approval of a later step is asked like any other.

The assistant operates the dashboard through the operator's own commands and checks; it never edits workflows or code. It writes like a person: the answer sentence comes first, and it never explains behaviour that Relay enforces.

#### How the panel shows data

Everything in the panel is conversation: sentences and bullets. Links in text are blue and underlined, with a pointer cursor, and they only open data: a person, a run, a log, or Show in Queue. In a table the name keeps the text color, a small quiet arrow stands at the right end of the row, the whole row opens the run, and the name is underlined on hover and focus. A link never acts. Actions happen only when the operator asks, or replies yes to a question. Only links in text use blue; a value that opens nothing uses the primary text color at medium weight. People and runs always stand in one table: a sentence as its title, quiet column names, full-width hairlines and the person first in medium weight, with no frame and no fill. More than eight rows show the first eight, then "Show all 23" opens the rest in place; a proposal that waits for a yes always shows every row. A proposal that Relay recorded asks one short question above its table: "Start a dry run of Separations for 1 request? Reply yes to start." The question is in medium weight, the rest in regular weight. A run that saves ends with "Reply yes to start and save." The table lists every person or file a yes approves. Under them, after a 12px gap in the same table, stand the run's values as quiet rows, the label at the left and the value at the right: Saves, Browser, Screenshots, and the workflow's own options such as OnBase filing and Roster. "Saves: Yes" is in medium weight and the primary text color, never quieter than the rest. The values are served as fields and are part of what the yes approves; the message text says them too, for copying. A sentence that no value replaces stays above the table, so an older proposal keeps all its sentences. Nothing follows the table: no option line, no icon, no hint to change something. A plan with several steps asks once ("Start these 2 steps?"), then each step has its own title, table and values. The question always comes before the request to reply, also when a step was skipped whole. The values stay above the soft fade of a wide table. The approval comes from the served `proposals` marker, never from wording: text the model wrote, and text quoted from a file or worksheet, never asks this way. After the yes the same table stays in place, says "Started Emergency Contact" and links each person to the run. Its values stay under it. A closed proposal that started nothing says "You replied yes · 09:31" with a check, or "Closed without a yes" with a ban icon. The approval has no controls, because it stays a typed yes. A reply that opens with a failure starts with a red alert icon. A list, table, heading or bold text the model writes becomes bullets, numbered items or bold text. A list where every item is a short label and its value is drawn as label and value rows, and rows that name the same columns become one table: a quiet header row, aligned columns and thin lines between rows. A table too wide for the panel scrolls sideways in its own focusable region, never the chat. Its first column stays in place, long text wraps at 240px, and a soft fade marks each side that has more. Its scrollbar shows only on hover or keyboard focus. Both keep every word. What Relay cannot read with certainty stays as written, and none of it gets a label, a link or an icon. Replies have no frames, checkbox rows, cards, tokens, tinted boxes or Undo controls, and their only buttons are "Show all" under a long table and Copy under the last answer. Red appears only on that icon and a failure word.

| Amount | Shape |
| --- | --- |
| One fact | One sentence; the value in medium weight. |
| People or runs | The table above; each row opens its run. |
| Other lists (values, options) | A sentence, then one bullet per item. |
| More than 8 results that Relay does not list in the chat | One sentence with the count and a "Show in Queue" or "Save to library" link. |

- **Changed and new values** use medium weight in the primary text color. A changed value shows the old one struck through and muted, then the new one. A source shared by every value is named once in the sentence ("From Kuali SIM-50112."). A value with its own source names it in brackets after the value ("(Scan_0412.pdf · page 2)"). Relay refuses a manual value with no source: a toast "Value needs a source", and a sentence saying what to provide.
- **Starting a run** (anything that leaves the machine: saves, submits, re-filing, gate answers, starting OCR) is the question and the request, then the table with the exact people or files and the values. A run is real unless the operator asks for a dry run; then the question says "Start a dry run of" and the table says "Saves: Nothing".
- **Approval is a typed yes that Relay recognises, never the model.** Relay treats the operator's next message as approval only when it is a short, explicit yes ("yes", "yes file it", "approve", "go ahead", "do it"). Anything else goes to the model as a change request, and it proposes again. The model can never approve. After a yes, the table of the proposal links the started runs, or the line "You replied yes · 09:31" records it when nothing started; whether each row was filed is shown by that row's own result.
- **A started run** is a link in the table "Started Separations". It opens the run in Queue with its Logs. The chat shows no step, status, spinner, count or Stop for it; the operator follows and stops it there.
- **A new day or a break of an hour** shows the day and time as one centred line above the question.
- **Checks without approval.** Read-only sessions (Person Lookup, UCPath or Kuali checks) start without asking and appear in Queue and Logs, with the line "Started by the assistant for <person> · read only". Watching runs lasts while any run started today is active, and a decision that needs the operator raises a sticky toast with Open.
- **Edits** (spreadsheets, library, settings, run names, filters) apply at once: one sentence with the old value struck through and the new value in medium weight, plus a success toast with no action. To undo, the operator asks ("undo the tracker change"); the assistant finds the change in its Activity, reverts it, and states it the same way ("Changed Separations tracker row 65 back: 04/24/2031 → 04/23/2031.").
- **A stopped run** is the reason in one sentence (the failure word red), then a question ("Want me to retry from Read timecard?"); the operator replies yes.
- **A failure** is "Failed: <what>. Nothing was saved." followed by a question ("Want me to try again?"), never a link.
- **A choice** lists the options as bullets and asks for a reply ("Reply with its number."); ids may link to the record they name.
- **Refusals and blocks** are one sentence: what was not done, the real reason and one link ("Not started: T00042871 is already pending, filed today 09:33. Open log"). A message that surely did not reach Relay is a toast "Message not sent"; its text and files stay in the composer. When Send again is not enough, the reason stands as the one-line notice above the composer ("This chat is too long"). When that is unknown, a notice says so until Relay has checked what it received.
- **Several matches for a navigation** ("Open today's EC failures"): Relay filters the Queue to them and opens the first in Logs, and the chat lists each one as a bullet link.

- **A notice about the chat itself** (account, usage limit, model, not saved, outcome unknown) is one line about 40px high, 8px above the composer, with the fill and radius of the queue card: a thin icon, the text, and at most one action at the far right. Retry is an icon; any other action is a short text button. One shows at a time, the most important first. In a narrow panel the text is cut and stays on one line.
- **A list that could not load** (Chats, Activity) or a chat whose history could not load shows only a centred icon, one line such as "Could not load chat history" and Retry: no older rows, no search and no second notice about it. The message the operator has just sent stays under it until its reply is there, and an account, sending or reply problem keeps its line above the composer. The Chats / Activity toggle and the composer stay.
- **Queued messages** stand in one card 8px above the composer, with its fill and radius: one line per message in sending order, a hairline between rows, and quiet Edit, Steer and Remove icons at the right. Steer lets the current tool finish before taking in the message. A yes, retry or approved start finishes separately. No files show there. The card is as high as its rows up to three; with more it scrolls. A notice stands above it. Edit opens the message in the composer; it keeps its place in the queue, and the unsent draft and the approval choice return afterwards. If another window changed the message, “Changed in another window” appears above the draft. Press Save twice to replace that version. The draft is read-only while saving. When the original leaves the queue during the edit, a grey line in the composer says so and names the files that are no longer attached.
- **Waiting for a reply** is the words "Preparing a reply…" with a slow light passing over them; with reduced motion they stand still. After Stop it reads "Stopping…" until the reply ends. It is the only sign that Relay works, and the reply takes the same place.
- **Rhythm**: text is 13px on 20px lines. 16px separates blocks, 8px a heading from what it names. The title, replies, tables, cards and composer share one left edge at 16px.
- **An attached file** is a tile 64px high in one row at the top of the composer; the row scrolls sideways and fades at the edge. A picture fills a square. Any other file shows a small page with its type, its name cut in the middle, and the pages of a PDF or the size below. Remove appears on the tile corner on hover, keyboard focus and touch. While Relay reads the file, a spinner stands on the page. A file that failed says why in the second line, with Retry as an icon when that can help. A sent message shows the same tiles above its text at the right edge, as wide as their names; they scroll sideways only when they do not fit.

#### Decisions in Logs

- The Logs `DecisionCard` has no assistant suggestion. What the assistant thinks about a decision lives in its panel.
- The assistant answers a decision only when Relay confirms the evidence the decision declares.

#### History

The history icon opens History, with two tabs: Chats (the chat list) and Activity (today's reads, sessions, edits, approvals and refusals as rows, each opening its log). A chat is one row, its title at the left and its age at the right. Rename and Delete take the place of the age on hover or focus. When they or New chat are off, they have the 45% opacity of every disabled icon button and no hover fill.

### Data screens and notifications

Built in `surfaces/spreadsheets/`, `surfaces/activity/` and `surfaces/notifications/`.

- Spreadsheets and Records are separate Settings pages. Neither has a description.
- Records has one toolbar row, 32px high: the dates at the left, the search over the free width, then workflow, result and Export,
  always last, at the right edge of the table. The search shrinks first, to 160px; when the row is still too narrow, the right group
  moves below the dates and the search as a whole. The old rows stay while a search is pending. The Result header shows
  a spinner named “Searching records” during a search. During a sort, paging or refresh a spinner named “Loading records”
  appears there after 300 ms. Export and paging stay disabled
  until the answer arrives. An edit to the search cancels any pending download. Export also stays disabled when custom dates differ
  from the loaded dates. An empty search result says "No records found" in the middle. An empty page shows one icon and one line in
  the middle: "No records today", "No records in this period", "No records match these filters" or "No records yet"; with no records
  at all, Export is off and its tooltip says "No records yet". Export is a menu that asks for a workflow first when none is chosen.
  Export items without matching records are disabled. The table starts 24px below the toolbar, with no heading between them.
  Screen readers announce record and person counts.
  Workflow and Result are menus of checkboxes that stay open while choices are checked. "All workflows" and "All results" come
  first and clear the others. The closed menu names one choice and counts more ("2 workflows"); its width does not change.
  Choices in one menu widen the result, and the two menus narrow each other. One workflow hides the Workflow column. With several
  workflows Export asks which of them to export.
  Person, Workflow, Result and Time are sort buttons in the column names. Only the active one shows an arrow, in its
  direction, and sets `aria-sort` to it. The first press sorts descending, the second ascending, and the third returns to newest
  first with no arrow. Another column starts descending. Sorting starts at the first page and keeps the old rows, their arrow and
  the focus until the answer arrives.
  When some records are not fully identified, a neutral info button beside Person opens the breakdown by reason.
  Its accessible name includes the number of affected records. The arrow comes first, then Person, at least 168px wide and broken between words. The rows of all
  workflows stand newest first unless a column is sorted, and every row names its person. The columns keep their widths from loading to the rows and to a
  search, whatever the rows contain; Person takes the free width. A record without a verified person has its label in grey. The
  quiet last column is Time: the start time for one day, the short date and the time for several. The column names stay in view
  while the page scrolls down, and the arrow and Person while the table scrolls sideways. A page change scrolls the section to its
  top and leaves the focus on the pager. A table wider than the page scrolls sideways in its own focusable region. There a thin line
  marks the right edge of the Person cells, and a focused control never stops under them. A row opens its evidence, Open Logs and
  Copy run ID. Job is part of the evidence. A line without a value is left out. Show the attempt only after the first. Evidence
  times say Pacific. Each evidence button names the person, adds the attempt after the first and numbers repeated names. Job numbers
  appear only in open evidence and exports. Export names one or two chosen results and counts more, and says when it follows the search, beside the dates
  and the workbook. An unreadable run message includes the workflow label when available and omits the run ID. Open Logs goes to
  that exact run. Explain future dates without a Retry action. A selection that could not load shows only the centered message,
  never the old table; after a failed export the table stays: Refresh when the records changed, or Open Logs when a run is
  unreadable, replaces the counts on the line above the table, and any other export failure shows a toast above the table and leaves
  the counts in place.
- Spreadsheets: in the dark theme a workbook cell fill is drawn as an 18% tint with the normal text colour; the light theme draws it in full.
- Spreadsheets toolbar: the list has one row under the title, as wide as its rows: the search takes the free width, then the tag filter, then Import, all 32px high. A read-only list has no Import and the search takes its place. The title row holds only the title. An open spreadsheet has one row above the grid, 32px high and as wide as the grid and its panel: the search takes the free width, then the worksheet choice (left out for one worksheet) and, on a read-only sheet, Columns with its matched count, or "Not mapped" when it has none; its menu lists each missing field on its own line. Selecting cells adds no control: Ctrl+C or Command+C copies them. Below 640px the search takes its own line, also while the sheet loads. The worksheet list is a `DropdownMenu` and the columns are a `Popover`: both open over the sheet, and nothing on the page moves when they open, filter or close. A worksheet row has the name, the matched count and the check on the chosen one. More than seven worksheets add a find field above the list, which takes the focus. A sheet with formulas or formatting Relay cannot edit opens read-only without a sentence on the page. Its Columns popover starts with the reason and, with write access, says to import the worksheet as a CSV file to change columns; the region around the grid has the reason as its description for screen readers. An amber dot on the worksheet choice marks a worksheet with unmatched columns and has a text for screen readers.
- Spreadsheets and the assistant: the floating Assistant button is the way in. Scrolled to its end, the list stops 12px above the button in its corner. The composer names the captured rows ("All 11 rows in", "3 selected rows in", "5 matching rows in", then the worksheet and workbook). Closing the assistant returns focus to that button.
- Spreadsheets access: a sample shows no notice; an unavailable environment shows its one notice. Search, tag filters, worksheet selection and preview stay available. Import, edit controls and external links are absent. A list that could not load shows only the centered message with Retry: no search, tag filter or rows. The search text and filter are back with the list. Library changes require a fresh list.
- Spreadsheets navigation: the breadcrumb starts 28px inside the Settings pane, centered 28px below its top. The title, tags, toolbar and table stay in the centered body. One line holds the muted Spreadsheets button, a small chevron and the current workbook or draft name in regular primary text. Only the name truncates. Hover reveals a clipped name in full. Spreadsheets takes focus on open and returns to the focused row and list position. Held Enter cannot activate Spreadsheets, activate Retry after a failed open or reopen a row. Failed opens announce the failure and focus Retry when focus is still with the workbook transition. Tab reaches the worksheet. Arrow keys select cells and Shift with an arrow extends the selection. Escape clears it without scrolling. Tab or Shift+Tab leaves the worksheet in one step.
- Spreadsheets import: Import is a menu (From this computer, SharePoint link), never a dialog first. A picked file opens a draft page (name, tags, preview) with Discard and Add to library; the draft is not in the library until added. Discard and the Spreadsheets button drop an unchanged draft at once and ask first when its name, tags or columns changed. Cancel returns the focus to the control that asked. SharePoint import completion and feedback belong to the dialog that submitted the link and end when that dialog is dismissed.
- Spreadsheets tags and pins: Add tag on the draft page and + on every list row open one tag menu: search the library's tags, check to add, type to create. A list row shows a slanted pin, filled when pinned. An unpinned row shows its outline on hover and focus only, and always on touch. Download lives in ⋯.
- Spreadsheets mapping: a Columns side panel sits beside the grid. It has the same maximum height as the grid and scrolls inside. The worksheet choice in the row above opens the worksheets there with "matched of total" and a search. A read-only sheet has no side panel: Columns in the row above the full-width grid opens the mapped fields and the names of the rest. Otherwise every field shows its column and sample values; picking one marks and scrolls its column. "Use for all N worksheets" copies this worksheet's mapping to worksheets with the same headers.
- A saved worksheet with missing bindings keeps its preview and worksheet picker. The Columns
  panel explains that it needs setup and offers Set up columns when writes are available.
  Field pickers return after save readback confirms setup.
  The return action keeps an unconfirmed save or mapping copy pending while returning to the
  library. Reopening in the same dashboard session restores the held draft. Reload columns
  checks the earlier write. Later edits stay visible as unsaved when Reload confirms the earlier write.
- Analytics Runs and child Logs use the Spreadsheets breadcrumb position. The path starts 28px inside the Settings pane and its center sits 28px below the top. The heading and report stay in the centered column. Small chevrons separate muted parent buttons from the regular primary label on one line. Analytics stays visible. Long report and run names shorten with an ellipsis and show their full text on hover or keyboard focus where interactive.
- Analytics keeps one Export by the page title. Its caption names the full report, all workflows and the Runs dates. Run history, Workflows and Assistant each have a 16px medium title over the displayed dates in 13px secondary text. One full-width hairline sits below each header. Each header places the 7d and 30d `SegmentedChoice` at the right above the hairline. Run history and Workflows follow it with their own workflow filter. The controls wrap together when space is tight. The dates under the title have a small chevron and open a menu with a check beside Last 7 days, Last 30 days, Last 90 days or Custom date. The last two leave both segments clear. Custom date shows Start and End. Messages and Proposed actions share the Assistant dates. A failed export is a toast. The displayed period heads the stacked Runs chart on the canvas. Hovering or focusing a column, even an empty one, replaces that heading and the five figures with the column’s dates and results. The stack keeps its colours and the others dim to 38% opacity. No tooltip or guide covers the plot. Escape or leaving the chart restores the period. Each Assistant line shows its own inspected date and count in its heading. Long ranges label the first, middle and last bars. Below the plot, three equal columns show Done, Failed and Needs attention with their counts and shares. Rounded strokes span both lines. Runs and Typical time sit below with neutral strokes. A 36px gap separates sections. The legend keeps three columns at narrow widths. The Workflows headings stick flush to the top of the Settings scroll area. Tab and Shift+Tab keep the entire focused chevron or Open runs button and its ring below the headings. The open workflow and its details share the panel colour. Each workflow shows its run count, Done share, Failed and Needs attention counts and typical time. Its chevron reveals counts and shares for every outcome and the steps that failed. Messages and Proposed actions use neutral lines. Short daily charts show weekdays. Weekly charts show week start dates. Runs and both Assistant charts say per day, per week or per period. Daily Runs cells and row headers keep their short dates. Weekly and wider intervals give their full dates on focus and in table rows. Counts and times in one row come from the same runs.
- Analytics refresh keeps the active refusal or the loaded Runs and Logs controls mounted while a same-authority reset reads. Actions that depend on the old result stay blocked until the read settles. If it fails, the report or run list goes away and the centered message with Retry takes its place until a good read. Sections that share the failed report name the section with Retry and offer Go to Retry.
- The bell's outline opens at the upper right around one blue dot while something is unread, and shows no
  number. With nothing unread the outline is closed at the same size. It opens Notifications in its own
  popover and leaves the workflow rail in place. Storage
  notices keep their details in Notifications. A row says what happened on its first line, with a short time at
  the right, and names who and where on the second. It has no icon, dot or colour: unread is a heavier
  first line. The same event on one day is one row that names up to three people, or two and how many
  more. A row with several people opens in place, and each person links to their own run. Read and
  unread, live and dry run, and runs whose mode is unknown never share a row. Unclear saves, reviews
  and sign-in stand first under Needs you. An unknown kind keeps its own title. A row of a dry run says Dry run
  after who and where. Erase, a small bin, takes the time's place on hover and focus. A row with several people
  names it Erase all and how many, and erases exactly those people. When its notices still wait on you, the
  row has no bin and keeps its time; each one is erased on its own in the opened row. A list that cannot be read keeps
  its rows for one more try, then shows only "Could not load notifications"; Relay reads again by itself.

### Motion

- Five classes are the whole language (`dsMotion`): `base` 140ms for colour, fill and edge in
  place; `fast` 90ms for press and hover on a command; `enter` 150ms for something arriving; `exit`
  90ms for something leaving; `move` 220ms for a spatial change. Each is a transition, not a
  keyframe animation (`ds/theme/tokens.css`).
- Travel is `--ds-travel-sm` (4px, a popover leaving its trigger). Never hand-pick a distance.
- Use `useDsEnterTransition` for an arrival that has no primitive-owned open state.
- `prefers-reduced-motion` and the Animations preference (`data-motion="off"`, written by
  `useHubMotion` in `ds/theme/motion.ts`) remove motion (`ds/theme/hub-theme.css`).

### Focus

Keyboard focus is `dsFocus`: a 2px `--ds-focus-ring` outline (the info blue) with a 1px offset, on
`:focus-visible` only. A control that fills a clipped card, such as a Queue card, draws the ring 2px inside its
edge. The calendar button inside a date field uses a −3px offset so the full ring fits inside
the button with 1px to spare. A press on a date field's month, day or year selects that part for typing; a press
anywhere else in the field opens its calendar. A container that owns focus for a child uses `dsFocusWithin`. A pointer
press on a button, link or select blurs it, so pointer focus draws nothing (`ds/theme/motion.ts`).
A surface that moves focus when it opens uses `focusOpened` (`lib/opened-focus.ts`): opened with the mouse, the focused
control draws no ring until the next key press; opened with the keyboard, it draws the ring at once. The control
shows no hover label until it is focused or pointed at again.

## Do's and Don'ts

Guarded by `tests/architecture/dashboard/dashboard-design-rules.test.ts` and
`tests/architecture/dashboard/dashboard-consistency.test.ts` under `surfaces/` and `app/`; each
failure names what to use instead.

- Do use font weights 400, 500 and 600. Don't add another.
- Do keep px font sizes on the scale 10, 11, 12, 13, 14, 16, 20, 27 through a `dsText` step or a
  `--ds-text-*` token.
- Don't write a fractional px value. The kept exceptions are three SVG offsets in
  `surfaces/shell/assistant-mark.css`.
- Don't write a raw hex colour outside `ds/theme/`. The kept exceptions are the two standalone icon
  colours in `surfaces/shell/app-logo.ts`.
- Do format dates through `lib/date-format.ts`. Don't call `Intl.DateTimeFormat` or
  `toLocaleString` elsewhere.
- Don't add a `.btn`, `.hub-btn`, `.hub-modal` or `.hub-field` rule; use the ds `Button`, `Dialog`
  or `Input`.
- Don't use a second font: no `font-mono`, `font-data` or fixed-width family anywhere in the dashboard.
- Don't leave a CSS class selector that no `.ts`, `.tsx` or `.html` names.
- Don't put a click handler on a non-button in the Duo setup window
  (`surfaces/shell/onboarding-setup.tsx`, `surfaces/shell/onboarding.tsx`).
- Don't write the word "Updating"; show a spinner.
- Do show a failure with `FailureNotice`. Don't give `Banner` or `Notice` a danger tone or a tone
  picked by an expression.
- Do use dialog sizes `sm`, `md` and `lg`. Don't override a dialog's width.

From `src/dashboard/AGENTS.md`:

- Do keep components visually identical while wiring data; a changed or new component needs the
  operator's approval first.
- Don't invent availability, identity, status or write results in the browser; render a served
  failure as a failure.
- Don't add a mobile layout, touch styling or a phone test variant.
- Do keep the specimen page (`kit.html`) importing only `ds/**` and `lib/**`.

Use the approved dashboard mock (`design/dashboard-mock` at `2e7b5c243`) and subsequent
operator-approved changes as the visual reference. Align conflicting gallery assertions and specs
with that reference. Get operator approval for a change to the approved UI.

Composition and gallery references are in [the dashboard gallery guide](src/dashboard/MOCKS.md):

- Keep the specimen limited to `ds/**` and `lib/**`, with local fixture identities rather than workflow IDs.
- Read each attempt as a complete surface; do not invent an automatic cross-attempt comparison.
- Compose public primitives; change a shared variant at its owner instead of forking a component.
- Use defined tokens for color, size, radius, depth, and duration; verify any runtime custom property has an actual writer.
- Keep the theme root above Tooltip and Toast providers so their fragment siblings inherit tokens.
- Panel notices belong to their panel's coordinate space; the toast viewport is top centre.
- The rail footer holds the only Sessions controls outside the console (the console icon and Add workers); the worker cards live in the docked console.
- Sessions: live workers each have a card, including idle workers (workflow, Idle, "No run assigned", its browser chips, "Available" and Remove). Ended workers without a current run are collapsed behind one Show ended control and excluded from the header counts. While a request is pending the card shows it in place: a Remove reads Removing on the status word with its button off, and an add shows one pending card ("Starting") first in the strip; one hidden status line in the panel announces both to screen readers. The cards scroll sideways in one keyboard-focusable row with the next card peeking at the right edge. Each card has a workflow and status heading, a subject line and browser chips without a separate progress block. Arrow keys reveal the next card. Worker, Starting and loading cards share a two-row browser area, even with fewer systems. Each row is 32px tall with 6px between rows and 12px above and below the grid. Cards are 400px wide with two columns, or 512px wide with three columns for more than four systems. A lone chip keeps its column width. Chips use caption text, a 12px icon and 8px side padding, with the system name left and status right. Cards have 14px top and side padding and 10px below the footer. The divider sits directly below the browser area. The 28px footer starts 8px below it, with elapsed time on the left and 24px controls on the right (Pause or Resume and Stop, Remove for idle workers, Restart for failed or stopped workers). Operation messages appear between them. A refusal shows the recovery action and exposes the full reason on focus or hover. Longer messages wrap and grow the shared footer only as needed. A settled card's reason (a recorded refusal's catalog text, "Worker stopped unexpectedly.", "This step failed.", a pending pause or stop) rides on the status word as its tooltip and screen-reader text. A browser row that needs sign-in reads "Needs Duo" or "Signed out" (amber); an unavailable row keeps its served reason in its tooltip. Starting cards use the same structure. A card Relay could not build keeps its place with the amber status "Unavailable" and the worker number, the reason in the browser area and no controls. A long system name gets a short nickname (SNow, SP) so a chip never wraps, with the full name (and an unavailable row's served reason) in the chip's text for screen readers and in a design-system tooltip a keyboard can reach.
- Every surface uses ds `Button`, `Dialog`, `Input`, `SearchInput`, `Chip`, `Kbd`, `Table` and `EmptyState`; no surface stylesheet defines its own button, field, dialog or chip.
- A `SegmentedChoice` has no track: options are muted text and the selected one is a 28px pill with an 8px corner, 10px side padding and a soft fill (`--ds-segment-thumb`), 2px apart; nothing slides. Give free space to the control group rather than multiple `ml-auto` siblings.
- Use `PanelBase` with a growing card body for aligned card bottoms and `CompareGrid` for peer records that share row tracks.
- Put facts shared by every row on the group heading; show per-row departures next to the affected value.
- Print IDs, paths, trace values, permanence, and refusal sentences as wrapping text when truncation would hide their meaning.
- Keep a nested ID's full identity in state and search even when display drops a repeated parent prefix.
- Apply `break-all` to an unbroken value, not its whole label cell.
- Show served summaries, codes, and permanence in shared record heads so every consumer receives them.
- State both boolean outcomes when silence would mean missing authority; distinguish measured zero, missing duration, and unavailable counts.
- Put confidence beside the verdict it qualifies and keep independently derived facts visible until their agreement is proven.
- Preserve every distinct capture availability/provenance arm; dimensions come from verified bytes, never guessed geometry.
- Latch image selection and viewport through background refresh; image controls must not cover document text.
- Use one row pattern for fixed and editable Run Options, with a fixed value’s reason visible.
- Derive visible form-group membership and numbering together; a workflow that declares no flags shows no empty flags group.
- Move labels and shared file-limit text with an upload control.
- Use `TakeoverFrame` for a full-page replacement and keep nested Settings sections free of duplicate takeover chrome.
- Preserve arrival focus and restore the launching control or main region when a takeover closes. When access is lost with a run confirmation or rename dialog open, close the dialog and move focus to the main region.
- Represent a navigation state outside a switcher's choices explicitly instead of highlighting Dashboard under another page.
- Derive count badges and explanatory text from the same inputs, including pool excess and rollups.
- Keep operation, member, and linked-child distinctions; deletion admission follows actual parent authority, not visual row kind.
- Keep local validation/refusal feedback visible beside the dispatch; never present a local check as a server acknowledgment.
- Move a replaced control’s labels, limits, and reachable destination with its replacement.
- Keep approval controls, safe retry advice, write state, and remediation visible; disclose diagnosis without hiding safety facts.
- A status or field mark belongs beside the exact fact it qualifies and uses the complete run/step/field identity.
- Do not replace an explicit unavailable section with an empty table or an invented success value.
- Preserve the approved component's copy and shape; a backend fact requiring a UI change goes through operator approval.

Accessibility:

- Every control has a computed accessible name; a clickable label or `title` alone does not prove it.
- Use `aria-labelledby` for button-based Checkbox controls and a named role for labeled groups.
- Keep important explanations visible or behind keyboard-reachable controls; hover is not their only route.
- Give disclosure triggers real controls and preserve focusability when an action disappears.
- Keep timeline waits visible even when a step has no ordinary event slot.
- Distinguish task duration from execution duration with the exact label and source bound.
- Keep icon/text items together when wrapping; a warning icon on a line by itself loses its referent.
- Preserve complete accessible names, copy, search, and selection when clipping paint or deferring offscreen layout.
- Do not duplicate a visible reason in a tooltip that makes assistive technology announce it twice.
- Use live regions for changes, not every standing fact rendered on mount. Announce a failed notification
  open inside the modal panel and update the same live region on every refusal, including a repeated
  message. Leave focus on the row for retry. Choosing Keep editing in Settings
  returns focus to the same notification and lets the operator try again immediately, even if browser Back
  replaces the confirmation while it is open. If an inbox refresh removes the focused row, focus moves
  to the panel header. An obsolete Settings discard restores focus to the panel if its row disappeared.
- A dialog or modal popover hides the whole main region from assistive technology, including any live region
  inside it. Report a result that matters there inside the open panel.

Compare against [MOCKS.md](src/dashboard/MOCKS.md) before judging a visual difference, and read
[the wiring contract](docs/reference/frontend-backend-integration.md) before replacing a producer.
