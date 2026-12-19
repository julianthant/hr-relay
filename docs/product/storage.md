# Storage and backups

Where Relay keeps its data, how two people share one machine and how backups and upgrades work.

Relay keeps everything on the machine it runs on, in the operating system's per-user application
data folder. Two people can share a machine. Each person who signs up gets their own database,
their own browser profiles and their own encrypted credentials, and signing in opens only theirs.

## What one machine holds

![One machine has an installation registry and, for each person, their own database, files and encrypted credentials. The OS keychain holds the keys that unlock the credentials. The backup service copies each database every hour, on quit and before an upgrade, and verifies every copy. Startup can restore a missing or unusable database when it has proof of the source's writes.](../images/storage.svg)

| Scope | Contents |
| --- | --- |
| Installation | A control registry of the people who signed up. |
| Each person | A database (runs, commands, settings, write intents), timeline and log databases, artifacts, browser profiles and encrypted credentials. |
| OS keychain | The keys that unlock each person's credentials. |

## Backups

| Backup | Rule |
| --- | --- |
| In-session | Taken every hour while Relay runs; the newest is kept. |
| Shutdown | Taken on quit; at least three are kept when available. |
| Upgrade | Taken before a schema upgrade. |

- **SQLite, through Node's built-in driver.** Settings live in the same database as the runs they
  configure, and a run keeps the settings snapshot it started with.
- **Every backup is verified.** Relay checks its bytes, its checksum, the person it belongs to and
  the database contents.
- **Upgrades never start from nothing.** An upgrade validates the old database, takes a verified
  backup, then migrates. Startup never replaces a database it cannot read with an empty one.
- **Repair is narrow.** Startup tries to restore the newest verified backup only if the database
  is missing or SQLite cannot open it or read its catalog or profile metadata. Restore requires
  proof of the source's writes. If Relay can isolate a damaged saved step to one finished run,
  it shows “Run unreadable” for that run and keeps the others available. If it cannot prove
  isolation or a safe restore, it holds the person out of sign-in and leaves their storage in place.
- **Credentials are separate.** They are encrypted on disk with keys held in the OS keychain.
  Backups carry no key bytes, and restoring a database does not replace the credentials.

The owners are under [`src/backend/storage/`](../../src/backend/storage). The
[stores reference](../reference/stores.md) lists every store, and the
[configuration and secrets reference](../reference/clock-config-secrets.md) has the details.
