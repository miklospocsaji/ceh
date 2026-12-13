## ADDED Requirements

### Requirement: Targets name their QA files
A target MAY list files for QA to upload, each with a plain file name and a line that says what it holds. The files SHALL be regular files in the target's own folder in `ceh`, under `qa-files/`. The loader SHALL refuse a name that holds a path, a name listed twice and a file that is missing or is not a regular file, naming the target and the field.

#### Scenario: vocab's QA files load
- **WHEN** the target `vocab` is loaded
- **THEN** its QA files are `kindle-older.db`, `kindle.db` and `not-a-database.db`, each with a line that says what it holds

#### Scenario: QA file with a path is refused
- **WHEN** a target lists the QA file `../target.yaml`
- **THEN** loading the target fails, and the error names the file's field

#### Scenario: Missing QA file is refused
- **WHEN** a target lists a QA file that is not in its `qa-files` folder, or is a symbolic link there
- **THEN** loading the target fails, and the error names the file

### Requirement: QA browsers can upload the target's files
Before the session, the QA task SHALL copy each of the target's QA files, read-only, to a place each viewport's browser server accepts uploads from, and the session's prompt SHALL list each browser's paths with what each file holds. The files SHALL come from the image's target, never from the change or the attempt's input. The QA task SHALL upload none of them to the artifact store, and SHALL remove the copies with the session.

#### Scenario: QA prompt lists the files per browser
- **WHEN** the QA task starts a session for a target with QA files
- **THEN** each file is in each viewport's folder, read-only and byte for byte the target's, and the prompt names each path and what the file holds

#### Scenario: QA files are not kept as evidence
- **WHEN** a session of a target with QA files ends
- **THEN** the artifact store holds none of them, and their copies are gone

#### Scenario: Browser uploads a QA file
- **WHEN** the browser on `desktop` or on `mobile` uploads a QA file at its listed path to a page with a file field
- **THEN** the site receives the file byte for byte

#### Scenario: Browser refuses a file outside its folders
- **WHEN** the browser is given a path outside its output and working folders, such as the saved sign-in state, to upload
- **THEN** the upload is refused, and the site receives nothing

### Requirement: QA explorer is told how to use its files
The QA explorer's prompt SHALL say that it uploads only the files it is given, that a scenario needing a file it was not given is `skipped` with a note that names the missing file, and that both browsers are signed in as the same user, so what one saves on the server is there for the other.

#### Scenario: Scenario without its file is skipped
- **WHEN** the role `qa-explorer` is loaded
- **THEN** its prompt says that a scenario that needs a file it was not given is `skipped`, with a note naming the file

#### Scenario: QA explorer knows its browsers share a user
- **WHEN** the role `qa-explorer` is loaded
- **THEN** its prompt says that both browsers are the same user, and that data saved by one is there for the other
