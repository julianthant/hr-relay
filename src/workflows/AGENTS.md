# Workflows

Follow the [workflow authoring guide](../../docs/guides/workflow-authoring.md) for layout,
registration, and browser-safe imports.

Name each workflow-owned task's contract in `src/models/workflows/<id>/` and its implementation
in `src/workflows/<id>/tasks/` after the task ID suffix. Explorer derives both source links from
these filenames.
