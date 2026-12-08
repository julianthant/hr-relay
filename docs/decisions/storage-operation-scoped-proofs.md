# Operation-scoped storage proofs

Reuse verified storage observations within the lock and operation that established them. Recheck
the required evidence immediately before commit or publication.

Repeated filesystem observations inside the same operation add cost to dashboard actions and
integration tests. A process-wide cache would let unrelated operations rely on stale evidence.
Keep each owner's current proof boundary, including write fences, receipts and backup binding.
[Runtime admission and maintenance](../reference/clock-config-secrets.md#installation-roots-boot-and-maintenance).
