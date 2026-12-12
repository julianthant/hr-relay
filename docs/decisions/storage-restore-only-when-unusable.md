# Restore only when the database is unusable

Startup limits automatic restore to missing or unusable person databases and preserves the write
evidence required for a safe restore.

A restore rolls back changes made after the backup, including newer healthy runs. If SQLite can
open the database and read its catalog and profile metadata, a later corruption or integrity
failure holds the person with `STORAGE_AUTOMATIC_REPAIR_REFUSED` and keeps the database in place.

A missing database enters restore admission. Restore requires the live source's identity, write
intents, attempts, parked runs, retained evidence and tombstones. It refuses a candidate that would
lose that evidence. An absent or unreadable source that cannot supply proof holds the person.

Current contract: [Startup repair](../reference/clock-config-secrets.md#current-authority-schema-and-boot-states).
