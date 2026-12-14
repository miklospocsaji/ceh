# 0018 Deploying agent-written infrastructure

Status: accepted (owner decisions of 2026-12-03, `openspec/changes/archive/2026-12-14-add-test-deploy/design.md`, "Settled with the owner"; add-test-deploy); amended 2026-12-12 (production) and 2026-12-14 (the template check)

## Context

M4's second change deploys every reviewed change to the target's `test` environment before the owner reads the pull request (`docs/m4-review-preview-qa-release.md`, section 4). For `vocab` that means a CDK app: the change's own infrastructure code, written by agents, is turned into a CloudFormation template and deployed to account 100159507559.

Running the target's code is the risk. A synth runs agent-written TypeScript; a template can create any resource its role allows; and a stack's name decides what it replaces. The factory's own secrets (the GitHub App key, the ledger, the model credential) live in the worker, which must not run that code. `vocab`'s `test` and `prod` share an account (its ADR 0006), and it accepts that only because a review comes before every test deploy (ADR 0017).

There is one `test` environment per target, so work items have to take turns.

## Decision

- **Synth runs with no secret.** `factory-synth --change <id>` runs in the target's build image, in its own task definition (2 vCPU, 8 GB, the build security group, which the ledger does not admit). It holds no model credential and no factory credential, and refuses to start with one in its environment. It clones the pushed commit with no token, runs the target's install, then its synth command with `{out}` outside the clone, in a child environment without `AWS_*`. Its role can only read the deploy's `input.json` and `next.json` and write its synth outputs. Agent code could reach that role through the ECS credential endpoint; it can write nothing else.
- **The deployer runs none of the target's code.** `factory-deploy --change <id>` runs in the worker image's `deployer` stage, which adds the CDK CLI at `infra`'s pinned version (ADR 0010). It reads the target from the image, never from the assembly, then:
  - unpacks the archive into an empty folder after listing it: only regular files and folders, no absolute or `..` path, no link;
  - checks the assembly (`checkAssembly`), a pure read of its JSON: only the artifact types `aws:cloudformation:stack`, `cdk:asset-manifest`, `cdk:tree` and `cdk:feature-flag-report`; no `missing` context; stacks exactly the target's listed ones, each in `aws://<account>/<region>`; role ARNs only in that account; file assets inside the folder with no `executable`, no Docker image, and asset destinations only in that region. An unknown artifact type is refused, so a CDK upgrade that adds one is allowed deliberately;
  - waits up to 30 minutes for the listed stacks to have no operation in progress (`DescribeStacks` through the assumed deploy role), since an aborted deploy goes on in CloudFormation;
  - runs `cdk deploy --app <dir> <stacks> --require-approval never --no-notices` in an empty working directory, so no `cdk.json` is read.
  Its role may assume only the target's CDK deploy and file-publishing roles (qualifier `hnb659fds`), without an external id, as their trust policies require. It holds no secret.
- **The stack list is the target's.** `targets/<name>/target.yaml` names the account, the region and `test`'s stacks (`vocab`: `VocabApp-test` only), its branch, its synth command, and literal `https` smoke and web URLs (ADR 0014). The worker never reads a stack output: outputs come from an agent-written template.
- **The deploy's files have their own prefix.** Everything of a deploy is under `deploys/<change-id>/` in the artifact bucket (`next.json`, `<n>/input.json`, `<n>/synth/…`, `<n>/deploy/outcome.json`), which a build task, which may write all of `work-items/*`, cannot reach. So a build cannot forge an assembly or an outcome.
- **One work item holds `test` at a time, and the others queue.** The ledger has an `environments` row per target environment and an `environment_queue` (migration 0009). AcquireTest is a `waitForTaskToken` task with no timeout: the work item queues with its token, and the token is answered when it gets `test`, so waiting costs nothing. Freeing `test` hands it to the first in the queue whose execution still lives. Every stop calls the same `freeTest`: `/abort`, a closed issue, and every escalation of a holder.
- **The deploy is the reviewed head merged into the default branch.** PrepareTest checks that the change branch's head is the commit the approving review read, merges it with `--no-ff` into the default branch's head as the App's bot, and force-pushes that one commit to the target's `test` branch (`Forge.pushCommit`, ADR 0009). Then CheckTest polls the smoke URL until it answers 200 with that commit, for up to 2 minutes, following no redirect.
- **A deployed work item keeps `test` until its issue closes** (owner decision 1). Merging the pull request closes the issue (`Closes #n`), and the webhook already handles `issues.closed`. `/abort` frees it too, for a pull request closed unmerged.
- **Freeing `test` is only a lock release** (owner decision 2). Nothing is pushed or deployed when `test` is freed, and there is no ReleaseTest state; the next deploy starts from the default branch anyway.
- **A failed deploy escalates; there are no deploy fix rounds** (owner decision 3). The failure classifier labels it with a deploy overlay, the log fenced as untrusted data. Only `infra` (or a task that left no outcome) deploys again, once, after 60 seconds; anything else escalates with the step, the commit, the label and the end of the log, frees `test`, and reopens no task. A refused assembly escalates without the classifier. `/resume` after a fix sends the new head through Review again (ADR 0016).
- **The deployer checks the assembly against the list of allowed stacks** (owner decision 4), as above.

## Alternatives

| Option | For | Against |
| --- | --- | --- |
| **Keep `test` until the issue closes (chosen, decision 1)** | The owner can try the change on `test` while reading the pull request | A work item can hold `test` for days; others wait, and the waiting issues name the holder |
| Free `test` right after the smoke check | No queue builds up | The owner could never try the change: the next work item replaces it |
| Free `test` on `pull_request.closed` | Exact for merges and unmerged closes alike | A second webhook event and its routing; change 4's |
| **Freeing is a lock release (chosen, decision 2)** | Nothing runs when a work item stops; one path for every stop | An aborted change stays live on `test` until the next deploy |
| A ReleaseTest that deploys the default branch back | `test` always matches a known state | A deploy per stop, which can itself fail and need its own handling; the owner found it overengineered |
| **Escalate a failed deploy (chosen, decision 3)** | A CloudFormation error names no plan task; the owner decides | Every non-infra failure needs the owner, even one a build role could fix |
| Deploy fix rounds through the build roles | Fewer escalations | No task to reopen; the build roles cannot see CloudFormation; can come later if deploys fail often |
| **Check the assembly, with a stack list (chosen, decision 4)** | An agent-written stack named `VocabApp-prod` is never deployed over production | A CDK upgrade that adds an artifact type needs a deliberate change |
| Deploy whatever synth produced | Nothing to maintain | One stack name away from production |
| Synth in the deployer | One task, no archive | The deployer would run agent code next to the CDK roles |
| Synth in the worker | No new task definition | Agent code next to the factory's secrets |
| A separate `test` account | A template could not reach prod at all | Not `vocab`'s setup (its ADR 0006); M4.5 adds a template check instead |

## Consequences

- Two more task definitions and one more image stage. The synth task reuses the target's build image; the deployer image is the worker plus the CDK CLI.
- The deployer's CLI version and the target's `aws-cdk-lib` must agree: the CLI reads the assembly's schema. An upgrade moves `infra`'s pin and the image together.
- `test` and `prod` still share an account. A template inside `VocabApp-test` can reach prod's resources through its execution role; the review comes first, and M4.5 adds a template check.
- `test`'s history is not kept: each deploy force-pushes the default branch plus one merge commit, and `vocab` rebuilds its database every time.
- A failed deploy with nothing queued leaves `test` as CloudFormation rolled it back. The next deploy rebuilds it.
- Logs reach a public issue: the end of a failed step's log, cut to 4 KB. Neither task holds a secret to print; a CloudFormation error can name ARNs.

## Amendment 2026-12-12: production deploys and the release lock (add-acceptance-release)

Release deploys production through the same two tasks. Only the deploy's input differs.

- **The input names its environment.** `DeployInput.environment` is `test` or `prod`. The synth task runs that environment's synth command. The deployer checks the assembly against that environment's stacks, and no stack may be listed for both. Only the worker writes `deploys/*`, so a build cannot ask for a production deploy.
- **Production is the default branch's head.** PrepareProd checks that the head contains the release's merge commit: the change's own, or after a merge by hand, its follow-up's. It then writes the input with `branch` set to the default branch and that head as `commit`. Nothing is pushed, since production follows the default branch. A later merge rides along, and the smoke check expects the head.
- **One numbering for a change's deploys.** Test and production deploys share `deploys/<change-id>/<n>/`. The ledger numbers attempts per state, so a deploy's number is kept in its attempt's store prefix: a production deploy goes after every test deploy of the change, and a later test deploy goes after it. A production deploy is one `deploy` attempt in state `releasing`, and its result is the deployed commit.
- **No retry for production.** CheckProd escalates any failed step at once, or a task that left no outcome: no classifier, no second deploy. The comment names the step, the commit and the end of the log, and `/resume` deploys again. The tasks' crash retries in the state machine stay, as for `test`. This replaces decision 3's `infra` redeploy for production only. A production stack that failed is left as CloudFormation rolled it back, and the owner decides.
- **`test` is the release lock (replaces decision 1's "until the issue closes").** A work item holds `test` until it is `released` or `rejected`, or stops. Its own merge closes its issue, and that no longer frees `test`: `command --closed` does nothing for a work item whose pull request is merged. So one release runs at a time, and no older production deploy can finish after a newer one. A work item merged by hand that does not hold `test` queues for it before its release, and deploys nothing to `test`. CheckProd frees `test` once the smoke check passes and the work item is `released`. Freeing still deploys nothing.

## Amendment 2026-12-14: the template check (add-release-checks)

The assembly check says which stacks may be deployed, not what is in them, so a template inside `VocabApp-test` could read production's database secret with only the reviewer in the way. Before it runs the CDK CLI, for `test` and for `prod`, the deployer now also checks the template of every stack it would deploy (`checkTemplate`, a pure function in `factory/worker/src/template.ts`, called by `checkAssembly`). A refused template is a refused assembly: nothing is deployed, no classifier runs, and the work item escalates with a comment that names the stack, the rule and the resource or parameter.

- **Allow lists, not deny lists.** Each rule names what may be there and refuses the rest, a value it cannot resolve included. A rule such as "no mention of `prod`" would miss a name put together with `Fn::Join`.
- **The rules:**
  - `resource-type`: every resource is of a type the target lists.
  - `parameter`: every parameter is an `AWS::SSM::Parameter::Value<String>` that the target lists for the environment being deployed, or the CDK's bootstrap version.
  - `reference`: no dynamic reference, also when one is put together from parts, no `Fn::ImportValue`, no macro, and no function or template section the check does not know.
  - `trust`: a statement that allows, or a Lambda permission, names an AWS service or, outside a role's trust policy, a role of the same template.
  - `access`: a statement that allows reaches only resources of the same template, its listed parameters' values and the CDK's asset bucket; `*` is for CloudFront invalidations only. `NotAction`, `NotResource` and `NotPrincipal` are refused. The only AWS managed policy is the Lambda basic execution role's, and a policy is attached only to the template's own roles.
- **Policy statements are found by walking the template,** not by a list of places, so a policy of a new kind is covered. A policy written as text is refused, since its statements cannot be seen. A statement that denies passes.
- **What a custom resource answers is not the template's own resource,** since its handler, which is the app's code, can answer any ARN.
- **The resource types and the parameters are the target's** (ADR 0014, amendment of 2026-12-14). The rest holds for any CDK target and is code.

| Option | For | Against |
| --- | --- | --- |
| **In the deployer (chosen)** | The last step before CloudFormation, runs no agent code, covers `test` and `prod` | A refusal comes after Build and Review |
| In the synth task | Earlier by one task | Agent code runs there and could change the result |
| `cdk-nag` or CloudFormation Guard | Ready-made rules | General rule sets and a dependency; neither knows which parameter belongs to which environment |

Consequences:
- This replaces the consequence above that only the review keeps a `test` template from production's resources.
- A refusal that is right to allow needs the type or parameter added in `ceh`, a deploy, and `/resume`.
- A CDK upgrade can change what templates hold. The tests check `vocab`'s two real templates, which are regenerated with it.
- **What the check does not see:**
  - what deployed code does with the permissions its template legitimately grants
  - Route 53 records, since the hosted zone is shared; CloudFormation refuses to create one that exists
  - a property other than a policy that names something outside the stack, such as a Lambda function's `Role`, a Lambda permission's `FunctionName`, an API route's `ApiId`, an API mapping's `DomainName`, a Cognito client's `UserPoolId`, a bucket policy's `Bucket` or a custom resource's `ServiceToken`, given as a literal. The owner accepted this on 2026-12-14 as not critical; the review remains the check on these.
