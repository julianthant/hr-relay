# Restore only when the database is unusable

Startup replaces a person's database from a backup only when the database is gone or unusable.
Damage confined to one run leaves the live database in place and shows that run as unreadable.

A restore rolls back every change made after the backup, including newer healthy runs. One damaged
run does not justify that loss. Startup keeps the database when SQLite damage is confined to the
checkpoint rows of one terminal run with no write evidence and no related run, and every other
table passes its own integrity check. Run Detail refuses that run with `RUN_UNREADABLE`, and every
other run keeps working. A global integrity failure never authorizes a restore by itself: damage
that shared authority reads do not reach and that is not proved confined to such a run holds the
person.

Restore keeps its current proof: it reads the live source's write intents, attempts, parked runs,
retained evidence and tombstones, and refuses a candidate that would lose them. A missing database,
or one too damaged to supply that evidence, holds the person rather than restoring an unproved
backup. An authenticated stopped-store witness that allows those restores is tracked separately.
Version-skew refusals, parked UNKNOWN writes and backup verification are unchanged.

Current contract: [Startup repair](../reference/clock-config-secrets.md#current-authority-schema-and-boot-states).
