# Sign-in and Duo

How Relay opens, how it signs in to university systems, and how Fast Duo answers Duo prompts without a phone.

## Open Relay

Relay opens the dashboard on a fresh installation and after confirmed erasure. My operating
system login guards the local installation. If more than one person is set up in the installation,
Relay refuses to open and says how many.

For workflows that need university access, I save my UCSD username and password in
**Settings → Account → University access**. Once Relay confirms both saved fields, I choose
**Set up Duo**. Saving alone does not verify my university sign-in. I follow the steps in the
setup window and choose **Use this key**. I check that Account lists my key. If I cancel before
adding my first key, I can start again from Account. If my credentials change during setup,
I cancel, check the saved fields and start again.

If **Set up Duo** finds an interrupted first-key setup, I choose **Cancel setup** on the
interrupted setup screen. Relay verifies the cancellation and returns me to the Duo row. I can
then choose **Set up Duo** again. If Relay cannot verify cancellation, I reload to check Account.

If Relay does not reply to **Finish setup** or **Cancel setup** during legacy recovery, focus moves
to the recovery instructions. Both actions stay disabled. I reload the page to check what happened.

Relay signs in to the university systems as me, through single sign-on and Duo. It uses my
own account, so it can do only what I can already do.

## The problem Fast Duo solves

Every university system sits behind Duo. Relay runs several browser sessions at once, one for each
worker and system, and every session has to pass Duo on its own. With a phone that means approving
a push for each one. Nothing can run in parallel that way, and nothing can run while I am away
from my phone.

## How Fast Duo works

Duo lets an account add a security key as a sign-in method. Fast Duo makes Relay that security
key. It has two parts: a browser extension that Relay loads into the Chromium sessions it owns,
and a Duo signer in Relay's backend.

![Once, at setup, I add a security key on my Duo device page and the Fast Duo extension answers the registration; the Duo signer in Relay's backend stores the new key in the encrypted credential store. At every sign-in after that, the Duo prompt asks for the security key, the extension catches the request in the page and forwards the public challenge to the Duo signer, and the signer returns a signed answer that the extension hands back to Duo.](../images/fast-duo.svg)

**Enrollment happens in Duo for my university account.**

1. Relay opens my Duo device page in a browser it owns. I am signed in as myself.
2. I choose to add a security key. Duo asks the browser to register one.
3. The Fast Duo extension answers that request in place of a physical key.
4. The backend saves the new credential in its encrypted credential store. Enrollment finishes
   only after the backend confirms the save.

**Every sign-in after that needs no phone.**

1. A worker opens a system and submits my credentials, only to the proved SSO form.
2. Duo asks for the security key.
3. The extension catches the request inside the page and forwards the public challenge to the Duo
   signer.
4. The signer takes the Duo lease, signs the challenge and advances the signature counter.
5. The extension hands the signed answer back to the Duo page, and the sign-in completes.
6. The worker reuses the signed-in session for its next runs.

![A worker runs the workflow in a browser profile Relay owns. Relay's browser opens the system's sign-in page, and the university SSO takes my credentials, only on the proved form. The Duo prompt then asks for the security key. The Fast Duo extension catches that request in the page and forwards the public request to the Duo signer in the backend, which takes the Duo lease, signs and advances the counter. The extension hands the signed answer back to the Duo prompt. Duo accepts it, and the worker reuses the signed-in session for the next runs.](../images/duo-sign-in.svg)

## What keeps it safe

- The private signing key and its counter never enter the browser. The extension carries only
  public requests and signed answers.
- The key is encrypted on disk, and the encryption keys sit in the OS keychain.
- One Duo ceremony runs at a time for each credential, under a lease stored in SQLite. Two workers
  cannot sign with the same key at the same moment.
- Enrollment happens inside my own signed-in Duo session, so Fast Duo can act only for the account
  that enrolled it.
- The security key is Relay's only Duo method. It does not use Touch ID or any other platform
  credential.
- Enrollment and sign-in run in the full Chromium that ships with Playwright, because the headless
  shell cannot load extensions.
- An enrollment whose result is uncertain is never repeated blindly. It stays unknown until it is
  confirmed.

The owners are [`src/backend/profiles/`](../../src/backend/profiles),
[`src/backend/systems/browser-shared/`](../../src/backend/systems/browser-shared) and
[`fast-duo/`](../../fast-duo). The [Fast Duo reference](../reference/fast-duo.md) has the
extension's entry points and enrollment contract, and the
[execution and sessions reference](../reference/execution-and-sessions.md) has the session rules.
