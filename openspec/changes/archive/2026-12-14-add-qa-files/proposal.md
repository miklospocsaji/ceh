# Proposal

## Why

M4's exit run (`add-acceptance-release`, task 10.3) is the upload of `vocab.db`. The preflight on 13 December 2026 found that QA could not check it: the QA explorer has `browser_file_upload`, but no file to give it. Its input folder holds only texts, it has no tool that writes a file, and the browser server refuses a path outside its output folder and its working folder. Every scenario that uploads a valid file would be `blocked`, which makes the verdict `issues` and spends the QA rounds on nothing a build role can fix.

## What Changes

- **Targets name QA files.** `qa.files` in `target.yaml` is an optional list of files, each with a `name` and an `about` line that says what it holds. The files are in `targets/<name>/qa-files/`. The loader refuses a name that is not a plain file name, a name listed twice, and a file that is missing or not a regular file.
- **The QA task hands them to both browsers.** Before the session, `factory-qa` copies each file, read-only, into `files/` in each viewport's output folder, the one folder the browser server always accepts an upload from. The prompt lists each browser's paths with what each file holds.
- **The QA explorer is told how to use them**: upload only these files; a scenario that needs a file it was not given is `skipped`, with a note that names the missing file; and both browsers sign in as the same user, so data one saves on the server is there for the other. Its prompt said that a change made in one browser is not in the other, which is true only of the browser's own state.
- **`vocab` gets three files:** `kindle-older.db` and `kindle.db`, copied from `vocab`'s own anonymised fixtures `vocab-older.db` and `vocab.db` (its ADR 0005), and `not-a-database.db`, a line of text. No copy is named `vocab.db`: the image tests refuse that name anywhere, to keep the owner's original out.

Affected capability: `roles`.

Out of scope:
- Files from the change branch or the artifact store: agent-written work never chooses what QA uploads.
- Files made by the QA explorer, or downloads it checks.
- Keeping `vocab`'s fixtures and these copies in step. They change only when the owner regenerates them.
