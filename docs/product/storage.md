# Storage and backups

Where Relay keeps its data, how two people share one machine and how backups and upgrades work.

Relay keeps everything on the machine it runs on, in the operating system's per-user application
data folder. Two people can share a machine: each person who signs up gets their own database,
their own browser profiles and their own encrypted credentials, and signing in opens only theirs.

## What one machine holds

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
- **Backups are verified, not just copied:** bytes, checksum, the person they belong to and the
  database contents are all checked.
- **Upgrades never start from nothing.** An upgrade validates the old database, takes a verified
  backup, then migrates. Startup never replaces a database it cannot read with an empty one.
- **Repair is narrow.** Startup restores the newest verified backup only when SQLite itself reports
  damage, and never one that would lose a write intent or its evidence.
- **Credentials are separate.** They are encrypted on disk with keys held in the OS keychain.
  Backups carry no key bytes, and restoring a database does not replace the credentials.

The owners are under [`src/backend/storage/`](../../src/backend/storage). The
[stores reference](../reference/stores.md) lists every store, and the
[configuration and secrets reference](../reference/clock-config-secrets.md) has the details.
