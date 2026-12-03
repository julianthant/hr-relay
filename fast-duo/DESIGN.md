---
version: alpha
name: Fast Duo setup page
description: The Relay sign-in setup page of the Fast Duo extension (src/options.html). Light values; the Themes table holds dark.
colors:
  primary: "#176851"
  bg: "#f7f8fa"
  surface: "#ffffff"
  subtle: "#f0f3f5"
  text: "#192b35"
  muted: "#586771"
  line: "#dce3e7"
  accent: "#176851"
  accent-hover: "#10543f"
  tint: "#e7f2ed"
  tint-text: "#17543f"
  danger: "#a52e34"
  focus: "#176fc0"
typography:
  body:
    fontFamily: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif
    fontSize: 15px
    lineHeight: 1.55
rounded:
  base: 16px
---

# Fast Duo setup page

## Overview

Relay's provider opens `src/options.html` in the enrollment browser it owns. The page is titled
"Duo setup" and adds one sign-in method, the Security key. The backend is the authority for every
state and action; `src/relay-options.js` only draws what it is told and keeps selection, keyboard
focus and pending actions through updates. `src/styles.css` owns every token and state. The
dashboard's components are separate and keep their own appearance ([root design file](../DESIGN.md)).

## Colors

- One green accent (`--accent`) marks the primary action, links and the selected method card.
- A method card takes its state colour from `data-state`: `--focus` blue while pending, the green
  tint when complete, `--danger` when failed, and a dashed neutral pill when idle.
- The notice strip uses the green tint (`--tint`, `--tint-text`).

## Themes

`prefers-color-scheme` picks the theme; there is no switch (`src/styles.css`).

| Token | Light | Dark |
| --- | --- | --- |
| `bg` | `#f7f8fa` | `#101918` |
| `surface` | `#fff` | `#172220` |
| `subtle` | `#f0f3f5` | `#202e2a` |
| `text` | `#192b35` | `#eef5f1` |
| `muted` | `#586771` | `#b0c0b9` |
| `line` | `#dce3e7` | `#35483f` |
| `accent` | `#176851` | `#8bdcb4` |
| `accent-hover` | `#10543f` | `#aff2cf` |
| `tint` | `#e7f2ed` | `#223f32` |
| `tint-text` | `#17543f` | `#b0edca` |
| `danger` | `#a52e34` | `#ffacae` |
| `focus` | `#176fc0` | `#94c9ff` |

## Typography

The page uses the system font at a 15px base. Headings are weight 650 (`src/styles.css`).

## Layout

- One centred column (`.app`, 1120px at most): the top bar, the page heading, the method list,
  then the setup panel.
- The top bar holds the logo (`src/icons/autopilot.svg`) with "Fast Duo" and "Relay sign-in setup",
  and two compact secondary buttons: Return to Relay and Close window (`src/options.html`). Return
  to Relay is hidden while the panel's own action is Return to Relay.

## Components

- The setup panel shows one title, one instruction and one primary action for the selected method.
  Cancel setup appears only while that method is pending (`src/relay-options.js`).
- A method card shows its name and one status: Not started, Pending, Completed, Not confirmed or
  Unavailable.
- An unconfirmed attempt tells the operator to open Manage devices in Duo, remove any device they
  do not recognise, and start over. Creating a key alone never completes a method: it completes when
  Duo shows the device was added or the operator confirms with "Duo added this device".
- A page Relay cannot trust says not to enter a password. Manual sign-in ("Sign in to Duo") is
  offered only for the portal failure the backend reports.
- Keyboard focus is a 3px `--focus` outline with a 3px offset on buttons, links and selects.
- The pending pill's spinner stops with `prefers-reduced-motion`.

Icon licences ship in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
