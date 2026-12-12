# Restore only when the database is unusable

Startup limits automatic restore to missing or unusable person databases and preserves the write
evidence required for a safe restore.

A restore rolls back changes made after the backup, including newer healthy runs. If SQLite can
open the database and read its catalog and profile metadata, a later corruption or integrity
failure holds the person with `STORAGE_AUTOMATIC_REPAIR_REFUSED` and keeps the database in place.

A mismatched checkpoint output digest can leave the database structurally sound. When the
remaining evidence proves one terminal run owns the damage and no other run depends on it,
Relay marks that run unreadable. Other runs stay available on the original database. A broken
SQLite overflow chain still holds the person because a later page allocation could connect
unrelated data to the broken chain.

A missing database enters restore admission. Restore requires the live source's identity, write
intents, attempts, parked runs, retained evidence and tombstones. It refuses a candidate that would
lose that evidence. An absent or unreadable source that cannot supply proof holds the person.

Current contract: [Startup repair](../reference/clock-config-secrets.md#current-authority-schema-and-boot-states).
