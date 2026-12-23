# Spec Delta

## ADDED Requirements

### Requirement: The sign-in checks what it typed
Before each `click` step of a target's sign-in, the QA task SHALL read back every field it filled since the click before, and SHALL click only once each holds exactly what was typed. It SHALL fill a field that does not again, at most 3 times. If one still does not, the sign-in SHALL fail as `login-failed`, naming the step and the field. Neither the outcome nor the task's log SHALL hold what was typed or read, or a part of it.

#### Scenario: Cleared field is filled again before the click
- **WHEN** the sign-in page clears "Email address" while "Password" is being filled
- **THEN** the sign-in fills "Email address" again before it clicks and signs in, and the task's log names the field it filled again

#### Scenario: Field cleared by the second filling is caught
- **WHEN** filling "Email address" again makes the page clear "Password"
- **THEN** the sign-in fills "Password" again too, and clicks only once both fields hold their values

#### Scenario: Field that stays empty fails the sign-in
- **WHEN** the page clears "Email address" every time it is filled
- **THEN** the sign-in does not click, no session starts, and the outcome is `login-failed`, naming the click step, the field "Email address" and that it was empty after 3 more tries

#### Scenario: Field the page rewrites fails the sign-in
- **WHEN** the page keeps a changed form of what is typed into "Email address", every time
- **THEN** the outcome is `login-failed` and says that the field held something else, and it holds neither what was typed nor what was read

#### Scenario: Part of a password is not shown
- **WHEN** the field "Password" holds only a part of the password at every reading
- **THEN** the outcome and the task's log hold neither the password nor that part of it

#### Scenario: Field of an earlier page is not looked for
- **WHEN** a sign-in fills the email on one page, clicks, and fills the password on the next page
- **THEN** the click on the second page follows a reading of the password field only, and the sign-in succeeds

### Requirement: QA explorer is told what to do with a state it cannot catch
The QA explorer's prompt SHALL say that its browser tools return only once the page has settled, so that a state that lasts only until the server answers may never be seen. It SHALL say that a check whose THEN needs such a state, tried and not seen, is `skipped` as `cannot-arrange` and never `unchecked`, with a note of what it did and saw. It SHALL say that the rest of the THEN is still checked, and is a `fail` if it is wrong.

#### Scenario: QA explorer knows a state too brief to see
- **WHEN** the role `qa-explorer` is loaded
- **THEN** its prompt says that a loading message may be gone before a browser tool returns, and that such a check is `skipped` as `cannot-arrange`, never `unchecked`, with a note of what was done and seen

#### Scenario: Brief state does not hide a failure
- **WHEN** the role `qa-explorer` is loaded
- **THEN** its prompt says that the rest of such a scenario's THEN is still checked, and that the check is a `fail` when that part is wrong

### Requirement: QA explorer takes a named word as an example
The QA explorer's prompt SHALL say that a word or number a WHEN names is an example: when its data lacks it but has another that brings about the same situation, it checks the scenario on that one and names it in the note. It SHALL say that this does not hold for a file, or for a value that makes the situation itself, such as a limit or a date.

#### Scenario: Missing word is replaced by one of its kind
- **WHEN** the role `qa-explorer` is loaded
- **THEN** its prompt says to check the scenario on another word of the same kind when its data lacks the one the WHEN names, and to name the word used in the note

#### Scenario: Named file or limit is not an example
- **WHEN** the role `qa-explorer` is loaded
- **THEN** its prompt says that a file, a limit or a date that a WHEN names is not replaced by another

### Requirement: vocab's QA file names words like their stems
The target `vocab` SHALL say, in the line on its QA file `kindle.db`, how many of its words differ from their stem only in case, and SHALL name at least two of them with their stems, since the app does not show such a stem.

#### Scenario: Line on kindle.db agrees with the file
- **WHEN** the line on `kindle.db` is compared with the file
- **THEN** the number is the file's, and each word it names is in the file with the stem the line gives, which differs from the word only in case

## MODIFIED Requirements

### Requirement: QA explorer is told its limits and its order
The QA explorer's prompt SHALL name the session's turn cap, read from the loaded role, and SHALL tell it to check the scenarios one by one, each on every viewport listed for it before the next. It SHALL say that a `pass` needs a note of what was seen, and that the checks it was given are its whole task.

#### Scenario: QA prompt names the turn cap
- **WHEN** the QA task starts a session with the `maxTurns` set in `factory/roles/qa-explorer.yaml`
- **THEN** the prompt says that the session has that many turns

#### Scenario: QA explorer knows a pass needs a note
- **WHEN** the role `qa-explorer` is loaded
- **THEN** its prompt says that a `pass` without a note of what was seen does not count, and that each scenario is checked on all its viewports before the next
