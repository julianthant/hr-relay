# Restore a lost database from a stopped-store witness

Startup needs proof that restoring a backup will keep UNKNOWN writes parked and deleted runs closed.

A backup can predate the last attempted write. A clean shutdown receipt alone misses commits
made before a crash. Relay therefore keeps a private witness outside SQLite and the backup set.
It records a digest of the same protected rows that readable-source restore checks, including
attempts, parked runs, evidence and deletion tombstones. It contains no row payloads.

## Publication and admission

Relay enrolls a person at verified creation or under exclusive custody after inspecting a healthy
store. It records enrollment separately so losing the witness and its pin cannot trigger adoption.
The witness binds the installation, person, logical database, schema, generation, epoch and unique
publication. Installation control pins that publication. Relay authenticates both records with
separate HMAC-SHA-256 domains under the machine profile pepper. This assumes trusted installation
control and key material. Rolling back the entire installation can roll back both records.

Before a dirty commit, the writer pins a pending transition under a per-person lock. It updates the
[protected row digest tree](../reference/clock-config-secrets.md) from the keys touched in that transaction. After SQLite
commits, the writer publishes the witness and settles the pin before reporting success. Clean
shutdown seals the stopped image again under exclusive custody.

Writable admission and lost-store recovery require the exact enrolled person ID. Only initial
publication or recovery of that verified transition can create the marker. Writable admission
also checks the current publication and generation. Runtime admission reads the
generation in one SQLite read, because a checkpoint rewrites the database and WAL files without
changing what they hold. It still refuses a replaced file. An interrupted transition
requires an intact source proving the old or new image. If the source is lost mid-transition,
Relay holds the person. It cannot infer which writes committed from a stale lock.
Stopped login conversion reports `initial-enrollment-interrupted` for an authenticated pending first
enrollment belonging to the exact store with matching witness and enrollment evidence wherever present.
The refusal preserves the original missing or stale detail and leaves the partial evidence in place.

A pending upgrade authenticates the verified predecessor fingerprint, schema and generation.
After rollback, startup checks that preimage again under stopped custody. The retry replaces the
pending pin only after the verified migration proves the same source. A changed or lost predecessor
stays held.

## Restore and replay

Before journaling a readable restore, Relay checks the enrolled publication against the original
database and refuses unresolved transitions. The registry and database stay unchanged on refusal.

Only [startup repair](storage-restore-only-when-unusable.md) can use the witness in place of
a lost source. Relay selects the newest verified backup matching the protected digest and checks
the rebuilt stage and installed database again. A digest cannot reconstruct a missing attempt or
tombstone. Without a matching backup, the person stays held.

The journal binds the witness to the operation and records either the real suspect or its absence.
Replay checks the same proof and backup, refuses changed files and publishes a new store epoch
before clearing the journal. Credentials, browser custody and version checks still apply.
