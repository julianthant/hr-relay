# Sign-in and Duo

The two sign-ins Relay has, and how it answers Duo prompts without a phone.

I sign in to Relay with a Relay email and password, which opens my database. Relay signs in to the
university systems as me, through single sign-on and Duo.

Duo normally means picking up a phone for every browser session, which does not work for unattended
runs. So during sign-up Relay enrolls itself as a security key on my Duo account. From then on the
backend holds the signing key and answers Duo's prompt itself.

## A university sign-in

1. A worker opens the system in a browser profile Relay owns.
2. The university shows its sign-in page. The worker submits my credentials, only to the proved SSO
   form.
3. Duo asks for the security key.
4. The Fast Duo extension in Relay's Chromium forwards the public request to the backend signer.
5. The signer takes the Duo lease, signs the request and advances the counter.
6. The extension returns the signed assertion and Duo accepts it.
7. The worker reuses the signed-in session for its next runs.

- The private signing key and its counter never enter the browser. The extension only carries
  public requests and answers.
- One Duo ceremony runs at a time per credential, under a lease stored in SQLite.
- Relay stores a verifier for my Relay password, not the password.
- Enrollment and sign-in run in the full Chromium that ships with Playwright, because the headless
  shell cannot load extensions.

The owners are [`src/backend/profiles/`](../../src/backend/profiles),
[`src/backend/systems/browser-shared/`](../../src/backend/systems/browser-shared) and
[`fast-duo/`](../../fast-duo/README.md). The
[execution and sessions reference](../reference/execution-and-sessions.md) has the session rules.
