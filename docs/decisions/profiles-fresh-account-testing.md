# Fresh-account testing

Test a fresh account on the existing OS user with a separate Relay profile in the appropriate
isolated environment. Keep the OS credential store in this test.

An installation holds [one person](profiles-one-person-per-installation.md), so a fresh account needs
its own Relay profile with its own data folder. Creating an OS user or substituting a credential
store would miss the flow being tested. [Profile storage and credential keys](../product/storage.md).
