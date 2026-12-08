# Desktop release signing

Distribute Relay through GitHub Releases without paid platform signing accounts.

The Mac package uses ad-hoc signing and skips notarization. The updater verifies Relay's signed
manifest and files before replacing the application. This keeps release distribution independent
of a paid developer identity while preserving update authenticity. Keep signature verification
when changing the packaging or download path. [Desktop app and updates](../product/desktop-app.md).
