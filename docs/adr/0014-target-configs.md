# 0014 Target configs

Status: accepted (2026-11-15; owner decisions of 2026-11-14, brief section 7, M3.25 step 3); amended 2026-11-28 (test path lists), 2026-12-06 (environments), 2026-12-07 (QA origins and sign-in), 2026-12-11 (production and merge checks), 2026-12-13 (QA files), 2026-12-14 (template lists), 2026-12-21 (browser tests, time zone and fixtures), 2026-12-24 (contracts a task finishes) and 2027-01-01 (documents a revision may correct)

## Context

After the split (ADR 0013) the factory lives in `ceh` and works on repositories it does not live in. Its first one is `miklospocsaji/vocab`. What it knew about that repository was spread over its own code:

- the role configs and prompts named `app/` paths and the `pnpm typecheck:app` and `pnpm lint:app` scripts
- the gates ran those scripts and the tests under `app/`
- the contracts path was a constant in the Design handler, and the pull request's base was `master`
- the repository and the owner were CDK context
- the proposal result's schema listed eight capabilities, three of them the factory's own

Writable paths are a security boundary: they decide what a session may change. A target's own work items must never be able to move them.

## Decision

- **A target is one file, in `ceh`:** `targets/<name>/target.yaml`, next to the target's `build.Dockerfile` (ADR 0010). It names:
  - the repository, its default branch, and the owner who may `/approve`
  - the install, typecheck, lint, unit and spec-validation commands, the unit test path and the coverage test directory
  - the contracts path, and the writable globs of the test author and the implementer
  - the per-work-item budget

  A target changes like a role config: through `ceh`, by the owner or a local Claude Code session.
- **`factory/target` loads it** (`@ceh/factory-target`), a package of its own, so the stack reads a target without the role runner. The loader refuses:
  - a command that is not plain words: commands run without a shell and become `Bash(...)` rules
  - a path or glob that is absolute, holds `..`, starts with a wildcard, or starts with `openspec`, `.git`, `.github` or `.claude`
  - a contracts path that a build role's globs match
- **Which target a process serves:**
  - the CLI: `--target`, or the only one
  - the worker: `FACTORY_TARGET`
  - the build: the target its input names, which must be its image's `FACTORY_TARGET`
  - the stack: the only target under `targets/`
- **Role files name no target.** Their `writable` and `allow` lists and their prompts hold `{target.…}` placeholders, which `loadRole(name, target)` fills. The deny list is checked against the filled-in rules, so a target cannot bring a denied command. A role's YAML still shows everything the role may do.
- **The architect's glob is derived** from the contracts path, which is also what the design commit takes.
- **Capabilities are the target's own.** The factory holds no list. The proposal author reads the names from the target's `openspec/config.yaml`, and Proposal fails an attempt whose result and delta specs disagree. The owner approves every proposal.
- **Sessions keep `settingSources: ["project"]`**, which is now the target's `.claude/` and `CLAUDE.md`: what a role should know about the repository it works on.
- **Work items are keyed by repository** in the ledger (ADR 0003, amendment of 2026-11-15).

## Alternatives

- **The config in the target's repository.** The target would own its writable paths, and one of its work items could widen them.
- **Lists merged into the roles by the loader, with no placeholders.** The role files would say nothing about what the target adds.
- **Capabilities listed in `target.yaml` and enforced by the schema.** Stricter, but the same list in two repositories, and a new capability would need a change in both.
- **Sessions with no settings source.** No hook of a target's could run in the worker, but roles would lose the target's `CLAUDE.md`.
- **The loader inside `factory/roles`.** One package fewer, but the stack would import the Agent SDK's package to read a YAML file.

## Consequences

- A second target is a folder under `targets/`, but not yet a running one. Still to design: routing a webhook to one of several targets, a build task definition per target, store keys and execution names that carry the repository, cost reporting per target.
- A target's `.claude/settings.json` is loaded by sessions in the worker, the task that holds the factory's secrets. No role can write `.claude/`, and only the owner merges to a target; a hook there must still be read as factory code. If someone else can ever merge to a target, sessions must stop loading it.
- An invented capability is caught by the owner at approval, not by the factory.
- The unit command must be a Vitest run: the gates add Vitest's reporter flags and read its JSON report.
- Two OpenSpec versions check a change: ceh's in the worker, the target's in the gates. Both are pinned.
- `cdk.json` keeps only the App's ids and slug.

## Amendment 2026-11-28: test path lists and vocab's app layout

M4 (add-reviewer; `docs/m4-review-preview-qa-release.md`, section 8):
- **`unitTestPath` and `coverageTestsDir` are non-empty lists.** The gates pass every unit test path to the unit command after their reporters, in order, and the coverage text scan looks in every listed directory, `*.test.tsx` included. A single string is refused, naming the target and the field.
- **vocab follows `add-app-foundations`' layout.** Its implementer writes `app/*/src/**` except `app/contracts/**`, plus `infra/src/app-stack.ts` and `infra/src/app/**`; its test author writes `app/*/test/**` and `infra/test/**`. The base stacks, `infra/bin/**`, `infra/config.ts` and `infra/scripts/**` match no glob, so no role writes them. `app/e2e/**` returns to the test author's paths with the e2e gate (planned for M4.5; on 14 December 2026 moved after M5). Its unit test paths are `app/` and `infra/`.
- vocab's infra tests ran green in its build image before its paths changed (add-reviewer task 1.5), so its `build.Dockerfile` needs no new tool.

## Amendment 2026-12-06: environments

M4 (add-test-deploy; `docs/m4-review-preview-qa-release.md`, section 8) deploys each reviewed change to the target's `test` environment, in the target's own AWS account. A target now names where its app runs:

```yaml
environments:
  account: "100159507559"
  region: eu-central-1
  test:
    branch: test
    synth: pnpm infra:synth --env test --out {out}
    stacks: [VocabApp-test]
    smoke: https://api.test.vocab.logtion.app/health
    web: https://test.vocab.logtion.app
```

- **Required.** The only target has a `test` environment, and a target without one is refused. A target with no test environment can come back when there is one.
- **The deployer takes the account, the region and the stacks from here, never from the assembly** it deploys, and refuses an assembly that names any other stack, account or region. The stack list is what keeps an agent-written stack named for production from being deployed.
- **What the loader refuses**, naming the target and the field:
  - a test branch that is the default branch, since the worker force-pushes it
  - a synth command that breaks the rules of every target command, or that does not hold `{out}` exactly once, or holds any other placeholder. `{out}` is a folder outside the clone
  - a smoke or web URL that is not a literal `https` URL, with no placeholder and no credentials. The worker never fills a URL in from the stack's outputs, which an agent-written template sets, and the worker holds the factory's secrets
  - an account that is not 12 digits as a string, a region that is not one, an empty stack list, a stack listed twice, and a name CloudFormation would not take
- `origins` and the QA settings come with `add-qa-explorer`, and `prod` with `add-acceptance-release`.
- Like the writable globs, the environment changes only through `ceh`: no work item of the target can widen the stacks the deployer may deploy.

## Amendment 2026-12-07: QA origins and the declared sign-in

M4 (add-qa-explorer, design "Target config"; ADR 0019) runs QA in a browser on the deployed `test` environment. A target now names what that browser may load and how it signs in:

```yaml
environments:
  test:
    # … as above, plus:
    origins:
      - https://test.vocab.logtion.app
      - https://api.test.vocab.logtion.app
      - https://vocab-test.auth.eu-central-1.amazoncognito.com
      - https://cognito-idp.eu-central-1.amazonaws.com
      - https://d2tpstq7myhvzo.cloudfront.net
qa:
  viewports: [desktop, mobile]
  login:
    start: https://test.vocab.logtion.app
    steps:
      - click: { role: button, name: Sign in }
      - fill: { label: Email address, value: "{username}" }
      - fill: { label: Password, value: "{password}" }
      - click: { role: button, name: Sign in }
      - wait: { origin: https://test.vocab.logtion.app, text: "{username}" }
```

- **`origins` are the browser's only network.** The QA task turns them into Chromium's host resolver rule and Playwright MCP's allowed origins (ADR 0019). Each is a literal `https` origin, exactly as the browser names it: no path, not even `/`, no query, credentials, wildcard or placeholder. The list is not empty, names no origin twice, and holds the web URL's origin. `vocab`'s are its app and API, the Cognito managed login and issuer, and the host of the managed login's scripts (add-qa-explorer task 1.2); the theme and background image hosts are left out, since the sign-in works without them.
- **`qa` is required.** `viewports` is `desktop`, `mobile` or both, each once. Without `login`, QA runs signed out.
- **The sign-in is data, never code** (owner, 6 December 2026). `targets/` stays config only. `start` is a literal `https` URL on one of the origins. Each step is exactly one of `click` (an element by `role` and `name`, or by `label`), `fill` (an element and a `value`) and `wait` (an `origin` from the list, a `text`, or both). `{password}` may appear only as a whole fill value, `{username}` as a whole fill value or in a wait's text, and no other placeholder anywhere, so the password can only ever be typed into a field. The loader refuses anything else, naming the target and the field, and the step's index.
- As with the stacks and the writable globs, a target's work items cannot widen its origins or change its sign-in: both change only through `ceh`.

## Amendment 2026-12-11: the production environment and the merge checks

M4 (add-acceptance-release, design "Target config"; ADR 0020) releases an accepted change: the factory merges its pull request once the target's checks pass, and deploys the default branch to production. A target now names both:

```yaml
merge:
  checks: [check]
environments:
  # … account, region and test as above, plus:
  prod:
    synth: pnpm infra:synth --env prod --out {out}
    stacks: [VocabApp-prod]
    smoke: https://api.vocab.logtion.app/health
    web: https://vocab.logtion.app
```

- **`prod` follows `test`'s rules:** a plain synth command with `{out}` once and no other placeholder, at least one stack and none twice, and literal `https` smoke and web URLs. It has no `branch`, since Release always deploys the default branch's head, and no `origins`, since QA never runs there.
- **No stack is listed for both environments.** The deployer checks a production assembly against `prod`'s stacks only, and a test assembly against `test`'s, so neither deploy can reach the other's stacks.
- **`merge.checks` names what a merge waits for:** check run names or commit status contexts, at least one and none twice (`vocab`: `check`, its CI job). Listing them here keeps the App off `administration: read`, which reading branch protection would need; GitHub's own protection still refuses a merge the list misses.
- **Both are required.** A target with no production would need a schema change, which a second target can bring.
- As with the stacks of `test`, a target's work items cannot change them: they change only through `ceh`.

## Amendment, 2026-12-13: files for QA to upload

`vocab`'s `vocab.db` upload is a change QA can check only with a file to upload (add-qa-files). A target may now name some:

```yaml
qa:
  files:
    - name: kindle.db
      about: "what the file holds, in one line"
```

- **The files are in `targets/<name>/qa-files/`**, so a target's folder now holds data files beside its config and Dockerfile, but still no code. They are in every image that holds the config, and public with this repository, so they hold no personal data: `vocab`'s are copies of its anonymised fixtures and a line of text.
- **The loader refuses** a name that is not a plain file name, a name listed twice, and a file that is missing or not a regular file, a symbolic link included.
- **`about` goes into the QA explorer's prompt** outside the untrusted fences: it is the owner's text, as the rest of the config is.
- A target's work items cannot change the files: they change only through `ceh`. A copy from the change branch would let agent-written work choose what it is tested with.

## Amendment, 2026-12-14: what a template may hold

The deployer checks every template before it deploys it (add-release-checks; ADR 0018, amendment of 2026-12-14). Most of its rules hold for any CDK target and are code. Two depend on the target, so it lists them:

```yaml
environments:
  # … account and region as above, plus:
  resourceTypes:
    - AWS::IAM::Policy
    - AWS::Lambda::Function
    - Custom::Migrations
    # …
  test:
    # … as above, plus:
    parameters:
      - /vocab/base/cluster-arn
      - /vocab/base/test/database-secret-arn
  prod:
    # … as above, plus:
    parameters:
      - /vocab/base/cluster-arn
      - /vocab/base/prod/database-secret-arn
```

- **`resourceTypes` is one list for both environments,** since one app stack is deployed twice. A type only one environment uses, such as `vocab`'s `Custom::S3AutoDeleteObjects` in `test`, is allowed in both.
- **`parameters` is a list per environment:** the SSM parameters its template may read. `vocab`'s two differ only in the database secret's ARN, which is what keeps `test` out of production's database.
- **All three are required and not empty.** The loader refuses a type that is not `AWS::<service>::<type>` or `Custom::<name>`, a parameter that is not a literal absolute name, a wildcard or placeholder in either, and a value listed twice.
- **`vocab`'s lists are exactly what its two templates use** at `5f0dfab`. A change that needs a new type or parameter is refused at its test deploy until the owner adds it here and deploys `ceh`; for an issue known to need new infrastructure, the lists are extended first.
- As with the stacks, a target's work items cannot change them: they change only through `ceh`.

## Amendment, 2026-12-21: browser tests, the time zone and fixtures

The worker now chooses which scenarios QA checks in the browser, and QA's skips showed what its browsers and files lacked (add-qa-skip-check; ADR 0019). A target names three more things:

```yaml
qa:
  # … as above, plus:
  timezone: Europe/Budapest
  browserTests: [app/web/test/**]
  files:
    - name: kindle.db
      about: "what the file holds, in one line"
      fixture: app/fixtures/vocab.db
```

- **`browserTests` are the globs of the tests that render the app.** A scenario that one of them names is checked in the browser. They match as the writable globs do. Each lies under one of `coverageTestsDir`, where scenario titles are looked for. The loader refuses an empty list, a glob listed twice, one outside those directories and a `!` glob.
- **`timezone` is the time zone of both viewports' browsers,** an IANA name that `Intl` knows. An offset such as `+01:00` is refused. The specs name local times, and a container runs in UTC.
- **Both are required,** so a new target has to decide them.
- **`fixture` is optional:** the path of the fixture in the target's repository that a QA file is a copy of. The specs use the fixtures' names, so the prompt gives it beside the file. It is the plain path of one file, with no wildcard.
- **`vocab` gets two files for rare lookups:** `kindle-rare-lookups.db`, made up, and `kindle-one-more-lookup.db`, which is `kindle-older.db` with one more lookup. `targets/vocab/qa-files/make.ts` writes both, and a test compares the committed files with what it writes.
- **That script is the one piece of code in a target's folder.** Nothing in the factory runs it but the test, and the images leave it out, so they still hold no code of a target.

## Amendment, 2026-12-24: contracts a task finishes

A design may leave a contract in an interim form, which one task of the plan makes final (add-interim-contracts; ADR 0011, amendment of the same day). `target.yaml` does not change for it:

- **The contracts path stays outside every build role's globs.** The loader still refuses a target whose globs match it, and `vocab`'s `!app/contracts/**` stays.
- **The one exception comes per task, from the accepted plan,** never from `target.yaml`: the implementer of a task that finishes an interim form may write that form's contract file. The path is compared literally, beside the globs, so a `!` glob does not exclude it and no other contract opens with it.
- A plan may list a contract file only in a task that finishes a form in it.

An exception in `target.yaml` would hold for every task of every change, which is what the loader's rule prevents.

## Amendment, 2027-01-01: documents a revision may correct

An owner's `/revise` at acceptance now revises the change's specs (fix-revise-updates-spec; ADR 0020, amendment of the same day). A document of the target can contradict the owner too. In `vocab` #74 `docs/design-system.md` stated the swipe distance that the owner changed. No role could write it, and Review reads it as a rule. So a target may name such documents:

```yaml
writable:
  # … the build roles' globs, plus:
  proposal-author:
    - docs/design-system.md
```

- **They are documents, not globs.** The loader refuses an entry that is not the literal path of one Markdown file, and one under `docs/adr/`. The rules for every path hold too, such as none under `openspec` or `.github`.
- **Only the proposal author may write them, and only in its mode for a `/revise` at acceptance.** For a proposal its paths are those in its YAML, as before. In the mode it may also write the change's `proposal.md`, delta specs, `design.md` and `tasks.md`. The path guard and the diff check after the session enforce this.
- **It corrects files that exist.** A revision that creates or deletes a file is a failed attempt.
- **The list is optional.** Without it, a revision changes only the change's folder.
- **The reviewer is told the list,** so a change to one of these documents is no change outside the tasks.
- **`vocab` lists exactly `docs/design-system.md`.** The owner agreed to it on 31 December 2026.

This is a security boundary like the other writable paths, so it changes only through `ceh`. What a revision makes wrong in any other document is named in the issue comment for the owner.
