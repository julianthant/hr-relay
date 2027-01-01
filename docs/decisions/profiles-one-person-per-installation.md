# One person per installation

An installation holds one person, and Relay opens that person at start. The operating system login
guards that workspace and its data. Each operator uses a separate operating system user.
An empty installation opens a blank workspace on the first eligible state read.

- An installation with more than one ready person refuses to open and names the count. Relay does
  not choose between them.
- Unavailable storage, uncertain credential custody or unfinished settlement blocks opening
  with a specific reason. Keep the recovery evidence.
- Loopback host and origin checks apply to every request. A new tab receives a session
  credential for the sole ready workspace. Stale credentials cannot select another person.
- Erasing local data requires explicit confirmation, the issued credential and the matching
  workspace and epoch. Only confirmed erasure permits a fresh start. Never repeat a lost request.

[Session contract](../reference/frontend-backend-integration.md).
