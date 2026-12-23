# Storage and backups

Where Relay keeps its data, who can open it and how backups and upgrades work.

Relay keeps everything on the machine it runs on, in the operating system's per-user application
data folder. An installation opens one workspace with its own database, browser profiles and
encrypted credentials. My operating system login guards the installation. Two people who share a machine each use their own operating system user.

**Settings → Account → Erase Relay data** asks for confirmation before removing my local
runs, history, settings, credentials and keys. Once Relay confirms erasure, the dashboard opens a
blank workspace. A refusal, pending result, incomplete closure or unconfirmed erasure keeps the erase control locked.
I use Reload to check the workspace before continuing, and restart Relay first if closure is incomplete.
Relay does not repeat the erase request.

If Relay stops before the erasure begins, the next start finishes it. If it cannot, my workspace opens
unchanged with a notice that says why my account was not deleted and whether the Assistant connection ended.
The notice stays until I dismiss it. A backup missed at the last quit is still made. Stopped runs stay stopped until I resume them.
I keep the original store and any recovery evidence intact until Relay confirms the outcome.
Removing a local key does not remove the device from Duo.

## What one machine holds

![One machine has an installation registry and, for each person, their own database, files and encrypted credentials. The OS keychain holds the keys that unlock the credentials. The backup service copies each database every hour, on quit and before an upgrade, and verifies every copy. Startup can restore a missing or unusable database when it has proof of the source's writes.](../images/storage.svg)

| Scope | Contents |
| --- | --- |
| Installation | A control registry of the installation’s workspace. |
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
  proof of the source's writes. If that proof is unavailable or Relay finds other damage, it
  does not open the person and leaves their storage in place.
- **Credentials are separate.** They are encrypted on disk with keys held in the OS keychain.
  Backups carry no key bytes, and restoring a database does not replace the credentials.

The owners are under [`src/backend/storage/`](../../src/backend/storage). The
[stores reference](../reference/stores.md) lists every store, and the
[configuration and secrets reference](../reference/clock-config-secrets.md) has the details.
