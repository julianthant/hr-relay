# Fast Duo

Fast Duo is the Duo authenticator extension that Relay stages into its owned
Playwright Chromium sessions on macOS and Windows. Its source is in [`fast-duo/`](../../fast-duo), and
[Sign-in and Duo](../product/sign-in-and-duo.md) explains what it is for. It is shipped with the desktop
app; the operator manages sign-in and enrollment through the dashboard.

## Runtime entry points

[`fast-duo-extension.ts`](../../src/backend/runtime/browser/fast-duo-extension.ts) stages an explicit file
allowlist into each owned browser profile and writes the selected source manifest
as `manifest.json`:

- `workflow-manifest.json` loads the workflow background, main-world hook,
  isolated content bridge and username observer. It has no storage permission or
  extension UI. `workflow-duo-provider.ts` brokers public assertions from the
  backend under the current profile, worker and ceremony scope.
- `relay-manifest.json` loads the enrollment background, page bridges and native
  credential observer. The provider uses `onboarding-duo-window.ts` to open `fast-duo/src/options.html` for
  the private profile draft. Its controls request state, open Duo, start, cancel
  or confirm an enrollment through the backend-owned browser broker. Return to Relay
  activates the original app/window captured before the setup browser opens; Close
  setup tab closes only that extension tab.

All enrollment, login and closure-probe sessions use full bundled Playwright Chromium
(`channel: "chromium"`); the headless shell cannot load extensions. No installed
Chrome dependency is required. Both manifests require Chromium 140 or later.

On Windows, Relay checks the extension source and staging directories against the
[private path rules](clock-config-secrets.md#private-paths-on-windows). Each packaged
extension file must match its build digest, including files from a selected directory.
Relay brings the sign-in tab forward and verifies the foreground window handle when
showing Chromium and returning to the captured window.

## Credentials and enrollment

The installed provider cannot supply vendor-authenticated proof that the UCSD account matches
the first-key registration challenge. Relay refuses first-key enrollment before it can stage or
publish a key. The operator leaves first-key setup on hold until account verification is supported.
[Sign-in and Duo](../product/sign-in-and-duo.md#open-relay) covers interrupted setup, and the
[integration reference](frontend-backend-integration.md#launch-time-person-storage-upgrade)
describes the provider guard.

The backend owns durable credentials, signing and the advancing signature counter
shared across sessions. Enrollment's Chromium `storage.session` is restricted to
`TRUSTED_CONTEXTS`; it keeps public descriptors and one-shot capture state, never
private signing keys or counters. Session writes are serialized and read back
before success. Closing setup clears that state.

Enrollment binds the exact account, tab, frame, document, Duo origin and RP ID.
Software registration waits for backend persistence and ceremony acknowledgments.
Duo's platform availability check answers false and platform enrollment refuses:
the security key is Relay's only Duo method. The backend signer and current
ceremony lease retain counter and assertion authority.
A captured
key becomes usable only after the required confirmation or exact credential
request; request aborts, timeouts and scoped refusals retain UNKNOWN before another
capture can start. Redacted hop events use the profile debug timeline and its
development terminal mirror; an uncertain enrollment must not be repeated.

Show and Open keep in-browser focus and activate the exact owned browser process
at the OS level: AppKit on macOS, foreground-window activation on Windows. Failed
activation refuses visibly; it does not confirm or retry enrollment.

## Development

From the repository root, install Relay's dependencies before running the
extension tests. The Relay tests load root TypeScript modules that resolve
dependencies such as Zod from the root install. The Fast Duo install provides
the test loader and extension linter.

```sh
npm ci
cd fast-duo
npm ci
npm test
npm run lint
```

CI follows this install order. The `static` job runs the extension tests and
the `lint` job runs the extension linter. See
[VERIFICATION.md](../../fast-duo/VERIFICATION.md) for coverage and limits, and [DESIGN.md](../../fast-duo/DESIGN.md)
for the retained enrollment interface. [LICENSE](../../fast-duo/LICENSE) and
[THIRD_PARTY_NOTICES.md](../../fast-duo/THIRD_PARTY_NOTICES.md) accompany each staged runtime.
