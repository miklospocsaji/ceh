# 0010 Worker image

Status: accepted (2026-11-04; owner decision on Bash of 2026-11-04); amended 2026-11-06 (boundary-check image), 2026-11-09 (build target, prompts), 2026-11-15 (build base, a build image per target) 2026-12-06 (the deployer image, add-test-deploy) and 2026-12-07 (the QA image, add-qa-explorer)

## Context

From M2, every state runs as a Fargate task from one `factory-worker` image (brief, section 3). The image must hold everything the factory needs at run time and nothing secret. The factory runs `.ts` files directly with Node's type stripping, which refuses files under `node_modules`. The M2 spike tested the SDK's Bash sandbox in a container, and it cannot start with no added privileges (ADR 0007).

## Decision

- Base `node:24-bookworm-slim`, pinned by digest (`sha256:c86ecead9e55a5210ac1727de38a4ca840bf03dcaf34dc9749addbf383b1920c` at the time of the spike). Moving the digest is a deliberate change.
- Platform `linux/amd64`, matching the owner's machine, so the image builds natively and local checks run on the same platform as Fargate.
- Contents:
  - `git`, `ca-certificates`, `bubblewrap` and `socat` from Debian
  - the factory's code in its workspace layout: root manifests, `factory/*`, `.claude/agents` (until 2026-11-09; the prompts are under `factory/roles/` since, ADR 0012), `openspec/config.yaml`
  - production dependencies installed with `pnpm install --frozen-lockfile --prod`, plus the pinned OpenSpec CLI
  - the RDS CA bundle
- `bubblewrap` and `socat`, although no role in the image uses Bash (amended 2026-11-06, owner decision). The runner requires the sandbox for every role (ADR 0007). Without these binaries the SDK refuses to start any session, so the proposal author could not run. With them, sessions start, and every Bash command fails, because the sandbox cannot create its namespaces in a container with no added privileges. No Playwright until M4.
- `pnpm deploy` is not used, because it copies workspace packages into `node_modules`, where type stripping refuses them.
- `factory/worker/Dockerfile.dockerignore` is an allowlist, with the repository root as build context. `.env*`, `docs/`, `.git` and `node_modules` never enter it.
- Non-root user `factory` (uid 10001). `HOME` and the work directory are in the task's ephemeral storage.
- Role configs and prompts come from the image, not the clone, so the image's commit is the factory's version.
- The image is built and pushed by CDK's `DockerImageAsset` on `cdk deploy`, tagged by content hash. CI does not build it.

## Alternatives

- **arm64:** about 20% cheaper Fargate minutes, which is cents a month here, but needs emulated builds on the owner's machine.
- **`pnpm deploy` or a bundled `dist`:** a smaller image, but `.ts` in `node_modules` fails, and a bundle adds a build step the rest of the factory does not have.
- **Leaving the sandbox's dependencies out** (this ADR's first version): every session failed at start in the task 1.16 live check. **Setting the sandbox only for roles with Bash** would also have fixed it and kept the image smaller. The owner chose to install the binaries instead, which keeps the runner's options the same for every role and on every host.

## Consequences

- The spike's draft image was about 1.2 GB; the built image is about 1 GB. That costs little to store, but it slows task start-up, and every state pays that start-up.
- Secrets reach the image only as environment at run time, and a docker test proves the build leaves them out.
- An image without Bash roles says nothing about M3's. Its decision may change the base or the platform for those roles.

## Amendment 2026-11-06: the boundary-check image

The scenario "Boundaries hold in Fargate" runs the live boundary tests in a Fargate task. The worker image cannot run them: ECS overrides a container's command but not its entry point, and the image holds no Vitest. The owner chose a second, test-only image (2026-11-06) over shipping Vitest in the worker.

- The Dockerfile has a `boundary-check` target, built `FROM worker`: the worker image with Vitest and the dev dependencies installed on top, an empty entry point and the same non-root user. It has no `COPY` or `ADD`, so it changes none of the worker's files. Its last stage is a bare `FROM worker`, so a build without a target is the production image.
- The stack has a second task definition for it, with the worker's task role, execution role, size, platform, environment, secrets and logs. The state machine never runs it.
- What makes the check stand for the worker:
  - CDK assertions: the two task definitions are equal in everything but the image, and both images come from the same Dockerfile and a byte-identical build context. A unit test pins the Dockerfile's stage layout.
  - The cloud test, before it runs anything: the deployed task definitions are equal in everything but the image, and the deployed worker image's layers are, in order, the first layers of the check image.
  - The local container check (`container.live.test.ts`) builds the same target, which replaces `live-check.Dockerfile`.
- What it cannot prove: the tests run the role runner from Vitest with throwaway probe roles, not through the worker's entry point, as they do locally. The dev dependencies are installed into `/app/node_modules` from the frozen lockfile, which leaves the production packages' versions unchanged. And `/app/node_modules` is writable by the factory user in the check image only, which makes the check's environment weaker than the worker's, not stronger.
- Cost: one more image in the CDK assets repository. Its first layers are the worker's, and ECR stores them once.

## Amendment 2026-11-09: the build target and the role prompts

Roles with Bash run in a build container (ADR 0011). Role prompts move out of `.claude/agents` (ADR 0012).

- **The `build` target**, built `FROM worker`, like `boundary-check`:
  - the dev dependencies (Vitest, TypeScript, ESLint) installed from the frozen lockfile
  - a pnpm store warmed from that lockfile, so a clone of the change branch installs with `pnpm install --frozen-lockfile --offline`
  - `FACTORY_CONTAINER=build`, the same non-root user, and the entry point `node /app/factory/worker/src/build-main.ts` (`factory-build <role> --input <key>`)
  - no `COPY` or `ADD` beyond the worker's, so it holds the same factory code and no secrets. The scenario "Worker image holds no secrets" covers both targets.
- The build container's task definition, and which state starts it, belong to `add-build-loop`.
- **Role prompts** are copied with `factory/` as `factory/roles/<role>.md`. `.claude/agents` is no longer in the build context's allowlist or the image.
- The last stage stays a bare `FROM worker`, so a build without a target is still the production worker.
- The base image and platform are unchanged: the build container runs on the same `linux/amd64` Node image as the worker. Its size and the offline install time are measured in `add-build-roles` task 2.11.

## Amendment 2026-11-15: a build base, and a build image per target

The app's dependencies left the factory's lockfile with the split (ADR 0013), so the `build` target's warm store no longer holds what a build needs, and the build image held the factory's idea of one target's toolchain.

- **`build-base`** replaces the `build` target: the worker with pnpm, the factory's dev dependencies, `FACTORY_CONTAINER=build` and the `factory-build` entry point. It holds no dependency store.
- **A target's image** is `targets/<name>/build.Dockerfile`, which starts `FROM build-base AS target-build`, sets `FACTORY_TARGET` and adds only the target's toolchain. It may name no other image.
- **The two are assembled into one Dockerfile** (`factory/worker/src/image.ts`, written to the git-ignored `.build/<name>.Dockerfile`), and one `docker build --target target-build` makes the image:
  - A Dockerfile cannot include another.
  - CDK builds its image assets in no order, and a named build context is a directory, a URL or an existing image, so the base could not be built first.
  - `pnpm image:build --target <name>` does the same locally and tags `ceh-build-<name>:local`.
- **Dependencies are installed online.** Before each session `factory-build` runs the target's install command in the clone, with no credential in its environment, and records the time in `outcome.json` (`installMs`). A warm store per target can come back if the exit run shows it is needed.
- **The allowlist gains `targets/`**, so the worker and the build images hold the target configs. Under the allowlist's leading `*`, CDK's own include of the Dockerfile does not reach a file in a folder, so the stack lets the assembled file in by name; the image CDK builds therefore also holds `/app/.build/<name>.Dockerfile`.
- "Worker image holds no secrets" covers the worker and every target's build image.

## Amendment 2026-12-06: the deployer image and the synth entry point (add-test-deploy)

A test deploy runs agent-written infrastructure code (ADR 0018). Synth runs it where there is no secret, and the deploy runs none of it.

- **`deployer`**, a stage built `FROM worker`: the CDK CLI (`aws-cdk`) installed globally under `/opt/cdk` with `npm install --ignore-scripts`, owned by root, and the entry point `node /app/factory/worker/src/deploy-main.ts` (`factory-deploy --change <id>`).
  - The CLI's version is the one `infra` pins (`aws-cdk` in `infra/package.json`). A unit test compares the two, and `pnpm test:docker` checks `cdk --version` in the built image. An upgrade moves both, and is agreed with the target, whose `aws-cdk-lib` the CLI must be able to read.
  - It holds the factory's code and the target configs, as the worker does, and no target's code and no secret. "Deployer image has the pinned CDK CLI" checks that too.
  - Like `boundary-check` and `build-base`, it adds no `COPY` or `ADD` of the factory's files; the last stage stays a bare `FROM worker`.
- **`factory-synth`** has no image of its own. It runs in the target's build image (`build-base` and `targets/<name>/build.Dockerfile`), whose toolchain the synth command needs. Its task definition overrides the entry point with `node /app/factory/worker/src/synth-main.ts`.
- `@aws-sdk/client-sts` and `@aws-sdk/client-cloudformation` become production dependencies of the worker package, for the deployer's wait on a stack that is still busy.

## Amendment 2026-12-07: the QA image (add-qa-explorer)

QA drives the app on `test` in a browser, with a session of its own (ADR 0019). The browser and its server must not sit next to the factory's secrets, and the build image holds Bash.

- **`qa`**, a stage built `FROM worker`, with the entry point `node /app/factory/worker/src/qa-main.ts` (`factory-qa --change <id>`):
  - `@playwright/mcp` 0.0.86 and the `playwright` it pins, `1.66.0-alpha-2026-11-18`, under `/opt/playwright-mcp`, installed with `npm install --ignore-scripts --save-exact`. The `factory-qa` sign-in imports that same Playwright at run time, so the worker package takes no dependency on it and the image holds one copy.
  - Only the Chromium headless shell of that Playwright (revision 1255, Chromium 159.0.8154.6), with its system libraries: `playwright install --with-deps --only-shell chromium`, under `/opt/ms-playwright` (`PLAYWRIGHT_BROWSERS_PATH`). Headless runs the shell, never full Chromium (`add-qa-explorer` task 1.1).
  - Both are owned by root, so the factory user cannot change the server or the browser.
- **The versions are pinned in one place**, `QA_BROWSER_VERSIONS` in `factory/worker/src/qa.ts`. A unit test compares it with the stage, and `pnpm test:docker` with the built image: the packages' versions, the headless shell's revision, and the version a launched browser reports. "QA image has the pinned browser server" also checks that it holds no secret and no target code.
- Like the other stages, it adds no `COPY` or `ADD` of the factory's files, and the last stage stays a bare `FROM worker`. The image is about 2.6 GB on disk, against the worker's 1.04 GB, most of it the browser's libraries.
- Moving to a later server or browser is a deliberate change that reruns task 1.1's probe: the tool names (decision 12 of `add-qa-explorer`) and the origin layers depend on them.
