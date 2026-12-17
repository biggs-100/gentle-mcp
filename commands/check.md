Runs the project's check suite and reports what it observed.

Run the repository's own verification commands (its test script, then any lint
or type check it documents) and report the outcome honestly:

- Name each command you ran and whether it passed, failed or was skipped.
- On failure, quote the failing test or error and the file it points at; do not
  fix anything unless the caller asked for a fix.
- Never report a check as green when you only ran part of it, and never
  regenerate artifacts just to make a diff disappear.
