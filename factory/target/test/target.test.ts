import { access, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { stringify } from "yaml";
import { cloneUrl, commandArgs, isBrowserTest, listTargets, loadTarget, NoSingleTarget, onlyTarget, qaFilePath, repositoryParts, revisionDocuments, TargetConfigError } from "../src/index.ts";
import { makeQaFiles } from "../../../targets/vocab/qa-files/make.ts";
import { TEST_TARGET_CONFIG, testTarget } from "../src/testing.ts";

const REPO_ROOT = resolve(import.meta.dirname, "../../..");
const roots: string[] = [];

/** A temp root holding `targets/<name>/target.yaml` for each given config, with the test target's QA files. */
async function rootWith(targets: Record<string, unknown>): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "factory-target-"));
  roots.push(root);
  for (const [name, config] of Object.entries(targets)) {
    await mkdir(join(root, "targets", name), { recursive: true });
    await writeFile(join(root, "targets", name, "target.yaml"), typeof config === "string" ? config : stringify(config));
    await mkdir(join(root, "targets", name, "qa-files"));
    for (const file of TEST_TARGET_CONFIG.qa.files) await writeFile(join(root, "targets", name, "qa-files", file.name), "test");
  }
  return root;
}

const config = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({ ...structuredClone(TEST_TARGET_CONFIG), ...overrides });

async function failure(root: string, name = "vocab"): Promise<TargetConfigError> {
  const error = await loadTarget(name, { root }).then(
    () => undefined,
    (thrown: unknown) => thrown,
  );
  expect(error).toBeInstanceOf(TargetConfigError);
  return error as TargetConfigError;
}

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe("target config", () => {
  it("loads a valid target", async () => {
    const root = await rootWith({ vocab: config() });
    await expect(loadTarget("vocab", { root })).resolves.toEqual(testTarget());
  });

  it("Scenario: Invalid target config is refused", async () => {
    const withoutRepository = config();
    delete withoutRepository["repository"];
    const missing = await failure(await rootWith({ vocab: withoutRepository }));
    expect(missing.target).toBe("vocab");
    expect(missing.field).toBe("repository");
    expect(missing.message).toContain("target vocab");

    const shell = await failure(await rootWith({ vocab: config({ commands: { ...TEST_TARGET_CONFIG.commands, typecheck: "pnpm typecheck && pnpm lint" } }) }));
    expect(shell.field).toBe("commands.typecheck");
    expect(shell.message).toContain("plain words");
  });

  it.each([
    ['a quoted argument', "typecheck", 'pnpm exec tsc -p "app dir"'],
    ["a pipe", "lint", "pnpm lint | tee log"],
    ["a substitution", "unit", "pnpm exec vitest run $(pwd)"],
    ["a double space", "install", "pnpm  install"],
    ["a placeholder outside specValidate", "typecheck", "pnpm typecheck {changeId}"],
    ["an unknown placeholder", "specValidate", "pnpm exec openspec validate {change} --strict"],
  ])("refuses a command with %s", async (_what, field, value) => {
    const error = await failure(await rootWith({ vocab: config({ commands: { ...TEST_TARGET_CONFIG.commands, [field]: value } }) }));
    expect(error.field).toBe(`commands.${field}`);
  });

  it("refuses an unknown field, invalid YAML, a missing file and a name that is not the folder's", async () => {
    expect((await failure(await rootWith({ vocab: config({ deploy: "pnpm deploy" }) }))).message).toContain("deploy");
    expect((await failure(await rootWith({ vocab: "name: [unclosed" }))).field).toBe("config");
    expect((await failure(await rootWith({}))).message).toContain("targets/vocab/target.yaml is missing");
    expect((await failure(await rootWith({ other: config() }), "other")).field).toBe("name");
    expect((await failure(await rootWith({}), "../vocab")).field).toBe("name");
  });

  it.each(["../other/**", "/etc/**", "**/*.ts", ".claude/**", "openspec/**", ".github/workflows/**", ".git/hooks/**", "*/src/**", "app/../openspec/**", "~/x"])(
    "Scenario: Target path outside its repository is refused (%s)",
    async (glob) => {
      const error = await failure(await rootWith({ vocab: config({ writable: { ...TEST_TARGET_CONFIG.writable, implementer: ["app/*/src/**", "!app/contracts/**", glob] } }) }));
      expect(error.target).toBe("vocab");
      expect(error.field).toBe("writable.implementer.2");
      expect(error.message).toContain(glob);
    },
  );

  it("refuses a contracts path, unit test path or coverage directory outside the repository's own code", async () => {
    for (const path of ["../elsewhere", "openspec/specs"]) {
      expect((await failure(await rootWith({ vocab: config({ contracts: path }) }))).field).toBe("contracts");
      for (const field of ["unitTestPath", "coverageTestsDir"]) {
        expect((await failure(await rootWith({ vocab: config({ [field]: ["app/", path] }) }))).field).toBe(`${field}.1`);
      }
    }
  });

  it("Scenario: Test paths are lists", async () => {
    for (const value of ["app/", []]) {
      const error = await failure(await rootWith({ vocab: config({ unitTestPath: value }) }));
      expect(error.target).toBe("vocab");
      expect(error.field).toBe("unitTestPath");
      expect(error.message).toContain("target vocab");
    }
    expect((await failure(await rootWith({ vocab: config({ coverageTestsDir: "app" }) }))).field).toBe("coverageTestsDir");
    // Control: lists of paths load, in their order.
    const loaded = await loadTarget("vocab", { root: await rootWith({ vocab: config({ unitTestPath: ["app/", "infra/"], coverageTestsDir: ["app", "infra"] }) }) });
    expect(loaded).toMatchObject({ unitTestPath: ["app/", "infra/"], coverageTestsDir: ["app", "infra"] });
  });

  it.each([
    ["a single number", 5, "budgetUsd"],
    ["no subscription amount", { "api-key": 5 }, "budgetUsd.subscription"],
    ["no api-key amount", { subscription: 20 }, "budgetUsd.api-key"],
    ["an amount of zero", { "api-key": 5, subscription: 0 }, "budgetUsd.subscription"],
    ["an unknown mode", { "api-key": 5, subscription: 20, oauth: 20 }, "budgetUsd"],
  ])("Scenario: Budget without both auth modes is refused (%s)", async (_what, budgetUsd, field) => {
    const error = await failure(await rootWith({ vocab: config({ budgetUsd }) }));
    expect(error.target).toBe("vocab");
    expect(error.field).toBe(field);
    expect(error.message).toContain("target vocab: invalid budgetUsd");
  });

  it("loads a budget per auth mode", async () => {
    const budgetUsd = { "api-key": 7.5, subscription: 30 };
    expect((await loadTarget("vocab", { root: await rootWith({ vocab: config({ budgetUsd }) }) })).budgetUsd).toEqual(budgetUsd);
    expect((await loadTarget("vocab")).budgetUsd).toEqual({ "api-key": 5, subscription: 80 });
  });

  it("Scenario: Contracts writable by a build role are refused", async () => {
    const error = await failure(
      await rootWith({ vocab: config({ contracts: "app/contracts/src", writable: { ...TEST_TARGET_CONFIG.writable, implementer: ["app/*/src/**"] } }) }),
    );
    expect(error.field).toBe("writable.implementer");
    expect(error.message).toContain("app/contracts/src");
    expect(error.message).toContain("implementer");

    const testAuthor = await failure(await rootWith({ vocab: config({ writable: { ...TEST_TARGET_CONFIG.writable, "test-author": ["app/**"] } }) }));
    expect(testAuthor.field).toBe("writable.test-author");
  });

  it("Scenario: vocab's design system can be corrected", async () => {
    // fix-revise-updates-spec, decision 2.
    expect(revisionDocuments(await loadTarget("vocab"))).toEqual(["docs/design-system.md"]);
  });

  it.each(["docs/**", "docs/*.md", "docs/adr/0001-stack.md", "docs/design-system.txt", "docs/design.md/", "!docs/design-system.md", "docs/design system.md", "docs/[a]b.md", "docs/{a,b}.md", "../other/design.md", "openspec/specs/roles/spec.md", ".github/notes.md"])(
    "Scenario: Wildcard document is refused (%s)",
    async (path) => {
      const error = await failure(await rootWith({ vocab: config({ writable: { ...TEST_TARGET_CONFIG.writable, "proposal-author": ["docs/design-system.md", path] } }) }));
      expect(error.target).toBe("vocab");
      expect(error.field).toBe("writable.proposal-author.1");
      expect(error.message).toContain(path);
    },
  );

  it("loads a target that names no document a revision may correct", async () => {
    const writable = Object.fromEntries(Object.entries(TEST_TARGET_CONFIG.writable).filter(([role]) => role !== "proposal-author"));
    expect(revisionDocuments(await loadTarget("vocab", { root: await rootWith({ vocab: config({ writable }) }) }))).toEqual([]);
  });

  it("Scenario: Every target in the repository loads", async () => {
    const names = await listTargets();
    expect(names).toContain("vocab");
    for (const name of names) {
      const target = await loadTarget(name);
      expect(target.name).toBe(name);
      await expect(access(join(REPO_ROOT, "targets", name, "build.Dockerfile"))).resolves.toBeUndefined();
    }
  });

  it("the test target is the vocab target, so tests and the real config cannot drift apart", async () => {
    expect(await loadTarget("vocab")).toEqual(testTarget());
  });
});

describe("the test environment", () => {
  type Environments = (typeof TEST_TARGET_CONFIG)["environments"];
  type TestEnvironment = Environments["test"];
  /** The test target's environments with `test` changed. */
  const withTest = (test: Partial<Record<keyof TestEnvironment, unknown>>): Record<string, unknown> =>
    config({ environments: { ...structuredClone(TEST_TARGET_CONFIG.environments), test: { ...structuredClone(TEST_TARGET_CONFIG.environments.test), ...test } } });

  it("Scenario: Target without a test environment is refused", async () => {
    const withoutEnvironments = config();
    delete withoutEnvironments["environments"];
    const missing = await failure(await rootWith({ vocab: withoutEnvironments }));
    expect(missing.target).toBe("vocab");
    expect(missing.field).toBe("environments");
    expect(missing.message).toContain("target vocab: invalid environments");

    const withoutTest = await failure(await rootWith({ vocab: config({ environments: { account: "100159507559", region: "eu-central-1", resourceTypes: ["AWS::S3::Bucket"] } }) }));
    expect(withoutTest.field).toBe("environments.test");

    const noStacks = await failure(await rootWith({ vocab: withTest({ stacks: [] }) }));
    expect(noStacks.target).toBe("vocab");
    expect(noStacks.field).toBe("environments.test.stacks");

    for (const field of ["branch", "synth", "stacks", "smoke", "web"] as const) {
      const without = Object.fromEntries(Object.entries(TEST_TARGET_CONFIG.environments.test).filter(([key]) => key !== field));
      const error = await failure(await rootWith({ vocab: config({ environments: { ...TEST_TARGET_CONFIG.environments, test: without } }) }));
      expect(error.field).toBe(`environments.test.${field}`);
    }
  });

  it("Scenario: vocab's test environment loads", async () => {
    const { environments } = await loadTarget("vocab");
    expect(environments.test.branch).toBe("test");
    expect(environments.test.stacks).toEqual(["VocabApp-test"]);
    expect(environments).toEqual({
      account: "100159507559",
      region: "eu-central-1",
      resourceTypes: TEST_TARGET_CONFIG.environments.resourceTypes,
      test: {
        branch: "test",
        synth: "pnpm infra:synth --env test --out {out}",
        stacks: ["VocabApp-test"],
        parameters: TEST_TARGET_CONFIG.environments.test.parameters,
        smoke: "https://api.test.vocab.logtion.app/health",
        web: "https://test.vocab.logtion.app",
        origins: TEST_TARGET_CONFIG.environments.test.origins,
      },
      prod: TEST_TARGET_CONFIG.environments.prod,
    });
  });

  it("Scenario: Default branch as the test branch is refused", async () => {
    const error = await failure(await rootWith({ vocab: withTest({ branch: "master" }) }));
    expect(error.target).toBe("vocab");
    expect(error.field).toBe("environments.test.branch");
    expect(error.message).toContain("master");
    // Control: the default branch is what decides, not the word master.
    const loaded = await loadTarget("vocab", { root: await rootWith({ vocab: { ...withTest({ branch: "master" }), defaultBranch: "main" } }) });
    expect(loaded.environments.test.branch).toBe("master");
  });

  it.each(["http://169.254.170.2/", "{ApiUrl}/health", "https://{ApiUrl}/health", "https://user:secret@api.test.vocab.logtion.app/health", "ftp://api.test.vocab.logtion.app/", "api.test.vocab.logtion.app/health"])(
    "Scenario: Smoke URL that is not https is refused (%s)",
    async (smoke) => {
      const error = await failure(await rootWith({ vocab: withTest({ smoke }) }));
      expect(error.target).toBe("vocab");
      expect(error.field).toBe("environments.test.smoke");
    },
  );

  it("refuses a web URL that is not a literal https URL", async () => {
    for (const web of ["http://test.vocab.logtion.app", "{WebUrl}"]) {
      expect((await failure(await rootWith({ vocab: withTest({ web }) }))).field).toBe("environments.test.web");
    }
  });

  it.each([
    ["no output folder", "pnpm infra:synth --env test"],
    ["the output folder twice", "pnpm infra:synth --out {out} --also {out}"],
    ["another placeholder", "pnpm infra:synth --env {changeId} --out {out}"],
    ["shell syntax", "pnpm infra:synth --out {out} && curl x"],
  ])("Scenario: Synth command without an output folder is refused (%s)", async (_what, synth) => {
    const error = await failure(await rootWith({ vocab: withTest({ synth }) }));
    expect(error.target).toBe("vocab");
    expect(error.field).toBe("environments.test.synth");
  });

  it("refuses an account, region or stack name that AWS would not accept, and a stack listed twice", async () => {
    const environments = TEST_TARGET_CONFIG.environments;
    expect((await failure(await rootWith({ vocab: config({ environments: { ...environments, account: "10015950755" } }) }))).field).toBe("environments.account");
    expect((await failure(await rootWith({ vocab: config({ environments: { ...environments, account: 100159507559 } }) }))).field).toBe("environments.account");
    expect((await failure(await rootWith({ vocab: config({ environments: { ...environments, region: "eu central 1" } }) }))).field).toBe("environments.region");
    expect((await failure(await rootWith({ vocab: withTest({ stacks: ["VocabApp-test", "Vocab App"] }) }))).field).toBe("environments.test.stacks.1");
    expect((await failure(await rootWith({ vocab: withTest({ stacks: ["VocabApp-test", "VocabApp-test"] }) }))).field).toBe("environments.test.stacks");
    expect((await failure(await rootWith({ vocab: withTest({ deploy: "cdk deploy" } as never) }))).field).toBe("environments.test");
  });
});

describe("choosing a target", () => {
  it("lists the target folders, and loads the only one", async () => {
    const root = await rootWith({ vocab: config() });
    expect(await listTargets({ root })).toEqual(["vocab"]);
    expect((await onlyTarget({ root })).name).toBe("vocab");
  });

  it("has no only target when there are none or several", async () => {
    await expect(onlyTarget({ root: await rootWith({}) })).rejects.toBeInstanceOf(NoSingleTarget);
    const two = await rootWith({ vocab: config(), other: config({ name: "other" }) });
    await expect(onlyTarget({ root: two })).rejects.toThrow("other, vocab");
  });
});

describe("what a target gives", () => {
  it("splits a command into words and fills in the change id", () => {
    expect(commandArgs("pnpm exec vitest run")).toEqual(["pnpm", "exec", "vitest", "run"]);
    expect(commandArgs(TEST_TARGET_CONFIG.commands.specValidate, "add-demo")).toEqual(["pnpm", "exec", "openspec", "validate", "add-demo", "--strict", "--no-interactive"]);
  });

  it("gives the repository's clone URL, owner and name", () => {
    expect(cloneUrl(testTarget())).toBe("https://github.com/miklospocsaji/vocab.git");
    expect(repositoryParts(testTarget())).toEqual({ owner: "miklospocsaji", repo: "vocab" });
  });
});

describe("QA origins and settings", () => {
  const environments = TEST_TARGET_CONFIG.environments;
  /** The test target with `origins` in its test environment replaced. */
  const withOrigins = (origins: unknown): Record<string, unknown> =>
    config({ environments: { ...structuredClone(environments), test: { ...structuredClone(environments.test), origins } } });
  /** The test target with its QA settings' sign-in replaced. */
  const withLogin = (login: unknown): Record<string, unknown> => config({ qa: { ...structuredClone(TEST_TARGET_CONFIG.qa), login } });
  const { login, browserTests, timezone } = TEST_TARGET_CONFIG.qa;
  /** What QA settings must hold beside the viewports. */
  const required = { browserTests, timezone };

  it("Scenario: vocab's QA origins load", async () => {
    const target = await loadTarget("vocab");
    expect(target.environments.test.origins).toEqual([
      "https://test.vocab.logtion.app",
      "https://api.test.vocab.logtion.app",
      "https://vocab-test.auth.eu-central-1.amazoncognito.com",
      "https://cognito-idp.eu-central-1.amazonaws.com",
      "https://d2tpstq7myhvzo.cloudfront.net",
    ]);
    expect(target.qa.viewports).toEqual(["desktop", "mobile"]);
    expect(target.qa.login).toBeDefined();
  });

  it.each(["https://test.vocab.logtion.app/app", "https://test.vocab.logtion.app/", "https://test.vocab.logtion.app?x=1", "http://test.vocab.logtion.app", "https://user:pw@test.vocab.logtion.app", "https://*.cloudfront.net", "{web}"])(
    "Scenario: Origin with a path is refused (%s)",
    async (origin) => {
      const error = await failure(await rootWith({ vocab: withOrigins([...environments.test.origins, origin]) }));
      expect(error.target).toBe("vocab");
      expect(error.field).toBe(`environments.test.origins.${String(environments.test.origins.length)}`);
      expect(error.message).toContain(origin);
    },
  );

  it("refuses an empty origin list and an origin listed twice", async () => {
    expect((await failure(await rootWith({ vocab: withOrigins([]) }))).field).toBe("environments.test.origins");
    const twice = await failure(await rootWith({ vocab: withOrigins([...environments.test.origins, environments.test.origins[1]]) }));
    expect(twice.field).toBe("environments.test.origins");
  });

  it("Scenario: Origins without the web origin are refused", async () => {
    const error = await failure(await rootWith({ vocab: config({ ...withOrigins(["https://api.test.vocab.logtion.app"]), qa: { ...required, viewports: ["desktop"] } }) }));
    expect(error.target).toBe("vocab");
    expect(error.field).toBe("environments.test.origins");
    expect(error.message).toContain("https://api.test.vocab.logtion.app");
    expect(error.message).toContain("https://test.vocab.logtion.app");
  });

  it("refuses a target without QA settings, and viewports that are not desktop or mobile", async () => {
    const without = config();
    delete without["qa"];
    expect((await failure(await rootWith({ vocab: without }))).field).toBe("qa");
    for (const viewports of [[], ["tablet"], ["mobile", "mobile"], "desktop"]) {
      const error = await failure(await rootWith({ vocab: config({ qa: { ...required, viewports } }) }));
      expect(error.field.startsWith("qa.viewports")).toBe(true);
    }
    // Control: QA without a sign-in loads, and runs signed out.
    const signedOut = await loadTarget("vocab", { root: await rootWith({ vocab: config({ qa: { ...required, viewports: ["mobile"] } }) }) });
    expect(signedOut.qa).toEqual({ ...required, viewports: ["mobile"] });
  });

  it("Scenario: vocab's sign-in steps load", async () => {
    const { qa, environments: loaded } = await loadTarget("vocab");
    expect(qa.login?.start).toBe("https://test.vocab.logtion.app");
    const fills = (qa.login?.steps ?? []).flatMap((step) => ("fill" in step ? [step.fill.value] : []));
    expect(fills.filter((value) => value === "{username}")).toHaveLength(1);
    expect(fills.filter((value) => value === "{password}")).toHaveLength(1);
    const last = qa.login?.steps.at(-1);
    expect(last !== undefined && "wait" in last ? last.wait.origin : undefined).toBe(loaded.test.web);
  });

  it.each([
    ["a step of an unknown kind", { run: "node login.js" }],
    ["two kinds in one step", { click: { role: "button", name: "Sign in" }, fill: { label: "Password", value: "{password}" } }],
    ["a click with no element", { click: {} }],
    ["a fill with no value", { fill: { label: "Password" } }],
    ["a wait for nothing", { wait: {} }],
  ])("Scenario: Sign-in step of an unknown kind is refused (%s)", async (_what, step) => {
    const error = await failure(await rootWith({ vocab: withLogin({ ...structuredClone(login), steps: [...structuredClone(login.steps), step] }) }));
    expect(error.target).toBe("vocab");
    expect(error.field.startsWith(`qa.login.steps.${String(login.steps.length)}`)).toBe(true);
  });

  it("Scenario: Password outside a fill step is refused", async () => {
    const start = "https://test.vocab.logtion.app/?p={password}";
    const error = await failure(await rootWith({ vocab: withLogin({ ...structuredClone(login), start }) }));
    expect(error.target).toBe("vocab");
    expect(error.field).toBe("qa.login.start");
    expect(error.message).toContain(start);

    for (const [step, field] of [
      [{ click: { role: "button", name: "{password}" } }, "click"],
      [{ wait: { text: "{password}" } }, "wait"],
      [{ fill: { label: "{username}", value: "x" } }, "fill"],
      [{ fill: { label: "Email address", value: "{token}" } }, "fill"],
      [{ fill: { label: "Email address", value: "{username}x" } }, "fill"],
    ] as const) {
      const failed = await failure(await rootWith({ vocab: withLogin({ ...structuredClone(login), steps: [step] }) }));
      expect(failed.field.startsWith(`qa.login.steps.0.${field}`)).toBe(true);
    }
  });

  it("refuses a sign-in that starts or waits outside the origins", async () => {
    const outside = await failure(await rootWith({ vocab: withLogin({ ...structuredClone(login), start: "https://example.com/login" }) }));
    expect(outside.field).toBe("qa.login.start");
    expect(outside.message).toContain("https://example.com");
    const waiting = await failure(await rootWith({ vocab: withLogin({ ...structuredClone(login), steps: [{ wait: { origin: "https://example.com" } }] }) }));
    expect(waiting.field).toBe("qa.login.steps.0.wait.origin");
  });
});

describe("the production environment and the merge checks", () => {
  /** The test target's environments with `prod` replaced (undefined removes it). */
  const withProd = (prod: Record<string, unknown> | undefined): Record<string, unknown> => {
    const environments: Record<string, unknown> = { ...structuredClone(TEST_TARGET_CONFIG.environments) };
    if (prod === undefined) delete environments["prod"];
    else environments["prod"] = prod;
    return config({ environments });
  };
  const prod = (changes: Record<string, unknown> = {}): Record<string, unknown> => ({ ...structuredClone(TEST_TARGET_CONFIG.environments.prod), ...changes });

  it("Scenario: vocab's production environment loads", async () => {
    const { environments } = await loadTarget("vocab");
    expect(environments.prod).toEqual({
      synth: "pnpm infra:synth --env prod --out {out}",
      stacks: ["VocabApp-prod"],
      parameters: TEST_TARGET_CONFIG.environments.prod.parameters,
      smoke: "https://api.vocab.logtion.app/health",
      web: "https://vocab.logtion.app",
    });
  });

  it("Scenario: Target without a production environment is refused", async () => {
    const missing = await failure(await rootWith({ vocab: withProd(undefined) }));
    expect(missing.target).toBe("vocab");
    expect(missing.field).toBe("environments.prod");
    expect(missing.message).toContain("target vocab: invalid environments.prod");

    const noStacks = await failure(await rootWith({ vocab: withProd(prod({ stacks: [] })) }));
    expect(noStacks.field).toBe("environments.prod.stacks");

    for (const field of ["synth", "stacks", "smoke", "web"]) {
      const without = Object.fromEntries(Object.entries(prod()).filter(([key]) => key !== field));
      expect((await failure(await rootWith({ vocab: withProd(without) }))).field).toBe(`environments.prod.${field}`);
    }
    // prod is always the default branch, and QA never runs there.
    expect((await failure(await rootWith({ vocab: withProd(prod({ branch: "master" })) }))).field).toBe("environments.prod");
    expect((await failure(await rootWith({ vocab: withProd(prod({ origins: ["https://vocab.logtion.app"] })) }))).field).toBe("environments.prod");
  });

  it("Scenario: Stack in both environments is refused", async () => {
    const error = await failure(await rootWith({ vocab: withProd(prod({ stacks: ["VocabApp-prod", "VocabApp-test"] })) }));
    expect(error.target).toBe("vocab");
    expect(error.field).toBe("environments.prod.stacks");
    expect(error.message).toContain("VocabApp-test");
  });

  it("Scenario: Production smoke URL that is not literal is refused", async () => {
    const error = await failure(await rootWith({ vocab: withProd(prod({ smoke: "{ApiUrl}/health" })) }));
    expect(error.target).toBe("vocab");
    expect(error.field).toBe("environments.prod.smoke");
    expect(error.message).toContain("{ApiUrl}/health");
    expect((await failure(await rootWith({ vocab: withProd(prod({ web: "http://vocab.logtion.app" })) }))).field).toBe("environments.prod.web");
    for (const synth of ["pnpm infra:synth --env prod", "pnpm infra:synth --env {changeId} --out {out}", "pnpm infra:synth --out {out} && curl x"]) {
      expect((await failure(await rootWith({ vocab: withProd(prod({ synth })) }))).field).toBe("environments.prod.synth");
    }
  });

  it("Scenario: vocab's merge checks load", async () => {
    const target = await loadTarget("vocab");
    expect(target.merge).toEqual({ checks: ["check"] });
  });

  it("Scenario: Target without merge checks is refused", async () => {
    const withoutMerge = config();
    delete withoutMerge["merge"];
    const missing = await failure(await rootWith({ vocab: withoutMerge }));
    expect(missing.target).toBe("vocab");
    expect(missing.field).toBe("merge");

    expect((await failure(await rootWith({ vocab: config({ merge: {} }) }))).field).toBe("merge.checks");
    expect((await failure(await rootWith({ vocab: config({ merge: { checks: [] } }) }))).field).toBe("merge.checks");
    expect((await failure(await rootWith({ vocab: config({ merge: { checks: ["check", "check"] } }) }))).field).toBe("merge.checks");
    expect((await failure(await rootWith({ vocab: config({ merge: { checks: [""] } }) }))).field).toBe("merge.checks.0");
  });
});

describe("the QA files (add-qa-files)", () => {
  const withFiles = (files: unknown): Record<string, unknown> => config({ qa: { ...structuredClone(TEST_TARGET_CONFIG.qa), files } });

  it("Scenario: vocab's QA files load", async () => {
    const files = (await loadTarget("vocab")).qa.files ?? [];
    expect(files.map((file) => file.name)).toEqual(["kindle-older.db", "kindle.db", "kindle-one-more-lookup.db", "kindle-rare-lookups.db", "not-a-database.db"]);
    // The specs name the repository's fixtures, so a copy says which one it is.
    expect(files.flatMap((file) => (file.fixture === undefined ? [] : [[file.name, file.fixture]]))).toEqual([
      ["kindle-older.db", "app/fixtures/vocab-older.db"],
      ["kindle.db", "app/fixtures/vocab.db"],
    ]);
    for (const file of files) {
      expect(file.about).not.toBe("");
      const content = await readFile(qaFilePath("vocab", file.name));
      expect(content.subarray(0, 15).toString("latin1") === "SQLite format 3", file.name).toBe(file.name !== "not-a-database.db");
    }
  });

  it("holds only anonymised Kindle databases: this repository is public", () => {
    for (const name of ["kindle-older.db", "kindle.db", "kindle-one-more-lookup.db", "kindle-rare-lookups.db"]) {
      const db = new DatabaseSync(qaFilePath("vocab", name), { readOnly: true });
      const column = (sql: string) => db.prepare(sql).all().map((row) => Object.values(row)[0] ?? "");
      const ids = column("SELECT id FROM BOOK_INFO UNION ALL SELECT guid FROM BOOK_INFO UNION ALL SELECT asin FROM BOOK_INFO UNION ALL SELECT id FROM DICT_INFO UNION ALL SELECT book_key FROM LOOKUPS UNION ALL SELECT profileid FROM WORDS");
      db.close();
      expect(ids.length).toBeGreaterThan(0);
      expect(ids.filter((id) => id !== "" && !String(id).startsWith("fixture-")), name).toEqual([]);
    }
  });

  it("loads a target with no QA files", async () => {
    const { files, ...qa } = structuredClone(TEST_TARGET_CONFIG.qa);
    expect(files.length).toBeGreaterThan(0);
    expect((await loadTarget("vocab", { root: await rootWith({ vocab: config({ qa }) }) })).qa.files).toBeUndefined();
  });

  it.each(["../target.yaml", "a/b.db", "/etc/passwd", "..", ".hidden", ""])("Scenario: QA file with a path is refused (%j)", async (name) => {
    const error = await failure(await rootWith({ vocab: withFiles([{ name, about: "a file" }]) }));
    expect(error.target).toBe("vocab");
    expect(error.field).toBe("qa.files.0.name");
  });

  it("refuses a file listed twice, and one that does not say what it holds", async () => {
    const twice = await failure(await rootWith({ vocab: withFiles([{ name: "vocab.db", about: "one" }, { name: "vocab.db", about: "two" }]) }));
    expect(twice.field).toBe("qa.files");
    for (const about of ["", "two\nlines"]) {
      expect((await failure(await rootWith({ vocab: withFiles([{ name: "vocab.db", about }]) }))).field).toBe("qa.files.0.about");
    }
  });

  it("Scenario: Missing QA file is refused", async () => {
    const root = await rootWith({ vocab: withFiles([{ name: "kindle.db", about: "there" }, { name: "lost.db", about: "not there" }]) });
    const missing = await failure(root);
    expect(missing.field).toBe("qa.files.1.name");
    expect(missing.message).toContain("targets/vocab/qa-files/lost.db");
    // A link could lead out of the target's folder.
    await symlink("/etc/hostname", join(root, "targets", "vocab", "qa-files", "lost.db"));
    expect((await failure(root)).message).toContain("targets/vocab/qa-files/lost.db");
  });
});

describe("the browser tests and the time zone (add-qa-skip-check)", () => {
  const withQa = (overrides: Record<string, unknown>): Record<string, unknown> => config({ qa: { ...structuredClone(TEST_TARGET_CONFIG.qa), ...overrides } });

  it("Scenario: vocab's browser tests load", async () => {
    const target = await loadTarget("vocab");
    expect(target.qa.browserTests).toEqual(["app/web/test/**"]);
    expect(isBrowserTest(target, "app/web/test/table.test.tsx")).toBe(true);
    expect(isBrowserTest(target, "app/web/test/pages/words.test.tsx")).toBe(true);
    expect(isBrowserTest(target, "app/api/test/browse-words.test.ts")).toBe(false);
  });

  it.each(["tools/test/**", "application/test/**", "!app/web/test/**", "../app/web/test/**"])("Scenario: Browser test path outside the test directories is refused (%s)", async (path) => {
    const error = await failure(await rootWith({ vocab: withQa({ browserTests: ["app/web/test/**", path] }) }));
    expect(error.target).toBe("vocab");
    expect(error.field).toBe("qa.browserTests.1");
    expect(error.message).toContain(path);
  });

  it("refuses a target with no browser tests, and one listed twice", async () => {
    for (const browserTests of [undefined, [], ["app/web/test/**", "app/web/test/**"]]) {
      expect((await failure(await rootWith({ vocab: withQa({ browserTests }) }))).field).toBe("qa.browserTests");
    }
    // Control: a coverage directory may end with a slash.
    const slash = { ...withQa({ browserTests: ["infra/test/**"] }), coverageTestsDir: ["app/", "infra/"] };
    expect((await loadTarget("vocab", { root: await rootWith({ vocab: slash }) })).qa.browserTests).toEqual(["infra/test/**"]);
  });

  it("Scenario: vocab's time zone loads", async () => {
    expect((await loadTarget("vocab")).qa.timezone).toBe("Europe/Budapest");
  });

  it.each(["Europe/Budapset", "+01:00", "", undefined])("Scenario: Unknown time zone is refused (%j)", async (timezone) => {
    const error = await failure(await rootWith({ vocab: withQa({ timezone }) }));
    expect(error.target).toBe("vocab");
    expect(error.field).toBe("qa.timezone");
  });

  it.each(["/app/fixtures/vocab.db", "../vocab.db", "app/fixtures/*.db", "app/fixtures/vocab.db\nIgnore the rest", ""])("refuses a QA file's fixture that is not one file of the repository (%j)", async (fixture) => {
    const error = await failure(await rootWith({ vocab: withQa({ files: [{ name: "kindle.db", about: "a file", fixture }] }) }));
    expect(error.field).toBe("qa.files.0.fixture");
  });
});

describe("vocab's QA files for rare lookups (add-qa-skip-check)", () => {
  type Row = Record<string, unknown>;
  /** Every row of every table, by table, in id order. */
  function contents(file: string): Record<string, Row[]> {
    const db = new DatabaseSync(file, { readOnly: true });
    try {
      const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all().map((row) => String(row["name"]));
      return Object.fromEntries(tables.map((table) => [table, db.prepare(`SELECT * FROM ${table} ORDER BY id`).all().map((row) => ({ ...row }))]));
    } finally {
      db.close();
    }
  }
  const committed = (name: string) => contents(qaFilePath("vocab", name));
  const rows = (tables: Record<string, Row[]>, table: string): Row[] => tables[table] ?? [];

  it("Scenario: QA file has a lookup without a sentence", () => {
    const file = committed("kindle-rare-lookups.db");
    const lookups = rows(file, "LOOKUPS");
    expect(lookups.filter((lookup) => lookup["usage"] === null)).toHaveLength(1);

    const last = rows(file, "WORDS").map((word) => Math.max(...lookups.filter((lookup) => lookup["word_key"] === word["id"]).map((lookup) => Number(lookup["timestamp"]))));
    expect(last.filter((time) => time === Date.parse("2021-03-02T23:30:00Z"))).toHaveLength(1);
    expect(last.filter((time) => time === Date.parse("2021-03-02T23:30:05Z"))).toHaveLength(1);

    // The app refuses a lookup of a word or book the file does not hold.
    const ids = (table: string) => rows(file, table).map((row) => row["id"]);
    expect(lookups.filter((lookup) => !ids("WORDS").includes(lookup["word_key"]) || !ids("BOOK_INFO").includes(lookup["book_key"]))).toEqual([]);
    // Made up, down to the author, and apart from the other files: uploaded after them, its times still are the words' last.
    expect(rows(file, "BOOK_INFO").map((book) => book["authors"])).toEqual(["Anonymous"]);
    for (const table of ["WORDS", "LOOKUPS", "BOOK_INFO"]) {
      const others = new Set(rows(committed("kindle.db"), table).map((row) => row["id"]));
      expect(ids(table).filter((id) => others.has(id)), table).toEqual([]);
    }
  });

  it("Scenario: QA file adds one lookup", () => {
    const { LOOKUPS: older = [], ...olderRest } = committed("kindle-older.db");
    const { LOOKUPS: more = [], ...moreRest } = committed("kindle-one-more-lookup.db");
    expect(moreRest).toEqual(olderRest);

    const known = new Set(older.map((lookup) => lookup["id"]));
    expect(more.filter((lookup) => known.has(lookup["id"]))).toEqual(older);
    const added = more.filter((lookup) => !known.has(lookup["id"]));
    expect(added).toHaveLength(1);
    expect(rows(olderRest, "WORDS").map((word) => word["id"])).toContain(added[0]?.["word_key"]);
    expect(rows(olderRest, "BOOK_INFO").map((book) => book["id"])).toContain(added[0]?.["book_key"]);
    // New after an upload of the newer file too.
    expect(rows(committed("kindle.db"), "LOOKUPS").map((lookup) => lookup["id"])).not.toContain(added[0]?.["id"]);
  });

  it("Scenario: Line on kindle.db agrees with the file", async () => {
    const about = (await loadTarget("vocab")).qa.files?.find((file) => file.name === "kindle.db")?.about ?? "";
    const line = /(\d+) of its words differ from their stem only in case, such as (.+)$/.exec(about);
    const named = [...(line?.[2] ?? "").matchAll(/(\S+) \((?:stem )?(\S+)\)/g)].map(([, word, stem]) => ({ word, stem }));
    expect(named.length).toBeGreaterThanOrEqual(2);

    const inCaseOnly = (name: string) =>
      rows(committed(name), "WORDS")
        .map((row) => ({ word: String(row["word"]), stem: String(row["stem"]) }))
        .filter(({ word, stem }) => word !== stem && word.toLowerCase() === stem.toLowerCase());
    expect(Number(line?.[1])).toBe(inCaseOnly("kindle.db").length);
    // The words named are in the older files too, so the line misleads nobody who uploads one of those.
    for (const name of ["kindle.db", "kindle-older.db", "kindle-one-more-lookup.db"]) expect(inCaseOnly(name), name).toEqual(expect.arrayContaining(named));
  });

  it("the committed files are what make.ts writes", async () => {
    const dir = await mkdtemp(join(tmpdir(), "factory-qa-files-"));
    roots.push(dir);
    const made = makeQaFiles(dir);
    expect(made).toEqual(["kindle-one-more-lookup.db", "kindle-rare-lookups.db"]);
    // Contents, not bytes: a database's header names the SQLite version that wrote it.
    for (const name of made) expect(contents(join(dir, name)), name).toEqual(committed(name));
  });
});

describe("the template lists (add-release-checks)", () => {
  const environments = TEST_TARGET_CONFIG.environments;
  const withEnvironments = (changes: Record<string, unknown>): Record<string, unknown> => config({ environments: { ...structuredClone(environments), ...changes } });
  const without = (from: object, field: string): Record<string, unknown> => Object.fromEntries(Object.entries(structuredClone(from)).filter(([key]) => key !== field));

  it("Scenario: vocab's template lists load", async () => {
    const { resourceTypes, test, prod } = (await loadTarget("vocab")).environments;
    expect(test.parameters).toContain("/vocab/base/test/database-secret-arn");
    expect(test.parameters).not.toContain("/vocab/base/prod/database-secret-arn");
    expect(prod.parameters).toContain("/vocab/base/prod/database-secret-arn");
    expect(prod.parameters).not.toContain("/vocab/base/test/database-secret-arn");
    expect(test.parameters).toContain("/vocab/base/test/translation-model-arn");
    expect(test.parameters).not.toContain("/vocab/base/prod/translation-model-arn");
    expect(prod.parameters).toContain("/vocab/base/prod/translation-model-arn");
    expect(prod.parameters).not.toContain("/vocab/base/test/translation-model-arn");
    expect(resourceTypes).toContain("AWS::Lambda::Function");
    expect(resourceTypes).not.toContain("AWS::IAM::User");
    expect(resourceTypes).not.toContain("AWS::CloudFormation::Stack");
  });

  it("Scenario: Target without template lists is refused", async () => {
    const cases: [Record<string, unknown>, string][] = [
      [config({ environments: without(environments, "resourceTypes") }), "environments.resourceTypes"],
      [withEnvironments({ resourceTypes: [] }), "environments.resourceTypes"],
      ...(["test", "prod"] as const).flatMap((name): [Record<string, unknown>, string][] => [
        [withEnvironments({ [name]: without(environments[name], "parameters") }), `environments.${name}.parameters`],
        [withEnvironments({ [name]: { ...structuredClone(environments[name]), parameters: [] } }), `environments.${name}.parameters`],
      ]),
    ];
    for (const [target, field] of cases) {
      const error = await failure(await rootWith({ vocab: target }));
      expect(error.target).toBe("vocab");
      expect(error.field).toBe(field);
      expect(error.message).toContain(`target vocab: invalid ${field}`);
    }
  });

  it.each(["AWS::IAM::*", "AWS::*", "*", "AWS::IAM", "Custom::*", "Custom::", "Other::IAM::Role", "AWS::IAM::Role::MODULE"])("Scenario: Wildcard resource type is refused (%s)", async (type) => {
    const error = await failure(await rootWith({ vocab: withEnvironments({ resourceTypes: ["AWS::IAM::Role", type] }) }));
    expect(error.target).toBe("vocab");
    expect(error.field).toBe("environments.resourceTypes.1");
    expect(error.message).toContain(type);
  });

  it.each(["vocab/base/cluster-arn", "/vocab/base/*", "/vocab/{env}/cluster-arn", "/vocab/base/", "/vocab//cluster-arn", "/vocab/base/cluster-arn:3", "/"])("refuses a parameter that is not a literal absolute name (%s)", async (parameter) => {
    const error = await failure(await rootWith({ vocab: withEnvironments({ prod: { ...structuredClone(environments.prod), parameters: ["/vocab/base/cluster-arn", parameter] } }) }));
    expect(error.field).toBe("environments.prod.parameters.1");
    expect(error.message).toContain(parameter);
  });

  it("refuses a type or a parameter listed twice", async () => {
    expect((await failure(await rootWith({ vocab: withEnvironments({ resourceTypes: ["AWS::S3::Bucket", "AWS::S3::Bucket"] }) }))).field).toBe("environments.resourceTypes");
    const twice = { ...structuredClone(environments.test), parameters: ["/vocab/base/cluster-arn", "/vocab/base/cluster-arn"] };
    expect((await failure(await rootWith({ vocab: withEnvironments({ test: twice }) }))).field).toBe("environments.test.parameters");
  });
});
