# Fresh-account testing

Test a fresh account on the existing OS user with a separate Relay profile in the appropriate
isolated environment. Keep the OS credential store in this test.

Operators share a machine by signing out of Relay and signing in to another profile. Each person
keeps separate state and credentials. Creating an OS user or substituting a credential store would
miss the flow being tested. [Profile storage and credential keys](../product/storage.md).
