<!-- Pull requests into main: staging for a release, or hotfix/<area>-<symptom> titled "Hotfix: <what it fixes>". -->

## Summary

<!-- staging into main: name the batch and what the operator gets from this release. -->
<!-- hotfix into main: say what broke in production and what this fixes. -->

## Evidence

- Head commit:
- Live staging verification: <!-- date and outcome; name where the private evidence is kept and never attach it -->
- Hotfix only, the fix pull request that carries the same commits to development:

## Release

- Migrations and stored-data changes:
- Rollback: <!-- the previous published tag, and whether stored data can go back to it -->
- Operator go: <!-- the release command runs only on the operator's go -->

## Merge Danger

**Door:** <!-- one-way or two-way -->

**Blast Radius:** <!-- one word, then what could break -->
