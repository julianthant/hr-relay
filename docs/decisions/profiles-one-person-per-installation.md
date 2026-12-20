# One person per installation

An installation holds one person, and Relay opens that person at start. The operating system login
is the only gate to their runs, stored UCPath credentials and Duo key. Relay asks for no email or
password of its own.

Each operator works under their own operating system user, and Relay keeps its data in that user's
application data folder. A second password inside Relay protects nothing that login does not.

- An installation with more than one ready person refuses to open and names the count. Relay does
  not choose between them.
- A person startup holds out, for storage, credentials or an unsettled log out, stays closed with
  that reason.
- Every request must still name the loopback host and carry no foreign origin. A page with no
  session credential is served as the installation's only ready person, and a request from another
  site is refused. With more than one ready person that page is refused, even while one of them is
  signed in.
- Log out and account deletion need the credential Relay issued to the page.

[Session contract](../reference/frontend-backend-integration.md).
