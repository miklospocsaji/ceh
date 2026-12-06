# 0014 Target configs

Status: accepted (2026-11-15; owner decisions of 2026-11-14, brief section 7, M3.25 step 3); amended 2026-11-28 (test path lists) and 2026-12-06 (environments)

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
- **vocab follows `add-app-foundations`' layout.** Its implementer writes `app/*/src/**` except `app/contracts/**`, plus `infra/src/app-stack.ts` and `infra/src/app/**`; its test author writes `app/*/test/**` and `infra/test/**`. The base stacks, `infra/bin/**`, `infra/config.ts` and `infra/scripts/**` match no glob, so no role writes them. `app/e2e/**` returns to the test author's paths with M4.5's e2e gate. Its unit test paths are `app/` and `infra/`.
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
